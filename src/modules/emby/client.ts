import { redactSecrets } from '../../utils/redact';
import type { MediaLibraryType } from '../../shared/types';
import { ticksToMs, toFiniteNumber, toPositiveInt } from '../media/types';
import type {
    EmbyLibrary,
    EmbyRawItem,
    EmbyRawList,
    EmbyRawMediaSource,
    EmbyRawServerInfo,
    EmbyRawStream,
    EmbyRawUser,
} from './types';

const DEFAULT_TIMEOUT_MS = 15_000;
const ITEM_FIELDS = 'Overview,ProductionYear,RunTimeTicks,SeriesId,SeasonId,ParentId,ImageTags,Genres';
const ITEM_TYPES = 'Movie,Series';

/** Error codes emitted by the Emby client. */
export type EmbyErrorCode =
    | 'UNAUTHORIZED'
    | 'NOT_FOUND'
    | 'TIMEOUT'
    | 'NETWORK_ERROR'
    | 'HTTP_ERROR'
    | 'MALFORMED_RESPONSE'
    | 'INVALID_REQUEST';

/** Extra context attached to an EmbyError. */
export interface EmbyErrorOptions {
    status?: number | null;
    url?: string | null;
    cause?: unknown;
}

/** A typed Emby failure with a redacted URL. */
export class EmbyError extends Error {
    readonly code: EmbyErrorCode;
    readonly status: number | null;
    readonly url: string | null;

    constructor(message: string, code: EmbyErrorCode, options: EmbyErrorOptions = {}) {
        super(redactSecrets(message), options.cause === undefined ? undefined : { cause: options.cause });
        this.name = 'EmbyError';
        this.code = code;
        this.status = options.status ?? null;
        this.url = options.url ? redactSecrets(options.url) : null;
    }
}

/** Construction options for EmbyClient. */
export interface EmbyClientOptions {
    baseUrl: string;
    token: string;
    clientIdentifier: string;
    /** Optional saved user id. The first administrator is used when omitted. */
    userId?: string | null;
    timeoutMs?: number;
}

/** Page options for library browsing. */
export interface EmbyLibraryItemsOptions {
    start?: number;
    size?: number;
}

/** A page of Emby library items. */
export interface EmbyLibraryItemsPage {
    items: EmbyRawItem[];
    total: number;
}

/** A normalized Emby stream. */
export interface EmbyStream {
    id: number;
    index: number | null;
    type: 'video' | 'audio' | 'subtitle';
    codec: string | null;
    language: string | null;
    displayTitle: string | null;
    default: boolean;
    forced: boolean;
    burnable: boolean;
}

/** A normalized Emby item. */
export interface EmbyItem {
    itemId: string;
    libraryKey: string;
    type: 'movie' | 'show' | 'season' | 'episode';
    title: string;
    showTitle: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    year: number | null;
    durationMs: number | null;
    summary: string | null;
    genres: string[];
}

/** A normalized Emby item with media streams. */
export interface EmbyItemDetail extends EmbyItem {
    mediaSourceId: string | null;
    partId: string | null;
    showItemId: string | null;
    seasonItemId: string | null;
    intro: { startMs: number; endMs: number } | null;
    streams: EmbyStream[];
}

/** Information returned by a successful Emby validation call. */
export interface EmbyServerInfo {
    name: string;
    version: string;
    serverId: string;
    userId: string;
    userName: string;
}

/**
 * Normalizes an Emby server URL.
 *
 * Trailing slashes are stripped and `/emby` is appended when the URL does not
 * already contain an `emby` path segment, so both `http://host:8096` and
 * `http://host:8096/emby` resolve to the same API base. Reverse-proxy prefixes
 * are preserved.
 *
 * @param value - Raw server URL from settings
 * @returns Normalized Emby API base URL without a trailing slash
 */
