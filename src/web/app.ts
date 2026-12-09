import express, { type NextFunction, type Request, type Response, type RequestHandler } from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { z, ZodError } from 'zod';
import type { Db } from '../modules/database/client';
import {
    attachChannelGuide,
    createSource,
    deleteSource,
    getChannelById,
    getChannelDto,
    getGuildSettings,
    getSource,
    listChannelGroups,
    listChannelGroupSettings,
    setChannelGroupVisibility,
    listSources,
    listVisibleChannels,
    queryChannels,
    queryProgrammes,
    setChannelVisibility,
    updateSource,
    upsertGuildSettings,
} from '../modules/database/repo';
import type { SettingsService, SettingsUpdateInput } from '../modules/settings';
import type { IptvService } from '../modules/iptv/service';
import type { PlaybackEngine } from '../modules/playback/engine';
import type { DiscordService } from '../modules/discord/service';
import type { MediaService } from '../modules/media/service';
import { getLogs, subscribeLogs } from '../utils/log-bus';
import { configureLogger, getLogger } from '../utils/logger';
import { AuthSetupError, AuthValidationError } from '../modules/auth/setup';
import { AuthenticationRequiredError } from '../modules/auth';
import { PlexError } from '../modules/plex';
import { JellyfinError } from '../modules/jellyfin/client';
import { EmbyError } from '../modules/emby/client';
import { isAPIError } from 'better-auth/api';
import type { AuthAdapter } from './auth';
import type { MediaQuality, PlaybackStateDto, QueueItemDto } from '../shared/types';

const logger = getLogger();

export interface AppServices {
    dataDir: string;
    db: Db;
    settings: SettingsService;
    iptv: IptvService;
    playback: PlaybackEngine;
    media: MediaService;
    discord: DiscordService;
    events: EventEmitter;
    auth?: AuthAdapter;
}

const urlSchema = z.string().refine(value => {
    try {
        new URL(value);
        return true;
    } catch {
        return false;
    }
}, 'Invalid URL');

const sourceSchema = z.object({
    name: z.string().min(1).max(120),
    playlistUrl: urlSchema,
    xmltvUrl: urlSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    refreshMinutes: z.number().int().min(1).max(10080).optional(),
});

const sourceUpdateSchema = sourceSchema.partial().extend({ id: z.number().int().optional() }).strict();

const visibilitySchema = z.object({
    ids: z.array(z.number().int().positive()).min(1).max(10000),
    visible: z.boolean(),
});

const tokenSchema = z
    .object({
        botToken: z.string().min(1).optional(),
        userToken: z.string().min(1).optional(),
    })
    .strict();

const guildSettingsSchema = z.object({
    allowedRoleIds: z.array(z.string()).max(250),
    enabled: z.boolean().optional(),
});

const playbackSchema = z.object({
    guildId: z.string().min(1),
    voiceChannelId: z.string().min(1),
});

const iptvPlaybackSchema = playbackSchema.extend({
    channelId: z.number().int().positive(),
    /** Omit to use the server's saved league/category routing. */
    voiceChannelId: z.string().min(1).optional(),
});

const mediaQualitySchema = z.enum(['720p-4', '1080p-8', '1080p-12', '4k-20']);

const subtitleModeSchema = z
    .union([z.literal('auto'), z.literal('off'), z.number().int()])
    .default('auto');

const mediaSourceSchema = z
    .object({
        kind: z.enum(['plex', 'jellyfin', 'emby']),
        name: z.string().min(1).max(120),
        serverUrl: urlSchema,
        token: z.string().min(1),
        channelName: z.string().min(1).max(80),
        idleMinutes: z.number().int().min(1).max(120).optional(),
        emptyGraceSeconds: z.number().int().min(0).max(600).optional(),
        defaultQuality: mediaQualitySchema.optional(),
        enabled: z.boolean().optional(),
    })
    .strict();

const mediaSourceUpdateSchema = mediaSourceSchema.partial().strict();

const mediaQueueSchema = z
    .object({
        sourceId: z.number().int().positive(),
        itemId: z.string().min(1),
        quality: mediaQualitySchema,
        subtitleMode: subtitleModeSchema,
    })
    .strict();

const mediaPlaySchema = playbackSchema
    .extend({
        sourceId: z.number().int().positive(),
        itemId: z.string().min(1),
        quality: mediaQualitySchema,
        subtitleMode: subtitleModeSchema,
        queueItemId: z.number().int().positive().nullable().optional(),
        startOver: z.boolean().optional(),
    })
    .strict();

/**
 * Builds the Express application. Kept as a factory so tests can inject a
 * temporary database and fake services.
 *
 * @param services - Runtime services
 * @returns Express application
 */
const GUIDE_TIME_ZONE = 'America/New_York';

function easternDayStart(day: string): number {
    const [year = 1970, month = 1, date = 1] = day.split('-').map(Number);
    const target = Date.UTC(year, month - 1, date);
    let instant = target;
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: GUIDE_TIME_ZONE,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const parts = Object.fromEntries(formatter.formatToParts(new Date(instant))
            .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
        const represented = Date.UTC(Number(parts['year'] ?? 1970), Number(parts['month'] ?? 1) - 1, Number(parts['day'] ?? 1), Number(parts['hour'] ?? 0), Number(parts['minute'] ?? 0), Number(parts['second'] ?? 0));
        instant += target - represented;
    }
    return instant;
}

