import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { openDatabase, runMigrations, type DatabaseConnection } from '../../src/modules/database/client';
import { loadOrCreateKeys } from '../../src/utils/crypto';
import { SettingsService } from '../../src/modules/settings';
import { PlaybackEngine } from '../../src/modules/playback/engine';
import { MediaService } from '../../src/modules/media/service';
import type { MediaItemDetail, MediaProvider } from '../../src/modules/media/types';

interface CapturedStreamOptions {
    onStall?: () => void | Promise<void>;
    stallTimeoutMs?: number;
}

const streaming = vi.hoisted(() => ({
    prepCalls: [] as Array<{
        offsetSeconds: number;
        subtitleStreamIndex: number | null;
        sessionId: string;
    }>,
    replaceUrls: [] as string[],
    replaceResult: true,
    pauseResult: true,
    stops: 0,
    startOptions: null as CapturedStreamOptions | null,
    finish: null as null | ((result: { aborted: boolean; error: string | null }) => void),
    nextStreamId: 1,
}));

vi.mock('../../src/modules/streaming', () => ({
    getViewerCount: () => 1,
    getViewers: () => [{ id: 'viewer', displayName: 'Viewer' }],
    getVoiceChannelInfo: () => null,
    joinVoiceChannel: async () => true,
    leaveVoiceChannel: async () => undefined,
    onViewerChange: () => () => undefined,
    pauseStreaming: () => streaming.pauseResult,
    replaceMediaStreamingSource: async (url: string) => {
        streaming.replaceUrls.push(url);
        return streaming.replaceResult;
    },
    resumeStreaming: () => true,
    setStreamSettings: () => undefined,
    startMediaStreaming: (_entry: unknown, options: CapturedStreamOptions) => {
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
    showItemId: null,
    seasonItemId: null,
    intro: null,
    streams: [
        {
            id: 42,
            index: 2,
            type: 'subtitle',
            codec: 'srt',
            language: 'English',
            displayTitle: 'English',
            default: true,
            forced: false,
            burnable: true,
        },
    ],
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
        preparePlayback: async input => {
            streaming.prepCalls.push({
                offsetSeconds: input.offsetSeconds,
                subtitleStreamIndex: input.subtitleStreamIndex,
                sessionId: input.sessionId,
            });
            return {
                url: `http://provider.test/stream-${streaming.nextStreamId++}`,
                stop: async () => {
                    streaming.stops += 1;
                },
            };
        },
        shutdown: async () => undefined,
    };
}

let dir: string;
let connection: DatabaseConnection;
let settings: SettingsService;
let media: MediaService;
let sourceId: number;

beforeEach(async () => {
    streaming.prepCalls.length = 0;
    streaming.replaceUrls.length = 0;
    streaming.replaceResult = true;
    streaming.pauseResult = true;
    streaming.stops = 0;
    streaming.startOptions = null;
    streaming.finish = null;
    streaming.nextStreamId = 1;
    providers.provider = fakeProvider();
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-stall-'));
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

async function startPlayback(): Promise<void> {
    const result = await media.playNow(
        sourceId,
        detail.itemId,
        '1080p-8',
        'auto',
        { guildId: 'guild', voiceChannelId: 'voice' }
    );
    expect(result.ok).toBe(true);
    await vi.waitFor(() => expect(streaming.startOptions?.onStall).toBeTypeOf('function'));
}

describe('media stall recovery', () => {
    it('re-prepares at the current position, swaps the source, and limits attempts', async () => {
        await startPlayback();
        expect(streaming.prepCalls).toHaveLength(1);
        expect(streaming.startOptions?.stallTimeoutMs).toBeGreaterThan(0);

        await streaming.startOptions!.onStall!();
        expect(streaming.prepCalls).toHaveLength(2);
        expect(streaming.replaceUrls).toEqual(['http://provider.test/stream-2']);
        expect(streaming.stops).toBe(1);
        expect(streaming.prepCalls[1]?.sessionId).not.toBe(streaming.prepCalls[0]?.sessionId);
        expect(streaming.prepCalls[1]?.offsetSeconds).toBeGreaterThanOrEqual(0);
        expect(media.getCurrentItem()?.itemId).toBe(detail.itemId);

        await streaming.startOptions!.onStall!();
        expect(streaming.prepCalls).toHaveLength(3);
        expect(streaming.replaceUrls).toHaveLength(2);

        await streaming.startOptions!.onStall!();
        expect(streaming.prepCalls).toHaveLength(3);
        expect(streaming.replaceUrls).toHaveLength(2);

        const seeked = await media.seek(30);
        expect(seeked.ok).toBe(true);
        expect(streaming.prepCalls).toHaveLength(4);
        expect(streaming.prepCalls.at(-1)?.offsetSeconds).toBe(30);
        expect(streaming.replaceUrls).toHaveLength(3);

        await streaming.startOptions!.onStall!();
        expect(streaming.prepCalls).toHaveLength(5);
        expect(streaming.replaceUrls).toHaveLength(4);
    });

    it('ignores stalls while paused', async () => {
        await startPlayback();
        streaming.pauseResult = true;
        const paused = await media.pause();
        expect(paused.ok).toBe(true);

        await streaming.startOptions!.onStall!();
        expect(streaming.prepCalls).toHaveLength(1);
        expect(streaming.replaceUrls).toHaveLength(0);
    });

    it('does not update playback when the media stream is inactive', async () => {
        streaming.replaceResult = false;
        await startPlayback();

        await streaming.startOptions!.onStall!();
        expect(streaming.prepCalls).toHaveLength(2);
        expect(streaming.replaceUrls).toEqual(['http://provider.test/stream-2']);
        expect(streaming.stops).toBe(1);
        expect(media.getCurrentItem()?.itemId).toBe(detail.itemId);
        expect(media.getQueue()[0]?.status).toBe('playing');
    });
});
