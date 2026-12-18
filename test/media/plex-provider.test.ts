import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlexProvider } from '../../src/modules/media/providers/plex';
import type { MediaItemDetail } from '../../src/modules/media/types';

function detail(): MediaItemDetail {
    return {
        itemId: '11235',
        libraryKey: '2',
        type: 'episode',
        title: 'Fixture Episode',
        showTitle: 'Fixture Show',
        seasonNumber: 1,
        episodeNumber: 3,
        year: 2024,
        durationMs: 2_655_392,
        summary: null,
        genres: ['Science Fiction', 'Drama'],
        mediaSourceId: '274479',
        partId: '363332',
        showItemId: '11230',
        seasonItemId: '11231',
        intro: null,
        streams: [
            {
                id: 100,
                index: 1,
                type: 'audio',
                codec: 'aac',
                language: 'English',
                displayTitle: 'English',
                default: true,
                forced: false,
                burnable: false
            },
            {
                id: 1730614,
                index: 2,
                type: 'subtitle',
                codec: 'ass',
                language: 'English',
                displayTitle: 'English',
                default: false,
                forced: false,
                burnable: true
            },
            {
                id: 1730625,
                index: 13,
                type: 'subtitle',
                codec: 'ass',
                language: 'Deutsch',
                displayTitle: 'Deutsch',
                default: false,
                forced: false,
                burnable: true
            }
        ]
    };
}

const servers: ReturnType<typeof createServer>[] = [];
const providers: PlexProvider[] = [];

