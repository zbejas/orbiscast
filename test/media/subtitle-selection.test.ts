import { describe, expect, it } from 'vitest';
import { resolveSubtitleStreamIndex } from '../../src/modules/media/subtitle-selection';
import type { MediaStream } from '../../src/modules/media/types';

const tracks: MediaStream[] = [
    { id: 1, index: 1, type: 'subtitle', codec: 'subrip', language: 'eng', displayTitle: 'English full', default: true, forced: false, burnable: true },
    { id: 2, index: 2, type: 'subtitle', codec: 'subrip', language: 'eng', displayTitle: 'English forced', default: false, forced: true, burnable: true },
    { id: 3, index: 3, type: 'subtitle', codec: 'subrip', language: 'spa', displayTitle: 'Spanish', default: false, forced: false, burnable: true },
    { id: 4, index: 4, type: 'audio', codec: 'aac', language: 'eng', displayTitle: 'Audio', default: true, forced: false, burnable: false },
];

describe('automatic subtitle selection', () => {
    it('prefers forced dialogue/sign translations over full default subtitles', () => {
        expect(resolveSubtitleStreamIndex(tracks, 'auto')).toBe(2);
    });

    it('uses the default subtitle when no forced track exists', () => {
        expect(resolveSubtitleStreamIndex([tracks[0], tracks[2]], 'auto')).toBe(1);
    });

    it('uses English when there is no forced or default track', () => {
        expect(resolveSubtitleStreamIndex([tracks[2], { ...tracks[0], language: 'eng', default: false, index: 5, id: 5 }], 'auto')).toBe(5);
    });

    it('falls back to the first subtitle track when no English track exists', () => {
        expect(resolveSubtitleStreamIndex([tracks[2]], 'auto')).toBe(3);
    });

    it('honors off and explicit stream selection', () => {
        expect(resolveSubtitleStreamIndex(tracks, 'off')).toBeNull();
        expect(resolveSubtitleStreamIndex(tracks, '3')).toBe(3);
    });

    it('ignores non-subtitle and non-burnable tracks', () => {
        expect(resolveSubtitleStreamIndex([{ ...tracks[0], burnable: false }, tracks[3]], 'auto')).toBeNull();
    });
});
