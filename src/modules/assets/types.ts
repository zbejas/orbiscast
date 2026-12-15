/**
 * Descriptor for an image whose remote URL is fetched through the public asset
 * proxy. The URL is encrypted into the capability token so the browser and
 * Discord only ever see the WebUI origin.
 */
export interface RemoteImageAsset {
    kind: 'remote-image';
    url: string;
    width?: number;
    height?: number;
}

/**
 * Descriptor for a provider thumbnail fetched server-side with the stored
 * provider token and streamed through the public asset proxy.
 */
export interface MediaThumbAsset {
    kind: 'media-thumb';
    sourceId: number;
    itemId: string;
    width?: number;
    height?: number;
}

export type AssetPayload = RemoteImageAsset | MediaThumbAsset;

export interface AssetUrlBuilder {
    /** Absolute URL under the configured public WebUI origin, or null when unavailable. */
    buildUrl(asset: AssetPayload): string | null;
    /** Root-relative path, suitable for a same-origin WebUI reference. */
    buildPath(asset: AssetPayload): string;
}

export type RemoteImageFetcher = (url: string) => Promise<{ contentType: string; body: Buffer }>;