export function normalizeEmbyBaseUrl(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new EmbyError('Emby server URL is required', 'INVALID_REQUEST');
    }
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        throw new EmbyError('Emby server URL is not valid', 'INVALID_REQUEST');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new EmbyError('Emby server URL must use http or https', 'INVALID_REQUEST');
    }
    if (url.username || url.password) {
        throw new EmbyError('Emby server URL must not contain credentials', 'INVALID_REQUEST');
    }
    if (url.search || url.hash) {
        throw new EmbyError('Emby server URL must not contain a query string or fragment', 'INVALID_REQUEST');
    }

    let pathname = url.pathname.replace(/\/+$/, '');
    const segments = pathname.split('/').filter(Boolean);
    if (!segments.some(segment => segment.toLowerCase() === 'emby')) {
        pathname = `${pathname === '/' ? '' : pathname}/emby`;
    }
    if (!pathname.startsWith('/')) {
        pathname = `/${pathname}`;
    }
    return `${url.origin}${pathname}`;
}

/**
 * A small Emby client for the endpoints OrbisCast needs.
 *
 * Requests send the API key in both `X-Emby-Token` and an `Authorization:
 * MediaBrowser Token="..."` header. The key is never placed in a returned URL
 * or log line.
 */
export class EmbyClient {
    private readonly apiBaseUrl: string;
    private readonly token: string;
    private readonly clientIdentifier: string;
    private readonly preferredUserId: string | null;
    private readonly timeoutMs: number;
    private resolvedUserId: string | null;
    private resolvedUserName: string | null;

