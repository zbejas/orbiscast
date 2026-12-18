# Operations

## Overview

OrbisCast runs as one Node process that serves the WebUI, the API, the Discord clients, the IPTV schedulers, and Plex, Jellyfin, and Emby playback. Docker is the supported deployment. All state lives in a single data directory, so backup and recovery are file operations plus a small admin CLI for auth lockout.

## Key files

| File | Purpose |
|---|---|
| `src/index.ts` | Boot, flags, service construction, graceful shutdown |
| `src/cli/admin.ts` | Auth status, disable, and password reset |
| `src/modules/streaming/encoder.ts` | Encoder environment overrides, probing, and software fallback |
| `src/modules/assets/token.ts` | Public asset token derivation and validation |
| `src/web/public-assets.ts` | Public `/embed/assets` proxy |
| `Dockerfile` | Two-stage build and runtime image |
| `compose.yml` | Port, volume, and restart policy |
| `.github/workflows/release.yml` | Version check, release verification, Docker call, and GitHub Release creation |
| `.github/workflows/docker-publish.yml` | Reusable Docker Hub and GHCR image build and publish workflow |
| `data/` | Database, keys, logs, and cache (not committed) |
| `drizzle/` | Migrations applied on boot |

## How it works

### Boot flags

```bash
npm start                                   # tsx src/index.ts, data/ in the working directory
node dist/index.js --port 3000              # compiled server
node dist/index.js --data-dir /srv/orbiscast
node dist/index.js --test-mode              # no Discord, IPTV refresh, or media validation
```

- `PORT` overrides the HTTP port. `--port` wins.
- `--data-dir` defaults to `./data`.
- `--test-mode` is for tests and UI work. It does not fake playback.

### Environment variables

No environment variables are required. Application settings live in SQLite. These optional process variables override specific runtime behavior:

| Variable | Values and default | Behavior |
|---|---|---|
| `PORT` | Integer, default `3000` | HTTP port unless `--port` is passed. |
| `ORBISCAST_VIDEO_ENCODER` | `auto`, `software`, `nvenc`, or `vaapi`; default `auto` | Chooses the H.264 encoder. Unknown values warn and use `auto`. |
| `ORBISCAST_VAAPI_DEVICE` | Device path, default `/dev/dri/renderD128` | VAAPI render device used when VAAPI is selected. |
| `ORBISCAST_AV_SYNC_MS` | Integer milliseconds, clamped to `-5000` to `5000`; default `0` | Audio pacing offset. Positive delays audio; negative makes audio lead. |

Encoder selection details:

- `auto` prefers software `libx264`, then `libopenh264`. It uses NVENC or VAAPI only when no supported software encoder is reported.
- Explicit `nvenc` or `vaapi` first checks that FFmpeg lists the encoder, then probes a tiny 64x64 encode. If the encoder or probe fails, OrbisCast logs a warning and falls back to the software encoder.
- Probes are bounded in time and cached once per process and VAAPI device. No FFmpeg process starts at import time.
- `ORBISCAST_AV_SYNC_MS` shifts pacing timestamps and audio start timing only. It does not add or alter FFmpeg audio filters.
- Encoder and A/V sync overrides are read from the process environment during playback setup. They are not part of the SQLite settings rows.
- Legacy `.env` import maps `FFMPEG_PROFILE` and `FFMPEG_MEDIA_PROFILE` into `settings.stream` once on a pristine database. Those profile values live in Settings after import.

### Data directory

```
data/
  orbiscast.db        SQLite database, plus -wal and -shm while running
  keys.json           AES-256-GCM key and Better Auth secret, mode 0600
  logs/app.log        Winston log, rotated at 10 MB, five files kept
  cache/              IPTV downloads and the generated media placeholder clip
```

`keys.json` is created on first boot. Losing it makes stored Discord and media server tokens unrecoverable. The public asset signing key is derived from the encryption key in `keys.json`; rotating or replacing the file invalidates all existing signed asset URLs. Back up the whole directory, not just the database.

### Public URL and public asset proxy

The Public URL setting (`settings.ui.publicUrl`) serves two roles:

- It is the Better Auth base URL and trusted-origin basis. Changing it requires a restart for auth.
- It is the origin for signed Discord embed image URLs. New embeds pick up a changed value without a restart. When it is empty, invalid, or not an `http`/`https` URL without credentials, embeds omit images.

Discord fetches those embed images from `/embed/assets/:token` on the WebUI origin.

