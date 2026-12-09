import type { Readable } from 'node:stream';
import { demux, Encoders, prepareStream, Streamer } from '@dank074/discord-video-stream';
import { shouldFallbackToSoftware, type VideoEncoderKind } from './encoder';
import { AudioStream, VideoStream } from './media-stream';
import { appendFfmpegLine, AUDIO_SYNC_OPTIONS, audioSyncOffsetMs, KEYFRAME_OPTIONS, NVENC_REALTIME_OPTIONS, REALTIME_VIDEO_OPTIONS, profileOutputOptions, type FfmpegProfile } from './ffmpeg';
import { getLogger } from '../../utils/logger';
import { redactSecrets } from '../../utils/redact';
import type { StreamResult } from './index';

const logger = getLogger();

type StreamConnection = Awaited<ReturnType<Streamer['createStream']>>;
type VideoCodec = 'H264' | 'H265' | 'VP8' | 'VP9' | 'AV1';
type FfmpegProcess = Promise<unknown> & {
    kill: (signal?: NodeJS.Signals | number) => boolean;
};

const VIDEO_CODECS: Record<number, VideoCodec> = {
    27: 'H264',
    173: 'H265',
    139: 'VP8',
    167: 'VP9',
    225: 'AV1',
};

export interface PersistentStreamOptions {
    noTranscoding: boolean;
    bitrateVideo: number;
    bitrateVideoMax: number;
    encoder: ReturnType<typeof Encoders.software>;
    encoderKind: VideoEncoderKind;
    fallbackEncoder?: ReturnType<typeof Encoders.software>;
    inputOptions: string[];
    ffmpegProfile: FfmpegProfile;
    headers: Record<string, string>;
    /** Cap the re-encode height. Discord does not need more than 1080p. */
    maxHeight?: number;
    /** Replaces the library's height-only scale filter with a capped box. */
    scaleFilter?: string;
    /** Recover a stalled source at its last known playback position. */
    onStall?: (stalledForMs: number) => Promise<boolean>;
}

interface ActiveSource {
    output: Readable;
    video: Readable;
    audio: Readable | null;
    abort: AbortController;
    process: FfmpegProcess;
    error: string | null;
    ended: boolean;
    startedAt: number;
    lastVideoPacketAt: number;
    lastAudioPacketAt: number;
    videoPacketGapCount: number;
    videoPacketGapTotalMs: number;
    maxVideoPacketGapMs: number;
    audioPacketGapCount: number;
    audioPacketGapTotalMs: number;
    maxAudioPacketGapMs: number;
    hasAudio: boolean;
    watchdog: ReturnType<typeof setInterval> | null;
    recoveryInFlight: boolean;
}

/**
 * Owns one Discord stream connection and swaps the FFmpeg source underneath it.
 * Seeking therefore keeps the stream alive instead of deleting and recreating
 * it, which would make viewers drop and rejoin the stream.
 */
export class PersistentStream {
    private connection: StreamConnection | null = null;
    private videoStream: VideoStream | null = null;
    private audioStream: AudioStream | null = null;
    private source: ActiveSource | null = null;
    private options: PersistentStreamOptions | null = null;
    private resolveSession: ((result: StreamResult) => void) | null = null;
    private stopped = false;
    private swapping = false;
    private videoCodec: VideoCodec | null = null;
    private paused = false;
    private recoveryAttempts = 0;
    private queue: Promise<void> = Promise.resolve();
    private metricsInterval: ReturnType<typeof setInterval> | null = null;
    private metricsWindowStartedAt = 0;
    private softwareFallbackAttempted = false;

    constructor(private readonly streamer: Streamer) {}

    get active(): boolean {
        return this.options !== null && !this.stopped;
    }

