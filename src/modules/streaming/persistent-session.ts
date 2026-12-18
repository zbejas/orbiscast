import type { Readable } from 'node:stream';
import { Encoders, prepareStream, Streamer } from '@dank074/discord-video-stream';
import { AudioStream, VideoStream } from './media-stream';
import { demuxStream, type DemuxedMedia } from './demux-stream';
import {
    appendFfmpegLine,
    buildAudioStreamMapOptions,
    KEYFRAME_OPTIONS,
    OUTPUT_FLUSH_OPTIONS,
} from './ffmpeg';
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
    inputOptions: string[];
    headers: Record<string, string>;
    /** Set false only for tests that cannot bind the FFmpeg ZMQ audio port. */
    includeAudio?: boolean;
    /** Cap the re-encode height. Discord does not need more than 1080p. */
    maxHeight?: number;
    /** Replaces the library's height-only scale filter with a capped box. */
    scaleFilter?: string;
    /** Additional generic output/mux options from the FFmpeg profile. */
    outputOptions?: string[];
    /** Zero-based selected audio stream ordinal for direct-file playback. */
    audioStreamIndex?: number | null;
    /** A/V pacing offset in ms. Positive delays audio; clamped to -5000..5000. */
    avSyncMs?: number;
    /** Watchdog timeout for media-only stall detection. Defaults to 30000ms. */
    stallTimeoutMs?: number;
    /**
     * Called when video makes no progress for `stallTimeoutMs` while active
     * and not paused. Receives how long the source has been stalled. Return
     * false or reject to rearm the watchdog for another attempt; resolve to
     * keep the episode suppressed until progress or a source replace. The
     * watchdog is disabled when this callback is absent.
     */
    onStall?: (info: { stalledMs: number }) => void | boolean | Promise<void | boolean>;
}

/** Default media stall watchdog threshold. */
export const STALL_TIMEOUT_DEFAULT_MS = 30_000;

interface ActiveSource {
    output: Readable;
    video: Readable;
    audio: Readable | null;
    demux: DemuxedMedia;
    abort: AbortController;
    process: FfmpegProcess;
    error: string | null;
    ended: boolean;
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
    private pendingAbort: AbortController | null = null;
    private queue: Promise<void> = Promise.resolve();
    private paused = false;
    private stallTimer: ReturnType<typeof setTimeout> | null = null;
    private stallNotified = false;
    private lastVideoProgressAt = Date.now();

    constructor(private readonly streamer: Streamer) {}

