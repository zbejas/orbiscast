import type { VoiceRouteKey, VoiceRoutesDto } from '../../shared/voice-routes';

/** Text context used to classify an IPTV channel or programme into a route. */
export interface VoiceRoutingContext {
    channelName?: string | null;
    channelGroup?: string | null;
    programmeTitle?: string | null;
    programmeCategory?: string | null;
    programmeDescription?: string | null;
}

export interface AutoVoiceRouteResolution {
    /** Route category selected by the classifier. */
    routeKey: VoiceRouteKey;
    /** Route category that supplied the resolved channel, if any. */
    configuredRouteKey: VoiceRouteKey | null;
    voiceChannelId: string | null;
    /** True when the category was unrouted and the default route was used. */
    usedDefaultFallback: boolean;
}

export interface PlaybackVoiceResolution {
    voiceChannelId: string | null;
    source: 'manual' | 'route' | 'none';
    routeKey: VoiceRouteKey | null;
    configuredRouteKey: VoiceRouteKey | null;
}

interface RouteRule {
    key: VoiceRouteKey;
    patterns: RegExp[];
}

/**
 * Specific sports rules ordered so more specific competitions win collisions.
 * WNBA must be checked before NBA, NCAAF before NFL, and ATP/WTA before tennis.
 */
const SPECIFIC_RULES: RouteRule[] = [
    { key: 'wnba', patterns: [/\bwnba\b/] },
    {
        key: 'ncaaf',
        patterns: [/\bncaaf\b/, /\bncaa football\b/, /\bcollege football\b/, /\bcfb\b/],
    },
    {
        key: 'ncaab',
        patterns: [/\bncaab\b/, /\bncaa basketball\b/, /\bcollege basketball\b/, /\bcbb\b/],
    },
    { key: 'nba', patterns: [/\bnba\b/] },
    { key: 'nfl', patterns: [/\bnfl\b/, /\bnational football league\b/] },
    { key: 'nhl', patterns: [/\bnhl\b/, /\bnational hockey league\b/] },
    { key: 'mlb', patterns: [/\bmlb\b/, /\bmajor league baseball\b/] },
    {
        key: 'epl',
        patterns: [
            /\bepl\b/,
            /\bpremier league\b/,
            /\bsoccer\b/,
            /\bfutbol\b/,
            /\buefa\b/,
            /\bchampions league\b/,
            /\beuropa league\b/,
            /\bla liga\b/,
            /\bbundesliga\b/,
            /\bserie a\b/,
            /\bmls\b/,
            /\bfifa\b/,
        ],
    },
    { key: 'atp', patterns: [/\batp\b/] },
    { key: 'wta', patterns: [/\bwta\b/] },
    {
        key: 'tennis',
        patterns: [
            /\btennis\b/,
            /\bwimbledon\b/,
            /\broland garros\b/,
            /\bfrench open\b/,
            /\baustralian open\b/,
        ],
    },
];

const GENERAL_RULES: RouteRule[] = [
    {
        key: 'other-sports',
        patterns: [
            /\bsports?\b/,
            /\bsportscenter\b/,
            /\bespn\b/,
            /\bgolf\b/,
            /\bpga\b/,
            /\bboxing\b/,
            /\bufc\b/,
            /\bmma\b/,
            /\bwrestling\b/,
            /\bnascar\b/,
            /\bformula 1\b/,
            /\bf1\b/,
            /\bracing\b/,
            /\bmotorsport\b/,
            /\brugby\b/,
            /\bcricket\b/,
            /\bcycling\b/,
            /\bolympics?\b/,
            /\besports?\b/,
            /\bfight night\b/,
            /\bmotocross\b/,
            /\bbasketball\b/,
            /\bhockey\b/,
            /\bbaseball\b/,
        ],
    },
    {
        key: 'live-stream',
        patterns: [
            /\blive stream\b/,
            /\blivestream\b/,
            /\blive\b/,
            /\b24\/7\b/,
            /\bstream(?:ing)?\b/,
        ],
    },
];

