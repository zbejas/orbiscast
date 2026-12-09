import type { MediaStream } from './types';

/** Select the default English audio track, or the first English track. */
export function selectEnglishAudioStream(streams: readonly MediaStream[]): MediaStream | null {
    const english = streams.filter(stream => stream.type === 'audio' && (isEnglishLanguage(stream.language) || isEnglishLanguage(stream.displayTitle)));
    return english.find(stream => stream.default) ?? english[0] ?? null;
}

function isEnglishLanguage(value: string | null): boolean {
    if (!value) return false;
    const normalized = value.trim().toLowerCase().replace(/_/g, '-');
    return /^(?:en|eng)(?:-|$)/.test(normalized) || /^english(?:\b|$)/.test(normalized);
}
