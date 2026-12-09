import { describe, expect, it, vi } from 'vitest';
import { VideoStream } from '../src/modules/streaming/media-stream';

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
