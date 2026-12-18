import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
    EmbyClient,
    EmbyError,
    normalizeEmbyBaseUrl,
    normalizeEmbyDetail,
    normalizeEmbyItem,
    normalizeEmbyStream,
} from '../../src/modules/emby/client';
import { EmbyProvider } from '../../src/modules/media/providers/emby';
import type { MediaItemDetail } from '../../src/modules/media/types';

const TOKEN = 'emby-fixture-token';
const BASE = 'https://emby.test';
const USER = 'emby-user-1';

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
        summary: 'A fixture movie.',
        genres: ['Science Fiction', 'Drama'],
        mediaSourceId: 'source-1',
        partId: null,
        showItemId: null,
        seasonItemId: null,
        intro: null,
        streams: [
            {
                id: 0,
                index: 0,
                type: 'video',
                codec: 'hevc',
                language: null,
                displayTitle: null,
                default: true,
                forced: false,
                burnable: false,
            },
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
                default: false,
                forced: true,
                burnable: true,
            },
        ],
    };
}

function validationFetch(input: string | URL, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (url.includes('/System/Info')) {
        return Promise.resolve(jsonResponse({
            ServerName: 'Home Emby',
            Version: '4.8.0.0',
            Id: 'emby-server-1',
        }));
    }
    if (url.includes('/Users')) {
        return Promise.resolve(jsonResponse([
            { Id: 'guest', Name: 'Guest', Policy: { IsAdministrator: false } },
            { Id: USER, Name: 'Owner', Policy: { IsAdministrator: true } },
        ]));
    }
    void init;
    return Promise.resolve(jsonResponse({}, 404));
}

const providers: EmbyProvider[] = [];

afterEach(async () => {
    await Promise.all(providers.splice(0).map(provider => provider.shutdown()));
    vi.unstubAllGlobals();
});

describe('normalizeEmbyBaseUrl', () => {
    it.each([
        ['https://emby.test', 'https://emby.test/emby'],
        ['https://emby.test/', 'https://emby.test/emby'],
        ['https://emby.test/emby', 'https://emby.test/emby'],
        ['https://emby.test/emby/', 'https://emby.test/emby'],
        ['https://emby.test/media', 'https://emby.test/media/emby'],
        ['https://emby.test:8920/prefix/', 'https://emby.test:8920/prefix/emby'],
    ])('normalizes %s to %s', (input, expected) => {
        expect(normalizeEmbyBaseUrl(input)).toBe(expected);
    });

    it('rejects invalid URLs and credentials', () => {
        expect(() => normalizeEmbyBaseUrl('')).toThrow(EmbyError);
        expect(() => normalizeEmbyBaseUrl('ftp://emby.test')).toThrow(EmbyError);
        expect(() => normalizeEmbyBaseUrl('https://user:pass@emby.test')).toThrow(EmbyError);
        expect(() => normalizeEmbyBaseUrl('https://emby.test/?token=secret')).toThrow(EmbyError);
    });
});

