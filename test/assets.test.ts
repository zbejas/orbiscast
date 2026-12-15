import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import type { SettingsService } from '../src/modules/settings';
import type { MediaService } from '../src/modules/media/service';
import {
    createAssetUrlBuilder,
    decodeAssetToken,
    encodeAssetToken,
    fetchRemoteImageSafe,
    isBlockedHost,
    MAX_IMAGE_BYTES,
    validateRemoteImageUrl,
} from '../src/modules/assets';
import {
    buildPinnedRequestOptions,
    resolvePublicAddresses,
    type RemoteImageOptions,
} from '../src/modules/assets/remote-image';
import { createPublicAssetRouter } from '../src/web/public-assets';
import { encryptSecret } from '../src/utils/crypto';

const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const PUBLIC_IMAGE_URL = 'https://images.example.com/logo.png';

function makeSettings(
    publicUrl = 'https://orbiscast.example',
    key = randomBytes(32)
): SettingsService {
    return {
        getUi: () => ({ publicUrl }),
        getAssetSigningKey: () => key,
    } as unknown as SettingsService;
}

function binaryParser(
    res: NodeJS.ReadableStream,
    callback: (error: Error | null, body: Buffer) => void
): void {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    res.on('end', () => callback(null, Buffer.concat(chunks)));
    res.on('error', error => callback(error, Buffer.alloc(0)));
}

function makeApp(deps: {
    settings: SettingsService;
    media: Pick<MediaService, 'fetchThumbnail'>;
    fetchRemoteImage?: (url: string) => Promise<{ contentType: string; body: Buffer }>;
    remoteImageOptions?: RemoteImageOptions;
}) {
    const app = express();
    app.use('/embed/assets', createPublicAssetRouter(deps));
    app.use((_req, res) => {
        res.status(200).type('text/plain').send('SPA fallback');
    });
    return app;
}

