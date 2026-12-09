import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
    applyLibraryFixes,
    signedExpGolombCodeNum,
} from '../src/modules/streaming/library-fixes';

const requireFromProject = createRequire(join(process.cwd(), 'package.json'));
const dist = dirname(requireFromProject.resolve('@dank074/discord-video-stream'));
const load = (file: string) => requireFromProject(join(dist, file));

describe('signedExpGolombCodeNum', () => {
    it('follows the H.264 mapping (0, 1, -1, 2, -2 -> 0, 1, 2, 3, 4)', () => {
        expect([0, 1, -1, 2, -2].map(signedExpGolombCodeNum)).toEqual([0, 1, 2, 3, 4]);
    });
});

describe('discord-video-stream fixes', () => {
    let lib: any;
    beforeAll(async () => {
        await applyLibraryFixes();
        lib = {
            ...load('client/processing/AnnexBBitstreamReaderWriter.js'),
            ...load('client/processing/SPSVUIRewriter.js'),
            ...load('client/voice/BitrateCalculator.js'),
            ...load('client/voice/WebRtcWrapper.js'),
            ...load('media/BaseMediaStream.js'),
        };
    });

    it('writes signed zero and round-trips signed values', () => {
        const values = [0, 1, -1, 0, 5, -6, 127, -128, 0];
        const writer = new lib.AnnexBBitstreamWriter();
        for (const value of values) writer.writeSignedExpGolomb(value);
        writer.writeBits(1, 1);
        const reader = new lib.AnnexBBitstreamReader(writer.toBuffer());
        expect(values.map(() => reader.readSignedExpGolomb() || 0)).toEqual(values);
    });

    it('rewrites an SPS whose signed fields are zero', () => {
        const writer = new lib.AnnexBBitstreamWriter();
        writer.writeBits(66, 8);
        writer.writeBits(0, 8);
        writer.writeBits(30, 8);
        writer.writeUnsignedExpGolomb(0);
        writer.writeUnsignedExpGolomb(0);
        writer.writeUnsignedExpGolomb(1);
        writer.writeBits(0, 1);
        writer.writeSignedExpGolomb(0);
        writer.writeSignedExpGolomb(0);
        writer.writeUnsignedExpGolomb(1);
        writer.writeSignedExpGolomb(0);
        writer.writeUnsignedExpGolomb(1);
        writer.writeBits(0, 1);
        writer.writeUnsignedExpGolomb(39);
        writer.writeUnsignedExpGolomb(21);
        writer.writeBits(1, 1);
        writer.writeBits(1, 1);
        writer.writeBits(0, 1);
        writer.writeBits(0, 1);
        writer.writeBits(1, 1);
        const sps = Buffer.concat([Buffer.from([0x67]), writer.toBuffer()]);

        const rewritten: Buffer = lib.rewriteSPSVUI(sps);
        expect(rewritten[0]).toBe(0x67);
        expect(rewritten.length).toBeGreaterThan(sps.length - 1);
    });

    it('contains errors while sending a video frame instead of crashing', () => {
        const send = lib.WebRtcConnWrapper.prototype.sendVideoFrame;
        expect(send.__orbiscastGuarded).toBe(true);
        const broken = {
            get ready() {
                throw new Error('boom');
            },
        };
        expect(() => send.call(broken, Buffer.alloc(4), 40)).not.toThrow();
    });

    it('preserves the library adaptive bitrate calculation instead of forcing a pacer floor', () => {
        const pacer = { setBitrate: vi.fn() };
        const calculator = { addSample: vi.fn(() => 2_000_000) };
        const wrapper = {
            ready: true,
            _bitrateCalculator: calculator,
            _videoPacer: pacer,
            _videoPacketizer: { rtpConfig: { clockRate: 90000, timestamp: 0 } },
            _videoCodec: 'H264',
            _videoTrack: { sendMessageBinary: vi.fn() },
            mediaConnection: { daveReady: false },
        };
        const frame = Buffer.from([0x41, 0x00, 0x00, 0x01, 0x00]);

        lib.WebRtcConnWrapper.prototype.sendVideoFrame.call(wrapper, frame, 33);

        expect(calculator.addSample).toHaveBeenCalledWith(frame.length);
        expect(pacer.setBitrate).toHaveBeenCalledWith(2_500_000);
    });


    it('holds video briefly when its PTS is ahead of audio even if its normal sleep is zero', async () => {
        const BaseMediaStream = lib.BaseMediaStream;
        class TestMediaStream extends BaseMediaStream {
            async _sendFrame() { /* no transport needed for this pacing test */ }
        }
        const audio = new TestMediaStream('audio');
        const video = new TestMediaStream('video');
        video.syncStream = audio;
        audio._pts = 0;
        video._startTime = performance.now() - 100;
        video._startPts = 0;

        const frame = {
            data: Buffer.from([1]),
            pts: 40,
            duration: 0,
            timeBase: { num: 1, den: 1000 },
            free: vi.fn(),
        };
        const started = performance.now();
        const write = new Promise<void>((resolve, reject) => {
            video._write(frame, 'buffer', error => error ? reject(error) : resolve());
        });
        setTimeout(() => { audio._pts = 40; }, 20);
        await write;
        // The library invokes the write callback before its finally cleanup.
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(performance.now() - started).toBeGreaterThanOrEqual(15);
        expect(frame.free).toHaveBeenCalledOnce();
        video.destroy();
        audio.destroy();
    });

    it('is safe to apply more than once', async () => {
        await applyLibraryFixes();
        expect(lib.WebRtcConnWrapper.prototype.sendVideoFrame.__orbiscastGuarded).toBe(true);
    });
});
