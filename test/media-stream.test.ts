import { describe, expect, it, vi } from 'vitest';
import { AudioStream, VideoStream } from '../src/modules/streaming/media-stream';

describe('media stream delivery metrics', () => {
    it('records frame sends and pacing counters without changing packet delivery', async () => {
        const sendVideoFrame = vi.fn();
        const stream = new VideoStream({ sendVideoFrame, sendAudioFrame: vi.fn() });
        const packet = {
            data: Buffer.from([1, 2, 3]),
            pts: 0,
            duration: 1,
            timeBase: { num: 1, den: 30 },
            free: vi.fn(),
        };
        await new Promise<void>((resolve, reject) => {
            stream.write(packet, error => error ? reject(error) : resolve());
        });
        expect(sendVideoFrame).toHaveBeenCalledOnce();
        expect(packet.free).toHaveBeenCalledOnce();
        expect(stream.getMetrics()).toMatchObject({
            track: 'video', framesSubmitted: 1, pacedFrames: 1, lateFrames: 0,
        });
        expect(stream.getMetrics(true).framesSubmitted).toBe(1);
        expect(stream.getMetrics().framesSubmitted).toBe(0);
        stream.destroy();
    });
});

describe('optional audio start offset', () => {
    it('advances audio by dropping initial frames when the audio is behind', async () => {
        const sendAudioFrame = vi.fn();
        const stream = new AudioStream({ sendVideoFrame: vi.fn(), sendAudioFrame }, 40);
        const writeFrame = async (pts: number) => {
            const packet = { data: Buffer.from([1]), pts, duration: 20, timeBase: { num: 1, den: 1000 }, free: vi.fn() };
            await new Promise<void>((resolve, reject) => stream.write(packet, error => error ? reject(error) : resolve()));
            expect(packet.free).toHaveBeenCalledOnce();
        };
        await writeFrame(0);
        await writeFrame(20);
        expect(sendAudioFrame).not.toHaveBeenCalled();
        await writeFrame(40);
        expect(sendAudioFrame).toHaveBeenCalledOnce();
        stream.destroy();
    });
});

describe('first-frame audio/video synchronization', () => {
    it('holds the first audio packet until a video frame is submitted', async () => {
        const sendVideoFrame = vi.fn();
        const sendAudioFrame = vi.fn();
        const video = new VideoStream({ sendVideoFrame, sendAudioFrame: vi.fn() });
        const audio = new AudioStream({ sendVideoFrame: vi.fn(), sendAudioFrame }, 0, video.firstFrameSent);
        const audioPacket = {
            data: Buffer.from([2]),
            pts: 0,
            duration: 20,
            timeBase: { num: 1, den: 1000 },
            free: vi.fn(),
        };
        const audioWrite = new Promise<void>((resolve, reject) => {
            audio.write(audioPacket, error => error ? reject(error) : resolve());
        });
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sendAudioFrame).not.toHaveBeenCalled();

        const videoPacket = {
            data: Buffer.from([1]),
            pts: 0,
            duration: 1,
            timeBase: { num: 1, den: 30 },
            free: vi.fn(),
        };
        await new Promise<void>((resolve, reject) => {
            video.write(videoPacket, error => error ? reject(error) : resolve());
        });
        await audioWrite;
        expect(sendVideoFrame).toHaveBeenCalledOnce();
        expect(sendAudioFrame).toHaveBeenCalledOnce();
        audio.destroy();
        video.destroy();
    });
});
