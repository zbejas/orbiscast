import { constants as fsConstants, promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Encoders } from '@dank074/discord-video-stream';
import { FF_ENCODER_LIBOPENH264 } from 'node-av/constants';
import { profileEncoderPreset, type FfmpegProfile } from './ffmpeg';

const execFileAsync = promisify(execFile);
/** Keep the runtime probe aligned with the profile verified in the Docker image. */
export const OPENH264_PROFILE = 'constrained_baseline';
type HardwareEncoder = 'nvenc' | 'vaapi';
export type VideoEncoderKind = HardwareEncoder | 'software';
type EncoderProbe = (kind: HardwareEncoder, profile: FfmpegProfile) => Promise<boolean>;
type SoftwareEncoderProbe = () => Promise<boolean>;

export interface VideoEncoderSelection {
    kind: VideoEncoderKind;
    encoder: ReturnType<typeof Encoders.software>;
    fallbackEncoder?: ReturnType<typeof Encoders.software>;
    softwareCodec?: 'libopenh264' | 'libx264';
    fallbackSoftwareCodec?: 'libopenh264' | 'libx264';
}

export function shouldFallbackToSoftware(
    kind: VideoEncoderKind,
    failureDetails: string,
    videoPacketSeen: boolean,
    fallbackAttempted: boolean
): boolean {
    if (kind === 'software' || videoPacketSeen || fallbackAttempted) return false;
    return /nvenc|vaapi|cuda|hardware|failed to create.*device|error while opening encoder|error initializing output stream|access unit too large/i.test(failureDetails);
}

const probeCache = new Map<string, Promise<boolean>>();
let openH264Probe: Promise<boolean> | undefined;

/**
 * Selects NVENC, VAAPI, or a software encoder only after a real one-frame test.
 * OpenH264 is the supported software fallback for Discord streaming. libx264 is
 * only allowed when explicitly opted into because it has produced one-frame
 * Discord stream failures in the reference implementation.
 *
 * ORBISCAST_VIDEO_ENCODER accepts auto, software, nvenc, or vaapi.
 * ORBISCAST_ALLOW_LIBX264_FALLBACK=1 is an emergency compatibility override.
 */
export async function selectVideoEncoder(
    profile: FfmpegProfile,
    preference = process.env.ORBISCAST_VIDEO_ENCODER ?? 'auto',
    probe: EncoderProbe = probeHardwareEncoder,
    softwareProbe: SoftwareEncoderProbe = probeSoftwareEncoder,
    allowLibx264Fallback = process.env.ORBISCAST_ALLOW_LIBX264_FALLBACK === '1'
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

    const useOpenH264 = await softwareProbePromise;
    const softwareCodec = useOpenH264 ? 'libopenh264' : allowLibx264Fallback ? 'libx264' : undefined;
    if (selected === 'software' && !softwareCodec) {
        throw new Error(
            'No Discord-safe software H.264 encoder is available. Install FFmpeg with a working libopenh264 encoder, or explicitly set ORBISCAST_ALLOW_LIBX264_FALLBACK=1 to use the unverified libx264 fallback.'
        );
    }
    const fallbackEncoder = selected === 'software' || !softwareCodec
        ? undefined
        : createSoftwareEncoder(profile, useOpenH264);

    if (selected === 'nvenc') {
        return {
            kind: selected,
            encoder: Encoders.nvenc({ preset: profile === 'quality' ? 'p5' : profile === 'low-latency' ? 'p3' : 'p4' }),
            ...(fallbackEncoder ? { fallbackEncoder, fallbackSoftwareCodec: softwareCodec } : {}),
        };
    }
    if (selected === 'vaapi') {
        return {
            kind: selected,
            encoder: Encoders.vaapi({
                device: process.env.ORBISCAST_VAAPI_DEVICE ?? '/dev/dri/renderD128',
            }),
            ...(fallbackEncoder ? { fallbackEncoder, fallbackSoftwareCodec: softwareCodec } : {}),
        };
    }

    return {
        kind: 'software',
        encoder: createSoftwareEncoder(profile, useOpenH264),
        softwareCodec: softwareCodec!,
    };
}

function createSoftwareEncoder(profile: FfmpegProfile, useOpenH264: boolean): ReturnType<typeof Encoders.software> {
    const preset = profileEncoderPreset(profile);
    const x264Encoder = Encoders.software({
        x264: { preset, tune: 'zerolatency' },
        x265: { preset, tune: 'zerolatency' },
    });
    if (!useOpenH264) return x264Encoder;

    return ((bitrate: number, bitrateMax: number) => {
        const settings = x264Encoder(bitrate, bitrateMax);
        return {
            ...settings,
            H264: {
                name: FF_ENCODER_LIBOPENH264,
                options: [`-profile:v ${OPENH264_PROFILE}`],
            },
        };
    }) as ReturnType<typeof Encoders.software>;
}

async function probeSoftwareEncoder(): Promise<boolean> {
    if (openH264Probe) return openH264Probe;
    openH264Probe = (async () => {
        try {
            const { stdout, stderr } = await execFileAsync(
                'ffmpeg',
                ['-hide_banner', '-encoders'],
                { timeout: 5_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
            );
            if (!(String(stdout) + String(stderr)).includes('libopenh264')) return false;
            await execFileAsync('ffmpeg', [
                '-hide_banner', '-loglevel', 'error',
                '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=1',
                '-frames:v', '1', '-an', '-pix_fmt', 'yuv420p',
                '-c:v', 'libopenh264', '-profile:v', OPENH264_PROFILE, '-bf', '0',
                '-f', 'null', '-',
            ], { timeout: 8_000, maxBuffer: 1024 * 1024, windowsHide: true });
            return true;
        } catch {
            return false;
        }
    })();
    return openH264Probe;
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
