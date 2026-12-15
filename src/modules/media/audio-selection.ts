import type { MediaStream } from './types';

/** Why a particular audio stream was selected. */
export type AudioSelectionReason = 'default-english' | 'english' | 'default' | 'first';

/** The audio stream chosen for playback and the provider identifiers to request. */
export interface AudioStreamSelection {
    stream: MediaStream;
    /** Provider global stream id, used by Plex `audioStreamID`. */
    streamId: number;
    /** Per-part stream index, used by Jellyfin and Emby `AudioStreamIndex`. */
    streamIndex: number | null;
    reason: AudioSelectionReason;
}

/**
 * Returns true when an audio stream is English, checking the normalized
 * language tag first and the display title when no language is present.
 *
 * @param stream - Normalized media stream
 */
export function isEnglishAudioStream(stream: MediaStream): boolean {
    if (stream.type !== 'audio') {
        return false;
    }
    const language = stream.language?.trim().toLowerCase() ?? '';
    if (language) {
        if (language === 'en' || language === 'eng' || language === 'english') {
            return true;
        }
        if (language.startsWith('english')) {
            return true;
        }
        const primary = language.split(/[-_]/)[0] ?? '';
        return primary === 'en' || primary === 'eng';
    }
    const title = stream.displayTitle?.trim().toLowerCase() ?? '';
    return /(^|[^a-z])english([^a-z]|$)/.test(title);
}

/**
 * Selects the preferred audio stream for playback.
 *
 * Preference order: default English, non-default English, default audio, then
 * the first audio stream. Returns null when the item has no audio streams.
 *
 * @param streams - Normalized media streams for the item
 */
export function selectAudioStream(
    streams: readonly MediaStream[]
): AudioStreamSelection | null {
    const audioStreams = streams.filter(stream => stream.type === 'audio');
    if (audioStreams.length === 0) {
        return null;
    }

    const englishStreams = audioStreams.filter(isEnglishAudioStream);
    const defaultEnglish = englishStreams.find(stream => stream.default);
    const nonDefaultEnglish = englishStreams.find(stream => !stream.default);
    const defaultAudio = audioStreams.find(stream => stream.default);
    const firstAudio = audioStreams[0];

    let selected: MediaStream | undefined;
    let reason: AudioSelectionReason;
    if (defaultEnglish) {
        selected = defaultEnglish;
        reason = 'default-english';
    } else if (nonDefaultEnglish) {
        selected = nonDefaultEnglish;
        reason = 'english';
    } else if (defaultAudio) {
        selected = defaultAudio;
        reason = 'default';
    } else {
        selected = firstAudio;
        reason = 'first';
    }

    if (!selected) {
        return null;
    }
    return {
        stream: selected,
        streamId: selected.id,
        streamIndex: selected.index,
        reason,
    };
}
