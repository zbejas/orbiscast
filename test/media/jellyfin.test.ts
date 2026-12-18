import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
    JellyfinClient,
    JellyfinError,
    normalizeJellyfinDetail,
    normalizeJellyfinItem,
    normalizeJellyfinStream,
} from '../../src/modules/jellyfin/client';
import { JellyfinProvider } from '../../src/modules/media/providers/jellyfin';
import { AuthProxy } from '../../src/modules/media/auth-proxy';
import type { MediaItemDetail } from '../../src/modules/media/types';

const TOKEN = 'fixture-token';
const BASE = 'https://jellyfin.test';
const USER = 'user-1';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function detail(): MediaItemDetail {
    return {
        itemId: 'movie-1',
        libraryKey: 'movies',
        type: 'movie',
        title: 'Fixture Movie',
        showTitle: null,
        seasonNumber: null,
        episodeNumber: null,
        year: 2024,
        durationMs: 7_200_000,
        summary: null,
        genres: ['Science Fiction', 'Drama'],
        mediaSourceId: 'source-1',
        partId: null,
        showItemId: null,
        seasonItemId: null,
        intro: null,
        streams: [
            {
                id: 1,
                index: 1,
                type: 'audio',
                codec: 'aac',
                language: 'eng',
                displayTitle: 'AAC 5.1',
                default: true,
                forced: false,
                burnable: false,
            },
            {
                id: 2,
                index: 2,
                type: 'subtitle',
                codec: 'subrip',
                language: 'eng',
                displayTitle: 'English',
                default: true,
                forced: false,
                burnable: true,
            },
        ],
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Jellyfin client', () => {
    it('validates the server and chooses an administrator', async () => {
        const calls: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input);
            calls.push(url);
            if (url.includes('/System/Info')) {
                return jsonResponse({ ServerName: 'Home', Version: '12.3.0', Id: 'server-1' });
            }
            if (url.includes('/Users')) {
                return jsonResponse([
                    { Id: 'guest', Name: 'Guest', Policy: { IsAdministrator: false } },
                    { Id: USER, Name: 'Owner', Policy: { IsAdministrator: true } },
                ]);
            }
            return jsonResponse({}, 404);
        }));

        const client = new JellyfinClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        const info = await client.validate();

        expect(info).toEqual({
            name: 'Home',
            version: '12.3.0',
            serverId: 'server-1',
            userId: USER,
            userName: 'Owner',
        });
        expect(calls.some(url => url.includes('/System/Info'))).toBe(true);
        const header = (vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;
        expect(header.Authorization).toBe(`MediaBrowser Token="${TOKEN}"`);
    });

    it('maps libraries and normalizes items and streams', () => {
        expect(normalizeJellyfinItem({
            Id: 'episode-1',
            Name: 'Pilot',
            Type: 'Episode',
            SeriesName: 'Show',
            ParentIndexNumber: 2,
            IndexNumber: 3,
            ProductionYear: 2024,
            RunTimeTicks: 18_000_000_000,
            Genres: ['Drama', 'Mystery'],
        }, 'shows')).toEqual({
            itemId: 'episode-1',
            libraryKey: 'shows',
            type: 'episode',
            title: 'Pilot',
            showTitle: 'Show',
            seasonNumber: 2,
            episodeNumber: 3,
            year: 2024,
            durationMs: 1_800_000,
            summary: null,
            genres: ['Drama', 'Mystery'],
        });

        expect(normalizeJellyfinStream({ Index: 2, Type: 'Subtitle', Codec: 'subrip', IsDefault: true })).toMatchObject({
            id: 2,
            index: 2,
            type: 'subtitle',
            burnable: true,
        });
        expect(normalizeJellyfinStream({ Index: 3, Type: 'Video', Codec: 'hevc' }).burnable).toBe(false);

        const full = normalizeJellyfinDetail(
            {
                Id: 'movie-1',
                Name: 'Fixture Movie',
                Type: 'Movie',
                Genres: ['Science Fiction', 'Drama'],
                RunTimeTicks: 72_000_000_000,
                MediaSources: [
                    {
                        Id: 'source-1',
                        RunTimeTicks: 72_000_000_000,
                        MediaStreams: [
                            { Index: 1, Type: 'Audio', Codec: 'aac' },
                            { Index: 2, Type: 'Subtitle', Codec: 'subrip' },
                        ],
                    },
                ],
            },
            'movies'
        );
        expect(full.mediaSourceId).toBe('source-1');
        expect(full.durationMs).toBe(7_200_000);
        expect(full.genres).toEqual(['Science Fiction', 'Drama']);
        expect(full.streams).toHaveLength(2);
    });

    it('reports unauthorized responses with a redacted typed error', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
        const client = new JellyfinClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        await expect(client.validate()).rejects.toMatchObject({
            name: 'JellyfinError',
            code: 'UNAUTHORIZED',
        } satisfies Partial<JellyfinError>);
    });
});

