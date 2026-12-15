import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

/** Safe bounds for the optional A/V sync pacing offset. */
export const AV_SYNC_MIN_MS = -5000;
export const AV_SYNC_MAX_MS = 5000;

/**
 * Clamps an A/V sync offset to the supported range. Non-finite values become 0.
 *
 * @param ms - Requested offset in milliseconds
 * @returns Offset clamped to -5000..5000
 */
export function clampAvSyncMs(ms: number): number {
    if (!Number.isFinite(ms)) return 0;
    return Math.min(AV_SYNC_MAX_MS, Math.max(AV_SYNC_MIN_MS, Math.round(ms)));
}

/**
 * Reads `ORBISCAST_AV_SYNC_MS`.
 *
 * Positive values delay audio relative to video; negative values make audio
 * lead. The offset is applied as pacing timing in {@link BaseMediaStream}; it
 * does not add or override any FFmpeg audio filter, so the library's `volume`
 * and `azmq` filters remain untouched.
 *
 * @param env - Environment to read
 * @returns Clamped offset in milliseconds, or 0 when unset/invalid
 */
export function getAvSyncOffsetMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.ORBISCAST_AV_SYNC_MS;
    if (raw === undefined || raw.trim() === '') return 0;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 0;
    return clampAvSyncMs(parsed);
}

/**
 * Minimal media packet shape shared by node-av and the Discord packetizer.
 * Adapted from `@dank074/discord-video-stream` (ISC) so the Discord stream can
 * stay open while one FFmpeg source is replaced by another during seek.
 */
export interface MediaPacket {
    data?: Buffer;
    pts: number | bigint;
    duration: number | bigint;
    timeBase: { num: number; den: number };
    free(): void;
}

interface MediaSender {
    sendVideoFrame(frame: Buffer, frametime: number): void;
    sendAudioFrame(frame: Buffer, frametime: number): void;
}

export abstract class BaseMediaStream extends Writable {
    private ptsValue?: number;
    private startTime?: number;
    private startPts?: number;
    private syncEnabled = true;
    private syncStreamValue?: BaseMediaStream;
    private generation = 0;
    private pendingWrites = 0;
    private idleWaiters: Array<() => void> = [];
    private pausedWaiters: Array<() => void> = [];
    private paused = false;
    private syncOffsetMs = 0;
    private firstFramePending = true;

    constructor() {
        super({ objectMode: true, highWaterMark: 0 });
    }

    get pts(): number | undefined {
        return this.ptsValue;
    }

    /**
     * Sets the A/V pacing offset. Positive values delay this stream's first
     * frame and shift its pacing PTS so the sync peer stays aligned while this
     * stream's content runs later in wall-clock time. Negative values are
     * accepted for compatibility but callers should pass the positive delay to
     * the stream that should lag. No FFmpeg audio filter is touched.
     *
     * @param offsetMs - Offset in milliseconds; clamped to -5000..5000
     */
    setSyncOffsetMs(offsetMs: number): void {
        this.syncOffsetMs = Math.max(0, clampAvSyncMs(offsetMs));
    }

    /**
     * Clears pacing state when the source is replaced. Packets still queued
     * from the old source finish their write but no longer affect pacing.
     */
    reset(): void {
        this.generation++;
        this.ptsValue = undefined;
        this.startTime = undefined;
        this.startPts = undefined;
        this.paused = false;
        this.firstFramePending = true;
        this.wakePaused();
    }

    /**
     * Marks the stream as paused. Frames already buffered are held until
     * {@link resumePacing} or {@link reset} runs.
     */
    pausePacing(): void {
        this.paused = true;
    }

    /**
     * Rebases pacing after a pause. Media timestamps may jump while FFmpeg is
     * suspended, so the next frame starts a fresh wall-clock window instead of
     * trying to catch up and playing audio ahead of video.
     */
    resumePacing(): void {
        if (!this.paused) return;
        this.paused = false;
        this.resetTiming();
        this.wakePaused();
    }

    /**
     * Resolves once every queued packet has been written. The Discord stream
     * stays open across source swaps, so end of playback is decided by the
     * source ending and this stream draining, not by ending the writable.
     */
    async idle(): Promise<void> {
        if (this.pendingWrites === 0) return;
        await new Promise<void>(resolve => this.idleWaiters.push(resolve));
    }

    get syncStream(): BaseMediaStream | undefined {
        return this.syncStreamValue;
    }