    constructor(options: EmbyClientOptions) {
        this.apiBaseUrl = normalizeEmbyBaseUrl(options.baseUrl);
        this.token = requireNonEmpty(options.token, 'token');
        this.clientIdentifier = requireNonEmpty(options.clientIdentifier, 'clientIdentifier');
        this.preferredUserId = options.userId ?? null;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.resolvedUserId = null;
        this.resolvedUserName = null;

        if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
            throw new EmbyError('Emby timeout must be a positive number of milliseconds', 'INVALID_REQUEST');
        }
    }

    /** Normalized API base URL, including `/emby` when needed. */
    get baseUrl(): string {
        return this.apiBaseUrl;
    }

    /**
     * Checks the server and picks the user used for metadata and playback.
     */
    async validate(): Promise<EmbyServerInfo> {
        const info = await this.requestJson<EmbyRawServerInfo>('System/Info');
        const users = await this.requestJson<EmbyRawUser[]>('Users');
        const user = pickUser(users, this.preferredUserId);
        if (!user?.Id) {
            throw new EmbyError('Emby has no users; add a user before connecting', 'MALFORMED_RESPONSE');
        }
        this.resolvedUserId = user.Id;
        this.resolvedUserName = user.Name ?? null;

        const name = toStringOrNull(info.ServerName) ?? toStringOrNull(info.Name);
        const version = toStringOrNull(info.Version);
        const serverId = toStringOrNull(info.Id);
        if (!name || !version || !serverId) {
            throw new EmbyError('Emby server response is missing identity fields', 'MALFORMED_RESPONSE');
        }

        return {
            name,
            version,
            serverId,
            userId: user.Id,
            userName: user.Name ?? 'Emby',
        };
    }

    /**
     * Lists the server's library folders.
     */
    async getLibraries(): Promise<EmbyLibrary[]> {
        const list = await this.requestJson<EmbyRawList>('Library/MediaFolders');
        return (list.Items ?? [])
            .map(item => ({
                id: item.Id ?? '',
                title: item.Name ?? 'Untitled',
                type: normalizeLibraryType(item.CollectionType),
            }))
            .filter(library => library.id.length > 0);
    }

    /**
     * Reads one page of movies and shows from a library.
     *
     * @param libraryId - Library folder id
     * @param options - Zero-based start offset and page size
     */
    async getLibraryItems(
        libraryId: string,
        options: EmbyLibraryItemsOptions = {}
    ): Promise<EmbyLibraryItemsPage> {
        const start = options.start ?? 0;
        const size = options.size ?? 50;
        assertPage(start, size);
        const list = await this.requestJson<EmbyRawList>('Items', {
            parentId: requireId(libraryId, 'libraryId'),
            recursive: 'true',
            includeItemTypes: ITEM_TYPES,
            sortBy: 'SortName',
            sortOrder: 'Ascending',
            startIndex: String(start),
            limit: String(size),
            fields: ITEM_FIELDS,
            userId: this.requireUserId(),
        });
        const items = list.Items ?? [];
        return {
            items,
            total: toFiniteNumber(list.TotalRecordCount) ?? items.length,
        };
    }

    /**
     * Searches inside the provided libraries.
     *
     * @param query - Free text query
     * @param libraryIds - Libraries to search, normally the enabled ones
     */
    async search(
        query: string,
        libraryIds?: readonly string[]
    ): Promise<Array<{ item: EmbyRawItem; libraryId: string }>> {
        const trimmed = query.trim();
        if (!trimmed) {
            return [];
        }
        const keys = libraryIds
            ? [...libraryIds]
            : (await this.getLibraries()).map(library => library.id);
        if (keys.length === 0) {
            return [];
        }

        const seen = new Set<string>();
        const results: Array<{ item: EmbyRawItem; libraryId: string }> = [];
        for (const libraryId of keys) {
            const list = await this.requestJson<EmbyRawList>('Items', {
                parentId: libraryId,
                recursive: 'true',
                includeItemTypes: `${ITEM_TYPES},Episode`,
                searchTerm: trimmed,
                limit: '50',
                fields: ITEM_FIELDS,
                userId: this.requireUserId(),
            });
            for (const item of list.Items ?? []) {
                if (!item.Id || seen.has(item.Id)) continue;
                seen.add(item.Id);
                results.push({ item, libraryId });
            }
        }
        return results;
    }

    /**
     * Lists the seasons of a series.
     *
     * @param showId - Series id
     */
    async getSeasons(showId: string): Promise<EmbyRawItem[]> {
        const list = await this.requestJson<EmbyRawList>(
            `Shows/${encodeURIComponent(requireId(showId, 'showId'))}/Seasons`,
            {
                userId: this.requireUserId(),
                fields: ITEM_FIELDS,
            }
        );
        return list.Items ?? [];
    }

    /**
     * Lists the episodes of a season.
     *
     * @param seasonId - Season id
     */
    async getEpisodes(seasonId: string): Promise<EmbyRawItem[]> {
        const list = await this.requestJson<EmbyRawList>('Items', {
            parentId: requireId(seasonId, 'seasonId'),
            recursive: 'false',
            includeItemTypes: 'Episode',
            sortBy: 'ParentIndexNumber,IndexNumber,SortName',
            sortOrder: 'Ascending',
            fields: ITEM_FIELDS,
            userId: this.requireUserId(),
        });
        return list.Items ?? [];
    }

    /**
     * Lists every episode of a series.
     *
     * @param showId - Series id
     */
    async getAllEpisodes(showId: string): Promise<EmbyRawItem[]> {
        const list = await this.requestJson<EmbyRawList>(
            `Shows/${encodeURIComponent(requireId(showId, 'showId'))}/Episodes`,
            {
                userId: this.requireUserId(),
                fields: ITEM_FIELDS,
            }
        );
        return list.Items ?? [];
    }

    /**
     * Reads one item with its media streams.
     *
     * @param itemId - Emby item id
     */
    async getItem(itemId: string): Promise<EmbyRawItem> {
        const id = requireId(itemId, 'itemId');
        const user = this.requireUserId();
        return this.requestJson<EmbyRawItem>(`Users/${encodeURIComponent(user)}/Items/${encodeURIComponent(id)}`, {
            fields: `${ITEM_FIELDS},MediaSources,MediaStreams`,
        });
    }

    /**
     * Fetches a poster from the server so the API key stays server-side.
     *
     * @param itemId - Emby item id
     * @param width - Target width
     * @param height - Target height
     */
    async fetchThumbnail(
        itemId: string,
        width: number,
        height: number
    ): Promise<{ contentType: string; body: Buffer }> {
        const url = this.url(`Items/${encodeURIComponent(requireId(itemId, 'itemId'))}/Images/Primary`, {
            maxWidth: String(width),
            maxHeight: String(height),
            quality: '90',
        });
        let response: Response;
        try {
            response = await this.fetchWithTimeout(url, { headers: this.headers() });
        } catch (error) {
            if (isAbortError(error)) {
                throw new EmbyError('Emby thumbnail request timed out', 'TIMEOUT', {
                    url: url.toString(),
                    cause: error,
                });
            }
            throw new EmbyError('Emby thumbnail request failed', 'NETWORK_ERROR', {
                url: url.toString(),
                cause: error,
            });
        }
        if (response.status === 401 || response.status === 403) {
            throw new EmbyError('Emby rejected the API key', 'UNAUTHORIZED', {
                status: response.status,
                url: url.toString(),
            });
        }
        if (response.status === 404) {
            throw new EmbyError('Emby resource not found', 'NOT_FOUND', {
                status: response.status,
                url: url.toString(),
            });
        }
        if (!response.ok) {
            throw new EmbyError('Emby thumbnail request failed', 'HTTP_ERROR', {
                status: response.status,
                url: url.toString(),
            });
        }
        try {
            return {
                contentType: response.headers.get('content-type') ?? 'image/jpeg',
                body: Buffer.from(await response.arrayBuffer()),
            };
        } catch (error) {
            if (isAbortError(error)) {
                throw new EmbyError('Emby thumbnail request timed out', 'TIMEOUT', {
                    url: url.toString(),
                    cause: error,
                });
            }
            throw new EmbyError('Emby thumbnail request failed', 'NETWORK_ERROR', {
                url: url.toString(),
                cause: error,
            });
        }
    }

    /** User id chosen during validation. */
    get userId(): string | null {
        return this.resolvedUserId;
    }

    /** User name chosen during validation. */
    get userName(): string | null {
        return this.resolvedUserName;
    }

    private requireUserId(): string {
        if (!this.resolvedUserId) {
            throw new EmbyError('Emby user is not resolved; validate the connection first', 'INVALID_REQUEST');
        }
        return this.resolvedUserId;
    }

    private url(path: string, params: Record<string, string> = {}): URL {
        const base = this.apiBaseUrl.endsWith('/') ? this.apiBaseUrl : `${this.apiBaseUrl}/`;
        const url = new URL(path.replace(/^\/+/, ''), base);
        for (const [key, value] of Object.entries(params)) {
            url.searchParams.set(key, value);
        }
        return url;
    }

    private async requestJson<T>(path: string, params: Record<string, string> = {}): Promise<T> {
        const url = this.url(path, params);
        let response: Response;
        try {
            response = await this.fetchWithTimeout(url, { headers: this.headers() });
        } catch (error) {
            if (isAbortError(error)) {
                throw new EmbyError('Emby request timed out', 'TIMEOUT', { url: url.toString(), cause: error });
            }
            throw new EmbyError('Emby request failed', 'NETWORK_ERROR', { url: url.toString(), cause: error });
        }

        if (response.status === 401 || response.status === 403) {
            throw new EmbyError('Emby rejected the API key', 'UNAUTHORIZED', {
                status: response.status,
                url: url.toString(),
            });
        }
        if (response.status === 404) {
            throw new EmbyError('Emby resource not found', 'NOT_FOUND', {
                status: response.status,
                url: url.toString(),
            });
        }
        if (!response.ok) {
            throw new EmbyError(`Emby request failed with status ${response.status}`, 'HTTP_ERROR', {
                status: response.status,
                url: url.toString(),
            });
        }

        const text = await response.text();
        if (!text) {
            return {} as T;
        }
        try {
            return JSON.parse(text) as T;
        } catch (error) {
            throw new EmbyError('Emby returned a malformed response', 'MALFORMED_RESPONSE', {
                url: url.toString(),
                cause: error,
            });
        }
    }

    private headers(): Record<string, string> {
        return {
            'X-Emby-Token': this.token,
            Authorization: `MediaBrowser Token="${this.token}"`,
            Accept: 'application/json',
        };
    }

    private fetchWithTimeout(url: URL, init: RequestInit): Promise<Response> {
        return fetch(url, {
            ...init,
            signal: AbortSignal.timeout(this.timeoutMs),
        });
    }
}

