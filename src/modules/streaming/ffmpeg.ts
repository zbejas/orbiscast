import type { FfmpegProfile } from '../../shared/types';

/**
 * Valid low-latency input options. The streaming library's `minimizeLatency`
 * passes `-flags lowdelay`, which FFmpeg rejects (the decoder constant is
 * `low_delay`), so OrbisCast applies the same intent itself.
 */
export const LOW_LATENCY_INPUT_OPTIONS = [
    '-fflags',
    'nobuffer',
    '-flags',
    'low_delay',
    '-flush_packets',
    '1',
    '-max_delay',
    '100000',
];

/** Number of FFmpeg stderr lines kept for a failure message. */
export const FFMPEG_LOG_LINES = 25;

/**
 * Seconds between forced IDR frames.
 *
 * The streaming library hardcodes a one-second interval. At 1080p a one-second
 * keyframe can be 150 KB or more, so the burst is a large fraction of the
 * configured bitrate and arrives as a visible stall when the network cannot
 * drain it instantly. Two seconds keeps the join delay reasonable while
 * halving the number of keyframe bursts and making each one smaller.
 */
export const KEYFRAME_INTERVAL_SECONDS = 2;

/** FFmpeg options that replace the library's one-second keyframe interval. */
export const KEYFRAME_OPTIONS = [
    '-force_key_frames',
    `expr:gte(t,n_forced*${KEYFRAME_INTERVAL_SECONDS})`,
];

/**
 * Flushes each NUT packet to the pipe immediately instead of waiting for
 * FFmpeg's AVIO buffer. `-flush_packets` in the input option list only affects
 * the input format context, so the output muxer needs its own flag.
 */
export const OUTPUT_FLUSH_OPTIONS = ['-flush_packets', '1'];

/** Generic reconnect options understood by FFmpeg's HTTP(S) protocol. */
const RECONNECT_INPUT_OPTIONS = [
    '-reconnect',
    '1',
    '-reconnect_at_eof',
    '1',
    '-reconnect_streamed',
    '1',
];

const HTTP_ONLY_INPUT_OPTIONS = new Set([
    '-reconnect',
    '-reconnect_at_eof',
    '-reconnect_streamed',
    '-reconnect_delay_max',
]);

/**
 * Clamps excessive reconnect delays in FFmpeg input option lists. The
 * streaming library appends its own `-reconnect_delay_max 4294` after custom
 * input options, so a later large value would override the profile's delay.
 *
 * @param args - Input option tokens, possibly flag/value pairs or combined
 * @param maxDelaySeconds - Largest delay kept; larger values become fallback
 * @param fallbackSeconds - Replacement delay for excessive values
 * @returns Rewritten option tokens
 */
export function hasReconnectAtEofDisabled(args: readonly string[]): boolean {
    for (let index = 0; index < args.length; index++) {
        const current = args[index];
        if (current === undefined) continue;
        const trimmed = current.trim();
        if (trimmed === '-reconnect_at_eof') {
            const next = args[index + 1];
            if (next !== undefined && next.trim() === '0') return true;
            index++;
            continue;
        }
        const combined = /^\s*-reconnect_at_eof\s+(\d+)\s*$/.exec(current);
        if (combined && combined[1] === '0') return true;
    }
    return false;
}

/**
 * Forces reconnect-at-EOF off across FFmpeg input option lists. Direct media
 * files are finite HTTP streams, so the streaming library's appended
 * `-reconnect_at_eof 1` would reopen the file at EOF instead of finishing.
 *
 * @param args - Input option tokens, possibly flag/value pairs or combined
 * @param disabled - True when the input must not reconnect at EOF
 * @returns Rewritten option tokens
 */
export function overrideReconnectAtEofOptions(
    args: readonly string[],
    disabled: boolean
): string[] {
    if (!disabled) return [...args];
    const output: string[] = [];
    for (let index = 0; index < args.length; index++) {
        const current = args[index];
        if (current === undefined) continue;
        const trimmed = current.trim();
        if (trimmed === '-reconnect_at_eof') {
            output.push(current);
            const next = args[index + 1];
            if (next !== undefined && /^\d+$/.test(next.trim())) {
                output.push(next.trim() === '0' ? next : '0');
                index++;
            }
            continue;
        }
        const combined = /^(\s*-reconnect_at_eof\s+)(\d+)(\s*)$/.exec(current);
        if (combined) {
            output.push(
                combined[2] === '0' ? current : `${combined[1]}0${combined[3]}`
            );
            continue;
        }
        output.push(current);
    }
    return output;
}

/**
 * Builds FFmpeg output map options for a selected audio stream ordinal.
 * The streaming library always maps `0:a:0?`; when a direct file selects a
 * later audio track, add it and remove the default first audio mapping.
 *
 * @param audioStreamIndex - Zero-based audio stream ordinal, or null/0 for default
 * @returns Additional output options
 */
