import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseConnection } from '../src/modules/database/client';
import {
    createSource,
    getChannelById,
    listGroupVisibility,
    queryChannels,
    replaceSourceChannels,
    setChannelVisibility,
    setGroupVisibility,
} from '../src/modules/database/repo';

let dir: string;
let connection: DatabaseConnection;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-groups-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
});

afterEach(() => {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('group visibility', () => {
    it('stores defaults per source and lists group counts with null defaults', () => {
        const source = createSource(connection.db, {
            name: 'Alpha',
            playlistUrl: 'http://example.com/alpha.m3u',
        });
        const other = createSource(connection.db, {
            name: 'Beta',
            playlistUrl: 'http://example.com/beta.m3u',
        });

        replaceSourceChannels(connection.db, source.id, [
            { stableKey: 'news-1', name: 'News One', groupTitle: 'News', streamUrl: 'http://example.com/1' },
            { stableKey: 'news-2', name: 'News Two', groupTitle: 'News', streamUrl: 'http://example.com/2' },
            { stableKey: 'sport-1', name: 'Sport One', groupTitle: 'Sports', streamUrl: 'http://example.com/3' },
        ]);
        replaceSourceChannels(connection.db, other.id, [
            { stableKey: 'news-1', name: 'Other News', groupTitle: 'News', streamUrl: 'http://example.com/4' },
        ]);

        const initial = listGroupVisibility(connection.db, source.id);
        expect(initial).toHaveLength(2);
        expect(initial.find(entry => entry.group === 'News')).toMatchObject({
            sourceId: source.id,
            sourceName: 'Alpha',
            group: 'News',
            visible: null,
            channelCount: 2,
            visibleCount: 0,
        });
        expect(initial.every(entry => entry.visible === null)).toBe(true);

        const updated = setGroupVisibility(connection.db, source.id, 'News', true);
        expect(updated).toBe(2);

        const afterToggle = listGroupVisibility(connection.db, source.id);
        expect(afterToggle.find(entry => entry.group === 'News')).toMatchObject({
            visible: true,
            channelCount: 2,
            visibleCount: 2,
        });
        expect(afterToggle.find(entry => entry.group === 'Sports')).toMatchObject({
            visible: null,
            channelCount: 1,
            visibleCount: 0,
        });

        const otherGroups = listGroupVisibility(connection.db, other.id);
        expect(otherGroups.find(entry => entry.group === 'News')).toMatchObject({
            visible: null,
            channelCount: 1,
            visibleCount: 0,
        });

        const allGroups = listGroupVisibility(connection.db);
        expect(allGroups).toHaveLength(3);
        const newsRows = queryChannels(connection.db, {
            sourceId: source.id,
            group: 'News',
            visibility: 'visible',
        });
        expect(newsRows.total).toBe(2);
    });

    it('new channels inherit the group default while existing flags survive refresh', () => {
        const source = createSource(connection.db, {
            name: 'Source',
            playlistUrl: 'http://example.com/source.m3u',
        });

        replaceSourceChannels(connection.db, source.id, [
            { stableKey: 'keep-hidden', name: 'Keep Hidden', groupTitle: 'News', streamUrl: 'http://example.com/a' },
            { stableKey: 'keep-shown', name: 'Keep Shown', groupTitle: 'News', streamUrl: 'http://example.com/b' },
            { stableKey: 'move-group', name: 'Move Group', groupTitle: 'News', streamUrl: 'http://example.com/c' },
        ]);

        setGroupVisibility(connection.db, source.id, 'News', true);
        const channels = queryChannels(connection.db, { sourceId: source.id, pageSize: 50 }).items;
        const hidden = channels.find(channel => channel.name === 'Keep Hidden');
        const moveGroup = channels.find(channel => channel.name === 'Move Group');
        expect(hidden && moveGroup).toBeTruthy();
        setChannelVisibility(connection.db, [hidden!.id, moveGroup!.id], false);

        setGroupVisibility(connection.db, source.id, 'Sports', true);

        replaceSourceChannels(connection.db, source.id, [
            { stableKey: 'keep-hidden', name: 'Keep Hidden', groupTitle: 'News', streamUrl: 'http://example.com/a' },
            { stableKey: 'keep-shown', name: 'Keep Shown', groupTitle: 'News', streamUrl: 'http://example.com/b' },
            { stableKey: 'move-group', name: 'Move Group', groupTitle: 'Sports', streamUrl: 'http://example.com/c' },
            { stableKey: 'new-news', name: 'New News', groupTitle: 'News', streamUrl: 'http://example.com/d' },
            { stableKey: 'new-sport', name: 'New Sport', groupTitle: 'Sports', streamUrl: 'http://example.com/e' },
            { stableKey: 'new-other', name: 'New Other', groupTitle: 'Other', streamUrl: 'http://example.com/f' },
        ]);

        const refreshed = queryChannels(connection.db, { sourceId: source.id, pageSize: 50 }).items;
        expect(refreshed.find(channel => channel.name === 'Keep Hidden')?.visible).toBe(false);
        expect(refreshed.find(channel => channel.name === 'Keep Shown')?.visible).toBe(true);
        expect(refreshed.find(channel => channel.name === 'Move Group')?.visible).toBe(false);
        expect(refreshed.find(channel => channel.name === 'New News')?.visible).toBe(true);
        expect(refreshed.find(channel => channel.name === 'New Sport')?.visible).toBe(true);
        expect(refreshed.find(channel => channel.name === 'New Other')?.visible).toBe(false);

        const stored = refreshed.find(channel => channel.name === 'New News');
        expect(stored ? getChannelById(connection.db, stored.id)?.visible : undefined).toBe(true);
    });

    it('toggling a group off hides every channel in that group and updates the default', () => {
        const source = createSource(connection.db, {
            name: 'Source',
            playlistUrl: 'http://example.com/source.m3u',
        });
        replaceSourceChannels(connection.db, source.id, [
            { stableKey: 'a', name: 'A', groupTitle: 'News', streamUrl: 'http://example.com/a' },
            { stableKey: 'b', name: 'B', groupTitle: 'News', streamUrl: 'http://example.com/b' },
        ]);
        const ids = queryChannels(connection.db, { sourceId: source.id, pageSize: 50 }).items.map(
            channel => channel.id
        );
        setChannelVisibility(connection.db, ids, true);

        expect(setGroupVisibility(connection.db, source.id, 'News', false)).toBe(2);
        const list = listGroupVisibility(connection.db, source.id);
        expect(list[0]).toMatchObject({ visible: false, channelCount: 2, visibleCount: 0 });
        const rows = queryChannels(connection.db, { sourceId: source.id, pageSize: 50 }).items;
        expect(rows.every(channel => channel.visible === false)).toBe(true);
    });

    it('groups and toggles legacy channels with padded group titles', () => {
        const source = createSource(connection.db, {
            name: 'Source',
            playlistUrl: 'http://example.com/source.m3u',
        });
        replaceSourceChannels(connection.db, source.id, [
            { stableKey: 'a', name: 'A', groupTitle: '  News  ', streamUrl: 'http://example.com/a' },
            { stableKey: 'b', name: 'B', groupTitle: ' News', streamUrl: 'http://example.com/b' },
            { stableKey: 'c', name: 'C', groupTitle: '   ', streamUrl: 'http://example.com/c' },
        ]);

        const initial = listGroupVisibility(connection.db, source.id);
        expect(initial).toHaveLength(1);
        expect(initial[0]).toMatchObject({
            group: 'News',
            visible: null,
            channelCount: 2,
            visibleCount: 0,
        });

        expect(setGroupVisibility(connection.db, source.id, ' News ', true)).toBe(2);
        const after = listGroupVisibility(connection.db, source.id);
        expect(after[0]).toMatchObject({
            group: 'News',
            visible: true,
            channelCount: 2,
            visibleCount: 2,
        });

        const rows = queryChannels(connection.db, { sourceId: source.id, pageSize: 50 }).items;
        expect(rows.find(channel => channel.name === 'A')?.visible).toBe(true);
        expect(rows.find(channel => channel.name === 'B')?.visible).toBe(true);
        expect(rows.find(channel => channel.name === 'C')?.visible).toBe(false);

        expect(setGroupVisibility(connection.db, source.id, '   ', true)).toBe(0);
    });
});
