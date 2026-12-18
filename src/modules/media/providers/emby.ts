import type { MediaSourceKind } from '../../../shared/types';
import {
    EmbyClient,
    normalizeEmbyBaseUrl,
    normalizeEmbyDetail,
    normalizeEmbyItem,
} from '../../emby/client';
import type { EmbyRawItem } from '../../emby/types';
import { AuthProxy } from '../auth-proxy';
import { selectAudioStream } from '../audio-selection';
import { directPlayAudioStreamIndex, directPlayInputOptions } from '../direct-play';
import { MEDIA_QUALITY_PRESETS } from '../quality';
import type {
    MediaItem,
    MediaItemDetail,
    MediaLibrary,
    MediaProvider,
    MediaServerInfo,
    PreparedPlayback,
    PreparePlaybackInput,
} from '../types';

export interface EmbyProviderOptions {
    baseUrl: string;
    token: string;
    clientIdentifier: string;
    userId?: string | null;
    directPlay?: boolean;
}

/**
 * Emby adapter for the shared media provider contract.
 *
 * Emby exposes HLS output under `/emby/Videos/.../master.m3u8`. A loopback
 * proxy adds the API key header so FFmpeg never receives the key in its URL
 * or arguments.
 */
export class EmbyProvider implements MediaProvider {
    readonly kind: MediaSourceKind = 'emby';
    private readonly client: EmbyClient;
    private readonly baseUrl: string;
    private proxy: AuthProxy | null = null;

    constructor(private readonly options: EmbyProviderOptions) {
        this.baseUrl = normalizeEmbyBaseUrl(options.baseUrl);
        this.client = new EmbyClient({
            baseUrl: this.baseUrl,
            token: options.token,
            clientIdentifier: options.clientIdentifier,
            userId: options.userId ?? null,
        });
    }

    async validate(): Promise<MediaServerInfo> {
        const info = await this.client.validate();
        return {
            name: info.name,
            version: info.version,
            userId: info.userId,
            userName: info.userName,
        };
    }

    async getLibraries(): Promise<MediaLibrary[]> {
        return (await this.client.getLibraries()).map(library => ({
            key: library.id,
            title: library.title,
            type: library.type,
        }));
    }

    async getLibraryItems(
        libraryKey: string,
        start: number,
        size: number
    ): Promise<{ items: MediaItem[]; total: number }> {
        const page = await this.client.getLibraryItems(libraryKey, { start, size });
        return {
            items: page.items.map(item => this.toItem(item, libraryKey)),
            total: page.total,
        };
    }

    async search(query: string, libraryKeys?: readonly string[]): Promise<MediaItem[]> {
        const results = await this.client.search(query, libraryKeys);
        return results.map(result => this.toItem(result.item, result.libraryId));
    }

    async getSeasons(showId: string): Promise<MediaItem[]> {
        return (await this.client.getSeasons(showId)).map(item => this.toItem(item, ''));
    }

    async getEpisodes(seasonId: string): Promise<MediaItem[]> {
        return (await this.client.getEpisodes(seasonId)).map(item => this.toItem(item, ''));
    }

    async getAllEpisodes(showId: string): Promise<MediaItem[]> {
        return (await this.client.getAllEpisodes(showId)).map(item => this.toItem(item, ''));
    }

    async getItem(itemId: string): Promise<MediaItemDetail> {
        return normalizeEmbyDetail(await this.client.getItem(itemId), '');
    }

    async fetchThumbnail(
        itemId: string,
        width: number,
        height: number
    ): Promise<{ contentType: string; body: Buffer }> {
        return this.client.fetchThumbnail(itemId, width, height);
    }

