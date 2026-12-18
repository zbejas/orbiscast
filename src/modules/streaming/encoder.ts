import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Encoders } from '@dank074/discord-video-stream';
import { getLogger } from '../../utils/logger';

export type VideoEncoderMode = 'auto' | 'software' | 'nvenc' | 'vaapi';
export type VideoEncoderKind = 'libx264' | 'libopenh264' | 'nvenc' | 'vaapi';
export type VideoEncoderGetter = ReturnType<typeof Encoders.software>;

export const DEFAULT_VAAPI_DEVICE = '/dev/dri/renderD128';
export const ENCODER_LIST_TIMEOUT_MS = 2500;
export const HARDWARE_ENCODER_TIMEOUT_MS = 3000;

export interface CommandResult {
    ok: boolean;
    stdout: string;
    stderr: string;
}

export type CommandRunner = (args: string[], timeoutMs: number) => Promise<CommandResult>;

/**
 * Capability checks used by encoder selection. Every method is bounded and
 * must reject/return false rather than throw. Unit tests inject fakes.
 */
export interface EncoderProbe {
    /** Returns the encoder names reported by `ffmpeg -hide_banner -encoders`. */
    listEncoders(): Promise<ReadonlySet<string>>;
    /** Returns true only when a tiny frame encodes successfully with h264_nvenc. */
    canUseNvenc(): Promise<boolean>;
    /** Returns true only when a tiny frame encodes successfully with h264_vaapi. */
    canUseVaapi(device: string): Promise<boolean>;
}

export interface EncoderLogger {
    info(message: string): void;
    warn(message: string): void;
    debug?(message: string): void;
}

export interface SelectedVideoEncoder {
    mode: 'software' | 'nvenc' | 'vaapi';
    kind: VideoEncoderKind;
    encoder: VideoEncoderGetter;
    device?: string;
}

function defaultCommandRunner(args: string[], timeoutMs: number): Promise<CommandResult> {
    return new Promise(resolve => {
        try {
            execFile(
                'ffmpeg',
                args,
                {
                    timeout: timeoutMs,
                    maxBuffer: 2 * 1024 * 1024,
                    windowsHide: true,
                },
                (error, stdout, stderr) => {
                    resolve({
                        ok: !error,
                        stdout: String(stdout ?? ''),
                        stderr: String(stderr ?? ''),
                    });
                }
            );
        } catch (error) {
            resolve({ ok: false, stdout: '', stderr: String(error) });
        }
    });
}

/**
 * Parses encoder names from `ffmpeg -hide_banner -encoders` output.
 *
 * @param output - Command stdout
 * @returns Unique encoder names in output order
 */
export function parseFfmpegEncoderList(output: string): string[] {
    const names = new Set<string>();
    for (const line of output.split(/\r?\n/)) {
        const match = /^\s*[VAS][A-Z.]{5}\s+([A-Za-z0-9_.-]+)(?:\s+|$)/.exec(line);
        if (!match) continue;
        const name = match[1];
        if (!name || name === '=' || name.startsWith('=')) continue;
        names.add(name);
    }
    return [...names];
}

/**
 * Creates the real FFmpeg probe without spawning anything until a method is
 * called. Command execution and device existence are injectable for tests.
 *
 * @param options - Optional command runner and device existence checker
 * @returns An uncached encoder probe
 */
export function createFfmpegEncoderProbe(
    options: {
        runCommand?: CommandRunner;
        deviceExists?: (path: string) => boolean;
    } = {}
): EncoderProbe {
    const runCommand = options.runCommand ?? defaultCommandRunner;
    const deviceExists = options.deviceExists ?? existsSync;

    return {
        async listEncoders() {
            try {
                const result = await runCommand(['-hide_banner', '-encoders'], ENCODER_LIST_TIMEOUT_MS);
                if (!result.ok) return new Set<string>();
                return new Set(parseFfmpegEncoderList(result.stdout));
            } catch {
                return new Set<string>();
            }
        },
        async canUseNvenc() {
            try {
                const result = await runCommand(
                    [
                        '-hide_banner',
                        '-loglevel',
                        'error',
                        '-nostdin',
                        '-f',
                        'lavfi',
                        '-i',
                        'color=c=black:s=64x64:r=1',
                        '-frames:v',
                        '1',
                        '-c:v',
                        'h264_nvenc',
                        '-f',
                        'null',
                        '-',
                    ],
                    HARDWARE_ENCODER_TIMEOUT_MS
                );
                return result.ok;
            } catch {
                return false;
            }
        },
        async canUseVaapi(device: string) {
            if (!device || !deviceExists(device)) return false;
            try {
                const result = await runCommand(
                    [
                        '-hide_banner',
                        '-loglevel',
                        'error',
                        '-nostdin',
                        '-vaapi_device',
                        device,
                        '-f',
                        'lavfi',
                        '-i',
                        'color=c=black:s=64x64:r=1',
                        '-frames:v',
                        '1',
                        '-vf',
                        'format=nv12|vaapi,hwupload',
                        '-c:v',
                        'h264_vaapi',
                        '-f',
                        'null',
                        '-',
                    ],
                    HARDWARE_ENCODER_TIMEOUT_MS
                );
                return result.ok;
            } catch {
                return false;
            }
        },
    };
}

