import { EmbedBuilder } from 'discord.js';
import type { PlaybackStateDto } from '../../shared/types';

/** Input for an IPTV stream-start announcement embed. */
export interface IptvAnnouncementInput {
    channelName: string;
    channelGroup?: string | null;
    programme?: {
        title: string;
        description?: string | null;
        startMs?: number | null;
        stopMs?: number | null;
    } | null;
    channelLogoUrl?: string | null;
    programmeImageUrl?: string | null;
    /** IANA timezone used to render programme start and stop times. */
    timeZone?: string;
}

/** Input for an on-demand media stream-start announcement embed. */
export interface MediaAnnouncementInput {
    title: string;
    showTitle?: string | null;
    description?: string | null;
    sourceName?: string | null;
    sourceKind?: string | null;
    imageUrl?: string | null;
}

/**
 * Returns a stable dedupe key for a real playback run. Placeholder, idle, and
 * state-update payloads share the same key, while a new item or restart gets a
 * new key from its started timestamp.
 *
 * @param state - Playback state payload
 * @returns Dedupe key, or null for non-announcement states
 */
export function announcementDedupeKey(
    state: Pick<
        PlaybackStateDto,
        'mode' | 'title' | 'startedAt' | 'itemId' | 'iptvChannelId'
    >
): string | null {
    if (state.mode !== 'iptv' && state.mode !== 'media') {
        return null;
    }
    if (state.startedAt === null || state.startedAt === undefined) {
        return null;
    }
    const subject = state.mode === 'iptv' ? state.iptvChannelId ?? '' : state.itemId ?? '';
    return `${state.startedAt}:${state.mode}:${state.title ?? ''}:${subject}`;
}

/**
 * Builds the IPTV stream-start embed. Missing image URLs are omitted.
 *
 * @param input - Channel and current programme details
 */
export function buildIptvAnnouncementEmbed(input: IptvAnnouncementInput): EmbedBuilder {
    const embed = new EmbedBuilder()
        .setColor('#5865f2')
        .setTitle(truncateText(`Now streaming: ${input.channelName}`, 256))
        .setTimestamp(new Date());

    const lines: string[] = [];
    if (input.programme) {
        lines.push(`**${truncateText(input.programme.title, 200)}**`);
        const time = formatProgrammeTime(
            input.programme.startMs,
            input.programme.stopMs,
            input.timeZone
        );
        if (time) lines.push(time);
        if (input.programme.description?.trim()) {
            lines.push(truncateText(input.programme.description.trim(), 400));
        }
    } else {
        lines.push('No guide data is available for this channel.');
    }
    embed.setDescription(truncateText(lines.join('\n'), 4096));

    if (input.channelGroup?.trim()) {
        embed.addFields({
            name: 'Group',
            value: truncateText(input.channelGroup.trim(), 1024),
            inline: true,
        });
    }
    if (input.channelLogoUrl) {
        embed.setThumbnail(input.channelLogoUrl);
    }
    if (input.programmeImageUrl) {
        embed.setImage(input.programmeImageUrl);
    }
    return embed;
}

/**
 * Builds the on-demand media stream-start embed. Missing image URLs are
 * omitted and long summaries are truncated.
 *
 * @param input - Media and source details
 */
export function buildMediaAnnouncementEmbed(input: MediaAnnouncementInput): EmbedBuilder {
    const embed = new EmbedBuilder()
        .setColor('#5865f2')
        .setTitle(truncateText(`Now streaming: ${input.title}`, 256))
        .setTimestamp(new Date());

    if (input.description?.trim()) {
        embed.setDescription(truncateText(input.description.trim(), 400));
    }
    if (input.showTitle?.trim()) {
        embed.addFields({
            name: 'Show',
            value: truncateText(input.showTitle.trim(), 1024),
            inline: true,
        });
    }
    if (input.sourceName?.trim() || input.sourceKind?.trim()) {
        const name = input.sourceName?.trim() || 'Media';
        const kind = input.sourceKind?.trim();
        embed.addFields({
            name: 'Source',
            value: truncateText(kind ? `${name} (${kind})` : name, 1024),
            inline: true,
        });
    }
    if (input.imageUrl) {
        embed.setImage(input.imageUrl);
    }
    return embed;
}

/**
 * Truncates text to a maximum length with an ASCII ellipsis.
 *
 * @param value - Input text
 * @param max - Maximum length, including the ellipsis
 */
export function truncateText(value: string, max: number): string {
    if (max <= 0) return '';
    if (value.length <= max) return value;
    if (max <= 3) return value.slice(0, max);
    return `${value.slice(0, max - 3).trimEnd()}...`;
}

function formatClock(ms: number, timeZone: string, withZone: boolean): string {
    const options: Intl.DateTimeFormatOptions = {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone,
    };
    if (withZone) {
        options.timeZoneName = 'short';
    }
    try {
        return new Intl.DateTimeFormat('en-GB', options).format(new Date(ms));
    } catch {
        return new Intl.DateTimeFormat('en-GB', {
            ...options,
            timeZone: 'UTC',
        }).format(new Date(ms));
    }
}

function formatProgrammeTime(
    startMs: number | null | undefined,
    stopMs: number | null | undefined,
    timeZone = 'UTC'
): string | null {
    const hasStart = typeof startMs === 'number' && Number.isFinite(startMs);
    const hasStop = typeof stopMs === 'number' && Number.isFinite(stopMs);
    if (hasStart && hasStop) {
        return `Time: ${formatClock(startMs, timeZone, false)} - ${formatClock(stopMs, timeZone, true)}`;
    }
    if (hasStart) {
        return `Starts: ${formatClock(startMs, timeZone, true)}`;
    }
    return null;
}
