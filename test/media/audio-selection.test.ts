import { describe, expect, it } from 'vitest';
import { selectEnglishAudioStream } from '../../src/modules/media/audio-selection';
import type { MediaStream } from '../../src/modules/media/types';

function audio(overrides: Partial<MediaStream>): MediaStream {
    return { id: 1, index: 1, type: 'audio', codec: 'aac', language: 'eng',
        displayTitle: null, default: false, forced: false, burnable: false, ...overrides };
}

describe('selectEnglishAudioStream', () => {
    it('prefers the server-default English track over other English tracks', () => {
        expect(selectEnglishAudioStream([
            audio({ id: 10, language: 'eng' }), audio({ id: 11, language: 'en-US', default: true }),
        ])?.id).toBe(11);
    });
    it('selects the first English track when none is marked default', () => {
        expect(selectEnglishAudioStream([
            audio({ id: 20, language: 'deu' }), audio({ id: 21, language: 'English' }),
        ])?.id).toBe(21);
    });
    it('recognizes ISO language tags and English names', () => {
        for (const language of ['en', 'eng', 'en-GB', 'en_US', 'English (US)']) {
            expect(selectEnglishAudioStream([audio({ language })])?.language).toBe(language);
        }
    });
    it('recognizes English in Emby display titles when the language metadata is missing', () => {
        expect(selectEnglishAudioStream([
            audio({ id: 30, language: null, displayTitle: 'German - DTS-HD MA' }),
            audio({ id: 31, language: null, displayTitle: 'English - TrueHD Atmos' }),
        ])?.id).toBe(31);
    });
    it('returns null when no English audio track exists or language is unknown', () => {
        expect(selectEnglishAudioStream([audio({ language: 'deu' })])).toBeNull();
        expect(selectEnglishAudioStream([audio({ language: null })])).toBeNull();
    });
    it('ignores non-audio streams', () => {
        expect(selectEnglishAudioStream([audio({ type: 'subtitle' })])).toBeNull();
    });
});