    /**
     * Creates the Discord stream and starts the first source.
     */
    async start(url: string, options: PersistentStreamOptions): Promise<StreamResult> {
        this.options = options;
        this.stopped = false;
        this.paused = false;
        this.recoveryAttempts = 0;
        this.softwareFallbackAttempted = false;
        const session = new Promise<StreamResult>(resolve => {
            this.resolveSession = resolve;
        });

        try {
            await this.enqueue(async () => {
                if (this.stopped) throw new Error('Media stream is not active');
                this.connection = await this.streamer.createStream();
                await this.startSource(url, true);
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.error(`Media stream failed to start: ${redactSecrets(message)}`);
            this.stopped = true;
            await this.enqueue(async () => {
                await this.stopSource();
                this.cleanupConnection();
            });
            this.resolveSession = null;
            return { aborted: false, error: message };
        }

        return session;
    }

    /**
     * Replaces the current source while keeping the same Discord stream.
     */
    async replace(url: string, inputOptions?: string[]): Promise<void> {
        if (!this.active) {
            throw new Error('Media stream is not active');
        }
        await this.enqueue(async () => {
            if (!this.connection || this.stopped || !this.options) {
                throw new Error('Media stream is not active');
            }
            this.swapping = true;
            if (inputOptions) {
                this.options.inputOptions = [...inputOptions];
            }
            logger.info('Replacing media source and keeping the Discord stream open');
            try {
                await this.stopSource();
                await this.startSource(url, false);
                this.videoStream?.resumePacing();
                this.audioStream?.resumePacing();
            } catch (error) {
                this.stopped = true;
                await this.stopSource();
                this.cleanupConnection();
                const message = error instanceof Error ? error.message : String(error);
                this.resolveSession?.({ aborted: false, error: message });
                this.resolveSession = null;
                throw error;
            } finally {
                this.swapping = false;
            }
        });
    }

    pause(): boolean {
        if (!this.source) return false;
        this.videoStream?.pausePacing();
        this.audioStream?.pausePacing();
        if (!this.source.process.kill('SIGSTOP')) {
            this.videoStream?.resumePacing();
            this.audioStream?.resumePacing();
            return false;
        }
        this.paused = true;
        return true;
    }

    resume(): boolean {
        if (!this.source) return false;
        if (!this.source.process.kill('SIGCONT')) {
            return false;
        }
        this.paused = false;
        this.videoStream?.resumePacing();
        this.audioStream?.resumePacing();
        return true;
    }

    async stop(): Promise<void> {
        if (!this.options && !this.connection && !this.resolveSession) return;
        this.stopped = true;
        await this.enqueue(async () => {
            await this.stopSource();
            await this.videoStream?.idle();
            await this.audioStream?.idle();
            this.cleanupConnection();
        });
        const resolve = this.resolveSession;
        this.resolveSession = null;
        resolve?.({ aborted: true, error: null });
    }

    /**
     * Serializes starts, swaps, and stops so a seek issued during startup waits
     * for the first source instead of racing it.
     */
    private enqueue(task: () => Promise<void>): Promise<void> {
        const run = this.queue.then(task, task);
        this.queue = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    private async startSource(url: string, initial: boolean): Promise<void> {
        if (!this.options) throw new Error('Media stream options are missing');
        const connection = this.connection;
        if (!connection) throw new Error('Discord stream connection is not active');

        const abort = new AbortController();
        const prepared = prepareStream(
            url,
            {
                noTranscoding: this.options.noTranscoding,
                width: -2,
                height: this.options.maxHeight ?? -2,
                bitrateVideo: this.options.bitrateVideo,
                bitrateVideoMax: this.options.bitrateVideoMax,
                videoCodec: 'H264',
                encoder: this.options.encoder,
                customInputOptions: this.options.inputOptions,
                customHeaders: this.options.headers,
                customFfmpegFlags: [
                    ...(this.options.scaleFilter && !this.options.noTranscoding
                        ? ['-vf', this.options.scaleFilter]
                        : []),
                    ...(!this.options.noTranscoding ? REALTIME_VIDEO_OPTIONS : []),
                    ...(!this.options.noTranscoding && this.options.encoderKind === 'nvenc' ? NVENC_REALTIME_OPTIONS : []),
                    ...(!this.options.noTranscoding ? KEYFRAME_OPTIONS : []),
                    ...(!this.options.noTranscoding ? AUDIO_SYNC_OPTIONS : []),
                    ...profileOutputOptions(this.options.ffmpegProfile),
                ],
            },
            abort.signal
        );
        const ffmpeg = prepared.promise as FfmpegProcess;
        const ffmpegLog: string[] = [];
        let ffmpegTailLogged = false;
        let videoPacketSeen = false;
        const logFfmpegTail = () => {
            if (ffmpegTailLogged || ffmpegLog.length === 0) return;
            ffmpegTailLogged = true;
            logger.error(
                `Last media FFmpeg output:\n${ffmpegLog.map(line => redactSecrets(line)).join('\n')}`
            );
        };
        prepared.command.on('stderr', (line: string) => appendFfmpegLine(ffmpegLog, line));
        ffmpeg.catch(() => {
            // Mark the rejection handled until the source exists.
        });

        try {
            const demuxed = await withTimeout(
                demux(prepared.output, { format: 'nut' }),
                60_000,
                'Timed out waiting for the media source to initialize'
            );
            if (!demuxed.video) {
                throw new Error('No video stream in media');
            }
            if (this.stopped || this.connection !== connection) {
                throw new Error('Media stream is not active');
            }

            const codec = VIDEO_CODECS[Number(demuxed.video.codec)] ?? 'H264';
            const fps = Math.max(
                1,
                Math.round(demuxed.video.framerate_num / Math.max(1, demuxed.video.framerate_den))
            );
            logger.info(
                `Media video: ${codec} ${demuxed.video.width}x${demuxed.video.height} at ${fps} fps`
            );
            if (initial) {
                this.videoCodec = codec;
                connection.setPacketizer(codec);
                connection.mediaConnection.setSpeaking(true);
                connection.mediaConnection.setVideoAttributes(true, {
                    width: demuxed.video.width,
                    height: demuxed.video.height,
                    fps,
                });
                this.videoStream = new VideoStream(connection);
            } else if (codec !== this.videoCodec) {
                throw new Error('Media source changed its video codec');
            }

            const videoStream = this.videoStream;
            if (!videoStream) throw new Error('Media video stream is not active');
            // Re-arm the video first-frame signal for every source (including
            // seeks and subtitle-track swaps), then gate this source's audio on it.
            videoStream.reset();
            if (demuxed.audio) {
                this.audioStream ??= new AudioStream(connection, audioSyncOffsetMs(), videoStream.firstFrameSent);
                this.audioStream.reset(videoStream.firstFrameSent);
            }

            const source: ActiveSource = {
                output: prepared.output,
                video: demuxed.video.stream,
                audio: demuxed.audio?.stream ?? null,
                abort,
                process: ffmpeg,
                error: null,
                ended: false,
                startedAt: Date.now(),
                lastVideoPacketAt: Date.now(),
                lastAudioPacketAt: Date.now(),
                videoPacketGapCount: 0,
                videoPacketGapTotalMs: 0,
                maxVideoPacketGapMs: 0,
                audioPacketGapCount: 0,
                audioPacketGapTotalMs: 0,
                maxAudioPacketGapMs: 0,
                hasAudio: Boolean(demuxed.audio),
                watchdog: null,
                recoveryInFlight: false,
            };
            this.source = source;
            source.video.on('data', () => {
                videoPacketSeen = true;
                const now = Date.now();
                const gap = Math.max(0, now - source.lastVideoPacketAt);
                source.videoPacketGapCount++;
                source.videoPacketGapTotalMs += gap;
                source.maxVideoPacketGapMs = Math.max(source.maxVideoPacketGapMs, gap);
                source.lastVideoPacketAt = now;
            });
            source.audio?.on('data', () => {
                const now = Date.now();
                const gap = Math.max(0, now - source.lastAudioPacketAt);
                source.audioPacketGapCount++;
                source.audioPacketGapTotalMs += gap;
                source.maxAudioPacketGapMs = Math.max(source.maxAudioPacketGapMs, gap);
                source.lastAudioPacketAt = now;
            });
            source.watchdog = setInterval(() => { void this.checkSourceHealth(source); }, 5_000);
            source.watchdog.unref();
            const finish = () => {
                if (source.ended) return;
                source.ended = true;
                if (this.source !== source) return;
                void this.handleSourceEnd(source);
            };

            ffmpeg.catch((error: unknown) => {
                if (!abort.signal.aborted) {
                    source.error ??= String(error);
                    logFfmpegTail();
                }
            });
            source.video.once('end', finish);
            source.video.once('error', (error: Error) => {
                source.error ??= String(error);
                finish();
            });
            source.video.once('close', finish);
            source.audio?.once('error', (error: Error) => {
                source.error ??= String(error);
                finish();
            });

            source.video.pipe(videoStream, { end: false });
            if (source.audio && this.audioStream) {
                source.audio.pipe(this.audioStream, { end: false });
            }
            this.startMetricsReporting();
        } catch (error) {
            abort.abort();
            try {
                await ffmpeg;
            } catch {
                // The aborted FFmpeg process is expected to fail.
            }
            // A failure after demux setup can still leave pipes and a watchdog
            // attached. Tear down that source before retrying or returning.
            if (this.source?.abort === abort) {
                await this.stopSource();
            } else {
                prepared.output.destroy();
            }
            logFfmpegTail();
            const failureDetails = `${String(error)}\n${ffmpegLog.join('\n')}`;
            if (
                this.options?.fallbackEncoder &&
                shouldFallbackToSoftware(
                    this.options.encoderKind,
                    failureDetails,
                    videoPacketSeen,
                    this.softwareFallbackAttempted
                )
            ) {
                const failedEncoder = this.options.encoderKind;
                this.softwareFallbackAttempted = true;
                this.options.encoder = this.options.fallbackEncoder;
                this.options.encoderKind = 'software';
                logger.warn(`Hardware encoder ${failedEncoder} failed before video startup; retrying with software encoding`);
                return this.startSource(url, initial);
            }
            throw error;
        }
    }

    /** Detects stalled audio/video and asks the media service to restart at the last position. */
    private async checkSourceHealth(source: ActiveSource): Promise<void> {
        if (this.source !== source || this.stopped || this.paused || this.swapping || source.recoveryInFlight) return;
        const now = Date.now();
        if (now - source.startedAt >= 60_000) this.recoveryAttempts = 0;
        const stalledForMs = getStreamStallDurationMs(now, source.lastVideoPacketAt, source.lastAudioPacketAt, source.hasAudio);
        if (stalledForMs === null) return;

        source.recoveryInFlight = true;
        this.swapping = true;
        this.recoveryAttempts++;
        logger.warn('Media source stalled for ' + Math.round(stalledForMs / 1000) + 's; recovery attempt ' + this.recoveryAttempts + '/2');
        let recovered = false;
        try {
            if (this.recoveryAttempts <= 2 && this.options?.onStall) recovered = await this.options.onStall(stalledForMs);
        } catch (error) {
            logger.warn('Media source recovery failed: ' + redactSecrets(String(error)));
        } finally {
            this.swapping = false;
        }
        if (recovered && this.source !== source) {
            logger.info('Media source recovered; continuing the existing Discord stream');
            return;
        }
        if (this.source !== source || this.stopped) return;
        source.error = 'Media source stopped producing ' + (source.hasAudio ? 'audio/video' : 'video') + ' packets; automatic recovery failed';
        void this.handleSourceEnd(source);
    }

    private async handleSourceEnd(source: ActiveSource): Promise<void> {
        if (this.source !== source || this.swapping || this.stopped) return;

        await this.videoStream?.idle();
        await this.audioStream?.idle();
        if (this.source !== source || this.swapping || this.stopped) return;

        const error = source.error;
        await this.stopSource();
        this.cleanupConnection();
        this.resolveSession?.({ aborted: false, error });
        this.resolveSession = null;
    }

    private async stopSource(): Promise<void> {
        const source = this.source;
        this.source = null;
        if (!source) return;
        source.ended = true;
        if (source.watchdog) {
            clearInterval(source.watchdog);
            source.watchdog = null;
        }
        try {
            source.process.kill('SIGCONT');
        } catch {
            // The process may already have exited.
        }
        source.abort.abort();
        if (this.videoStream) source.video.unpipe(this.videoStream);
        if (this.audioStream) source.audio?.unpipe(this.audioStream);
        source.video.destroy();
        source.audio?.destroy();
        source.output.destroy();
        this.videoStream?.reset();
        this.audioStream?.reset();
        try {
            await source.process;
        } catch {
            // The process was aborted.
        }
    }

    private startMetricsReporting(): void {
        if (this.metricsInterval) return;
        this.metricsWindowStartedAt = performance.now();
        this.metricsInterval = setInterval(() => {
            const now = performance.now();
            const windowSeconds = Math.max(0.001, (now - this.metricsWindowStartedAt) / 1000);
            this.metricsWindowStartedAt = now;
            for (const stream of [this.videoStream, this.audioStream]) {
                if (!stream) continue;
                const metrics = stream.getMetrics(true);
                if (metrics.framesSubmitted === 0) continue;
                const averageSendMs = metrics.sendTimeMs / metrics.framesSubmitted;
                const framesPerSecond = metrics.framesSubmitted / windowSeconds;
                logger.info(
                    `Discord ${metrics.track} delivery: ${metrics.framesSubmitted} frames submitted (${framesPerSecond.toFixed(1)} fps over ${windowSeconds.toFixed(1)}s), ` +
                    `send-call avg/max ${averageSendMs.toFixed(2)}/${metrics.maxSendTimeMs.toFixed(2)}ms, ` +
                    `paced ${metrics.pacedFrames}, late ${metrics.lateFrames}, ` +
                    `late total/max ${metrics.latenessMs.toFixed(1)}/${metrics.maxLatenessMs.toFixed(1)}ms`
                );
            }
            const source = this.source;
            if (source && source.videoPacketGapCount > 0) {
                const videoAverage = source.videoPacketGapTotalMs / source.videoPacketGapCount;
                const audioAverage = source.audioPacketGapCount > 0
                    ? source.audioPacketGapTotalMs / source.audioPacketGapCount
                    : 0;
                logger.info(
                    `FFmpeg demux packet gaps: video avg/max ${videoAverage.toFixed(1)}/${source.maxVideoPacketGapMs.toFixed(1)}ms` +
                    (source.hasAudio
                        ? `, audio avg/max ${audioAverage.toFixed(1)}/${source.maxAudioPacketGapMs.toFixed(1)}ms`
                        : '')
                );
                source.videoPacketGapCount = 0;
                source.videoPacketGapTotalMs = 0;
                source.maxVideoPacketGapMs = 0;
                source.audioPacketGapCount = 0;
                source.audioPacketGapTotalMs = 0;
                source.maxAudioPacketGapMs = 0;
            }
            const videoPts = this.videoStream?.pts;
            const audioPts = this.audioStream?.pts;
            if (videoPts !== undefined && audioPts !== undefined) {
                const offsetMs = videoPts - audioPts;
                const relation = offsetMs >= 0 ? 'ahead of' : 'behind';
                logger.info(
                    `Discord A/V PTS offset: video ${relation} audio by ${Math.abs(offsetMs).toFixed(1)}ms`
                );
            }
        }, 30_000);
        this.metricsInterval.unref();
    }

    private cleanupConnection(): void {
        if (this.metricsInterval) {
            clearInterval(this.metricsInterval);
            this.metricsInterval = null;
        }
        this.metricsWindowStartedAt = 0;
        const connection = this.connection;
        this.connection = null;
        this.options = null;
        this.videoCodec = null;
        this.videoStream?.destroy();
        this.audioStream?.destroy();
        this.videoStream = null;
        this.audioStream = null;
        if (!connection) return;
        try {
            connection.mediaConnection.setSpeaking(false);
            connection.mediaConnection.setVideoAttributes(false);
        } catch {
            // The connection may already be closed.
        }
        this.streamer.stopStream();
    }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export function getStreamStallDurationMs(
    now: number,
    lastVideoPacketAt: number,
    lastAudioPacketAt: number,
    hasAudio: boolean,
    thresholdMs = 30_000
): number | null {
    const videoGap = Math.max(0, now - lastVideoPacketAt);
    const audioGap = hasAudio ? Math.max(0, now - lastAudioPacketAt) : 0;
    const stalledFor = Math.max(videoGap, audioGap);
    return stalledFor >= thresholdMs ? stalledFor : null;
}
