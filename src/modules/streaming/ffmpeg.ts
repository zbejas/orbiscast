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
export function buildScaleFilter(maxHeight: number, bottomSafeAreaPx = 0): string {
    const height = Math.max(2, Math.round(maxHeight));
    const safeArea = Math.max(0, Math.min(height - 2, Math.round(bottomSafeAreaPx / 2) * 2));
    const contentHeight = height - safeArea;
    const width = Math.max(2, Math.round((contentHeight * 16) / 9));
    const scale = `scale=w='min(${width},iw)':h='min(${contentHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    return safeArea > 0 ? `${scale},pad=iw:ih+${safeArea}:0:0:black` : scale;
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