describe('Emby client', () => {
    it('validates with the token in headers, never in the URL', async () => {
        const calls: Array<{ url: URL; init?: RequestInit }> = [];
        const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
            calls.push({ url: new URL(String(input)), init });
            return validationFetch(input, init);
        });
        vi.stubGlobal('fetch', fetchMock);

        const client = new EmbyClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        const info = await client.validate();

        expect(client.baseUrl).toBe('https://emby.test/emby');
        expect(info).toEqual({
            name: 'Home Emby',
            version: '4.8.0.0',
            serverId: 'emby-server-1',
            userId: USER,
            userName: 'Owner',
        });
        expect(client.userId).toBe(USER);
        expect(calls.some(call => call.url.pathname === '/emby/System/Info')).toBe(true);
        expect(calls.some(call => call.url.pathname === '/emby/Users')).toBe(true);
        for (const call of calls) {
            expect(call.url.toString()).not.toContain(TOKEN);
            const headers = new Headers(call.init?.headers);
            expect(headers.get('X-Emby-Token')).toBe(TOKEN);
            expect(headers.get('Authorization')).toBe(`MediaBrowser Token="${TOKEN}"`);
        }
    });

    it('maps unauthorized responses to a redacted typed error', async () => {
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

    it('lists libraries from Library/MediaFolders', async () => {
        const fetchMock = vi.fn(async () => jsonResponse({
            Items: [
                { Id: 'lib-movies', Name: 'Movies', CollectionType: 'movies' },
                { Id: 'lib-shows', Name: 'TV Shows', CollectionType: 'tvshows' },
                { Id: 'lib-music', Name: 'Music', CollectionType: 'music' },
            ],
        }));
        vi.stubGlobal('fetch', fetchMock);
        const client = new EmbyClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });

        const libraries = await client.getLibraries();

        expect(libraries).toEqual([
            { id: 'lib-movies', title: 'Movies', type: 'movie' },
            { id: 'lib-shows', title: 'TV Shows', type: 'show' },
            { id: 'lib-music', title: 'Music', type: 'artist' },
        ]);
        const [input, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
        expect(new URL(String(input)).pathname).toBe('/emby/Library/MediaFolders');
        expect(String(input)).not.toContain(TOKEN);
        expect(new Headers(init.headers).get('X-Emby-Token')).toBe(TOKEN);
    });

    it('pages library items and searches with genre fields', async () => {
        const calls: URL[] = [];
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = new URL(String(input));
            calls.push(url);
            if (url.pathname === '/emby/System/Info') {
                return jsonResponse({ ServerName: 'Home Emby', Version: '4.8.0.0', Id: 'emby-server-1' });
            }
            if (url.pathname === '/emby/Users') {
                return jsonResponse([{ Id: USER, Name: 'Owner', Policy: { IsAdministrator: true } }]);
            }
            if (url.pathname === '/emby/Items' && !url.searchParams.has('searchTerm')) {
                return jsonResponse({
                    Items: [
                        {
                            Id: 'movie-1',
                            Name: 'Fixture Movie',
                            Type: 'Movie',
                            Genres: ['Science Fiction', 'Drama'],
                            ProductionYear: 2024,
                            RunTimeTicks: 72_000_000_000,
                            Overview: 'A fixture movie.',
                        },
                    ],
                    TotalRecordCount: 42,
                });
            }
            if (url.pathname === '/emby/Items' && url.searchParams.has('searchTerm')) {
                return jsonResponse({
                    Items: [
                        {
                            Id: 'movie-1',
                            Name: 'Fixture Movie',
                            Type: 'Movie',
                            Genres: ['Drama'],
                        },
                        {
                            Id: 'episode-1',
                            Name: 'Pilot',
                            Type: 'Episode',
                            SeriesName: 'Fixture Show',
                            ParentIndexNumber: 1,
                            IndexNumber: 1,
                            Genres: ['Mystery'],
                        },
                    ],
                });
            }
            return jsonResponse({}, 404);
        }));

        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        providers.push(provider);
        await provider.validate();

        const page = await provider.getLibraryItems('lib-movies', 20, 2);
        expect(page.total).toBe(42);
        expect(page.items[0]).toEqual({
            itemId: 'movie-1',
            libraryKey: 'lib-movies',
            type: 'movie',
            title: 'Fixture Movie',
            showTitle: null,
            seasonNumber: null,
            episodeNumber: null,
            year: 2024,
            durationMs: 7_200_000,
            summary: 'A fixture movie.',
            genres: ['Science Fiction', 'Drama'],
        });

        const itemsUrl = calls.find(url => url.pathname === '/emby/Items' && !url.searchParams.has('searchTerm'));
        expect(itemsUrl?.searchParams.get('parentId')).toBe('lib-movies');
        expect(itemsUrl?.searchParams.get('recursive')).toBe('true');
        expect(itemsUrl?.searchParams.get('includeItemTypes')).toBe('Movie,Series');
        expect(itemsUrl?.searchParams.get('startIndex')).toBe('20');
        expect(itemsUrl?.searchParams.get('limit')).toBe('2');
        expect(itemsUrl?.searchParams.get('fields')).toContain('Genres');
        expect(itemsUrl?.searchParams.get('userId')).toBe(USER);
        expect(itemsUrl?.toString()).not.toContain(TOKEN);

        const results = await provider.search('fixture', ['lib-movies']);
        expect(results.map(result => result.itemId)).toEqual(['movie-1', 'episode-1']);
        expect(results[0]?.genres).toEqual(['Drama']);
        expect(results[1]?.type).toBe('episode');
        expect(results[1]?.seasonNumber).toBe(1);
        expect(results[1]?.episodeNumber).toBe(1);
        expect(results[1]?.genres).toEqual(['Mystery']);

        const searchUrl = calls.find(url => url.pathname === '/emby/Items' && url.searchParams.has('searchTerm'));
        expect(searchUrl?.searchParams.get('searchTerm')).toBe('fixture');
        expect(searchUrl?.searchParams.get('parentId')).toBe('lib-movies');
        expect(searchUrl?.searchParams.get('includeItemTypes')).toBe('Movie,Series,Episode');
        expect(searchUrl?.searchParams.get('limit')).toBe('50');

        const client = new EmbyClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        await expect(client.search('   ')).resolves.toEqual([]);
        await expect(client.search('fixture', [])).resolves.toEqual([]);
    });

    it('maps seasons, episodes, and item detail with streams', async () => {
        const calls: URL[] = [];
        const itemDetail = {
            Id: 'movie-1',
            Name: 'Fixture Movie',
            Type: 'Movie',
            Genres: ['Drama', 'Science Fiction'],
            ProductionYear: 2024,
            RunTimeTicks: 72_000_000_000,
            MediaSources: [
                {
                    Id: 'source-1',
                    RunTimeTicks: 72_000_000_000,
                    MediaStreams: [
                        { Index: 0, Type: 'Video', Codec: 'hevc' },
                        {
                            Index: 1,
                            Type: 'Audio',
                            Codec: 'aac',
                            Language: 'eng',
                            DisplayTitle: 'AAC 5.1',
                            IsDefault: true,
                        },
                        {
                            Index: 2,
                            Type: 'Subtitle',
                            Codec: 'subrip',
                            Language: 'eng',
                            DisplayTitle: 'English',
                            IsForced: true,
                        },
                    ],
                },
            ],
        };
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = new URL(String(input));
            calls.push(url);
            if (url.pathname === '/emby/System/Info') {
                return jsonResponse({ ServerName: 'Home Emby', Version: '4.8.0.0', Id: 'emby-server-1' });
            }
            if (url.pathname === '/emby/Users') {
                return jsonResponse([{ Id: USER, Name: 'Owner', Policy: { IsAdministrator: true } }]);
            }
            if (url.pathname === '/emby/Shows/show-1/Seasons') {
                return jsonResponse({
                    Items: [
                        { Id: 'season-1', Name: 'Season 1', Type: 'Season', SeriesName: 'Fixture Show', IndexNumber: 1 },
                    ],
                });
            }
            if (url.pathname === '/emby/Items' && url.searchParams.get('parentId') === 'season-1') {
                return jsonResponse({
                    Items: [
                        {
                            Id: 'episode-1',
                            Name: 'Pilot',
                            Type: 'Episode',
                            SeriesName: 'Fixture Show',
                            ParentIndexNumber: 1,
                            IndexNumber: 1,
                        },
                    ],
                });
            }
            if (url.pathname === '/emby/Shows/show-1/Episodes') {
                return jsonResponse({
                    Items: [
                        {
                            Id: 'episode-1',
                            Name: 'Pilot',
                            Type: 'Episode',
                            SeriesName: 'Fixture Show',
                            ParentIndexNumber: 1,
                            IndexNumber: 1,
                        },
                    ],
                });
            }
            if (url.pathname === `/emby/Users/${USER}/Items/movie-1`) {
                return jsonResponse(itemDetail);
            }
            return jsonResponse({}, 404);
        }));

        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        providers.push(provider);
        await provider.validate();

        const seasons = await provider.getSeasons('show-1');
        expect(seasons[0]).toMatchObject({
            itemId: 'season-1',
            type: 'season',
            showTitle: 'Fixture Show',
            seasonNumber: 1,
        });

        const episodes = await provider.getEpisodes('season-1');
        expect(episodes[0]).toMatchObject({
            itemId: 'episode-1',
            type: 'episode',
            seasonNumber: 1,
            episodeNumber: 1,
        });

        const allEpisodes = await provider.getAllEpisodes('show-1');
        expect(allEpisodes).toHaveLength(1);

        const full = await provider.getItem('movie-1');
        expect(full).toMatchObject({
            itemId: 'movie-1',
            libraryKey: '',
            type: 'movie',
            title: 'Fixture Movie',
            year: 2024,
            durationMs: 7_200_000,
            mediaSourceId: 'source-1',
            partId: null,
            showItemId: null,
            seasonItemId: null,
            intro: null,
        });
        expect(full.mediaSourceId).toBe('source-1');
        expect(full.genres).toEqual(['Drama', 'Science Fiction']);
        expect(full.streams).toHaveLength(3);
        expect(full.streams[0]).toMatchObject({ id: 0, index: 0, type: 'video', burnable: false });
        expect(full.streams[1]).toMatchObject({
            id: 1,
            index: 1,
            type: 'audio',
            codec: 'aac',
            language: 'eng',
            displayTitle: 'AAC 5.1',
            default: true,
            burnable: false,
        });
        expect(full.streams[2]).toMatchObject({
            id: 2,
            index: 2,
            type: 'subtitle',
            codec: 'subrip',
            language: 'eng',
            displayTitle: 'English',
            forced: true,
            burnable: true,
        });

        const detailUrl = calls.find(url => url.pathname === `/emby/Users/${USER}/Items/movie-1`);
        expect(detailUrl?.searchParams.get('fields')).toContain('MediaSources');
        expect(detailUrl?.searchParams.get('fields')).toContain('MediaStreams');
        expect(detailUrl?.searchParams.get('fields')).toContain('Genres');
        expect(detailUrl?.toString()).not.toContain(TOKEN);
    });

    it('normalizes items and streams directly', () => {
        expect(normalizeEmbyItem({
            Id: 'episode-1',
            Name: 'Pilot',
            Type: 'Episode',
            SeriesName: 'Show',
            ParentIndexNumber: 2,
            IndexNumber: 3,
            Genres: ['Drama'],
        }, 'shows')).toMatchObject({
            itemId: 'episode-1',
            libraryKey: 'shows',
            type: 'episode',
            seasonNumber: 2,
            episodeNumber: 3,
            genres: ['Drama'],
        });

        expect(normalizeEmbyStream({ Index: 2, Type: 'Subtitle', Codec: 'subrip', IsDefault: true })).toMatchObject({
            id: 2,
            index: 2,
            type: 'subtitle',
            burnable: true,
        });
        expect(normalizeEmbyStream({ Index: 3, Type: 'Video', Codec: 'hevc' }).burnable).toBe(false);

        const full = normalizeEmbyDetail({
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
        }, 'movies');
        expect(full.mediaSourceId).toBe('source-1');
        expect(full.durationMs).toBe(7_200_000);
        expect(full.genres).toEqual(['Science Fiction', 'Drama']);
        expect(full.streams).toHaveLength(2);
    });

    it('fetches thumbnails server-side with token headers and no token in the URL', async () => {
        const fetchMock = vi.fn(async () => new Response(Buffer.from([1, 2, 3]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
        }));
        vi.stubGlobal('fetch', fetchMock);
        const client = new EmbyClient({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });

        const thumbnail = await client.fetchThumbnail('movie-1', 320, 180);

        expect(thumbnail.contentType).toBe('image/png');
        expect(thumbnail.body.equals(Buffer.from([1, 2, 3]))).toBe(true);
        const [input, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
        const url = new URL(String(input));
        expect(url.pathname).toBe('/emby/Items/movie-1/Images/Primary');
        expect(url.searchParams.get('maxWidth')).toBe('320');
        expect(url.searchParams.get('maxHeight')).toBe('180');
        expect(url.searchParams.get('quality')).toBe('90');
        expect(url.toString()).not.toContain(TOKEN);
        const headers = new Headers(init.headers);
        expect(headers.get('X-Emby-Token')).toBe(TOKEN);
        expect(headers.get('Authorization')).toBe(`MediaBrowser Token="${TOKEN}"`);
    });
});