/**
 * Wraps a probe with promise memoization so each capability check runs at most
 * once per process/device.
 *
 * @param probe - Underlying probe
 * @returns Cached probe
 */
export function createCachedEncoderProbe(probe: EncoderProbe): EncoderProbe {
    let encoderListPromise: Promise<ReadonlySet<string>> | null = null;
    let nvencPromise: Promise<boolean> | null = null;
    const vaapiPromises = new Map<string, Promise<boolean>>();

    const clearList = (pending: Promise<ReadonlySet<string>>) => {
        if (encoderListPromise === pending) encoderListPromise = null;
    };
    const clearNvenc = (pending: Promise<boolean>) => {
        if (nvencPromise === pending) nvencPromise = null;
    };

    return {
        listEncoders() {
            if (!encoderListPromise) {
                const pending: Promise<ReadonlySet<string>> = Promise.resolve()
                    .then(() => probe.listEncoders())
                    .then(encoders => new Set(encoders))
                    .then(
                        encoders => {
                            // Empty can mean a transient probe failure. Do not
                            // cache it; retry on the next stream start.
                            if (encoders.size === 0) clearList(pending);
                            return encoders;
                        },
                        () => {
                            clearList(pending);
                            return new Set<string>();
                        }
                    );
                encoderListPromise = pending;
            }
            return encoderListPromise;
        },
        canUseNvenc() {
            if (!nvencPromise) {
                const pending: Promise<boolean> = Promise.resolve()
                    .then(() => probe.canUseNvenc())
                    .then(
                        ok => {
                            if (!ok) clearNvenc(pending);
                            return ok;
                        },
                        () => {
                            clearNvenc(pending);
                            return false;
                        }
                    );
                nvencPromise = pending;
            }
            return nvencPromise;
        },
        canUseVaapi(device: string) {
            let entry = vaapiPromises.get(device);
            if (!entry) {
                const pending: Promise<boolean> = Promise.resolve()
                    .then(() => probe.canUseVaapi(device))
                    .then(
                        ok => {
                            if (!ok && vaapiPromises.get(device) === pending) {
                                vaapiPromises.delete(device);
                            }
                            return ok;
                        },
                        () => {
                            if (vaapiPromises.get(device) === pending) {
                                vaapiPromises.delete(device);
                            }
                            return false;
                        }
                    );
                vaapiPromises.set(device, pending);
                entry = pending;
            }
            return entry;
        },
    };
}

const rawFfmpegProbe = createFfmpegEncoderProbe();
let defaultEncoderProbe = createCachedEncoderProbe(rawFfmpegProbe);

/**
 * Clears the process-wide cached probe. Intended for tests and long-running
 * processes that install FFmpeg after boot.
 */
export function resetEncoderProbeCache(): void {
    defaultEncoderProbe = createCachedEncoderProbe(createFfmpegEncoderProbe());
}

/**
 * Parses `ORBISCAST_VIDEO_ENCODER`. Unknown values map to `auto`.
 *
 * @param value - Environment variable value
 * @returns Normalized encoder mode
 */
export function parseVideoEncoderMode(value: string | undefined): VideoEncoderMode {
    const normalized = (value ?? '').trim().toLowerCase();
    if (
        normalized === 'auto' ||
        normalized === 'software' ||
        normalized === 'nvenc' ||
        normalized === 'vaapi'
    ) {
        return normalized;
    }
    return 'auto';
}

/**
 * Default libx264/x265 software encoder configuration used when transcoding is
 * disabled and the encoder is not needed.
 */
export function defaultSoftwareEncoder(): VideoEncoderGetter {
    const base = Encoders.software({
        x264: { preset: 'veryfast', tune: 'zerolatency' },
        x265: { preset: 'veryfast', tune: 'zerolatency' },
    });
    return ((bitrate: number, bitrateMax: number) => {
        const settings = base(bitrate, bitrateMax);
        const h264 = settings.H264;
        if (!h264 || h264.name !== 'libx264') {
            return settings;
        }
        return {
            ...settings,
            H264: {
                ...h264,
                // Keep keyframes on the forced cadence instead of emitting
                // extra large IDRs on scene changes and high-motion cuts.
                options: [...h264.options, '-x264-params', 'scenecut=0'],
            },
        };
    }) as VideoEncoderGetter;
}

function openh264Encoder(): VideoEncoderGetter {
    // libopenh264 only provides H.264. The library asks for H.264 here, and
    // avoids passing x264-only private options to openh264.
    return (() => ({
        H264: {
            name: 'libopenh264',
            options: [],
        },
    })) as VideoEncoderGetter;
}

function nvencEncoder(): VideoEncoderGetter {
    return Encoders.nvenc({ preset: 'p4' });
}

