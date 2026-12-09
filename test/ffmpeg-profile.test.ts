import { describe, expect, it } from 'vitest';
import { audioSyncOffsetMs, profileInputOptions, REALTIME_VIDEO_OPTIONS } from '../src/modules/streaming/ffmpeg';

describe('Discord-compatible video encoding options', () => {
    it('disables B-frames to match the SPS max_num_reorder_frames=0 rewrite', () => {
        expect(REALTIME_VIDEO_OPTIONS).toEqual(['-bf', '0']);
    });
});

describe('optional audio/video sync calibration', () => {
    it('defaults to zero and clamps offsets to five seconds', () => {
        expect(audioSyncOffsetMs('')).toBe(0);
        expect(audioSyncOffsetMs('not-a-number')).toBe(0);
        expect(audioSyncOffsetMs('120')).toBe(120);
        expect(audioSyncOffsetMs('-75')).toBe(-75);
        expect(audioSyncOffsetMs('9000')).toBe(5000);
        expect(audioSyncOffsetMs('-9000')).toBe(-5000);
    });
});

describe('FFmpeg input resilience', () => {
    it('applies corrupt-packet tolerance to default IPTV and on-demand HTTP streams', () => {
        const iptv = profileInputOptions('default', 'iptv', 'https://iptv.example/live.m3u8');
        const media = profileInputOptions('default', 'media', 'http://media.example/stream.m3u8');
        for (const options of [iptv, media]) {
            expect(options).toContain('+discardcorrupt');
            expect(options).toContain('-max_error_rate');
            expect(options).toContain('1');
            expect(options).toContain('-reconnect');
            expect(options).toContain('-reconnect_streamed');
        }
    });

    it('keeps the low-latency profile while retaining corrupt-packet tolerance and reconnect', () => {
        const options = profileInputOptions('low-latency', 'iptv', 'https://iptv.example/live.m3u8');
        expect(options).toContain('+nobuffer+discardcorrupt');
        expect(options).toContain('-flags');
        expect(options).toContain('low_delay');
        expect(options).toContain('-reconnect');
    });

    it('does not add HTTP reconnect flags to local media files', () => {
        const options = profileInputOptions('default', 'media', '/media/movie.mkv');
        expect(options).toContain('+discardcorrupt');
        expect(options).not.toContain('-reconnect');
    });
});