describe('Jellyfin provider', () => {
    it('keeps genres on provider library items', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input);
            if (url.includes('/System/Info')) {
                return jsonResponse({ ServerName: 'Home', Version: '12.3.0', Id: 'server-1' });
            }
            if (url.includes('/Users')) {
                return jsonResponse([
                    { Id: USER, Name: 'Owner', Policy: { IsAdministrator: true } },
                ]);
            }
            if (url.includes('/Items')) {
                return jsonResponse({
                    Items: [
                        {
                            Id: 'movie-1',
                            Name: 'Fixture Movie',
                            Type: 'Movie',
                            Genres: ['Drama', 'Thriller'],
                        },
                    ],
                    TotalRecordCount: 1,
                });
            }
            return jsonResponse({}, 404);
        }));

        const provider = new JellyfinProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        await provider.validate();
        const page = await provider.getLibraryItems('movies', 0, 10);

        expect(page.items[0]?.genres).toEqual(['Drama', 'Thriller']);
        await provider.shutdown();
    });

    it('builds a proxied HLS URL without the token and strips seek ticks from segments', async () => {
        const provider = new JellyfinProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: 2,
            offsetSeconds: 60,
            sessionId: randomUUID(),
        });

        const url = new URL(prepared.url);
        expect(url.hostname).toBe('127.0.0.1');
        expect(prepared.url).not.toContain(TOKEN);
        expect(url.pathname).toContain('/Videos/movie-1/master.m3u8');
        expect(url.searchParams.get('StartTimeTicks')).toBe('600000000');
        expect(url.searchParams.get('SubtitleStreamIndex')).toBe('2');
        expect(url.searchParams.get('SubtitleMethod')).toBe('Encode');
        expect(url.searchParams.get('MediaSourceId')).toBe('source-1');
        expect(url.searchParams.get('AudioStreamIndex')).toBe('1');

        const fetchMock = vi.fn(async (_input: string | URL, _init?: RequestInit) => new Response('', { status: 204 }));
        vi.stubGlobal('fetch', fetchMock);
        await prepared.stop();
        const stopUrl = String(fetchMock.mock.calls[0]?.[0]);
        expect(stopUrl).toContain('/Videos/ActiveEncodings');
        expect(stopUrl).toContain('playSessionId=');
        expect(stopUrl).not.toContain(TOKEN);
        await provider.shutdown();
    });

    it('prefers a non-default English audio track over a non-English default', async () => {
        const provider = new JellyfinProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        const item = detail();
        item.streams = [
            {
                id: 4,
                index: 4,
                type: 'audio',
                codec: 'ac3',
                language: 'fra',
                displayTitle: 'French 5.1',
                default: true,
                forced: false,
                burnable: false,
            },
            {
                id: 5,
                index: 5,
                type: 'audio',
                codec: 'aac',
                language: 'eng',
                displayTitle: 'English 2.0',
                default: false,
                forced: false,
                burnable: false,
            },
        ];
        const prepared = await provider.preparePlayback({
            item,
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: 'session-audio',
        });
        expect(new URL(prepared.url).searchParams.get('AudioStreamIndex')).toBe('5');
        await provider.shutdown();
    });

    it('direct plays a static stream URL with seek input options and no encoding stop', async () => {
        const provider = new JellyfinProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
            directPlay: true,
        });
        const item = detail();
        item.streams = [
            {
                id: 4,
                index: 4,
                type: 'audio',
                codec: 'ac3',
                language: 'fra',
                displayTitle: 'French 5.1',
                default: true,
                forced: false,
                burnable: false,
            },
            {
                id: 5,
                index: 5,
                type: 'audio',
                codec: 'aac',
                language: 'eng',
                displayTitle: 'English 2.0',
                default: false,
                forced: false,
                burnable: false,
            },
        ];
        const prepared = await provider.preparePlayback({
            item,
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 60,
            sessionId: 'session-direct',
        });

        const url = new URL(prepared.url);
        expect(url.hostname).toBe('127.0.0.1');
        expect(prepared.url).not.toContain(TOKEN);
        expect(url.pathname).toContain('/Videos/movie-1/stream');
        expect([...url.searchParams.keys()].sort()).toEqual([
            'DeviceId',
            'MediaSourceId',
            'PlaySessionId',
            'Static',
        ]);
        expect(url.searchParams.get('MediaSourceId')).toBe('source-1');
        expect(url.searchParams.get('PlaySessionId')).toBe('session-direct');
        expect(url.searchParams.get('DeviceId')).toBe('device-1');
        expect(url.searchParams.get('Static')).toBe('true');
        expect(url.searchParams.has('StartTimeTicks')).toBe(false);
        expect(url.searchParams.has('SubtitleStreamIndex')).toBe(false);
        expect(url.searchParams.has('VideoCodec')).toBe(false);
        expect(url.searchParams.has('AudioCodec')).toBe(false);
        expect(url.searchParams.has('VideoBitrate')).toBe(false);
        expect(prepared.inputOptions).toEqual([
            '-ss',
            '60.000',
            '-reconnect_at_eof',
            '0',
        ]);
        expect(prepared.audioStreamIndex).toBe(1);

        const fetchMock = vi.fn(async () => new Response('', { status: 204 }));
        vi.stubGlobal('fetch', fetchMock);
        await prepared.stop();
        expect(fetchMock).not.toHaveBeenCalled();
        await provider.shutdown();
    });

    it('omits the seek and audio ordinal for the first audio stream at zero offset', async () => {
        const provider = new JellyfinProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
            directPlay: true,
        });
        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: 'session-direct-zero',
        });

        expect(prepared.inputOptions).toEqual(['-reconnect_at_eof', '0']);
        expect(prepared.audioStreamIndex).toBeNull();
        expect(new URL(prepared.url).pathname).toContain('/Videos/movie-1/stream');
        await provider.shutdown();
    });

    it('falls back to HLS when subtitles are requested with directPlay enabled', async () => {
        const provider = new JellyfinProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
            directPlay: true,
        });
        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: 2,
            offsetSeconds: 60,
            sessionId: 'session-subtitle',
        });

        const url = new URL(prepared.url);
        expect(url.pathname).toContain('/Videos/movie-1/master.m3u8');
        expect(url.searchParams.get('VideoCodec')).toBe('h264');
        expect(url.searchParams.get('AudioCodec')).toBe('aac');
        expect(url.searchParams.get('StartTimeTicks')).toBe('600000000');
        expect(url.searchParams.get('SubtitleStreamIndex')).toBe('2');
        expect(url.searchParams.get('SubtitleMethod')).toBe('Encode');
        expect(prepared.inputOptions).toBeUndefined();
        expect(prepared.audioStreamIndex).toBeUndefined();
        await provider.shutdown();
    });
});

