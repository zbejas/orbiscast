import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import { openDatabase, runMigrations, type DatabaseConnection } from '../../src/modules/database/client';
import { loadOrCreateKeys } from '../../src/utils/crypto';
import { SettingsService } from '../../src/modules/settings';
import { IptvService } from '../../src/modules/iptv/service';
import { PlaybackEngine } from '../../src/modules/playback/engine';
import { DiscordService } from '../../src/modules/discord/service';
import { MediaService } from '../../src/modules/media/service';
import { createAuthAdapter } from '../../src/web/auth';
import { createApp } from '../../src/web/app';
import { proxyRemoteImageForApi } from '../../src/web/public-assets';
import { MAX_IMAGE_BYTES } from '../../src/modules/assets';
import {
    createMediaSource,
    getGuildSettings,
    queryProgrammes,
    replaceSourceChannels,
    replaceSourceProgrammes,
    upsertMediaHistory,
} from '../../src/modules/database/repo';

const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function binaryParser(
    res: NodeJS.ReadableStream,
    callback: (error: Error | null, body: Buffer) => void
): void {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    res.on('end', () => callback(null, Buffer.concat(chunks)));
    res.on('error', error => callback(error, Buffer.alloc(0)));
}

let dir: string;
let connection: DatabaseConnection;
let settings: SettingsService;
let playback: PlaybackEngine;
let media: MediaService;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-api-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
    const keys = loadOrCreateKeys(dir);
    const events = new EventEmitter();
    settings = new SettingsService(connection.db, keys, events);
    settings.init();

    const iptv = new IptvService(connection.db, settings, events);
    playback = new PlaybackEngine(connection.db, settings, events);
    media = new MediaService(connection.db, settings, playback, events, dir);
    playback.setMediaProvider(media);
    const discord = new DiscordService(connection.db, settings, playback, iptv, events);
    const auth = createAuthAdapter({ db: connection.db, settings });

    app = createApp({
        dataDir: dir,
        db: connection.db,
        settings,
        iptv,
        playback,
        media,
        discord,
        events,
        auth,
    });
});

