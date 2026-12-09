import { describe, expect, it } from 'vitest';
import { dateKeyInTimeZone, dateKeyToTimeZoneStart, shiftTimeZoneDateKey } from '../web/src/lib/format';

describe('Eastern Time guide calendar', () => {
    it('uses EST midnight in winter and EDT midnight in summer', () => {
        expect(dateKeyToTimeZoneStart('2026-01-15')).toBe(Date.UTC(2026, 0, 15, 5));
        expect(dateKeyToTimeZoneStart('2026-07-15')).toBe(Date.UTC(2026, 6, 15, 4));
    });

    it('uses the correct 23-hour and 25-hour days at daylight-saving transitions', () => {
        const springStart = dateKeyToTimeZoneStart('2026-03-08');
        const springEnd = dateKeyToTimeZoneStart('2026-03-09');
        const fallStart = dateKeyToTimeZoneStart('2026-11-01');
        const fallEnd = dateKeyToTimeZoneStart('2026-11-02');
        expect(springEnd - springStart).toBe(23 * 60 * 60 * 1000);
        expect(fallEnd - fallStart).toBe(25 * 60 * 60 * 1000);
    });

    it('derives and shifts calendar keys in Eastern Time', () => {
        expect(dateKeyInTimeZone(Date.UTC(2026, 0, 15, 4, 30))).toBe('2026-01-14');
        expect(shiftTimeZoneDateKey('2026-03-08', 1)).toBe('2026-03-09');
    });
});
