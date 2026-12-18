import { PassThrough, type Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
    AVERROR_EAGAIN,
    AVERROR_EOF,
    AV_CODEC_ID_AV1,
    AV_CODEC_ID_H264,
    AV_CODEC_ID_HEVC,
    AV_CODEC_ID_OPUS,
    AV_CODEC_ID_VP8,
    AV_CODEC_ID_VP9,
    BitStreamFilterAPI,
    Demuxer,
    Packet,
    avGetCodecName,
    avGuessFrameRate,
} from 'node-av';
import type { Stream } from 'node-av';

const ALLOWED_VIDEO_CODECS = new Set<number>([
    AV_CODEC_ID_H264,
    AV_CODEC_ID_HEVC,
    AV_CODEC_ID_VP8,
    AV_CODEC_ID_VP9,
    AV_CODEC_ID_AV1,
]);

const READ_BUFFER_SIZE = 8192;
/** Keep only about half a second of video queued between demux and pacer. */
const PIPE_HIGH_WATER_MARK = 16;

/** H.264 Access Unit Delimiter NAL unit type. */
const H264_AUD_NAL_TYPE = 9;
/** H.265 Access Unit Delimiter NAL unit type. */
const H265_AUD_NAL_TYPE = 35;

export interface DemuxedVideo {
    index: number;
    codec: number;
    codecpar: Stream['codecpar'];
    width: number;
    height: number;
    framerate_num: number;
    framerate_den: number;
    avStream: Stream;
    stream: PassThrough;
}

export interface DemuxedAudio {
    index: number;
    codec: number;
    codecpar: Stream['codecpar'];
    sample_rate: number;
    avStream: Stream;
    stream: PassThrough;
}

export interface DemuxedMedia {
    video?: DemuxedVideo;
    audio?: DemuxedAudio;
    /** Stops the read pump and releases the native demuxer and bitstream filters. */
    close(): Promise<void>;
}

export interface DemuxStreamOptions {
    format: string;
    signal?: AbortSignal;
}

interface DemuxTimestampProcessor {
    ptsWrapAroundCorrection?(packet: Packet, stream: Stream): void;
    timestampDiscontinuityProcess?(packet: Packet, stream: Stream): void;
    dtsPredict?(packet: Packet, stream: Stream): void;
}

/**
 * Parses the duration of an Opus packet in samples for NUT packets that leave
 * duration unset. Adapted from `@dank074/discord-video-stream` (ISC).
 *
 * @param frame - One Opus packet payload
 * @returns Duration in samples at 48 kHz
 */
function parseOpusPacketDuration(frame: Buffer): number {
    const frameSizes = [
        10, 20, 40, 60,
        10, 20, 40, 60,
        10, 20, 40, 60,
        10, 20,
        10, 20,
        2.5, 5, 10, 20,
        2.5, 5, 10, 20,
        2.5, 5, 10, 20,
        2.5, 5, 10, 20,
    ];
    const frameSize = 48 * (frameSizes[frame[0]! >> 3] ?? 20);
    let frameCount = 0;
    const c = frame[0]! & 0b11;
    if (c === 0) frameCount = 1;
    else if (c === 1 || c === 2) frameCount = 2;
    else frameCount = frame[1]! & 0b111111;
    return frameSize * frameCount;
}

/**
 * Demuxes a NUT stream into Annex B video packets and Opus audio packets.
 *
 * The streaming library's demuxer uses node-av's multi-generator packet thread,
 * whose backpressure wait spins on setImmediate when a queue is full. Once a
 * stopped source destroys its output pipe, that spin never ends because the
 * queue consumer is gone. This implementation reads the format context directly,
 * waits on pipe drain events without busy-waiting, and closes the native demuxer
 * synchronously with the source lifecycle.
 *
 * @param input - FFmpeg NUT output stream
 * @param options - Container format and optional abort signal
 * @returns Demuxed video and audio streams plus a close function
 */
