import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const REMOTE_IMAGE_TIMEOUT_MS = 5000;
export const MAX_REMOTE_REDIRECTS = 2;

export const ALLOWED_IMAGE_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/avif',
]);

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain'];
const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

const blockedIps = new BlockList();
// IPv4 non-global ranges.
blockedIps.addSubnet('0.0.0.0', 8, 'ipv4');
blockedIps.addSubnet('10.0.0.0', 8, 'ipv4');
blockedIps.addSubnet('100.64.0.0', 10, 'ipv4');
blockedIps.addSubnet('127.0.0.0', 8, 'ipv4');
blockedIps.addSubnet('169.254.0.0', 16, 'ipv4');
blockedIps.addSubnet('172.16.0.0', 12, 'ipv4');
blockedIps.addSubnet('192.0.0.0', 24, 'ipv4');
blockedIps.addSubnet('192.0.2.0', 24, 'ipv4');
blockedIps.addSubnet('192.88.99.0', 24, 'ipv4');
blockedIps.addSubnet('192.168.0.0', 16, 'ipv4');
blockedIps.addSubnet('198.18.0.0', 15, 'ipv4');
blockedIps.addSubnet('198.51.100.0', 24, 'ipv4');
blockedIps.addSubnet('203.0.113.0', 24, 'ipv4');
blockedIps.addSubnet('224.0.0.0', 4, 'ipv4');
blockedIps.addSubnet('240.0.0.0', 4, 'ipv4');
// IPv6 loopback, unique-local, link-local, multicast, documentation, and
// translation/compatibility ranges. IPv4-mapped IPv6 addresses are normalized
// to IPv4 before checking the IPv4 rules; 6to4 (2002::/16) and Teredo
// (2001::/32) are blocked so embedded IPv4 targets cannot bypass them.
blockedIps.addSubnet('::', 96, 'ipv6');
blockedIps.addSubnet('64:ff9b::', 96, 'ipv6');
blockedIps.addSubnet('64:ff9b:1::', 48, 'ipv6');
blockedIps.addSubnet('100::', 64, 'ipv6');
blockedIps.addSubnet('2001::', 32, 'ipv6');
blockedIps.addSubnet('2001:2::', 48, 'ipv6');
blockedIps.addSubnet('2001:10::', 28, 'ipv6');
blockedIps.addSubnet('2001:db8::', 32, 'ipv6');
blockedIps.addSubnet('2002::', 16, 'ipv6');
blockedIps.addSubnet('fc00::', 7, 'ipv6');
blockedIps.addSubnet('fe80::', 10, 'ipv6');
blockedIps.addSubnet('ff00::', 8, 'ipv6');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class AssetFetchError extends Error {
    constructor(public readonly reason: string) {
        super(reason);
        this.name = 'AssetFetchError';
    }
}

export interface ValidatedRemoteUrl {
    url: URL;
    hostname: string;
}

export type RemoteUrlValidation =
    | ({ ok: true } & ValidatedRemoteUrl)
    | { ok: false; reason: string };

export interface RemoteImageOptions {
    timeoutMs?: number;
    maxBytes?: number;
    fetchImpl?: typeof fetch;
    /** Internal test hook that replaces real DNS resolution. */
    resolveHostname?: (hostname: string) => Promise<{ address: string }[]>;
}

/**
 * Normalizes an image content type header by dropping parameters and casing.
 *
 * @param value - Raw Content-Type header
 * @returns Lowercase media type without parameters
 */
