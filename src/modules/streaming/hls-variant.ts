const HLS_MASTER_TIMEOUT_MS = 5_000;
const MAX_HLS_PLAYLIST_BYTES = 1_048_576;

export interface HlsVariantSelection {
    url: string;
    bandwidth: number;
    width: number;
    height: number;
    externalAudioIgnored?: boolean;
}

/** Parse the attribute list used by EXT-X-STREAM-INF and EXT-X-MEDIA. */
function parseHlsAttributes(value: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    const pattern = /([A-Z0-9-]+)=("(?:[^"]*)"|[^,]*)/g;
    for (const match of value.matchAll(pattern)) {
        const key = match[1];
        const raw = match[2];
        if (!key || raw === undefined) continue;
        attributes[key] = raw.replace(/^"|"$/g, '');
    }
    return attributes;
}

/**
 * Selects the highest-bandwidth video variant from a master playlist.
 * Master playlists using an external audio rendition are left untouched so
 * FFmpeg can preserve the provider's separate audio stream.
 */
export function selectHighestBandwidthHlsVariant(
    masterUrl: string,
    playlist: string,
    ignoreExternalAudio = false
): HlsVariantSelection | null {
    if (!playlist.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) return null;

    const externalAudioGroups = new Set<string>();
    const lines = playlist.split(/\r?\n/);
    const variants: Array<{ attributes: Record<string, string>; uri: string }> = [];

    for (let index = 0; index < lines.length; index++) {
        const line = (lines[index] ?? '').trim();
        if (line.startsWith('#EXT-X-MEDIA:')) {
            const attributes = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
            if (attributes.TYPE === 'AUDIO' && attributes.URI && attributes['GROUP-ID']) {
                externalAudioGroups.add(attributes['GROUP-ID']);
            }
            continue;
        }

        if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
        const attributes = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
        let uri = '';
        for (let next = index + 1; next < lines.length; next++) {
            const candidate = (lines[next] ?? '').trim();
            if (!candidate || candidate.startsWith('#')) continue;
            uri = candidate;
            index = next;
            break;
        }
        if (uri) variants.push({ attributes, uri });
    }

    if (variants.length === 0) return null;
    const ranked = variants.map(variant => {
        const [width = '0', height = '0'] = (variant.attributes.RESOLUTION ?? '').split('x');
        return {
            ...variant,
            bandwidth: Number.isFinite(Number(variant.attributes.BANDWIDTH ?? variant.attributes['AVERAGE-BANDWIDTH'] ?? 0))
                ? Number(variant.attributes.BANDWIDTH ?? variant.attributes['AVERAGE-BANDWIDTH'] ?? 0)
                : 0,
            width: Number(width) || 0,
            height: Number(height) || 0,
        };
    }).sort((a, b) =>
        b.bandwidth - a.bandwidth ||
        (b.width * b.height) - (a.width * a.height)
    );

    const selected = ranked[0];
    if (!selected) return null;
    if (selected.bandwidth <= 0 && selected.width <= 0 && selected.height <= 0) return null;

    const audioGroup = selected.attributes.AUDIO;
    const externalAudioIgnored = Boolean(audioGroup && externalAudioGroups.has(audioGroup));
    if (externalAudioIgnored && !ignoreExternalAudio) return null;

    try {
        const master = new URL(masterUrl);
        const resolved = new URL(selected.uri, masterUrl);
        // Only carry query tokens to relative variants on the same origin.
        if (resolved.origin === master.origin && !resolved.search && master.search) {
            resolved.search = master.search;
        }
        return {
            url: resolved.toString(),
            bandwidth: selected.bandwidth,
            width: selected.width,
            height: selected.height,
            ...(externalAudioIgnored ? { externalAudioIgnored: true } : {}),
        };
    } catch {
        return null;
    }
}

/** Read a bounded playlist body so missing Content-Length headers cannot cause unbounded buffering. */
async function readBoundedPlaylist(response: Response): Promise<string | null> {
    if (!response.body) {
        const text = await response.text();
        return Buffer.byteLength(text, 'utf8') <= MAX_HLS_PLAYLIST_BYTES ? text : null;
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_HLS_PLAYLIST_BYTES) {
                await reader.cancel();
                return null;
            }
            chunks.push(Buffer.from(value));
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/** Resolve an HTTP HLS master to its best safe variant; otherwise retain the original URL. */
export async function resolveHlsMasterVariant(
    sourceUrl: string,
    headers: Record<string, string> = {},
    ignoreExternalAudio = process.env.ORBISCAST_HLS_IGNORE_EXTERNAL_AUDIO === '1'
): Promise<HlsVariantSelection | null> {
    if (!/^https?:\/\//i.test(sourceUrl) || !/\.m3u8(?:[?#]|$)/i.test(sourceUrl)) {
        return null;
    }

    try {
        const response = await fetch(sourceUrl, {
            headers,
            signal: AbortSignal.timeout(HLS_MASTER_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const declaredLength = Number(response.headers.get('content-length') ?? 0);
        if (declaredLength > MAX_HLS_PLAYLIST_BYTES) return null;
        const finalUrl = response.url || sourceUrl;
        if (new URL(finalUrl).origin !== new URL(sourceUrl).origin) return null;
        const playlist = await readBoundedPlaylist(response);
        if (playlist === null) return null;
        return selectHighestBandwidthHlsVariant(finalUrl, playlist, ignoreExternalAudio);
    } catch {
        // Resolution is an optimization; FFmpeg still gets the original URL on any probe failure.
        return null;
    }
}
