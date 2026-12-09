import { describe, expect, it } from 'vitest';
import { AudioStream, VideoStream, type MediaPacket } from '../src/modules/streaming/media-stream';

function packet(pts: number, duration = 0): MediaPacket {
    return {
        data: Buffer.from([1]),
        pts,
        duration,
        timeBase: { num: 1, den: 1000 },
        free: () => undefined,
    };
}

function createVideoStream(sent: Buffer[]): VideoStream {
    return new VideoStream({
        sendVideoFrame: frame => sent.push(frame),
        sendAudioFrame: () => undefined,
    });
}

describe('BaseMediaStream pacing', () => {
    it('holds a frame until playback resumes', async () => {
        const sent: Buffer[] = [];
        const stream = createVideoStream(sent);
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
        const stream = createVideoStream(sent);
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

    it('does not freeze video while the audio timestamp is stalled', async () => {
        const sent: Buffer[] = [];
        const video = createVideoStream(sent);
        const audio = new AudioStream({
            sendVideoFrame: () => undefined,
            sendAudioFrame: () => undefined,
        });

        await new Promise<void>((resolve, reject) =>
            audio.write(packet(0), error => (error ? reject(error) : resolve()))
        );

        // Simulate the old cross-track synchronization relationship. Video
        // must not wait indefinitely for this audio PTS to advance.
        (video as unknown as { syncStream: AudioStream }).syncStream = audio;

        await new Promise<void>((resolve, reject) =>
            video.write(packet(0), error => (error ? reject(error) : resolve()))
        );
        const secondFrame = new Promise<void>((resolve, reject) =>
            video.write(packet(40, 40), error => (error ? reject(error) : resolve()))
        );
        await Promise.race([
            secondFrame,
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('Video pacing stalled behind audio')), 300)
            ),
        ]);

        expect(sent).toHaveLength(2);
        video.destroy();
        audio.destroy();
    });
});