function pickUser(users: EmbyRawUser[], preferredId: string | null): EmbyRawUser | null {
    if (preferredId) {
        const preferred = users.find(user => user.Id === preferredId);
        if (preferred) return preferred;
    }
    return users.find(user => user.Policy?.IsAdministrator) ?? users[0] ?? null;
}

/**
 * Normalizes a raw Emby item list entry.
 *
 * @param raw - Raw Emby item payload
 * @param libraryKey - Owning library folder id
 */
export function normalizeEmbyItem(raw: EmbyRawItem, libraryKey: string): EmbyItem {
    const type = normalizeItemType(raw.Type);
    const index = toPositiveInt(raw.IndexNumber);
    const parentIndex = toPositiveInt(raw.ParentIndexNumber);
    return {
        itemId: raw.Id ?? '',
        libraryKey,
        type,
        title: raw.Name ?? 'Untitled',
        showTitle: raw.SeriesName ?? (type === 'show' ? raw.Name ?? null : null),
        seasonNumber: type === 'season' ? index : type === 'episode' ? parentIndex : null,
        episodeNumber: type === 'episode' ? index : null,
        year: toFiniteNumber(raw.ProductionYear),
        durationMs: ticksToMs(raw.RunTimeTicks),
        summary: raw.Overview ?? null,
        genres: normalizeGenres(raw.Genres),
    };
}