    set syncStream(stream: BaseMediaStream | undefined) {
        if (stream !== undefined && this === stream.syncStream) {
            throw new Error('Cannot sync two streams with each other');
        }
        this.syncStreamValue = stream;
    }

    protected abstract sendFrame(frame: Buffer, frametime: number): Promise<void>;

    private get isAhead(): boolean {
        const sync = this.syncStreamValue;
        if (this.pts === undefined || sync?.pts === undefined) return false;
        return !sync.writableEnded && !sync.destroyed && this.pts - sync.pts > 20;
    }

    private get isBehind(): boolean {
        const sync = this.syncStreamValue;
        if (this.pts === undefined || sync?.pts === undefined) return false;
        return !sync.writableEnded && !sync.destroyed && this.pts - sync.pts < -20;
    }

    private resetTiming(): void {
        this.startTime = undefined;
        this.startPts = undefined;
    }

    /** Releases frames held by {@link pausePacing}. */
    private wakePaused(): void {
        const waiters = this.pausedWaiters;
        this.pausedWaiters = [];
        for (const resolve of waiters) resolve();
    }

    /** Holds the current frame until playback resumes or the source resets. */
    private async waitWhilePaused(): Promise<void> {
        if (!this.paused) return;
        await new Promise<void>(resolve => this.pausedWaiters.push(resolve));
    }

    override _write(
        frame: MediaPacket,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void
    ): void {
        this.pendingWrites++;
        void this.processFrame(frame)
            .then(
                () => callback(),
                error => callback(error instanceof Error ? error : new Error(String(error)))
            )
            .finally(() => {
                this.pendingWrites--;
                if (this.pendingWrites > 0) return;
                const waiters = this.idleWaiters;
                this.idleWaiters = [];
                for (const resolve of waiters) resolve();
            });
    }

    private async processFrame(frame: MediaPacket): Promise<void> {
        const generation = this.generation;
        const { data, pts, duration, timeBase } = frame;
        try {
            if (!data) return;
            if (this.paused) {
                await this.waitWhilePaused();
                if (generation !== this.generation) return;
            }

            const frametime = (Number(duration) / timeBase.den) * timeBase.num * 1000;
            if (this.firstFramePending && this.syncOffsetMs > 0) {
                await sleep(this.syncOffsetMs);
                if (generation !== this.generation) return;
                if (this.paused) {
                    await this.waitWhilePaused();
                    if (generation !== this.generation) return;
                }
            }
            const sendStart = performance.now();
            await this.sendFrame(Buffer.from(data), frametime);
            if (generation !== this.generation) return;
            const sendEnd = performance.now();
            this.firstFramePending = false;

            this.ptsValue =
                (Number(pts) / timeBase.den) * timeBase.num * 1000 + this.syncOffsetMs;
            this.emit('pts', this.ptsValue);

            // The wall-clock delay already happened before the first frame.
            // PTS stays shifted so the sync peer compares content time offset
            // by the same amount and does not burst or wait at startup.
            this.startTime ??= sendStart;
            this.startPts ??= this.ptsValue;
            const delay = Math.max(
                0,
                this.ptsValue - this.startPts + frametime - (sendEnd - this.startTime)
            );

            if (delay === 0) return;
            if (this.syncEnabled && this.isBehind) {
                this.resetTiming();
                return;
            }
            if (this.syncEnabled && this.isAhead) {
                // A zero or invalid duration must not turn the sync wait into a
                // tight loop that pins a CPU core.
                const wait = Number.isFinite(frametime) && frametime > 0 ? frametime : 10;
                do {
                    await sleep(wait);
                } while (
                    this.syncEnabled &&
                    !this.paused &&
                    this.isAhead &&
                    generation === this.generation
                );
                this.resetTiming();
                return;
            }

            await sleep(delay);
        } finally {
            frame.free();
        }
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        super._destroy(error, callback);
        this.syncStreamValue = undefined;
    }
}

export class VideoStream extends BaseMediaStream {
    constructor(private readonly connection: MediaSender) {
        super();
    }

    protected override async sendFrame(frame: Buffer, frametime: number): Promise<void> {
        this.connection.sendVideoFrame(frame, frametime);
    }
}

export class AudioStream extends BaseMediaStream {
    constructor(private readonly connection: MediaSender) {
        super();
    }

    protected override async sendFrame(frame: Buffer, frametime: number): Promise<void> {
        this.connection.sendAudioFrame(frame, frametime);
    }
}
