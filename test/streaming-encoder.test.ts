import { describe, expect, it, vi } from 'vitest';
import { selectVideoEncoder } from '../src/modules/streaming/encoder';

describe('automatic video encoder selection', () => {
    it('prefers NVENC only after its probe succeeds', async () => {
        const probe = vi.fn(async (kind: 'nvenc' | 'vaapi', profile: 'default' | 'quality' | 'low-latency' | 'smooth' | 'iptv-resilience') => kind === 'nvenc' && profile === 'default');
        const selection = await selectVideoEncoder('default', 'auto', probe);
        expect(selection.kind).toBe('nvenc');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('h264_nvenc');
        expect(probe).toHaveBeenCalledOnce();
        expect(probe).toHaveBeenCalledWith('nvenc', 'default');
    });

    it('falls back to software when hardware probes fail', async () => {
        const probe = vi.fn(async () => false);
        const selection = await selectVideoEncoder('smooth', 'auto', probe);
        expect(selection.kind).toBe('software');
        expect(selection.encoder(5000, 7500).H264?.name).toBe('libx264');
        expect(probe).toHaveBeenCalledTimes(2);
    });

    it('falls back to VAAPI when NVENC is unavailable', async () => {
        const probe = vi.fn(async (kind: 'nvenc' | 'vaapi') => kind === 'vaapi');
        const selection = await selectVideoEncoder('smooth', 'auto', probe);
        expect(selection.kind).toBe('vaapi');
        expect(probe).toHaveBeenNthCalledWith(1, 'nvenc', 'smooth');
        expect(probe).toHaveBeenNthCalledWith(2, 'vaapi', 'smooth');
    });

    it('honors an explicit software choice without probing hardware', async () => {
        const probe = vi.fn(async () => true);
        const selection = await selectVideoEncoder('quality', 'software', probe);
        expect(selection.kind).toBe('software');
        expect(selection.encoder(5000, 7500).H264?.options).toContain('-preset medium');
        expect(selection.encoder(5000, 7500).H264?.options).toContain('-tune zerolatency');
        expect(probe).not.toHaveBeenCalled();
    });

    it('passes the selected profile to the hardware probe', async () => {
        const probe = vi.fn(async () => true);
        await selectVideoEncoder('quality', 'nvenc', probe);
        expect(probe).toHaveBeenCalledWith('nvenc', 'quality');
    });

    it('falls back to software if an explicitly requested hardware encoder fails its real probe', async () => {
        const probe = vi.fn(async () => false);
        const selection = await selectVideoEncoder('low-latency', 'nvenc', probe);
        expect(selection.kind).toBe('software');
        expect(selection.encoder(5000, 7500).H264?.options).toContain('-preset ultrafast');
        expect(probe).toHaveBeenCalledOnce();
    });
});
