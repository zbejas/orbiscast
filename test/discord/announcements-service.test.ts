import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseConnection } from '../../src/modules/database/client';
import { loadOrCreateKeys } from '../../src/utils/crypto';
import { SettingsService } from '../../src/modules/settings';
import {
    createSource,
    getChannelById,
    queryChannels,
    replaceSourceChannels,
    replaceSourceProgrammes,
    setChannelVisibility,
} from '../../src/modules/database/repo';
import { DiscordService } from '../../src/modules/discord/service';
import type { PlaybackEngine } from '../../src/modules/playback/engine';
import type { IptvService } from '../../src/modules/iptv/service';
import type { PlaybackStateDto } from '../../src/shared/types';

let dir: string;
let connection: DatabaseConnection;
let settings: SettingsService;
let events: EventEmitter;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-announce-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
    events = new EventEmitter();
    settings = new SettingsService(connection.db, loadOrCreateKeys(dir), events);
    settings.init();
});

afterEach(() => {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
});

function state(overrides: Partial<PlaybackStateDto>): PlaybackStateDto {
    return {
        mode: 'idle',
        title: null,
        subtitle: null,
        posterUrl: null,
        guildId: null,
        guildName: null,
        voiceChannelId: null,
        voiceChannelName: null,
        startedAt: null,
        positionMs: null,
        durationMs: null,
        positionUpdatedAt: null,
        viewers: 0,
        watching: [],
        paused: false,
        queueItemId: null,
        sourceId: null,
        sourceName: null,
        sourceKind: null,
        ...overrides,
    };
}

async function flush(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0));
}

function makeService(sent: unknown[]) {
    const service = new DiscordService(
        connection.db,
        settings,
        {} as PlaybackEngine,
        {} as IptvService,
        events
    );
    const client = {
        isReady: () => true,
        channels: {
            fetch: async (channelId: string) => ({
                isTextBased: () => channelId === '123456789012345678',
                send: async (options: unknown) => {
                    sent.push(options);
                },
            }),
        },
    };
    (service as unknown as { client: unknown }).client = client;
    return service;
}

describe('DiscordService stream announcements', () => {
    it('announces a real IPTV start once and uses signed asset URLs', async () => {
        settings.update({
            announcements: { enabled: true, channelId: '123456789012345678' },
            ui: { publicUrl: 'https://orbiscast.example' },
        });

        const source = createSource(connection.db, {
            name: 'Guide',
            playlistUrl: 'http://example.com/guide.m3u',
        });
        replaceSourceChannels(connection.db, source.id, [
            {
                stableKey: 'sports',
                tvgId: 'sports-1',
                name: 'Sports One',
                logo: 'https://images.example.com/logo.png',
                groupTitle: 'Sports',
                streamUrl: 'http://example.com/sports',
            },
        ]);
        const channelId = queryChannels(connection.db, {}).items[0]?.id;
        if (!channelId) throw new Error('Missing test channel');
        setChannelVisibility(connection.db, [channelId], true);
        const channel = getChannelById(connection.db, channelId);
        if (!channel) throw new Error('Missing test channel');
        const now = Math.floor(Date.now() / 1000);
        replaceSourceProgrammes(connection.db, source.id, [
            {
                channelTvgId: 'sports-1',
                start: '20260101120000 +0000',
                stop: '20260101130000 +0000',
                startTimestamp: now - 60,
                stopTimestamp: now + 3600,
                title: 'NBA: Lakers at Celtics',
                description: 'Live from Boston.',
                category: 'Sports',
                image: 'https://images.example.com/art.jpg',
            },
        ]);

        const sent: unknown[] = [];
        makeService(sent);

        events.emit('playback', state({ mode: 'placeholder', title: 'Sports One', startedAt: 1 }));
        await flush();
        expect(sent).toHaveLength(0);

        const iptvState = state({
            mode: 'iptv',
            title: 'Sports One',
            subtitle: 'Sports',
            startedAt: 1000,
            iptvChannelId: channel.id,
        });
        events.emit('playback', iptvState);
        await flush();
        expect(sent).toHaveLength(1);

        const payload = sent[0] as {
            embeds: Array<{ toJSON: () => { title?: string; description?: string; thumbnail?: { url?: string }; image?: { url?: string } } }>;
            allowedMentions: { parse: string[] };
        };
        expect(payload.allowedMentions).toEqual({ parse: [] });
        const embed = payload.embeds[0]?.toJSON();
        expect(embed?.title).toContain('Sports One');
        expect(embed?.description).toContain('NBA: Lakers at Celtics');
        expect(embed?.thumbnail?.url).toMatch(/^https:\/\/orbiscast\.example\/embed\/assets\//);
        expect(embed?.image?.url).toMatch(/^https:\/\/orbiscast\.example\/embed\/assets\//);

        events.emit('playback', { ...iptvState, viewers: 2 });
        await flush();
        expect(sent).toHaveLength(1);

        events.emit('playback', { ...iptvState, startedAt: 2000 });
        await flush();
        expect(sent).toHaveLength(2);
    });

    it('omits media thumbnails when publicUrl is empty and skips disabled announcements', async () => {
        settings.update({
            announcements: { enabled: true, channelId: '123456789012345678' },
            ui: { publicUrl: '' },
        });
        const sent: unknown[] = [];
        makeService(sent);

        events.emit(
            'playback',
            state({
                mode: 'media',
                title: 'Pilot',
                subtitle: 'The Show',
                description: 'Summary',
                sourceId: 4,
                sourceName: 'Plex',
                sourceKind: 'plex',
                itemId: 'episode-1',
                startedAt: 5000,
            })
        );
        await flush();
        expect(sent).toHaveLength(1);
        const payload = sent[0] as {
            embeds: Array<{ toJSON: () => { image?: { url?: string } } }>;
        };
        expect(payload.embeds[0]?.toJSON().image).toBeUndefined();

        settings.update({ announcements: { enabled: false } });
        events.emit(
            'playback',
            state({
                mode: 'media',
                title: 'Next',
                sourceId: 4,
                itemId: 'episode-2',
                startedAt: 6000,
            })
        );
        await flush();
        expect(sent).toHaveLength(1);
    });
});
