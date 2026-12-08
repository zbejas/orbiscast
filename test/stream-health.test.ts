import { describe, expect, it } from 'vitest';
import { getStreamStallDurationMs } from '../src/modules/streaming/persistent-session';

describe('media stream health', () => {
    const now = 100_000;
    it('ignores normal packet gaps', () => expect(getStreamStallDurationMs(now, 75_000, 80_000, true)).toBeNull());
    it('detects video stalls while audio continues', () => expect(getStreamStallDurationMs(now, 65_000, 99_000, true)).toBe(35_000));
    it('detects audio stalls while video continues', () => expect(getStreamStallDurationMs(now, 99_000, 68_000, true)).toBe(32_000));
    it('supports video-only streams', () => expect(getStreamStallDurationMs(now, 69_000, 0, false)).toBe(31_000));
    it('honors the threshold boundary', () => {
        expect(getStreamStallDurationMs(now, 70_000, 99_000, true)).toBe(30_000);
        expect(getStreamStallDurationMs(now, 70_001, 99_000, true)).toBeNull();
    });
});
