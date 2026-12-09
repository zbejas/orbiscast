import { describe, expect, it, vi } from 'vitest';
import { OPENH264_PROFILE, selectVideoEncoder, shouldFallbackToSoftware } from '../src/modules/streaming/encoder';

describe('automatic video encoder selection', () => {
    it('uses the same constrained-baseline OpenH264 profile for probing and Discord output', () => {
        expect(OPENH264_PROFILE).toBe('constrained_baseline');
    });
    it('prefers NVENC only after its probe succeeds', async () => {
        const probe = vi.fn(async (kind: 'nvenc' | 'vaapi', profile: 'default' | 'quality' | 'low-latency' | 'smooth' | 'iptv-resilience') => kind === 'nvenc' && profile === 'default');
        const selection = await selectVideoEncoder('default', 'auto', probe, async () => true);
        expect(selection.kind).toBe('nvenc');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('h264_nvenc');
        expect(selection.fallbackEncoder?.(5000, 7500).H264?.name).toBe('libopenh264');
        expect(selection.fallbackSoftwareCodec).toBe('libopenh264');
        expect(probe).toHaveBeenCalledOnce();
        expect(probe).toHaveBeenCalledWith('nvenc', 'default');
    });

    it('falls back to software when hardware probes fail', async () => {
        const probe = vi.fn(async () => false);
        const selection = await selectVideoEncoder('smooth', 'auto', probe, async () => true);
        expect(selection.kind).toBe('software');
        expect(selection.softwareCodec).toBe('libopenh264');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('libopenh264');
        expect(probe).toHaveBeenCalledTimes(2);
    });

    it('prefers a tested OpenH264 software fallback when FFmpeg provides it', async () => {
        const probe = vi.fn(async () => false);
        const selection = await selectVideoEncoder('smooth', 'auto', probe, async () => true);
        expect(selection.kind).toBe('software');
        expect(selection.softwareCodec).toBe('libopenh264');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('libopenh264');
        expect(selection.encoder(5000, 7500).H264?.options).toContain('-profile:v constrained_baseline');
    });
    it('retries in software only for an early hardware encoder startup failure', () => {
        expect(shouldFallbackToSoftware('nvenc', 'Error while opening encoder', false, false)).toBe(true);
        expect(shouldFallbackToSoftware('vaapi', 'Failed to create hardware device', false, false)).toBe(true);
        expect(shouldFallbackToSoftware('nvenc', 'No video stream in media', false, false)).toBe(false);
        expect(shouldFallbackToSoftware('nvenc', 'Error while opening encoder', true, false)).toBe(false);
        expect(shouldFallbackToSoftware('nvenc', 'Error while opening encoder', false, true)).toBe(false);
        expect(shouldFallbackToSoftware('software', 'Error while opening encoder', false, false)).toBe(false);
    });

    it('refuses an unverified libx264 fallback by default', async () => {
        const probe = vi.fn(async () => false);
        await expect(selectVideoEncoder('smooth', 'auto', probe, async () => false)).rejects.toThrow(/openh264/i);
    });

    it('allows libx264 only when the emergency override is explicitly enabled', async () => {
        const probe = vi.fn(async () => false);
        const selection = await selectVideoEncoder('smooth', 'software', probe, async () => false, true);
        expect(selection.kind).toBe('software');
        expect(selection.softwareCodec).toBe('libx264');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('libx264');
    });

    it('keeps a working hardware encoder when no software fallback is available', async () => {
        const probe = vi.fn(async (kind: 'nvenc' | 'vaapi') => kind === 'nvenc');
        const selection = await selectVideoEncoder('default', 'auto', probe, async () => false);
        expect(selection.kind).toBe('nvenc');
        expect(selection.fallbackEncoder).toBeUndefined();
        expect(selection.fallbackSoftwareCodec).toBeUndefined();
    });

    it('falls back to VAAPI when NVENC is unavailable', async () => {
        const probe = vi.fn(async (kind: 'nvenc' | 'vaapi') => kind === 'vaapi');
        const selection = await selectVideoEncoder('smooth', 'auto', probe, async () => false);
        expect(selection.kind).toBe('vaapi');
        expect(probe).toHaveBeenNthCalledWith(1, 'nvenc', 'smooth');
        expect(probe).toHaveBeenNthCalledWith(2, 'vaapi', 'smooth');
    });

    it('honors an explicit software choice without probing hardware', async () => {
        const probe = vi.fn(async () => true);
        const selection = await selectVideoEncoder('quality', 'software', probe, async () => true);
        expect(selection.kind).toBe('software');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('libopenh264');
        expect(selection.encoder(5000, 7500).H264?.options).toContain('-profile:v constrained_baseline');
        expect(probe).not.toHaveBeenCalled();
    });

    it('passes the selected profile to the hardware probe', async () => {
        const probe = vi.fn(async () => true);
        await selectVideoEncoder('quality', 'nvenc', probe, async () => false);
        expect(probe).toHaveBeenCalledWith('nvenc', 'quality');
    });

    it('falls back to software if an explicitly requested hardware encoder fails its real probe', async () => {
        const probe = vi.fn(async () => false);
        const selection = await selectVideoEncoder('low-latency', 'nvenc', probe, async () => true);
        expect(selection.kind).toBe('software');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('libopenh264');
        expect(probe).toHaveBeenCalledOnce();
    });
});
