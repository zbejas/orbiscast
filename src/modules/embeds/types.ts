import { EmbedBuilder, ActionRowBuilder, ButtonBuilder } from 'discord.js';
import type { AssetUrlBuilder } from '../assets';

export type AssetUrlBuilderLike = Pick<AssetUrlBuilder, 'buildUrl'>;

/**
 * Image options shared by embed builders. URLs are expected to be signed
 * public asset URLs; a provided builder can derive them from raw provider URLs.
 */
export interface EmbedImageOptions {
    /** Signed capability URL for the channel logo. */
    channelLogoUrl?: string | null;
    /** Alias for channelLogoUrl. */
    logoUrl?: string | null;
    /** Signed capability URL for programme artwork. */
    programmeImageUrl?: string | null;
    /** Alias for programmeImageUrl. */
    currentProgrammeImageUrl?: string | null;
    /** Optional builder used to sign provider image URLs. */
    assetUrlBuilder?: AssetUrlBuilderLike | null;
    /** Alias for assetUrlBuilder. */
    urlBuilder?: AssetUrlBuilderLike | null;
    /** Alias for assetUrlBuilder. */
    builder?: AssetUrlBuilderLike | null;
}

/**
 * Options for customizing Discord embeds
 */
export interface EmbedOptions extends EmbedImageOptions {
    /** Theme for the embed (light or dark) */
    theme?: 'light' | 'dark';
    /** Whether to include interactive buttons with the embed */
    includeButtons?: boolean;
    /** Custom title for the embed */
    title?: string;
    /** Color for the embed sidebar */
    color?: string | number;
}

/**
 * Result object returned by embed processors
 */
export interface EmbedResult {
    /** Discord embed to be sent */
    embed: EmbedBuilder;
    /** Optional interactive components to include with the embed */
    components?: ActionRowBuilder<ButtonBuilder>[];
}

/**
 * Interface for embed data processors
 */
export interface EmbedProcessor<T> {
    /** Checks if this processor can handle the given data */
    canProcess: (data: unknown) => boolean;
    /** Processes data into a Discord embed */
    process: (data: T, options: EmbedOptions) => EmbedResult | Promise<EmbedResult>;
}
