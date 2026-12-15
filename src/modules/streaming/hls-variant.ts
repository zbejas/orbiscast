/**
 * Conservative caps for IPTV HLS master playlists. Discord's stream is capped
 * at 1080p, and an 8 Mbps variant is the safe ceiling for the software encoder
 * and typical upload headroom.
 */
export const HLS_MAX_HEIGHT = 1080;
export const HLS_MAX_BANDWIDTH_BPS = 8_000_000;
export const HLS_FETCH_TIMEOUT_MS = 2000;
export const HLS_MAX_PLAYLIST_BYTES = 512 * 1024;

export interface HlsVariant {
    /** Raw variant URI from the master playlist (may be relative or absolute). */
    uri: string;
    /** BANDWIDTH attribute in bits per second, or 0 when missing. */
    bandwidth: number;
    averageBandwidth?: number;
    width?: number;
    height?: number;
}

export interface HlsSelectionCaps {
    maxHeight?: number;
    maxBandwidth?: number;
}

export interface ResolveHlsPlaybackUrlOptions extends HlsSelectionCaps {
    headers?: Record<string, string>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
}

function parseAttributeList(input: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    let index = 0;
    while (index < input.length) {
        while (index < input.length && /[\s,]/.test(input[index]!)) index++;
        const keyStart = index;
        while (index < input.length && input[index] !== '=' && input[index] !== ',') index++;
        const key = input.slice(keyStart, index).trim();
        if (!key || input[index] !== '=') {
            while (index < input.length && input[index] !== ',') index++;
            index++;
            continue;
        }
        index++; // skip '='
        let value = '';
        if (input[index] === '"') {
            index++;
            const valueStart = index;
            while (index < input.length && input[index] !== '"') index++;
            value = input.slice(valueStart, index);
            if (input[index] === '"') index++;
            while (index < input.length && input[index] !== ',') index++;
        } else {
            const valueStart = index;
            while (index < input.length && input[index] !== ',') index++;
            value = input.slice(valueStart, index).trim();
        }
        attributes[key.toUpperCase()] = value;
        if (input[index] === ',') index++;
    }
    return attributes;
}

/**
 * Parses a master HLS playlist into its variant streams.
 *
 * @param text - Master playlist text
 * @returns Parsed variants in playlist order
 */
export function parseHlsMasterPlaylist(text: string): HlsVariant[] {
    const lines = text.split(/\r?\n/);
    const variants: HlsVariant[] = [];
    let pending: Record<string, string> | null = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
            pending = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
            continue;
        }
        if (line.startsWith('#')) continue;
        if (!pending) continue;

        const bandwidthRaw = pending.BANDWIDTH;
        const bandwidth = bandwidthRaw ? Number.parseInt(bandwidthRaw, 10) : 0;
        const averageRaw = pending['AVERAGE-BANDWIDTH'];
        const averageBandwidth = averageRaw ? Number.parseInt(averageRaw, 10) : undefined;
        let width: number | undefined;
        let height: number | undefined;
        if (pending.RESOLUTION) {
            const match = /^(\d+)x(\d+)$/i.exec(pending.RESOLUTION.trim());
            if (match) {
                width = Number.parseInt(match[1]!, 10);
                height = Number.parseInt(match[2]!, 10);
            }
        }
        variants.push({
            uri: line,
            bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
            ...(averageBandwidth !== undefined && Number.isFinite(averageBandwidth)
                ? { averageBandwidth }
                : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
        });
        pending = null;
    }

    return variants;
}

/**
 * Picks the highest-bandwidth variant that fits the resolution and bandwidth
 * caps. Returns null when no variant fits so the caller can keep the original
 * master URL instead of downgrading to an unverified stream.
 *
 * @param variants - Parsed variants
 * @param caps - Optional cap overrides
 * @returns Selected variant or null
 */
export function selectHlsVariant(
    variants: HlsVariant[],
    caps: HlsSelectionCaps = {}
): HlsVariant | null {
    const maxHeight = caps.maxHeight ?? HLS_MAX_HEIGHT;
    const maxWidth = Math.round((maxHeight * 16) / 9);
    const maxBandwidth = caps.maxBandwidth ?? HLS_MAX_BANDWIDTH_BPS;
    let best: HlsVariant | null = null;

    for (const variant of variants) {
        if (!variant.uri) continue;
        if (!Number.isFinite(variant.bandwidth) || variant.bandwidth <= 0) continue;
        if (variant.bandwidth > maxBandwidth) continue;
        if (variant.height !== undefined && variant.height > maxHeight) continue;
        if (variant.width !== undefined && variant.width > maxWidth) continue;
        if (
            !best ||
            variant.bandwidth > best.bandwidth ||
            (variant.bandwidth === best.bandwidth &&
                (variant.height ?? 0) > (best.height ?? 0))
        ) {
            best = variant;
        }
    }

    return best;
}

