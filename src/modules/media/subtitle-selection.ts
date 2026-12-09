import type { MediaStream } from './types';

/**
 * Selects a subtitle stream for Discord playback.
 *
 * Forced tracks contain dialogue/sign translations intended to appear even
 * when full subtitles are not selected. Prefer those in automatic mode, then
 * the server's default track, then an English track, and finally the first
 * burnable track. Explicit user selections always win.
 */
export function resolveSubtitleStreamIndex(
    streams: MediaStream[],
    mode: string | number,
    enabled = true
): number | null {
    if (!enabled || mode === 'off') return null;

    const candidates = streams.filter(
        (stream): stream is MediaStream & { index: number } =>
            stream.type === 'subtitle' && stream.burnable && stream.index !== null
    );
    if (candidates.length === 0) return null;

    if (mode === 'auto' || mode === '' || mode === undefined) {
        const preferred =
            candidates.find(stream => stream.forced) ??
            candidates.find(stream => stream.default) ??
            candidates.find(stream => /^(eng|en)([-_]|$)/i.test(stream.language ?? '')) ??
            candidates[0];
        return preferred?.index ?? null;
    }

    const id = Number(mode);
    if (!Number.isFinite(id)) return candidates[0]?.index ?? null;
    const byId = candidates.find(stream => stream.id === id);
    if (byId) return byId.index;
    const byIndex = candidates.find(stream => stream.index === id);
    if (byIndex) return byIndex.index;
    return candidates[0]?.index ?? null;
}
