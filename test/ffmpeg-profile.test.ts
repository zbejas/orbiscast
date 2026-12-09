import { describe, expect, it } from 'vitest';
import { audioSyncOffsetMs, REALTIME_VIDEO_OPTIONS } from '../src/modules/streaming/ffmpeg';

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
