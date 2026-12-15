import { describe, expect, it, vi } from 'vitest';
import {
    HLS_MAX_BANDWIDTH_BPS,
    HLS_MAX_HEIGHT,
    isHlsManifestUrl,
    parseHlsMasterPlaylist,
    resolveHlsPlaybackUrl,
    resolveHlsVariantUrl,
    selectHlsVariant,
} from '../src/modules/streaming/hls-variant';

const MASTER = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
    '720p/index.m3u8?token=abc',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
    '1080p/index.m3u8?token=abc',
    '#EXT-X-STREAM-INF:BANDWIDTH=10000000,RESOLUTION=1920x1080',
    'https://cdn.example.test/1080p-high.m3u8?token=abc',
    '#EXT-X-STREAM-INF:BANDWIDTH=14000000,RESOLUTION=3840x2160',
    'https://cdn.example.test/2160p.m3u8',
].join('\n');

function response(body: string, init: { status?: number; url?: string; headers?: Record<string, string> } = {}) {
    const result = new Response(body, {
        status: init.status ?? 200,
        headers: init.headers,
    });
    if (init.url) {
        Object.defineProperty(result, 'url', { value: init.url });
    }
    return result;
}

describe('parseHlsMasterPlaylist', () => {
    it('parses stream-inf attributes including quoted values with commas', () => {
        const variants = parseHlsMasterPlaylist(MASTER);
        expect(variants).toHaveLength(4);
        expect(variants[0]).toMatchObject({
            uri: '720p/index.m3u8?token=abc',
            bandwidth: 2500000,
            width: 1280,
            height: 720,
        });
        expect(variants[1]).toMatchObject({
            uri: '1080p/index.m3u8?token=abc',
            bandwidth: 6000000,
            width: 1920,
            height: 1080,
        });
        expect(variants[3]).toMatchObject({
            uri: 'https://cdn.example.test/2160p.m3u8',
            bandwidth: 14000000,
            width: 3840,
            height: 2160,
        });
    });

    it('ignores media playlists without stream-inf', () => {
        expect(parseHlsMasterPlaylist('#EXTM3U\n#EXTINF:10,\nseg.ts\n')).toEqual([]);
    });
});

describe('selectHlsVariant', () => {
    it('selects the highest bandwidth variant under the 1080p/8Mbps caps', () => {
        const selected = selectHlsVariant(parseHlsMasterPlaylist(MASTER));
        expect(selected?.uri).toBe('1080p/index.m3u8?token=abc');
        expect(HLS_MAX_HEIGHT).toBe(1080);
        expect(HLS_MAX_BANDWIDTH_BPS).toBe(8_000_000);
    });

    it('honors custom caps and allows variants without resolution', () => {
        const variants = parseHlsMasterPlaylist(MASTER);
        expect(selectHlsVariant(variants, { maxHeight: 720 })?.uri).toBe(
            '720p/index.m3u8?token=abc'
        );
        expect(selectHlsVariant(variants, { maxBandwidth: 3000000 })?.uri).toBe(
            '720p/index.m3u8?token=abc'
        );
        const noResolution = parseHlsMasterPlaylist(
            '#EXT-X-STREAM-INF:BANDWIDTH=4000000\nvariant.m3u8\n'
        );
        expect(selectHlsVariant(noResolution)?.uri).toBe('variant.m3u8');
    });

    it('returns null when every variant exceeds the caps', () => {
        const variants = parseHlsMasterPlaylist(
            [
                '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=1920x1080',
                'high.m3u8',
                '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=3840x2160',
                '4k.m3u8',
            ].join('\n')
        );
        expect(selectHlsVariant(variants)).toBeNull();
    });
});

