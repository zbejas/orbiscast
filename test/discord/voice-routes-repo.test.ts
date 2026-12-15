import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseConnection } from '../../src/modules/database/client';
import {
    getGuildSettings,
    listGuildSettings,
    setGuildVoiceRoutes,
    upsertGuildSettings,
} from '../../src/modules/database/repo';

let dir: string;
let connection: DatabaseConnection;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-voice-routes-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
});

afterEach(() => {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('guild voice routes repository', () => {
    it('defaults to empty routes and preserves roles and enabled state on updates', () => {
        expect(getGuildSettings(connection.db, 'guild-1')).toEqual({
            guildId: 'guild-1',
            allowedRoleIds: [],
            enabled: true,
            voiceRoutes: {},
        });

        upsertGuildSettings(connection.db, 'guild-1', ['role-1', 'role-2'], false);
        const saved = setGuildVoiceRoutes(connection.db, 'guild-1', {
            nfl: '111111111111111111',
            nba: '222222222222222222',
        });

        expect(saved).toEqual({
            guildId: 'guild-1',
            allowedRoleIds: ['role-1', 'role-2'],
            enabled: false,
            voiceRoutes: {
                nfl: '111111111111111111',
                nba: '222222222222222222',
            },
        });
        expect(getGuildSettings(connection.db, 'guild-1')).toEqual(saved);
    });

    it('preserves existing routes when upsert changes only roles', () => {
        setGuildVoiceRoutes(connection.db, 'guild-1', {
            nfl: '111111111111111111',
            default: '999999999999999999',
        });
        upsertGuildSettings(connection.db, 'guild-1', ['role-3'], true);

        const settings = getGuildSettings(connection.db, 'guild-1');
        expect(settings.allowedRoleIds).toEqual(['role-3']);
        expect(settings.enabled).toBe(true);
        expect(settings.voiceRoutes).toEqual({
            nfl: '111111111111111111',
            default: '999999999999999999',
        });

        upsertGuildSettings(connection.db, 'guild-1', ['role-3'], true, {
            wnba: '333333333333333333',
        });
        expect(getGuildSettings(connection.db, 'guild-1').voiceRoutes).toEqual({
            wnba: '333333333333333333',
        });
    });

    it('parses stored routes safely and drops unknown or malformed entries', () => {
        setGuildVoiceRoutes(connection.db, 'guild-1', { nfl: '111111111111111111' });
        connection.sqlite
            .prepare('UPDATE discord_guild_settings SET voice_routes = ? WHERE guild_id = ?')
            .run(
                JSON.stringify({
                    nba: '222222222222222222',
                    unknown: '333333333333333333',
                    nfl: 42,
                    default: '  ',
                }),
                'guild-1'
            );

        expect(getGuildSettings(connection.db, 'guild-1').voiceRoutes).toEqual({
            nba: '222222222222222222',
        });

        connection.sqlite
            .prepare('UPDATE discord_guild_settings SET voice_routes = ? WHERE guild_id = ?')
            .run('{not-json', 'guild-1');
        expect(getGuildSettings(connection.db, 'guild-1').voiceRoutes).toEqual({});

        connection.sqlite
            .prepare('UPDATE discord_guild_settings SET voice_routes = ? WHERE guild_id = ?')
            .run('["nfl"]', 'guild-1');
        expect(listGuildSettings(connection.db)[0]?.voiceRoutes).toEqual({});
    });

    it('lists every guild with parsed routes', () => {
        setGuildVoiceRoutes(connection.db, 'guild-a', { epl: '555555555555555555' });
        setGuildVoiceRoutes(connection.db, 'guild-b', { default: '666666666666666666' });

        const rows = listGuildSettings(connection.db);
        expect(rows).toHaveLength(2);
        expect(rows.find(row => row.guildId === 'guild-a')?.voiceRoutes).toEqual({
            epl: '555555555555555555',
        });
        expect(rows.find(row => row.guildId === 'guild-b')?.voiceRoutes).toEqual({
            default: '666666666666666666',
        });
    });
});