function normalize(parts: Array<string | null | undefined>): string {
    return parts
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .map(part => part.toLowerCase().replace(/_/g, ' '))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function matchRules(text: string, rules: RouteRule[]): VoiceRouteKey | null {
    if (!text) return null;
    for (const rule of rules) {
        if (rule.patterns.some(pattern => pattern.test(text))) {
            return rule.key;
        }
    }
    return null;
}

/**
 * Classifies programme metadata or channel metadata into a deterministic voice
 * route category. Programme-specific sports metadata wins over the channel,
 * and specific sports win over generic sports and live-stream labels.
 *
 * @param context - Programme and channel text fields
 * @returns Stable route category key
 */
export function classifyVoiceRoute(context: VoiceRoutingContext): VoiceRouteKey {
    const programmeText = normalize([
        context.programmeTitle,
        context.programmeCategory,
        context.programmeDescription,
    ]);
    const channelText = normalize([context.channelName, context.channelGroup]);

    const programmeSpecific = matchRules(programmeText, SPECIFIC_RULES);
    if (programmeSpecific) return programmeSpecific;

    const channelSpecific = matchRules(channelText, SPECIFIC_RULES);
    if (channelSpecific) return channelSpecific;

    const programmeGeneral = matchRules(programmeText, GENERAL_RULES);
    if (programmeGeneral) return programmeGeneral;

    const channelGeneral = matchRules(channelText, GENERAL_RULES);
    if (channelGeneral) return channelGeneral;

    return 'default';
}

/**
 * Resolves the configured voice channel for a routing context. An unrouted
 * specific category falls back to the configured `default` route.
 *
 * @param routes - Per-guild route map
 * @param context - Programme and channel text fields
 * @returns Resolved channel id and chosen route keys
 */
export function resolveAutoVoiceChannel(
    routes: VoiceRoutesDto | undefined,
    context: VoiceRoutingContext
): AutoVoiceRouteResolution {
    const routeKey = classifyVoiceRoute(context);
    const direct = routes?.[routeKey]?.trim();
    if (direct) {
        return {
            routeKey,
            configuredRouteKey: routeKey,
            voiceChannelId: direct,
            usedDefaultFallback: false,
        };
    }

    if (routeKey !== 'default') {
        const fallback = routes?.default?.trim();
        if (fallback) {
            return {
                routeKey,
                configuredRouteKey: 'default',
                voiceChannelId: fallback,
                usedDefaultFallback: true,
            };
        }
    }

    return {
        routeKey,
        configuredRouteKey: null,
        voiceChannelId: null,
        usedDefaultFallback: false,
    };
}

/**
 * Chooses the playback voice channel. A manual channel always wins; omitted or
 * `auto` values resolve through the guild's voice routes.
 *
 * @param input - Routes, explicit channel option, and channel/programme context
 */
export function resolvePlaybackVoiceChannel(input: {
    routes?: VoiceRoutesDto;
    explicitVoiceChannelId?: string | null;
    context: VoiceRoutingContext;
}): PlaybackVoiceResolution {
    const explicit = input.explicitVoiceChannelId?.trim();
    if (explicit && explicit.toLowerCase() !== 'auto') {
        return {
            voiceChannelId: explicit,
            source: 'manual',
            routeKey: null,
            configuredRouteKey: null,
        };
    }

    const auto = resolveAutoVoiceChannel(input.routes, input.context);
    if (auto.voiceChannelId) {
        return {
            voiceChannelId: auto.voiceChannelId,
            source: 'route',
            routeKey: auto.routeKey,
            configuredRouteKey: auto.configuredRouteKey,
        };
    }

    return {
        voiceChannelId: null,
        source: 'none',
        routeKey: auto.routeKey,
        configuredRouteKey: null,
    };
}
