/**
 * Automatic IPTV voice-channel routing categories.
 *
 * The keys are stable identifiers stored in per-guild settings. The labels are
 * user-facing and shared by the server and the WebUI.
 */
export const VOICE_ROUTE_CATEGORIES = [
    { key: 'nfl', label: 'NFL' },
    { key: 'ncaaf', label: 'NCAAF' },
    { key: 'nba', label: 'NBA' },
    { key: 'ncaab', label: 'NCAAB' },
    { key: 'wnba', label: 'WNBA' },
    { key: 'nhl', label: 'NHL' },
    { key: 'mlb', label: 'MLB' },
    { key: 'epl', label: 'EPL' },
    { key: 'atp', label: 'ATP' },
    { key: 'wta', label: 'WTA' },
    { key: 'tennis', label: 'Tennis' },
    { key: 'other-sports', label: 'Other Sports' },
    { key: 'live-stream', label: 'Live Stream' },
    { key: 'default', label: 'Other channels' },
] as const;

export type VoiceRouteKey = (typeof VOICE_ROUTE_CATEGORIES)[number]['key'];

/** Maps a route category key to a Discord voice channel id. */
export type VoiceRoutesDto = Partial<Record<VoiceRouteKey, string>>;

export const VOICE_ROUTE_KEYS = VOICE_ROUTE_CATEGORIES.map(category => category.key) as VoiceRouteKey[];