export async function demuxStream(
    input: Readable,
    options: DemuxStreamOptions
): Promise<DemuxedMedia> {
    const { format, signal } = options;
    if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Demux aborted');
    }

    let demuxer: Demuxer | null = null;
    const wakeDrainWaiters = new Set<() => void>();
    const wakeDrain = () => {
        for (const wake of wakeDrainWaiters) wake();
        wakeDrainWaiters.clear();
    };

    const abortInput = () => {
        try {
            input.destroy();
        } catch {
            // The stream may already be closed.
        }
        try {
            demuxer?.getFormatContext().interrupt();
        } catch {
            // The format context may not be open yet.
        }
        wakeDrain();
    };

    signal?.addEventListener('abort', abortInput, { once: true });

    let demuxed: Demuxer;
    try {
        demuxed = await Demuxer.open(input, {
            options: { fflags: 'nobuffer' },
            format,
            bufferSize: READ_BUFFER_SIZE,
            // findStreamInfo discards the first buffered packets when combined
            // with `nobuffer`. NUT carries stream headers, so skip probing and
            // preserve the initial keyframe and SPS/PPS.
            skipStreamInfo: true,
        });
    } catch (error) {
        signal?.removeEventListener('abort', abortInput);
        try {
            input.destroy();
        } catch {
            // Ignore cleanup errors.
        }
        throw error;
    }
    demuxer = demuxed;

    if (signal?.aborted) {
        signal.removeEventListener('abort', abortInput);
        try {
            await demuxer.close();
        } catch {
            // Ignore cleanup errors.
        }
        try {
            input.destroy();
        } catch {
            // Ignore cleanup errors.
        }
        throw signal.reason instanceof Error ? signal.reason : new Error('Demux aborted');
    }

    const formatContext = demuxer.getFormatContext();
    const processor = demuxer as unknown as DemuxTimestampProcessor;
    const streams = demuxer.streams;
    const videoStream = demuxer.video();
    const audioStream = demuxer.audio();
    const vbsf: BitStreamFilterAPI[] = [];

    const cleanup = async () => {
        signal?.removeEventListener('abort', abortInput);
        wakeDrain();
        try {
            formatContext.interrupt();
        } catch {
            // The context may already be closed.
        }
        for (const filter of vbsf) {
            try {
                filter.close();
            } catch {
                // Ignore filter cleanup errors.
            }
        }
        vbsf.length = 0;
        try {
            await demuxer.close();
        } catch {
            // The demuxer may already be closed.
        }
        try {
            input.destroy();
        } catch {
            // Ignore input cleanup errors.
        }
        vPipe?.end();
        aPipe?.end();
    };

    let vInfo: Omit<DemuxedVideo, 'stream'> | undefined;
    let aInfo: Omit<DemuxedAudio, 'stream'> | undefined;
    let vPipe: PassThrough | undefined;
    let aPipe: PassThrough | undefined;

    try {
        if (videoStream) {
            const codecId = Number(videoStream.codecpar.codecId);
            if (!ALLOWED_VIDEO_CODECS.has(codecId)) {
                throw new Error(
                    `Video codec ${avGetCodecName(codecId as never) ?? codecId} is not allowed`
                );
            }
            if (codecId === AV_CODEC_ID_H264) {
                vbsf.push(BitStreamFilterAPI.create('h264_mp4toannexb', videoStream));
                vbsf.push(
                    BitStreamFilterAPI.create('filter_units', videoStream, {
                        options: { remove_types: String(H264_AUD_NAL_TYPE) },
                    })
                );
                vbsf.push(
                    BitStreamFilterAPI.create('dump_extra', videoStream, {
                        options: { freq: 'keyframe' },
                    })
                );
            } else if (codecId === AV_CODEC_ID_HEVC) {
                vbsf.push(BitStreamFilterAPI.create('hevc_mp4toannexb', videoStream));
                vbsf.push(
                    BitStreamFilterAPI.create('filter_units', videoStream, {
                        options: { remove_types: String(H265_AUD_NAL_TYPE) },
                    })
                );
                vbsf.push(
                    BitStreamFilterAPI.create('dump_extra', videoStream, {
                        options: { freq: 'keyframe' },
                    })
                );
            } else {
                vbsf.push(BitStreamFilterAPI.create('null', videoStream));
            }
            vPipe = new PassThrough({
                objectMode: true,
                writableHighWaterMark: PIPE_HIGH_WATER_MARK,
            });
            const guessedRate = avGuessFrameRate(videoStream);
            const rateNum = guessedRate.num || videoStream.codecpar.frameRate.num;
            const rateDen = guessedRate.den || videoStream.codecpar.frameRate.den;
            vInfo = {
                index: videoStream.index,
                codec: codecId,
                codecpar: videoStream.codecpar,
                width: videoStream.codecpar.width ?? 0,
                height: videoStream.codecpar.height ?? 0,
                framerate_num: rateNum,
                framerate_den: rateDen,
                avStream: videoStream,
            };
        }

        if (audioStream) {
            const codecId = Number(audioStream.codecpar.codecId);
            if (codecId !== AV_CODEC_ID_OPUS) {
                throw new Error(
                    `Audio codec ${avGetCodecName(codecId as never) ?? codecId} is not allowed`
                );
            }
            aPipe = new PassThrough({
                objectMode: true,
                writableHighWaterMark: PIPE_HIGH_WATER_MARK,
            });
            aInfo = {
                index: audioStream.index,
                codec: codecId,
                codecpar: audioStream.codecpar,
                sample_rate: audioStream.codecpar.sampleRate || 0,
                avStream: audioStream,
            };
        }
    } catch (error) {
        await cleanup();
        throw error;
    }

    const applyBitStreamFilters = async (
        packet: Packet | null,
        filters: BitStreamFilterAPI[]
    ): Promise<Array<Packet | null>> => {
        let packets: Array<Packet | null> = [packet];
        for (const filter of filters) {
            const next: Array<Packet | null> = [];
            for (const current of packets) {
                for (const output of await filter.filterAll(current)) {
                    next.push(output);
                }
                current?.free();
            }
            if (!packet) next.push(null);
            packets = next;
        }
        return packets;
    };

    let closing = false;
    let readPromise: Promise<void> | null = null;
    let finalized = false;
    const finalize = async () => {
        if (finalized) return;
        finalized = true;
        closing = true;
        await cleanup();
    };

    const waitForDrain = (pipe: PassThrough): Promise<void> => {
        if (pipe.destroyed || pipe.writableEnded) return Promise.resolve();
        return new Promise<void>(resolve => {
            const done = () => {
                pipe.off('drain', done);
                pipe.off('close', done);
                pipe.off('error', done);
                wakeDrainWaiters.delete(done);
                resolve();
            };
            wakeDrainWaiters.add(done);
            pipe.once('drain', done);
            pipe.once('close', done);
            pipe.once('error', done);
        });
    };

    const writePacket = async (pipe: PassThrough, packet: Packet) => {
        if (closing || pipe.destroyed) {
            packet.free();
            return;
        }
        if (!pipe.write(packet)) {
            await waitForDrain(pipe);
        }
    };

    const close = async () => {
        if (closing && readPromise) {
            await readPromise.catch(() => undefined);
        }
        if (!closing) {
            closing = true;
            wakeDrain();
            try {
                formatContext.interrupt();
            } catch {
                // The context may already be closed.
            }
            try {
                input.destroy();
            } catch {
                // The input may already be closed.
            }
            await readPromise?.catch(() => undefined);
        }
        await finalize();
    };

    readPromise = (async () => {
        const packet = new Packet();
        packet.alloc();
        try {
            while (!closing && !signal?.aborted) {
                const ret = await formatContext.readFrame(packet);
                if (closing || signal?.aborted) break;
                if (ret === AVERROR_EAGAIN) {
                    await sleep(10);
                    continue;
                }
                if (ret < 0) {
                    if (ret === AVERROR_EOF && vPipe) {
                        const flushed = await applyBitStreamFilters(null, vbsf);
                        for (const output of flushed) {
                            if (output) await writePacket(vPipe, output);
                        }
                    }
                    break;
                }

                const streamIndex = packet.streamIndex;
                const stream =
                    streams.find(candidate => candidate.index === streamIndex) ?? undefined;
                if (stream) {
                    packet.timeBase = stream.timeBase;
                    processor.ptsWrapAroundCorrection?.(packet, stream);
                    processor.timestampDiscontinuityProcess?.(packet, stream);
                    processor.dtsPredict?.(packet, stream);
                }

                if (vInfo && streamIndex === vInfo.index && vPipe) {
                    const clone = packet.clone();
                    if (clone) {
                        const filtered = await applyBitStreamFilters(clone, vbsf);
                        for (const output of filtered) {
                            if (output) await writePacket(vPipe, output);
                        }
                    }
                } else if (aInfo && streamIndex === aInfo.index && aPipe) {
                    const clone = packet.clone();
                    if (clone) {
                        if (clone.duration === 0n && clone.data && clone.data.length > 0) {
                            clone.duration = BigInt(parseOpusPacketDuration(clone.data));
                        }
                        await writePacket(aPipe, clone);
                    }
                }
                packet.unref();
            }
        } catch {
            // Read errors and aborts end the source; the caller observes stream end.
        } finally {
            packet.free();
            await finalize();
        }
    })();

    const video =
        vInfo && vPipe
            ? {
                  ...vInfo,
                  stream: vPipe,
              }
            : undefined;
    const audio =
        aInfo && aPipe
            ? {
                  ...aInfo,
                  stream: aPipe,
              }
            : undefined;

    return { video, audio, close };
}
