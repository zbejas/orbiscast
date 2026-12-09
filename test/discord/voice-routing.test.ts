import { describe, expect, it } from 'vitest';
import { classifyPlaybackCategory } from '../../src/modules/discord/voice-routing';

describe('classifyPlaybackCategory', () => {
    it.each([
        ['NFL', 'NFL'],
        ['NCAAF College Football', 'NCAAF'],
        ['NCAAB College Basketball', 'NCAAB'],
        ['NBA', 'NBA'],
        ['WNBA', 'WNBA'],
        ['NHL Hockey', 'NHL'],
        ['MLB Baseball', 'MLB'],
        ['EPL Soccer', 'EPL'],
        ['ATP Tennis', 'ATP'],
        ['WTA Tennis', 'WTA'],
        ['Golf', 'Other Sports'],
    ])('routes %s to %s', (label, expected) => {
        expect(classifyPlaybackCategory(label, null)).toBe(expected);
    });

    it('uses the programme title when the channel group is generic', () => {
        expect(classifyPlaybackCategory('Sports', 'NFL: Chiefs vs Bills')).toBe('NFL');
    });

    it('uses Live Stream only when no supported category is identifiable', () => {
        expect(classifyPlaybackCategory('Entertainment', 'Movie Channel')).toBe('Live Stream');
    });
});