describe('Emby provider playback', () => {
    it('builds a proxied HLS URL for quality, subtitles, and offset', async () => {
        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        providers.push(provider);

        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: 2,
            offsetSeconds: 60,
            sessionId: 'session-1',
        });

        const url = new URL(prepared.url);
        expect(url.hostname).toBe('127.0.0.1');
        expect(prepared.url).not.toContain(TOKEN);
        expect(url.pathname).toBe('/Videos/movie-1/master.m3u8');
        expect(url.searchParams.get('MediaSourceId')).toBe('source-1');
        expect(url.searchParams.get('PlaySessionId')).toBe('session-1');
        expect(url.searchParams.get('DeviceId')).toBe('device-1');
        expect(url.searchParams.get('VideoCodec')).toBe('h264');
        expect(url.searchParams.get('AudioCodec')).toBe('aac');
        expect(url.searchParams.get('VideoBitrate')).toBe('8000000');
        expect(url.searchParams.get('AudioBitrate')).toBe('192000');
        expect(url.searchParams.get('MaxWidth')).toBe('1920');
        expect(url.searchParams.get('MaxHeight')).toBe('1080');
        expect(url.searchParams.get('TranscodingMaxAudioChannels')).toBe('2');
        expect(url.searchParams.get('SegmentContainer')).toBe('ts');
        expect(url.searchParams.get('MinSegments')).toBe('1');
        expect(url.searchParams.get('BreakOnNonKeyFrames')).toBe('True');
        expect(url.searchParams.get('SubtitleStreamIndex')).toBe('2');
        expect(url.searchParams.get('SubtitleMethod')).toBe('Encode');
        expect(url.searchParams.get('AudioStreamIndex')).toBe('1');
        expect(url.searchParams.get('StartTimeTicks')).toBe('600000000');

        const lower = await provider.preparePlayback({
            item: { ...detail(), mediaSourceId: null },
            quality: '720p-4',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: 'session-2',
        });
        const lowerUrl = new URL(lower.url);
        expect(lowerUrl.searchParams.get('MediaSourceId')).toBe('movie-1');
        expect(lowerUrl.searchParams.get('VideoBitrate')).toBe('4000000');
        expect(lowerUrl.searchParams.get('MaxWidth')).toBe('1280');
        expect(lowerUrl.searchParams.get('MaxHeight')).toBe('720');
        expect(lowerUrl.searchParams.has('SubtitleStreamIndex')).toBe(false);
        expect(lowerUrl.searchParams.has('SubtitleMethod')).toBe(false);
        expect(lowerUrl.searchParams.has('StartTimeTicks')).toBe(false);
        expect(lowerUrl.searchParams.get('AudioStreamIndex')).toBe('1');
    });

    it('stops the active encoding best-effort and shuts down cleanly', async () => {
        const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
        vi.stubGlobal('fetch', fetchMock);
        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
        });
        providers.push(provider);

        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 10,
            sessionId: randomUUID(),
        });
        const sessionId = new URL(prepared.url).searchParams.get('PlaySessionId');
        expect(sessionId).toBeTruthy();
        await prepared.stop();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [input, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
        const stopUrl = new URL(String(input));
        expect(stopUrl.origin).toBe('https://emby.test');
        expect(stopUrl.pathname).toBe('/emby/Videos/ActiveEncodings');
        expect(stopUrl.searchParams.get('deviceId')).toBe('device-1');
        expect(stopUrl.searchParams.get('playSessionId')).toBe(sessionId);
        expect(stopUrl.toString()).not.toContain(TOKEN);
        expect(init.method).toBe('DELETE');
        const headers = new Headers(init.headers);
        expect(headers.get('X-Emby-Token')).toBe(TOKEN);
        expect(headers.get('Authorization')).toBe(`MediaBrowser Token="${TOKEN}"`);

        vi.stubGlobal('fetch', vi.fn(async () => {
            throw new Error('network down');
        }));
        await expect(prepared.stop()).resolves.toBeUndefined();

        await expect(provider.shutdown()).resolves.toBeUndefined();
        await expect(provider.shutdown()).resolves.toBeUndefined();
    });

    it('direct plays a static stream URL with seek input options and no encoding stop', async () => {
        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
            directPlay: true,
        });
        providers.push(provider);
        const item = detail();
        item.streams = [
            item.streams[0]!,
            {
                ...item.streams[1]!,
                language: 'jpn',
                displayTitle: 'Japanese 5.1',
            },
            item.streams[2]!,
            {
                id: 6,
                index: 6,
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
        expect(url.pathname).toBe('/Videos/movie-1/stream');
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
    });

    it('omits the seek and audio ordinal for the first audio stream at zero offset', async () => {
        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
            directPlay: true,
        });
        providers.push(provider);
        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: 'session-direct-zero',
        });

        expect(prepared.inputOptions).toEqual(['-reconnect_at_eof', '0']);
        expect(prepared.audioStreamIndex).toBeNull();
        expect(new URL(prepared.url).pathname).toBe('/Videos/movie-1/stream');
    });

    it('falls back to HLS when subtitles are requested with directPlay enabled', async () => {
        const provider = new EmbyProvider({
            baseUrl: BASE,
            token: TOKEN,
            clientIdentifier: 'device-1',
            directPlay: true,
        });
        providers.push(provider);
        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: 2,
            offsetSeconds: 60,
            sessionId: 'session-subtitle',
        });

        const url = new URL(prepared.url);
        expect(url.pathname).toBe('/Videos/movie-1/master.m3u8');
        expect(url.searchParams.get('VideoCodec')).toBe('h264');
        expect(url.searchParams.get('AudioCodec')).toBe('aac');
        expect(url.searchParams.get('StartTimeTicks')).toBe('600000000');
        expect(url.searchParams.get('SubtitleStreamIndex')).toBe('2');
        expect(url.searchParams.get('SubtitleMethod')).toBe('Encode');
        expect(prepared.inputOptions).toBeUndefined();
        expect(prepared.audioStreamIndex).toBeUndefined();
    });
});
