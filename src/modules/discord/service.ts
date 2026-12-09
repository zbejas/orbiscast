import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChatInputCommandInteraction,
    Client,
    EmbedBuilder,
    GatewayIntentBits,
    GuildMember,
    MessageFlags,
    Partials,
    PermissionFlagsBits,
    REST,
    Routes,
    SlashCommandBuilder,
    type AutocompleteInteraction,
    type Interaction,
} from 'discord.js';
import { EventEmitter } from 'node:events';
import type { Db } from '../database/client';
import { channelRef, findVisibleChannelByRef, getChannelById, getGuildSettings, listGuildSettings, listVisibleChannels, queryProgrammes } from '../database/repo';
import type { SettingsService } from '../settings';
import type { PlaybackEngine } from '../playback/engine';
import type { IptvService } from '../iptv/service';
import { getLogger } from '../../utils/logger';
import {
    getStreamerGuildIds,
    getStreamerStatus,
    initializeStreamer,
    onStreamerGuildJoin,
    reconnectStreamer,
    shutdownStreamer,
} from '../streaming';
import { ProgrammeEmbedProcessor } from '../embeds/programme';
import { formatChannelLabel } from '../../utils/channels';
import { StreamerOnboarding } from '../setup/onboarding';
import { buildBotInviteUrl } from '../setup/invite';
import type { ConnectionState, DiscordStatusDto, GuildDto, PlaybackStateDto } from '../../shared/types';
import type { ProgrammeEntry } from '../../interfaces/iptv';

const logger = getLogger();

type EspnOdds = { spread: string; total: string; moneyline: string; source: string };
type EspnSport = { sport: string; league: string };

const ESPN_SPORTS: Array<{ keywords: string[]; sport: string; league: string }> = [
    { keywords: ['nfl', 'national football league'], sport: 'football', league: 'nfl' },
    { keywords: ['ncaaf', 'college football', 'ncaa football'], sport: 'football', league: 'college-football' },
    { keywords: ['nba'], sport: 'basketball', league: 'nba' },
    { keywords: ['ncaab', 'college basketball', 'ncaa basketball'], sport: 'basketball', league: 'mens-college-basketball' },
    { keywords: ['wnba'], sport: 'basketball', league: 'wnba' },
    { keywords: ['nhl'], sport: 'hockey', league: 'nhl' },
    { keywords: ['mlb', 'baseball'], sport: 'baseball', league: 'mlb' },
    { keywords: ['epl', 'premier league'], sport: 'soccer', league: 'eng.1' },
    { keywords: ['mls'], sport: 'soccer', league: 'usa.1' },
];

const espnOddsCache = new Map<string, { expiresAt: number; events: unknown[] }>();

function resolveEspnSport(category: string, channelName: string, title: string): EspnSport | null {
    const haystack = `${category} ${channelName} ${title}`.toLowerCase();
    const match = ESPN_SPORTS.find(item => item.keywords.some(keyword => haystack.includes(keyword)));
    return match ? { sport: match.sport, league: match.league } : null;
}

function readEspnOdds(event: any): EspnOdds | null {
    const competition = event?.competitions?.[0];
    const competitors = competition?.competitors ?? [];
    if (competitors.length < 2) return null;
    const home = competitors.find((item: any) => item.homeAway === 'home') ?? competitors[0];
    const away = competitors.find((item: any) => item.homeAway === 'away') ?? competitors[1];
    const odds = competition?.odds?.[0] ?? {};
    const pointSpread = odds.pointSpread ?? {};
    const homeSpread = pointSpread.home?.close?.line ?? pointSpread.home?.open?.line;
    const awaySpread = pointSpread.away?.close?.line ?? pointSpread.away?.open?.line;
    const spread = homeSpread !== undefined && homeSpread !== null && homeSpread !== ''
        ? `${home.team?.abbreviation ?? 'Home'} ${homeSpread}`
        : awaySpread !== undefined && awaySpread !== null && awaySpread !== ''
            ? `${away.team?.abbreviation ?? 'Away'} ${awaySpread}`
            : String(odds.details ?? '');
    const total = odds.overUnder === undefined || odds.overUnder === null ? '' : String(odds.overUnder);
    const moneyline = odds.moneyline ?? {};
    const homeMl = moneyline.home?.close?.odds ?? moneyline.home?.open?.odds ?? '';
    const awayMl = moneyline.away?.close?.odds ?? moneyline.away?.open?.odds ?? '';
    const ml = homeMl !== '' || awayMl !== ''
        ? `${home.team?.abbreviation ?? 'Home'} ${homeMl || 'N/A'} / ${away.team?.abbreviation ?? 'Away'} ${awayMl || 'N/A'}`
        : '';
    if (!spread && !total && !ml) return null;
    return { spread, total, moneyline: ml, source: odds.provider?.name ?? odds.provider?.displayName ?? 'ESPN scoreboard' };
}

function matchEspnEvent(events: unknown[], title: string): EspnOdds | null {
    const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!normalized) return null;
    const tokens = normalized.split(/\s+/).filter(token => token.length >= 3);
    const candidates = events.map((event: any) => {
        const competition = event?.competitions?.[0];
        const names = (competition?.competitors ?? []).flatMap((item: any) => [
            item.team?.displayName, item.team?.shortDisplayName, item.team?.abbreviation
        ]).filter(Boolean).map((value: string) => String(value).toLowerCase());
        const matched = names.filter((name: string) => normalized.includes(name) || name.split(/\s+/).some((word: string) => word.length >= 3 && tokens.includes(word)));
        return { event, score: matched.length };
    }).filter(item => item.score >= 2).sort((a, b) => b.score - a.score);
    return candidates[0] ? readEspnOdds(candidates[0].event) : null;
}

