import { describe, expect, it } from 'vitest';
import { AV_NOPTS_VALUE } from 'node-av';
import {
    AudioStream,
    AV_SYNC_MAX_MS,
    AV_SYNC_MIN_MS,
    clampAvSyncMs,
    getAvSyncOffsetMs,
    VideoStream,
    type MediaPacket,
} from '../src/modules/streaming/media-stream';

function packet(pts: number, duration = 0): MediaPacket {
    return {
        data: Buffer.from([1]),
        pts,
        duration,
        timeBase: { num: 1, den: 1000 },
        free: () => undefined,
    };
}

function createStream(sent: Buffer[]): VideoStream {
    return new VideoStream({
        sendVideoFrame: frame => sent.push(frame),
        sendAudioFrame: () => undefined,
    });
}

describe('BaseMediaStream pause', () => {
    it('holds a frame until playback resumes', async () => {
        const sent: Buffer[] = [];
        const stream = createStream(sent);
        stream.pausePacing();

        const write = new Promise<void>((resolve, reject) =>
            stream.write(packet(0), error => (error ? reject(error) : resolve()))
        );
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(sent).toHaveLength(0);

        stream.resumePacing();
        await write;
        expect(sent).toHaveLength(1);
        stream.destroy();
    });

    it('drops a held frame when the source resets', async () => {
        const sent: Buffer[] = [];
        const stream = createStream(sent);
        stream.pausePacing();

        const write = new Promise<void>((resolve, reject) =>
            stream.write(packet(0), error => (error ? reject(error) : resolve()))
        );
        await new Promise(resolve => setTimeout(resolve, 20));
        stream.reset();
        await write;
        expect(sent).toHaveLength(0);
        stream.destroy();
    });
});

describe('BaseMediaStream sync pacing', () => {
    it('sends packets without a PTS immediately without pacing', async () => {
        const frametimes: number[] = [];
        const stream = new VideoStream({
            sendVideoFrame: (_frame, frametime) => frametimes.push(frametime),
            sendAudioFrame: () => undefined,
        });
        await new Promise<void>((resolve, reject) =>
            stream.write(
                { ...packet(0), pts: AV_NOPTS_VALUE },
                error => (error ? reject(error) : resolve())
            )
        );
        expect(frametimes).toEqual([0]);
        stream.destroy();
    });

    it('does not block video while the audio timestamp is stalled', async () => {
        const sent: Buffer[] = [];
        const video = createStream(sent);
        const audio = new AudioStream({
            sendVideoFrame: () => undefined,
            sendAudioFrame: () => undefined,
        });
        video.syncStream = audio;

        await new Promise<void>(resolve => audio.write(packet(0), () => resolve()));
        await new Promise<void>((resolve, reject) =>
            video.write(packet(0, 33), error => (error ? reject(error) : resolve()))
        );
        const startedAt = performance.now();
        await new Promise<void>((resolve, reject) =>
            video.write(packet(500, 33), error => (error ? reject(error) : resolve()))
        );
        expect(performance.now() - startedAt).toBeLessThan(200);
        expect(sent).toHaveLength(2);
        audio.destroy();
        video.destroy();
    });

    it('re-anchors a 500ms PTS gap instead of sleeping through it', async () => {
        const sent: Buffer[] = [];
        const video = createStream(sent);
        await new Promise<void>((resolve, reject) =>
            video.write(packet(0, 33), error => (error ? reject(error) : resolve()))
        );
        const startedAt = performance.now();
        await new Promise<void>((resolve, reject) =>
            video.write(packet(500, 33), error => (error ? reject(error) : resolve()))
        );
        expect(performance.now() - startedAt).toBeLessThan(200);
        expect(sent).toHaveLength(2);
        video.destroy();
    });

    it('does not busy-spin on zero-duration frames and exits when reset', async () => {
        const sent: Buffer[] = [];
        const video = createStream(sent);
        const audio = new AudioStream({
            sendVideoFrame: () => undefined,
            sendAudioFrame: () => undefined,
        });
        video.syncStream = audio;

        await new Promise<void>(resolve => audio.write(packet(0), () => resolve()));
        const write = new Promise<void>((resolve, reject) =>
            video.write(packet(1000), error => (error ? reject(error) : resolve()))
        );

        await new Promise(resolve => setTimeout(resolve, 20));
        const cpuBefore = process.cpuUsage();
        await new Promise(resolve => setTimeout(resolve, 120));
        const usage = process.cpuUsage(cpuBefore);
        expect((usage.user + usage.system) / 1000).toBeLessThan(60);

        video.reset();
        await write;
        expect(sent).toHaveLength(1);
        audio.destroy();
        video.destroy();
    });
});

describe('A/V sync offset helpers', () => {
    it('clamps offsets to the safe range and ignores non-finite values', () => {
        expect(AV_SYNC_MIN_MS).toBe(-5000);
        expect(AV_SYNC_MAX_MS).toBe(5000);
        expect(clampAvSyncMs(0)).toBe(0);
        expect(clampAvSyncMs(250)).toBe(250);
        expect(clampAvSyncMs(-250)).toBe(-250);
        expect(clampAvSyncMs(9000)).toBe(5000);
        expect(clampAvSyncMs(-9000)).toBe(-5000);
        expect(clampAvSyncMs(Number.NaN)).toBe(0);
        expect(clampAvSyncMs(Number.POSITIVE_INFINITY)).toBe(0);
    });

    it('reads ORBISCAST_AV_SYNC_MS and clamps it', () => {
        expect(getAvSyncOffsetMs({})).toBe(0);
        expect(getAvSyncOffsetMs({ ORBISCAST_AV_SYNC_MS: '' })).toBe(0);
        expect(getAvSyncOffsetMs({ ORBISCAST_AV_SYNC_MS: 'abc' })).toBe(0);
        expect(getAvSyncOffsetMs({ ORBISCAST_AV_SYNC_MS: '300' })).toBe(300);
        expect(getAvSyncOffsetMs({ ORBISCAST_AV_SYNC_MS: '-300' })).toBe(-300);
        expect(getAvSyncOffsetMs({ ORBISCAST_AV_SYNC_MS: '99999' })).toBe(5000);
        expect(getAvSyncOffsetMs({ ORBISCAST_AV_SYNC_MS: '-99999' })).toBe(-5000);
    });

    it('applies the offset to pacing PTS without touching audio filters', async () => {
        const audio = new AudioStream({
            sendVideoFrame: () => undefined,
            sendAudioFrame: () => undefined,
        });
        audio.setSyncOffsetMs(120);
        const ptsValues: number[] = [];
        audio.on('pts', (pts: number) => ptsValues.push(pts));
        await new Promise<void>(resolve => audio.write(packet(0), () => resolve()));
        expect(ptsValues).toEqual([120]);
        audio.destroy();
    });
});