function setup(options: {
    publicUrl?: string;
    key?: Buffer;
    thumbnail?: (sourceId: number, itemId: string, width?: number, height?: number) => Promise<{ contentType: string; body: Buffer }>;
    fetchRemoteImage?: (url: string) => Promise<{ contentType: string; body: Buffer }>;
    remoteImageOptions?: RemoteImageOptions;
} = {}) {
    const key = options.key ?? randomBytes(32);
    const settings = makeSettings(options.publicUrl ?? 'https://orbiscast.example', key);
    const builder = createAssetUrlBuilder(settings);
    const fetchThumbnail = vi.fn(
        options.thumbnail ??
            (async () => ({ contentType: 'image/png', body: PNG_BYTES }))
    );
    const fetchRemoteImage = options.fetchRemoteImage
        ? vi.fn(options.fetchRemoteImage)
        : undefined;
    const app = makeApp({
        settings,
        media: { fetchThumbnail } as Pick<MediaService, 'fetchThumbnail'>,
        fetchRemoteImage,
        remoteImageOptions: options.remoteImageOptions,
    });
    return { key, settings, builder, fetchThumbnail, fetchRemoteImage, app };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('asset tokens', () => {
    it('round-trips a remote image payload with clamped dimensions', () => {
        const key = randomBytes(32);
        const token = encodeAssetToken(
            {
                kind: 'remote-image',
                url: '  https://images.example.com/logo.png  ',
                width: 5,
                height: 99_999,
            },
            key
        );

        expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(decodeAssetToken(token, key)).toEqual({
            kind: 'remote-image',
            url: 'https://images.example.com/logo.png',
            width: 32,
            height: 1600,
        });
    });

    it('round-trips a media thumbnail payload', () => {
        const key = randomBytes(32);
        const payload = {
            kind: 'media-thumb' as const,
            sourceId: 7,
            itemId: 'episode-42',
            width: 640,
            height: 360,
        };

        const token = encodeAssetToken(payload, key);
        expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(decodeAssetToken(token, key)).toEqual(payload);
    });

    it('rejects tampered tokens, wrong keys, and malformed tokens', () => {
        const key = randomBytes(32);
        const token = encodeAssetToken(
            { kind: 'remote-image', url: PUBLIC_IMAGE_URL },
            key
        );
        const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;

        expect(decodeAssetToken(tampered, key)).toBeNull();
        expect(decodeAssetToken(token, randomBytes(32))).toBeNull();
        expect(decodeAssetToken('', key)).toBeNull();
        expect(decodeAssetToken('not-a-token', key)).toBeNull();
    });

    it('rejects malformed encrypted payloads', () => {
        const key = randomBytes(32);
        const encryptPayload = (payload: unknown) =>
            Buffer.from(encryptSecret(JSON.stringify(payload), key), 'utf8').toString('base64url');

        expect(decodeAssetToken(encryptPayload({ kind: 'media-thumb', sourceId: 0, itemId: 'x' }), key)).toBeNull();
        expect(
            decodeAssetToken(
                encryptPayload({ kind: 'media-thumb', sourceId: 1, itemId: 'x'.repeat(600) }),
                key
            )
        ).toBeNull();
        expect(decodeAssetToken(encryptPayload({ kind: 'unknown', url: PUBLIC_IMAGE_URL }), key)).toBeNull();

        expect(() =>
            encodeAssetToken({ kind: 'media-thumb', sourceId: 1, itemId: '' }, key)
        ).toThrow();
    });
});

describe('createAssetUrlBuilder', () => {
    it('builds URL-safe capability URLs and paths', () => {
        const key = randomBytes(32);
        const settings = makeSettings('  https://orbiscast.example/  ', key);
        const builder = createAssetUrlBuilder(settings);
        const payload = { kind: 'remote-image' as const, url: PUBLIC_IMAGE_URL };

        const path = builder.buildPath(payload);
        const url = builder.buildUrl(payload);

        expect(path).toMatch(/^\/embed\/assets\/[A-Za-z0-9_-]+$/);
        expect(decodeAssetToken(path.slice('/embed/assets/'.length), key)).toEqual(payload);
        expect(url).toMatch(/^https:\/\/orbiscast\.example\/embed\/assets\/[A-Za-z0-9_-]+$/);
        expect(decodeAssetToken((url ?? '').split('/embed/assets/')[1] ?? '', key)).toEqual(payload);
    });

    it('returns null when publicUrl is empty, invalid, or not http(s)', () => {
        const payload = { kind: 'remote-image' as const, url: PUBLIC_IMAGE_URL };
        for (const publicUrl of ['', '   ', 'not a url', 'ftp://orbiscast.example', 'javascript:alert(1)']) {
            const builder = createAssetUrlBuilder(makeSettings(publicUrl));
            expect(builder.buildUrl(payload)).toBeNull();
            expect(builder.buildPath(payload)).toMatch(/^\/embed\/assets\/[A-Za-z0-9_-]+$/);
        }
    });
});

describe('createPublicAssetRouter', () => {
    it('serves a valid remote image through the injectable fetcher', async () => {
        const { builder, fetchRemoteImage, app } = setup({
            fetchRemoteImage: async () => ({ contentType: 'image/png; charset=binary', body: PNG_BYTES }),
        });
        const path = builder.buildPath({ kind: 'remote-image', url: PUBLIC_IMAGE_URL });

        const response = await request(app)
            .get(path)
            .buffer(true)
            .parse(binaryParser)
            .expect(200);

        expect(fetchRemoteImage).toHaveBeenCalledWith(PUBLIC_IMAGE_URL);
        expect(response.headers['content-type']).toContain('image/png');
        expect(response.headers['cache-control']).toMatch(/public/);
        expect(response.headers['cache-control']).toMatch(/max-age=\d+/);
        expect(response.headers['x-content-type-options']).toBe('nosniff');
        expect(response.headers['referrer-policy']).toBe('no-referrer');
        expect(response.headers['set-cookie']).toBeUndefined();
        expect(response.body.equals(PNG_BYTES)).toBe(true);

        const head = await request(app).head(path).expect(200);
        expect(head.headers['content-type']).toContain('image/png');
        expect(head.headers['x-content-type-options']).toBe('nosniff');
        expect(head.headers['referrer-policy']).toBe('no-referrer');
        expect(head.text ?? '').toBe('');
    });

    it('resolves media thumbnails through fetchThumbnail with clamped dimensions', async () => {
        const { builder, fetchThumbnail, app } = setup({
            thumbnail: async () => ({ contentType: 'image/jpeg', body: Buffer.from('provider-thumb') }),
        });
        const path = builder.buildPath({
            kind: 'media-thumb',
            sourceId: 3,
            itemId: 'item-42',
            width: 5000,
            height: 1,
        });

        const response = await request(app)
            .get(path)
            .buffer(true)
            .parse(binaryParser)
            .expect(200);

        expect(fetchThumbnail).toHaveBeenCalledWith(3, 'item-42', 1600, 32);
        expect(response.headers['content-type']).toContain('image/jpeg');
        expect(response.body.toString()).toBe('provider-thumb');
    });

    it('returns generic 404 for invalid tokens and never falls through to the SPA', async () => {
        const { builder, fetchRemoteImage, app } = setup({
            fetchRemoteImage: async () => ({ contentType: 'image/png', body: PNG_BYTES }),
        });
        const validPath = builder.buildPath({ kind: 'remote-image', url: PUBLIC_IMAGE_URL });
        const tampered = `${validPath.slice(0, -1)}${validPath.endsWith('A') ? 'B' : 'A'}`;

        const invalidToken = await request(app).get('/embed/assets/not-a-token').expect(404);
        expect(invalidToken.text).not.toContain('SPA');
        expect(invalidToken.headers['x-content-type-options']).toBe('nosniff');
        expect(invalidToken.headers['referrer-policy']).toBe('no-referrer');

        const tamperedResponse = await request(app).get(tampered).expect(404);
        expect(tamperedResponse.text).not.toContain('SPA');
        expect(fetchRemoteImage).not.toHaveBeenCalled();

        const wrongKey = setup({ key: randomBytes(32) });
        const wrongKeyPath = wrongKey.builder.buildPath({ kind: 'remote-image', url: PUBLIC_IMAGE_URL });
        await request(app).get(wrongKeyPath).expect(404);

        await request(app).get('/embed/assets/').expect(404);
        await request(app).get('/embed/assets').expect(404);
        await request(app).get('/embed/assets/a/b/c').expect(404);
        await request(app).post(validPath).expect(404);

        await request(app).get(validPath).expect(200);
    });

    it('rejects private, loopback, metadata, credential, and non-http URLs', async () => {
        const { builder, fetchRemoteImage, app } = setup({
            fetchRemoteImage: async () => ({ contentType: 'image/png', body: PNG_BYTES }),
        });
        const blocked = [
            'http://127.0.0.1/logo.png',
            'http://localhost/logo.png',
            'http://foo.localhost/logo.png',
            'http://169.254.169.254/latest/meta-data/',
            'http://10.1.2.3/logo.png',
            'http://172.16.4.5/logo.png',
            'http://192.168.1.10/logo.png',
            'http://[::1]/logo.png',
            'http://[fe80::1]/logo.png',
            'http://[::ffff:127.0.0.1]/logo.png',
            'http://[::ffff:169.254.169.254]/latest/meta-data/',
            'http://[::ffff:10.0.0.1]/logo.png',
            'http://[2002:7f00:1::]/logo.png',
            'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/logo.png',
            'http://user:pass@images.example.com/logo.png',
            'ftp://images.example.com/logo.png',
        ];

        for (const url of blocked) {
            const path = builder.buildPath({ kind: 'remote-image', url });
            const response = await request(app).get(path).expect(404);
            expect(response.text).not.toContain(url);
        }
        expect(fetchRemoteImage).not.toHaveBeenCalled();
    });

    it('rejects invalid content types, oversized bodies, and mismatched magic bytes', async () => {
        const fetchRemoteImage = vi
            .fn()
            .mockResolvedValueOnce({ contentType: 'image/svg+xml', body: Buffer.from('<svg></svg>') })
            .mockResolvedValueOnce({ contentType: 'text/html', body: Buffer.from('<html></html>') })
            .mockResolvedValueOnce({ contentType: 'image/png', body: Buffer.alloc(MAX_IMAGE_BYTES + 1) })
            .mockResolvedValueOnce({ contentType: 'image/png', body: Buffer.from('<html>not png</html>') });
        const { builder, app } = setup({ fetchRemoteImage });
        const path = builder.buildPath({ kind: 'remote-image', url: PUBLIC_IMAGE_URL });

        for (const upstreamBody of ['<svg></svg>', '<html></html>', '', '<html>not png</html>']) {
            const response = await request(app).get(path).expect(502);
            expect(response.text).toBe('Bad gateway');
            if (upstreamBody) {
                expect(response.text).not.toContain(upstreamBody);
            }
            expect(response.text).not.toContain(PUBLIC_IMAGE_URL);
        }
    });

    it('validates media thumbnail content types, sizes, and provider failures', async () => {
        let thumbnail = async () => ({ contentType: 'text/html', body: Buffer.from('<html>') });
        const { builder, app } = setup({
            thumbnail: (...args) => thumbnail(...args),
        });
        const path = builder.buildPath({ kind: 'media-thumb', sourceId: 1, itemId: 'item-1' });

        await request(app).get(path).expect(502);

        thumbnail = async () => ({ contentType: 'image/png', body: Buffer.alloc(MAX_IMAGE_BYTES + 1) });
        await request(app).get(path).expect(502);

        thumbnail = async () => {
            throw new Error('provider unavailable');
        };
        await request(app).get(path).expect(404);
    });

    it('follows safe fetching and rejects private redirects', async () => {
        const fetchMock = vi.fn(async () => new Response(PNG_BYTES, {
            status: 200,
            headers: { 'content-type': 'image/png' },
        }));
        const { builder, app } = setup({
            remoteImageOptions: { fetchImpl: fetchMock as unknown as typeof fetch },
        });
        const publicIpPath = builder.buildPath({
            kind: 'remote-image',
            url: 'http://93.184.216.34/logo.png',
        });

        const response = await request(app)
            .get(publicIpPath)
            .buffer(true)
            .parse(binaryParser)
            .expect(200);
        expect(response.body.equals(PNG_BYTES)).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        fetchMock.mockReset();
        fetchMock.mockResolvedValue(
            new Response(null, {
                status: 302,
                headers: { location: 'http://127.0.0.1/secret.png' },
            })
        );
        const redirectPath = builder.buildPath({
            kind: 'remote-image',
            url: 'http://93.184.216.34/redirect.png',
        });
        const rejected = await request(app).get(redirectPath).expect(404);
        expect(rejected.text).toBe('Not found');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('caps redirects at two hops', async () => {
        const fetchMock = vi.fn(async () =>
            new Response(null, {
                status: 302,
                headers: { location: 'http://93.184.216.34/next.png' },
            })
        );
        const { builder, app } = setup({
            remoteImageOptions: { fetchImpl: fetchMock as unknown as typeof fetch },
        });
        const path = builder.buildPath({
            kind: 'remote-image',
            url: 'http://93.184.216.34/loop.png',
        });

        await request(app).get(path).expect(502);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('rejects hostnames whose DNS records resolve to private addresses', async () => {
        const fetchMock = vi.fn();
        await expect(
            fetchRemoteImageSafe('https://images.example.com/logo.png', {
                fetchImpl: fetchMock as unknown as typeof fetch,
                resolveHostname: async () => [{ address: '10.0.0.12' }],
            })
        ).rejects.toMatchObject({ reason: 'blocked_address' });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('remote image safety', () => {
    it('blocks IPv4-mapped, 6to4, and Teredo IPv6 addresses', () => {
        const blocked = [
            '::ffff:127.0.0.1',
            '::ffff:7f00:1',
            '::ffff:169.254.169.254',
            '::ffff:a9fe:a9fe',
            '::ffff:10.0.0.1',
            '::ffff:a00:1',
            '2002:7f00:1::',
            '2002:a9fe:a9fe::',
            '2001:0:4136:e378:8000:63bf:3fff:fdd2',
        ];
        for (const address of blocked) {
            expect(isBlockedHost(address)).toBe(true);
        }
        expect(isBlockedHost('93.184.216.34')).toBe(false);
        expect(isBlockedHost('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    });

    it('rejects IPv4-mapped, 6to4, and Teredo URLs before fetching', () => {
        const blockedUrls = [
            'http://[::ffff:127.0.0.1]/logo.png',
            'http://[::ffff:169.254.169.254]/latest/meta-data/',
            'http://[::ffff:10.0.0.1]/logo.png',
            'http://[2002:7f00:1::]/logo.png',
            'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/logo.png',
        ];
        for (const url of blockedUrls) {
            expect(validateRemoteImageUrl(url)).toMatchObject({ ok: false, reason: 'blocked_address' });
        }
    });

    it('resolves public hostnames to pinned addresses and rejects mixed DNS answers', async () => {
        expect(
            await resolvePublicAddresses('images.example.com', async () => [
                { address: '93.184.216.34' },
                { address: '2606:2800:220:1:248:1893:25c8:1946' },
            ])
        ).toEqual([
            { address: '93.184.216.34', family: 4 },
            { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        ]);

        await expect(
            resolvePublicAddresses('images.example.com', async () => [
                { address: '93.184.216.34' },
                { address: '::ffff:127.0.0.1' },
            ])
        ).rejects.toMatchObject({ reason: 'blocked_address' });
    });

    it('builds pinned request options with the original Host header and TLS identity', () => {
        const url = new URL('https://images.example.com:8443/proxy/logo.png?size=2');
        const options = buildPinnedRequestOptions({
            url,
            hostname: 'images.example.com',
            address: { address: '93.184.216.34', family: 4 },
            headers: { accept: 'image/png' },
        });

        expect(options.hostname).toBe('93.184.216.34');
        expect(options.family).toBe(4);
        expect(options.port).toBe(8443);
        expect(options.path).toBe('/proxy/logo.png?size=2');
        expect(options.headers).toMatchObject({
            accept: 'image/png',
            host: 'images.example.com:8443',
        });
        expect(options.servername).toBe('images.example.com');
        expect(options.rejectUnauthorized).toBe(true);
        expect(typeof options.checkServerIdentity).toBe('function');
    });

    it('uses the pinned IPv6 address without bracketed hostname or SNI for IP literals', () => {
        const ipv6 = '2606:2800:220:1:248:1893:25c8:1946';
        const httpOptions = buildPinnedRequestOptions({
            url: new URL(`http://[${ipv6}]/logo.png`),
            hostname: ipv6,
            address: { address: ipv6, family: 6 },
        });
        expect(httpOptions.hostname).toBe(ipv6);
        expect(httpOptions.family).toBe(6);
        expect(httpOptions.port).toBe(80);
        expect(httpOptions.headers).toMatchObject({ host: `[${ipv6}]` });
        expect(httpOptions.servername).toBeUndefined();

        const httpsOptions = buildPinnedRequestOptions({
            url: new URL('https://93.184.216.34/logo.png'),
            hostname: '93.184.216.34',
            address: { address: '93.184.216.34', family: 4 },
        });
        expect(httpsOptions.hostname).toBe('93.184.216.34');
        expect(httpsOptions.port).toBe(443);
        expect(httpsOptions.headers).toMatchObject({ host: '93.184.216.34' });
        expect(httpsOptions.servername).toBeUndefined();
        expect(httpsOptions.rejectUnauthorized).toBe(true);
    });

    it('re-validates redirect targets before fetching them', async () => {
        const fetchImpl = vi.fn(async () =>
            new Response(null, {
                status: 302,
                headers: { location: 'http://127.0.0.1/secret.png' },
            })
        );
        await expect(
            fetchRemoteImageSafe('https://images.example.com/logo.png', {
                fetchImpl: fetchImpl as unknown as typeof fetch,
                resolveHostname: async () => [{ address: '93.184.216.34' }],
            })
        ).rejects.toMatchObject({ reason: 'blocked_address' });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('follows public redirects through the injectable fetcher and validates payloads', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: { location: 'https://cdn.example.com/final.png' },
                })
            )
            .mockResolvedValueOnce(
                new Response(PNG_BYTES, {
                    status: 200,
                    headers: { 'content-type': 'image/png; charset=binary' },
                })
            );
        const result = await fetchRemoteImageSafe('https://images.example.com/logo.png', {
            fetchImpl: fetchImpl as unknown as typeof fetch,
            resolveHostname: async () => [{ address: '93.184.216.34' }],
        });
        expect(result.contentType).toBe('image/png');
        expect(result.body.equals(PNG_BYTES)).toBe(true);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('rejects SVG, malformed, and oversized payloads', async () => {
        const fetchImpl = vi.fn(async () =>
            new Response('<svg></svg>', {
                status: 200,
                headers: { 'content-type': 'image/svg+xml' },
            })
        );
        await expect(
            fetchRemoteImageSafe('https://images.example.com/logo.svg', {
                fetchImpl: fetchImpl as unknown as typeof fetch,
                resolveHostname: async () => [{ address: '93.184.216.34' }],
            })
        ).rejects.toMatchObject({ reason: 'invalid_content_type' });

        const malformed = vi.fn(async () =>
            new Response('<html>not png</html>', {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        );
        await expect(
            fetchRemoteImageSafe('https://images.example.com/logo.png', {
                fetchImpl: malformed as unknown as typeof fetch,
                resolveHostname: async () => [{ address: '93.184.216.34' }],
            })
        ).rejects.toMatchObject({ reason: 'invalid_image' });

        const oversized = vi.fn(async () =>
            new Response(PNG_BYTES, {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        );
        await expect(
            fetchRemoteImageSafe('https://images.example.com/logo.png', {
                fetchImpl: oversized as unknown as typeof fetch,
                resolveHostname: async () => [{ address: '93.184.216.34' }],
                maxBytes: 8,
            })
        ).rejects.toMatchObject({ reason: 'too_large' });
    });

    it('times out stalled remote fetches', async () => {
        const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined));
        await expect(
            fetchRemoteImageSafe('https://images.example.com/logo.png', {
                fetchImpl: fetchImpl as unknown as typeof fetch,
                resolveHostname: async () => [{ address: '93.184.216.34' }],
                timeoutMs: 10,
            })
        ).rejects.toMatchObject({ reason: 'timeout' });
    });
});