    private readonly handleVideoProgress = (): void => {
        if (this.stopped || this.paused) return;
        this.lastVideoProgressAt = Date.now();
        this.resetStallWatchdog();
        this.armStallWatchdog();
    };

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
        this.resetStallWatchdog();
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
            const stopped = this.stopped;
            const message = error instanceof Error ? error.message : String(error);
            if (!stopped) {
                logger.error(`Media stream failed to start: ${redactSecrets(message)}`);
            }
            this.stopped = true;
            await this.enqueue(async () => {
                await this.stopSource();
                this.cleanupConnection();
            });
            this.resolveSession = null;
            return stopped
                ? { aborted: true, error: null }
                : { aborted: false, error: message };
        }

        return session;
    }

    /**
     * Replaces the current source while keeping the same Discord stream.
     */
    async replace(
        url: string,
        inputOptions?: string[],
        audioStreamIndex?: number | null
    ): Promise<void> {
        if (!this.active) {
            throw new Error('Media stream is not active');
        }
        await this.enqueue(async () => {
            if (!this.connection || this.stopped || !this.options) {
                throw new Error('Media stream is not active');
            }
            this.swapping = true;
            if (inputOptions !== undefined) {
                this.options.inputOptions = [...inputOptions];
            }
            if (audioStreamIndex !== undefined) {
                this.options.audioStreamIndex = audioStreamIndex;
            }
            logger.info('Replacing media source and keeping the Discord stream open');
            try {
                this.resetStallWatchdog();
                // A replacement starts a fresh FFmpeg process that is not
                // SIGSTOPped, so clear any previous pause state.
                this.paused = false;
                await this.stopSource();
                if (this.stopped) {
                    throw new Error('Media stream is not active');
                }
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
        this.resetStallWatchdog();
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
        this.resetStallWatchdog();
        this.armStallWatchdog();
        return true;
    }

    async stop(): Promise<void> {
        if (!this.options && !this.connection && !this.resolveSession) return;
        this.stopped = true;
        this.paused = false;
        this.resetStallWatchdog();
        this.pendingAbort?.abort();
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
        if (this.stopped) throw new Error('Media stream is not active');
        const connection = this.connection;
        if (!connection) throw new Error('Discord stream connection is not active');

        const abort = new AbortController();
        this.pendingAbort = abort;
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
                includeAudio: this.options.includeAudio,
                customInputOptions: this.options.inputOptions,
                customHeaders: this.options.headers,
                customFfmpegFlags: [
                    ...(this.options.scaleFilter && !this.options.noTranscoding
                        ? ['-vf', this.options.scaleFilter]
                        : []),
                    ...(this.options.outputOptions ?? []),
                    ...buildAudioStreamMapOptions(this.options.audioStreamIndex),
                    ...OUTPUT_FLUSH_OPTIONS,
                    ...KEYFRAME_OPTIONS,
                ],
            },
            abort.signal
        );
        const ffmpeg = prepared.promise as FfmpegProcess;
        const ffmpegLog: string[] = [];
        let ffmpegTailLogged = false;
        const logFfmpegTail = () => {
            if (ffmpegTailLogged || ffmpegLog.length === 0) return;
            ffmpegTailLogged = true;
            logger.error(
                `Last media FFmpeg output:\n${ffmpegLog.map(line => redactSecrets(line)).join('\n')}`
            );
        };
        prepared.command.on('stderr', (line: string) => appendFfmpegLine(ffmpegLog, line));

        let source: ActiveSource | null = null;
        let demux: DemuxedMedia | null = null;
        const destroyOutput = () => {
            // Destroying the output wakes a demuxer that is waiting on a failed
            // or cancelled FFmpeg process instead of leaving it pending forever.
            if (!prepared.output.destroyed) {
                prepared.output.destroy();
            }
        };
        const killProcess = () => {
            try {
                ffmpeg.kill('SIGKILL');
            } catch {
                // The process may already have exited.
            }
        };
        const abortSource = () => {
            killProcess();
            destroyOutput();
        };
        abort.signal.addEventListener('abort', abortSource, { once: true });

        ffmpeg.catch((error: unknown) => {
            if (abort.signal.aborted) return;
            if (source) {
                source.error ??= String(error);
            }
            logFfmpegTail();
            destroyOutput();
        });

        try {
            demux = await demuxStream(prepared.output, { format: 'nut', signal: abort.signal });
            if (!demux.video) {
                throw new Error('No video stream in media');
            }
            if (this.stopped || this.connection !== connection) {
                throw new Error('Media stream is not active');
            }

            const codec = VIDEO_CODECS[Number(demux.video.codec)] ?? 'H264';
            const fps = Math.max(
                1,
                Math.round(demux.video.framerate_num / Math.max(1, demux.video.framerate_den))
            );
            logger.info(
                `Media video: ${codec} ${demux.video.width}x${demux.video.height} at ${fps} fps`
            );
            if (initial) {
                this.videoCodec = codec;
                connection.setPacketizer(codec);
                connection.mediaConnection.setSpeaking(true);
                connection.mediaConnection.setVideoAttributes(true, {
                    width: demux.video.width,
                    height: demux.video.height,
                    fps,
                });
                this.videoStream = new VideoStream(connection);
            } else if (codec !== this.videoCodec) {
                throw new Error('Media source changed its video codec');
            }

            const videoStream = this.videoStream;
            if (!videoStream) throw new Error('Media video stream is not active');

            const avSyncMs = this.options.avSyncMs ?? 0;
            if (demux.audio) {
                this.audioStream ??= new AudioStream(connection);
                this.audioStream.setSyncOffsetMs(Math.max(0, avSyncMs));
                this.audioStream.reset();
                videoStream.syncStream = this.audioStream;
            } else {
                videoStream.syncStream = undefined;
            }
            videoStream.setSyncOffsetMs(Math.max(0, -avSyncMs));
            videoStream.reset();

            source = {
                output: prepared.output,
                video: demux.video.stream,
                audio: demux.audio?.stream ?? null,
                demux,
                abort,
                process: ffmpeg,
                error: null,
                ended: false,
            };
            this.source = source;
            const activeSource = source;
            const finish = () => {
                if (activeSource.ended) return;
                activeSource.ended = true;
                if (this.source !== activeSource) return;
                void this.handleSourceEnd(activeSource);
            };

            source.video.once('end', finish);
            source.video.once('error', (error: Error) => {
                activeSource.error ??= String(error);
                finish();
            });
            source.video.once('close', finish);
            source.audio?.once('error', (error: Error) => {
                activeSource.error ??= String(error);
            });

            source.video.pipe(videoStream, { end: false });
            source.video.on('data', this.handleVideoProgress);
            if (source.audio && this.audioStream) {
                source.audio.pipe(this.audioStream, { end: false });
            }
            if (!this.paused) {
                this.lastVideoProgressAt = Date.now();
                this.resetStallWatchdog();
                this.armStallWatchdog();
            }
        } catch (error) {
            abort.abort();
            if (demux && this.source?.demux !== demux) {
                await demux.close().catch(() => undefined);
            }
            try {
                await ffmpeg;
            } catch {
                // The aborted FFmpeg process is expected to fail.
            }
            logFfmpegTail();
            throw error;
        } finally {
            abort.signal.removeEventListener('abort', abortSource);
            if (this.pendingAbort === abort) {
                this.pendingAbort = null;
            }
        }
    }

    private async handleSourceEnd(source: ActiveSource): Promise<void> {
        if (this.source !== source || this.swapping || this.stopped) return;

        this.resetStallWatchdog();
        // Release any frame waiting on audio sync before idling: the source has
        // no more timestamps to advance the other stream.
        this.videoStream?.reset();
        this.audioStream?.reset();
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
        this.resetStallWatchdog();
        if (!source) return;
        source.ended = true;
        source.video.off('data', this.handleVideoProgress);
        try {
            source.process.kill('SIGKILL');
        } catch {
            // The process may already have exited.
        }
        source.abort.abort();
        if (this.videoStream) source.video.unpipe(this.videoStream);
        if (this.audioStream) source.audio?.unpipe(this.audioStream);
        source.video.destroy();
        source.audio?.destroy();
        source.output.destroy();
        await source.demux.close().catch(() => undefined);
        this.videoStream?.reset();
        this.audioStream?.reset();
        try {
            await source.process;
        } catch {
            // The process was aborted.
        }
    }

    private armStallWatchdog(): void {
        const options = this.options;
        if (!options?.onStall || this.stopped || this.paused || this.stallNotified) return;
        if (!this.source || this.swapping) return;
        if (this.stallTimer) clearTimeout(this.stallTimer);
        const timeout = options.stallTimeoutMs ?? STALL_TIMEOUT_DEFAULT_MS;
        if (!Number.isFinite(timeout) || timeout <= 0) {
            this.stallTimer = null;
            return;
        }
        this.stallTimer = setTimeout(() => {
            this.stallTimer = null;
            if (this.stopped || this.paused || this.swapping || !this.source || !this.options?.onStall) {
                return;
            }
            if (this.stallNotified) return;
            this.stallNotified = true;
            const onStall = this.options.onStall;
            const stalledMs = Math.max(timeout, Date.now() - this.lastVideoProgressAt);
            const retry = (error?: unknown) => {
                if (error !== undefined) {
                    logger.warn(
                        `Media stall callback failed: ${error instanceof Error ? error.message : String(error)}`
                    );
                }
                this.stallNotified = false;
                if (!this.stopped && !this.paused && !this.swapping && this.source) {
                    this.armStallWatchdog();
                }
            };
            try {
                const result = onStall({ stalledMs });
                if (result && typeof (result as Promise<void | boolean>).then === 'function') {
                    void Promise.resolve(result).then(
                        recovered => {
                            if (recovered === false) retry();
                        },
                        error => retry(error)
                    );
                } else if (result === false) {
                    retry();
                }
            } catch (error) {
                retry(error);
            }
        }, timeout);
    }

    private resetStallWatchdog(): void {
        if (this.stallTimer) {
            clearTimeout(this.stallTimer);
            this.stallTimer = null;
        }
        this.stallNotified = false;
    }

    private cleanupConnection(): void {
        this.resetStallWatchdog();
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