describe('AuthProxy', () => {
    let upstream: Server | null = null;

    afterEach(async () => {
        if (upstream) {
            await new Promise<void>(resolve => upstream!.close(() => resolve()));
            upstream = null;
        }
    });

    it('keeps StartTimeTicks on manifests and removes it from segments', async () => {
        const requests: string[] = [];
        upstream = createServer((req, res) => {
            requests.push(req.url ?? '');
            if ((req.url ?? '').includes('.m3u8')) {
                res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
                res.end('#EXTM3U\n');
                return;
            }
            res.writeHead(200, { 'content-type': 'video/mp2t' });
            res.end(Buffer.from([0x47]));
        });
        await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', () => resolve()));
        const address = upstream.address();
        if (!address || typeof address === 'string') throw new Error('no upstream port');
        const upstreamUrl = `http://127.0.0.1:${address.port}`;

        const proxy = new AuthProxy(upstreamUrl, { Authorization: 'test' }, 'Test', {
            stripSegmentParams: ['StartTimeTicks'],
        });
        const proxyBase = await proxy.start();

        await fetch(`${proxyBase}/Videos/movie/master.m3u8?StartTimeTicks=600000000`);
        await fetch(`${proxyBase}/Videos/movie/0.ts?StartTimeTicks=600000000`);

        expect(requests[0]).toContain('StartTimeTicks=600000000');
        expect(requests[1]).not.toContain('StartTimeTicks');
        await proxy.stop();
    });

    it('preserves a reverse-proxy base path', async () => {
        const requests: string[] = [];
        upstream = createServer((req, res) => {
            requests.push(req.url ?? '');
            res.writeHead(200, { 'content-type': 'video/mp2t' });
            res.end(Buffer.from([0x47]));
        });
        await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', () => resolve()));
        const address = upstream.address();
        if (!address || typeof address === 'string') throw new Error('no upstream port');
        const upstreamUrl = `http://127.0.0.1:${address.port}/jellyfin`;

        const proxy = new AuthProxy(upstreamUrl, { Authorization: 'test' }, 'Test');
        const proxyBase = await proxy.start();
        await fetch(`${proxyBase}/Videos/movie/0.ts`);

        expect(requests[0]).toBe('/jellyfin/Videos/movie/0.ts');
        await proxy.stop();
    });
});
