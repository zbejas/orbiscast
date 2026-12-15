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
import { getMediaHistoryItem } from '../../src/modules/database/repo';
import type { MediaItemDetail, MediaProvider } from '../../src/modules/media/types';

const streaming = vi.hoisted(() => ({
    prepCalls: [] as Array<{
        offsetSeconds: number;
        subtitleStreamIndex: number | null;
        sessionId: string;
    }>,
    replaceUrls: [] as string[],
    replaceResult: true,
    pauseResult: true,
    pauseCalls: 0,
    stops: 0,
    nextStreamId: 1,
}));

vi.mock('../../src/modules/streaming', () => ({
    getViewerCount: () => 1,
    getViewers: () => [{ id: 'viewer', displayName: 'Viewer' }],
    getVoiceChannelInfo: () => null,
    joinVoiceChannel: async () => true,
    leaveVoiceChannel: async () => undefined,
    onViewerChange: () => () => undefined,
    pauseStreaming: () => {
        streaming.pauseCalls += 1;
        return streaming.pauseResult;
    },
    replaceMediaStreamingSource: async (url: string) => {
        streaming.replaceUrls.push(url);
        return streaming.replaceResult;
    },
    resumeStreaming: () => true,
    setStreamSettings: () => undefined,
    startMediaStreaming: () =>
        new Promise<{ aborted: boolean; error: string | null }>(() => undefined),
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
    itemId: 'episode-1',
    libraryKey: 'shows',
    type: 'episode',
    title: 'Pilot',
    showTitle: 'Show',
    seasonNumber: 1,
    episodeNumber: 1,
    year: 2024,
    durationMs: 600_000,
    summary: null,
    genres: [],
    mediaSourceId: 'media-1',
    partId: 'part-1',
    showItemId: 'show-1',
    seasonItemId: 'season-1',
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
        {
            id: 43,
            index: 3,
            type: 'subtitle',
            codec: 'srt',
            language: 'Deutsch',
            displayTitle: 'Deutsch',
            default: false,
            forced: false,
            burnable: true,
        },
    ],
};

function fakeProvider(): MediaProvider {
    return {
        kind: 'plex',
        validate: async () => ({ name: 'Home', version: '1.0', userId: null, userName: null }),
        getLibraries: async () => [{ key: 'shows', title: 'Shows', type: 'show' }],
        getLibraryItems: async () => ({ items: [], total: 0 }),
        search: async () => [],
        getSeasons: async () => [],
        getEpisodes: async () => [],
        getAllEpisodes: async () => [detail],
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
let playback: PlaybackEngine;
let media: MediaService;
let sourceId: number;

beforeEach(async () => {
    streaming.prepCalls.length = 0;
    streaming.replaceUrls.length = 0;
    streaming.replaceResult = true;
    streaming.pauseResult = true;
    streaming.pauseCalls = 0;
    streaming.stops = 0;
    streaming.nextStreamId = 1;
    providers.provider = fakeProvider();
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-subtitle-toggle-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
    const events = new EventEmitter();
    settings = new SettingsService(connection.db, loadOrCreateKeys(dir), events);
    settings.init();
    playback = new PlaybackEngine(connection.db, settings, events);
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
    media.setLibraryEnabled(sourceId, 'shows', true);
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

async function startPlayback(subtitleMode: string): Promise<void> {
    const result = await media.playNow(
        sourceId,
        detail.itemId,
        '1080p-8',
        subtitleMode,
        { guildId: 'guild', voiceChannelId: 'voice' }
    );
    expect(result.ok).toBe(true);
}

describe('live subtitle playback toggle', () => {
    it('turns the active stream subtitles off and restores the stored track without changing stored mode', async () => {
        await startPlayback('43');
        expect(streaming.prepCalls.at(-1)?.subtitleStreamIndex).toBe(3);

        settings.update({ playback: { subtitlePlaybackEnabled: false } });
        await vi.waitFor(() => {
            expect(streaming.prepCalls).toHaveLength(2);
            expect(streaming.replaceUrls).toHaveLength(1);
        });
        expect(streaming.prepCalls.at(-1)?.subtitleStreamIndex).toBeNull();
        expect(streaming.prepCalls.at(-1)?.offsetSeconds).toBeGreaterThanOrEqual(0);
        expect(streaming.stops).toBe(1);
        expect(media.getQueue()[0]?.subtitleMode).toBe(43);
        expect(getMediaHistoryItem(connection.db, sourceId, detail.itemId)?.subtitleMode).toBe(43);

        settings.update({ playback: { subtitlePlaybackEnabled: true } });
        await vi.waitFor(() => {
            expect(streaming.prepCalls).toHaveLength(3);
            expect(streaming.replaceUrls).toHaveLength(2);
        });
        expect(streaming.prepCalls.at(-1)?.subtitleStreamIndex).toBe(3);
        expect(streaming.stops).toBe(2);
        expect(media.getQueue()[0]?.subtitleMode).toBe(43);
        expect(getMediaHistoryItem(connection.db, sourceId, detail.itemId)?.subtitleMode).toBe(43);
        expect(media.getCurrentItem()?.itemId).toBe(detail.itemId);
    });

    it('keeps paused playback paused while toggling subtitles off and on', async () => {
        await startPlayback('auto');
        expect(streaming.prepCalls.at(-1)?.subtitleStreamIndex).toBe(2);

        const paused = await media.pause();
        expect(paused.ok).toBe(true);
        expect(playback.getState().paused).toBe(true);

        settings.update({ playback: { subtitlePlaybackEnabled: false } });
        await vi.waitFor(() => {
            expect(streaming.prepCalls).toHaveLength(2);
        });
        expect(streaming.prepCalls.at(-1)?.subtitleStreamIndex).toBeNull();
        expect(playback.getState().paused).toBe(true);

        settings.update({ playback: { subtitlePlaybackEnabled: true } });
        await vi.waitFor(() => {
            expect(streaming.prepCalls).toHaveLength(3);
        });
        expect(streaming.prepCalls.at(-1)?.subtitleStreamIndex).toBe(2);
        expect(playback.getState().paused).toBe(true);
        expect(streaming.pauseCalls).toBeGreaterThanOrEqual(3);
        expect(media.getQueue()[0]?.subtitleMode).toBe('auto');
    });
});
