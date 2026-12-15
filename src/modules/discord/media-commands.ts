import { randomBytes } from 'node:crypto';
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChatInputCommandInteraction,
    EmbedBuilder,
    MessageFlags,
    StringSelectMenuBuilder,
    StringSelectMenuInteraction,
    StringSelectMenuOptionBuilder,
    type GuildMember,
    type InteractionReplyOptions,
} from 'discord.js';
import type { MediaService } from '../media/service';
import type { SettingsService } from '../settings';
import type {
    MediaHistoryDto,
    MediaItemDto,
    MediaLibraryDto,
    MediaQuality,
    QueueItemDto,
} from '../../shared/types';
import { getLogger } from '../../utils/logger';
import { redactSecrets } from '../../utils/redact';
import { truncateText } from './announcements';

const logger = getLogger();
const PAGE_SIZE = 25;
const EMBED_COLOR = '#5865f2';
const SESSION_TTL_MS = 10 * 60_000;
const MAX_SESSIONS = 500;
const FRIENDLY_MEDIA_ERROR =
    'The media request did not complete. Check the media source in the WebUI and try again.';

type InteractiveRow =
    | ActionRowBuilder<ButtonBuilder>
    | ActionRowBuilder<StringSelectMenuBuilder>;

type ComponentInteraction = ButtonInteraction | StringSelectMenuInteraction;

export interface MediaListEntry {
    sourceId: number;
    sourceName: string;
    item: MediaItemDto;
}

type MediaSession =
    | {
          kind: 'libs';
          sourceId: number;
          sourceName: string;
          libraries: MediaLibraryDto[];
      }
    | {
          kind: 'list';
          mode: 'library' | 'children' | 'search';
          sourceId: number;
          sourceName: string;
          title: string;
          libraryKey?: string;
          allItems?: MediaListEntry[];
          items: MediaListEntry[];
          page: number;
          pageSize: number;
          total: number;
          backToken?: string;
          note?: string;
      }
    | {
          kind: 'item';
          entry: MediaListEntry;
          backToken?: string;
      };

/**
 * Small bounded TTL cache for interactive Discord media sessions. Tokens are
 * opaque so item ids, library keys, and provider data never appear in custom
 * ids and old menus cannot grow memory without bound.
 */
export class MediaSessionCache {
    private readonly entries = new Map<string, { value: MediaSession; expiresAt: number }>();

    constructor(
        private readonly maxEntries = MAX_SESSIONS,
        private readonly ttlMs = SESSION_TTL_MS,
        private readonly now: () => number = () => Date.now()
    ) {}

    get size(): number {
        this.prune();
        return this.entries.size;
    }

    set(value: MediaSession): string {
        this.prune();
        this.makeRoom();
        const token = randomBytes(8).toString('base64url');
        this.entries.set(token, { value, expiresAt: this.now() + this.ttlMs });
        return token;
    }

    update(token: string, value: MediaSession): void {
        this.prune();
        if (!this.entries.has(token)) {
            this.makeRoom();
        } else {
            this.entries.delete(token);
        }
        this.entries.set(token, { value, expiresAt: this.now() + this.ttlMs });
    }

    get(token: string): MediaSession | undefined {
        this.prune();
        const entry = this.entries.get(token);
        if (!entry) return undefined;
        if (entry.expiresAt <= this.now()) {
            this.entries.delete(token);
            return undefined;
        }
        return entry.value;
    }

    private prune(): void {
        const now = this.now();
        for (const [token, entry] of this.entries) {
            if (entry.expiresAt <= now) {
                this.entries.delete(token);
            }
        }
    }

    private makeRoom(): void {
        while (this.entries.size >= this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
        }
    }
}

/**
 * Implements the `/media` slash command and its select menus and buttons.
 * Every mutating action is checked against the guild allowlist by the caller.
 */
export class MediaCommandHandler {
    private readonly sessions = new MediaSessionCache();

    constructor(
        private readonly settings: SettingsService,
        private readonly media: MediaService
    ) {}

