import type { Db } from '../database/client';
import { getGuildSettings, queryProgrammes } from '../database/repo';
import {
    resolveAutoVoiceChannel,
    type AutoVoiceRouteResolution,
    type VoiceRoutingContext,
} from './voice-routing';

export type ProgrammeRow = ReturnType<typeof queryProgrammes>[number];

export interface RoutableChannel {
    name: string;
    tvgId: string | null;
    groupTitle?: string | null;
    sourceId?: number | null;
}

/**
 * Returns the programme airing now for a channel, or undefined when the
 * channel has no guide id or no current programme. If several rows overlap,
 * the one with the latest start time wins deterministically.
 *
 * @param db - Drizzle client
 * @param channel - Channel guide and source identifiers
 * @param now - Current epoch milliseconds
 */
export function getCurrentProgramme(
    db: Db,
    channel: Pick<RoutableChannel, 'tvgId' | 'sourceId'>,
    now = Date.now()
): ProgrammeRow | undefined {
    if (!channel.tvgId) {
        return undefined;
    }
    const nowSeconds = Math.floor(now / 1000);
    const rows = queryProgrammes(db, {
        start: nowSeconds,
        end: nowSeconds,
        channelTvgIds: [channel.tvgId],
        sourceId: channel.sourceId ?? undefined,
    });

    let current: ProgrammeRow | undefined;
    for (const row of rows) {
        if (row.startTimestamp > nowSeconds || row.stopTimestamp <= nowSeconds) {
            continue;
        }
        if (
            !current ||
            row.startTimestamp > current.startTimestamp ||
            (row.startTimestamp === current.startTimestamp && row.id > current.id)
        ) {
            current = row;
        }
    }
    return current;
}

/**
 * Builds the classifier input from channel metadata and its current programme.
 *
 * @param channel - Channel metadata
 * @param programme - Current programme row, if any
 */
export function buildVoiceRoutingContext(
    channel: RoutableChannel,
    programme?: ProgrammeRow | null
): VoiceRoutingContext {
    return {
        channelName: channel.name,
        channelGroup: channel.groupTitle ?? null,
        programmeTitle: programme?.title ?? null,
        programmeCategory: programme?.category ?? null,
        programmeDescription: programme?.description ?? null,
    };
}

/**
 * Resolves the automatic voice route for an IPTV channel using its stored
 * guild routes and current programme.
 *
 * @param db - Drizzle client
 * @param guildId - Discord guild id
 * @param channel - Channel metadata
 * @param now - Current epoch milliseconds
 */
export function resolveAutoVoiceRouteForChannel(
    db: Db,
    guildId: string,
    channel: RoutableChannel,
    now = Date.now()
): AutoVoiceRouteResolution & { programme: ProgrammeRow | undefined } {
    const stored = getGuildSettings(db, guildId);
    const programme = getCurrentProgramme(db, channel, now);
    const context = buildVoiceRoutingContext(channel, programme);
    return {
        ...resolveAutoVoiceChannel(stored.voiceRoutes, context),
        programme,
    };
}
