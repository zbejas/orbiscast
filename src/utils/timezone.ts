const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const HOUR_MS = 60 * 60 * 1000;
const OFFSET_SAMPLE_HOURS = [-48, -24, -12, -6, -3, -1, 0, 1, 3, 6, 12, 24, 48];

/**
 * Returns a valid IANA timezone, falling back to UTC for missing or invalid
 * identifiers.
 *
 * @param timeZone - Candidate timezone identifier
 * @returns A timezone accepted by Intl
 */
export function resolveTimeZone(timeZone?: string | null): string {
    if (!timeZone) {
        return 'UTC';
    }
    try {
        new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
        return timeZone;
    } catch {
        return 'UTC';
    }
}

/**
 * Validates a calendar date key in YYYY-MM-DD form.
 *
 * @param value - Date key candidate
 * @returns True when the string is a real calendar date
 */
export function isValidDateKey(value: string): boolean {
    const match = DATE_KEY_PATTERN.exec(value);
    if (!match) {
        return false;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
}

/**
 * Returns the calendar date key for an instant in a timezone.
 *
 * @param value - Epoch milliseconds or Date
 * @param timeZone - IANA timezone identifier
 * @returns Date key such as `2026-03-08`
 */
export function getDateKey(value: number | Date = Date.now(), timeZone?: string | null): string {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: resolveTimeZone(timeZone),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    const date = value instanceof Date ? value : new Date(value);
    let year = '';
    let month = '';
    let day = '';
    for (const part of formatter.formatToParts(date)) {
        if (part.type === 'year') year = part.value;
        if (part.type === 'month') month = part.value;
        if (part.type === 'day') day = part.value;
    }
    return `${year}-${month}-${day}`;
}

/**
 * Shifts a date key by whole calendar days without using the process timezone.
 *
 * @param day - Date key in YYYY-MM-DD form
 * @param days - Signed number of calendar days
 * @returns Shifted date key
 */
export function shiftDateKey(day: string, days: number): string {
    const parts = parseParts(day);
    const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
    const year = String(shifted.getUTCFullYear()).padStart(4, '0');
    const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const date = String(shifted.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${date}`;
}

/**
 * Returns the UTC millisecond bounds for one local calendar day.
 *
 * @param day - Date key in YYYY-MM-DD form
 * @param timeZone - IANA timezone identifier
 * @returns Day start and next-day start in epoch milliseconds
 */
export function getDayBounds(
    day: string,
    timeZone?: string | null
): { start: number; end: number } {
    if (!isValidDateKey(day)) {
        throw new Error(`Invalid date key: ${day}`);
    }
    const zone = resolveTimeZone(timeZone);
    const current = parseParts(day);
    const next = parseParts(shiftDateKey(day, 1));
    return {
        start: localDayStart(current.year, current.month, current.day, zone),
        end: localDayStart(next.year, next.month, next.day, zone),
    };
}

function parseParts(day: string): { year: number; month: number; day: number } {
    if (!isValidDateKey(day)) {
        throw new Error(`Invalid date key: ${day}`);
    }
    const match = DATE_KEY_PATTERN.exec(day);
    if (!match) {
        throw new Error(`Invalid date key: ${day}`);
    }
    return {
        year: Number(match[1]),
        month: Number(match[2]),
        day: Number(match[3]),
    };
}

function timeZoneOffsetMs(timestamp: number, timeZone: string): number {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    });
    const values: Record<string, string> = {};
    for (const part of formatter.formatToParts(new Date(timestamp))) {
        if (part.type !== 'literal') {
            values[part.type] = part.value;
        }
    }
    const year = Number(values.year);
    const month = Number(values.month);
    const day = Number(values.day);
    const hour = Number(values.hour);
    const minute = Number(values.minute);
    const second = Number(values.second);
    const wholeSeconds = Math.floor(timestamp / 1000) * 1000;
    const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    return asUtc - wholeSeconds;
}

/**
 * Resolves the earliest instant whose local calendar date is the requested day.
 * Sampling offsets around midnight handles skipped and repeated midnights
 * (for example Chile's DST transitions at 00:00) without oscillation.
 */
function localDayStart(year: number, month: number, day: number, timeZone: string): number {
    const naive = Date.UTC(year, month - 1, day);
    const targetKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const offsets = new Set<number>();
    for (const hours of OFFSET_SAMPLE_HOURS) {
        offsets.add(timeZoneOffsetMs(naive + hours * HOUR_MS, timeZone));
    }

    let earliest: number | null = null;
    let earliestAfter: number | null = null;
    for (const offset of offsets) {
        const candidate = naive - offset;
        const candidateKey = getDateKey(candidate, timeZone);
        if (candidateKey === targetKey) {
            if (earliest === null || candidate < earliest) {
                earliest = candidate;
            }
        } else if (candidateKey > targetKey) {
            if (earliestAfter === null || candidate < earliestAfter) {
                earliestAfter = candidate;
            }
        }
    }

    if (earliest !== null) {
        return earliest;
    }
    if (earliestAfter !== null) {
        return earliestAfter;
    }
    return naive - timeZoneOffsetMs(naive, timeZone);
}
