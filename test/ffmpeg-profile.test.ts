import { describe, expect, it } from 'vitest';
import { REALTIME_VIDEO_OPTIONS } from '../src/modules/streaming/ffmpeg';

describe('Discord-compatible video encoding options', () => {
    it('disables B-frames to match the SPS max_num_reorder_frames=0 rewrite', () => {
        expect(REALTIME_VIDEO_OPTIONS).toEqual(['-bf', '0']);
    });
});
