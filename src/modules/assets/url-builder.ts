import type { SettingsService } from '../settings';
import { encodeAssetToken, parseAssetPayload } from './token';
import type { AssetPayload, AssetUrlBuilder } from './types';

/**
 * Resolves the configured public WebUI origin. Invalid values disable signed
 * asset URLs. Both http and https are accepted so local and self-hosted
 * deployments keep working, but asset tokens are bearer capabilities: serve
 * them over HTTPS outside a trusted LAN.
 */
function resolvePublicBaseUrl(settings: SettingsService): string | null {
    const raw = settings.getUi().publicUrl?.trim();
    if (!raw) {
        return null;
    }
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    if (parsed.username || parsed.password) {
        return null;
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${path}`;
}

/**
 * Builds signed, no-expiry capability URLs for public assets served under the
 * WebUI origin. HTTP is allowed for local/self-hosted origins, but tokens must
 * be served over HTTPS outside a trusted LAN. When the public URL is unset or
 * invalid, buildUrl returns null so embeds omit images rather than exposing
 * provider URLs.
 *
 * @param settings - Application settings service
 * @returns URL and path builder bound to the current settings
 */
export function createAssetUrlBuilder(settings: SettingsService): AssetUrlBuilder {
    const buildPath = (asset: AssetPayload): string => {
        const normalized = parseAssetPayload(asset);
        if (!normalized) {
            throw new Error('Invalid asset payload');
        }
        const token = encodeAssetToken(normalized, settings.getAssetSigningKey());
        return `/embed/assets/${token}`;
    };

    return {
        buildPath,
        buildUrl(asset: AssetPayload): string | null {
            const base = resolvePublicBaseUrl(settings);
            if (!base) {
                return null;
            }
            try {
                return `${base}${buildPath(asset)}`;
            } catch {
                return null;
            }
        },
    };
}