export function buildAudioStreamMapOptions(
    audioStreamIndex: number | null | undefined
): string[] {
    if (
        typeof audioStreamIndex !== 'number' ||
        !Number.isInteger(audioStreamIndex) ||
        audioStreamIndex <= 0
    ) {
        return [];
    }
    return ['-map', `0:a:${audioStreamIndex}?`, '-map', '-0:a:0?'];
}

export function clampReconnectDelayOptions(
    args: readonly string[],
    maxDelaySeconds = 30,
    fallbackSeconds = 5
): string[] {
    const output: string[] = [];
    for (let index = 0; index < args.length; index++) {
        const current = args[index];
        if (current === undefined) continue;
        const trimmed = current.trim();
        if (trimmed === '-reconnect_delay_max') {
            output.push(current);
            const next = args[index + 1];
            if (next !== undefined && /^\d+$/.test(next.trim())) {
                const value = Number.parseInt(next.trim(), 10);
                output.push(value > maxDelaySeconds ? String(fallbackSeconds) : next);
                index++;
            }
            continue;
        }
        const combined = /^(\s*-reconnect_delay_max\s+)(\d+)(\s*)$/.exec(current);
        if (combined) {
            const value = Number.parseInt(combined[2] ?? '0', 10);
            output.push(
                value > maxDelaySeconds
                    ? `${combined[1]}${fallbackSeconds}${combined[3]}`
                    : current
            );
            continue;
        }
        output.push(current);
    }
    return output;
}

export interface FfmpegProfileOptions {
    /** Live/IPTV input options applied before `-i`. */
    inputOptions: string[];
    /** Provider-safe on-demand input options. Never contains `-re` or live low-latency flags. */
    mediaInputOptions: string[];
    /** Generic output/mux options applied when building the Discord NUT stream. */
    outputOptions: string[];
}

/**
 * Per-profile FFmpeg options. IPTV profiles are allowed to tune network and
 * live-stream behavior; on-demand media has a separate provider-safe list so
 * the library's input read-ahead and B-frame handling stay intact.
 *
 * None of these options use `-af` or `-filter:a`, because the streaming
 * library owns the `volume` and `azmq` audio filter chain.
 */
export const FFMPEG_PROFILE_PRESETS: Record<FfmpegProfile, FfmpegProfileOptions> = {
    default: {
        inputOptions: [],
        mediaInputOptions: [],
        outputOptions: [],
    },
    smooth: {
        inputOptions: [
            '-fflags',
            '+genpts+discardcorrupt',
            '-analyzeduration',
            '5000000',
            '-probesize',
            '5000000',
            '-max_delay',
            '500000',
        ],
        mediaInputOptions: [
            '-fflags',
            '+genpts+discardcorrupt',
            '-analyzeduration',
            '5000000',
            '-probesize',
            '5000000',
        ],
        outputOptions: ['-max_muxing_queue_size', '1024'],
    },
    'low-latency': {
        inputOptions: [...LOW_LATENCY_INPUT_OPTIONS],
        // On-demand provider streams contain B-frames and rely on FFmpeg's
        // read-ahead. Low-latency input flags caused frozen video on media, so
        // this profile keeps provider buffering untouched.
        mediaInputOptions: [],
        outputOptions: [],
    },
    quality: {
        inputOptions: [
            '-fflags',
            '+genpts',
            '-analyzeduration',
            '10000000',
            '-probesize',
            '10000000',
        ],
        mediaInputOptions: [
            '-fflags',
            '+genpts',
            '-analyzeduration',
            '10000000',
            '-probesize',
            '10000000',
        ],
        outputOptions: ['-max_muxing_queue_size', '1024'],
    },
    'iptv-resilience': {
        inputOptions: [
            '-fflags',
            '+genpts+discardcorrupt',
            '-err_detect',
            'ignore_err',
            '-analyzeduration',
            '15000000',
            '-probesize',
            '15000000',
            ...RECONNECT_INPUT_OPTIONS,
            '-reconnect_delay_max',
            '10',
            '-rw_timeout',
            '15000000',
            '-max_delay',
            '1000000',
        ],
        mediaInputOptions: [
            '-fflags',
            '+genpts+discardcorrupt',
            '-err_detect',
            'ignore_err',
            '-analyzeduration',
            '15000000',
            '-probesize',
            '15000000',
            '-rw_timeout',
            '15000000',
        ],
        outputOptions: ['-max_muxing_queue_size', '1024'],
    },
    recommended: {
        inputOptions: [
            '-fflags',
            '+genpts+discardcorrupt',
            '-analyzeduration',
            '5000000',
            '-probesize',
            '5000000',
            ...RECONNECT_INPUT_OPTIONS,
            '-reconnect_delay_max',
            '5',
            '-rw_timeout',
            '10000000',
            '-max_delay',
            '500000',
        ],
        mediaInputOptions: [
            '-fflags',
            '+genpts+discardcorrupt',
            '-analyzeduration',
            '5000000',
            '-probesize',
            '5000000',
            '-rw_timeout',
            '10000000',
        ],
        outputOptions: ['-max_muxing_queue_size', '1024'],
    },
};

