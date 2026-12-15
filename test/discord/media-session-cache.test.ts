import { describe, expect, it } from 'vitest';
import { MediaSessionCache } from '../../src/modules/discord/media-commands';

function libs(sourceId: number) {
    return {
        kind: 'libs' as const,
        sourceId,
        sourceName: `Source ${sourceId}`,
        libraries: [],
    };
}

describe('MediaSessionCache', () => {
    it('expires sessions after the TTL', () => {
        let now = 1_000;
        const cache = new MediaSessionCache(10, 500, () => now);
        const token = cache.set(libs(1));

        expect(cache.get(token)).toEqual(libs(1));
        now += 501;
        expect(cache.get(token)).toBeUndefined();
        expect(cache.size).toBe(0);
    });

    it('evicts the oldest sessions when bounded', () => {
        const cache = new MediaSessionCache(2, 10_000, () => 1_000);
        const first = cache.set(libs(1));
        const second = cache.set(libs(2));
        const third = cache.set(libs(3));

        expect(cache.size).toBe(2);
        expect(cache.get(first)).toBeUndefined();
        expect(cache.get(second)).toEqual(libs(2));
        expect(cache.get(third)).toEqual(libs(3));
    });
});