    /**
     * Handles `/media browse|search|queue|history`.
     *
     * @param interaction - Chat input interaction already checked for permission
     */
    async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
        if (!interaction.guildId) {
            await interaction.reply({
                content: 'Media commands can only be used in a server.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const subcommand = interaction.options.getSubcommand(true);
            switch (subcommand) {
                case 'browse':
                    await this.edit(interaction, this.renderSources());
                    break;
                case 'search':
                    await this.search(interaction, interaction.options.getString('query', true));
                    break;
                case 'queue':
                    await this.edit(interaction, this.renderQueue());
                    break;
                case 'history':
                    await this.edit(interaction, this.renderHistory());
                    break;
                default:
                    await interaction.editReply('Unknown media command.');
                    break;
            }
        } catch (error) {
            logger.warn(`Discord media command failed: ${redactError(error)}`);
            try {
                await interaction.editReply({
                    content: FRIENDLY_MEDIA_ERROR,
                    embeds: [],
                    components: [],
                });
            } catch {
                // The interaction may have timed out or been acknowledged.
            }
        }
    }

    /**
     * Handles select menus spawned by the media command.
     *
     * @param interaction - String select interaction
     */
    async handleSelect(interaction: StringSelectMenuInteraction): Promise<void> {
        try {
            if (interaction.customId === 'media:source') {
                await this.onSourceSelect(interaction);
                return;
            }
            if (interaction.customId.startsWith('media:library:')) {
                await this.onLibrarySelect(interaction);
                return;
            }
            if (interaction.customId.startsWith('media:pick:')) {
                await this.onItemPick(interaction);
                return;
            }
        } catch (error) {
            await this.replyComponentError(interaction, error);
        }
    }

    /**
     * Handles buttons spawned by the media command.
     *
     * @param interaction - Button interaction
     * @returns True when the custom id belonged to the media command
     */
    async handleButton(interaction: ButtonInteraction): Promise<boolean> {
        if (!interaction.customId.startsWith('media:')) {
            return false;
        }
        try {
            const parts = interaction.customId.split(':');
            const action = parts[1];
            switch (action) {
                case 'sources':
                    await interaction.deferUpdate();
                    await this.edit(interaction, this.renderSources());
                    return true;
                case 'back':
                    await this.onBack(interaction, parts[2]);
                    return true;
                case 'listnav':
                    await this.onListNav(interaction, parts[2], parts[3]);
                    return true;
                case 'children':
                    await this.onChildren(interaction, parts[2]);
                    return true;
                case 'play':
                    await this.onPlayNow(interaction, parts[2]);
                    return true;
                case 'queue':
                    await this.onAddToQueue(interaction, parts[2]);
                    return true;
                case 'addshow':
                    await this.onAddCollectionToQueue(interaction, parts[2], 'show');
                    return true;
                case 'addseason':
                    await this.onAddCollectionToQueue(interaction, parts[2], 'season');
                    return true;
                case 'remove':
                    await this.onRemoveQueueItem(interaction, parts[2]);
                    return true;
                default:
                    await interaction.reply({
                        content: 'That media action is not recognized.',
                        flags: MessageFlags.Ephemeral,
                    });
                    return true;
            }
        } catch (error) {
            await this.replyComponentError(interaction, error);
            return true;
        }
    }

    private enabledSources() {
        return this.media.getSources().filter(source => source.enabled);
    }

    private playbackDefaults(sourceId: number): {
        quality: MediaQuality;
        subtitleMode: 'auto' | 'off';
    } {
        const source = this.media.getSource(sourceId);
        return {
            quality: source?.defaultQuality ?? '1080p-8',
            subtitleMode: this.settings.getPlayback().subtitlePlaybackEnabled ? 'auto' : 'off',
        };
    }

    private renderSources(): {
        embeds: EmbedBuilder[];
        components: InteractiveRow[];
    } {
        const sources = this.enabledSources();
        const embed = new EmbedBuilder()
            .setTitle('Browse media')
            .setColor(EMBED_COLOR)
            .setDescription(
                sources.length > 0
                    ? 'Choose an enabled media source.'
                    : 'No enabled media sources. Add or enable a Plex, Jellyfin, or Emby source in the WebUI.'
            );
        if (sources.length === 0) {
            return { embeds: [embed], components: [] };
        }
        const select = new StringSelectMenuBuilder()
            .setCustomId('media:source')
            .setPlaceholder('Choose a media source')
            .addOptions(
                sources.slice(0, 25).map(source =>
                    new StringSelectMenuOptionBuilder()
                        .setLabel(truncateText(source.name, 100))
                        .setValue(String(source.id))
                        .setDescription(
                            truncateText(
                                `${source.kind} · ${source.enabledLibraryCount}/${source.libraryCount} libraries`,
                                100
                            )
                        )
                )
            );
        return {
            embeds: [embed],
            components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)],
        };
    }

    private renderLibraryPicker(
        token: string,
        session: Extract<MediaSession, { kind: 'libs' }>
    ): { embeds: EmbedBuilder[]; components: InteractiveRow[] } {
        const embed = new EmbedBuilder()
            .setTitle(truncateText(`Browse ${session.sourceName}`, 256))
            .setColor(EMBED_COLOR)
            .setDescription(
                session.libraries.length > 0
                    ? `${session.libraries.length} enabled ${
                          session.libraries.length === 1 ? 'library' : 'libraries'
                      }. Choose a library.`
                    : 'No enabled movie or TV libraries for this source. Enable one in the WebUI.'
            );
        const components: InteractiveRow[] = [];
        if (session.libraries.length > 0) {
            const select = new StringSelectMenuBuilder()
                .setCustomId(`media:library:${token}`)
                .setPlaceholder('Choose a library')
                .addOptions(
                    session.libraries.slice(0, 25).map((library, index) =>
                        new StringSelectMenuOptionBuilder()
                            .setLabel(truncateText(library.title, 100))
                            .setValue(String(index))
                            .setDescription(truncateText(library.type, 100))
                    )
                );
            components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select));
        }
        const back = new ButtonBuilder()
            .setCustomId('media:sources')
            .setLabel('Back to sources')
            .setStyle(ButtonStyle.Secondary);
        components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(back));
        return { embeds: [embed], components };
    }

    private renderList(
        token: string,
        session: Extract<MediaSession, { kind: 'list' }>
    ): { embeds: EmbedBuilder[]; components: InteractiveRow[] } {
        const totalPages = Math.max(1, Math.ceil(session.total / session.pageSize));
        const lines = session.items.map((entry, index) => {
            const number = session.page * session.pageSize + index + 1;
            const sourceSuffix = session.mode === 'search' ? ` [${entry.sourceName}]` : '';
            return `${number}. ${truncateText(entry.item.title, 70)} - ${truncateText(
                itemSummaryLine(entry.item),
                50
            )}${truncateText(sourceSuffix, 40)}`;
        });
        const embed = new EmbedBuilder()
            .setTitle(truncateText(session.title, 256))
            .setColor(EMBED_COLOR)
            .setDescription(truncateText(lines.join('\n') || 'No items found.', 4096))
            .setFooter({
                text: truncateText(
                    `Page ${session.page + 1} of ${totalPages} · ${session.total} items${
                        session.note ? ` · ${session.note}` : ''
                    }`,
                    2048
                ),
            });
        const components: InteractiveRow[] = [];
        if (session.items.length > 0) {
            const select = new StringSelectMenuBuilder()
                .setCustomId(`media:pick:${token}`)
                .setPlaceholder('Choose an item')
                .addOptions(
                    session.items.slice(0, 25).map((entry, index) =>
                        new StringSelectMenuOptionBuilder()
                            .setLabel(truncateText(entry.item.title, 100))
                            .setValue(String(index))
                            .setDescription(truncateText(itemSummaryLine(entry.item), 100))
                    )
                );
            components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select));
        }
        const buttons: ButtonBuilder[] = [];
        if (totalPages > 1) {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(`media:listnav:${token}:prev`)
                    .setLabel('Previous')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(session.page <= 0),
                new ButtonBuilder()
                    .setCustomId(`media:listnav:${token}:next`)
                    .setLabel('Next')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(session.page >= totalPages - 1)
            );
        }
        if (session.backToken) {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(`media:back:${session.backToken}`)
                    .setLabel('Back')
                    .setStyle(ButtonStyle.Secondary)
            );
        }
        if (buttons.length > 0) {
            components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons.slice(0, 5)));
        }
        return { embeds: [embed], components };
    }

    private renderItem(
        token: string,
        session: Extract<MediaSession, { kind: 'item' }>
    ): { embeds: EmbedBuilder[]; components: InteractiveRow[] } {
        const { entry } = session;
        const { item } = entry;
        const source = this.media.getSource(entry.sourceId);
        const embed = new EmbedBuilder()
            .setTitle(truncateText(item.title, 256))
            .setColor(EMBED_COLOR);
        if (item.summary?.trim()) {
            embed.setDescription(truncateText(item.summary.trim(), 600));
        }
        const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
        if (item.showTitle?.trim() && item.type === 'episode') {
            fields.push({ name: 'Show', value: truncateText(item.showTitle.trim(), 1024), inline: true });
        }
        if (item.type === 'episode' && (item.seasonNumber != null || item.episodeNumber != null)) {
            const parts: string[] = [];
            if (item.seasonNumber != null) parts.push(`S${item.seasonNumber}`);
            if (item.episodeNumber != null) parts.push(`E${item.episodeNumber}`);
            fields.push({ name: 'Episode', value: parts.join(' '), inline: true });
        }
        if (item.year != null) {
            fields.push({ name: 'Year', value: String(item.year), inline: true });
        }
        fields.push({
            name: 'Source',
            value: truncateText(
                `${entry.sourceName}${source ? ` (${source.kind})` : ''}`,
                1024
            ),
            inline: true,
        });
        embed.addFields(fields);

        const buttons: ButtonBuilder[] = [];
        if (item.type === 'movie' || item.type === 'episode') {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(`media:play:${token}`)
                    .setLabel('Play now')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId(`media:queue:${token}`)
                    .setLabel('Add to queue')
                    .setStyle(ButtonStyle.Secondary)
            );
        } else if (item.type === 'show') {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(`media:children:${token}`)
                    .setLabel('Browse seasons')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId(`media:addshow:${token}`)
                    .setLabel('Add show to queue')
                    .setStyle(ButtonStyle.Secondary)
            );
        } else if (item.type === 'season') {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(`media:children:${token}`)
                    .setLabel('Browse episodes')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId(`media:addseason:${token}`)
                    .setLabel('Add season to queue')
                    .setStyle(ButtonStyle.Secondary)
            );
        }
        if (session.backToken) {
            buttons.push(
                new ButtonBuilder()
                    .setCustomId(`media:back:${session.backToken}`)
                    .setLabel('Back')
                    .setStyle(ButtonStyle.Secondary)
            );
        }
        const components: InteractiveRow[] = [];
        if (buttons.length > 0) {
            components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons.slice(0, 5)));
        }
        return { embeds: [embed], components };
    }

    private renderSession(
        token: string,
        session: MediaSession
    ): { embeds: EmbedBuilder[]; components: InteractiveRow[] } {
        switch (session.kind) {
            case 'libs':
                return this.renderLibraryPicker(token, session);
            case 'list':
                return this.renderList(token, session);
            case 'item':
                return this.renderItem(token, session);
        }
    }

    private renderQueue(): { embeds: EmbedBuilder[]; components: InteractiveRow[] } {
        const items = this.media.getQueue().filter(item => item.status !== 'played');
        const shown = items.slice(0, 25);
        const lines = shown.map((item, index) => formatQueueLine(item, index));
        const embed = new EmbedBuilder()
            .setTitle('Media queue')
            .setColor(EMBED_COLOR)
            .setDescription(
                truncateText(
                    lines.length > 0 ? lines.join('\n') : 'The queue is empty.',
                    4096
                )
            )
            .setFooter({
                text:
                    items.length > shown.length
                        ? `Showing the first ${shown.length} of ${items.length} items`
                        : `${items.length} ${items.length === 1 ? 'item' : 'items'}`,
            });

        const removable = shown.filter(item => item.status !== 'playing');
        const buttons = removable.map(item =>
            new ButtonBuilder()
                .setCustomId(`media:remove:${item.id}`)
                .setLabel(`Remove ${truncateText(item.title, 70)}`)
                .setStyle(ButtonStyle.Danger)
        );
        const components: InteractiveRow[] = [];
        for (let index = 0; index < buttons.length; index += 5) {
            components.push(
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                    ...buttons.slice(index, index + 5)
                )
            );
        }
        return { embeds: [embed], components };
    }

    private renderHistory(): { embeds: EmbedBuilder[]; components: InteractiveRow[] } {
        const entries = this.media.getHistory(10);
        const embed = new EmbedBuilder()
            .setTitle('Saved playback history')
            .setColor(EMBED_COLOR)
            .setDescription(
                truncateText(entries.map(formatHistoryLine).join('\n') || 'No saved playback history yet.', 4096)
            );
        return { embeds: [embed], components: [] };
    }

    private async search(interaction: ChatInputCommandInteraction, rawQuery: string): Promise<void> {
        const query = rawQuery.trim();
        if (!query) {
            await interaction.editReply('Enter a search term.');
            return;
        }
        const sources = this.enabledSources();
        if (sources.length === 0) {
            await interaction.editReply('No enabled media sources. Add or enable one in the WebUI.');
            return;
        }

        const settled = await Promise.allSettled(
            sources.map(async source => {
                const items = await this.media.search(source.id, query);
                return items.map<MediaListEntry>(item => ({
                    sourceId: source.id,
                    sourceName: source.name,
                    item,
                }));
            })
        );

        const entries: MediaListEntry[] = [];
        let failedSources = 0;
        for (let index = 0; index < settled.length; index++) {
            const result = settled[index];
            if (!result) continue;
            if (result.status === 'rejected') {
                failedSources += 1;
                logger.warn(
                    `Discord media search failed for ${sources[index]?.name ?? 'a source'}: ${redactError(
                        result.reason
                    )}`
                );
                continue;
            }
            for (const entry of result.value) {
                if (entries.length >= 25) break;
                entries.push(entry);
            }
        }

        if (entries.length === 0) {
            const suffix =
                failedSources > 0
                    ? ' Some media sources could not be reached.'
                    : '';
            await interaction.editReply(
                `No results found for "${truncateText(query, 100)}".${suffix}`
            );
            return;
        }

        const token = this.sessions.set({
            kind: 'list',
            mode: 'search',
            sourceId: entries[0]?.sourceId ?? sources[0]?.id ?? 0,
            sourceName: entries[0]?.sourceName ?? sources[0]?.name ?? 'Media',
            title: `Search: ${truncateText(query, 200)}`,
            items: entries,
            page: 0,
            pageSize: PAGE_SIZE,
            total: entries.length,
            note: failedSources > 0 ? 'some sources unavailable' : undefined,
        });
        const session = this.sessions.get(token);
        if (session) {
            await this.edit(interaction, this.renderSession(token, session));
        }
    }

    private async onSourceSelect(interaction: StringSelectMenuInteraction): Promise<void> {
        const sourceId = Number.parseInt(interaction.values[0] ?? '', 10);
        const source = Number.isInteger(sourceId) ? this.media.getSource(sourceId) : undefined;
        if (!source || !source.enabled) {
            await interaction.reply({
                content: 'That media source is no longer available. Run /media browse again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const libraries = this.media
            .getLibraries(source.id)
            .filter(library => library.enabled && isPlayableLibrary(library));
        const token = this.sessions.set({
            kind: 'libs',
            sourceId: source.id,
            sourceName: source.name,
            libraries,
        });
        const session = this.sessions.get(token);
        await interaction.deferUpdate();
        if (session?.kind === 'libs') {
            await this.edit(interaction, this.renderLibraryPicker(token, session));
        }
    }

    private async onLibrarySelect(interaction: StringSelectMenuInteraction): Promise<void> {
        const token = interaction.customId.slice('media:library:'.length);
        const session = this.sessions.get(token);
        if (!session || session.kind !== 'libs') {
            await interaction.reply({
                content: 'This menu has expired. Run /media browse again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const index = Number.parseInt(interaction.values[0] ?? '', 10);
        const library = Number.isInteger(index) ? session.libraries[index] : undefined;
        if (!library) {
            await interaction.reply({
                content: 'That library is no longer available. Run /media browse again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.deferUpdate();
        const page = await this.media.getLibraryItems(session.sourceId, library.key, 0, PAGE_SIZE);
        const items = page.items.map<MediaListEntry>(item => ({
            sourceId: session.sourceId,
            sourceName: session.sourceName,
            item,
        }));
        const listToken = this.sessions.set({
            kind: 'list',
            mode: 'library',
            sourceId: session.sourceId,
            sourceName: session.sourceName,
            title: `${session.sourceName} · ${library.title}`,
            libraryKey: library.key,
            items,
            page: 0,
            pageSize: PAGE_SIZE,
            total: page.total,
            backToken: token,
        });
        const listSession = this.sessions.get(listToken);
        if (listSession) {
            await this.edit(interaction, this.renderSession(listToken, listSession));
        }
    }

    private async onItemPick(interaction: StringSelectMenuInteraction): Promise<void> {
        const token = interaction.customId.slice('media:pick:'.length);
        const session = this.sessions.get(token);
        if (!session || session.kind !== 'list') {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const index = Number.parseInt(interaction.values[0] ?? '', 10);
        const entry = Number.isInteger(index) ? session.items[index] : undefined;
        if (!entry) {
            await interaction.reply({
                content: 'That item is no longer on this page.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const itemToken = this.sessions.set({
            kind: 'item',
            entry,
            backToken: token,
        });
        const itemSession = this.sessions.get(itemToken);
        await interaction.deferUpdate();
        if (itemSession?.kind === 'item') {
            await this.edit(interaction, this.renderItem(itemToken, itemSession));
        }
    }

    private async onBack(interaction: ButtonInteraction, token: string | undefined): Promise<void> {
        const session = token ? this.sessions.get(token) : undefined;
        if (!session) {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferUpdate();
        if (token) {
            await this.edit(interaction, this.renderSession(token, session));
        }
    }

    private async onListNav(
        interaction: ButtonInteraction,
        token: string | undefined,
        direction: string | undefined
    ): Promise<void> {
        const session = token ? this.sessions.get(token) : undefined;
        if (!token || !session || session.kind !== 'list') {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferUpdate();
        const updated = await this.moveListPage(token, session, direction === 'next' ? 1 : -1);
        await this.edit(interaction, this.renderList(token, updated));
    }

    private async moveListPage(
        token: string,
        session: Extract<MediaSession, { kind: 'list' }>,
        delta: number
    ): Promise<Extract<MediaSession, { kind: 'list' }>> {
        const totalPages = Math.max(1, Math.ceil(session.total / session.pageSize));
        const target = Math.max(0, Math.min(totalPages - 1, session.page + delta));
        if (target === session.page) {
            return session;
        }
        if (session.mode === 'library' && session.libraryKey) {
            const page = await this.media.getLibraryItems(
                session.sourceId,
                session.libraryKey,
                target * session.pageSize,
                session.pageSize
            );
            const updated: Extract<MediaSession, { kind: 'list' }> = {
                ...session,
                page: target,
                items: page.items.map(item => ({
                    sourceId: session.sourceId,
                    sourceName: session.sourceName,
                    item,
                })),
                total: page.total,
            };
            this.sessions.update(token, updated);
            return updated;
        }
        const all = session.allItems ?? [];
        const updated: Extract<MediaSession, { kind: 'list' }> = {
            ...session,
            page: target,
            items: all.slice(target * session.pageSize, (target + 1) * session.pageSize),
            total: all.length,
        };
        this.sessions.update(token, updated);
        return updated;
    }

    private async onChildren(
        interaction: ButtonInteraction,
        token: string | undefined
    ): Promise<void> {
        const session = token ? this.sessions.get(token) : undefined;
        if (!token || !session || session.kind !== 'item') {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferUpdate();
        const children = await this.media.getChildren(
            session.entry.sourceId,
            session.entry.item.itemId
        );
        const allItems = children.map<MediaListEntry>(item => ({
            sourceId: session.entry.sourceId,
            sourceName: session.entry.sourceName,
            item,
        }));
        if (allItems.length === 0) {
            const embed = new EmbedBuilder()
                .setTitle(truncateText(session.entry.item.title, 256))
                .setColor(EMBED_COLOR)
                .setDescription('No seasons or episodes were found for this item.');
            const back = new ButtonBuilder()
                .setCustomId(`media:back:${token}`)
                .setLabel('Back')
                .setStyle(ButtonStyle.Secondary);
            await this.edit(interaction, {
                embeds: [embed],
                components: [new ActionRowBuilder<ButtonBuilder>().addComponents(back)],
            });
            return;
        }
        const suffix = session.entry.item.type === 'show' ? 'Seasons' : 'Episodes';
        const listToken = this.sessions.set({
            kind: 'list',
            mode: 'children',
            sourceId: session.entry.sourceId,
            sourceName: session.entry.sourceName,
            title: `${session.entry.item.title} - ${suffix}`,
            allItems,
            items: allItems.slice(0, PAGE_SIZE),
            page: 0,
            pageSize: PAGE_SIZE,
            total: allItems.length,
            backToken: token,
        });
        const listSession = this.sessions.get(listToken);
        if (listSession) {
            await this.edit(interaction, this.renderSession(listToken, listSession));
        }
    }

    private async onPlayNow(interaction: ButtonInteraction, token: string | undefined): Promise<void> {
        const session = token ? this.sessions.get(token) : undefined;
        if (!token || !session || session.kind !== 'item') {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const { entry } = session;
        if (entry.item.type !== 'movie' && entry.item.type !== 'episode') {
            await interaction.reply({
                content: 'Only movies and episodes can be played directly.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const member = interaction.member as GuildMember | null;
        const voiceChannel = member?.voice?.channel;
        if (!interaction.guildId || !voiceChannel) {
            await interaction.reply({
                content: 'Join a voice channel first to play this item.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.deferUpdate();
        const { quality, subtitleMode } = this.playbackDefaults(entry.sourceId);
        const result = await this.media.playNow(
            entry.sourceId,
            entry.item.itemId,
            quality,
            subtitleMode,
            { guildId: interaction.guildId, voiceChannelId: voiceChannel.id }
        );
        await interaction.followUp({
            content: result.ok
                ? `Playing ${truncateText(entry.item.title, 150)}.`
                : safePlaybackFailure(result.message),
            flags: MessageFlags.Ephemeral,
        });
    }

    private async onAddToQueue(interaction: ButtonInteraction, token: string | undefined): Promise<void> {
        const session = token ? this.sessions.get(token) : undefined;
        if (!token || !session || session.kind !== 'item') {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const { entry } = session;
        if (entry.item.type !== 'movie' && entry.item.type !== 'episode') {
            await interaction.reply({
                content: 'Only movies and episodes can be queued directly.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferUpdate();
        const { quality, subtitleMode } = this.playbackDefaults(entry.sourceId);
        await this.media.addToQueue(entry.sourceId, entry.item.itemId, quality, subtitleMode);
        await interaction.followUp({
            content: `Added ${truncateText(entry.item.title, 150)} to the queue.`,
            flags: MessageFlags.Ephemeral,
        });
    }

    private async onAddCollectionToQueue(
        interaction: ButtonInteraction,
        token: string | undefined,
        expected: 'show' | 'season'
    ): Promise<void> {
        const session = token ? this.sessions.get(token) : undefined;
        if (!token || !session || session.kind !== 'item') {
            await interaction.reply({
                content: 'This menu has expired. Run /media again.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const { entry } = session;
        if (entry.item.type !== expected) {
            await interaction.reply({
                content: `Only ${
                    expected === 'show' ? 'shows' : 'seasons'
                } can be added with this action.`,
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferUpdate();
        const { quality, subtitleMode } = this.playbackDefaults(entry.sourceId);
        const added =
            expected === 'show'
                ? await this.media.addShowToQueue(
                      entry.sourceId,
                      entry.item.itemId,
                      quality,
                      subtitleMode
                  )
                : await this.media.addSeasonToQueue(
                      entry.sourceId,
                      entry.item.itemId,
                      quality,
                      subtitleMode
                  );
        await interaction.followUp({
            content:
                added.length > 0
                    ? `Added ${added.length} ${
                          added.length === 1 ? 'episode' : 'episodes'
                      } to the queue.`
                    : 'No episodes were found to add to the queue.',
            flags: MessageFlags.Ephemeral,
        });
    }

    private async onRemoveQueueItem(
        interaction: ButtonInteraction,
        rawId: string | undefined
    ): Promise<void> {
        const id = Number.parseInt(rawId ?? '', 10);
        if (!Number.isInteger(id)) {
            await interaction.reply({
                content: 'That queue item is no longer available.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferUpdate();
        const removed = this.media.removeQueueItem(id);
        if (!removed) {
            await interaction.followUp({
                content: 'That item is playing or no longer exists and cannot be removed.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await this.edit(interaction, this.renderQueue());
    }

    private async edit(
        interaction: ChatInputCommandInteraction | ComponentInteraction,
        view: { embeds: EmbedBuilder[]; components: InteractiveRow[] }
    ): Promise<void> {
        await interaction.editReply({
            content: '',
            embeds: view.embeds,
            components: view.components,
        });
    }

    private async replyComponentError(interaction: ComponentInteraction, error: unknown): Promise<void> {
        logger.warn(`Discord media interaction failed: ${redactError(error)}`);
        const payload: InteractionReplyOptions = {
            content: FRIENDLY_MEDIA_ERROR,
            flags: MessageFlags.Ephemeral,
        };
        try {
            if (interaction.deferred || interaction.replied) {
                await interaction.followUp(payload);
            } else {
                await interaction.reply(payload);
            }
        } catch {
            // The interaction may have expired.
        }
    }
}

function isPlayableLibrary(library: MediaLibraryDto): boolean {
    return library.type === 'movie' || library.type === 'show' || library.type === 'unknown';
}

function itemSummaryLine(item: MediaItemDto): string {
    if (item.type === 'movie') {
        return item.year ? `Movie · ${item.year}` : 'Movie';
    }
    if (item.type === 'show') {
        return item.year ? `TV show · ${item.year}` : 'TV show';
    }
    if (item.type === 'season') {
        return item.seasonNumber != null ? `Season ${item.seasonNumber}` : 'Season';
    }
    const parts: string[] = [];
    if (item.showTitle) parts.push(item.showTitle);
    if (item.seasonNumber != null || item.episodeNumber != null) {
        const season = item.seasonNumber != null ? `S${item.seasonNumber}` : '';
        const episode = item.episodeNumber != null ? `E${item.episodeNumber}` : '';
        parts.push(`${season}${episode}`);
    }
    return parts.join(' ') || 'Episode';
}

function formatQueueLine(item: QueueItemDto, index: number): string {
    const status =
        item.status === 'playing' ? 'Playing' : item.status === 'failed' ? 'Failed' : 'Queued';
    const subtitle = item.type === 'episode' ? itemSummaryLine({
        sourceId: item.sourceId,
        itemId: item.itemId,
        libraryKey: '',
        type: 'episode',
        title: item.title,
        showTitle: item.showTitle,
        seasonNumber: item.seasonNumber,
        episodeNumber: item.episodeNumber,
        year: null,
        durationMs: item.durationMs,
        thumbUrl: null,
        summary: null,
        genres: [],
    }) : item.type === 'movie' ? 'Movie' : '';
    const title = truncateText(item.title, 80);
    const detail = subtitle ? ` (${truncateText(subtitle, 60)})` : '';
    return `${index + 1}. [${status}] ${title}${detail} - ${truncateText(
        item.sourceName,
        40
    )}`;
}

function formatHistoryLine(entry: MediaHistoryDto): string {
    const progress =
        entry.durationMs != null && entry.durationMs > 0
            ? `${formatDuration(entry.positionMs)} / ${formatDuration(entry.durationMs)}`
            : formatDuration(entry.positionMs);
    const show = entry.showTitle ? ` - ${truncateText(entry.showTitle, 50)}` : '';
    const date = new Date(entry.playedAt).toISOString().slice(0, 16).replace('T', ' ');
    return `${truncateText(entry.title, 80)}${show} (${truncateText(
        entry.sourceName,
        40
    )})\n${progress} · ${date} UTC`;
}

function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '0:00';
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function safePlaybackFailure(message: string): string {
    if (message.startsWith('Another stream is already playing')) {
        return message;
    }
    if (message.startsWith('Failed to join the voice channel')) {
        return message;
    }
    if (message.startsWith('The queue is empty')) {
        return message;
    }
    return 'Playback could not start. Check the media source in the WebUI.';
}

function redactError(error: unknown): string {
    return redactSecrets(error instanceof Error ? error.message : String(error));
}
