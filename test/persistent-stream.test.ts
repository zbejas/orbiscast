import { EventEmitter } from 'node:events';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Encoders, prepareStream } from '@dank074/discord-video-stream';
import { PersistentStream, type PersistentStreamOptions } from '../src/modules/streaming/persistent-session';

vi.mock('@dank074/discord-video-stream', async importOriginal => {
    const actual = await importOriginal<typeof import('@dank074/discord-video-stream')>();
    return { ...actual, prepareStream: vi.fn() };
});

const fixture = join(process.cwd(), 'test', 'fixtures', 'tiny.nut');
const prepareStreamMock = vi.mocked(prepareStream);

function wait(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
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

function cpuMs(start: NodeJS.CpuUsage): number {
    const usage = process.cpuUsage(start);
    return (usage.user + usage.system) / 1000;
}

function fakeStreamer(counts = { video: 0, audio: 0 }) {
    const connection = {
        mediaConnection: {
            setSpeaking() {},
            setVideoAttributes() {},
        },
        setPacketizer() {},
        sendVideoFrame() {
            counts.video++;
        },
        sendAudioFrame() {
            counts.audio++;
        },
    };
    const streamer = {
        createStream: async () => connection,
        stopStream() {},
    };
    return { streamer: streamer as never, counts };
}

function options(): PersistentStreamOptions {
    return {
        noTranscoding: false,
        bitrateVideo: 1000,
        bitrateVideoMax: 1500,
        encoder: Encoders.software({ x264: { preset: 'ultrafast' } }),
        inputOptions: [],
        headers: {},
        maxHeight: 360,
        includeAudio: false,
    };
}

function mockPrepared(output: PassThrough | ReturnType<typeof createReadStream>) {
    const command = new EventEmitter();
    let rejectProcess!: (error: Error) => void;
    let resolveProcess!: () => void;
    const promise = new Promise<unknown>((resolve, reject) => {
        resolveProcess = () => resolve(undefined);
        rejectProcess = reject;
    }) as Promise<unknown> & { kill: ReturnType<typeof vi.fn> };
    promise.kill = vi.fn((signal?: string) => {
        if (signal === 'SIGKILL') {
            rejectProcess(new Error('ffmpeg killed'));
        }
        return true;
    });
    prepareStreamMock.mockReturnValueOnce({
        command,
        output,
        promise,
        controller: {},
    } as never);
    return { command, output, promise, resolveProcess, rejectProcess };
}

describe('PersistentStream lifecycle', () => {
    beforeEach(() => {
        prepareStreamMock.mockReset();
    });

    it('fails cleanly when FFmpeg exits before writing any output', async () => {
        const output = new PassThrough();
        const prepared = mockPrepared(output);
        const { streamer } = fakeStreamer();
        const session = new PersistentStream(streamer);

        const start = session.start('http://example.test/missing', options());
        await wait(10);
        prepared.rejectProcess(new Error('ffmpeg failed to start'));

        const result = await withTimeout(start, 1000);
        expect(result.aborted).toBe(false);
        expect(result.error).toBeTruthy();
        expect(output.destroyed).toBe(true);

        await withTimeout(session.stop(), 1000);
    });

    it('aborts a pending start when stop is called', async () => {
        const output = new PassThrough();
        const prepared = mockPrepared(output);
        const { streamer } = fakeStreamer();
        const session = new PersistentStream(streamer);

        const start = session.start('http://example.test/slow', options());
        await wait(10);
        await withTimeout(session.stop(), 1000);

        expect(prepared.promise.kill).toHaveBeenCalledWith('SIGKILL');
        expect(output.destroyed).toBe(true);
        const result = await withTimeout(start, 1000);
        expect(result.error || result.aborted).toBeTruthy();
    });

    it('stops a live source without leaving a busy loop behind', async () => {
        const output = createReadStream(fixture, { highWaterMark: 64 * 1024 });
        mockPrepared(output);
        const { streamer, counts } = fakeStreamer();
        const session = new PersistentStream(streamer);

        const started = session.start('mock://fixture', options());
        const deadline = Date.now() + 1000;
        while (counts.video === 0 && Date.now() < deadline) {
            await wait(10);
        }
        expect(counts.video).toBeGreaterThan(0);

        await withTimeout(session.stop(), 1000);
        const framesAtStop = counts.video;
        await wait(100);
        expect(counts.video).toBe(framesAtStop);

        const before = process.cpuUsage();
        await wait(250);
        expect(cpuMs(before)).toBeLessThan(80);

        const result = await withTimeout(started, 1000);
        expect(result.aborted).toBe(true);
    });
});