/**
 * Normalizes a raw Emby item with its media sources and streams.
 *
 * @param raw - Raw Emby detail payload
 * @param libraryKey - Owning library folder id
 */
export function normalizeEmbyDetail(raw: EmbyRawItem, libraryKey: string): EmbyItemDetail {
    const item = normalizeEmbyItem(raw, libraryKey);
    const mediaSource: EmbyRawMediaSource | undefined = raw.MediaSources?.[0];
    const streams = mediaSource?.MediaStreams ?? raw.MediaStreams ?? [];
    return {
        ...item,
        durationMs: item.durationMs ?? ticksToMs(mediaSource?.RunTimeTicks),
        mediaSourceId: mediaSource?.Id ?? null,
        partId: null,
        showItemId: raw.SeriesId ?? (item.type === 'show' ? item.itemId : null),
        seasonItemId: raw.SeasonId ?? (item.type === 'season' ? item.itemId : null),
        intro: null,
        streams: streams.map(normalizeEmbyStream),
    };
}

/**
 * Normalizes one Emby media stream.
 *
 * @param raw - Raw Emby stream payload
 */
export function normalizeEmbyStream(raw: EmbyRawStream): EmbyStream {
    const index = toFiniteNumber(raw.Index);
    const type = raw.Type?.toLowerCase();
    const normalizedType = type === 'audio' || type === 'subtitle' ? type : 'video';
    const validIndex = index !== null && Number.isInteger(index) && index >= 0;
    return {
        id: index ?? 0,
        index: validIndex && index !== null ? index : null,
        type: normalizedType,
        codec: raw.Codec ?? null,
        language: raw.Language ?? null,
        displayTitle: raw.DisplayTitle ?? raw.Title ?? null,
        default: raw.IsDefault === true,
        forced: raw.IsForced === true,
        burnable: normalizedType === 'subtitle' && validIndex,
    };
}

function normalizeGenres(value: string[] | undefined): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return Array.from(
        new Set(
            value.filter((genre): genre is string => typeof genre === 'string' && genre.trim().length > 0)
        )
    );
}

function normalizeItemType(value: string | undefined): EmbyItem['type'] {
    if (value === 'Movie') return 'movie';
    if (value === 'Series') return 'show';
    if (value === 'Season') return 'season';
    if (value === 'Episode') return 'episode';
    throw new EmbyError(`Unsupported Emby item type: ${value ?? 'missing'}`, 'MALFORMED_RESPONSE');
}

function normalizeLibraryType(value: string | undefined): MediaLibraryType {
    const normalized = value?.toLowerCase();
    if (normalized === 'movies') return 'movie';
    if (normalized === 'tvshows') return 'show';
    if (normalized === 'music') return 'artist';
    if (normalized === 'photos') return 'photo';
    return 'unknown';
}

function requireNonEmpty(value: string, field: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new EmbyError(`Emby ${field} is required`, 'INVALID_REQUEST');
    }
    return trimmed;
}

function requireId(value: string, field: string): string {
    return requireNonEmpty(value, field);
}

function assertPage(start: number, size: number): void {
    if (!Number.isInteger(start) || start < 0) {
        throw new EmbyError('Emby start offset must be a non-negative integer', 'INVALID_REQUEST');
    }
    if (!Number.isInteger(size) || size <= 0 || size > 1000) {
        throw new EmbyError('Emby page size must be between 1 and 1000', 'INVALID_REQUEST');
    }
}

function toStringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}
