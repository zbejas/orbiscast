import { describe, expect, it } from 'vitest';
import { resolveSubtitleStreamIndex } from '../src/modules/media/subtitle-selection';
import type { MediaStream } from '../src/modules/media/types';

const streams: MediaStream[] = [
    { id: 4, index: 2, type: 'subtitle', codec: 'subrip', language: 'eng', displayTitle: null, burnable: true, default: true, forced: false },
    { id: 5, index: 3, type: 'subtitle', codec: 'ass', language: 'eng', displayTitle: null, burnable: false, default: false, forced: false },
];

describe('subtitle stream selection', () => {
    it('returns no stream when subtitle playback is globally disabled', () => {
        expect(resolveSubtitleStreamIndex(streams, 'auto', false)).toBeNull();
        expect(resolveSubtitleStreamIndex(streams, 4, false)).toBeNull();
    });

    it('keeps automatic selection and explicit track selection when enabled', () => {
        expect(resolveSubtitleStreamIndex(streams, 'auto', true)).toBe(2);
        expect(resolveSubtitleStreamIndex(streams, 4, true)).toBe(2);
    });

    it('keeps Off authoritative even when subtitle playback is enabled', () => {
        expect(resolveSubtitleStreamIndex(streams, 'off', true)).toBeNull();
    });
});