function cloneProfileOptions(options: FfmpegProfileOptions): FfmpegProfileOptions {
    return {
        inputOptions: [...options.inputOptions],
        mediaInputOptions: [...options.mediaInputOptions],
        outputOptions: [...options.outputOptions],
    };
}

/**
 * Returns a copy of the configured options for a profile. Unknown profiles fall
 * back to `default` so a stale settings row cannot break playback.
 *
 * @param profile - Profile name from settings
 * @returns Cloned profile option lists
 */
export function getFfmpegProfileOptions(profile: FfmpegProfile | undefined): FfmpegProfileOptions {
    const preset =
        profile && Object.hasOwn(FFMPEG_PROFILE_PRESETS, profile)
            ? FFMPEG_PROFILE_PRESETS[profile]
            : FFMPEG_PROFILE_PRESETS.default;
    return cloneProfileOptions(preset);
}

/**
 * Resolves the options for a playback target.
 *
 * Legacy `minimizeLatency` compatibility: old installs defaulted
 * `minimizeLatency` to true and had no profile field. When the IPTV profile is
 * still `default` and `minimizeLatency` is true, the valid low-latency input
 * options are kept so existing setups behave the same. An explicit profile
 * wins over the legacy switch. On-demand media never receives the legacy
 * low-latency flags.
 *
 * @param profile - Profile name from settings
 * @param target - `iptv` for live playback, `media` for on-demand provider streams
 * @param options - Legacy minimize latency switch
 * @returns Input and output options for the target
 */
export function resolveFfmpegProfileOptions(
    profile: FfmpegProfile | undefined,
    target: 'iptv' | 'media',
    options: { minimizeLatency?: boolean } = {}
): FfmpegProfileOptions {
    const resolvedProfile =
        profile && Object.hasOwn(FFMPEG_PROFILE_PRESETS, profile) ? profile : 'default';
    const preset = cloneProfileOptions(FFMPEG_PROFILE_PRESETS[resolvedProfile]);
    if (target === 'media') {
        return {
            inputOptions: [...preset.mediaInputOptions],
            mediaInputOptions: [...preset.mediaInputOptions],
            outputOptions: preset.outputOptions,
        };
    }
    if (resolvedProfile === 'default' && options.minimizeLatency) {
        preset.inputOptions = [...LOW_LATENCY_INPUT_OPTIONS, ...preset.inputOptions];
    }
    return preset;
}

/**
 * Removes HTTP-only protocol options when the input is not HTTP(S). The local
 * placeholder file uses the IPTV path too, and FFmpeg rejects `-reconnect` on
 * the file protocol.
 *
 * @param options - Input option tokens
 * @param url - Input URL or path
 * @returns Options safe for that input protocol
 */
export function filterFfmpegOptionsForUrl(options: string[], url: string): string[] {
    if (/^https?:\/\//i.test(url)) {
        return [...options];
    }
    const filtered: string[] = [];
    for (let index = 0; index < options.length; index++) {
        const option = options[index];
        if (option === undefined) continue;
        if (HTTP_ONLY_INPUT_OPTIONS.has(option)) {
            index++;
            continue;
        }
        filtered.push(option);
    }
    return filtered;
}

/**
 * Builds a scale filter that fits the source inside a 16:9 output box without
 * upscaling either dimension.
 *
 * The streaming library's `scale=-2:height` preserves the aspect ratio from
 * the height alone, so a 1920x800 movie becomes 2592x1080. Discord does not
 * need pixels above 1080p, and the extra width makes the software encoder do
 * more work than the quality preset promises.
 *
 * @param maxHeight - Output height cap for the selected quality
 * @returns An FFmpeg scale filter expression
 */
export function buildScaleFilter(maxHeight: number): string {
    const height = Math.max(2, Math.round(maxHeight));
    const width = Math.max(2, Math.round((height * 16) / 9));
    return `scale=w='min(${width},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

/**
 * Filters FFmpeg's verbose output down to lines that help explain a failure,
 * skipping the version banner, build configuration, and library metadata.
 *
 * @param line - One line of FFmpeg stderr
 * @returns True if the line is worth keeping
 */
export function isUsefulFfmpegLine(line: string): boolean {
    const text = line.trim();
    if (!text) return false;
    return !/^(ffmpeg version|built with|configuration:|lib(avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\b)/.test(
        text
    );
}

/**
 * Appends a useful FFmpeg stderr line to a bounded tail buffer.
 *
 * @param lines - Buffer to update in place
 * @param line - One line of FFmpeg stderr
 * @param limit - Maximum number of lines to keep
 */
export function appendFfmpegLine(lines: string[], line: string, limit = FFMPEG_LOG_LINES): void {
    if (!isUsefulFfmpegLine(line)) return;
    lines.push(line.trim());
    while (lines.length > limit) {
        lines.shift();
    }
}