/**
 * Resolves a variant URI against the master URL. Only HTTP(S) same-origin
 * absolute or relative URIs are allowed. Query strings are preserved.
 *
 * @param masterUrl - Original master playlist URL
 * @param variantUri - URI from the master playlist
 * @returns Resolved URL, or null when cross-origin/unsupported
 */
export function resolveHlsVariantUrl(masterUrl: string, variantUri: string): string | null {
    try {
        const base = new URL(masterUrl);
        if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
        const resolved = new URL(variantUri, base);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
        if (resolved.origin !== base.origin) return null;
        return resolved.toString();
    } catch {
        return null;
    }
}

/**
 * Returns true when the URL looks like an HLS master playlist.
 *
 * @param value - Candidate URL
 * @returns True for HTTP(S) URLs whose path ends in .m3u8
 */
export function isHlsManifestUrl(value: string): boolean {
    try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
        return url.pathname.toLowerCase().endsWith('.m3u8');
    } catch {
        return false;
    }
}

interface FetchedPlaylist {
    text: string;
    url: string;
}

async function fetchPlaylistText(
    url: string,
    options: ResolveHlsPlaybackUrlOptions
): Promise<FetchedPlaylist | null> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = Math.max(1, options.timeoutMs ?? HLS_FETCH_TIMEOUT_MS);
    const maxBytes = Math.max(1, options.maxBytes ?? HLS_MAX_PLAYLIST_BYTES);
    if (options.signal?.aborted) return null;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onOuterAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onOuterAbort, { once: true });

    const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => {
            controller.abort();
            resolve(null);
        }, timeoutMs);
    });

    const work = (async (): Promise<FetchedPlaylist | null> => {
        try {
            let currentUrl = url;
            let response: Response | null = null;
            for (let redirects = 0; redirects <= 2; redirects += 1) {
                const base = new URL(currentUrl);
                if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
                response = await fetchImpl(currentUrl, {
                    method: 'GET',
                    headers: options.headers,
                    signal: controller.signal,
                    redirect: 'manual',
                });
                if (![301, 302, 303, 307, 308].includes(response.status)) break;
                const location = response.headers?.get?.('location');
                if (!location || redirects === 2) return null;
                const next = new URL(location, base);
                if (next.origin !== base.origin) return null;
                currentUrl = next.toString();
                response = null;
            }
            if (!response || !response.ok) return null;
            let baseUrl = currentUrl;
            if (response.url) {
                const base = new URL(currentUrl);
                const finalUrl = new URL(response.url);
                if (finalUrl.origin !== base.origin) return null;
                baseUrl = finalUrl.toString();
            }
            const contentLengthHeader = response.headers?.get?.('content-length');
            if (contentLengthHeader) {
                const length = Number(contentLengthHeader);
                if (Number.isFinite(length) && length > maxBytes) return null;
            }
            if (!response.body || typeof response.body.getReader !== 'function') {
                const text = await response.text();
                return Buffer.byteLength(text, 'utf8') <= maxBytes ? { text, url: baseUrl } : null;
            }
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value) continue;
                    total += value.byteLength;
                    if (total > maxBytes) {
                        await reader.cancel().catch(() => undefined);
                        return null;
                    }
                    chunks.push(value);
                }
            } finally {
                reader.releaseLock?.();
            }
            const text = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
            return { text, url: baseUrl };
        } catch {
            return null;
        }
    })();

    try {
        return await Promise.race([work, timeout]);
    } catch {
        return null;
    } finally {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onOuterAbort);
    }
}

/**
 * Resolves an IPTV HLS master URL to a capped variant URL when safe.
 *
 * Only HTTP(S) URLs ending in .m3u8 are fetched. Headers are passed through to
 * the manifest request. Fetch failures, cross-origin redirects/variants, size
 * overruns, unexpected markup, and timeouts silently return the original URL.
 * No URL, query token, or header is ever logged here.
 *
 * @param url - Original IPTV URL
 * @param options - Headers, fetch override, timeout, size cap, and selection caps
 * @returns Selected same-origin variant URL, or the original URL
 */
export async function resolveHlsPlaybackUrl(
    url: string,
    options: ResolveHlsPlaybackUrlOptions = {}
): Promise<string> {
    if (!isHlsManifestUrl(url)) return url;
    try {
        const fetched = await fetchPlaylistText(url, options);
        if (!fetched) return url;
        const variants = parseHlsMasterPlaylist(fetched.text);
        if (variants.length === 0) return url;
        const candidates: Array<{ variant: HlsVariant; resolved: string }> = [];
        for (const variant of variants) {
            const resolved = resolveHlsVariantUrl(fetched.url, variant.uri);
            if (resolved) candidates.push({ variant, resolved });
        }
        if (candidates.length === 0) return url;
        const selected = selectHlsVariant(
            candidates.map(candidate => candidate.variant),
            options
        );
        if (!selected) return url;
        return candidates.find(candidate => candidate.variant === selected)?.resolved ?? url;
    } catch {
        return url;
    }
}
