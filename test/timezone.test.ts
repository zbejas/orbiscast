import { describe, expect, it } from 'vitest';
import {
    getDateKey,
    getDayBounds,
    isValidDateKey,
    resolveTimeZone,
    shiftDateKey,
} from '../src/utils/timezone';
import { getDayBounds as getBrowserDayBounds } from '../web/src/lib/format';

const HOUR_MS = 60 * 60 * 1000;

describe('timezone helpers', () => {
    it('validates calendar date keys', () => {
        expect(isValidDateKey('2026-02-03')).toBe(true);
        expect(isValidDateKey('2026-02-30')).toBe(false);
        expect(isValidDateKey('2026-13-01')).toBe(false);
        expect(isValidDateKey('2026-2-3')).toBe(false);
        expect(isValidDateKey('today')).toBe(false);
    });

    it('shifts date keys across month and year boundaries', () => {
        expect(shiftDateKey('2026-03-08', 1)).toBe('2026-03-09');
        expect(shiftDateKey('2026-12-31', 1)).toBe('2027-01-01');
        expect(shiftDateKey('2026-03-01', -1)).toBe('2026-02-28');
    });

    it('resolves the date key in the configured timezone', () => {
        expect(getDateKey(Date.parse('2026-03-08T04:30:00Z'), 'America/New_York')).toBe('2026-03-07');
        expect(getDateKey(Date.parse('2026-03-08T05:00:00Z'), 'America/New_York')).toBe('2026-03-08');
        expect(getDateKey(Date.parse('2026-03-08T05:00:00Z'), 'UTC')).toBe('2026-03-08');
    });

    it('uses a 23 hour day across spring forward', () => {
        const bounds = getDayBounds('2026-03-08', 'America/New_York');
        expect(bounds.start).toBe(Date.parse('2026-03-08T05:00:00Z'));
        expect(bounds.end).toBe(Date.parse('2026-03-09T04:00:00Z'));
        expect(bounds.end - bounds.start).toBe(23 * 60 * 60 * 1000);
    });

    it('uses a 25 hour day across fall back', () => {
        const bounds = getDayBounds('2026-11-01', 'America/New_York');
        expect(bounds.start).toBe(Date.parse('2026-11-01T04:00:00Z'));
        expect(bounds.end).toBe(Date.parse('2026-11-02T05:00:00Z'));
        expect(bounds.end - bounds.start).toBe(25 * 60 * 60 * 1000);
    });

    it('computes day bounds in non-US timezones', () => {
        const bounds = getDayBounds('2026-03-08', 'Asia/Tokyo');
        expect(bounds.start).toBe(Date.parse('2026-03-07T15:00:00Z'));
        expect(bounds.end).toBe(Date.parse('2026-03-08T15:00:00Z'));
        expect(bounds.end - bounds.start).toBe(24 * HOUR_MS);
    });

    it('handles Santiago midnight spring-forward', () => {
        const bounds = getDayBounds('2026-09-06', 'America/Santiago');
        expect(bounds.start).toBe(Date.parse('2026-09-06T04:00:00Z'));
        expect(bounds.end).toBe(Date.parse('2026-09-07T03:00:00Z'));
        expect(bounds.end - bounds.start).toBe(23 * HOUR_MS);
        expect(getDateKey(bounds.start, 'America/Santiago')).toBe('2026-09-06');
        expect(getDateKey(bounds.start - 1, 'America/Santiago')).toBe('2026-09-05');
        expect(getDateKey(bounds.end - 1, 'America/Santiago')).toBe('2026-09-06');
    });

    it('handles Santiago midnight fall-back', () => {
        const before = getDayBounds('2026-04-04', 'America/Santiago');
        expect(before.start).toBe(Date.parse('2026-04-04T03:00:00Z'));
        expect(before.end).toBe(Date.parse('2026-04-05T04:00:00Z'));
        expect(before.end - before.start).toBe(25 * HOUR_MS);

        const transitionDay = getDayBounds('2026-04-05', 'America/Santiago');
        expect(transitionDay.start).toBe(Date.parse('2026-04-05T04:00:00Z'));
        expect(transitionDay.end).toBe(Date.parse('2026-04-06T04:00:00Z'));
        expect(transitionDay.end - transitionDay.start).toBe(24 * HOUR_MS);
        expect(getDateKey(transitionDay.start - 1, 'America/Santiago')).toBe('2026-04-04');
    });

    it('mirrors day bounds in the browser formatter', () => {
        expect(getBrowserDayBounds('2026-03-08', 'America/New_York')).toEqual(
            getDayBounds('2026-03-08', 'America/New_York')
        );
        expect(getBrowserDayBounds('2026-11-01', 'America/New_York')).toEqual(
            getDayBounds('2026-11-01', 'America/New_York')
        );
        expect(getBrowserDayBounds('2026-09-06', 'America/Santiago')).toEqual(
            getDayBounds('2026-09-06', 'America/Santiago')
        );
        expect(getBrowserDayBounds('2026-04-04', 'America/Santiago')).toEqual(
            getDayBounds('2026-04-04', 'America/Santiago')
        );
        expect(getBrowserDayBounds('2026-03-08', 'Asia/Tokyo')).toEqual(
            getDayBounds('2026-03-08', 'Asia/Tokyo')
        );
    });

    it('falls back to UTC for an invalid timezone and rejects invalid days', () => {
        expect(resolveTimeZone('Not/A_Zone')).toBe('UTC');
        expect(getDayBounds('2026-01-01', 'Not/A_Zone').start).toBe(Date.parse('2026-01-01T00:00:00Z'));
        expect(() => getDayBounds('2026-02-30', 'UTC')).toThrow();
    });
});