afterEach(() => {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('API', () => {
    it('serves health and setup status', async () => {
        const health = await request(app).get('/api/health').expect(200);
        expect(health.body.ok).toBe(true);

        const setup = await request(app).get('/api/setup/status').expect(200);
        expect(setup.body.discordConfigured).toBe(false);
        expect(setup.body.guildReady).toBe(false);
        expect(setup.body.botInviteUrl).toBeNull();

        const playback = await request(app).get('/api/playback').expect(200);
        expect(playback.body.viewers).toBe(0);
        expect(playback.body.watching).toEqual([]);
        expect(setup.body.authEnabled).toBe(false);

        const missingAsset = await request(app).get('/embed/assets/not-a-token').expect(404);
        expect(missingAsset.headers['content-type']).toContain('text/plain');
        expect(missingAsset.text).not.toContain('<html');
    });

    it('reports Discord invite state and refuses a streamer join while offline', async () => {
        const status = await request(app).get('/api/discord/status').expect(200);
        expect(status.body.botInviteUrl).toBeNull();
        expect(status.body.streamerGuildIds).toEqual([]);
        expect(status.body.streamerJoin).toEqual({
            state: 'idle',
            guildId: null,
            guildName: null,
            fallbackInviteUrl: null,
            error: null,
        });

        const join = await request(app).post('/api/discord/streamer/join').send({}).expect(409);
        expect(join.body.error.code).toBe('bot_offline');
    });

    it('validates and stores sources', async () => {
        await request(app)
            .post('/api/sources')
            .send({ name: 'Bad', playlistUrl: 'not-a-url' })
            .expect(400);

        const created = await request(app)
            .post('/api/sources')
            .send({
                name: 'Test source',
                playlistUrl: 'http://example.com/playlist.m3u',
                xmltvUrl: 'http://example.com/guide.xml',
                refreshMinutes: 60,
            })
            .expect(201);

        expect(created.body.name).toBe('Test source');

        const list = await request(app).get('/api/sources').expect(200);
        expect(list.body).toHaveLength(1);
        expect(list.body[0].channelCount).toBe(0);
    });

    it('filters channels and updates visibility in bulk', async () => {
        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Source', playlistUrl: 'http://example.com/playlist.m3u' })
            .expect(201);

        replaceSourceChannels(connection.db, source.body.id, [
            {
                stableKey: 'one',
                tvgId: 'one',
                name: 'Alpha',
                streamUrl: 'http://example.com/alpha',
                groupTitle: 'News',
            },
            {
                stableKey: 'two',
                tvgId: 'two',
                name: 'Beta',
                streamUrl: 'http://example.com/beta',
                groupTitle: 'Sports',
            },
        ]);

        const all = await request(app).get('/api/channels').expect(200);
        expect(all.body.total).toBe(2);
        expect(all.body.page).toBe(1);
        expect(all.body.visibleTotal).toBe(0);
        expect(all.body.totalAll).toBe(2);
        expect(all.body.groups).toEqual(['News', 'Sports']);

        const news = await request(app).get('/api/channels?group=News').expect(200);
        expect(news.body.total).toBe(1);
        expect(news.body.items[0].name).toBe('Alpha');

        const ids = all.body.items.map((item: { id: number }) => item.id);
        await request(app)
            .patch('/api/channels/visibility')
            .send({ ids, visible: true })
            .expect(200);

        const visible = await request(app).get('/api/channels?visible=true').expect(200);
        expect(visible.body.total).toBe(2);

        const hidden = await request(app).get('/api/channels?visibility=hidden').expect(200);
        expect(hidden.body.total).toBe(0);

        const searched = await request(app).get('/api/channels?search=Alpha').expect(200);
        expect(searched.body.total).toBe(1);
        expect(searched.body.items[0].name).toBe('Alpha');

        const single = await request(app)
            .patch(`/api/channels/${ids[0]}/visibility`)
            .send({ visible: false })
            .expect(200);
        expect(single.body.visible).toBe(false);

        const groups = await request(app).get('/api/channels/groups').expect(200);
        expect(groups.body.groups).toEqual(['News', 'Sports']);
    });

    it('lists and toggles group visibility through the API', async () => {
        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Groups', playlistUrl: 'http://example.com/groups.m3u' })
            .expect(201);

        replaceSourceChannels(connection.db, source.body.id, [
            { stableKey: 'n1', tvgId: 'n1', name: 'News One', streamUrl: 'http://example.com/n1', groupTitle: 'News' },
            { stableKey: 'n2', tvgId: 'n2', name: 'News Two', streamUrl: 'http://example.com/n2', groupTitle: 'News' },
            { stableKey: 's1', tvgId: 's1', name: 'Sport One', streamUrl: 'http://example.com/s1', groupTitle: 'Sports' },
        ]);

        const initial = await request(app)
            .get(`/api/channels/group-visibility?sourceId=${source.body.id}`)
            .expect(200);
        expect(initial.body).toHaveLength(2);
        expect(initial.body.find((entry: { group: string }) => entry.group === 'News')).toMatchObject({
            sourceId: source.body.id,
            sourceName: 'Groups',
            group: 'News',
            visible: null,
            channelCount: 2,
            visibleCount: 0,
        });

        const toggled = await request(app)
            .patch('/api/channels/group-visibility')
            .send({ sourceId: source.body.id, group: 'News', visible: true })
            .expect(200);
        expect(toggled.body.updated).toBe(2);
        expect(toggled.body.group).toMatchObject({
            group: 'News',
            visible: true,
            channelCount: 2,
            visibleCount: 2,
        });

        const visible = await request(app)
            .get(`/api/channels?sourceId=${source.body.id}&visibility=visible`)
            .expect(200);
        expect(visible.body.total).toBe(2);
        expect(visible.body.items.every((item: { group: string; visible: boolean }) => item.group === 'News' && item.visible)).toBe(true);

        const missing = await request(app)
            .patch('/api/channels/group-visibility')
            .send({ sourceId: 9999, group: 'News', visible: false })
            .expect(404);
        expect(missing.body.error.code).toBe('not_found');
    });

    it('serves a day of guide data in milliseconds', async () => {
        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Guide', playlistUrl: 'http://example.com/playlist.m3u' })
            .expect(201);

        replaceSourceChannels(connection.db, source.body.id, [
            {
                stableKey: 'alpha',
                tvgId: 'alpha',
                name: 'Alpha',
                streamUrl: 'http://example.com/alpha',
                groupTitle: 'News',
            },
        ]);
        const channels = await request(app).get('/api/channels').expect(200);
        await request(app)
            .patch('/api/channels/visibility')
            .send({ ids: [channels.body.items[0].id], visible: true })
            .expect(200);

        const day = '2026-02-03';
        const start = Math.floor(new Date(`${day}T12:00:00`).getTime() / 1000);
        replaceSourceProgrammes(connection.db, source.body.id, [
            {
                channelTvgId: 'alpha',
                start: '20260203120000 +0000',
                stop: '20260203130000 +0000',
                startTimestamp: start,
                stopTimestamp: start + 3600,
                title: 'Midday News',
                description: 'A test programme',
                category: 'News',
            },
        ]);

        const guide = await request(app).get(`/api/guide?day=${day}`).expect(200);
        expect(guide.body.dayStart).toBe(new Date(`${day}T00:00:00`).getTime());
        expect(guide.body.channels).toHaveLength(1);
        expect(guide.body.channels[0].name).toBe('Alpha');
        expect(guide.body.programmes).toHaveLength(1);
        expect(guide.body.programmes[0]).toMatchObject({
            channelTvgId: 'alpha',
            title: 'Midday News',
            start: start * 1000,
            stop: (start + 3600) * 1000,
            icon: null,
            image: null,
        });
    });

    it('uses the configured timezone for guide day boundaries and includes artwork', async () => {
        await request(app)
            .patch('/api/settings')
            .send({ ui: { timezone: 'America/New_York' } })
            .expect(200);

        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Timezone Guide', playlistUrl: 'http://example.com/tz.m3u' })
            .expect(201);

        replaceSourceChannels(connection.db, source.body.id, [
            {
                stableKey: 'alpha',
                tvgId: 'alpha',
                name: 'Alpha',
                streamUrl: 'http://example.com/alpha',
                groupTitle: 'News',
            },
        ]);
        const channels = await request(app).get('/api/channels').expect(200);
        await request(app)
            .patch('/api/channels/visibility')
            .send({ ids: [channels.body.items[0].id], visible: true })
            .expect(200);

        const day = '2026-03-08';
        const start = Math.floor(new Date('2026-03-08T16:00:00Z').getTime() / 1000);
        replaceSourceProgrammes(connection.db, source.body.id, [
            {
                channelTvgId: 'alpha',
                start: '20260308120000 -0400',
                stop: '20260308130000 -0400',
                startTimestamp: start,
                stopTimestamp: start + 3600,
                title: 'Spring News',
                description: 'DST day programme',
                category: 'News / Weather',
                icon: 'http://example.com/icon.png',
                image: 'http://example.com/image.jpg',
            },
        ]);

        const guide = await request(app).get(`/api/guide?day=${day}`).expect(200);
        expect(guide.body.dayStart).toBe(Date.parse('2026-03-08T05:00:00Z'));
        expect(guide.body.dayEnd).toBe(Date.parse('2026-03-09T04:00:00Z'));
        expect(guide.body.programmes).toHaveLength(1);
        expect(guide.body.programmes[0]).toMatchObject({
            title: 'Spring News',
            category: 'News / Weather',
            icon: expect.stringMatching(/^\/api\/guide\/programmes\/\d+\/artwork$/),
            image: expect.stringMatching(/^\/api\/guide\/programmes\/\d+\/artwork$/),
        });

        const invalidDay = await request(app).get('/api/guide?day=2026-02-30').expect(400);
        expect(invalidDay.body.error.code).toBe('invalid_day');
    });

    it('proxies channel logos and programme artwork through the safe image pipeline', async () => {
        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Logos', playlistUrl: 'http://example.com/logos.m3u' })
            .expect(201);

        replaceSourceChannels(connection.db, source.body.id, [
            {
                stableKey: 'private-logo',
                tvgId: 'private-logo',
                name: 'Private Logo',
                logo: 'http://169.254.169.254/latest/meta-data/',
                streamUrl: 'http://example.com/private',
            },
            {
                stableKey: 'mapped-logo',
                tvgId: 'mapped-logo',
                name: 'Mapped Logo',
                logo: 'http://[::ffff:127.0.0.1]/logo.png',
                streamUrl: 'http://example.com/mapped',
            },
            {
                stableKey: 'no-logo',
                tvgId: 'no-logo',
                name: 'No Logo',
                streamUrl: 'http://example.com/nologo',
            },
        ]);
        const channels = await request(app).get('/api/channels').expect(200);
        const byName = new Map<string, number>(
            (channels.body.items as { id: number; name: string }[]).map(item => [item.name, item.id])
        );

        const privateLogo = await request(app)
            .get(`/api/channels/${byName.get('Private Logo')}/logo`)
            .expect(404);
        expect(privateLogo.body).toEqual({
            error: { code: 'not_found', message: 'No image is available' },
        });
        const mappedLogo = await request(app)
            .get(`/api/channels/${byName.get('Mapped Logo')}/logo`)
            .expect(404);
        expect(mappedLogo.body.error.code).toBe('not_found');
        const missingLogo = await request(app)
            .get(`/api/channels/${byName.get('No Logo')}/logo`)
            .expect(404);
        expect(missingLogo.body).toEqual({
            error: { code: 'not_found', message: 'No image is available' },
        });
        const missingChannel = await request(app).get('/api/channels/99999/logo').expect(404);
        expect(missingChannel.body.error.code).toBe('not_found');

        const now = Math.floor(Date.now() / 1000);
        replaceSourceProgrammes(connection.db, source.body.id, [
            {
                channelTvgId: 'private-logo',
                start: '20260101120000 +0000',
                stop: '20260101130000 +0000',
                startTimestamp: now,
                stopTimestamp: now + 3600,
                title: 'Artwork Show',
                description: '',
                category: 'News',
                icon: 'http://[::ffff:10.0.0.1]/icon.png',
            },
        ]);
        const programmes = queryProgrammes(connection.db, {
            start: now - 60,
            end: now + 7200,
            channelTvgIds: ['private-logo'],
        });
        const programmeId = programmes[0]?.id;
        expect(programmeId).toBeDefined();
        const artwork = await request(app)
            .get(`/api/guide/programmes/${programmeId}/artwork`)
            .expect(404);
        expect(artwork.body).toEqual({
            error: { code: 'not_found', message: 'No image is available' },
        });
        const missingProgramme = await request(app)
            .get('/api/guide/programmes/99999/artwork')
            .expect(404);
        expect(missingProgramme.body).toEqual({
            error: { code: 'not_found', message: 'Programme not found' },
        });
    });

    it('serves safe remote images through the API helper and rejects SVG and oversized responses', async () => {
        const safePngFetch = vi.fn(async () =>
            new Response(PNG_BYTES, {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        );
        const appFor = (fetchImpl: typeof fetch) => {
            const custom = express();
            custom.get('/image', async (req, res) => {
                await proxyRemoteImageForApi(req, res, 'https://images.example.com/logo.png', {
                    fetchImpl,
                    resolveHostname: async () => [{ address: '93.184.216.34' }],
                });
            });
            return custom;
        };

        const safe = await request(appFor(safePngFetch as unknown as typeof fetch))
            .get('/image')
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(safe.headers['content-type']).toContain('image/png');
        expect(safe.headers['cache-control']).toBe('private, max-age=86400');
        expect(safe.headers['x-content-type-options']).toBe('nosniff');
        expect(safe.body.equals(PNG_BYTES)).toBe(true);

        const svgFetch = vi.fn(async () =>
            new Response('<svg></svg>', {
                status: 200,
                headers: { 'content-type': 'image/svg+xml' },
            })
        );
        const svg = await request(appFor(svgFetch as unknown as typeof fetch))
            .get('/image')
            .expect(502);
        expect(svg.body).toEqual({
            error: { code: 'invalid_image', message: 'Remote content is not an image' },
        });

        const oversizedFetch = vi.fn(async () =>
            new Response(Buffer.alloc(MAX_IMAGE_BYTES + 1), {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        );
        const oversized = await request(appFor(oversizedFetch as unknown as typeof fetch))
            .get('/image')
            .expect(502);
        expect(oversized.body).toEqual({
            error: { code: 'image_too_large', message: 'Image exceeds the size limit' },
        });

        const failingFetch = vi.fn(async () => {
            throw new Error('network unavailable');
        });
        const failed = await request(appFor(failingFetch as unknown as typeof fetch))
            .get('/image')
            .expect(502);
        expect(failed.body).toEqual({
            error: { code: 'image_fetch_failed', message: 'Image could not be fetched' },
        });
    });

    it('includes the current and next programme on channel rows', async () => {
        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Guide rows', playlistUrl: 'http://example.com/playlist.m3u' })
            .expect(201);

        replaceSourceChannels(connection.db, source.body.id, [
            {
                stableKey: 'alpha',
                tvgId: 'alpha',
                name: 'Alpha',
                streamUrl: 'http://example.com/alpha',
                groupTitle: 'News',
            },
        ]);
        const channels = await request(app).get('/api/channels').expect(200);
        await request(app)
            .patch('/api/channels/visibility')
            .send({ ids: [channels.body.items[0].id], visible: true })
            .expect(200);

        const now = Math.floor(Date.now() / 1000);
        replaceSourceProgrammes(connection.db, source.body.id, [
            {
                channelTvgId: 'alpha',
                start: '20260101120000 +0000',
                stop: '20260101130000 +0000',
                startTimestamp: now - 300,
                stopTimestamp: now + 300,
                title: 'Current show',
                description: '',
                category: 'News',
            },
            {
                channelTvgId: 'alpha',
                start: '20260101130000 +0000',
                stop: '20260101140000 +0000',
                startTimestamp: now + 300,
                stopTimestamp: now + 900,
                title: 'Next show',
                description: '',
                category: 'News',
            },
        ]);

        const rows = await request(app).get('/api/channels?visible=true').expect(200);
        expect(rows.body.items[0]).toMatchObject({
            nowPlaying: 'Current show',
            next: 'Next show',
        });
    });

    it('persists settings updates', async () => {
        const updated = await request(app)
            .patch('/api/settings')
            .send({
                stream: { bitrateVideo: 9000 },
                playback: { autoplayNextEpisode: true },
                announcements: { enabled: true, channelId: '123456789012345678' },
                ui: { logLevel: 'debug' },
            })
            .expect(200);

        expect(updated.body.stream.bitrateVideo).toBe(9000);
        expect(updated.body.playback.autoplayNextEpisode).toBe(true);
        expect(updated.body.announcements).toEqual({
            enabled: true,
            channelId: '123456789012345678',
        });
        expect(updated.body.logLevel).toBe('debug');
    });

    it('validates and stores guild voice routes without touching roles', async () => {
        const initial = await request(app)
            .patch('/api/discord/guilds/guild-voice/settings')
            .send({ allowedRoleIds: ['role-1'], enabled: false })
            .expect(200);
        expect(initial.body.voiceRoutes).toEqual({});

        const saved = await request(app)
            .put('/api/discord/guilds/guild-voice/voice-routes')
            .send({
                routes: {
                    nfl: '111111111111111111',
                    default: '999999999999999999',
                },
            })
            .expect(200);
        expect(saved.body).toEqual({
            routes: {
                nfl: '111111111111111111',
                default: '999999999999999999',
            },
        });
        expect(getGuildSettings(connection.db, 'guild-voice')).toEqual({
            guildId: 'guild-voice',
            allowedRoleIds: ['role-1'],
            enabled: false,
            voiceRoutes: {
                nfl: '111111111111111111',
                default: '999999999999999999',
            },
        });

        await request(app)
            .patch('/api/discord/guilds/guild-voice/settings')
            .send({ allowedRoleIds: ['role-2'], enabled: true })
            .expect(200);
        expect(getGuildSettings(connection.db, 'guild-voice')).toMatchObject({
            allowedRoleIds: ['role-2'],
            enabled: true,
            voiceRoutes: {
                nfl: '111111111111111111',
                default: '999999999999999999',
            },
        });

        await request(app)
            .put('/api/discord/guilds/guild-voice/voice-routes')
            .send({ routes: { unknown: '123456789012345678' } })
            .expect(400);
        await request(app)
            .put('/api/discord/guilds/guild-voice/voice-routes')
            .send({ routes: { nfl: 'not-numeric' } })
            .expect(400);
        await request(app)
            .put('/api/discord/guilds/guild-voice/voice-routes')
            .send({ nfl: '123456789012345678' })
            .expect(400);

        const cleared = await request(app)
            .put('/api/discord/guilds/guild-voice/voice-routes')
            .send({ routes: {} })
            .expect(200);
        expect(cleared.body).toEqual({ routes: {} });
        expect(getGuildSettings(connection.db, 'guild-voice')).toMatchObject({
            allowedRoleIds: ['role-2'],
            enabled: true,
            voiceRoutes: {},
        });
    });

    it('resolves automatic IPTV voice routes and keeps explicit channels', async () => {
        const source = await request(app)
            .post('/api/sources')
            .send({ name: 'Routing', playlistUrl: 'http://example.com/routing.m3u' })
            .expect(201);
        replaceSourceChannels(connection.db, source.body.id, [
            {
                stableKey: 'sports',
                tvgId: 'sports-1',
                name: 'Sports One',
                streamUrl: 'http://example.com/sports',
                groupTitle: 'Sports',
            },
        ]);
        const listed = await request(app).get('/api/channels').expect(200);
        const channelId = listed.body.items[0].id as number;
        await request(app)
            .patch('/api/channels/visibility')
            .send({ ids: [channelId], visible: true })
            .expect(200);
        const now = Math.floor(Date.now() / 1000);
        replaceSourceProgrammes(connection.db, source.body.id, [
            {
                channelTvgId: 'sports-1',
                start: '20260101120000 +0000',
                stop: '20260101130000 +0000',
                startTimestamp: now - 60,
                stopTimestamp: now + 3600,
                title: 'NBA: Lakers at Celtics',
                description: 'Live basketball',
                category: 'Sports',
            },
        ]);
        await request(app)
            .put('/api/discord/guilds/guild-auto/voice-routes')
            .send({
                routes: {
                    nba: '222222222222222222',
                    default: '999999999999999999',
                },
            })
            .expect(200);

        const playSpy = vi
            .spyOn(playback, 'playIptv')
            .mockResolvedValue({ ok: true, message: 'Streaming Sports One' });

        const automatic = await request(app)
            .post('/api/playback/iptv')
            .send({ guildId: 'guild-auto', channelId })
            .expect(200);
        expect(automatic.body.ok).toBe(true);
        expect(playSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ id: channelId, name: 'Sports One' }),
            { guildId: 'guild-auto', voiceChannelId: '222222222222222222' }
        );

        await request(app)
            .post('/api/playback/iptv')
            .send({ guildId: 'guild-auto', channelId, voiceChannelId: 'auto' })
            .expect(200);
        expect(playSpy).toHaveBeenLastCalledWith(
            expect.anything(),
            { guildId: 'guild-auto', voiceChannelId: '222222222222222222' }
        );

        await request(app)
            .post('/api/playback/iptv')
            .send({
                guildId: 'guild-auto',
                channelId,
                voiceChannelId: 'manual-channel-id',
            })
            .expect(200);
        expect(playSpy).toHaveBeenLastCalledWith(
            expect.anything(),
            { guildId: 'guild-auto', voiceChannelId: 'manual-channel-id' }
        );

        await request(app)
            .put('/api/discord/guilds/guild-default/voice-routes')
            .send({ routes: { default: '999999999999999999' } })
            .expect(200);
        await request(app)
            .post('/api/playback/iptv')
            .send({ guildId: 'guild-default', channelId })
            .expect(200);
        expect(playSpy).toHaveBeenLastCalledWith(
            expect.anything(),
            { guildId: 'guild-default', voiceChannelId: '999999999999999999' }
        );

        const callsBeforeMissing = playSpy.mock.calls.length;
        const missing = await request(app)
            .post('/api/playback/iptv')
            .send({ guildId: 'guild-none', channelId, voiceChannelId: 'auto' })
            .expect(409);
        expect(missing.body.error.code).toBe('voice_route_not_configured');
        expect(missing.body.error.message).toContain('voice route');
        expect(playSpy.mock.calls.length).toBe(callsBeforeMissing);
    });

    it('remembers recent playback voice channels', async () => {
        const updated = await request(app)
            .post('/api/settings/recent-voice-channels')
            .send({
                channels: [
                    {
                        guildId: 'guild-1',
                        guildName: 'Guild One',
                        channelId: 'channel-1',
                        channelName: 'General',
                    },
                    {
                        guildId: 'guild-1',
                        guildName: 'Guild One',
                        channelId: 'channel-2',
                        channelName: 'Cinema',
                    },
                ],
            })
            .expect(200);

        expect(updated.body.recentVoiceChannels).toEqual([
            { guildId: 'guild-1', guildName: 'Guild One', channelId: 'channel-1', channelName: 'General' },
            { guildId: 'guild-1', guildName: 'Guild One', channelId: 'channel-2', channelName: 'Cinema' },
        ]);

        const reloaded = await request(app).get('/api/settings').expect(200);
        expect(reloaded.body.recentVoiceChannels).toHaveLength(2);
    });

    it('enables auth, requires a session, and disables again', async () => {
        const agent = request.agent(app);

        await request(app)
            .post('/api/auth/enable')
            .send({ username: 'admin', password: 'testpass123' })
            .expect(201);

        await request(app).get('/api/settings').expect(401);
        await request(app).get('/embed/assets/not-a-token').expect(404);

        await agent
            .post('/api/auth/sign-in/username')
            .send({ username: 'admin', password: 'testpass123' })
            .expect(200);

        const session = await agent.get('/api/auth/session').expect(200);
        expect(session.body.user).toMatchObject({ name: 'admin' });

        const settingsResponse = await agent.get('/api/settings').expect(200);
        expect(settingsResponse.body.auth.enabled).toBe(true);

        await agent.post('/api/auth/logout').expect(204);
        const signedOut = await agent.get('/api/auth/session').expect(200);
        expect(signedOut.body.user).toBeNull();

        const login = await agent
            .post('/api/auth/login')
            .send({ username: 'admin', password: 'testpass123' })
            .expect(200);
        expect(login.body.user.name).toBe('admin');

        const signedIn = await agent.get('/api/auth/session').expect(200);
        expect(signedIn.body.user.name).toBe('admin');

        const invalid = await request(app)
            .post('/api/auth/login')
            .send({ username: 'admin', password: 'wrongpass' })
            .expect(401);
        expect(invalid.body.error.message).toBe('Invalid username or password');

        await agent.post('/api/auth/disable').expect(200);
        await request(app).get('/api/settings').expect(200);
    });

    it('serves an empty media queue', async () => {
        const list = await request(app).get('/api/media/queue').expect(200);
        expect(list.body).toEqual([]);

        const shuffled = await request(app).post('/api/media/queue/shuffle').expect(200);
        expect(shuffled.body).toEqual([]);

        await request(app).delete('/api/media/queue/999').expect(404);
        await request(app).delete('/api/media/queue').expect(204);
    });

    it('serves resumable media history and deletes entries', async () => {
        const empty = await request(app).get('/api/media/history').expect(200);
        expect(empty.body).toEqual([]);

        const source = createMediaSource(connection.db, {
            kind: 'plex',
            name: 'Plex',
            baseUrl: 'http://plex.test:32400',
            tokenEncrypted: 'ciphertext',
            clientIdentifier: 'client',
            channelName: 'Plex',
        });
        const history = upsertMediaHistory(connection.db, {
            sourceId: source.id,
            itemId: '100',
            type: 'movie',
            title: 'Movie',
            durationMs: 7_200_000,
            positionMs: 1_200_000,
            quality: '1080p-8',
            subtitleMode: 'auto',
        });

        const list = await request(app).get('/api/media/history?limit=5').expect(200);
        expect(list.body).toHaveLength(1);
        expect(list.body[0]).toMatchObject({
            id: history.id,
            itemId: '100',
            title: 'Movie',
            positionMs: 1_200_000,
            sourceKind: 'plex',
        });

        await request(app).delete('/api/media/history/999').expect(404);
        await request(app).delete(`/api/media/history/${history.id}`).expect(204);
        expect((await request(app).get('/api/media/history').expect(200)).body).toEqual([]);
    });

    it('reorders media source tabs and keeps the order in settings', async () => {
        const alpha = createMediaSource(connection.db, {
            kind: 'plex',
            name: 'Alpha',
            baseUrl: 'http://alpha.test:32400',
            tokenEncrypted: 'ciphertext',
            clientIdentifier: 'alpha',
            channelName: 'Alpha',
        });
        const zulu = createMediaSource(connection.db, {
            kind: 'jellyfin',
            name: 'Zulu',
            baseUrl: 'https://zulu.test',
            tokenEncrypted: 'ciphertext',
            clientIdentifier: 'zulu',
            channelName: 'Zulu',
        });

        const initial = await request(app).get('/api/media/sources').expect(200);
        expect(initial.body.map((source: { id: number }) => source.id)).toEqual([
            alpha.id,
            zulu.id,
        ]);

        const reordered = await request(app)
            .post('/api/media/sources/order')
            .send({ ids: [zulu.id, alpha.id] })
            .expect(200);
        expect(reordered.body.map((source: { id: number }) => source.id)).toEqual([
            zulu.id,
            alpha.id,
        ]);

        const reloaded = await request(app).get('/api/media/sources').expect(200);
        expect(reloaded.body.map((source: { id: number }) => source.id)).toEqual([
            zulu.id,
            alpha.id,
        ]);
        expect(settings.getUi().mediaSourceOrder).toEqual([zulu.id, alpha.id]);
    });

    it('accepts directPlay when creating and updating a media source', async () => {
        const connectSpy = vi.spyOn(media, 'connect').mockImplementation(async id => {
            const source = media.getSource(id);
            if (!source) {
                throw new Error('Media source not found');
            }
            return source;
        });

        try {
            const created = await request(app)
                .post('/api/media/sources')
                .send({
                    kind: 'plex',
                    name: 'Plex',
                    serverUrl: 'http://plex.test:32400',
                    token: 'test-token',
                    channelName: 'Plex',
                    directPlay: true,
                })
                .expect(201);
            expect(created.body.directPlay).toBe(true);

            const updated = await request(app)
                .patch(`/api/media/sources/${created.body.id}`)
                .send({ directPlay: false })
                .expect(200);
            expect(updated.body.directPlay).toBe(false);

            const reloaded = await request(app).get('/api/media/sources').expect(200);
            expect(reloaded.body[0]).toMatchObject({ directPlay: false });
        } finally {
            connectSpy.mockRestore();
        }
    });

    it('validates media source input and lists no channels before a source exists', async () => {
        await request(app)
            .post('/api/media/sources')
            .send({
                kind: 'jellyfin',
                name: 'Bad',
                serverUrl: 'not-a-url',
                token: 'test',
                channelName: 'Jellyfin',
            })
            .expect(400);

        const sources = await request(app).get('/api/media/sources').expect(200);
        expect(sources.body).toEqual([]);

        const channels = await request(app).get('/api/channels/media').expect(200);
        expect(channels.body).toEqual([]);
    });

    it('rejects seek when nothing is playing', async () => {
        const response = await request(app)
            .post('/api/playback/seek')
            .send({ seconds: 30 })
            .expect(409);
        expect(response.body.error.code).toBe('seek_failed');
    });

    it('serves no current media item and rejects subtitle changes when idle', async () => {
        const current = await request(app).get('/api/media/playback/item').expect(200);
        expect(current.body).toBeNull();

        const response = await request(app)
            .post('/api/media/playback/subtitle')
            .send({ mode: 'off' })
            .expect(409);
        expect(response.body.error.code).toBe('subtitle_unavailable');
    });

    it('reports Discord token state without secrets', async () => {
        settings.update({
            discord: {
                botToken: 'bot-token-1234',
                userToken: 'user-token-5678',
            },
        });

        const state = await request(app).get('/api/discord/tokens').expect(200);
        expect(state.body).toEqual({
            botTokenSet: true,
            userTokenSet: true,
            botLast4: '1234',
            userLast4: '5678',
        });
        expect(JSON.stringify(state.body)).not.toContain('bot-token');
        expect(JSON.stringify(state.body)).not.toContain('user-token');
    });
});