    async preparePlayback(input: PreparePlaybackInput): Promise<PreparedPlayback> {
        const quality = MEDIA_QUALITY_PRESETS[input.quality];
        const proxyBase = await this.ensureProxy();
        const audioSelection = selectAudioStream(input.item.streams);
        const subtitlesOff =
            input.subtitleStreamIndex === null || input.subtitleStreamIndex === undefined;
        if (this.options.directPlay === true && subtitlesOff) {
            try {
                const directUrl = new URL(
                    `Videos/${encodeURIComponent(input.item.itemId)}/stream`,
                    proxyBase.endsWith('/') ? proxyBase : `${proxyBase}/`
                );
                directUrl.searchParams.set(
                    'MediaSourceId',
                    input.item.mediaSourceId ?? input.item.itemId
                );
                directUrl.searchParams.set('PlaySessionId', input.sessionId);
                directUrl.searchParams.set('DeviceId', this.options.clientIdentifier);
                directUrl.searchParams.set('Static', 'true');
                return {
                    url: directUrl.toString(),
                    inputOptions: directPlayInputOptions(input.offsetSeconds),
                    audioStreamIndex: directPlayAudioStreamIndex(
                        input.item.streams,
                        audioSelection
                    ),
                    stop: async () => {},
                };
            } catch {
                // Fall back to the HLS transcode path when a direct URL cannot be built.
            }
        }
        const url = new URL(
            `Videos/${encodeURIComponent(input.item.itemId)}/master.m3u8`,
            proxyBase.endsWith('/') ? proxyBase : `${proxyBase}/`
        );
        const params = url.searchParams;
        params.set('MediaSourceId', input.item.mediaSourceId ?? input.item.itemId);
        params.set('PlaySessionId', input.sessionId);
        params.set('DeviceId', this.options.clientIdentifier);
        params.set('VideoCodec', 'h264');
        params.set('AudioCodec', 'aac');
        params.set('VideoBitrate', String(quality.bitrateKbps * 1000));
        params.set('AudioBitrate', '192000');
        params.set('MaxWidth', String(quality.width));
        params.set('MaxHeight', String(quality.height));
        params.set('TranscodingMaxAudioChannels', '2');
        params.set('SegmentContainer', 'ts');
        params.set('MinSegments', '1');
        params.set('BreakOnNonKeyFrames', 'True');
        if (input.subtitleStreamIndex !== null && input.subtitleStreamIndex !== undefined) {
            params.set('SubtitleStreamIndex', String(input.subtitleStreamIndex));
            params.set('SubtitleMethod', 'Encode');
        }
        if (audioSelection?.streamIndex !== null && audioSelection?.streamIndex !== undefined) {
            params.set('AudioStreamIndex', String(audioSelection.streamIndex));
        }
        if (input.offsetSeconds > 0) {
            params.set('StartTimeTicks', String(Math.round(input.offsetSeconds * 10_000_000)));
        }

        return {
            url: url.toString(),
            stop: async () => {
                const base = this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`;
                const stopUrl = new URL('Videos/ActiveEncodings', base);
                stopUrl.searchParams.set('deviceId', this.options.clientIdentifier);
                stopUrl.searchParams.set('playSessionId', input.sessionId);
                try {
                    await fetch(stopUrl, {
                        method: 'DELETE',
                        headers: this.embyHeaders(),
                        signal: AbortSignal.timeout(5000),
                    });
                } catch {
                    // Active encodings expire on their own if the stop call fails.
                }
            },
        };
    }

    async shutdown(): Promise<void> {
        await this.proxy?.stop();
        this.proxy = null;
    }

    private async ensureProxy(): Promise<string> {
        if (!this.proxy) {
            this.proxy = new AuthProxy(
                this.baseUrl,
                this.embyHeaders(),
                'Emby',
                { stripSegmentParams: ['StartTimeTicks'] }
            );
        }
        return this.proxy.start();
    }

    private embyHeaders(): Record<string, string> {
        return {
            'X-Emby-Token': this.options.token,
            Authorization: `MediaBrowser Token="${this.options.token}"`,
        };
    }

    private toItem(raw: EmbyRawItem, libraryKey: string): MediaItem {
        const item = normalizeEmbyItem(raw, libraryKey);
        return {
            itemId: item.itemId,
            libraryKey: item.libraryKey,
            type: item.type,
            title: item.title,
            showTitle: item.showTitle,
            seasonNumber: item.seasonNumber,
            episodeNumber: item.episodeNumber,
            year: item.year,
            durationMs: item.durationMs,
            summary: item.summary,
            genres: item.genres,
        };
    }
}
