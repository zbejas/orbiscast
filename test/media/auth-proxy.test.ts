import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthProxy } from '../../src/modules/media/auth-proxy';
import { subscribeLogs } from '../../src/utils/log-bus';

describe('AuthProxy upstream diagnostics', () => {
    let upstream: Server | null = null;
    let proxy: AuthProxy | null = null;
    let unsubscribe: (() => void) | null = null;

    afterEach(async () => {
        unsubscribe?.();
        unsubscribe = null;
        await proxy?.stop();
        proxy = null;
        if (upstream) {
            await new Promise<void>(resolve => upstream!.close(() => resolve()));
            upstream = null;
        }
    });

    it('preserves error responses and logs a bounded redacted snippet', async () => {
        const secretToken = 'fixture-secret-token-123';
        const plexToken = 'fixture-plex-token-456';
        let upstreamPort = 0;
        const body = JSON.stringify({
            error: 'upstream failure',
            token: `X-Emby-Token=${secretToken}`,
            url: `https://provider.example/private/path?X-Plex-Token=${plexToken}`,
            padding: 'x'.repeat(2000),
        });
        upstream = createServer((_req, res) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(body);
        });
        await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', () => resolve()));
        const address = upstream.address();
        if (!address || typeof address === 'string') throw new Error('no upstream port');
        upstreamPort = address.port;

        const warnings: string[] = [];
        unsubscribe = subscribeLogs(entry => {
            if (entry.level === 'warn') warnings.push(entry.message);
        });

        proxy = new AuthProxy(
            `http://127.0.0.1:${upstreamPort}`,
            { Authorization: `MediaBrowser Token="${secretToken}"` },
            'Test'
        );
        const proxyBase = await proxy.start();

        const response = await fetch(`${proxyBase}/Videos/movie/master.m3u8`);
        expect(response.status).toBe(500);
        expect(await response.text()).toBe(body);

        const warning = warnings.find(line => line.includes('Test upstream responded 500'));
        expect(warning).toBeTruthy();
        expect(warning).toContain('upstream failure');
        expect(warning).not.toContain(secretToken);
        expect(warning).not.toContain(plexToken);
        expect(warning).not.toContain('provider.example');
        expect(warning).not.toContain(`127.0.0.1:${upstreamPort}`);
        expect(warning!.length).toBeLessThan(1000);
    });
});
