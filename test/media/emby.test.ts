import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
    EmbyClient,
    EmbyError,
    normalizeEmbyDetail,
    normalizeEmbyItem,
    normalizeEmbyStream,
} from '../../src/modules/emby/client';
import { EmbyProvider } from '../../src/modules/media/providers/emby';
import { AuthProxy } from '../../src/modules/media/auth-proxy';
import type { MediaItemDetail } from '../../src/modules/media/types';

const TOKEN = 'fixture-token';
const BASE = 'https://emby.test';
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
        mediaSourceId: 'source-1',
        container: 'mkv',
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

describe('Emby client', () => {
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

        const client = new EmbyClient({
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
        expect(calls.some(url => url.includes('/emby/System/Info'))).toBe(true);
        const header = (vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;
        expect(header['X-Emby-Token']).toBe(TOKEN);
    });

    it('maps libraries and normalizes items and streams', () => {
        expect(normalizeEmbyItem({
            Id: 'episode-1',
            Name: 'Pilot',
            Type: 'Episode',
            SeriesName: 'Show',
            ParentIndexNumber: 2,
            IndexNumber: 3,
            ProductionYear: 2024,
            RunTimeTicks: 18_000_000_000,
            Genres: ['Drama', 'Comedy'],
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
            genres: ['Drama', 'Comedy'],
        });

        expect(normalizeEmbyStream({ Index: 2, Type: 'Subtitle', Codec: 'subrip', IsDefault: true })).toMatchObject({
            id: 2,
            index: 2,
            type: 'subtitle',
            burnable: true,
        });
        expect(normalizeEmbyStream({ Index: 3, Type: 'Video', Codec: 'hevc' }).burnable).toBe(false);

        const full = normalizeEmbyDetail(
            {
                Id: 'movie-1',
                Name: 'Fixture Movie',
                Type: 'Movie',
                RunTimeTicks: 72_000_000_000,
                MediaSources: [
                    {
                        Id: 'source-1',
                        Container: 'mkv',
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
        expect(full.container).toBe('mkv');
        expect(full.durationMs).toBe(7_200_000);
        expect(full.streams).toHaveLength(2);
    });

    it('reports unauthorized responses with a redacted typed error', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
        const client = new EmbyClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        await expect(client.validate()).rejects.toMatchObject({
            name: 'EmbyError',
            code: 'UNAUTHORIZED',
        } satisfies Partial<EmbyError>);
    });
});

describe('Emby provider', () => {
    it('builds a proxied HLS URL without the token and strips seek ticks from segments', async () => {
        const provider = new EmbyProvider({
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
        expect(url.searchParams.get('VideoBitRate')).toBe('8000000');
        expect(url.searchParams.get('AudioCodec')).toBe('copy');
        expect(url.searchParams.get('AllowAudioStreamCopy')).toBe('true');
        expect(url.searchParams.get('MaxAudioChannels')).toBe('2');
        expect(url.searchParams.get('SubtitleStreamIndex')).toBe('2');
        expect(url.searchParams.get('SubtitleMethod')).toBe('Encode');
        expect(url.searchParams.get('MediaSourceId')).toBe('source-1');
        expect(url.searchParams.get('AudioStreamIndex')).toBe('1');

        const resumedDirect = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 1800,
            sessionId: randomUUID(),
        });
        const resumedUrl = new URL(resumedDirect.url);
        expect(resumedUrl.searchParams.has('Static')).toBe(false);
        expect(resumedUrl.searchParams.get('AudioStreamIndex')).toBe('1');
        expect(resumedUrl.searchParams.get('StartTimeTicks')).toBe('18000000000');
        expect(resumedDirect.inputOptions).toEqual([]);

        const localDirect = await provider.preparePlayback({
            item: { ...detail(), mediaPath: process.execPath },
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 321,
            sessionId: randomUUID(),
        });
        expect(new URL(localDirect.url).pathname).toContain('/Videos/movie-1/stream.mkv');
        expect(new URL(localDirect.url).searchParams.get('AudioStreamIndex')).toBe('1');
        expect(new URL(localDirect.url).searchParams.get('AudioCodec')).toBe('copy');
        expect(new URL(localDirect.url).searchParams.get('StartTimeTicks')).toBe('3210000000');
        expect(localDirect.inputOptions).toEqual([]);

        const subtitleKeepsServerEncode = await provider.preparePlayback({
            item: { ...detail(), mediaPath: process.execPath },
            quality: '1080p-8',
            subtitleStreamIndex: 2,
            offsetSeconds: 0,
            sessionId: randomUUID(),
        });
        expect(new URL(subtitleKeepsServerEncode.url).pathname).toContain('/master.m3u8');
        const direct = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: randomUUID(),
        });
        expect(direct.inputOptions).toEqual([]);
        const directUrl = new URL(direct.url);
        expect(directUrl.pathname).toContain('/Videos/movie-1/stream.mkv');
        expect(directUrl.searchParams.has('Static')).toBe(false);
        expect(directUrl.searchParams.get('VideoCodec')).toBe('copy');
        expect(directUrl.searchParams.get('AudioCodec')).toBe('copy');
        expect(directUrl.searchParams.get('AudioCodec')).toBe('copy');

        const fetchMock = vi.fn(async (_input: string | URL, _init?: RequestInit) => new Response('', { status: 204 }));
        vi.stubGlobal('fetch', fetchMock);
        await prepared.stop();
        const stopUrl = String(fetchMock.mock.calls[0]?.[0]);
        expect(stopUrl).toContain('/Videos/ActiveEncodings');
        expect(stopUrl).toContain('DeviceId=device-1');
        const stopHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
        expect(stopHeaders['X-Emby-Token']).toBe(TOKEN);
        expect(stopUrl).not.toContain(TOKEN);
        await provider.shutdown();
    });

    it('preserves the server default when no English movie audio exists', async () => {
        const provider = new EmbyProvider({ baseUrl: BASE, token: TOKEN, clientIdentifier: 'device-1' });
        const noEnglish = { ...detail(), mediaPath: process.execPath,
            streams: detail().streams.map(stream => stream.type === 'audio'
                ? { ...stream, language: 'deu', default: true } : stream) };
        const prepared = await provider.preparePlayback({ item: noEnglish, quality: '1080p-8',
            subtitleStreamIndex: null, offsetSeconds: 0, sessionId: randomUUID() });
        const url = new URL(prepared.url);
        expect(url.pathname).toContain('/Videos/movie-1/stream');
        expect(url.searchParams.has('AudioStreamIndex')).toBe(false);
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
        await fetch(`${proxyBase}/Videos/movie/stream?StartTimeTicks=600000000`);

        expect(requests[0]).toContain('StartTimeTicks=600000000');
        expect(requests[1]).not.toContain('StartTimeTicks');
        // Static Direct Stream must retain the initial resume/seek offset.
        expect(requests[2]).toContain('StartTimeTicks=600000000');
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
        const upstreamUrl = `http://127.0.0.1:${address.port}/emby`;

        const proxy = new AuthProxy(upstreamUrl, { Authorization: 'test' }, 'Test');
        const proxyBase = await proxy.start();
        await fetch(`${proxyBase}/Videos/movie/0.ts`);

        expect(requests[0]).toBe('/emby/Videos/movie/0.ts');
        await proxy.stop();
    });
});