async function fetchEspnOdds(sport: EspnSport, title: string): Promise<EspnOdds | null> {
    const now = new Date();
    const dates = [0, 1].map(offset => {
        const date = new Date(now);
        date.setUTCDate(date.getUTCDate() + offset);
        return date.toISOString().slice(0, 10).replace(/-/g, '');
    });
    for (const date of dates) {
        const key = `${sport.sport}/${sport.league}/${date}`;
        let events = espnOddsCache.get(key)?.events;
        if (!events || (espnOddsCache.get(key)?.expiresAt ?? 0) <= Date.now()) {
            try {
                const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${sport.sport}/${sport.league}/scoreboard?dates=${date}`, {
                    headers: { accept: 'application/json', 'user-agent': 'OrbisCast/1.0' },
                    signal: AbortSignal.timeout(4500),
                });
                if (!response.ok) continue;
                const payload = await response.json() as { events?: unknown[] };
                events = Array.isArray(payload.events) ? payload.events : [];
                espnOddsCache.set(key, { events, expiresAt: Date.now() + 5 * 60 * 1000 });
            } catch {
                continue;
            }
        }
        const odds = matchEspnEvent(events, title);
        if (odds) return odds;
    }
    return null;
}

const COMMANDS_PER_PAGE = 20;

type ChannelPageItem =
    | { kind: 'media'; sourceId: number; label: string }
    | { kind: 'iptv'; id: number; label: string };

export interface DiscordValidationResult {
    ok: boolean;
    botTag?: string;
    streamerTag?: string;
    error?: string;
}

/**
 * Owns the bot client and all Discord command handling. The self-bot voice
 * connection lives in the streaming module and is driven by PlaybackEngine.
 */
export class DiscordService {
    private client: Client | null = null;
    private botState: ConnectionState = 'offline';
    private streamerState: ConnectionState = 'offline';
    private botTag: string | null = null;
    private streamerTag: string | null = null;
    private error: string | null = null;
    private reconnectLock: Promise<void> | null = null;
    private applicationId: string | null = null;
    private streamerJoinUnsubscribe: (() => void) | null = null;
    private readonly onboarding: StreamerOnboarding;
    private lastAnnouncedPlaybackKey: string | null = null;
    private readonly pendingPlaybackAnnouncements = new Set<string>();
    private voiceStatusChannelId: string | null = null;
    private announcementCleanupTimer: NodeJS.Timeout | null = null;
    private programmeAnnouncementTimer: NodeJS.Timeout | null = null;

    constructor(
        private readonly db: Db,
        private readonly settings: SettingsService,
        private readonly playback: PlaybackEngine,
        private readonly iptv: IptvService,
        private readonly events: EventEmitter
    ) {
        this.onboarding = new StreamerOnboarding({
            getClient: () => this.client,
            notify: () => this.emit(),
        });
        this.events.on('playback', this.handlePlaybackAnnouncement);
    }

    /**
     * Starts both Discord clients when tokens are configured.
     */
    async start(): Promise<void> {
        const { botToken, userToken } = this.settings.getDiscordTokens();
        if (!botToken || !userToken) {
            this.botState = 'offline';
            this.streamerState = 'offline';
            this.error = 'Discord tokens are not configured.';
            this.emit();
            return;
        }

        this.botState = 'connecting';
        this.streamerState = 'connecting';
        this.error = null;
        this.streamerJoinUnsubscribe ??= onStreamerGuildJoin(guildId =>
            this.onboarding.handleStreamerJoined(guildId)
        );
        this.emit();

        await Promise.allSettled([this.startStreamer(userToken), this.startBot(botToken)]);

        if (this.bothOnline()) {
            this.onboarding.start();
        }
    }

    private bothOnline(): boolean {
        return this.botState === 'online' && this.streamerState === 'online';
    }

    /**
     * Recreates both clients after a token change.
     */
    async reconnect(): Promise<DiscordValidationResult> {
        if (this.reconnectLock) {
            await this.reconnectLock;
            return { ok: this.botState === 'online', error: this.error ?? undefined };
        }

        this.reconnectLock = (async () => {
            await this.stop();
            await this.start();
        })();

        try {
            await this.reconnectLock;
            return {
                ok: this.botState === 'online' && this.streamerState === 'online',
                botTag: this.botTag ?? undefined,
                streamerTag: this.streamerTag ?? undefined,
                error: this.error ?? undefined,
            };
        } finally {
            this.reconnectLock = null;
        }
    }

    /**
     * Stops both clients. The self-bot is destroyed, never logged out.
     */
    async stop(): Promise<void> {
        this.streamerJoinUnsubscribe?.();
        this.streamerJoinUnsubscribe = null;
        this.onboarding.stop();
        if (this.announcementCleanupTimer) clearInterval(this.announcementCleanupTimer);
        if (this.programmeAnnouncementTimer) clearTimeout(this.programmeAnnouncementTimer);
        this.announcementCleanupTimer = null;
        this.programmeAnnouncementTimer = null;
        if (this.voiceStatusChannelId && this.client?.isReady()) {
            await this.client.rest.put(`/channels/${this.voiceStatusChannelId}/voice-status`, {
                body: { status: '' },
            }).catch(error => logger.debug(
                `Could not clear voice status during Discord shutdown: ${error instanceof Error ? error.message : String(error)}`
            ));
        }
        this.voiceStatusChannelId = null;
        try {
            this.client?.destroy();
        } catch (error) {
            logger.warn(`Error destroying bot client: ${error}`);
        }
        this.client = null;
        this.botState = 'offline';
        this.botTag = null;
        await shutdownStreamer();
        this.streamerState = 'offline';
        this.streamerTag = null;
        this.emit();
    }

    /**
     * Validates a bot token and a user token without saving them.
     *
     * @param botToken - Discord bot token
     * @param userToken - Discord user token
     */
    async validateTokens(botToken: string, userToken: string): Promise<DiscordValidationResult> {
        try {
            const [bot, user] = await Promise.all([
                fetchDiscordIdentity(botToken, true),
                fetchDiscordIdentity(userToken, false),
            ]);
            this.applicationId = bot.id;
            return { ok: true, botTag: bot.tag, streamerTag: user.tag };
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : 'Token validation failed' };
        }
    }

    /**
     * Returns the status DTO used by the WebUI.
     */
    getStatus(): DiscordStatusDto {
        const stored = new Map(listGuildSettings(this.db).map(row => [row.guildId, row]));
        const guilds: GuildDto[] =
            this.client?.isReady() === true
                ? this.client.guilds.cache.map(guild => {
                      const settings = stored.get(guild.id);
                      return {
                          id: guild.id,
                          name: guild.name,
                          iconUrl: guild.iconURL({ size: 64 }),
                          allowedRoleIds: settings?.allowedRoleIds ?? [],
                          voiceRoutes: settings?.voiceRoutes ?? {},
                          roles: guild.roles.cache
                              .filter(role => role.id !== guild.id)
                              .map(role => ({ id: role.id, name: role.name, color: role.color }))
                              .sort((a, b) => a.name.localeCompare(b.name)),
                          voiceChannels: guild.channels.cache
                              .filter(channel => channel.isVoiceBased())
                              .map(channel => ({ id: channel.id, name: channel.name, guildId: guild.id }))
                              .sort((a, b) => a.name.localeCompare(b.name)),
                      };
                  })
                : [];

        return {
            bot: this.botState,
            streamer: this.streamerState,
            botTag: this.botTag,
            streamerTag: this.streamerTag,
            error: this.error,
            guilds,
            botInviteUrl: this.getBotInviteUrl(),
            streamerGuildIds: getStreamerGuildIds(),
            streamerJoin: this.onboarding.getState(),
        };
    }

    /**
     * Performs a non-disruptive destination permission check for the bot.
     * This does not join the channel or interrupt an active stream.
     */
    async testVoiceChannel(guildId: string, channelId: string): Promise<{ ok: boolean; message: string }> {
        const client = this.client;
        if (!client?.isReady()) return { ok: false, message: 'Discord bot is offline.' };
        const guild = client.guilds.cache.get(guildId);
        if (!guild) return { ok: false, message: 'Discord server is not available to the bot.' };
        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!channel || !channel.isVoiceBased()) {
            return { ok: false, message: 'Voice channel was not found. Refresh Discord status and try again.' };
        }
        const member = guild.members.me;
        if (!member) return { ok: false, message: 'Discord bot membership could not be verified.' };
        const permissions = channel.permissionsFor(member);
        const missing: string[] = [];
        if (!permissions?.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channel');
        if (!permissions?.has(PermissionFlagsBits.Connect)) missing.push('Connect');
        if (!permissions?.has(PermissionFlagsBits.Speak)) missing.push('Speak');
        if (missing.length) {
            return { ok: false, message: `Bot is missing voice permissions: ${missing.join(', ')}.` };
        }
        const canSetStatus = permissions.has(PermissionFlagsBits.ManageChannels);
        return {
            ok: true,
            message: canSetStatus
                ? `Destination verified: ${channel.name}. Bot can view, connect, speak, and update voice status.`
                : `Destination verified: ${channel.name}. Playback permissions are present; Manage Channels is missing, so voice-channel status may not update.`,
        };
    }

    /**
     * Resolves a configured voice destination for an IPTV programme category.
     * Invalid or stale assignments are never used.
     */
    resolveVoiceChannel(guildId: string, categoryText: string): string | null {
        const guild = this.getStatus().guilds.find(item => item.id === guildId);
        if (!guild) return null;
        const routes = getGuildSettings(this.db, guildId).voiceRoutes;
        const category = classifyPlaybackCategory(categoryText, null);
        const sportCategories = new Set(['NFL', 'NCAAF', 'NBA', 'NCAAB', 'WNBA', 'NHL', 'MLB', 'EPL', 'ATP', 'WTA', 'Tennis', 'Other Sports']);
        const selected = routes[category] ??
            (sportCategories.has(category) ? routes['Other Sports'] : undefined) ??
            routes['Live Stream'];
        return selected && guild.voiceChannels.some(channel => channel.id === selected) ? selected : null;
    }

    /**
     * Returns the OAuth2 invite URL for the bot.
     */
    getBotInviteUrl(): string | null {
        const { botToken } = this.settings.getDiscordTokens();
        if (!botToken) {
            return null;
        }
        return buildBotInviteUrl(this.client?.user?.id ?? this.applicationId);
    }

    /**
     * Retries adding the streaming account to one guild or all of them.
     *
     * @param guildId - Guild to retry
     */
    retryStreamerJoin(guildId?: string): void {
        this.onboarding.retry(guildId);
    }

    /**
     * Returns the cached Discord client, if online.
     */
    getClient(): Client | null {
        return this.client;
    }

    private async startBot(token: string): Promise<void> {
        const client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
            ],
            partials: [Partials.Channel],
        });
        this.client = client;

        client.once('clientReady', async () => {
            this.botState = 'online';
            this.botTag = client.user?.tag ?? null;
            this.applicationId = client.user?.id ?? this.applicationId;
            this.error = null;
            logger.info(`Discord bot connected as ${this.botTag}`);
            this.emit();
            this.startAnnouncementMaintenance();

            for (const guild of client.guilds.cache.values()) {
                await this.registerCommands(guild.id).catch(error =>
                    logger.error(`Failed to register commands in ${guild.name}: ${error}`)
                );
            }
        });

        client.on('guildCreate', guild => {
            void this.registerCommands(guild.id).catch(error =>
                logger.error(`Failed to register commands in ${guild.name}: ${error}`)
            );
            this.onboarding.handleGuildCreate(guild);
        });

        client.on('guildDelete', guild => {
            this.onboarding.handleGuildDelete(guild.id);
        });

        client.on('interactionCreate', interaction => {
            void this.handleInteraction(interaction).catch(error => logger.error(`Interaction error: ${error}`));
        });

        client.on('error', error => {
            logger.error(`Discord client error: ${error}`);
            this.error = error.message;
            this.botState = 'error';
            this.emit();
        });

        try {
            await client.login(token);
        } catch (error) {
            this.botState = 'error';
            this.error = error instanceof Error ? error.message : 'Bot login failed';
            logger.error(`Discord bot login failed: ${this.error}`);
            this.emit();
        }
    }

    private async startStreamer(token: string): Promise<void> {
        const ok = await initializeStreamer(token);
        const status = getStreamerStatus();
        this.streamerState = ok ? 'online' : 'error';
        this.streamerTag = status.tag;
        if (!ok) {
            this.error = 'Streamer login failed. Check the user token.';
        }
        this.emit();
    }

    private async registerCommands(guildId: string): Promise<void> {
        if (!this.client?.user) return;
        const { botToken } = this.settings.getDiscordTokens();
        if (!botToken) return;

        const commands = [
            new SlashCommandBuilder()
                .setName('stream')
                .setDescription('Stream a channel')
                .addStringOption(option =>
                    option
                        .setName('channel')
                        .setDescription('IPTV channel or an on-demand media channel')
                        .setAutocomplete(true)
                        .setRequired(true)
                ),
            new SlashCommandBuilder().setName('stop').setDescription('Stop the current stream'),
            new SlashCommandBuilder()
                .setName('channels')
                .setDescription('List available channels')
                .addStringOption(option => option.setName('page').setDescription('Page number or "all"')),
            new SlashCommandBuilder()
                .setName('programme')
                .setDescription('Show the programme guide for a channel')
                .addStringOption(option =>
                    option.setName('channel').setDescription('Channel name').setAutocomplete(true)
                ),
            new SlashCommandBuilder()
                .setName('refresh')
                .setDescription('Refresh IPTV data')
                .addStringOption(option =>
                    option
                        .setName('type')
                        .setDescription('What to refresh')
                        .setRequired(true)
                        .addChoices(
                            { name: 'all', value: 'all' },
                            { name: 'channels', value: 'channels' },
                            { name: 'programme', value: 'programme' }
                        )
                ),
        ].map(command => command.toJSON());

        const rest = new REST({ version: '10' }).setToken(botToken);
        await rest.put(Routes.applicationGuildCommands(this.client.user.id, guildId), { body: commands });
    }

    private async handleInteraction(interaction: Interaction): Promise<void> {
        if (interaction.isAutocomplete()) {
            await this.handleAutocomplete(interaction);
            return;
        }
        if (interaction.isButton()) {
            await this.handleButton(interaction);
            return;
        }
        if (!interaction.isChatInputCommand()) {
            return;
        }

        if (!this.canUse(interaction)) {
            await interaction.reply({
                content: 'You do not have permission to use this command.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        switch (interaction.commandName) {
            case 'stream':
                await this.handleStream(interaction);
                break;
            case 'stop':
                await this.handleStop(interaction);
                break;
            case 'channels':
                await this.handleChannels(interaction);
                break;
            case 'programme':
                await this.handleProgramme(interaction);
                break;
            case 'refresh':
                await this.handleRefresh(interaction);
                break;
            default:
                break;
        }
    }

    private async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
        if (!this.canUse(interaction)) {
            await interaction.respond([]);
            return;
        }

        const focused = interaction.options.getFocused().toLowerCase();
        const mediaChannels = this.playback.getMediaChannels();
        const rows = listVisibleChannels(this.db, 1000);
        const byName = rows.filter(channel => channel.name.toLowerCase().includes(focused));
        const byGroup = rows.filter(
            channel =>
                !channel.name.toLowerCase().includes(focused) &&
                Boolean(channel.groupTitle?.toLowerCase().includes(focused)) &&
                focused.length > 0
        );
        const choices = [...byName, ...byGroup].slice(0, 25).map(channel => ({
            name: formatChannelLabel(channel.name, channel.groupTitle),
            value: channelRef(channel.id),
        }));

        const mediaChoices = mediaChannels
            .filter(channel => channel.name.toLowerCase().includes(focused))
            .map(channel => ({
                name: channel.name.slice(0, 100),
                value: channel.name.slice(0, 100),
            }));
        choices.unshift(...mediaChoices);

        await interaction.respond(choices.slice(0, 25));
    }

    private async handleStream(interaction: ChatInputCommandInteraction): Promise<void> {
        const channelRefValue = interaction.options.getString('channel', true);
        const member = interaction.member as GuildMember | null;
        const voiceChannel = member?.voice.channel;
        if (!voiceChannel || !interaction.guildId) {
            await interaction.reply({
                content: 'Join a voice channel first.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mediaChannel = this.playback
            .getMediaChannels()
            .find(channel => channel.name.toLowerCase() === channelRefValue.toLowerCase());

        if (mediaChannel?.sourceId != null) {
            const result = await this.playback.startPlaceholder(mediaChannel.sourceId, {
                guildId: interaction.guildId,
                voiceChannelId: voiceChannel.id,
            });
            await interaction.editReply(result.message);
            return;
        }

        const channel = findVisibleChannelByRef(this.db, channelRefValue);
        if (!channel) {
            await interaction.editReply('Channel not found or not visible.');
            return;
        }

        const result = await this.playback.playIptv(
            {
                id: channel.id,
                name: channel.name,
                tvgId: channel.tvgId,
                logo: channel.logo,
                group: channel.groupTitle,
                url: channel.streamUrl,
            },
            { guildId: interaction.guildId, voiceChannelId: voiceChannel.id }
        );
        await interaction.editReply(result.message);
    }

    private async handleStop(interaction: ChatInputCommandInteraction): Promise<void> {
        const result = await this.playback.stop();
        await interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
    }

    private async handleChannels(interaction: ChatInputCommandInteraction): Promise<void> {
        const pageOption = interaction.options.getString('page');
        const page = pageOption === 'all' ? 1 : Math.max(1, Number.parseInt(pageOption ?? '1', 10) || 1);
        const { pageItems, total, totalPages, safePage } = this.buildChannelsPage(page);

        const embed = new EmbedBuilder()
            .setTitle('Channels')
            .setColor('#5865f2')
            .setDescription(
                pageItems.length > 0
                    ? pageItems
                          .map(item => `- ${item.label}${item.kind === 'media' ? ' (on demand)' : ''}`)
                          .join('\n')
                    : 'No visible channels. Add and select channels in the WebUI.'
            )
            .setFooter({ text: `Page ${safePage} of ${totalPages} | ${total} channels` });

        await interaction.reply({
            embeds: [embed],
            components: this.channelButtons(pageItems, safePage, totalPages),
            flags: MessageFlags.Ephemeral,
        });
    }

    private buildChannelsPage(page: number): {
        pageItems: ChannelPageItem[];
        total: number;
        totalPages: number;
        safePage: number;
    } {
        const media = this.playback.getMediaChannels().map(channel => ({
            kind: 'media' as const,
            sourceId: channel.sourceId ?? 0,
            label: channel.name,
        }));
        const iptv = listVisibleChannels(this.db, 5000).map(channel => ({
            kind: 'iptv' as const,
            id: channel.id,
            label: formatChannelLabel(channel.name, channel.groupTitle),
        }));
        const all = [...media, ...iptv];
        const total = all.length;
        const totalPages = Math.max(1, Math.ceil(total / COMMANDS_PER_PAGE));
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * COMMANDS_PER_PAGE;
        return {
            pageItems: all.slice(start, start + COMMANDS_PER_PAGE),
            total,
            totalPages,
            safePage,
        };
    }

    private channelButtons(
        pageItems: ChannelPageItem[],
        safePage: number,
        totalPages: number
    ): ActionRowBuilder<ButtonBuilder>[] {
        const components: ActionRowBuilder<ButtonBuilder>[] = [];
        for (let index = 0; index < pageItems.length; index += 5) {
            const row = new ActionRowBuilder<ButtonBuilder>();
            for (const item of pageItems.slice(index, index + 5)) {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId(
                            item.kind === 'media'
                                ? `play_media_${item.sourceId}`
                                : `play_channel_${item.id}`
                        )
                        .setLabel(item.label.slice(0, 80))
                        .setStyle(item.kind === 'media' ? ButtonStyle.Secondary : ButtonStyle.Primary)
                );
            }
            components.push(row);
        }

        if (totalPages > 1) {
            components.push(
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`channels_prev_${safePage}`)
                        .setLabel('Previous')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(safePage <= 1),
                    new ButtonBuilder()
                        .setCustomId(`channels_next_${safePage}`)
                        .setLabel('Next')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(safePage >= totalPages)
                )
            );
        }

        return components;
    }

    private async handleProgramme(interaction: ChatInputCommandInteraction): Promise<void> {
        const channelRefValue = interaction.options.getString('channel');
        if (!channelRefValue) {
            await interaction.reply({
                content: 'Provide a channel name. Use /channels to see visible channels.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        const channel = findVisibleChannelByRef(this.db, channelRefValue);
        if (!channel?.tvgId) {
            await interaction.reply({
                content: 'Channel not found or has no guide.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const now = Math.floor(Date.now() / 1000);
        const rows = queryProgrammes(this.db, {
            start: now - 3600,
            end: now + 24 * 3600,
            channelTvgIds: [channel.tvgId],
        });
        const entries: ProgrammeEntry[] = rows.map(row => ({
            start: new Date(row.startTimestamp * 1000).toISOString(),
            stop: new Date(row.stopTimestamp * 1000).toISOString(),
            start_timestamp: row.startTimestamp,
            stop_timestamp: row.stopTimestamp,
            channel: row.channelTvgId,
            title: row.title,
            description: row.description,
            category: row.category,
            created_at: new Date(row.createdAt).toISOString(),
            subtitle: row.subtitle ?? undefined,
            episode_num: row.episodeNum ?? undefined,
            season: row.season ?? undefined,
            episode: row.episode ?? undefined,
            icon: row.icon ?? undefined,
            image: row.image ?? undefined,
            date: row.date ?? undefined,
            previously_shown: row.previouslyShown ?? undefined,
        }));

        const embeds = ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds(channel.name, entries);
        if (embeds.length === 0) {
            await interaction.editReply('No upcoming programmes found for this channel.');
            return;
        }
        await interaction.editReply({ embeds: embeds.slice(0, 10) });
    }

    private async handleRefresh(interaction: ChatInputCommandInteraction): Promise<void> {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const count = await this.iptv.refreshAll(true);
        await interaction.editReply(`Refreshed ${count} source${count === 1 ? '' : 's'}.`);
    }

    private async handleButton(interaction: ButtonInteraction): Promise<void> {
        if (!this.canUse(interaction)) {
            await interaction.reply({
                content: 'You do not have permission to use this command.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        const member = interaction.member as GuildMember | null;
        const voiceChannel = member?.voice.channel;
        if (!voiceChannel || !interaction.guildId) {
            await interaction.reply({
                content: 'Join a voice channel first.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (interaction.customId === 'stop_stream') {
            await interaction.deferUpdate();
            const result = await this.playback.stop();
            await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            return;
        }

        if (interaction.customId.startsWith('play_media_')) {
            const sourceId = Number.parseInt(interaction.customId.replace('play_media_', ''), 10);
            await interaction.deferUpdate();
            const result = await this.playback.startPlaceholder(sourceId, {
                guildId: interaction.guildId,
                voiceChannelId: voiceChannel.id,
            });
            await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            return;
        }

        if (interaction.customId.startsWith('play_channel_')) {
            const id = Number.parseInt(interaction.customId.replace('play_channel_', ''), 10);
            const channel = listVisibleChannels(this.db, 5000).find(item => item.id === id);
            if (!channel) {
                await interaction.reply({ content: 'Channel not found.', flags: MessageFlags.Ephemeral });
                return;
            }
            await interaction.deferUpdate();
            const result = await this.playback.playIptv(
                {
                    id: channel.id,
                    name: channel.name,
                    tvgId: channel.tvgId,
                    logo: channel.logo,
                    group: channel.groupTitle,
                    url: channel.streamUrl,
                },
                { guildId: interaction.guildId, voiceChannelId: voiceChannel.id }
            );
            await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            return;
        }

        if (interaction.customId.startsWith('channels_prev_') || interaction.customId.startsWith('channels_next_')) {
            await interaction.deferUpdate();
            const current = Number.parseInt(interaction.customId.split('_').pop() ?? '1', 10);
            const next = interaction.customId.startsWith('channels_next_') ? current + 1 : Math.max(1, current - 1);
            const { pageItems, total, totalPages, safePage } = this.buildChannelsPage(next);
            const embed = new EmbedBuilder()
                .setTitle('Channels')
                .setColor('#5865f2')
                .setDescription(
                    pageItems
                        .map(item => `- ${item.label}${item.kind === 'media' ? ' (on demand)' : ''}`)
                        .join('\n') || 'No visible channels.'
                )
                .setFooter({ text: `Page ${safePage} of ${totalPages} | ${total} channels` });

            await interaction.editReply({
                embeds: [embed],
                components: this.channelButtons(pageItems, safePage, totalPages),
            });
        }
    }

    private canUse(interaction: { guildId: string | null; memberPermissions?: { has: (flag: bigint) => boolean } | null; member?: unknown }): boolean {
        if (!interaction.guildId) {
            return false;
        }
        if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return true;
        }
        const member = interaction.member as GuildMember | null;
        const stored = getGuildSettings(this.db, interaction.guildId);
        if (!stored.enabled || stored.allowedRoleIds.length === 0) {
            return false;
        }
        return member?.roles?.cache?.some(role => stored.allowedRoleIds.includes(role.id)) ?? false;
    }

    private readonly handlePlaybackAnnouncement = (state: PlaybackStateDto): void => {
        void this.syncVoiceChannelStatus(state);
        if (state.mode !== 'iptv' && state.mode !== 'media') {
            if (this.programmeAnnouncementTimer) clearTimeout(this.programmeAnnouncementTimer);
            this.programmeAnnouncementTimer = null;
            this.lastAnnouncedPlaybackKey = null;
            return;
        }
        // IPTV reconnects can refresh startedAt without creating a new channel session.
        // Use the selected channel as the session identity; stopping playback resets the guard.
        const key = state.mode === 'iptv'
            ? `iptv:${state.guildId ?? ''}:channel:${state.iptvChannelId ?? state.title ?? ''}`
            : `media:${state.guildId ?? ''}:${state.startedAt ?? ''}:${state.queueItemId ?? state.title ?? ''}`;
        if (key === this.lastAnnouncedPlaybackKey || this.pendingPlaybackAnnouncements.has(key)) {
            return;
        }
        this.pendingPlaybackAnnouncements.add(key);
        void this.announcePlaybackStart(state, key);
    };

    /**
     * Periodically removes only this bot's marked playback announcements after
     * eight hours. Scanning recent history also recovers after restarts.
     */
    private startAnnouncementMaintenance(): void {
        if (this.announcementCleanupTimer) clearInterval(this.announcementCleanupTimer);
        void this.cleanupPlaybackAnnouncements();
        this.announcementCleanupTimer = setInterval(() => {
            void this.cleanupPlaybackAnnouncements();
        }, 15 * 60 * 1000);
        this.announcementCleanupTimer.unref();
    }

    private async cleanupPlaybackAnnouncements(): Promise<void> {
        const client = this.client;
        if (!client?.isReady() || !client.user) return;
        const settings = this.settings.getStream();
        if (!settings.announcePlaybackStarts || !settings.announcementChannelId.trim()) return;

        const marker = '||orbiscast-playback-start||';
        const cutoff = Date.now() - 8 * 60 * 60 * 1000;
        const active = this.playback.getState();
        for (const guild of client.guilds.cache.values()) {
            const channel = await guild.channels.fetch(settings.announcementChannelId.trim()).catch(() => null);
            if (!channel || !channel.isTextBased() || !channel.isSendable()) continue;
            const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
            if (!messages) continue;

            let recentActiveAnnouncement = false;
            for (const message of messages.values()) {
                if (message.author.id !== client.user.id || !message.content.includes(marker)) continue;
                if (message.createdTimestamp <= cutoff) {
                    await message.delete().catch(error => logger.debug(
                        `Could not delete expired OrbisCast announcement: ${error instanceof Error ? error.message : String(error)}`
                    ));
                } else if (active.guildId === guild.id && (active.mode === 'iptv' || active.mode === 'media')) {
                    recentActiveAnnouncement = true;
                }
            }

            // Maintenance only prunes expired announcements. Playback-start events
            // are the sole owner of new announcements; this timer must never ping.
            void recentActiveAnnouncement;
        }
    }

    /**
     * Sets the Discord voice-channel status for the actual playback destination.
     * The channel name is never changed. A missing permission/API failure is
     * logged and does not interrupt playback.
     */
    private async syncVoiceChannelStatus(state: PlaybackStateDto): Promise<void> {
        const client = this.client;
        if (!client?.isReady()) return;

        const previous = this.voiceStatusChannelId;
        const active = (state.mode === 'iptv' || state.mode === 'media')
            ? state.voiceChannelId
            : null;

        if (previous && previous !== active) {
            await client.rest.put(`/channels/${previous}/voice-status`, { body: { status: '' } }).catch(error => {
                logger.debug(`Could not clear previous voice status: ${error instanceof Error ? error.message : String(error)}`);
            });
            this.voiceStatusChannelId = null;
        }
        if (!active) return;

        let categoryText = state.subtitle;
        let displayTitle = state.title;
        if (state.mode === 'iptv' && state.iptvChannelId != null) {
            const channelRow = getChannelById(this.db, state.iptvChannelId);
            if (channelRow?.tvgId) {
                const now = Math.floor(Date.now() / 1000);
                const programme = queryProgrammes(this.db, {
                    start: now,
                    end: now,
                    channelTvgIds: [channelRow.tvgId],
                }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                if (programme) {
                    categoryText = programme.category || categoryText;
                    displayTitle = programme.title;
                }
            }
        }
        const category = classifyPlaybackCategory(categoryText, state.title);
        const status = `${category}: ${displayTitle?.trim() || 'Live stream'}`.slice(0, 500);
        try {
            await client.rest.put(`/channels/${active}/voice-status`, { body: { status } });
            this.voiceStatusChannelId = active;
        } catch (error) {
            logger.warn(`Unable to set Discord voice-channel status for ${active}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Announces each newly started IPTV or on-demand stream in the configured
     * guild text channel. Mentions are deliberately limited to @everyone.
     */
    private async announcePlaybackStart(state: PlaybackStateDto, key: string): Promise<void> {
        try {
            const client = this.client;
            if (!client?.isReady() || !state.guildId) return;
            const streamSettings = this.settings.getStream();
            if (!streamSettings.announcePlaybackStarts) return;
            const channelId = streamSettings.announcementChannelId.trim();
            if (!channelId) {
                logger.warn('Playback announcements are enabled but no Discord text-channel ID is configured');
                return;
            }
            const guild = client.guilds.cache.get(state.guildId);
            if (!guild) return;
            const channel = await guild.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.isTextBased() || !channel.isSendable()) {
                logger.warn(`Cannot announce playback: configured channel ${channelId} is not a sendable text channel in guild ${guild.id}`);
                return;
            }
            const member = guild.members.me;
            if (!member) return;
            const permissions = channel.permissionsFor(member);
            if (!permissions?.has(PermissionFlagsBits.SendMessages) ||
                !permissions.has(PermissionFlagsBits.MentionEveryone)) {
                logger.warn(`Cannot announce playback in channel ${channel.id}: missing Send Messages or Mention Everyone permission`);
                return;
            }
            const title = state.title?.trim() || (state.mode === 'iptv' ? 'IPTV channel' : 'on-demand media');
            // Episode playback carries the parent series name in subtitle. Lead
            // with that series name in Discord so announcements never read only
            // "Episode 1"; keep the episode title as useful secondary detail.
            const seriesTitle = state.mode === 'media' ? state.subtitle?.trim() : null;
            const announcementTitle = seriesTitle || title;
            const lines = [state.mode === 'iptv'
                ? `@everyone 📺 **${title}** is now live.`
                : `@everyone 🎬 **${announcementTitle}** is now playing.`];
            if (seriesTitle && title && title !== seriesTitle) {
                lines.push(`**Episode:** ${title}`);
            }

            if (state.mode === 'iptv' && state.iptvChannelId != null) {
                const channelRow = getChannelById(this.db, state.iptvChannelId);
                if (channelRow?.tvgId) {
                    const now = Math.floor(Date.now() / 1000);
                    const programme = queryProgrammes(this.db, {
                        start: now,
                        end: now,
                        channelTvgIds: [channelRow.tvgId],
                    }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                    if (programme) {
                        lines.push(`**Now playing:** ${programme.title}`);
                        if (programme.category?.trim()) lines.push(`**Category:** ${programme.category.trim()}`);
                        if (programme.startTimestamp > 0) {
                            lines.push(`**Scheduled:** <t:${programme.startTimestamp}:F> (<t:${programme.startTimestamp}:R>)`);
                        }
                    }
                }
            }
            if (state.voiceChannelName) lines.push(`**Discord destination:** ${state.voiceChannelName}`);
            if (state.mode === 'iptv' && state.iptvChannelId != null) {
                const channelRow = getChannelById(this.db, state.iptvChannelId);
                let category = '';
                let matchupTitle = title;
                if (channelRow?.tvgId) {
                    const now = Math.floor(Date.now() / 1000);
                    const programme = queryProgrammes(this.db, {
                        start: now,
                        end: now,
                        channelTvgIds: [channelRow.tvgId],
                    }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                    if (programme) {
                        category = programme.category ?? '';
                        matchupTitle = programme.title || title;
                    }
                }
                const sport = resolveEspnSport(category, channelRow?.name ?? '', matchupTitle);
                if (sport) {
                    const odds = await fetchEspnOdds(sport, matchupTitle);
                    if (odds) {
                        lines.push('', '**Sportsbook Lines (ESPN):**');
                        if (odds.spread) lines.push(`**ATS:** ${odds.spread}`);
                        if (odds.total) lines.push(`**Total:** ${odds.total}`);
                        if (odds.moneyline) lines.push(`**ML:** ${odds.moneyline}`);
                        lines.push(`**Odds source:** ${odds.source}`);
                    }
                }
            }

            // Hidden marker lets maintenance identify OrbisCast announcements.
            lines.push('', '||orbiscast-playback-start||');
            await channel.send({
                content: lines.join('\n'),
                allowedMentions: { parse: ['everyone'] },
            });
            this.lastAnnouncedPlaybackKey = key;
            if (state.mode === 'iptv' && state.iptvChannelId != null) {
                const channelRow = getChannelById(this.db, state.iptvChannelId);
                if (channelRow?.tvgId) {
                    const now = Math.floor(Date.now() / 1000);
                    const programme = queryProgrammes(this.db, {
                        start: now,
                        end: now,
                        channelTvgIds: [channelRow.tvgId],
                    }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                    if (programme && programme.stopTimestamp > now) {
                        if (this.programmeAnnouncementTimer) clearTimeout(this.programmeAnnouncementTimer);
                        const delay = Math.min((programme.stopTimestamp - now) * 1000, 2_147_000_000);
                        this.programmeAnnouncementTimer = setTimeout(() => {
                            const current = this.playback.getState();
                            if (current.mode === 'iptv' && current.startedAt === state.startedAt) {
                                void this.announcePlaybackStart(current, `${key}:programme:${programme.stopTimestamp}`);
                            }
                        }, delay);
                        this.programmeAnnouncementTimer.unref();
                    }
                }
            }
        } catch (error) {
            logger.warn(`Playback start announcement failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.pendingPlaybackAnnouncements.delete(key);
        }
    }

    private emit(): void {
        this.events.emit('discord', this.getStatus());
    }
}

function classifyPlaybackCategory(group: string | null, title: string | null): string {
    const value = `${group ?? ''} ${title ?? ''}`.toLowerCase();
    const categories: Array<[RegExp, string]> = [
        [/\\bncaaf\\b|\\bcollege football\\b/, 'NCAAF'],
        [/\\bncaab\\b|\\bcollege basketball\\b/, 'NCAAB'],
        [/\\bwnba\\b/, 'WNBA'],
        [/\\batp\\b/, 'ATP'],
        [/\\bwta\\b/, 'WTA'],
        [/\\bnfl\\b|american football/, 'NFL'],
        [/\\bnba\\b|basketball/, 'NBA'],
        [/\\bnhl\\b|hockey/, 'NHL'],
        [/\\bmlb\\b|baseball/, 'MLB'],
        [/\\bepl\\b|premier league|soccer|football league/, 'EPL'],
        [/\\btennis\\b/, 'Tennis'],
        [/\\bgolf\\b|\\bcricket\\b|\\brugby\\b|\\bmma\\b|\\bmotorsport\\b/, 'Other Sports'],
    ];
    return categories.find(([pattern]) => pattern.test(value))?.[1] ?? 'Live Stream';
}

async function fetchDiscordIdentity(token: string, bot: boolean): Promise<{ id: string; tag: string }> {
    const response = await fetch('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: bot ? `Bot ${token}` : token },
    });
    if (!response.ok) {
        throw new Error(`Discord rejected the ${bot ? 'bot' : 'user'} token (${response.status})`);
    }
    const user = (await response.json()) as {
        id: string;
        username: string;
        discriminator?: string;
        global_name?: string | null;
    };
    return {
        id: user.id,
        tag:
            user.global_name ||
            (user.discriminator && user.discriminator !== '0'
                ? `${user.username}#${user.discriminator}`
                : user.username),
    };
}
