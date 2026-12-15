import { decryptSecret, encryptSecret } from '../../utils/crypto';
import type { AssetPayload, MediaThumbAsset, RemoteImageAsset } from './types';

export const MIN_ASSET_DIMENSION = 32;
export const MAX_ASSET_DIMENSION = 1600;
export const MAX_REMOTE_IMAGE_URL_LENGTH = 8192;
export const MAX_MEDIA_ITEM_ID_LENGTH = 512;

const MAX_SOURCE_ID = 2_147_483_647;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,32768}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isCanonicalBase64(value: string): boolean {
    return BASE64_PATTERN.test(value) && Buffer.from(value, 'base64').toString('base64') === value;
}

/**
 * decryptSecret tolerates trailing characters after padding. Require the exact
 * ciphertext format produced by encryptSecret so flipping any token character
 * fails closed.
 */
function isStrictEncryptedSecret(value: string): boolean {
    const parts = value.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
        return false;
    }
    return parts.slice(1).every(isCanonicalBase64);
}

function parseDimension(value: unknown): number | undefined | null {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    return Math.min(MAX_ASSET_DIMENSION, Math.max(MIN_ASSET_DIMENSION, Math.round(value)));
}

/**
 * Validates and normalizes an asset descriptor before it is encrypted or
 * resolved. Returns null when the descriptor is malformed.
 *
 * @param value - Unknown asset payload
 * @returns Normalized asset descriptor, or null when invalid
 */
export function parseAssetPayload(value: unknown): AssetPayload | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;

    if (record.kind === 'remote-image') {
        if (typeof record.url !== 'string') {
            return null;
        }
        const url = record.url.trim();
        if (!url || url.length > MAX_REMOTE_IMAGE_URL_LENGTH) {
            return null;
        }
        const width = parseDimension(record.width);
        const height = parseDimension(record.height);
        if (width === null || height === null) {
            return null;
        }
        const payload: RemoteImageAsset = { kind: 'remote-image', url };
        if (width !== undefined) payload.width = width;
        if (height !== undefined) payload.height = height;
        return payload;
    }

    if (record.kind === 'media-thumb') {
        const sourceId = record.sourceId;
        if (
            typeof sourceId !== 'number' ||
            !Number.isInteger(sourceId) ||
            sourceId < 1 ||
            sourceId > MAX_SOURCE_ID
        ) {
            return null;
        }
        const itemId = record.itemId;
        if (
            typeof itemId !== 'string' ||
            itemId.length === 0 ||
            itemId.length > MAX_MEDIA_ITEM_ID_LENGTH ||
            CONTROL_CHARS.test(itemId)
        ) {
            return null;
        }
        const width = parseDimension(record.width);
        const height = parseDimension(record.height);
        if (width === null || height === null) {
            return null;
        }
        const payload: MediaThumbAsset = { kind: 'media-thumb', sourceId, itemId };
        if (width !== undefined) payload.width = width;
        if (height !== undefined) payload.height = height;
        return payload;
    }

    return null;
}

/**
 * Encrypts and authenticates an asset descriptor into a URL-safe capability
 * token. Tokens have no expiry and fail closed when tampered with.
 *
 * @param asset - Asset descriptor
 * @param key - 32-byte asset signing key from SettingsService
 * @returns Base64url token
 */
export function encodeAssetToken(asset: AssetPayload, key: Buffer): string {
    const normalized = parseAssetPayload(asset);
    if (!normalized) {
        throw new Error('Invalid asset payload');
    }
    const encrypted = encryptSecret(JSON.stringify(normalized), key);
    return Buffer.from(encrypted, 'utf8').toString('base64url');
}

/**
 * Decrypts and validates an asset token. Any malformed, tampered, or
 * wrong-key token returns null so callers can answer with a generic 404.
 *
 * @param token - Base64url token from the request path
 * @param key - 32-byte asset signing key from SettingsService
 * @returns Asset descriptor, or null when invalid
 */
export function decodeAssetToken(token: string, key: Buffer): AssetPayload | null {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
        return null;
    }
    try {
        const decoded = Buffer.from(token, 'base64url');
        if (decoded.length === 0 || decoded.toString('base64url') !== token) {
            return null;
        }
        const encrypted = decoded.toString('utf8');
        if (!isStrictEncryptedSecret(encrypted)) {
            return null;
        }
        const decrypted = decryptSecret(encrypted, key);
        return parseAssetPayload(JSON.parse(decrypted));
    } catch {
        return null;
    }
}
