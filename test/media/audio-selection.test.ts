import { describe, expect, it } from 'vitest';
import {
    isEnglishAudioStream,
    selectAudioStream,
} from '../../src/modules/media/audio-selection';
import { buildTranscodeUrl } from '../../src/modules/plex/transcode';
import type { MediaStream } from '../../src/modules/media/types';

function audio(
    id: number,
    overrides: Partial<MediaStream> = {}
): MediaStream {
    return {
        id,
        index: id,
        type: 'audio',
        codec: 'aac',
        language: null,
        displayTitle: null,
        default: false,
        forced: false,
        burnable: false,
        ...overrides,
    };
}

describe('selectAudioStream', () => {
    it('prefers the default English track over non-default English and other defaults', () => {
        const streams = [
            audio(1, { language: 'jpn', default: true }),
            audio(2, { language: 'eng', default: false }),
            audio(3, { language: 'eng', default: true }),
        ];
        expect(selectAudioStream(streams)).toMatchObject({
            streamId: 3,
            streamIndex: 3,
            reason: 'default-english',
        });
    });

    it('prefers a non-default English track over a non-English default', () => {
        const streams = [
            audio(10, { language: 'fra', default: true }),
            audio(11, { language: 'en-US', default: false }),
        ];
        expect(selectAudioStream(streams)).toMatchObject({
            streamId: 11,
            streamIndex: 11,
            reason: 'english',
        });
    });

    it('falls back to the default audio track when no English track exists', () => {
        const streams = [
            audio(20, { language: 'deu', default: false }),
            audio(21, { language: 'spa', default: true }),
        ];
        expect(selectAudioStream(streams)).toMatchObject({
            streamId: 21,
            streamIndex: 21,
            reason: 'default',
        });
    });

    it('falls back to the first audio track when none is English or default', () => {
        const streams = [
            audio(30, { language: 'deu', default: false }),
            audio(31, { language: 'fra', default: false }),
        ];
        expect(selectAudioStream(streams)).toMatchObject({
            streamId: 30,
            streamIndex: 30,
            reason: 'first',
        });
    });

    it('returns null when there are no audio streams', () => {
        expect(
            selectAudioStream([
                {
                    ...audio(40),
                    type: 'subtitle',
                    language: 'eng',
                },
            ])
        ).toBeNull();
        expect(selectAudioStream([])).toBeNull();
    });

    it('detects English from language tags and display titles', () => {
        expect(isEnglishAudioStream(audio(1, { language: 'en' }))).toBe(true);
        expect(isEnglishAudioStream(audio(1, { language: 'eng' }))).toBe(true);
        expect(isEnglishAudioStream(audio(1, { language: 'en-GB' }))).toBe(true);
        expect(isEnglishAudioStream(audio(1, { language: 'English' }))).toBe(true);
        expect(
            isEnglishAudioStream(
                audio(1, { language: null, displayTitle: 'English 5.1' })
            )
        ).toBe(true);
        expect(isEnglishAudioStream(audio(1, { language: 'jpn' }))).toBe(false);
        expect(isEnglishAudioStream(audio(1, { language: null, displayTitle: 'Director Commentary' }))).toBe(false);
    });
});

describe('Plex transcode audio selection parameter', () => {
    it('includes audioStreamID only when an audio stream was selected', () => {
        const base = {
            baseUrl: 'http://plex.test:32400/',
            token: 'fixture-token',
            clientIdentifier: 'client-1',
            ratingKey: '1001',
            mediaIndex: 0,
            partIndex: 0,
            quality: '1080p-8' as const,
            subtitleStreamId: null,
            offsetSeconds: 0,
            sessionId: 'session-1',
        };
        const withAudio = new URL(buildTranscodeUrl({ ...base, audioStreamId: 101 }));
        expect(withAudio.searchParams.get('audioStreamID')).toBe('101');

        const withoutAudio = new URL(buildTranscodeUrl(base));
        expect(withoutAudio.searchParams.has('audioStreamID')).toBe(false);

        const nullAudio = new URL(buildTranscodeUrl({ ...base, audioStreamId: null }));
        expect(nullAudio.searchParams.has('audioStreamID')).toBe(false);
    });
});