describe('resolveHlsVariantUrl', () => {
    it('resolves relative and same-origin variant URIs and preserves query strings', () => {
        const master = 'https://iptv.example.test/live/master.m3u8?token=secret';
        expect(resolveHlsVariantUrl(master, '1080p/index.m3u8?token=abc')).toBe(
            'https://iptv.example.test/live/1080p/index.m3u8?token=abc'
        );
        expect(
            resolveHlsVariantUrl(master, 'https://iptv.example.test/other/variant.m3u8?x=1')
        ).toBe('https://iptv.example.test/other/variant.m3u8?x=1');
    });

    it('rejects cross-origin and non-http variant URIs', () => {
        const master = 'https://iptv.example.test/master.m3u8';
        expect(resolveHlsVariantUrl(master, 'https://cdn.other.test/v.m3u8')).toBeNull();
        expect(resolveHlsVariantUrl(master, '//cdn.other.test/v.m3u8')).toBeNull();
        expect(resolveHlsVariantUrl(master, 'file:///tmp/v.m3u8')).toBeNull();
        expect(resolveHlsVariantUrl('not a url', 'v.m3u8')).toBeNull();
    });
});

describe('isHlsManifestUrl', () => {
    it('matches HTTP(S) .m3u8 paths with queries', () => {
        expect(isHlsManifestUrl('https://example.test/live/master.m3u8?token=abc')).toBe(true);
        expect(isHlsManifestUrl('http://example.test/MASTER.M3U8')).toBe(true);
        expect(isHlsManifestUrl('https://example.test/live.m3u8.mp4')).toBe(false);
        expect(isHlsManifestUrl('/local/placeholder.mp4')).toBe(false);
    });
});

describe('resolveHlsPlaybackUrl', () => {
    it('returns non-HLS URLs without fetching', async () => {
        const fetchImpl = vi.fn();
        const url = 'http://example.test/channel.mp4';
        expect(await resolveHlsPlaybackUrl(url, { fetchImpl: fetchImpl as never })).toBe(url);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('selects a same-origin variant and passes headers through', async () => {
        const fetchImpl = vi.fn(async () => response(MASTER));
        const url = 'https://iptv.example.test/live/master.m3u8?token=secret';
        const resolved = await resolveHlsPlaybackUrl(url, {
            headers: { Authorization: 'Bearer secret', 'User-Agent': 'OrbisCast' },
            fetchImpl: fetchImpl as never,
        });
        expect(resolved).toBe('https://iptv.example.test/live/1080p/index.m3u8?token=abc');
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [calledUrl, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(calledUrl).toBe(url);
        expect(init.headers).toEqual({
            Authorization: 'Bearer secret',
            'User-Agent': 'OrbisCast',
        });
    });

    it('skips cross-origin variants and keeps the original URL', async () => {
        const playlist = [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
            'https://cdn.other.test/variant.m3u8',
        ].join('\n');
        const original = 'https://iptv.example.test/master.m3u8?token=secret';
        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: (async () => response(playlist)) as never,
            })
        ).toBe(original);
    });

    it('falls back silently on HTTP errors, network failures, and cross-origin redirects', async () => {
        const original = 'https://iptv.example.test/master.m3u8?token=secret';
        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: (async () => response('nope', { status: 500 })) as never,
            })
        ).toBe(original);
        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: (async () => {
                    throw new Error('network down');
                }) as never,
            })
        ).toBe(original);
        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: (async () =>
                    response(MASTER, {
                        url: 'https://cdn.other.test/master.m3u8',
                    })) as never,
            })
        ).toBe(original);
    });

    it('bounds the fetch with a timeout and falls back on oversized playlists', async () => {
        const original = 'https://iptv.example.test/master.m3u8';
        const neverResolvingFetch = vi.fn(
            () => new Promise<Response>(() => undefined)
        );
        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: neverResolvingFetch as never,
                timeoutMs: 20,
            })
        ).toBe(original);

        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: (async () => response(MASTER)) as never,
                maxBytes: 16,
            })
        ).toBe(original);
    });

    it('preserves the original signed URL when no variant matches the caps', async () => {
        const original = 'https://iptv.example.test/master.m3u8?token=secret';
        const playlist = [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=15000000,RESOLUTION=3840x2160',
            '4k.m3u8?token=secret',
        ].join('\n');
        expect(
            await resolveHlsPlaybackUrl(original, {
                fetchImpl: (async () => response(playlist)) as never,
            })
        ).toBe(original);
    });
});
