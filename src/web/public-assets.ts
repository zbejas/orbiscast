import { Router, type Request, type Response } from 'express';
import type { MediaService } from '../modules/media/service';
import type { SettingsService } from '../modules/settings';
import {
    AssetFetchError,
    runInjectedRemoteFetcher,
    validateMediaThumbnailPayload,
    validateRemoteImagePayload,
    validateRemoteImageUrl,
    fetchRemoteImageSafe,
    type RemoteImageOptions,
} from '../modules/assets/remote-image';
import { decodeAssetToken } from '../modules/assets/token';
import type { RemoteImageFetcher } from '../modules/assets/types';
import { getLogger } from '../utils/logger';

export { createAssetUrlBuilder } from '../modules/assets/url-builder';
export type {
    AssetPayload,
    AssetUrlBuilder,
    MediaThumbAsset,
    RemoteImageAsset,
    RemoteImageFetcher,
} from '../modules/assets/types';

export interface PublicAssetRouterDeps {
    settings: SettingsService;
    media: Pick<MediaService, 'fetchThumbnail'>;
    fetchRemoteImage?: RemoteImageFetcher;
    remoteImageOptions?: RemoteImageOptions;
}

const SAFETY_REASONS = new Set([
    'invalid_url',
    'unsupported_scheme',
    'credentials',
    'blocked_address',
    'blocked_hostname',
]);

function sendError(req: Request, res: Response, status: number, message: string): void {
    res.status(status);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', String(Buffer.byteLength(message)));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    res.end(message);
}

function sendImage(
    req: Request,
    res: Response,
    image: { contentType: string; body: Buffer }
): void {
    res.status(200);
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Content-Length', String(image.body.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    res.end(image.body);
}

function reasonOf(error: unknown): string {
    return error instanceof AssetFetchError ? error.reason : 'request_failed';
}

function statusForFetchFailure(reason: string): number {
    return SAFETY_REASONS.has(reason) ? 404 : 502;
}

function apiErrorForReason(reason: string): { status: number; code: string; message: string } {
    if (SAFETY_REASONS.has(reason)) {
        return { status: 404, code: 'not_found', message: 'No image is available' };
    }
    if (reason === 'too_large') {
        return { status: 502, code: 'image_too_large', message: 'Image exceeds the size limit' };
    }
    if (
        reason === 'invalid_content_type' ||
        reason === 'invalid_image' ||
        reason === 'empty_body' ||
        reason === 'invalid_body'
    ) {
        return { status: 502, code: 'invalid_image', message: 'Remote content is not an image' };
    }
    return { status: 502, code: 'image_fetch_failed', message: 'Image could not be fetched' };
}

/**
 * Proxies a remote image for authenticated WebUI API routes through the same
 * URL, DNS, redirect, timeout, size, content-type, and magic-byte safety
 * pipeline used by the public asset proxy.
 *
 * @param req - Express request
 * @param res - Express response
 * @param url - Remote image URL from the channel or programme row
 * @param options - Optional fetch and resolver overrides for tests
 */
export async function proxyRemoteImageForApi(
    req: Request,
    res: Response,
    url: string | null | undefined,
    options: RemoteImageOptions = {}
): Promise<void> {
    const sendApiError = (status: number, code: string, message: string): void => {
        res.status(status).json({ error: { code, message } });
    };

    if (!url) {
        sendApiError(404, 'not_found', 'No image is available');
        return;
    }
    const validation = validateRemoteImageUrl(url);
    if (!validation.ok) {
        sendApiError(404, 'not_found', 'No image is available');
        return;
    }

    try {
        const fetched = await fetchRemoteImageSafe(url, options);
        const image = validateRemoteImagePayload(fetched.contentType, fetched.body, options.maxBytes);
        res.status(200);
        res.setHeader('Content-Type', image.contentType);
        res.setHeader('Content-Length', String(image.body.length));
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        res.end(image.body);
    } catch (error) {
        const mapped = apiErrorForReason(reasonOf(error));
        sendApiError(mapped.status, mapped.code, mapped.message);
    }
}

/**
 * Creates the public `/embed/assets` router. Mount it at `/embed/assets` before the SPA
 * fallback; it serves capability-token images without auth or cookies and
 * answers every unknown path with a generic 404 so it never falls through.
 *
 * @param deps - Settings, media thumbnail service, and optional test fetcher
 * @returns Express router
 */
export function createPublicAssetRouter(deps: PublicAssetRouterDeps): Router {
    const router = Router();
    const logger = getLogger();

    router.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        next();
    });

    const handleAsset = async (req: Request, res: Response): Promise<void> => {
        const reject = (reason: string, status = 404) => {
            logger.warn(`Public asset request rejected (${reason})`);
            sendError(req, res, status, status === 404 ? 'Not found' : 'Bad gateway');
        };

        try {
            const token = typeof req.params.token === 'string' ? req.params.token : '';
            const asset = decodeAssetToken(token, deps.settings.getAssetSigningKey());
            if (!asset) {
                reject('invalid_token', 404);
                return;
            }

            if (asset.kind === 'media-thumb') {
                let image: { contentType: string; body: Buffer };
                try {
                    image = await deps.media.fetchThumbnail(
                        asset.sourceId,
                        asset.itemId,
                        asset.width,
                        asset.height
                    );
                } catch {
                    reject('media_fetch_failed', 404);
                    return;
                }
                try {
                    const validated = validateMediaThumbnailPayload(image.contentType, image.body);
                    sendImage(req, res, validated);
                } catch (error) {
                    reject(reasonOf(error), 502);
                }
                return;
            }

            const validation = validateRemoteImageUrl(asset.url);
            if (!validation.ok) {
                reject(validation.reason, 404);
                return;
            }

            try {
                let image: { contentType: string; body: Buffer };
                if (deps.fetchRemoteImage) {
                    const raw = await runInjectedRemoteFetcher(deps.fetchRemoteImage, asset.url);
                    image = validateRemoteImagePayload(raw.contentType, raw.body);
                } else {
                    image = await fetchRemoteImageSafe(asset.url, deps.remoteImageOptions);
                }
                sendImage(req, res, image);
            } catch (error) {
                const reason = reasonOf(error);
                reject(reason, statusForFetchFailure(reason));
            }
        } catch {
            logger.warn('Public asset request rejected (request_failed)');
            sendError(req, res, 502, 'Bad gateway');
        }
    };

    router.get('/:token', handleAsset);
    router.head('/:token', handleAsset);

    router.use((req, res) => {
        logger.warn('Public asset request rejected (unknown_path)');
        sendError(req, res, 404, 'Not found');
    });

    return router;
}