- The route is public by design: it is not under `/api`, requires no auth session or cookies, and returns `GET`/`HEAD` image responses only.
- Tokens are encrypted with AES-256-GCM using a signing key derived from the `keys.json` encryption key with HMAC-SHA256 and the label `orbiscast:public-assets:v1`. Tokens have no expiry.
- Invalid or unknown tokens and every other path under `/embed/assets` return a generic `404` with no listing. Unsafe remote targets and failed media thumbnail provider fetches also return `404`; upstream remote image failures, invalid content types, and oversized bodies return `502`.
- Remote image fetches are limited to PNG, JPEG, WebP, GIF, and AVIF, 4 MB, 5 seconds, at most two revalidated redirects, and public hosts only. Loopback, private, link-local, metadata, credential-bearing, and non-HTTP(S) targets are blocked, including hostnames whose DNS resolves to private addresses. Remote images must match their declared image magic bytes.
- Media thumbnails are fetched server-side with the stored provider credentials and must pass content type and size checks.
- Successful responses send `Cache-Control: public, max-age=86400` and never set cookies. Errors use `no-store`. Responses include `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- The WebUI's channel logo and programme artwork routes stay under `/api`, require a session when auth is enabled, and use the safe remote image pipeline: public hosts only, revalidated redirects, 5 second timeout, 4 MB cap, raster image allowlist, and magic-byte checks.

For Discord embeds to load images, the Public URL must point at an origin that Discord can reach, including through a reverse proxy. Do not put `/embed/assets` behind WebUI auth or a path that requires cookies.

### Docker

```bash
docker compose up -d
docker compose logs -f
docker compose down
```

```yaml
services:
  orbiscast:
    image: docker.io/zbejas/orbiscast:latest
    container_name: orbiscast
    restart: unless-stopped
    ports:
      - "3000:3000"
    volumes:
      - ./data:/app/data
