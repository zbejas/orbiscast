import { describe, expect, it, vi } from 'vitest';
import {
    createCachedEncoderProbe,
    createFfmpegEncoderProbe,
    defaultSoftwareEncoder,
    parseFfmpegEncoderList,
    parseVideoEncoderMode,
    resolveVideoEncoder,
    type EncoderProbe,
} from '../src/modules/streaming/encoder';

function probe(overrides: Partial<EncoderProbe> = {}): EncoderProbe {
    return {
        listEncoders: async () => new Set<string>(),
        canUseNvenc: async () => false,
        canUseVaapi: async () => false,
        ...overrides,
    };
}

function silentLogger() {
    return {
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
    };
}

describe('parseFfmpegEncoderList', () => {
    it('parses encoder names and skips legend and non-encoder lines', () => {
        const output = [
            'Encoders:',
            ' V..... = Video',
            ' A..... = Audio',
            ' ------' ,
            ' V....D libx264              libx264 H.264 (codec h264)',
            ' V....D libopenh264          OpenH264 (codec h264)',
            ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder',
            ' V....D h264_vaapi           H.264/AVC (VAAPI)',
            ' A....D aac                  AAC (Advanced Audio Coding)',
        ].join('\n');
        expect(parseFfmpegEncoderList(output)).toEqual([
            'libx264',
            'libopenh264',
            'h264_nvenc',
            'h264_vaapi',
            'aac',
        ]);
    });
});

describe('FFmpeg encoder probe', () => {
    it('runs bounded probes and passes the VAAPI device', async () => {
        const runCommand = vi.fn(async (args: string[]) => ({
            ok: true,
            stdout: args.includes('-encoders')
                ? ' V....D libx264 libx264\n V....D h264_nvenc nvenc\n V....D h264_vaapi vaapi\n'
                : '',
            stderr: '',
        }));
        const encoderProbe = createFfmpegEncoderProbe({
            runCommand,
            deviceExists: path => path === '/dev/dri/renderD129',
        });

        const encoders = await encoderProbe.listEncoders();
        expect(encoders.has('libx264')).toBe(true);
        expect(runCommand).toHaveBeenCalledWith(['-hide_banner', '-encoders'], expect.any(Number));

        expect(await encoderProbe.canUseNvenc()).toBe(true);
        const nvencArgs = runCommand.mock.calls[1]![0];
        expect(nvencArgs).toContain('h264_nvenc');
        expect(runCommand.mock.calls[1]![1]).toBeGreaterThan(0);

        expect(await encoderProbe.canUseVaapi('/dev/dri/renderD129')).toBe(true);
        expect(runCommand.mock.calls[2]![0]).toContain('/dev/dri/renderD129');

        const callsBefore = runCommand.mock.calls.length;
        expect(await encoderProbe.canUseVaapi('/dev/dri/missing')).toBe(false);
        expect(runCommand.mock.calls.length).toBe(callsBefore);
    });

    it('returns empty/false when probes fail or throw', async () => {
        const encoderProbe = createFfmpegEncoderProbe({
            runCommand: async () => {
                throw new Error('ffmpeg missing');
            },
            deviceExists: () => true,
        });
        expect((await encoderProbe.listEncoders()).size).toBe(0);
        expect(await encoderProbe.canUseNvenc()).toBe(false);
        expect(await encoderProbe.canUseVaapi('/dev/dri/renderD128')).toBe(false);
    });

    it('caches each capability check once', async () => {
        const base = probe({
            listEncoders: vi.fn(async () => new Set(['libx264'])),
            canUseNvenc: vi.fn(async () => true),
            canUseVaapi: vi.fn(async () => true),
        });
        const cached = createCachedEncoderProbe(base);
        await cached.listEncoders();
        await cached.listEncoders();
        await cached.canUseNvenc();
        await cached.canUseNvenc();
        await cached.canUseVaapi('/dev/dri/renderD128');
        await cached.canUseVaapi('/dev/dri/renderD128');
        expect(base.listEncoders).toHaveBeenCalledTimes(1);
        expect(base.canUseNvenc).toHaveBeenCalledTimes(1);
        expect(base.canUseVaapi).toHaveBeenCalledTimes(1);
    });

    it('retries failed or empty capability checks instead of caching them', async () => {
        let listCalls = 0;
        let nvencCalls = 0;
        const base = probe({
            listEncoders: async () => {
                listCalls += 1;
                return listCalls === 1 ? new Set<string>() : new Set(['libx264']);
            },
            canUseNvenc: async () => {
                nvencCalls += 1;
                return nvencCalls > 1;
            },
        });
        const cached = createCachedEncoderProbe(base);
        expect((await cached.listEncoders()).size).toBe(0);
        expect((await cached.listEncoders()).has('libx264')).toBe(true);
        await cached.listEncoders();
        expect(listCalls).toBe(2);

        expect(await cached.canUseNvenc()).toBe(false);
        expect(await cached.canUseNvenc()).toBe(true);
        await cached.canUseNvenc();
        expect(nvencCalls).toBe(2);
    });
});

describe('defaultSoftwareEncoder', () => {
    it('uses zerolatency tuning and disables scene-cut IDRs for libx264', () => {
        const settings = defaultSoftwareEncoder()(1000, 1500).H264;
        expect(settings?.name).toBe('libx264');
        expect(settings?.options).toContain('-tune zerolatency');
        expect(settings?.options).toContain('scenecut=0');
    });
});

