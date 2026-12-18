import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { demuxStream } from '../src/modules/streaming/demux-stream';

const fixture = join(process.cwd(), 'test', 'fixtures', 'tiny.nut');

function wait(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function cpuMs(start: NodeJS.CpuUsage): number {
    const usage = process.cpuUsage(start);
    return (usage.user + usage.system) / 1000;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
        promise.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

describe('demuxStream', () => {
    it('waits for pipe drain without burning CPU under backpressure', async () => {
        const input = createReadStream(fixture, { highWaterMark: 64 * 1024 });
        const media = await demuxStream(input, { format: 'nut' });
        expect(media.video).toBeDefined();
        expect(media.audio).toBeDefined();

        media.video!.stream.pause();
        media.audio!.stream.pause();
        await wait(100);

        const before = process.cpuUsage();
        await wait(250);
        expect(cpuMs(before)).toBeLessThan(80);

        await withTimeout(media.close(), 1000);
        media.video!.stream.destroy();
        media.audio!.stream.destroy();

        const afterClose = process.cpuUsage();
        await wait(200);
        expect(cpuMs(afterClose)).toBeLessThan(50);
    });

    it('yields every video and audio packet and ends both streams at EOF', async () => {
        const input = createReadStream(fixture, { highWaterMark: 64 * 1024 });
        const media = await demuxStream(input, { format: 'nut' });

        const collect = (stream: NodeJS.ReadableStream) =>
            new Promise<number>(resolve => {
                let count = 0;
                stream.on('data', (packet: { free(): void }) => {
                    count++;
                    packet.free();
                });
                stream.on('end', () => resolve(count));
            });

        const videoDone = collect(media.video!.stream);
        const audioDone = collect(media.audio!.stream);
        const [videoCount, audioCount] = await withTimeout(
            Promise.all([videoDone, audioDone]),
            2000
        );
        await media.close();

        expect(videoCount).toBe(300);
        expect(audioCount).toBe(501);
    });

    it('preserves the initial keyframe and stream metadata', async () => {
        const input = createReadStream(fixture, { highWaterMark: 64 * 1024 });
        const media = await demuxStream(input, { format: 'nut' });
        expect(media.video!.width).toBe(64);
        expect(media.video!.height).toBe(64);
        expect(media.video!.framerate_num / media.video!.framerate_den).toBe(30);

        const first = await new Promise<any>(resolve => media.video!.stream.once('data', resolve));
        const ptsMs =
            (Number(first.pts) / first.timeBase.den) * first.timeBase.num * 1000;
        expect(ptsMs).toBeLessThan(100);
        expect(Number(first.flags) & 1).toBe(1);
        first.free();

        await withTimeout(media.close(), 1000);
        media.video!.stream.destroy();
        media.audio!.stream.destroy();
    });

    it('rejects an open that is aborted before media arrives', async () => {
        const input = new PassThrough();
        const controller = new AbortController();
        const pending = demuxStream(input, { format: 'nut', signal: controller.signal });
        controller.abort();
        await expect(withTimeout(pending, 1000)).rejects.toThrow();
        input.destroy();
    });
});
