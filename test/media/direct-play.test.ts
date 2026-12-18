import { describe, expect, it } from 'vitest';
import { selectAudioStream } from '../../src/modules/media/audio-selection';
import {
    directPlayAudioStreamIndex,
    directPlayInputOptions,
} from '../../src/modules/media/direct-play';
import type { MediaStream } from '../../src/modules/media/types';

function stream(
    id: number,
    type: MediaStream['type'],
    overrides: Partial<MediaStream> = {}
): MediaStream {
    return {
        id,
        index: id,
        type,
        codec: 'aac',
        language: null,
        displayTitle: null,
        default: false,
        forced: false,
        burnable: false,
        ...overrides,
    };
}

describe('directPlayInputOptions', () => {
    it('formats a positive offset with stable precision', () => {
        expect(directPlayInputOptions(10)).toEqual([
            '-ss',
            '10.000',
            '-reconnect_at_eof',
            '0',
        ]);
        expect(directPlayInputOptions(90.12345)).toEqual([
            '-ss',
            '90.123',
            '-reconnect_at_eof',
            '0',
        ]);
    });

    it('ignores zero, negative, and non-finite offsets', () => {
        const expected = ['-reconnect_at_eof', '0'];
        expect(directPlayInputOptions(0)).toEqual(expected);
        expect(directPlayInputOptions(-5)).toEqual(expected);
        expect(directPlayInputOptions(Number.NaN)).toEqual(expected);
        expect(directPlayInputOptions(Number.POSITIVE_INFINITY)).toEqual(expected);
        expect(directPlayInputOptions(Number.NEGATIVE_INFINITY)).toEqual(expected);
    });
});

describe('directPlayAudioStreamIndex', () => {
    it('returns the zero-based ordinal for a non-first audio stream', () => {
        const streams = [
            stream(1, 'video', { codec: 'h264' }),
            stream(10, 'audio', { language: 'jpn', default: true }),
            stream(20, 'subtitle', { language: 'eng' }),
            stream(11, 'audio', { language: 'eng', default: false }),
        ];
        const selection = selectAudioStream(streams);
        expect(selection?.streamId).toBe(11);
        expect(directPlayAudioStreamIndex(streams, selection)).toBe(1);
    });

    it('returns null for the first audio stream or no selection', () => {
        const streams = [
            stream(10, 'audio', { language: 'eng', default: true }),
            stream(11, 'audio', { language: 'fra', default: false }),
        ];
        expect(directPlayAudioStreamIndex(streams, selectAudioStream(streams))).toBeNull();
        expect(directPlayAudioStreamIndex(streams, null)).toBeNull();
        expect(directPlayAudioStreamIndex([], null)).toBeNull();
    });

    it('returns null when the selected stream is not in the item', () => {
        const streams = [stream(10, 'audio', { language: 'eng', default: true })];
        const selection = selectAudioStream([stream(99, 'audio', { language: 'eng' })]);
        expect(directPlayAudioStreamIndex(streams, selection)).toBeNull();
    });
});
