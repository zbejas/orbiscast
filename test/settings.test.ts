import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, type DatabaseConnection } from '../src/modules/database/client';
import { loadOrCreateKeys } from '../src/utils/crypto';
import { SettingsService } from '../src/modules/settings';

let dir: string;
let connection: DatabaseConnection;
let settings: SettingsService;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbiscast-settings-'));
    connection = openDatabase(dir);
    runMigrations(connection.db);
    const keys = loadOrCreateKeys(dir);
    settings = new SettingsService(connection.db, keys);
    settings.init();
});

afterEach(() => {
    connection.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('settings service', () => {
    it('writes defaults and generates a Plex client identifier', () => {
        const publicSettings = settings.getPublic();

        expect(publicSettings.auth.enabled).toBe(false);
        expect(settings.getPlexConfig().channelName).toBe('Plex');
        expect(settings.getPlexConfig().defaultQuality).toBe('1080p-8');
        expect(publicSettings.stream.bitrateVideo).toBe(3500);
        expect(publicSettings.stream.bitrateVideoMax).toBe(4500);
        expect(publicSettings.stream.ffmpegProfile).toBe('default');
        expect(publicSettings.stream.ffmpegMediaProfile).toBe('default');
        expect(publicSettings.playback).toEqual({
            autoplayNextEpisode: false,
            autoSkipIntro: false,
            subtitlePlaybackEnabled: true,
        });
        expect(publicSettings.announcements).toEqual({ enabled: false, channelId: '' });
        expect(publicSettings.logLevel).toBe('info');
        expect(settings.getPlexClientIdentifier()).toMatch(/[0-9a-f-]{36}/);
    });

    it('encrypts tokens and returns masked values', () => {
        settings.update({
            discord: { botToken: 'bot-token-1234', userToken: 'user-token-5678' },
            plex: { token: 'plex-token-9999' },
        });

        expect(settings.getDiscordTokens()).toEqual({
            botToken: 'bot-token-1234',
            userToken: 'user-token-5678',
        });
        expect(settings.getPlexToken()).toBe('plex-token-9999');
        expect(settings.getPlexConfig().tokenLast4).toBe('9999');
        expect(settings.getPlexConfig().tokenSet).toBe(true);

        const raw = connection.sqlite
            .prepare('select value from settings where key = ?')
            .get('discord') as { value: string };
        expect(raw.value).not.toContain('bot-token-1234');
        expect(raw.value).not.toContain('user-token-5678');
    });

    it('persists updates across instances', () => {
        settings.update({
            stream: { bitrateVideo: 9000, minimizeLatency: false },
            playback: { autoplayNextEpisode: true, autoSkipIntro: true },
            ui: { timezone: 'Europe/Ljubljana', logLevel: 'debug' },
            auth: { enabled: true },
        });

        const reloaded = new SettingsService(connection.db, loadOrCreateKeys(dir));
        const publicSettings = reloaded.getPublic();

        expect(publicSettings.stream.bitrateVideo).toBe(9000);
        expect(publicSettings.stream.minimizeLatency).toBe(false);
        expect(publicSettings.playback).toEqual({
            autoplayNextEpisode: true,
            autoSkipIntro: true,
            subtitlePlaybackEnabled: true,
        });
        expect(publicSettings.timezone).toBe('Europe/Ljubljana');
        expect(publicSettings.logLevel).toBe('debug');
        expect(publicSettings.auth.enabled).toBe(true);
    });

    it('updates playback preferences without resetting the other toggle', () => {
        settings.update({ playback: { autoplayNextEpisode: true, autoSkipIntro: true } });
        settings.update({ playback: { autoplayNextEpisode: false } });

        expect(settings.getPlayback()).toEqual({
            autoplayNextEpisode: false,
            autoSkipIntro: true,
            subtitlePlaybackEnabled: true,
        });
    });

    it('keeps omitted stream fields when applying a partial stream update', () => {
        settings.update({
            stream: {
                bitrateVideo: 7000,
                bitrateVideoMax: 9500,
                minimizeLatency: false,
                ffmpegProfile: 'recommended',
                ffmpegMediaProfile: 'smooth',
            },
        });

        settings.update({ stream: { bitrateVideo: 9000 } });

        expect(settings.getStream()).toMatchObject({
            bitrateVideo: 9000,
            bitrateVideoMax: 9500,
            minimizeLatency: false,
            ffmpegProfile: 'recommended',
            ffmpegMediaProfile: 'smooth',
        });
        expect(() => settings.update({ stream: { bitrateVideo: 100 } })).toThrow();
    });

    it('keeps omitted announcement fields when applying a partial announcement update', () => {
        settings.update({ announcements: { enabled: true, channelId: '123456789012345678' } });

        settings.update({ announcements: { enabled: true } });
        expect(settings.getAnnouncements()).toEqual({
            enabled: true,
            channelId: '123456789012345678',
        });

        settings.update({ announcements: { channelId: '987654321098765432' } });
        expect(settings.getAnnouncements()).toEqual({
            enabled: true,
            channelId: '987654321098765432',
        });

        expect(() => settings.update({ announcements: { channelId: 'not-numeric' } })).toThrow();
    });

    it('rejects invalid partial auth updates', () => {
        expect(() =>
            settings.update({ auth: { enabled: 'yes' as never } })
        ).toThrow();
        expect(settings.getPublic().auth.enabled).toBe(false);
    });

    it('persists FFmpeg profiles and maps legacy profile names to default', () => {
        settings.update({
            stream: { ffmpegProfile: 'recommended', ffmpegMediaProfile: 'smooth' },
        });
        expect(settings.getStream().ffmpegProfile).toBe('recommended');
        expect(settings.getStream().ffmpegMediaProfile).toBe('smooth');

        const reloaded = new SettingsService(connection.db, loadOrCreateKeys(dir));
        expect(reloaded.getStream().ffmpegProfile).toBe('recommended');
        expect(reloaded.getStream().ffmpegMediaProfile).toBe('smooth');

        settings.update({ stream: { ffmpegProfile: 'segmentarr' as never } });
        expect(settings.getStream().ffmpegProfile).toBe('default');
        settings.update({ stream: { ffmpegMediaProfile: 'custom' as never } });
        expect(settings.getStream().ffmpegMediaProfile).toBe('default');

        expect(() =>
            settings.update({ stream: { ffmpegProfile: 'invalid' as never } })
        ).toThrow();
    });

    it('validates stream bounds with the backend limits', () => {
        settings.update({
            stream: {
                bitrateVideo: 50_000,
                bitrateVideoMax: 50_000,
                defaultStreamTimeout: 720,
            },
        });
        expect(settings.getStream().bitrateVideo).toBe(50_000);
        expect(settings.getStream().defaultStreamTimeout).toBe(720);

        expect(() => settings.update({ stream: { bitrateVideo: 50_001 } })).toThrow();
        expect(() => settings.update({ stream: { bitrateVideoMax: 50_001 } })).toThrow();
        expect(() => settings.update({ stream: { defaultStreamTimeout: 721 } })).toThrow();
        expect(() => settings.update({ stream: { defaultStreamTimeout: 0 } })).toThrow();
    });

    it('persists the media source tab order in settings', () => {
        settings.setMediaSourceOrder([7, 3, 7, -1, 0]);
        expect(settings.getUi().mediaSourceOrder).toEqual([7, 3]);

        settings.update({ ui: { timezone: 'UTC' } });
        expect(settings.getUi().mediaSourceOrder).toEqual([7, 3]);

        const reloaded = new SettingsService(connection.db, loadOrCreateKeys(dir));
        expect(reloaded.getUi().mediaSourceOrder).toEqual([7, 3]);
    });

    it('keeps three recent voice channels without duplicates', () => {
        settings.setRecentVoiceChannels([
            { guildId: 'g1', guildName: 'Guild 1', channelId: 'c1', channelName: 'General' },
            { guildId: 'g1', guildName: 'Guild 1', channelId: 'c2', channelName: 'Cinema' },
            { guildId: 'g1', guildName: 'Guild 1', channelId: 'c1', channelName: 'General' },
            { guildId: 'g2', guildName: 'Guild 2', channelId: 'c3', channelName: 'Voice' },
            { guildId: 'g2', guildName: 'Guild 2', channelId: 'c4', channelName: 'Extra' },
        ]);

        expect(settings.getPublic().recentVoiceChannels).toEqual([
            { guildId: 'g1', guildName: 'Guild 1', channelId: 'c1', channelName: 'General' },
            { guildId: 'g1', guildName: 'Guild 1', channelId: 'c2', channelName: 'Cinema' },
            { guildId: 'g2', guildName: 'Guild 2', channelId: 'c3', channelName: 'Voice' },
        ]);

        const reloaded = new SettingsService(connection.db, loadOrCreateKeys(dir));
        expect(reloaded.getPublic().recentVoiceChannels).toHaveLength(3);
    });

    it('rejects invalid quality values', () => {
        expect(() => settings.update({ plex: { defaultQuality: '8k' as never } })).toThrow();
    });

    it('imports legacy FFmpeg profile environment variables once', async () => {
        const { writeFileSync } = await import('node:fs');
        const { importLegacyEnv } = await import('../src/modules/setup/import-env');
        const envDir = mkdtempSync(join(tmpdir(), 'orbiscast-settings-env-'));
        const envConnection = openDatabase(envDir);
        try {
            runMigrations(envConnection.db);
            const envSettings = new SettingsService(envConnection.db, loadOrCreateKeys(envDir));
            writeFileSync(
                join(envDir, '.env'),
                [
                    'FFMPEG_PROFILE=recommended',
                    'FFMPEG_MEDIA_PROFILE=smooth',
                    'MINIMIZE_LATENCY=true',
                ].join('\n')
            );
            const result = importLegacyEnv({
                db: envConnection.db,
                sqlite: envConnection.sqlite,
                settings: envSettings,
                cwd: envDir,
            });
            expect(result.imported).toBe(true);
            expect(envSettings.getStream().ffmpegProfile).toBe('recommended');
            expect(envSettings.getStream().ffmpegMediaProfile).toBe('smooth');
            expect(envSettings.getStream().minimizeLatency).toBe(true);
        } finally {
            envConnection.close();
            rmSync(envDir, { recursive: true, force: true });
        }
    });

    it('clears a token with an empty string', () => {
        settings.update({ plex: { token: 'plex-token-9999' } });
        settings.update({ plex: { token: '' } });

        expect(settings.getPlexToken()).toBeNull();
        expect(settings.getPlexConfig().tokenSet).toBe(false);
    });
});
