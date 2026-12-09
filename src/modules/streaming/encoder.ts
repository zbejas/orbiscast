import { constants as fsConstants, promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Encoders } from '@dank074/discord-video-stream';
import { profileEncoderPreset, type FfmpegProfile } from './ffmpeg';

const execFileAsync = promisify(execFile);
type HardwareEncoder = 'nvenc' | 'vaapi';
export type VideoEncoderKind = HardwareEncoder | 'software';
type EncoderProbe = (kind: HardwareEncoder, profile: FfmpegProfile) => Promise<boolean>;

export interface VideoEncoderSelection {
    kind: VideoEncoderKind;
    encoder: ReturnType<typeof Encoders.software>;
    fallbackEncoder?: ReturnType<typeof Encoders.software>;
}

export function shouldFallbackToSoftware(
    kind: VideoEncoderKind,
    failureDetails: string,
    setupComplete: boolean,
    fallbackAttempted: boolean
): boolean {
    if (kind === 'software' || setupComplete || fallbackAttempted) return false;
    return /nvenc|vaapi|cuda|hardware|failed to create.*device|error while opening encoder|error initializing output stream|access unit too large/i.test(failureDetails);
}

const probeCache = new Map<string, Promise<boolean>>();

/**
 * Selects a hardware encoder only after FFmpeg can both enumerate it and
 * complete a real one-frame encode. Any missing driver/device or failed probe
 * safely falls back to the existing software encoder.
 *
 * ORBISCAST_VIDEO_ENCODER accepts auto, software, nvenc, or vaapi.
 */
export async function selectVideoEncoder(
    profile: FfmpegProfile,
    preference = process.env.ORBISCAST_VIDEO_ENCODER ?? 'auto',
    probe: EncoderProbe = probeHardwareEncoder
): Promise<VideoEncoderSelection> {
    const softwareProbePromise = softwareProbe();
    const requested = preference.trim().toLowerCase();
    let selected: VideoEncoderKind = 'software';

    if (requested === 'auto') {
        if (await probe('nvenc', profile)) selected = 'nvenc';
        else if (await probe('vaapi', profile)) selected = 'vaapi';
    } else if (requested === 'nvenc' || requested === 'vaapi') {
        if (await probe(requested, profile)) selected = requested;
    } else if (requested !== 'software') {
        selected = 'software';
    }

    const fallbackEncoder = selected === 'software' ? undefined : createSoftwareEncoder(profile);
    if (selected === 'nvenc') {
        return {
            kind: selected,
            encoder: Encoders.nvenc({ preset: profile === 'quality' ? 'p5' : profile === 'low-latency' ? 'p3' : 'p4' }),
            fallbackEncoder,
        };
    }
    if (selected === 'vaapi') {
        return {
            kind: selected,
            encoder: Encoders.vaapi({
                device: process.env.ORBISCAST_VAAPI_DEVICE ?? '/dev/dri/renderD128',
            }),
            fallbackEncoder,
        };
    }

    return {
        kind: 'software',
        encoder: createSoftwareEncoder(profile),
    };
}

function createSoftwareEncoder(profile: FfmpegProfile): ReturnType<typeof Encoders.software> {
    const preset = profileEncoderPreset(profile);
    return Encoders.software({
        x264: { preset, tune: 'zerolatency' },
        x265: { preset, tune: 'zerolatency' },
    });
}

async function probeHardwareEncoder(kind: HardwareEncoder, profile: FfmpegProfile): Promise<boolean> {
    const nvencPreset = profile === 'quality' ? 'p5' : profile === 'low-latency' ? 'p3' : 'p4';
    const cacheKey = `${kind}:${kind === 'nvenc' ? nvencPreset : 'default'}`;
    const cached = probeCache.get(cacheKey);
    if (cached) return cached;

    const probe = (async () => {
        try {
            const { stdout, stderr } = await execFileAsync(
                'ffmpeg',
                ['-hide_banner', '-encoders'],
                { timeout: 5_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
            );
            const encoders = String(stdout) + String(stderr);
            const encoderName = kind === 'nvenc' ? 'h264_nvenc' : 'h264_vaapi';
            if (!encoders.includes(encoderName)) return false;

            if (kind === 'nvenc') {
                await execFileAsync('ffmpeg', [
                    '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=1',
                    '-frames:v', '1', '-an', '-pix_fmt', 'yuv420p',
                    '-c:v', 'h264_nvenc', '-preset', nvencPreset, '-tune', 'll', '-bf', '0', '-f', 'null', '-',
                ], { timeout: 12_000, maxBuffer: 1024 * 1024, windowsHide: true });
                return true;
            }

            const device = process.env.ORBISCAST_VAAPI_DEVICE ?? '/dev/dri/renderD128';
            await fs.access(device, fsConstants.R_OK | fsConstants.W_OK);
            await execFileAsync('ffmpeg', [
                '-hide_banner', '-loglevel', 'error',
                '-init_hw_device', `vaapi=va:${device}`,
                '-filter_hw_device', 'va',
                '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=1',
                '-vf', 'format=nv12,hwupload',
                '-frames:v', '1', '-an', '-c:v', 'h264_vaapi', '-bf', '0',
                '-f', 'null', '-',
            ], { timeout: 12_000, maxBuffer: 1024 * 1024, windowsHide: true });
            return true;
        } catch {
            return false;
        }
    })();

    probeCache.set(cacheKey, probe);
    return probe;
}
