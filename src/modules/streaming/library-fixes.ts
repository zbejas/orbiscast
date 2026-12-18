import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getLogger } from '../../utils/logger';
import {
    clampReconnectDelayOptions,
    hasReconnectAtEofDisabled,
    overrideReconnectAtEofOptions,
} from './ffmpeg';

const logger = getLogger();

/**
 * Multiplier applied to the configured maximum video bitrate to set the
 * minimum rate of the WebRTC packet pacer.
 *
 * The streaming library recalculates its pacer from a 250ms frame-size window.
 * During a low-motion scene that window collapses to a few hundred kbps, then
 * the next keyframe (which can be hundreds of kilobytes) is transmitted at
 * that rate and arrives after Discord's jitter buffer has given up. Audio is
 * paced separately, so viewers see a frozen picture with continuous sound.
 * Chrome's WebRTC pacer runs at 2.5x its target bitrate; using the same
 * headroom keeps keyframe bursts short without changing the encoder target.
 */
export const VIDEO_PACER_MAX_MULTIPLIER = 2.5;

/** Minimum pacer rate in bits per second; 0 keeps the library value. */
let videoPacerFloor = 0;

/**
 * Sets the minimum WebRTC video pacer rate.
 *
 * @param bitsPerSecond - Minimum rate, or 0 to use the library's value
 */
export function setVideoPacerFloor(bitsPerSecond: number): void {
    videoPacerFloor =
        Number.isFinite(bitsPerSecond) && bitsPerSecond > 0 ? Math.round(bitsPerSecond) : 0;
}

let fixesPromise: Promise<void> | null = null;

/**
 * Correct signed Exp-Golomb mapping from the H.264 spec (9.1.1):
 * se(v) = 0 -> 0, positive v -> 2v - 1, negative v -> -2v.
 *
 * @param value - Signed value
 * @returns Unsigned code number
 */
export function signedExpGolombCodeNum(value: number): number {
    return value > 0 ? 2 * value - 1 : 2 * Math.abs(value);
}

/**
 * Patches known bugs in `@dank074/discord-video-stream` at runtime.
 *
 * - `AnnexBBitstreamWriter.writeSignedExpGolomb` maps 0 to -1 and throws
 *   ("Expected a non-negative number"). It runs on every H.264 SPS the library
 *   rewrites, so a channel whose SPS has a signed field equal to 0 can crash
 *   the whole process.
 * - An error while preparing a video frame is contained instead of escaping a
 *   stream callback.
 * - The video pacer is floored at a multiple of the configured maximum
 *   bitrate. The library's short-window estimate collapses on low-motion
 *   scenes and then stalls the next keyframe behind a slow packet queue.
 * - The RTX SSRC returned by Discord is never wired into the video track, so
 *   NACK retransmissions do not use RFC 4588 RTX. The patch adds it before the
 *   packetizer is created, matching upstream's RTX fix.
 *
 * The library's dist modules are patched in place so its own imports see the
 * changes. Both the CommonJS `require` copy and the ESM dynamic import copy
 * are patched because `tsx` (`npm start`, `npm run dev`) loads separate module
 * instances for each while plain Node (`node dist/index.js`) shares one.
 * Safe to call repeatedly; failures are logged, never thrown.
 *
 * @returns Promise that settles when the patches are applied or skipped
 */
