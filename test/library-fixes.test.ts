import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
    applyLibraryFixes,
    setVideoPacerFloor,
    signedExpGolombCodeNum,
    VIDEO_PACER_MAX_MULTIPLIER,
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

    it('adds the RTX SSRC before building the video packetizer', () => {
        setVideoPacerFloor(0);
        const addRtxSSRC = vi.fn();
        const wrapper = {
            mediaConnection: {
                webRtcParams: { audioSsrc: 11, videoSsrc: 22, rtxSsrc: 33 },
            },
            _videoDef: { addRtxSSRC },
            _setMediaHandler: () => undefined,
        };

        lib.WebRtcConnWrapper.prototype.setPacketizer.call(wrapper, 'H264');

        expect(addRtxSSRC).toHaveBeenCalledWith(22, 33);
    });

    it('keeps the video pacer above the configured floor', () => {
        setVideoPacerFloor(7500 * 1000 * VIDEO_PACER_MAX_MULTIPLIER);
        const pacer = { setBitrate: vi.fn() };
        const wrapper = {
            ready: true,
            _bitrateCalculator: new lib.BitrateCalculator(250),
            _videoPacer: pacer,
            _videoPacketizer: { rtpConfig: { clockRate: 90000, timestamp: 0 } },
            _videoCodec: 'H264',
            _videoTrack: { sendMessageBinary: vi.fn() },
            mediaConnection: { daveReady: false },
        };
        const frame = Buffer.from([0x41, 0x00, 0x00, 0x01, 0x00]);

        lib.WebRtcConnWrapper.prototype.sendVideoFrame.call(wrapper, frame, 33);

        expect(pacer.setBitrate).toHaveBeenCalledTimes(1);
        expect(pacer.setBitrate.mock.calls[0][0]).toBe(18_750_000);
        setVideoPacerFloor(0);
    });

    it('patches the ESM module instance used by tsx as well as the require copy', async () => {
        await applyLibraryFixes();
        const { pathToFileURL } = await import('node:url');
        const wrapperUrl = pathToFileURL(
            join(dist, 'client', 'voice', 'WebRtcWrapper.js')
        ).href;
        const writerUrl = pathToFileURL(
            join(dist, 'client', 'processing', 'AnnexBBitstreamReaderWriter.js')
        ).href;
        const esmWrapper = await import(wrapperUrl);
        const esmWriter = await import(writerUrl);
        expect(
            (esmWrapper.WebRtcConnWrapper.prototype.sendVideoFrame as any).__orbiscastGuarded
        ).toBe(true);
        expect(
            (esmWrapper.WebRtcConnWrapper.prototype.setPacketizer as any).__orbiscastRtxPatched
        ).toBe(true);
        expect(
            () => new esmWriter.AnnexBBitstreamWriter().writeSignedExpGolomb(0)
        ).not.toThrow();
    });

    it('clamps library reconnect options and keeps reconnect-at-EOF disabled for direct files', async () => {
        await applyLibraryFixes();
        const { FFmpegCommand } = requireFromProject('fluent-ffmpeg-simplified') as any;
        const command = new FFmpegCommand();
        command.input('http://example.test/direct.mkv');
        command.inputOptions(['-reconnect_at_eof', '0']);
        command.inputOptions([
            '-reconnect 1',
            '-reconnect_at_eof 1',
            '-reconnect_delay_max 4294',
        ]);
        expect(command._inputs[0].extraOpts).toEqual([
            '-reconnect_at_eof',
            '0',
            '-reconnect',
            '1',
            '-reconnect_at_eof',
            '0',
            '-reconnect_delay_max',
            '5',
        ]);
    });

    it('is safe to apply more than once', async () => {
        await applyLibraryFixes();
        expect(lib.WebRtcConnWrapper.prototype.sendVideoFrame.__orbiscastGuarded).toBe(true);
    });
});
