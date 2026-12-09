import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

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

export interface MediaStreamMetrics {
    track: 'video' | 'audio';
    framesSubmitted: number;
    sendTimeMs: number;
    maxSendTimeMs: number;
    pacedFrames: number;
    lateFrames: number;
    latenessMs: number;
    maxLatenessMs: number;
}

export abstract class BaseMediaStream extends Writable {
    private ptsValue?: number;
    private startTime?: number;
    private startPts?: number;
    private generation = 0;
    private pendingWrites = 0;
    private idleWaiters: Array<() => void> = [];
    private pausedWaiters: Array<() => void> = [];
    private paused = false;
    private framesSubmitted = 0;
    private sendTimeMs = 0;
    private maxSendTimeMs = 0;
    private pacedFrames = 0;
    private lateFrames = 0;
    private latenessMs = 0;
    private maxLatenessMs = 0;
    private audioSkipRemainingMs: number;
    private audioStartDelayApplied = false;
    private firstFrameResolve!: () => void;
    private firstFrameSubmitted = false;
    private firstVideoFrameGate?: Promise<void>;
    firstFrameSent: Promise<void>;

    constructor(
        private readonly track: 'video' | 'audio',
        private readonly audioSyncOffsetMs = 0,
        firstVideoFrameGate?: Promise<void>
    ) {
        super({ objectMode: true, highWaterMark: 0 });
        this.firstVideoFrameGate = firstVideoFrameGate;
        this.audioSkipRemainingMs = Math.max(0, audioSyncOffsetMs);
        this.firstFrameSent = new Promise(resolve => { this.firstFrameResolve = resolve; });
    }

    /** Returns delivery and pacing counters, optionally starting a fresh window. */
    getMetrics(reset = false): MediaStreamMetrics {
        const metrics: MediaStreamMetrics = {
            track: this.track,
            framesSubmitted: this.framesSubmitted,
            sendTimeMs: this.sendTimeMs,
            maxSendTimeMs: this.maxSendTimeMs,
            pacedFrames: this.pacedFrames,
            lateFrames: this.lateFrames,
            latenessMs: this.latenessMs,
            maxLatenessMs: this.maxLatenessMs,
        };
        if (reset) {
            this.framesSubmitted = 0;
            this.sendTimeMs = 0;
            this.maxSendTimeMs = 0;
            this.pacedFrames = 0;
            this.lateFrames = 0;
            this.latenessMs = 0;
            this.maxLatenessMs = 0;
        }
        return metrics;
    }

    get pts(): number | undefined {
        return this.ptsValue;
    }

    /**
     * Clears pacing state when the source is replaced. Packets still queued
     * from the old source finish their write but no longer affect pacing.
     */
    reset(firstVideoFrameGate?: Promise<void>): void {
        this.generation++;
        // Release any writer waiting on the previous source's first-frame gate,
        // then create a fresh signal for the new source generation.
        this.firstFrameResolve();
        this.firstFrameSubmitted = false;
        this.firstFrameSent = new Promise(resolve => { this.firstFrameResolve = resolve; });
        if (this.track === 'audio' && firstVideoFrameGate) {
            this.firstVideoFrameGate = firstVideoFrameGate;
        }
        this.audioSkipRemainingMs = Math.max(0, this.audioSyncOffsetMs);
        this.audioStartDelayApplied = false;
        this.ptsValue = undefined;
        this.startTime = undefined;
        this.startPts = undefined;
        this.paused = false;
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

    protected abstract sendFrame(frame: Buffer, frametime: number): Promise<void>;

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

    /**
     * Pace each media track against its own monotonic wall-clock timeline.
     *
     * Do not block video waiting for an audio PTS to advance: a delayed audio
     * packet must not freeze otherwise-ready video frames. If a track falls
     * behind its deadline, it sends the next frame immediately and naturally
     * catches up, matching the non-blocking pacing strategy used by Slopsoil.
     */
    private async processFrame(frame: MediaPacket): Promise<void> {
        const generation = this.generation;
        const { data, pts, duration, timeBase } = frame;
        try {
            if (!data) return;
            if (this.paused) {
                await this.waitWhilePaused();
                if (generation !== this.generation) return;
            }

            const frametime = Math.max(0, (Number(duration) / timeBase.den) * timeBase.num * 1000);
            const framePts = (Number(pts) / timeBase.den) * timeBase.num * 1000;
            if (this.track === 'audio' && this.audioSyncOffsetMs > 0 && this.audioSkipRemainingMs > 0) {
                this.audioSkipRemainingMs -= frametime;
                return;
            }
            if (this.track === 'audio' && this.audioSyncOffsetMs < 0 && !this.audioStartDelayApplied) {
                this.audioStartDelayApplied = true;
                await sleep(-this.audioSyncOffsetMs);
                if (generation !== this.generation) return;
            }
            if (this.track === 'audio' && this.firstVideoFrameGate && !this.firstFrameSubmitted) {
                await Promise.race([this.firstVideoFrameGate, sleep(1500)]);
                if (generation !== this.generation) return;
            }
            const sendStart = performance.now();
            await this.sendFrame(Buffer.from(data), frametime);
            if (!this.firstFrameSubmitted) {
                this.firstFrameSubmitted = true;
                this.firstFrameResolve();
            }
            if (generation !== this.generation) return;
            const sendEnd = performance.now();
            const sendDuration = sendEnd - sendStart;
            this.framesSubmitted++;
            this.sendTimeMs += sendDuration;
            this.maxSendTimeMs = Math.max(this.maxSendTimeMs, sendDuration);

            this.ptsValue = framePts;
            this.emit('pts', this.ptsValue);

            this.startTime ??= sendStart;
            this.startPts ??= framePts;
            const deadline = this.startTime + (framePts - this.startPts) + frametime;
            const delay = deadline - sendEnd;

            // Never sleep to catch up. A late frame is sent immediately; only
            // frames that are ahead of their media-clock deadline are paced.
            if (delay > 1) {
                this.pacedFrames++;
                await sleep(delay);
            } else if (delay < -1) {
                // Ignore sub-millisecond scheduler jitter so normal timing
                // variance is not reported as a genuinely late frame.
                const lateness = -delay;
                this.lateFrames++;
                this.latenessMs += lateness;
                this.maxLatenessMs = Math.max(this.maxLatenessMs, lateness);
            }
        } finally {
            frame.free();
        }
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        super._destroy(error, callback);
    }
}

export class VideoStream extends BaseMediaStream {
    constructor(private readonly connection: MediaSender) {
        super('video');
    }

    protected override async sendFrame(frame: Buffer, frametime: number): Promise<void> {
        this.connection.sendVideoFrame(frame, frametime);
    }
}

export class AudioStream extends BaseMediaStream {
    constructor(private readonly connection: MediaSender, audioSyncOffsetMs = 0, firstVideoFrameGate?: Promise<void>) {
        super('audio', audioSyncOffsetMs, firstVideoFrameGate);
    }

    protected override async sendFrame(frame: Buffer, frametime: number): Promise<void> {
        this.connection.sendAudioFrame(frame, frametime);
    }
}