export function applyLibraryFixes(): Promise<void> {
    fixesPromise ??= (async () => {
        try {
            const requireFromProject = createRequire(join(process.cwd(), 'package.json'));
            const entry = requireFromProject.resolve('@dank074/discord-video-stream');
            const distDir = dirname(entry);
            const writerPath = join(
                distDir,
                'client',
                'processing',
                'AnnexBBitstreamReaderWriter.js'
            );
            const wrapperPath = join(distDir, 'client', 'voice', 'WebRtcWrapper.js');
            const ffmpegPath = requireFromProject.resolve('fluent-ffmpeg-simplified');

            const modules: Array<Record<string, any>> = [
                requireFromProject(writerPath),
                requireFromProject(wrapperPath),
                requireFromProject(ffmpegPath),
            ];

            for (const path of [writerPath, wrapperPath, ffmpegPath]) {
                try {
                    modules.push(await import(pathToFileURL(path).href));
                } catch (error) {
                    logger.warn(`Could not load ESM streaming module ${path}: ${error}`);
                }
            }

            let writerPatched = false;
            let rtxPatched = false;
            let guardPatched = false;
            for (const module of modules) {
                writerPatched = patchSignedExpGolomb(module) || writerPatched;
                guardPatched = guardVideoFrames(module) || guardPatched;
                rtxPatched = patchRtxSupport(module) || rtxPatched;
                patchFfmpegInputOptions(module);
            }
            if (!writerPatched) {
                logger.warn('discord-video-stream layout changed; signed Exp-Golomb fix not applied');
            }
            if (!guardPatched) {
                logger.warn('discord-video-stream layout changed; video frame guard not applied');
            }
            if (!rtxPatched) {
                logger.warn('discord-video-stream layout changed; RTX SSRC patch not applied');
            }
            logger.debug('Applied discord-video-stream runtime fixes');
        } catch (error) {
            logger.warn(`Could not apply discord-video-stream fixes: ${error}`);
        }
    })();
    return fixesPromise;
}

/**
 * Replaces the library's signed Exp-Golomb writer with the spec mapping so
 * `se(0)` does not throw. Returns true when the module has the writer layout.
 *
 * @param module - Loaded streaming library module
 */
function patchSignedExpGolomb(module: Record<string, any>): boolean {
    try {
        const proto = module.AnnexBBitstreamWriter?.prototype;
        if (
            !proto ||
            typeof proto.writeSignedExpGolomb !== 'function' ||
            typeof proto.writeUnsignedExpGolomb !== 'function'
        ) {
            return false;
        }
        if (proto.writeSignedExpGolomb.__orbiscastFixed) return true;
        const patched = function (
            this: { writeUnsignedExpGolomb(value: number): void },
            value: number
        ) {
            this.writeUnsignedExpGolomb(signedExpGolombCodeNum(value));
        };
        (patched as any).__orbiscastFixed = true;
        proto.writeSignedExpGolomb = patched;
        return true;
    } catch (error) {
        logger.warn(`Could not patch signed Exp-Golomb writer: ${error}`);
        return false;
    }
}

/**
 * Clamps the streaming library's appended reconnect delay so profile values
 * are not overridden by its 4294 second default. Patching the FFmpeg command
 * builder keeps the library's own command construction intact.
 *
 * @param module - Loaded fluent-ffmpeg module
 */
function patchFfmpegInputOptions(module: Record<string, any>): void {
    try {
        const proto = module.FFmpegCommand?.prototype;
        if (
            !proto ||
            typeof proto.inputOptions !== 'function' ||
            (proto.inputOptions as { __orbiscastReconnectPatched?: boolean })
                .__orbiscastReconnectPatched
        ) {
            return;
        }
        const original = proto.inputOptions as (...args: unknown[]) => unknown;
        const patched = function (this: any, ...args: unknown[]) {
            const flat = args
                .flat(Infinity)
                .filter((value): value is string => typeof value === 'string');
            const disableReconnectAtEof =
                Boolean(this?.__orbiscastDisableReconnectAtEof) ||
                hasReconnectAtEofDisabled(flat);
            if (disableReconnectAtEof && this) {
                this.__orbiscastDisableReconnectAtEof = true;
            }
            let rewritten = clampReconnectDelayOptions(flat);
            rewritten = overrideReconnectAtEofOptions(rewritten, disableReconnectAtEof);
            return original.apply(this, rewritten);
        };
        (patched as { __orbiscastReconnectPatched?: boolean })
            .__orbiscastReconnectPatched = true;
        proto.inputOptions = patched;
    } catch (error) {
        logger.warn(`Could not patch FFmpeg reconnect delay handling: ${error}`);
    }
}

