import type { ChannelEntry, ProgrammeEntry } from '../../interfaces/iptv';
import type { EmbedImageOptions } from './types';

/**
 * Returns a usable HTTP(S) image URL, or null when the value is empty or not
 * an absolute web URL. This keeps provider-local or malformed values out of
 * Discord embeds.
 *
 * @param value - Candidate image URL
 * @returns Normalized URL, or null
 */
export function resolveEmbedImageUrl(value: string | null | undefined): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return null;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        if (parsed.username || parsed.password) {
            return null;
        }
        return trimmed;
    } catch {
        return null;
    }
}

function buildSignedRemoteImageUrl(
    providerUrl: string | null | undefined,
    options: EmbedImageOptions
): string | null {
    const builder = options.assetUrlBuilder ?? options.urlBuilder ?? options.builder;
    if (!providerUrl || !builder) {
        return null;
    }
    const trimmed = resolveEmbedImageUrl(providerUrl);
    if (!trimmed) {
        return null;
    }
    try {
        const signed = builder.buildUrl({ kind: 'remote-image', url: trimmed });
        return resolveEmbedImageUrl(signed);
    } catch {
        return null;
    }
}

/**
 * Resolves the channel logo URL for an embed. Explicit signed URLs win;
 * otherwise an optional builder signs the raw channel logo URL. Direct remote
 * logos are never used.
 *
 * @param channel - Channel entry
 * @param options - Embed image options
 * @returns Signed URL, or null
 */
export function resolveChannelLogoUrl(
    channel: ChannelEntry,
    options: EmbedImageOptions = {}
): string | null {
    const explicit = resolveEmbedImageUrl(options.channelLogoUrl ?? options.logoUrl);
    if (explicit) {
        return explicit;
    }
    return buildSignedRemoteImageUrl(channel.tvg_logo, options);
}

/**
 * Resolves programme artwork from an explicit signed URL or an optional
 * builder. Uses the XMLTV image field first and falls back to icon.
 *
 * @param programme - Programme entry
 * @param options - Embed image options
 * @returns Signed URL, or null
 */
export function resolveProgrammeArtworkUrl(
    programme: ProgrammeEntry | null | undefined,
    options: EmbedImageOptions = {}
): string | null {
    const explicit = resolveEmbedImageUrl(
        options.programmeImageUrl ?? options.currentProgrammeImageUrl
    );
    if (explicit) {
        return explicit;
    }
    if (!programme) {
        return null;
    }
    const source = programme.image?.trim() || programme.icon?.trim();
    return buildSignedRemoteImageUrl(source, options);
}
