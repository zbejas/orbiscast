/**
 * FFmpeg behavior presets for OrbisCast's Discord Go Live output.
 *
 * These options are deliberately conservative: Discord's WebRTC transport
 * already adapts its bitrate and frame rate. Input-side buffering is therefore
 * selected by source type and preset instead of globally disabling read-ahead.
 */
export type FfmpegProfile = 'default' | 'smooth' | 'low-latency' | 'quality' | 'iptv-resilience';
export type FfmpegSourceType = 'iptv' | 'media';

/** Number of FFmpeg stderr lines kept for a failure message. */
export const FFMPEG_LOG_LINES = 25;

/**
 * Keeps transcoded audio aligned to the media clock. Do not use for stream-copy:
 * audio filters require decoding and would force an otherwise avoidable transcode.
 */
export const AUDIO_SYNC_OPTIONS = ['-af', 'aresample=async=1000:first_pts=0'];

/** Optional calibrated audio offset. Positive drops initial audio; negative delays audio. */
export function audioSyncOffsetMs(value = process.env.ORBISCAST_AV_SYNC_MS): number {
    if (!value?.trim()) return 0;
    const parsed = Number(value.trim());
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(-5000, Math.min(5000, Math.trunc(parsed)));
}

/**
 * The Discord video-stream library's normal GOP is one second. Keep OrbisCast
 * aligned with that recovery cadence rather than lengthening keyframe spacing.
 */
export const KEYFRAME_INTERVAL_SECONDS = 1;

/** Discord's SPS rewrite advertises zero frame reordering; encoders must match. */
export const REALTIME_VIDEO_OPTIONS = ['-bf', '0'];
/** NVENC's low-latency tune complements the no-B-frame output constraint. */
export const NVENC_REALTIME_OPTIONS = ['-tune', 'll'];
export const KEYFRAME_OPTIONS = [
    '-force_key_frames',
    `expr:gte(t,n_forced*${KEYFRAME_INTERVAL_SECONDS})`,
];

/** Decoder options for the Low Latency preset only. */
export const LOW_LATENCY_INPUT_OPTIONS = [
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-flush_packets', '1',
    '-max_delay', '100000',
];

/** Encoder speed is selected per preset; all outputs remain Discord H.264. */
export function profileEncoderPreset(profile: FfmpegProfile): 'ultrafast' | 'superfast' | 'veryfast' | 'medium' {
    if (profile === 'low-latency') return 'ultrafast';
    if (profile === 'smooth') return 'superfast';
    if (profile === 'quality') return 'medium';
    return 'veryfast';
}

/**
 * Input options are intentionally source-aware. HTTP reconnect flags are
 * useful for live IPTV URLs but should not be imposed on local/on-demand files.
 */
export function profileInputOptions(
    profile: FfmpegProfile,
    source: FfmpegSourceType = 'iptv',
    sourceUrl = ''
): string[] {
    const normalizedUrl = sourceUrl.toLowerCase();
    const isHttp = normalizedUrl.startsWith('http://') || normalizedUrl.startsWith('https://');
    const reconnectOptions = isHttp
        ? [
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_delay_max', profile === 'iptv-resilience' ? '10' : '5',
        ]
        : [];
    const decodeResilience = ['-max_error_rate', '1'];
    const discardCorrupt = ['-fflags', '+discardcorrupt'];

    if (source === 'media') {
        return [...discardCorrupt, ...decodeResilience, ...reconnectOptions];
    }

    if (profile === 'low-latency') {
        return [
            '-fflags', '+nobuffer+discardcorrupt',
            '-flags', 'low_delay',
            '-flush_packets', '1',
            '-max_delay', '100000',
            ...decodeResilience,
            ...reconnectOptions,
        ];
    }

    if (profile === 'smooth') {
        return [
            '-fflags', '+genpts+discardcorrupt',
            ...decodeResilience,
            '-rw_timeout', '20000000',
            ...reconnectOptions,
        ];
    }

    if (profile === 'iptv-resilience') {
        return [
            '-fflags', '+genpts+discardcorrupt',
            ...decodeResilience,
            '-probesize', '5000000',
            '-analyzeduration', '5000000',
            '-rw_timeout', '30000000',
            ...reconnectOptions,
            ...(isHttp
                ? [
                    '-reconnect_on_network_error', '1',
                    '-reconnect_on_http_error', '5xx',
                    '-reconnect_max_retries', '10',
                    '-reconnect_delay_total_max', '60',
                ]
                : []),
        ];
    }

    return [...discardCorrupt, ...decodeResilience, ...reconnectOptions];
}

/** Output muxing options are kept small to avoid needless queue growth. */
export function profileOutputOptions(profile: FfmpegProfile): string[] {
    if (profile === 'low-latency') return ['-flush_packets', '1', '-max_delay', '100000'];
    if (profile === 'iptv-resilience') return ['-max_muxing_queue_size', '2048'];
    return [];
}

/**
 * Builds a Discord 16:9 scale box without upscaling either source dimension.
 * The optional bottom safe area keeps burned-in subtitles away from the frame edge.
 */
export function buildScaleFilter(maxHeight: number, bottomSafeAreaPx = 0): string {
    const height = Math.max(2, Math.round(maxHeight));
    const safeArea = Math.max(0, Math.min(height - 2, Math.round(bottomSafeAreaPx / 2) * 2));
    const contentHeight = height - safeArea;
    const width = Math.max(2, Math.round((contentHeight * 16) / 9));
    const scale = `scale=w='min(${width},iw)':h='min(${contentHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    return safeArea > 0 ? `${scale},pad=iw:ih+${safeArea}:0:0:black` : scale;
}

/**
 * Filters FFmpeg's verbose output down to lines that help explain a failure.
 */
export function isUsefulFfmpegLine(line: string): boolean {
    const text = line.trim();
    if (!text) return false;
    return !/^(ffmpeg version|built with|configuration:|lib(avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\b)/.test(text);
}

/** Appends a useful FFmpeg stderr line to a bounded tail buffer. */
export function appendFfmpegLine(lines: string[], line: string, limit = FFMPEG_LOG_LINES): void {
    if (!isUsefulFfmpegLine(line)) return;
    lines.push(line.trim());
    while (lines.length > limit) lines.shift();
}