function vaapiEncoder(device: string): VideoEncoderGetter {
    return Encoders.vaapi({ device });
}

export interface ResolveVideoEncoderOptions {
    env?: NodeJS.ProcessEnv;
    probe?: EncoderProbe;
    logger?: EncoderLogger;
}

/**
 * Chooses a working H.264 encoder.
 *
 * Auto prefers software first (`libx264`, then `libopenh264`) and uses
 * hardware only when explicit or when no software H.264 encoder is reported.
 * Explicit NVENC/VAAPI is probed with a tiny encode before use and falls back
 * to software with a warning when unavailable. No FFmpeg process is spawned at
 * import time; selection only probes when called.
 *
 * @param options - Environment, probe override, and logger
 * @returns Selected encoder mode, kind, and streaming-library getter
 */
export async function resolveVideoEncoder(
    options: ResolveVideoEncoderOptions = {}
): Promise<SelectedVideoEncoder> {
    const env = options.env ?? process.env;
    const probe = options.probe ?? defaultEncoderProbe;
    const logger = options.logger ?? getLogger();
    const rawMode = env.ORBISCAST_VIDEO_ENCODER;
    const mode = parseVideoEncoderMode(rawMode);
    if (rawMode && rawMode.trim() && rawMode.trim().toLowerCase() !== mode) {
        logger.warn(`Unknown ORBISCAST_VIDEO_ENCODER "${rawMode.trim()}", using auto`);
    }
    const device = env.ORBISCAST_VAAPI_DEVICE?.trim() || DEFAULT_VAAPI_DEVICE;

    let available: ReadonlySet<string> = new Set<string>();
    try {
        available = await probe.listEncoders();
    } catch {
        available = new Set<string>();
    }
    const has = (name: string) => available.has(name);

    const chooseSoftware = (warning?: string): SelectedVideoEncoder => {
        let selected: Pick<SelectedVideoEncoder, 'kind' | 'encoder'> | null = null;
        if (has('libx264')) {
            selected = { kind: 'libx264', encoder: defaultSoftwareEncoder() };
        } else if (has('libopenh264')) {
            selected = { kind: 'libopenh264', encoder: openh264Encoder() };
        }
        if (!selected) {
            logger.warn(
                warning
                    ? `${warning}; falling back to libx264 configuration without a detected software encoder`
                    : 'No supported software H.264 encoder reported by FFmpeg, falling back to libx264 configuration'
            );
            selected = { kind: 'libx264', encoder: defaultSoftwareEncoder() };
        } else if (warning) {
            logger.warn(`${warning}; falling back to ${selected.kind}`);
        }
        return { mode: 'software', ...selected };
    };

    const tryHardware = async (
        kind: 'nvenc' | 'vaapi'
    ): Promise<SelectedVideoEncoder | null> => {
        if (kind === 'nvenc') {
            if (!has('h264_nvenc')) return null;
            let working = false;
            try {
                working = await probe.canUseNvenc();
            } catch {
                working = false;
            }
            if (!working) return null;
            return { mode: 'nvenc', kind: 'nvenc', encoder: nvencEncoder() };
        }
        if (!has('h264_vaapi')) return null;
        let working = false;
        try {
            working = await probe.canUseVaapi(device);
        } catch {
            working = false;
        }
        if (!working) return null;
        return { mode: 'vaapi', kind: 'vaapi', device, encoder: vaapiEncoder(device) };
    };

    if (mode === 'software') {
        if (has('libx264')) {
            return { mode: 'software', kind: 'libx264', encoder: defaultSoftwareEncoder() };
        }
        if (has('libopenh264')) {
            return { mode: 'software', kind: 'libopenh264', encoder: openh264Encoder() };
        }
        return chooseSoftware();
    }

    if (mode === 'nvenc') {
        const selected = await tryHardware('nvenc');
        if (selected) return selected;
        const reason = has('h264_nvenc')
            ? 'NVENC probe failed'
            : 'h264_nvenc is not available in FFmpeg';
        return chooseSoftware(reason);
    }

    if (mode === 'vaapi') {
        const selected = await tryHardware('vaapi');
        if (selected) return selected;
        const reason = has('h264_vaapi')
            ? `VAAPI probe failed on ${device}`
            : 'h264_vaapi is not available in FFmpeg';
        return chooseSoftware(reason);
    }

    // auto: reliable software first.
    if (has('libx264')) {
        return { mode: 'software', kind: 'libx264', encoder: defaultSoftwareEncoder() };
    }
    if (has('libopenh264')) {
        return { mode: 'software', kind: 'libopenh264', encoder: openh264Encoder() };
    }
    const nvenc = await tryHardware('nvenc');
    if (nvenc) {
        logger.warn('No software H.264 encoder available; using NVENC');
        return nvenc;
    }
    const vaapi = await tryHardware('vaapi');
    if (vaapi) {
        logger.warn(`No software H.264 encoder available; using VAAPI on ${device}`);
        return vaapi;
    }
    return chooseSoftware();
}