describe('resolveVideoEncoder', () => {
    it('auto prefers libx264 over hardware', async () => {
        const logger = silentLogger();
        const canUseNvenc = vi.fn(async () => true);
        const selected = await resolveVideoEncoder({
            env: {},
            probe: probe({
                listEncoders: async () =>
                    new Set(['libx264', 'libopenh264', 'h264_nvenc', 'h264_vaapi']),
                canUseNvenc,
            }),
            logger,
        });
        expect(selected.mode).toBe('software');
        expect(selected.kind).toBe('libx264');
        expect(selected.encoder(1000, 1500).H264?.name).toBe('libx264');
        expect(canUseNvenc).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('auto prefers libopenh264 when libx264 is unavailable', async () => {
        const selected = await resolveVideoEncoder({
            env: {},
            probe: probe({
                listEncoders: async () => new Set(['libopenh264', 'h264_nvenc']),
            }),
            logger: silentLogger(),
        });
        expect(selected.kind).toBe('libopenh264');
        expect(selected.encoder(1000, 1500).H264?.name).toBe('libopenh264');
    });

    it('auto uses working hardware only when no software encoder is reported', async () => {
        const logger = silentLogger();
        const selected = await resolveVideoEncoder({
            env: {},
            probe: probe({
                listEncoders: async () => new Set(['h264_nvenc', 'h264_vaapi']),
                canUseNvenc: async () => true,
            }),
            logger,
        });
        expect(selected.mode).toBe('nvenc');
        expect(selected.encoder(1000, 1500).H264?.name).toBe('h264_nvenc');
        expect(logger.warn).toHaveBeenCalled();
    });

    it('explicit nvenc probes working hardware before use', async () => {
        const probeWithNvenc = probe({
            listEncoders: async () => new Set(['h264_nvenc', 'libx264']),
            canUseNvenc: async () => true,
        });
        const selected = await resolveVideoEncoder({
            env: { ORBISCAST_VIDEO_ENCODER: 'nvenc' },
            probe: probeWithNvenc,
            logger: silentLogger(),
        });
        expect(selected.mode).toBe('nvenc');
        expect(selected.encoder(1000, 1500).H264?.name).toBe('h264_nvenc');
    });

    it('explicit nvenc falls back to software with a warning when unavailable', async () => {
        const logger = silentLogger();
        const selected = await resolveVideoEncoder({
            env: { ORBISCAST_VIDEO_ENCODER: 'nvenc' },
            probe: probe({
                listEncoders: async () => new Set(['h264_nvenc', 'libx264']),
                canUseNvenc: async () => false,
            }),
            logger,
        });
        expect(selected.mode).toBe('software');
        expect(selected.kind).toBe('libx264');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/NVENC.*falling back/i));
    });

    it('explicit vaapi uses the configured device and falls back when probing fails', async () => {
        const canUseVaapi = vi.fn(async (device: string) => device === '/dev/dri/renderD129');
        const selected = await resolveVideoEncoder({
            env: {
                ORBISCAST_VIDEO_ENCODER: 'vaapi',
                ORBISCAST_VAAPI_DEVICE: '/dev/dri/renderD129',
            },
            probe: probe({
                listEncoders: async () => new Set(['h264_vaapi', 'libopenh264']),
                canUseVaapi,
            }),
            logger: silentLogger(),
        });
        expect(canUseVaapi).toHaveBeenCalledWith('/dev/dri/renderD129');
        expect(selected.mode).toBe('vaapi');
        expect(selected.device).toBe('/dev/dri/renderD129');
        const settings = selected.encoder(1000, 1500).H264;
        expect(settings?.name).toBe('h264_vaapi');
        expect(settings?.globalOptions).toContain('/dev/dri/renderD129');

        const logger = silentLogger();
        const fallback = await resolveVideoEncoder({
            env: { ORBISCAST_VIDEO_ENCODER: 'vaapi' },
            probe: probe({
                listEncoders: async () => new Set(['h264_vaapi', 'libopenh264']),
                canUseVaapi: async () => false,
            }),
            logger,
        });
        expect(fallback.kind).toBe('libopenh264');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/VAAPI.*falling back/i));
    });

    it('explicit hardware falls back to default software config when no software is reported', async () => {
        const logger = silentLogger();
        const selected = await resolveVideoEncoder({
            env: { ORBISCAST_VIDEO_ENCODER: 'nvenc' },
            probe: probe({
                listEncoders: async () => new Set(['h264_nvenc']),
                canUseNvenc: async () => false,
            }),
            logger,
        });
        expect(selected.mode).toBe('software');
        expect(selected.kind).toBe('libx264');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/falling back/i));
    });

    it('parses mode overrides and warns on unknown values', async () => {
        expect(parseVideoEncoderMode(undefined)).toBe('auto');
        expect(parseVideoEncoderMode('AUTO')).toBe('auto');
        expect(parseVideoEncoderMode('software')).toBe('software');
        expect(parseVideoEncoderMode('nvenc')).toBe('nvenc');
        expect(parseVideoEncoderMode('vaapi')).toBe('vaapi');
        expect(parseVideoEncoderMode('bogus')).toBe('auto');

        const logger = silentLogger();
        const selected = await resolveVideoEncoder({
            env: { ORBISCAST_VIDEO_ENCODER: 'bogus' },
            probe: probe({ listEncoders: async () => new Set(['libx264']) }),
            logger,
        });
        expect(selected.kind).toBe('libx264');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Unknown ORBISCAST_VIDEO_ENCODER/));
    });

    it('returns the default software config without probing for callers that need it', () => {
        expect(defaultSoftwareEncoder()(1000, 1500).H264?.name).toBe('libx264');
    });
});