async function startRecordingServer(): Promise<{
    baseUrl: string;
    requests: Array<{ method: string; url: string }>;
}> {
    const requests: Array<{ method: string; url: string }> = [];
    const server = createServer((req, res) => {
        requests.push({ method: req.method ?? 'GET', url: req.url ?? '' });
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test address');
    return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

afterEach(async () => {
    await Promise.all(providers.splice(0).map(provider => provider.shutdown()));
    await Promise.all(
        servers.splice(0).map(
            server => new Promise<void>(resolve => server.close(() => resolve()))
        )
    );
    vi.unstubAllGlobals();
});

describe('PlexProvider genre mapping', () => {
    it('maps Plex Genre tags onto provider items', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({
            MediaContainer: {
                size: 1,
                totalSize: 1,
                Metadata: [
                    {
                        ratingKey: '1001',
                        type: 'movie',
                        title: 'Fixture Movie',
                        summary: 'A fixture.',
                        Genre: [{ tag: 'Drama' }, { tag: 'Science Fiction' }],
                    },
                ],
            },
        }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
        vi.stubGlobal('fetch', fetchMock);

        const provider = new PlexProvider({
            baseUrl: 'http://plex.test:32400',
            token: 'fixture-token',
            clientIdentifier: 'fixture-client',
        });
        providers.push(provider);
        const page = await provider.getLibraryItems('10', 0, 1);

        expect(page.items[0]?.genres).toEqual(['Drama', 'Science Fiction']);
        const requestUrl = String(fetchMock.mock.calls[0]?.[0]);
        expect(requestUrl).toContain('includeFields=Genre');
        expect(requestUrl).not.toContain('fixture-token');
    });
});

describe('PlexProvider subtitle selection', () => {
    it('persists the global stream id before building the transcode URL', async () => {
        const requests: string[] = [];
        const server = createServer((req, res) => {
            requests.push(req.url ?? '');
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        servers.push(server);
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test address');

        const provider = new PlexProvider({
            baseUrl: `http://127.0.0.1:${address.port}`,
            token: 'fixture-token',
            clientIdentifier: 'fixture-client'
        });
        providers.push(provider);

        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: 13,
            offsetSeconds: 10,
            sessionId: 'session-1'
        });

        expect(requests).toHaveLength(2);
        const selection = new URL(requests[0] ?? "", `http://127.0.0.1:${address.port}`);
        expect(selection.pathname).toBe('/library/parts/363332');
        expect(selection.searchParams.get('subtitleStreamID')).toBe('1730625');
        expect(selection.searchParams.has('audioStreamID')).toBe(false);

        const decision = new URL(requests[1] ?? "", `http://127.0.0.1:${address.port}`);
        expect(decision.pathname).toBe('/video/:/transcode/universal/decision');
        expect(decision.searchParams.get('subtitleStreamID')).toBe('1730625');
        expect(decision.searchParams.get('audioStreamID')).toBe('100');
        expect(decision.searchParams.get('session')).toBe('session-1');
        expect(decision.searchParams.get('subtitles')).toBe('burn');

        const url = new URL(prepared.url);
        expect(url.pathname).toBe('/video/:/transcode/universal/start.mkv');
        expect(url.searchParams.get('subtitles')).toBe('burn');
        expect(url.searchParams.get('subtitleStreamID')).toBe('1730625');
        expect(url.searchParams.get('audioStreamID')).toBe('100');
        expect(url.searchParams.get('subtitleSize')).toBe('100');
    });

    it('persists off and requests no subtitles', async () => {
        const requests: string[] = [];
        const server = createServer((req, res) => {
            requests.push(req.url ?? '');
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        servers.push(server);
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test address');

        const provider = new PlexProvider({
            baseUrl: `http://127.0.0.1:${address.port}`,
            token: 'fixture-token',
            clientIdentifier: 'fixture-client'
        });
        providers.push(provider);

        const prepared = await provider.preparePlayback({
            item: detail(),
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: 'session-2'
        });

        expect(requests).toHaveLength(2);
        const selection = new URL(requests[0] ?? "", `http://127.0.0.1:${address.port}`);
        expect(selection.searchParams.get('subtitleStreamID')).toBe('0');

        const decision = new URL(requests[1] ?? "", `http://127.0.0.1:${address.port}`);
        expect(decision.pathname).toBe('/video/:/transcode/universal/decision');
        expect(decision.searchParams.get('subtitleStreamID')).toBe('0');
        expect(decision.searchParams.get('subtitles')).toBe('none');

        const url = new URL(prepared.url);
        expect(url.pathname).toBe('/video/:/transcode/universal/start.mkv');
        expect(url.searchParams.get('subtitles')).toBe('none');
        expect(url.searchParams.get('subtitleStreamID')).toBe('0');
        expect(url.searchParams.has('subtitleSize')).toBe(false);
        expect(url.searchParams.get('audioStreamID')).toBe('100');
    });

    it('requests the global stream id for a preferred English audio track', async () => {
        const requests: string[] = [];
        const server = createServer((req, res) => {
            requests.push(req.url ?? '');
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        servers.push(server);
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test address');

        const provider = new PlexProvider({
            baseUrl: `http://127.0.0.1:${address.port}`,
            token: 'fixture-token',
            clientIdentifier: 'fixture-client'
        });
        providers.push(provider);

        const item = detail();
        item.streams = [
            {
                id: 200,
                index: 1,
                type: 'audio',
                codec: 'ac3',
                language: 'jpn',
                displayTitle: 'Japanese 5.1',
                default: true,
                forced: false,
                burnable: false
            },
            {
                id: 201,
                index: 2,
                type: 'audio',
                codec: 'aac',
                language: 'eng',
                displayTitle: 'English 2.0',
                default: false,
                forced: false,
                burnable: false
            },
            {
                id: 1730614,
                index: 3,
                type: 'subtitle',
                codec: 'ass',
                language: 'English',
                displayTitle: 'English',
                default: true,
                forced: false,
                burnable: true
            }
        ];

        const prepared = await provider.preparePlayback({
            item,
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 0,
            sessionId: 'session-3'
        });

        const selection = new URL(requests[0] ?? '', `http://127.0.0.1:${address.port}`);
        expect(selection.pathname).toBe('/library/parts/363332');
        expect(selection.searchParams.has('audioStreamID')).toBe(false);
        const url = new URL(prepared.url);
        expect(url.searchParams.get('audioStreamID')).toBe('201');
    });
});

describe('PlexProvider direct play', () => {
    it('carries the primary part key on item details', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            MediaContainer: {
                librarySectionID: '2',
                Metadata: [
                    {
                        ratingKey: '11235',
                        type: 'episode',
                        title: 'Fixture Episode',
                        grandparentTitle: 'Fixture Show',
                        parentIndex: 1,
                        index: 3,
                        Media: [
                            {
                                id: 274479,
                                Part: [
                                    {
                                        id: 363332,
                                        key: '/library/parts/363332/1700000000/file.mkv',
                                        Stream: [],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        })));

        const provider = new PlexProvider({
            baseUrl: 'http://plex.test:32400',
            token: 'fixture-token',
            clientIdentifier: 'fixture-client',
        });
        providers.push(provider);
        const item = await provider.getItem('11235');
        expect(item.partKey).toBe('/library/parts/363332/1700000000/file.mkv');
    });

    it('returns the proxied part URL with seek options and no stream requests', async () => {
        const { baseUrl, requests } = await startRecordingServer();
        const provider = new PlexProvider({
            baseUrl,
            token: 'fixture-token',
            clientIdentifier: 'fixture-client',
            directPlay: true,
        });
        providers.push(provider);

        const item = {
            ...detail(),
            partKey: '/library/parts/3001/1700000000/file.mkv',
        };
        item.streams = [
            {
                id: 200,
                index: 1,
                type: 'audio',
                codec: 'ac3',
                language: 'jpn',
                displayTitle: 'Japanese 5.1',
                default: true,
                forced: false,
                burnable: false,
            },
            {
                id: 201,
                index: 2,
                type: 'audio',
                codec: 'aac',
                language: 'eng',
                displayTitle: 'English 2.0',
                default: false,
                forced: false,
                burnable: false,
            },
            {
                id: 1730614,
                index: 3,
                type: 'subtitle',
                codec: 'ass',
                language: 'English',
                displayTitle: 'English',
                default: false,
                forced: false,
                burnable: true,
            },
        ];

        const prepared = await provider.preparePlayback({
            item,
            quality: '1080p-8',
            subtitleStreamIndex: null,
            offsetSeconds: 10,
            sessionId: 'session-direct',
        });

        const url = new URL(prepared.url);
        expect(url.hostname).toBe('127.0.0.1');
        expect(url.pathname).toBe('/library/parts/3001/1700000000/file.mkv');
        expect(prepared.url).not.toContain('fixture-token');
        expect(requests).toHaveLength(0);
        expect(prepared.inputOptions).toEqual([
            '-ss',
            '10.000',
            '-reconnect_at_eof',
            '0',
        ]);
        expect(prepared.audioStreamIndex).toBe(1);
        await prepared.stop();
        expect(requests).toHaveLength(0);
    });

    it('falls back to transcode when the part key is missing or invalid', async () => {
        for (const partKey of [
            null,
            'library/parts/3001/1700000000/file.mkv',
            'https://plex.test/library/parts/3001/1700000000/file.mkv',
            '//plex.test/library/parts/3001/1700000000/file.mkv',
        ]) {
            const { baseUrl, requests } = await startRecordingServer();
            const provider = new PlexProvider({
                baseUrl,
                token: 'fixture-token',
                clientIdentifier: 'fixture-client',
                directPlay: true,
            });
            providers.push(provider);

            const prepared = await provider.preparePlayback({
                item: { ...detail(), partKey },
                quality: '1080p-8',
                subtitleStreamIndex: null,
                offsetSeconds: 0,
                sessionId: 'session-fallback',
            });

            expect(new URL(prepared.url).pathname).toBe(
                '/video/:/transcode/universal/start.mkv'
            );
            expect(requests).toHaveLength(2);
            expect(requests[0]).toMatchObject({
                method: 'PUT',
                url: '/library/parts/363332?subtitleStreamID=0',
            });
            expect(requests[1]?.url).toContain('/video/:/transcode/universal/decision');
        }
    });

    it('falls back to transcode when subtitles are requested with directPlay enabled', async () => {
        const { baseUrl, requests } = await startRecordingServer();
        const provider = new PlexProvider({
            baseUrl,
            token: 'fixture-token',
            clientIdentifier: 'fixture-client',
            directPlay: true,
        });
        providers.push(provider);

        const prepared = await provider.preparePlayback({
            item: {
                ...detail(),
                partKey: '/library/parts/3001/1700000000/file.mkv',
            },
            quality: '1080p-8',
            subtitleStreamIndex: 13,
            offsetSeconds: 10,
            sessionId: 'session-subtitle',
        });

        expect(requests).toHaveLength(2);
        const selection = new URL(requests[0]!.url, baseUrl);
        expect(selection.pathname).toBe('/library/parts/363332');
        expect(selection.searchParams.get('subtitleStreamID')).toBe('1730625');
        const decision = new URL(requests[1]!.url, baseUrl);
        expect(decision.pathname).toBe('/video/:/transcode/universal/decision');
        expect(decision.searchParams.get('subtitles')).toBe('burn');
        expect(decision.searchParams.get('subtitleStreamID')).toBe('1730625');

        const url = new URL(prepared.url);
        expect(url.pathname).toBe('/video/:/transcode/universal/start.mkv');
        expect(url.searchParams.get('subtitles')).toBe('burn');
        expect(url.searchParams.get('subtitleStreamID')).toBe('1730625');
        expect(prepared.inputOptions).toBeUndefined();
        expect(prepared.audioStreamIndex).toBeUndefined();
    });
});
