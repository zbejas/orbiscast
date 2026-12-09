import type { MediaLibraryType } from '../../shared/types';

/** Raw Emby item fields used by the client. */
export interface EmbyRawItem {
    Id?: string;
    Name?: string;
    Type?: string;
    ParentId?: string;
    SeriesId?: string;
    SeasonId?: string;
    SeriesName?: string;
    SeasonName?: string;
    IndexNumber?: number;
    ParentIndexNumber?: number;
    ProductionYear?: number;
    RunTimeTicks?: number;
    Overview?: string;
    Genres?: string[];
    CollectionType?: string;
    ImageTags?: Record<string, string>;
    MediaSources?: EmbyRawMediaSource[];
    MediaStreams?: EmbyRawStream[];
    UserData?: { Played?: boolean };
}

/** Raw Emby media source. */
export interface EmbyRawMediaSource {
    Id?: string;
    Name?: string;
    Path?: string;
    Container?: string;
    RunTimeTicks?: number;
    MediaStreams?: EmbyRawStream[];
}

/** Raw Emby stream. */
export interface EmbyRawStream {
    Index?: number;
    Type?: string;
    Codec?: string;
    Language?: string;
    DisplayTitle?: string;
    Title?: string;
    IsDefault?: boolean;
    IsForced?: boolean;
    IsExternal?: boolean;
    IsTextSubtitleStream?: boolean;
}

/** Raw Emby list response. */
export interface EmbyRawList {
    Items?: EmbyRawItem[];
    TotalRecordCount?: number;
}

/** Raw Emby server information. */
export interface EmbyRawServerInfo {
    ServerName?: string;
    Version?: string;
    Id?: string;
}

/** Raw Emby user. */
export interface EmbyRawUser {
    Id?: string;
    Name?: string;
    Policy?: { IsAdministrator?: boolean };
}

/** Normalized Emby library. */
export interface EmbyLibrary {
    id: string;
    title: string;
    type: MediaLibraryType;
}
