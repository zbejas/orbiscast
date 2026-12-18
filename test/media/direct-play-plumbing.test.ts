import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, runMigrations, type DatabaseConnection } from '../../src/modules/database/client';
import { loadOrCreateKeys } from '../../src/utils/crypto';
import { SettingsService } from '../../src/modules/settings';
import { PlaybackEngine } from '../../src/modules/playback/engine';
import { MediaService } from '../../src/modules/media/service';
import type { MediaItemDetail, MediaProvider } from '../../src/modules/media/types';

const streaming = vi.hoisted(() => ({
    startOptions: null as {
        inputOptions?: string[];
        audioStreamIndex?: number | null;
    } | null,
    replaceCalls: [] as Array<{
        url: string;
        inputOptions?: string[];
        audioStreamIndex?: number | null;
    }>,
    nextStreamId: 1,
    finish: null as null | ((result: { aborted: boolean; error: string | null }) => void),
}));

vi.mock('../../src/modules/streaming', () => ({
    getViewerCount: () => 1,
    getViewers: () => [],
    getVoiceChannelInfo: () => null,
    joinVoiceChannel: async () => true,
    leaveVoiceChannel: async () => undefined,
    onViewerChange: () => () => undefined,
    pauseStreaming: () => true,
    replaceMediaStreamingSource: async (
        url: string,
        inputOptions?: string[],
        audioStreamIndex?: number | null
    ) => {
        streaming.replaceCalls.push({ url, inputOptions, audioStreamIndex });
        return true;
    },
    resumeStreaming: () => true,
    setStreamSettings: () => undefined,
    startMediaStreaming: (_entry: unknown, options: typeof streaming.startOptions) => {
        streaming.startOptions = options;
        return new Promise<{ aborted: boolean; error: string | null }>(resolve => {
            streaming.finish = resolve;
        });
    },
    startStreaming: async () => ({ aborted: false, error: null }),
    stopStreaming: async () => undefined,
}));

const providers = vi.hoisted(() => ({
    provider: null as MediaProvider | null,
}));

vi.mock('../../src/modules/media/providers', () => ({
    createMediaProvider: () => providers.provider,
}));

const detail: MediaItemDetail = {
    itemId: 'movie-1',
    libraryKey: 'movies',
    type: 'movie',
    title: 'Fixture Movie',
    showTitle: null,
    seasonNumber: null,
    episodeNumber: null,
    year: 2024,
    durationMs: 600_000,
    summary: null,
    genres: [],
    mediaSourceId: 'media-1',
    partId: 'part-1',
    partKey: '/library/parts/1/1700000000/file.mkv',
    showItemId: null,
    seasonItemId: null,
    intro: null,
    streams: [],
};

function fakeProvider(): MediaProvider {
    return {
        kind: 'plex',
        validate: async () => ({ name: 'Home', version: '1.0', userId: null, userName: null }),
        getLibraries: async () => [{ key: 'movies', title: 'Movies', type: 'movie' }],
        getLibraryItems: async () => ({ items: [], total: 0 }),
        search: async () => [],
        getSeasons: async () => [],
        getEpisodes: async () => [],
        getAllEpisodes: async () => [],
        getItem: async () => detail,
        fetchThumbnail: async () => ({ contentType: 'image/png', body: Buffer.alloc(0) }),
        preparePlayback: async input => ({
            url: `http://provider.test/direct-${streaming.nextStreamId++}`,
            inputOptions:
                input.offsetSeconds > 0
                    ? ['-ss', input.offsetSeconds.toFixed(3), '-reconnect_at_eof', '0']
                    : ['-reconnect_at_eof', '0'],
            audioStreamIndex: 1,
            stop: async () => undefined,
        }),
        shutdown: async () => undefined,
    };
}

let dir: string;
let connection: DatabaseConnection;
let settings: SettingsService;
let media: MediaService;
let sourceId: number;

beforeEach(async () => {
    streaming.startOptions = null;
    streaming.replaceCalls.length = 0;
    streaming.nextStreamId = 1;
    streaming.finish = null;
    providers.provider = fakeProvider();
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-direct-play-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
    settings = new SettingsService(connection.db, loadOrCreateKeys(dir));
    settings.init();
    const events = new EventEmitter();
    const playback = new PlaybackEngine(connection.db, settings, events);
    media = new MediaService(connection.db, settings, playback, events, dir);
    playback.setMediaProvider(media);
    const source = await media.createSource({
        kind: 'plex',
        name: 'Plex',
        serverUrl: 'http://plex.test:32400',
        token: 'fixture-token',
        channelName: 'Plex',
        directPlay: true,
    });
    sourceId = source.id;
    media.setLibraryEnabled(sourceId, 'movies', true);
});

afterEach(async () => {
    if (media) {
        await media.stop();
        await media.shutdown();
    }
    connection?.close();
    if (dir) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('direct-play option plumbing', () => {
    it('stores direct play per source and rebuilds on change', async () => {
        expect(media.getSources()[0]?.directPlay).toBe(true);
        const updated = await media.updateSource(sourceId, { directPlay: false });
        expect(updated.directPlay).toBe(false);
        expect(media.getSources()[0]?.directPlay).toBe(false);
    });

    it('passes direct input options and audio ordinal to start and seek', async () => {
        const target = { guildId: 'guild', voiceChannelId: 'voice' };
        const started = await media.playNow(sourceId, detail.itemId, '1080p-8', 'off', target);
        expect(started.ok).toBe(true);
        await vi.waitFor(() => expect(streaming.startOptions?.audioStreamIndex).toBe(1));
        expect(streaming.startOptions?.inputOptions).toEqual(['-reconnect_at_eof', '0']);

        const seeked = await media.seek(30);
        expect(seeked.ok).toBe(true);
        expect(streaming.replaceCalls).toEqual([
            {
                url: 'http://provider.test/direct-2',
                inputOptions: ['-ss', '30.000', '-reconnect_at_eof', '0'],
                audioStreamIndex: 1,
            },
        ]);
    });
});
