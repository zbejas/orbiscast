import type { AudioStreamSelection } from './audio-selection';
import type { MediaStream } from './types';

/**
 * Builds FFmpeg input options for a direct-play file.
 *
 * Uses an accurate input seek when starting at an offset and disables EOF
 * reconnect so a finite local file does not loop.
 *
 * @param offsetSeconds - Start offset in seconds; non-finite and negative values are ignored
 */
export function directPlayInputOptions(offsetSeconds: number): string[] {
    const inputOptions: string[] = [];
    if (Number.isFinite(offsetSeconds) && offsetSeconds > 0) {
        inputOptions.push('-ss', offsetSeconds.toFixed(3));
    }
    inputOptions.push('-reconnect_at_eof', '0');
    return inputOptions;
}

/**
 * Finds the zero-based ordinal of the selected audio stream.
 *
 * Returns null when the selected stream is the first audio stream or when no
 * audio stream was selected, matching the library's default `0:a:0?` mapping.
 *
 * @param streams - Normalized media streams for the item
 * @param selection - Audio selection returned by `selectAudioStream`
 */
export function directPlayAudioStreamIndex(
    streams: readonly MediaStream[],
    selection: AudioStreamSelection | null
): number | null {
    if (!selection) {
        return null;
    }
    const audioStreams = streams.filter(stream => stream.type === 'audio');
    const ordinal = audioStreams.findIndex(
        stream => stream === selection.stream || stream.id === selection.stream.id
    );
    return ordinal > 0 ? ordinal : null;
}