```

- Images are published to Docker Hub (`docker.io/zbejas/orbiscast`) and GitHub Container Registry (`ghcr.io/zbejas/orbiscast`).
- No `env_file` is needed. Configure everything in the WebUI. Pass the optional encoder or A/V sync variables through `environment:` if needed.
- Put a legacy `.env` at `./data/.env` before the first start to import it once. Delete it after the import is logged.
- The image uses `node:22-trixie-slim`, because `node-datachannel` needs GLIBC 2.38 or newer.
- FFmpeg comes from the Debian package so the `azmq` audio filter is present.
- The health check calls `/api/health`.

### Releases

The root `package.json` `version` field is the only product version source.

1. Bump `package.json` in the PR that should ship. The workflow does not bump versions.
2. Merge to `master`. `.github/workflows/release.yml` runs when `package.json` or either release workflow changes.
3. The version job checks GitHub Releases for tag `<version>`. If it exists, the run stops with no image or release changes.
4. Verification runs `npm ci`, `npm run typecheck`, and `npm test`.
5. `docker-publish.yml` builds and pushes `docker.io/zbejas/orbiscast:<version>` and `ghcr.io/zbejas/orbiscast:<version>`, plus `latest` for stable new releases.
6. The release job creates tag `<version>` and the GitHub Release with generated notes, after the image push succeeds.

- A release created with `GITHUB_TOKEN` does not trigger another workflow; `release.yml` calls `docker-publish.yml` directly.
- Publishing a release manually in GitHub runs `docker-publish.yml` through `release: published`; that path pushes `<version>` but does not move `latest`.
- Run **Release** with `force` enabled to rebuild an already-released version. Verification and the image build use the existing `<version>` tag, no second release is created, and `latest` does not move.
- Pre-release versions such as `1.4.0-rc.1` get only the `<version>` tag.

### Updating

1. Back up `data/`.
2. Pull the new image or code.
3. Restart. Migrations run on boot.

A failed migration leaves the old database intact because Drizzle wraps each migration. Restore the backup if the process does not start.

### Resource limits

- Only one real stream can run. One self-bot can join only one voice channel.
- Plex, Jellyfin, and Emby transcoding use the media server's CPU or GPU, not the OrbisCast container.
- A large IPTV playlist can use noticeable memory while parsing and writing. The download cap is 50 MB.
- IPTV HLS variant resolution fetches a manifest with a 2 second timeout and 512 KB cap, only for HTTP(S) `.m3u8` URLs, and falls back to the original URL when no same-origin capped variant fits.
- On-demand stall recovery is bounded to two attempts per item and rebuilds the provider session at the current position.

### Logs

- `docker compose logs -f` shows console output.
- `data/logs/app.log` keeps the rotating file.
- The WebUI Logs page reads the in-memory ring buffer and streams new lines over SSE.
- Secrets are redacted. Do not add raw tokens or transcode URLs to new log lines.
- AuthProxy logs at most 512 bytes of an upstream 4xx or 5xx response body after replacing base URLs, running `redactSecrets`, and replacing HTTP(S) URLs with `[upstream-url]`.
- Public asset rejections log the reason only, never the token or target URL.

### Auth recovery

Auth is off by default. When enabled and the password is lost:

```bash
docker compose exec orbiscast node dist/cli/admin.js auth status
docker compose exec orbiscast node dist/cli/admin.js auth disable
docker compose exec orbiscast node dist/cli/admin.js auth reset <username> <password>
```

For a manual install:

```bash
npm run admin -- auth status
npm run admin -- auth disable
npm run admin -- auth reset <username> <password>
npm run admin -- auth status --data-dir=/srv/orbiscast
```

`auth reset` deletes the user's sessions and account rows, recreates the user, and leaves auth enabled. `auth disable` reopens the WebUI without deleting the account.

### Reverse proxy

- Set the public URL in Settings before enabling auth behind a proxy. Changing it requires a restart for auth, while new embed URLs use the new value immediately.
- Route `/embed/assets` to the app without WebUI authentication so Discord can fetch embed images. The capability token in the path is the access check.
- The session cookie is HttpOnly, SameSite=Lax, and Secure when served over HTTPS.
- The SSE endpoints need proxy buffering disabled. The API already sends `X-Accel-Buffering: no`.
- Do not expose the API without HTTPS if it is reachable from the internet.

### Shutdown

`SIGTERM` and `SIGINT` stop IPTV timers, stop playback, destroy the bot client, close the streamer with `destroy()` (never `logout()`), close the HTTP server, and close SQLite. Docker sends `SIGTERM` on `stop`.

## Gotchas and invariants

- **ZMQ port 42069 is process-wide.** `discord-video-stream` binds it for volume control. Only one OrbisCast stream can run per host. Do not expose the port. Run the app in its own container when another service uses 42069.
- **FFmpeg needs libzmq.** A static FFmpeg without it fails at `azmq` with `No such filter`.
- **Do not call `logout()` on the self-bot.** It revokes the user token. Use the shutdown path, which calls `destroy()`.
- **One token set at a time.** Editing Discord tokens reconnects both clients. Do not run a second instance with the same tokens.
- **The data volume is secret.** It contains encrypted provider tokens, the encryption key that also derives asset signing keys, source URLs, and session data.
- **WAL files belong to the database.** Copy the whole data directory or stop the app first.
- **The placeholder clip is generated.** The first media placeholder start runs FFmpeg and may take a few seconds.
- **Test mode is not a sandbox.** It skips external clients but still writes to the data directory you pass.
- **Asset proxy tokens are bearer secrets.** Never log them or treat `/embed/assets` as an authenticated route. The proxy is public and unauthenticated, while token decoding fails closed with generic 404 responses.
- **Public URL must be reachable by Discord.** A LAN-only or missing Public URL causes embeds to omit images. Reverse proxies must forward `/embed/assets` without auth or cookie stripping that breaks the image request.
- **Rotating `keys.json` invalidates asset URLs.** Existing Discord embeds keep their old URLs and stop loading images after a key change.
- **Auto encoder selection prefers software.** Do not assume NVENC or VAAPI is used when `ORBISCAST_VIDEO_ENCODER` is unset. Explicit hardware modes are probed and fall back to software with a warning.
- **Discord bitrates default below the non-Nitro ceiling.** New settings default to 3500 kbps target and 4500 kbps max. Higher values can exceed Discord's roughly 4 Mbps delivery limit and cause high-motion freezes; raise them only when the account tier and uplink support it.
- **Streaming native versions.** `node-av` stays on `6.2.0` inside `discord-video-stream` 7.0.0's `^6.1.1` range. `package.json` overrides `@lng2004/node-datachannel` to `0.33.2-20260921` for the RTX patch; keep the patch and override together and update them only when the streaming library declares support.
- **Guide times use the settings timezone.** The process applies `settings.ui.timezone` to `TZ` on boot and settings update, and guide day bounds use the timezone helper rather than assuming a fixed 24-hour day.

## Related docs

- [WebUI and API](webui.md) - routes, public assets, Discord routing, auth, and SSE
- [Database](database.md) - schema and migrations
- [Media sources](media.md) - provider transcode sessions, proxy, audio, subtitles, and stall recovery
- [IPTV](iptv.md) - source refresh, group visibility, guide timezone, and cache