/**
 * Wraps `WebRtcConnWrapper.sendVideoFrame` so a frame the library cannot
 * process is dropped and logged instead of crashing the process.
 *
 * @param module - Loaded streaming library module
 */
function guardVideoFrames(module: Record<string, any>): boolean {
    try {
        const proto = module.WebRtcConnWrapper?.prototype;
        if (!proto || typeof proto.sendVideoFrame !== 'function') {
            return false;
        }
        if (proto.sendVideoFrame.__orbiscastGuarded) return true;
        const original = proto.sendVideoFrame;
        let failures = 0;
        const guarded = function (this: unknown, ...args: unknown[]) {
            try {
                enforceVideoPacerFloor(this);
                return original.apply(this, args);
            } catch (error) {
                failures++;
                if (failures === 1 || failures % 500 === 0) {
                    logger.error(
                        `Dropped a video frame the streaming library could not process (${failures} so far): ${error}`
                    );
                }
                return undefined;
            }
        };
        (guarded as any).__orbiscastGuarded = true;
        proto.sendVideoFrame = guarded;
        return true;
    } catch (error) {
        logger.warn(`Could not guard discord-video-stream video frames: ${error}`);
        return false;
    }
}

/**
 * Adds the Discord RTX SSRC to the video track description before the video
 * packetizer is created. `@lng2004/node-datachannel` 0.33.2-20260921 exposes
 * `addRtxSSRC`; older builds skip the call so the stream still starts.
 *
 * @param module - Loaded streaming library module
 */
function patchRtxSupport(module: Record<string, any>): boolean {
    try {
        const proto = module.WebRtcConnWrapper?.prototype;
        if (!proto || typeof proto.setPacketizer !== 'function') {
            return false;
        }
        if (proto.setPacketizer.__orbiscastRtxPatched) return true;
        const original = proto.setPacketizer;
        const patched = function (this: any, ...args: unknown[]) {
            const params = this?.mediaConnection?.webRtcParams;
            const videoDef = this?._videoDef;
            if (
                params &&
                videoDef &&
                typeof videoDef.addRtxSSRC === 'function' &&
                typeof params.videoSsrc === 'number' &&
                typeof params.rtxSsrc === 'number'
            ) {
                videoDef.addRtxSSRC(params.videoSsrc, params.rtxSsrc);
            }
            return original.apply(this, args);
        };
        (patched as any).__orbiscastRtxPatched = true;
        proto.setPacketizer = patched;
        return true;
    } catch (error) {
        logger.warn(`Could not patch RTX support: ${error}`);
        return false;
    }
}

/**
 * Raises the library's adaptive pacer rate to {@link videoPacerFloor}.
 *
 * `sendVideoFrame` computes `max(1 Mbps, addSample(bytes) * 1.25)` and passes
 * it to the native pacer. Wrapping `addSample` keeps the library's own
 * high-motion estimate while preventing the low-motion collapse. The native
 * pacer's `setBitrate` is read-only, so the calculator is the patch point.
 *
 * @param connection - A `WebRtcConnWrapper` instance
 */
function enforceVideoPacerFloor(connection: unknown): void {
    if (videoPacerFloor <= 0) return;
    const calculator = (connection as { _bitrateCalculator?: any })?._bitrateCalculator;
    if (
        !calculator ||
        calculator.__orbiscastPacerFloored ||
        typeof calculator.addSample !== 'function'
    ) {
        return;
    }
    calculator.__orbiscastPacerFloored = true;
    const addSample = calculator.addSample.bind(calculator);
    // sendVideoFrame multiplies the calculator result by 1.25.
    calculator.addSample = (bytes: number) =>
        Math.max(addSample(bytes), videoPacerFloor / 1.25);
}
