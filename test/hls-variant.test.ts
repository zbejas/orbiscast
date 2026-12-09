import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    resolveHlsMasterVariant,
    selectHighestBandwidthHlsVariant,
} from '../src/modules/streaming/hls-variant';

afterEach(() => vi.unstubAllGlobals());

describe('HLS master variant selection', () => {
    it('selects the highest-bandwidth variant and resolves relative URLs', () => {
        const master = [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
            'low/index.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
            'high/index.m3u8',
        ].join('\n');
        const selected = selectHighestBandwidthHlsVariant('https://iptv.example/live/master.m3u8', master);
        expect(selected).toEqual({
            url: 'https://iptv.example/live/high/index.m3u8',
            bandwidth: 6_000_000,
            width: 1920,
            height: 1080,
        });
    });

    it('preserves master playlists that use a separate external audio rendition', () => {
        const master = [
            '#EXTM3U',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="audio/index.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="audio"',
            'video/index.m3u8',
        ].join('\n');
        expect(selectHighestBandwidthHlsVariant('https://iptv.example/master.m3u8', master)).toBeNull();
    });

    it('can ignore a failing external audio rendition when explicitly configured', () => {
        const master = [
            '#EXTM3U',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="audio/index.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="audio"',
            'video/index.m3u8',
        ].join('\n');
        const selected = selectHighestBandwidthHlsVariant('https://iptv.example/master.m3u8', master, true);
        expect(selected?.url).toBe('https://iptv.example/video/index.m3u8');
        expect(selected?.externalAudioIgnored).toBe(true);
    });
    it('preserves master query tokens for same-origin relative variants', () => {
        const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nvariant.m3u8';
        const selected = selectHighestBandwidthHlsVariant('https://iptv.example/live/master.m3u8?token=secret', master);
        expect(selected?.url).toBe('https://iptv.example/live/variant.m3u8?token=secret');
    });

    it('does not forward master query tokens to a different CDN origin', () => {
        const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nhttps://cdn.example/variant.m3u8';
        const selected = selectHighestBandwidthHlsVariant('https://iptv.example/live/master.m3u8?token=secret', master);
        expect(selected?.url).toBe('https://cdn.example/variant.m3u8');
    });

    it('does not rewrite a media playlist with no variant declarations', () => {
        const media = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nsegment001.ts';
        expect(selectHighestBandwidthHlsVariant('https://iptv.example/live.m3u8', media)).toBeNull();
    });

    it('fetches the master with provider headers and resolves its best variant', async () => {
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer test');
            return new Response(
                '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\nhigh.m3u8',
                { status: 200 }
            );
        });
        vi.stubGlobal('fetch', fetchMock);
        const selected = await resolveHlsMasterVariant(
            'https://iptv.example/master.m3u8',
            { Authorization: 'Bearer test' }
        );
        expect(selected?.url).toBe('https://iptv.example/high.m3u8');
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('leaves the original stream alone when the provider master cannot be fetched', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })));
        await expect(resolveHlsMasterVariant('https://iptv.example/master.m3u8')).resolves.toBeNull();
    });

    it('rejects an oversized master body even when the provider omits Content-Length', async () => {
        const oversized = '#EXTM3U\\n' + 'x'.repeat(1_048_577);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(oversized, { status: 200 })));
        await expect(resolveHlsMasterVariant('https://iptv.example/master.m3u8')).resolves.toBeNull();
    });
});