function nextGuideDay(day: string): string {
    const [year = 1970, month = 1, date = 1] = day.split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, date + 1));
    return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

export function createApp(services: AppServices) {
    const app = express();
    const webDist = join(process.cwd(), 'web', 'dist');

    app.disable('x-powered-by');
    app.use(
        helmet({
            strictTransportSecurity: false,
            contentSecurityPolicy: {
                directives: {
                    defaultSrc: ["'self'"],
                    scriptSrc: ["'self'"],
                    styleSrc: ["'self'", "'unsafe-inline'"],
                    imgSrc: ["'self'", 'https:', 'http:', 'data:', 'blob:'],
                    mediaSrc: ["'self'"],
                    connectSrc: ["'self'"],
                    fontSrc: ["'self'", 'data:'],
                    objectSrc: ["'none'"],
                    frameAncestors: ["'none'"],
                    upgradeInsecureRequests: null,
                },
            },
        })
    );
    app.use(compression());
    app.use(express.json({ limit: '1mb' }));

    app.use('/api', (req, _res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            const origin = req.headers.origin;
            if (origin) {
                const host = req.headers.host;
                let sameOrigin = false;
                try {
                    sameOrigin = Boolean(host && new URL(origin).host === host);
                } catch {
                    sameOrigin = false;
                }
                const isDevOrigin =
                    process.env.NODE_ENV !== 'production' &&
                    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
                const allowed =
                    sameOrigin ||
                    isDevOrigin ||
                    services.settings.getUi().trustedOrigins.includes(origin);
                if (!allowed) {
                    _res.status(403).json({ error: { code: 'origin_rejected', message: 'Origin not allowed' } });
                    return;
                }
            }
        }
        next();
    });

    if (services.auth) {
        app.get('/api/auth/config', async (_req, res) => {
            const hasUser = await services.auth!.hasUser();
            res.json({ enabled: services.settings.isAuthEnabled(), hasUser });
        });

        app.post('/api/auth/enable', async (req, res) => {
            if (services.settings.isAuthEnabled()) {
                res.status(409).json({
                    error: { code: 'already_enabled', message: 'Auth is already enabled' },
                });
                return;
            }
            const schema = z.object({
                username: z.string().min(3).max(30),
                password: z.string().min(8).max(128),
            });
            const input = schema.parse(req.body);

            if (await services.auth!.hasUser()) {
                services.settings.update({ auth: { enabled: true } });
                res.json({ enabled: true, createdAdmin: false });
                return;
            }

            const admin = await services.auth!.createAdmin(input.username, input.password);
            services.settings.update({ auth: { enabled: true } });
            res.status(201).json({ enabled: true, createdAdmin: true, admin });
        });

        app.post('/api/auth/disable', async (req, res) => {
            if (!services.settings.isAuthEnabled()) {
                res.status(400).json({ error: { code: 'not_enabled', message: 'Auth is not enabled' } });
                return;
            }
            const session = await services.auth!.readSession(req.headers);
            if (!session) {
                res.status(401).json({
                    error: { code: 'authentication_required', message: 'Sign in to continue' },
                });
                return;
            }
            services.settings.update({ auth: { enabled: false } });
            res.json({ enabled: false });
        });

        app.get('/api/auth/session', async (req, res) => {
            const session = (await services.auth!.readSession(req.headers)) as {
                user?: { id: string; name: string };
            } | null;
            res.json({
                user: session?.user ? { id: session.user.id, name: session.user.name } : null,
            });
        });

        app.post('/api/auth/login', async (req, res) => {
            const schema = z.object({
                username: z.string().min(1),
                password: z.string().min(1),
            });
            const input = schema.parse(req.body);
            const result = await services.auth!.login(input.username, input.password);
            if (result.cookies.length > 0) {
                res.setHeader('set-cookie', result.cookies);
            }
            res.json({ user: result.user });
        });

        app.post('/api/auth/logout', async (req, res) => {
            try {
                const cookies = await services.auth!.logout(req.headers);
                if (cookies.length > 0) {
                    res.setHeader('set-cookie', cookies);
                }
            } catch {
                // A missing or expired session is already logged out.
            }
            res.status(204).end();
        });

        app.use('/api/auth', services.auth.handle);
    }

    app.use('/api', (req, res, next) => {
        if (!services.settings.isAuthEnabled()) {
            return next();
        }
        if (req.path === '/health' || req.path.startsWith('/auth')) {
            return next();
        }
        if (!services.auth) {
            res.status(503).json({
                error: { code: 'auth_unavailable', message: 'Auth is enabled but not initialized' },
            });
            return;
        }
        return services.auth.middleware(req, res, next);
    });

    app.get('/api/health', (_req, res) => {
        res.json({ ok: true, uptime: process.uptime(), version: process.env.npm_package_version ?? '0.0.0' });
    });

    app.get('/api/setup/status', (_req, res) => {
        const tokens = services.settings.getDiscordTokens();
        const status = services.discord.getStatus();
        const sources = listSources(services.db);
        const mediaSources = services.media.getSources();
        res.json({
            needsSetup: sources.length === 0 || !tokens.botToken || !tokens.userToken,
            discordConfigured: Boolean(tokens.botToken && tokens.userToken),
            discordValid: status.bot === 'online' && status.streamer === 'online',
            guildReady: status.streamerJoin.state === 'joined',
            botInviteUrl: status.botInviteUrl,
            sourcesConfigured: sources.length > 0,
            mediaConfigured: mediaSources.length > 0,
            mediaValid: mediaSources.some(source => source.connected),
            authEnabled: services.settings.isAuthEnabled(),
        });
    });

    app.get('/api/settings', (_req, res) => {
        res.json(services.settings.getPublic());
    });

    app.patch('/api/settings', async (req: Request, res: Response) => {
        const body = req.body as SettingsUpdateInput;
        if (body.auth?.enabled === true && services.auth && !(await services.auth.hasUser())) {
            res.status(400).json({
                error: {
                    code: 'auth_setup_required',
                    message: 'Create an admin account before enabling auth',
                },
            });
            return;
        }
        if (body.discord?.botToken || body.discord?.userToken) {
            const current = services.settings.getDiscordTokens();
            const validation = await services.discord.validateTokens(
                body.discord.botToken ?? current.botToken,
                body.discord.userToken ?? current.userToken
            );
            if (!validation.ok) {
                res.status(400).json({
                    error: { code: 'invalid_discord_token', message: validation.error ?? 'Invalid Discord token' },
                });
                return;
            }
        }

        const updated = services.settings.update(body);
        services.playback.reloadSettings();
        process.env.TZ = updated.timezone;
        configureLogger({ dataDir: services.dataDir, level: updated.logLevel });
        if (body.discord?.botToken || body.discord?.userToken) {
            void services.discord.reconnect();
        }
        res.json(updated);
    });

    app.post('/api/settings/recent-voice-channels', (req, res) => {
        const schema = z
            .object({
                channels: z
                    .array(
                        z.object({
                            guildId: z.string().min(1).max(64),
                            guildName: z.string().max(200).default(''),
                            channelId: z.string().min(1).max(64),
                            channelName: z.string().max(200).default(''),
                        })
                    )
                    .max(3),
            })
            .strict();
        const input = schema.parse(req.body);
        services.settings.setRecentVoiceChannels(input.channels);
        res.json(services.settings.getPublic());
    });

    app.get('/api/sources', (_req, res) => {
        const sources = listSources(services.db).map(source => ({
            ...source,
            refreshing: services.iptv.isRefreshing(source.id),
        }));
        res.json(sources);
    });

    app.post('/api/sources', (req, res) => {
        const input = sourceSchema.parse(req.body);
        const created = createSource(services.db, input);
        services.iptv.reschedule(created.id);
        void services.iptv.refreshSource(created.id);
        const dto = listSources(services.db).find(source => source.id === created.id);
        res.status(201).json(dto ? { ...dto, refreshing: true } : { ...created, refreshing: true });
    });

    app.patch('/api/sources/:id', (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        const existing = getSource(services.db, id);
        if (!existing) {
            res.status(404).json({ error: { code: 'not_found', message: 'Source not found' } });
            return;
        }
        const input = sourceUpdateSchema.parse(req.body);
        updateSource(services.db, id, input);
        services.iptv.reschedule(id);
        const dto = listSources(services.db).find(source => source.id === id);
        res.json(dto ? { ...dto, refreshing: services.iptv.isRefreshing(id) } : null);
    });

    app.delete('/api/sources/:id', (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        if (!getSource(services.db, id)) {
            res.status(404).json({ error: { code: 'not_found', message: 'Source not found' } });
            return;
        }
        services.iptv.removeSource(id);
        deleteSource(services.db, id);
        services.events.emit('sources', listSources(services.db));
        res.status(204).end();
    });

    app.post('/api/sources/:id/refresh', async (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        if (!getSource(services.db, id)) {
            res.status(404).json({ error: { code: 'not_found', message: 'Source not found' } });
            return;
        }
        const ok = await services.iptv.refreshSource(id, true);
        res.json({ ok, source: listSources(services.db).find(source => source.id === id) ?? null });
    });

    app.get('/api/channels', (req, res) => {
        const visibleParam = typeof req.query.visible === 'string' ? req.query.visible : undefined;
        const visibilityParam =
            req.query.visibility === 'visible' || req.query.visibility === 'hidden' || req.query.visibility === 'all'
                ? req.query.visibility
                : undefined;
        const result = queryChannels(services.db, {
            page: parseIntParam(req.query.page),
            pageSize: parseIntParam(req.query.pageSize),
            sourceId: parseIntParam(req.query.sourceId),
            visible: visibleParam === undefined ? undefined : visibleParam === 'true',
            visibility: visibilityParam,
            group: typeof req.query.group === 'string' ? req.query.group : undefined,
            q: typeof req.query.q === 'string' ? req.query.q : undefined,
            search: typeof req.query.search === 'string' ? req.query.search : undefined,
        });
        res.json({ ...result, items: attachChannelGuide(services.db, result.items) });
    });

    app.get('/api/channels/media', (_req, res) => {
        res.json(services.media.getChannels());
    });

    app.patch('/api/channels/visibility', (req, res) => {
        const input = visibilitySchema.parse(req.body);
        const changed = setChannelVisibility(services.db, input.ids, input.visible);
        services.events.emit('sources', listSources(services.db));
        res.json({ changed, updated: changed });
    });

    app.patch('/api/channels/:id/visibility', (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        const schema = z.object({ visible: z.boolean() });
        const input = schema.parse(req.body);
        const changed = setChannelVisibility(services.db, [id], input.visible);
        if (changed === 0) {
            res.status(404).json({ error: { code: 'not_found', message: 'Channel not found' } });
            return;
        }
        services.events.emit('sources', listSources(services.db));
        res.json(getChannelDto(services.db, id));
    });

    app.get('/api/channels/group-visibility', (req, res) => {
        const sourceId = parseIntParam(req.query.sourceId);
        res.json({ groups: listChannelGroupSettings(services.db, sourceId) });
    });

    app.patch('/api/channels/group-visibility', (req, res) => {
        const input = z.object({
            sourceId: z.number().int().positive(),
            group: z.string().min(1).max(255),
            visible: z.boolean(),
        }).strict().parse(req.body);
        if (!getSource(services.db, input.sourceId)) {
            res.status(404).json({ error: { code: 'not_found', message: 'Source not found' } });
            return;
        }
        const changed = setChannelGroupVisibility(services.db, input.sourceId, input.group, input.visible);
        services.events.emit('sources', listSources(services.db));
        res.json({ changed, groups: listChannelGroupSettings(services.db, input.sourceId) });
    });

    app.get('/api/channels/groups', (req, res) => {
        const sourceId = parseIntParam(req.query.sourceId);
        res.json({ groups: listChannelGroups(services.db, sourceId) });
    });

    app.get('/api/guide', (req, res) => {
        const day = typeof req.query.day === 'string' ? req.query.day : new Intl.DateTimeFormat('en-CA', { timeZone: GUIDE_TIME_ZONE }).format(new Date());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
            res.status(400).json({ error: { code: 'invalid_day', message: 'day must be YYYY-MM-DD' } });
            return;
        }
        const dayStart = easternDayStart(day);
        const dayEnd = easternDayStart(nextGuideDay(day));
        const channels = queryChannels(services.db, {
            visibility: 'visible',
            pageSize: 200,
        }).items;
        const tvgIds = channels
            .map(channel => channel.tvgId)
            .filter((tvgId): tvgId is string => Boolean(tvgId));
        const rows =
            tvgIds.length > 0
                ? queryProgrammes(services.db, {
                      start: Math.floor(dayStart / 1000),
                      end: Math.ceil(dayEnd / 1000),
                      channelTvgIds: tvgIds,
                  })
                : [];
        res.json({
            dayStart,
            dayEnd,
            channels,
            programmes: rows.map(row => ({
                id: row.id,
                sourceId: row.sourceId,
                channelTvgId: row.channelTvgId,
                title: row.title,
                description: row.description,
                start: row.startTimestamp * 1000,
                stop: row.stopTimestamp * 1000,
                category: row.category || null,
                icon: row.icon || null,
                image: row.image || null,
            })),
        });
    });

    app.get('/api/epg', (req, res) => {
        const now = Math.floor(Date.now() / 1000);
        const start = parseIntParam(req.query.start) ?? now;
        const end = parseIntParam(req.query.end) ?? now + 6 * 3600;
        const channelIds =
            typeof req.query.channelIds === 'string'
                ? req.query.channelIds.split(',').map(id => id.trim()).filter(Boolean)
                : undefined;
        const rows = queryProgrammes(services.db, {
            start,
            end,
            channelTvgIds: channelIds,
            sourceId: parseIntParam(req.query.sourceId),
        });
        res.json({ programmes: rows });
    });

    app.get('/api/discord/status', (_req, res) => {
        res.json(services.discord.getStatus());
    });

    app.post('/api/discord/validate', async (req, res) => {
        const input = tokenSchema.parse(req.body ?? {});
        const current = services.settings.getDiscordTokens();
        const result = await services.discord.validateTokens(
            input.botToken ?? current.botToken,
            input.userToken ?? current.userToken
        );
        if (!result.ok) {
            res.status(400).json({ error: { code: 'invalid_token', message: result.error ?? 'Invalid token' } });
            return;
        }
        res.json(services.discord.getStatus());
    });

    app.get('/api/discord/tokens', (_req, res) => {
        const stored = services.settings.getDiscord();
        res.json({
            botTokenSet: Boolean(stored.botTokenEncrypted),
            userTokenSet: Boolean(stored.userTokenEncrypted),
            botLast4: stored.botTokenLast4 || null,
            userLast4: stored.userTokenLast4 || null,
        });
    });

    app.post('/api/discord/tokens', async (req, res) => {
        const input = tokenSchema.parse(req.body);
        const current = services.settings.getDiscordTokens();
        const validation = await services.discord.validateTokens(
            input.botToken ?? current.botToken,
            input.userToken ?? current.userToken
        );
        if (!validation.ok) {
            res.status(400).json({ error: { code: 'invalid_token', message: validation.error } });
            return;
        }
        services.settings.update({ discord: { ...input } });
        await services.discord.reconnect();
        res.json(services.discord.getStatus());
    });

    app.put('/api/discord/tokens', async (req, res) => {
        const input = tokenSchema.parse(req.body);
        const current = services.settings.getDiscordTokens();
        const validation = await services.discord.validateTokens(
            input.botToken ?? current.botToken,
            input.userToken ?? current.userToken
        );
        if (!validation.ok) {
            res.status(400).json({ error: { code: 'invalid_token', message: validation.error } });
            return;
        }
        services.settings.update({ discord: { ...input } });
        await services.discord.reconnect();
        res.json(services.discord.getStatus());
    });

    app.post('/api/discord/reconnect', async (_req, res) => {
        await services.discord.reconnect();
        res.json(services.discord.getStatus());
    });

    app.post('/api/discord/streamer/join', (req, res) => {
        const input = z.object({ guildId: z.string().min(1).optional() }).parse(req.body ?? {});
        const status = services.discord.getStatus();
        if (status.bot !== 'online') {
            res.status(409).json({
                error: { code: 'bot_offline', message: 'Start the bot before adding the streaming account.' },
            });
            return;
        }
        if (status.streamer !== 'online') {
            res.status(409).json({
                error: {
                    code: 'streamer_offline',
                    message: 'Save a valid streamer token before adding the streaming account.',
                },
            });
            return;
        }
        if (input.guildId && !status.guilds.some(guild => guild.id === input.guildId)) {
            res.status(404).json({ error: { code: 'not_found', message: 'Guild not found' } });
            return;
        }

        services.discord.retryStreamerJoin(input.guildId);
        res.status(202).json(services.discord.getStatus());
    });

    app.get('/api/discord/guilds', (_req, res) => {
        res.json(services.discord.getStatus().guilds);
    });

    app.get('/api/discord/guilds/:id', (req, res) => {
        const guild = services.discord.getStatus().guilds.find(item => item.id === req.params.id);
        if (!guild) {
            res.status(404).json({ error: { code: 'not_found', message: 'Guild not found' } });
            return;
        }
        res.json({ ...guild, ...getGuildSettings(services.db, guild.id) });
    });

    app.patch('/api/discord/guilds/:id/settings', (req, res) => {
        const input = guildSettingsSchema.parse(req.body);
        const stored = upsertGuildSettings(
            services.db,
            req.params.id,
            input.allowedRoleIds,
            input.enabled ?? true
        );
        services.events.emit('discord', services.discord.getStatus());
        res.json(stored);
    });

    app.put('/api/discord/guilds/:id/roles', (req, res) => {
        const schema = z.object({ roleIds: z.array(z.string()).max(250) });
        const input = schema.parse(req.body);
        upsertGuildSettings(services.db, req.params.id, input.roleIds, true);
        services.events.emit('discord', services.discord.getStatus());
        const guild = services.discord.getStatus().guilds.find(item => item.id === req.params.id);
        if (!guild) {
            res.status(404).json({ error: { code: 'not_found', message: 'Guild not found' } });
            return;
        }
        res.json({ ...guild, allowedRoleIds: input.roleIds });
    });


    app.post('/api/discord/guilds/:id/voice-channels/:channelId/test', async (req, res) => {
        const guild = services.discord.getStatus().guilds.find(item => item.id === req.params.id);
        if (!guild) {
            res.status(404).json({ ok: false, message: 'Discord server is not connected.' });
            return;
        }
        const result = await services.discord.testVoiceChannel(req.params.id, req.params.channelId);
        res.status(result.ok ? 200 : 409).json(result);
    });

    app.put('/api/discord/guilds/:id/voice-routes', (req, res) => {
        const guild = services.discord.getStatus().guilds.find(item => item.id === req.params.id);
        if (!guild) {
            res.status(404).json({ error: { code: 'not_found', message: 'Discord server is not connected.' } });
            return;
        }
        const input = z.object({
            routes: z.record(z.string(), z.string().min(1).max(64)).default({}),
        }).strict().parse(req.body);
        const supported = new Set(['NFL', 'NCAAF', 'NBA', 'NCAAB', 'WNBA', 'NHL', 'MLB', 'EPL', 'ATP', 'WTA', 'Tennis', 'Other Sports', 'Live Stream']);
        const voiceIds = new Set(guild.voiceChannels.map(channel => channel.id));
        for (const [category, channelId] of Object.entries(input.routes)) {
            if (!supported.has(category)) {
                res.status(400).json({ error: { code: 'invalid_route_category', message: `Unsupported routing category: ${category}` } });
                return;
            }
            if (!voiceIds.has(channelId)) {
                res.status(409).json({
                    error: {
                        code: 'voice_channel_unavailable',
                        message: `The selected voice channel for ${category} is no longer available. Refresh Discord status and choose an active channel.`,
                    },
                });
                return;
            }
        }
        const current = getGuildSettings(services.db, guild.id);
        const stored = upsertGuildSettings(services.db, guild.id, current.allowedRoleIds, current.enabled, input.routes);
        services.events.emit('discord', services.discord.getStatus());
        res.json({ ...guild, ...stored });
    });

    app.get('/api/playback', (_req, res) => {
        res.json(services.playback.getState());
    });

    app.post('/api/playback/stop', async (_req, res) => {
        res.json(await services.playback.stop());
    });

    app.post('/api/playback/skip', async (_req, res) => {
        res.json(await services.playback.skip());
    });

    app.post('/api/playback/pause', async (_req, res) => {
        res.json(await services.playback.pause());
    });

    app.post('/api/playback/resume', async (_req, res) => {
        res.json(await services.playback.resume());
    });

    app.post('/api/playback/seek', async (req, res) => {
        const input = z.object({ seconds: z.number().min(0).max(86_400) }).parse(req.body);
        const result = await services.playback.seek(input.seconds);
        if (!result.ok) {
            res.status(409).json({ error: { code: 'seek_failed', message: result.message } });
            return;
        }
        res.json(result);
    });

    app.post('/api/playback/iptv', async (req, res) => {
        const input = iptvPlaybackSchema.parse(req.body);
        const channel = getChannelById(services.db, input.channelId);
        if (!channel || !channel.visible) {
            res.status(404).json({ error: { code: 'not_found', message: 'Channel not found or not visible' } });
            return;
        }
        const guild = services.discord.getStatus().guilds.find(item => item.id === input.guildId);
        if (!guild) {
            res.status(404).json({ error: { code: 'guild_unavailable', message: 'Discord server is no longer available.' } });
            return;
        }
        const now = Math.floor(Date.now() / 1000);
        const programme = channel.tvgId
            ? queryProgrammes(services.db, { start: now, end: now, channelTvgIds: [channel.tvgId] })
                .find(item => item.startTimestamp <= now && item.stopTimestamp >= now)
            : undefined;
        const category = programme?.category || channel.groupTitle || channel.name;
        const voiceChannelId = input.voiceChannelId ?? services.discord.resolveVoiceChannel(input.guildId, category, `${channel.name} ${programme?.title ?? ''} ${channel.groupTitle ?? ''}`);
        const voiceChannel = guild.voiceChannels.find(item => item.id === voiceChannelId);
        if (!voiceChannel) {
            res.status(409).json({
                error: {
                    code: input.voiceChannelId ? 'voice_channel_unavailable' : 'voice_route_not_configured',
                    message: input.voiceChannelId
                        ? 'That Discord voice channel is no longer available. Refresh Discord status and choose an active channel.'
                        : 'No active voice channel is configured for this programme category. Configure league and Live Stream destinations in Discord settings.',
                },
            });
            return;
        }
        const result = await services.playback.playIptv(
            {
                id: channel.id,
                name: channel.name,
                tvgId: channel.tvgId,
                logo: channel.logo,
                group: channel.groupTitle,
                url: channel.streamUrl,
            },
            { guildId: input.guildId, voiceChannelId: voiceChannel.id }
        );
        res.status(result.ok ? 200 : 409).json(result);
    });

    app.post('/api/playback/media', async (req, res) => {
        const input = playbackSchema.parse(req.body);
        const result = await services.playback.playMedia(input);
        res.status(result.ok ? 200 : 409).json(result);
    });

    app.get('/api/media/sources', (_req, res) => {
        res.json(services.media.getSources());
    });

    app.post('/api/media/sources/order', (req, res) => {
        const schema = z
            .object({ ids: z.array(z.number().int().positive()).max(500) })
            .strict();
        const input = schema.parse(req.body);
        res.json(services.media.reorderSources(input.ids));
    });

    app.post('/api/media/sources', async (req, res) => {
        const input = mediaSourceSchema.parse(req.body);
        const source = await services.media.createSource(input);
        res.status(201).json(source);
    });

    app.patch('/api/media/sources/:id', async (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        const input = mediaSourceUpdateSchema.parse(req.body);
        const source = await services.media.updateSource(id, input);
        res.json(source);
    });

    app.delete('/api/media/sources/:id', async (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        await services.media.deleteSource(id);
        res.status(204).end();
    });

    app.post('/api/media/sources/:id/validate', async (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        res.json(await services.media.connect(id));
    });

    app.get('/api/media/sources/:id/libraries', (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        res.json(services.media.getLibraries(id));
    });

    app.patch('/api/media/sources/:id/libraries/:key', (req, res) => {
        const id = Number.parseInt(req.params.id, 10);
        const schema = z.object({ enabled: z.boolean() });
        const input = schema.parse(req.body);
        res.json(services.media.setLibraryEnabled(id, req.params.key ?? '', input.enabled));
    });

    app.get('/api/media/sources/:id/items', async (req, res) => {
        const sourceId = Number.parseInt(req.params.id, 10);
        const library = typeof req.query.library === 'string' ? req.query.library : '';
        const search = typeof req.query.search === 'string' ? req.query.search : '';
        if (search.trim()) {
            const items = await services.media.search(sourceId, search.trim());
            const filtered = library ? items.filter(item => item.libraryKey === library) : items;
            res.json({ items: filtered, total: filtered.length, start: 0, size: filtered.length });
            return;
        }
        if (!library) {
            res.json({ items: [], total: 0, start: 0, size: 0 });
            return;
        }
        const start = Math.max(0, parseIntParam(req.query.start) ?? 0);
        const size = Math.min(200, Math.max(1, parseIntParam(req.query.size) ?? 200));
        const page = await services.media.getLibraryItems(sourceId, library, start, size);
        res.json({ items: page.items, total: page.total, start, size });
    });

    app.get('/api/media/items/:sourceId/:itemId/children', async (req, res) => {
        const sourceId = Number.parseInt(req.params.sourceId, 10);
        res.json(await services.media.getChildren(sourceId, req.params.itemId ?? ''));
    });

    app.get('/api/media/items/:sourceId/:itemId', async (req, res) => {
        const sourceId = Number.parseInt(req.params.sourceId, 10);
        res.json(await services.media.getItem(sourceId, req.params.itemId ?? ''));
    });

    app.get('/api/media/thumb/:sourceId/:itemId', async (req, res) => {
        const sourceId = Number.parseInt(req.params.sourceId, 10);
        const width = parseIntParam(req.query.width);
        const height = parseIntParam(req.query.height);
        const image = await services.media.fetchThumbnail(sourceId, req.params.itemId ?? '', width, height);
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.type(image.contentType).send(image.body);
    });

    app.get('/api/media/playback/item', (_req, res) => {
        res.json(services.media.getCurrentItem());
    });

    app.post('/api/media/playback/subtitle', async (req, res) => {
        const schema = z.object({ mode: subtitleModeSchema }).strict();
        const input = schema.parse(req.body);
        const result = await services.media.setSubtitleMode(String(input.mode));
        res.status(result.ok ? 200 : 409).json(result);
    });

    app.get('/api/media/queue', (_req, res) => {
        res.json(services.media.getQueue());
    });

    app.get('/api/media/history', async (req, res) => {
        const limit = Math.min(50, Math.max(1, parseIntParam(req.query.limit) ?? 20));
        res.json(await services.media.getHistoryWithNext(limit));
    });

    app.delete('/api/media/history/:id', (req, res) => {
        const removed = services.media.removeHistory(Number.parseInt(req.params.id, 10));
        if (!removed) {
            res.status(404).json({ error: { code: 'not_found', message: 'History entry not found' } });
            return;
        }
        res.status(204).end();
    });

    app.post('/api/media/queue', async (req, res) => {
        const input = mediaQueueSchema.parse(req.body);
        const item = await services.media.addToQueue(
            input.sourceId,
            input.itemId,
            input.quality,
            String(input.subtitleMode)
        );
        res.status(201).json(item);
    });

    app.delete('/api/media/queue/:id', (req, res) => {
        const removed = services.media.removeQueueItem(Number.parseInt(req.params.id, 10));
        if (!removed) {
            res.status(404).json({ error: { code: 'not_found', message: 'Queue item not found' } });
            return;
        }
        res.status(204).end();
    });

    app.post('/api/media/queue/:id/move', (req, res) => {
        const schema = z.object({ direction: z.enum(['up', 'down']) });
        const input = schema.parse(req.body);
        res.json(services.media.moveQueueItem(Number.parseInt(req.params.id, 10), input.direction));
    });

    app.post('/api/media/queue/shuffle', (_req, res) => {
        res.json(services.media.shuffleQueue());
    });

    app.delete('/api/media/queue', (_req, res) => {
        services.media.clearQueue();
        res.status(204).end();
    });

    app.post('/api/media/queue/:id/play', async (req, res) => {
        const input = playbackSchema.parse(req.body);
        const result = await services.media.playQueueItem(Number.parseInt(req.params.id, 10), input);
        if (!result.ok) {
            res.status(409).json({ error: { code: 'playback_conflict', message: result.message } });
            return;
        }
        res.json(services.playback.getState());
    });

    app.post('/api/media/play', async (req, res) => {
        const input = mediaPlaySchema.parse(req.body);
        const target = { guildId: input.guildId, voiceChannelId: input.voiceChannelId };
        const result =
            input.queueItemId !== undefined && input.queueItemId !== null
                ? await services.media.playQueueItem(input.queueItemId, target)
                : await services.media.playNow(
                      input.sourceId,
                      input.itemId,
                      input.quality as MediaQuality,
                      String(input.subtitleMode),
                      target,
                      input.startOver ?? false
                  );
        if (!result.ok) {
            res.status(409).json({ error: { code: 'playback_conflict', message: result.message } });
            return;
        }
        res.json(services.playback.getState());
    });

    app.post('/api/media/sources/:id/placeholder', async (req, res) => {
        const input = playbackSchema.parse(req.body);
        const result = await services.media.startPlaceholder(Number.parseInt(req.params.id, 10), input);
        if (!result.ok) {
            res.status(409).json({ error: { code: 'playback_conflict', message: result.message } });
            return;
        }
        res.json(services.playback.getState());
    });

    app.post('/api/media/queue/season', async (req, res) => {
        const schema = z.object({
            sourceId: z.number().int().positive(),
            seasonId: z.string().min(1),
            quality: mediaQualitySchema,
            subtitleMode: subtitleModeSchema,
        });
        const input = schema.parse(req.body);
        const items = await services.media.addSeasonToQueue(
            input.sourceId,
            input.seasonId,
            input.quality as MediaQuality,
            String(input.subtitleMode)
        );
        res.status(201).json({ items });
    });

    app.post('/api/media/queue/show', async (req, res) => {
        const schema = z.object({
            sourceId: z.number().int().positive(),
            showId: z.string().min(1),
            quality: mediaQualitySchema,
            subtitleMode: subtitleModeSchema,
        });
        const input = schema.parse(req.body);
        const items = await services.media.addShowToQueue(
            input.sourceId,
            input.showId,
            input.quality as MediaQuality,
            String(input.subtitleMode)
        );
        res.status(201).json({ items });
    });

    app.get('/api/logs', (req, res) => {
        res.json({
            lines: getLogs({
                level: typeof req.query.level === 'string' ? req.query.level : undefined,
                q: typeof req.query.q === 'string' ? req.query.q : undefined,
                limit: parseIntParam(req.query.limit),
            }),
        });
    });

    app.get('/api/events', (req, res) => {
        openSse(res);
        const send = (name: string, data: unknown) => {
            res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send('playback', services.playback.getState());
        send('sources', listSources(services.db));
        send('discord', services.discord.getStatus());
        send('media', services.media.getSources());
        send('queue', services.media.getQueue());
        send('history', services.media.getHistory());

        const onPlayback = (state: PlaybackStateDto) => send('playback', state);
        const onSources = (sources: unknown) => send('sources', sources);
        const onDiscord = (status: unknown) => send('discord', status);
        const onMedia = (sources: unknown) => send('media', sources);
        const onQueue = (queue: QueueItemDto[]) => send('queue', queue);
        const onHistory = (history: unknown) => send('history', history);
        const onSettings = (settings: unknown) => send('settings', settings);
        services.events.on('playback', onPlayback);
        services.events.on('sources', onSources);
        services.events.on('discord', onDiscord);
        services.events.on('media', onMedia);
        services.events.on('queue', onQueue);
        services.events.on('history', onHistory);
        services.events.on('settings', onSettings);

        const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
        res.on('close', () => {
            clearInterval(heartbeat);
            services.events.off('playback', onPlayback);
            services.events.off('sources', onSources);
            services.events.off('discord', onDiscord);
            services.events.off('media', onMedia);
            services.events.off('queue', onQueue);
            services.events.off('history', onHistory);
            services.events.off('settings', onSettings);
        });
    });

    app.get('/api/logs/stream', (req, res) => {
        openSse(res);
        const level = typeof req.query.level === 'string' ? req.query.level : undefined;
        const limit = parseIntParam(req.query.limit) ?? 200;
        for (const line of getLogs({ level, limit })) {
            res.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`);
        }
        const unsubscribe = subscribeLogs(entry => {
            if (level && entry.level !== level) return;
            res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        });
        const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
        res.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe();
        });
    });

    app.use(express.static(webDist, { index: false }));
    app.use((req, res, next) => {
        if (req.method !== 'GET' || req.path.startsWith('/api')) {
            next();
            return;
        }
        const index = join(webDist, 'index.html');
        if (existsSync(index)) {
            res.sendFile('index.html', { root: webDist });
        } else {
            res.status(404).send('WebUI is not built. Run npm run build:web.');
        }
    });

    app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
        if (res.headersSent) {
            return;
        }
        if (error instanceof ZodError) {
            res.status(400).json({
                error: { code: 'validation_failed', message: 'Invalid request', details: error.issues },
            });
            return;
        }
        if (error instanceof AuthValidationError) {
            res.status(400).json({
                error: { code: 'validation_failed', message: error.message, details: { field: error.field } },
            });
            return;
        }
        if (error instanceof AuthSetupError) {
            res.status(409).json({ error: { code: 'auth_setup_failed', message: error.message } });
            return;
        }
        if (error instanceof AuthenticationRequiredError) {
            res.status(401).json({
                error: { code: 'authentication_required', message: 'Sign in to continue' },
            });
            return;
        }
        if (error instanceof PlexError || error instanceof JellyfinError || error instanceof EmbyError) {
            res.status(502).json({
                error: { code: error.code.toLowerCase(), message: error.message },
            });
            return;
        }
        if (isAPIError(error)) {
            res.status(error.statusCode ?? 400).json({
                error: {
                    code: error.body?.code ?? 'auth_error',
                    message:
                        error.statusCode === 401
                            ? 'Invalid username or password'
                            : (error.body?.message ?? 'Authentication failed'),
                },
            });
            return;
        }
        logger.error(`${req.method} ${req.path} failed: ${error}`);
        res.status(500).json({
            error: { code: 'internal_error', message: 'Internal server error' },
        });
    });

    return app;
}

function parseIntParam(value: unknown): number | undefined {
    if (typeof value !== 'string' || value === '') return undefined;
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function openSse(res: Response): void {
    res.status(200).set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(': connected\n\n');
}

// Kept as a lazy import to avoid a circular module for the batch visibility
// update. The functions are stable and synchronous.
