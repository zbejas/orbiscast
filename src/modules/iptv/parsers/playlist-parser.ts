import type { ChannelEntry } from '../../../interfaces/iptv';

interface ExtInfLine {
    attributes: Map<string, string>;
    displayName: string;
}

/**
 * Splits an EXTINF line into its attribute section and display name. Commas
 * inside quoted attribute values do not end the attribute section.
 */
function parseExtInfLine(line: string): ExtInfLine | null {
    if (!line.startsWith('#EXTINF:')) {
        return null;
    }
    const body = line.slice('#EXTINF:'.length);
    let quote: '"' | "'" | null = null;
    let commaIndex = -1;

    for (let index = 0; index < body.length; index += 1) {
        const character = body[index];
        if (quote) {
            if (character === '\\' && index + 1 < body.length) {
                index += 1;
                continue;
            }
            if (character === quote) {
                quote = null;
            }
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === ',') {
            commaIndex = index;
            break;
        }
    }

    const attributeText = commaIndex === -1 ? body : body.slice(0, commaIndex);
    const displayName = commaIndex === -1 ? '' : body.slice(commaIndex + 1).trim();

    const attributes = new Map<string, string>();
    const attributePattern = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,"']+))/g;
    for (const match of attributeText.matchAll(attributePattern)) {
        const key = match[1]?.toLowerCase();
        if (!key) continue;
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        attributes.set(key, value);
    }

    return { attributes, displayName };
}

/**
 * Parses a playlist line to extract channel information. Attribute order and
 * double, single, or unquoted values are supported.
 *
 * @param {string} line - A line from the M3U playlist starting with #EXTINF
 * @returns {ChannelEntry | null} - Channel entry or null if parsing fails
 */
export function fromPlaylistLine(line: string): ChannelEntry | null {
    const parsed = parseExtInfLine(line);
    if (!parsed) {
        return null;
    }

    const { attributes, displayName } = parsed;
    const tvgId = attributes.get('tvg-id') ?? '';
    const tvgName = attributes.get('tvg-name') ?? '';
    const tvgLogo = attributes.get('tvg-logo') ?? '';
    const groupTitle = attributes.get('group-title') ?? '';
    const channelId = attributes.get('channelid') ?? attributes.get('channel-id') ?? '';
    const fallbackName = displayName || tvgId;
    const resolvedName = tvgName || fallbackName;

    if (!resolvedName) {
        return null;
    }

    const xuiId = Number.parseInt(channelId || '0', 10);
    const [prefix] = groupTitle.split(': |');

    return {
        xui_id: Number.isFinite(xuiId) ? xuiId : 0,
        tvg_id: tvgId,
        tvg_name: resolvedName,
        tvg_logo: tvgLogo,
        group_title: groupTitle,
        url: '',
        created_at: undefined,
        country: prefix ?? '',
    };
}