export function normalizeImageContentType(value: string | null | undefined): string {
    return (value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function stripHostnameDecorations(hostname: string): string {
    let host = hostname.trim().toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) {
        host = host.slice(1, -1);
    }
    while (host.endsWith('.')) {
        host = host.slice(0, -1);
    }
    return host;
}

function parseIPv6Bytes(host: string): number[] | null {
    const halves = host.split('::');
    if (halves.length > 2) {
        return null;
    }
    const parseHalf = (value: string): number[] | null => {
        if (!value) {
            return [];
        }
        const tokens = value.split(':');
        const bytes: number[] = [];
        for (let index = 0; index < tokens.length; index += 1) {
            const token = tokens[index]!;
            if (token.includes('.')) {
                if (index !== tokens.length - 1 || isIP(token) !== 4) {
                    return null;
                }
                for (const part of token.split('.')) {
                    bytes.push(Number(part));
                }
                continue;
            }
            if (!/^[0-9a-f]{1,4}$/.test(token)) {
                return null;
            }
            const value = Number.parseInt(token, 16);
            bytes.push((value >> 8) & 0xff, value & 0xff);
        }
        return bytes;
    };
    const left = parseHalf(halves[0] ?? '');
    const right = halves.length === 2 ? parseHalf(halves[1] ?? '') : [];
    if (!left || !right) {
        return null;
    }
    if (halves.length === 1) {
        return left.length === 16 ? left : null;
    }
    const fill = 16 - left.length - right.length;
    if (fill < 0) {
        return null;
    }
    return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function mappedIPv4FromIPv6(host: string): string | null {
    const bytes = parseIPv6Bytes(host);
    if (!bytes) {
        return null;
    }
    for (let index = 0; index < 10; index += 1) {
        if (bytes[index] !== 0) {
            return null;
        }
    }
    if (bytes[10] !== 0xff || bytes[11] !== 0xff) {
        return null;
    }
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
}

/**
 * Returns true when a hostname or IP literal points at a loopback, private,
 * link-local, metadata, or otherwise non-public target.
 *
 * @param hostname - Hostname or IP address
 * @returns True when the target must be blocked
 */
export function isBlockedHost(hostname: string): boolean {
    const host = stripHostnameDecorations(hostname);
    if (!host) {
        return true;
    }
    if (BLOCKED_HOSTNAMES.has(host)) {
        return true;
    }
    if (BLOCKED_HOSTNAME_SUFFIXES.some(suffix => host.endsWith(suffix))) {
        return true;
    }
    const family = isIP(host);
    if (family === 4) {
        return blockedIps.check(host, 'ipv4');
    }
    if (family === 6) {
        const mapped = mappedIPv4FromIPv6(host);
        if (mapped) {
            return blockedIps.check(mapped, 'ipv4');
        }
        return blockedIps.check(host, 'ipv6');
    }
    return false;
}

/**
 * Validates a remote image URL syntax and rejects credentials and obvious
 * private targets before any network access.
 *
 * @param input - Remote image URL
 * @returns Parsed URL on success, otherwise a safe failure reason
 */
export function validateRemoteImageUrl(input: string): RemoteUrlValidation {
    let url: URL;
    try {
        url = new URL(input);
    } catch {
        return { ok: false, reason: 'invalid_url' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, reason: 'unsupported_scheme' };
    }
    if (url.username || url.password) {
        return { ok: false, reason: 'credentials' };
    }
    const hostname = stripHostnameDecorations(url.hostname);
    if (!hostname) {
        return { ok: false, reason: 'invalid_url' };
    }
    if (isBlockedHost(hostname)) {
        return { ok: false, reason: 'blocked_address' };
    }
    return { ok: true, url, hostname };
}

export interface ResolvedPublicAddress {
    address: string;
    family: 4 | 6;
}

/**
 * Resolves a hostname and rejects the request when any resolved address is
 * private, loopback, link-local, metadata, or otherwise non-public. Literal IP
 * hosts are validated directly and returned as a single pinned address.
 *
 * @param hostname - Hostname or IP literal from the validated URL
 * @param resolveHostname - Optional test resolver hook
 * @returns Public addresses that may be used for the connection
 */
export async function resolvePublicAddresses(
    hostname: string,
    resolveHostname?: (hostname: string) => Promise<{ address: string }[]>
): Promise<ResolvedPublicAddress[]> {
    const host = stripHostnameDecorations(hostname);
    const literalFamily = isIP(host);
    if (literalFamily === 4 || literalFamily === 6) {
        if (isBlockedHost(host)) {
            throw new AssetFetchError('blocked_address');
        }
        return [{ address: host, family: literalFamily }];
    }
    if (isBlockedHost(host)) {
        throw new AssetFetchError('blocked_address');
    }
    let addresses: { address: string }[];
    try {
        addresses =
            resolveHostname !== undefined
                ? await resolveHostname(host)
                : await lookup(host, { all: true, verbatim: true });
    } catch {
        throw new AssetFetchError('dns_failed');
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
        throw new AssetFetchError('dns_failed');
    }
    const pinned: ResolvedPublicAddress[] = [];
    for (const entry of addresses) {
        const address = stripHostnameDecorations(entry.address);
        const family = isIP(address);
        if (family !== 4 && family !== 6) {
            throw new AssetFetchError('dns_failed');
        }
        if (isBlockedHost(address)) {
            throw new AssetFetchError('blocked_address');
        }
        pinned.push({ address, family });
    }
    return pinned;
}

export interface PinnedRequestInput {
    url: URL;
    hostname: string;
    address: ResolvedPublicAddress;
    headers?: Record<string, string>;
}

/**
 * Builds node:http/https request options that connect to the pinned IP while
 * preserving the original Host header and TLS SNI and certificate identity.
 *
 * @param input - Validated URL, hostname, pinned address, and request headers
 * @returns Request options for the pinned connection
 */
export function buildPinnedRequestOptions(input: PinnedRequestInput): HttpsRequestOptions {
    const { url, hostname, address } = input;
    const isHttps = url.protocol === 'https:';
    const options: HttpsRequestOptions = {
        protocol: url.protocol,
        hostname: address.address,
        family: address.family,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname || '/'}${url.search}`,
        method: 'GET',
        headers: {
            ...(input.headers ?? {}),
            host: url.host,
        },
    };
    if (isHttps) {
        options.rejectUnauthorized = true;
        // Verify the certificate against the original hostname, not the pinned IP.
        options.checkServerIdentity = (_host, cert) => checkServerIdentity(hostname, cert);
        if (isIP(hostname) === 0) {
            options.servername = hostname;
        }
    }
    return options;
}

function matchesMagic(contentType: string, body: Buffer): boolean {
    switch (contentType) {
        case 'image/png': {
            const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
            return body.length >= signature.length && body.subarray(0, signature.length).equals(signature);
        }
        case 'image/jpeg':
            return body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
        case 'image/gif': {
            const header = body.subarray(0, 6).toString('ascii');
            return body.length >= 6 && (header === 'GIF87a' || header === 'GIF89a');
        }
        case 'image/webp':
            return (
                body.length >= 12 &&
                body.subarray(0, 4).toString('ascii') === 'RIFF' &&
                body.subarray(8, 12).toString('ascii') === 'WEBP'
            );
        case 'image/avif': {
            if (body.length < 12 || body.subarray(4, 8).toString('ascii') !== 'ftyp') {
                return false;
            }
            const boxSize = body.readUInt32BE(0);
            const end = Math.min(body.length, boxSize >= 16 ? boxSize : 64, 64);
            for (let offset = 8; offset + 4 <= end; offset += 4) {
                const brand = body.subarray(offset, offset + 4).toString('ascii');
                if (brand === 'avif' || brand === 'avis') {
                    return true;
                }
            }
            return false;
        }
        default:
            return false;
    }
}

function toBuffer(body: unknown): Buffer {
    if (Buffer.isBuffer(body)) {
        return body;
    }
    if (body instanceof Uint8Array) {
        return Buffer.from(body);
    }
    if (body instanceof ArrayBuffer) {
        return Buffer.from(body);
    }
    throw new AssetFetchError('invalid_body');
}

/**
 * Validates content type, size cap, and image magic bytes for a proxied
 * remote image.
 *
 * @param contentType - Upstream content type
 * @param body - Upstream response bytes
 * @param maxBytes - Maximum allowed body size
 * @returns Normalized content type and bytes
 */
export function validateRemoteImagePayload(
    contentType: string,
    body: unknown,
    maxBytes = MAX_IMAGE_BYTES
): { contentType: string; body: Buffer } {
    const normalized = normalizeImageContentType(contentType);
    if (!ALLOWED_IMAGE_TYPES.has(normalized)) {
        throw new AssetFetchError('invalid_content_type');
    }
    const buffer = toBuffer(body);
    if (buffer.length === 0) {
        throw new AssetFetchError('empty_body');
    }
    if (buffer.length > maxBytes) {
        throw new AssetFetchError('too_large');
    }
    if (!matchesMagic(normalized, buffer)) {
        throw new AssetFetchError('invalid_image');
    }
    return { contentType: normalized, body: buffer };
}

/**
 * Validates content type and size cap for a server-side provider thumbnail.
 * Provider responses are already trusted for encoding, so magic bytes are not
 * enforced here.
 *
 * @param contentType - Provider content type
 * @param body - Provider thumbnail bytes
 * @param maxBytes - Maximum allowed body size
 * @returns Normalized content type and bytes
 */
export function validateMediaThumbnailPayload(
    contentType: string,
    body: unknown,
    maxBytes = MAX_IMAGE_BYTES
): { contentType: string; body: Buffer } {
    const normalized = normalizeImageContentType(contentType);
    if (!ALLOWED_IMAGE_TYPES.has(normalized)) {
        throw new AssetFetchError('invalid_content_type');
    }
    const buffer = toBuffer(body);
    if (buffer.length === 0) {
        throw new AssetFetchError('empty_body');
    }
    if (buffer.length > maxBytes) {
        throw new AssetFetchError('too_large');
    }
    return { contentType: normalized, body: buffer };
}

function headerValue(headers: unknown, name: string): string | null {
    if (!headers) {
        return null;
    }
    if (typeof (headers as { get?: unknown }).get === 'function') {
        return (headers as Headers).get(name);
    }
    if (typeof headers === 'object') {
        const target = name.toLowerCase();
        for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
            if (key.toLowerCase() !== target) {
                continue;
            }
            if (typeof value === 'string') {
                return value;
            }
            if (Array.isArray(value) && typeof value[0] === 'string') {
                return value[0];
            }
        }
    }
    return null;
}

async function readBodyWithLimit(
    response: Response,
    maxBytes: number,
    signal: AbortSignal
): Promise<Buffer> {
    const body = response.body;
    if (!body) {
        if (typeof response.arrayBuffer !== 'function') {
            throw new AssetFetchError('invalid_body');
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > maxBytes) {
            throw new AssetFetchError('too_large');
        }
        return buffer;
    }
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for (;;) {
            if (signal.aborted) {
                throw new AssetFetchError('timeout');
            }
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            if (!value) {
                continue;
            }
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new AssetFetchError('too_large');
            }
            chunks.push(Buffer.from(value));
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks);
}

const REMOTE_IMAGE_HEADERS: Record<string, string> = {
    accept: 'image/avif,image/webp,image/gif,image/png,image/jpeg;q=0.9,*/*;q=0.1',
    'user-agent': 'OrbisCast asset proxy',
    'accept-encoding': 'identity',
};

type HopResult =
    | { redirect: string }
    | { contentType: string; body: Buffer };

function readIncomingBodyWithLimit(
    response: IncomingMessage,
    maxBytes: number,
    signal: AbortSignal
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        const cleanup = () => {
            response.off('data', onData);
            response.off('end', onEnd);
            response.off('error', onError);
            response.off('aborted', onAborted);
            response.off('close', onClose);
            signal.removeEventListener('abort', onAbort);
        };
        const finish = (error: AssetFetchError | null, buffer?: Buffer) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            if (error) {
                response.destroy();
                reject(error);
            } else {
                resolve(buffer ?? Buffer.alloc(0));
            }
        };
        const onData = (chunk: Buffer | string) => {
            if (settled) {
                return;
            }
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buffer.length;
            if (total > maxBytes) {
                finish(new AssetFetchError('too_large'));
                return;
            }
            chunks.push(buffer);
        };
        const onEnd = () => finish(null, Buffer.concat(chunks));
        const onError = () =>
            finish(new AssetFetchError(signal.aborted ? 'timeout' : 'fetch_failed'));
        const onAborted = () =>
            finish(new AssetFetchError(signal.aborted ? 'timeout' : 'fetch_failed'));
        const onClose = () => {
            if (!response.complete) {
                finish(new AssetFetchError(signal.aborted ? 'timeout' : 'fetch_failed'));
            }
        };
        const onAbort = () => finish(new AssetFetchError('timeout'));

        if (signal.aborted) {
            finish(new AssetFetchError('timeout'));
            return;
        }
        response.on('data', onData);
        response.once('end', onEnd);
        response.once('error', onError);
        response.once('aborted', onAborted);
        response.once('close', onClose);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

function requestPinned(
    validated: ValidatedRemoteUrl,
    address: ResolvedPublicAddress,
    headers: Record<string, string>,
    signal: AbortSignal
): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new AssetFetchError('timeout'));
            return;
        }
        const options = buildPinnedRequestOptions({
            url: validated.url,
            hostname: validated.hostname,
            address,
            headers,
        });
        const request =
            validated.url.protocol === 'https:' ? httpsRequest(options) : httpRequest(options);
        let settled = false;
        request.once('response', response => {
            if (settled) {
                response.destroy();
                return;
            }
            settled = true;
            resolve(response);
        });
        request.on('error', () => {
            if (settled) {
                return;
            }
            settled = true;
            reject(new AssetFetchError(signal.aborted ? 'timeout' : 'fetch_failed'));
        });
        request.end();
    });
}

async function fetchPinnedHop(
    validated: ValidatedRemoteUrl,
    address: ResolvedPublicAddress,
    signal: AbortSignal,
    maxBytes: number
): Promise<HopResult> {
    let response: IncomingMessage;
    try {
        response = await requestPinned(validated, address, REMOTE_IMAGE_HEADERS, signal);
    } catch (error) {
        if (error instanceof AssetFetchError) {
            throw error;
        }
        throw new AssetFetchError(signal.aborted ? 'timeout' : 'fetch_failed');
    }

    try {
        const status = response.statusCode ?? 0;
        if (REDIRECT_STATUSES.has(status)) {
            const location = headerValue(response.headers, 'location');
            response.destroy();
            if (!location) {
                throw new AssetFetchError('invalid_redirect');
            }
            return { redirect: location };
        }
        if (status < 200 || status >= 300) {
            response.destroy();
            throw new AssetFetchError('upstream_status');
        }

        const declaredLength = headerValue(response.headers, 'content-length');
        if (declaredLength !== null) {
            const parsedLength = Number.parseInt(declaredLength, 10);
            if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
                response.destroy();
                throw new AssetFetchError('too_large');
            }
        }

        const contentType = normalizeImageContentType(headerValue(response.headers, 'content-type'));
        if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
            response.destroy();
            throw new AssetFetchError('invalid_content_type');
        }

        const body = await readIncomingBodyWithLimit(response, maxBytes, signal);
        return { contentType, body };
    } catch (error) {
        response.destroy();
        throw error;
    }
}

async function fetchFetchHop(
    validated: ValidatedRemoteUrl,
    fetchImpl: typeof fetch,
    signal: AbortSignal,
    maxBytes: number
): Promise<HopResult> {
    let response: Response;
    try {
        response = await fetchImpl(validated.url.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: REMOTE_IMAGE_HEADERS,
        });
    } catch {
        throw new AssetFetchError(signal.aborted ? 'timeout' : 'fetch_failed');
    }

    if (REDIRECT_STATUSES.has(response.status)) {
        const location = headerValue(response.headers, 'location');
        await response.body?.cancel?.().catch(() => undefined);
        if (!location) {
            throw new AssetFetchError('invalid_redirect');
        }
        return { redirect: location };
    }
    if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new AssetFetchError('upstream_status');
    }

    const declaredLength = headerValue(response.headers, 'content-length');
    if (declaredLength !== null) {
        const parsedLength = Number.parseInt(declaredLength, 10);
        if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
            await response.body?.cancel?.().catch(() => undefined);
            throw new AssetFetchError('too_large');
        }
    }

    const contentType = normalizeImageContentType(headerValue(response.headers, 'content-type'));
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new AssetFetchError('invalid_content_type');
    }

    try {
        const body = await readBodyWithLimit(response, maxBytes, signal);
        return { contentType, body };
    } catch (error) {
        await response.body?.cancel?.().catch(() => undefined);
        throw error;
    }
}

/**
 * Fetches a remote image through the public-image safety pipeline: URL and
 * DNS validation, pinned-IP connections, at most two re-validated redirects,
 * a 5 second timeout, a 4 MB body cap, content-type allowlist, and magic-byte
 * verification.
 *
 * @param inputUrl - Remote image URL
 * @param options - Optional timeout, size, fetch, and resolver overrides
 * @returns Validated image bytes and content type
 */
export async function fetchRemoteImageSafe(
    inputUrl: string,
    options: RemoteImageOptions = {}
): Promise<{ contentType: string; body: Buffer }> {
    const fetchImpl = options.fetchImpl;
    if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
        throw new AssetFetchError('fetch_unavailable');
    }
    const timeoutMs = options.timeoutMs ?? REMOTE_IMAGE_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const run = async (): Promise<{ contentType: string; body: Buffer }> => {
        let currentUrl = inputUrl;
        for (let redirects = 0; redirects <= MAX_REMOTE_REDIRECTS; redirects += 1) {
            if (controller.signal.aborted) {
                throw new AssetFetchError('timeout');
            }
            const validated = validateRemoteImageUrl(currentUrl);
            if (!validated.ok) {
                throw new AssetFetchError(validated.reason);
            }
            const addresses = await resolvePublicAddresses(validated.hostname, options.resolveHostname);
            if (controller.signal.aborted) {
                throw new AssetFetchError('timeout');
            }

            let result: HopResult;
            if (fetchImpl) {
                result = await fetchFetchHop(validated, fetchImpl, controller.signal, maxBytes);
            } else {
                const address = addresses[0];
                if (!address) {
                    throw new AssetFetchError('dns_failed');
                }
                result = await fetchPinnedHop(validated, address, controller.signal, maxBytes);
            }

            if ('redirect' in result) {
                if (redirects >= MAX_REMOTE_REDIRECTS) {
                    throw new AssetFetchError('too_many_redirects');
                }
                try {
                    currentUrl = new URL(result.redirect, validated.url).toString();
                } catch {
                    throw new AssetFetchError('invalid_redirect');
                }
                continue;
            }
            return validateRemoteImagePayload(result.contentType, result.body, maxBytes);
        }
        throw new AssetFetchError('too_many_redirects');
    };

    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new AssetFetchError('timeout'));
        }, timeoutMs);
    });

    try {
        return await Promise.race([run(), timeout]);
    } catch (error) {
        if (error instanceof AssetFetchError) {
            throw error;
        }
        if (controller.signal.aborted) {
            throw new AssetFetchError('timeout');
        }
        throw new AssetFetchError('fetch_failed');
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

/**
 * Runs an injected remote-image fetcher with the same timeout ceiling as the
 * default pipeline.
 *
 * @param fetcher - Injected fetcher used by tests
 * @param url - Validated remote image URL
 * @returns Raw fetcher result
 */
export async function runInjectedRemoteFetcher(
    fetcher: (url: string) => Promise<{ contentType: string; body: Buffer }>,
    url: string,
    timeoutMs = REMOTE_IMAGE_TIMEOUT_MS
): Promise<{ contentType: string; body: Buffer }> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            fetcher(url),
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new AssetFetchError('timeout')), timeoutMs);
            }),
        ]);
    } catch (error) {
        if (error instanceof AssetFetchError) {
            throw error;
        }
        throw new AssetFetchError('fetch_failed');
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}
