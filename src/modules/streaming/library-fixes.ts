import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getLogger } from '../../utils/logger';

const logger = getLogger();
let fixesPromise: Promise<void> | null = null;

const supportedSpsProfiles = new Set([
    66, 77, 88, // Baseline, Main, Extended
    100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 144, // Profiles handled by the dependency rewriter
]);

/**
 * Correct signed Exp-Golomb mapping from the H.264 spec (9.1.1):
 * se(v) = 0 -> 0, positive v -> 2v - 1, negative v -> -2v.
 */
export function signedExpGolombCodeNum(value: number): number {
    return value > 0 ? 2 * value - 1 : 2 * Math.abs(value);
}

export function isSupportedSpsProfile(profileIdc: number): boolean {
    return supportedSpsProfiles.has(profileIdc);
}

/**
 * Fail open when an SPS profile is not understood or rewriting throws.
 * Sending the original SPS is safer than dropping the entire video frame.
 */
export function rewriteSpsFailOpen(
    nalu: Buffer,
    rewrite: (nalu: Buffer) => Buffer,
    onFailure?: (error: unknown) => void
): Buffer {
    const profileIdc = nalu[1];
    if (nalu.length < 2 || profileIdc === undefined || !isSupportedSpsProfile(profileIdc)) {
        return nalu;
    }
    try {
        const rewritten = rewrite(nalu);
        return Buffer.isBuffer(rewritten) ? rewritten : nalu;
    } catch (error) {
        onFailure?.(error);
        return nalu;
    }
}

/**
 * Patches known bugs in `@dank074/discord-video-stream` at runtime:
 * - Corrects the dependency's signed Exp-Golomb se(0) mapping.
 * - Passes original SPS NALs through when a profile is unsupported or rewriting fails.
 * - Contains unrelated frame-processing errors instead of crashing the process.
 *
 * The dependency is pinned to the v7.0.0 method shape. If that shape changes,
 * the patch falls back to the generic frame guard instead of guessing.
 */
export function applyLibraryFixes(): Promise<void> {
    fixesPromise ??= (async () => {
        try {
            const requireFromProject = createRequire(join(process.cwd(), 'package.json'));
            const entry = requireFromProject.resolve('@dank074/discord-video-stream');
            const distDir = dirname(entry);
            const writerModule = requireFromProject(
                join(distDir, 'client', 'processing', 'AnnexBBitstreamReaderWriter.js')
            ) as any;
            const proto = writerModule.AnnexBBitstreamWriter?.prototype;
            if (
                !proto ||
                typeof proto.writeSignedExpGolomb !== 'function' ||
                typeof proto.writeUnsignedExpGolomb !== 'function'
            ) {
                logger.warn('discord-video-stream layout changed; signed Exp-Golomb fix not applied');
                return;
            }

            let buggy = false;
            try {
                new writerModule.AnnexBBitstreamWriter().writeSignedExpGolomb(0);
            } catch {
                buggy = true;
            }
            if (buggy) {
                proto.writeSignedExpGolomb = function (
                    this: { writeUnsignedExpGolomb(value: number): void },
                    value: number
                ) {
                    this.writeUnsignedExpGolomb(signedExpGolombCodeNum(value));
                };
                logger.debug('Patched discord-video-stream signed Exp-Golomb writer');
            } else {
                logger.debug('discord-video-stream already handles se(0); no patch needed');
            }

            guardVideoFrames(requireFromProject, distDir);
        } catch (error) {
            logger.warn(`Could not apply discord-video-stream fixes: ${error}`);
        }
    })();
    return fixesPromise;
}

/**
 * Installs the dependency's H.264 send path with fail-open SPS rewriting.
 * All packetization, pacing, and DAVE steps mirror the pinned v7.0.0 method.
 */
function guardVideoFrames(requireFromProject: NodeRequire, distDir: string): void {
    try {
        const wrapper = requireFromProject(join(distDir, 'client', 'voice', 'WebRtcWrapper.js')) as any;
        const proto = wrapper.WebRtcConnWrapper?.prototype;
        if (!proto || typeof proto.sendVideoFrame !== 'function' || proto.sendVideoFrame.__orbiscastGuarded) return;

        const original = proto.sendVideoFrame as (...args: any[]) => unknown;
        const helper = requireFromProject(join(distDir, 'client', 'processing', 'AnnexBHelper.js')) as any;
        const spsRewriter = requireFromProject(join(distDir, 'client', 'processing', 'SPSVUIRewriter.js')) as any;
        const dave = requireFromProject('@snazzah/davey') as any;

        if (
            !original.toString().includes('rewriteSPSVUI') ||
            !original.toString().includes('_videoPacketizer') ||
            typeof helper.splitNalu !== 'function' ||
            typeof helper.H264Helpers?.getUnitType !== 'function' ||
            typeof spsRewriter.rewriteSPSVUI !== 'function' ||
            !dave.Codec ||
            !dave.MediaType
        ) {
            installGenericFrameGuard(proto, original);
            logger.warn('discord-video-stream frame method changed; using generic frame guard');
            return;
        }

        let failures = 0;
        let rewriteFailures = 0;
        const unsupportedProfilesLogged = new Set<number>();
        const guarded = function (this: any, inputFrame: Buffer, frametime: number) {
            try {
                if (!this.ready || !this._videoPacketizer) return;
                this._videoPacer?.setBitrate(
                    Math.max(1_000_000, this._bitrateCalculator.addSample(inputFrame.length) * 1.25)
                );

                const { rtpConfig } = this._videoPacketizer;
                const { clockRate } = rtpConfig;
                let frame = inputFrame;

                if (this._videoCodec === 'H264') {
                    let spsFound = false;
                    const nalus = helper.splitNalu(frame).map((nalu: Buffer) => {
                        if (helper.H264Helpers.getUnitType(nalu) !== helper.H264NalUnitTypes.SPS) return nalu;
                        spsFound = true;
                        const profileIdc = nalu[1] ?? -1;
                        if (!isSupportedSpsProfile(profileIdc) && !unsupportedProfilesLogged.has(profileIdc)) {
                            unsupportedProfilesLogged.add(profileIdc);
                            logger.warn(`Passing through H.264 SPS with unsupported profile_idc=${profileIdc}`);
                        }
                        return rewriteSpsFailOpen(nalu, (value) => spsRewriter.rewriteSPSVUI(value), (error) => {
                            rewriteFailures++;
                            if (rewriteFailures === 1 || rewriteFailures % 500 === 0) {
                                logger.warn(`H.264 SPS rewrite failed; passing through original SPS (${rewriteFailures} failures): ${error}`);
                            }
                        });
                    });
                    if (spsFound) {
                        frame = Buffer.concat(nalus.flatMap((nalu: Buffer) => [helper.startCode3, nalu]));
                    }
                }

                if (this.mediaConnection.daveReady) {
                    let daveCodec = dave.Codec.UNKNOWN;
                    switch (this._videoCodec) {
                        case 'H264': daveCodec = dave.Codec.H264; break;
                        case 'H265': daveCodec = dave.Codec.H265; break;
                        case 'VP8': daveCodec = dave.Codec.VP8; break;
                        case 'VP9': daveCodec = dave.Codec.VP9; break;
                        case 'AV1': daveCodec = dave.Codec.AV1; break;
                    }
                    frame = this.mediaConnection.daveSession.encrypt(dave.MediaType.VIDEO, daveCodec, frame);
                }

                this._videoTrack?.sendMessageBinary(frame);
                rtpConfig.timestamp += Math.round((frametime * clockRate) / 1000);
            } catch (error) {
                failures++;
                if (failures === 1 || failures % 500 === 0) {
                    logger.error(`Dropped a video frame the streaming library could not process (${failures} so far): ${error}`);
                }
            }
        };
        (guarded as any).__orbiscastGuarded = true;
        proto.sendVideoFrame = guarded;
        logger.debug('Installed fail-open H.264 SPS rewrite guard');
    } catch (error) {
        logger.warn(`Could not install fail-open H.264 SPS rewrite guard: ${error}`);
        try {
            const wrapper = requireFromProject(join(distDir, 'client', 'voice', 'WebRtcWrapper.js')) as any;
            const proto = wrapper.WebRtcConnWrapper?.prototype;
            if (proto && typeof proto.sendVideoFrame === 'function' && !proto.sendVideoFrame.__orbiscastGuarded) {
                installGenericFrameGuard(proto, proto.sendVideoFrame);
            }
        } catch (fallbackError) {
            logger.warn(`Could not install generic video frame guard: ${fallbackError}`);
        }
    }
}

function installGenericFrameGuard(proto: any, original: (...args: any[]) => unknown): void {
    let failures = 0;
    const guarded = function (this: unknown, ...args: unknown[]) {
        try {
            return original.apply(this, args);
        } catch (error) {
            failures++;
            if (failures === 1 || failures % 500 === 0) {
                logger.error(`Dropped a video frame the streaming library could not process (${failures} so far): ${error}`);
            }
            return undefined;
        }
    };
    (guarded as any).__orbiscastGuarded = true;
    proto.sendVideoFrame = guarded;
}
