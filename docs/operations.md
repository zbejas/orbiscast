# Operations

## Overview

OrbisCast runs as one Node process that serves the WebUI, the API, the Discord clients, the IPTV schedulers, and Plex or Jellyfin playback. Docker is the supported deployment. All state lives in a single data directory, so backup and recovery are file operations plus a small admin CLI for auth lockout.

## Key files

| File | Purpose |
|---|---|
| `src/index.ts` | Boot, flags, service construction, graceful shutdown |
| `src/cli/admin.ts` | Auth status, disable, and password reset |
| `Dockerfile` | Two-stage build and runtime image |
| `compose.yml` | Port, volume, and restart policy |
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

- `PORT` is the only environment override. `--port` wins.
- `--data-dir` defaults to `./data`.
- `--test-mode` is for tests and UI work. It does not fake playback.

### Data directory

```
data/
  orbiscast.db        SQLite database, plus -wal and -shm while running
  keys.json           AES-256-GCM key and Better Auth secret, mode 0600
  logs/app.log        Winston log, rotated at 10 MB, five files kept
  cache/              IPTV downloads and the generated media placeholder clip
```

`keys.json` is created on first boot. Losing it makes stored Discord and media server tokens unrecoverable. Back up the whole directory, not just the database.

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

- No `env_file` is needed. Configure everything in the WebUI.
- Put a legacy `.env` at `./data/.env` before the first start to import it once. Delete it after the import is logged.
- The image uses `node:22-trixie-slim`, because `node-datachannel` needs GLIBC 2.38 or newer.
- FFmpeg comes from the Debian package so the `azmq` audio filter is present.
- The health check calls `/api/health`.

### Updating

1. Back up `data/`.
2. Pull the new image or code.
3. Restart. Migrations run on boot.

A failed migration leaves the old database intact because Drizzle wraps each migration. Restore the backup if the process does not start.

### Resource limits

- Only one real stream can run. One self-bot can join only one voice channel.
- Plex and Jellyfin transcoding use the media server's CPU or GPU, not the OrbisCast container.
- A large IPTV playlist can use noticeable memory while parsing and writing. The download cap is 50 MB.

### Logs

- `docker compose logs -f` shows console output.
- `data/logs/app.log` keeps the rotating file.
- The WebUI Logs page reads the in-memory ring buffer and streams new lines over SSE.
- Secrets are redacted. Do not add raw tokens or transcode URLs to new log lines.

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

- Set the public URL in Settings before enabling auth behind a proxy.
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
- **The data volume is secret.** It contains encrypted provider tokens, the encryption key, source URLs, and session data.
- **WAL files belong to the database.** Copy the whole data directory or stop the app first.
- **The placeholder clip is generated.** The first media placeholder start runs FFmpeg and may take a few seconds.
- **Test mode is not a sandbox.** It skips external clients but still writes to the data directory you pass.

## Related docs

- [WebUI and API](webui.md) - routes, auth, and SSE
- [Database](database.md) - schema and migrations
- [Media sources](media.md) - provider transcode sessions and proxy
- [IPTV](iptv.md) - source refresh and cache


## Hardware video encoder selection

OrbisCast checks hardware encoding before choosing it for IPTV and on-demand transcoding. The check requires FFmpeg to list the encoder and successfully encode a one-frame test. If NVENC and VAAPI are unavailable, OrbisCast tests `libopenh264` and uses its baseline-profile encoder when the one-frame test passes. If `libopenh264` is unavailable or fails its test, startup reports that no Discord-safe software H.264 encoder is available unless `ORBISCAST_ALLOW_LIBX264_FALLBACK=1` explicitly permits the unverified `libx264` fallback. A hardware encoder that fails during stream startup retries with the tested software choice.

- `ORBISCAST_VIDEO_ENCODER=auto` (default): try NVENC, then VAAPI, then software.
- `ORBISCAST_VIDEO_ENCODER=software`: use tested `libopenh264` for H.264 when available; otherwise use libx264 (and libx265 for H.265).
- `ORBISCAST_VIDEO_ENCODER=nvenc`: test NVENC, then fall back to software if unavailable.
- `ORBISCAST_VIDEO_ENCODER=vaapi`: test VAAPI, then fall back to software if unavailable.
- `ORBISCAST_ALLOW_LIBX264_FALLBACK=1`: explicitly permit the unverified libx264 fallback when libopenh264 is unavailable. Leave unset unless required for compatibility.
- `ORBISCAST_VAAPI_DEVICE=/dev/dri/renderD128`: optional VAAPI device override.

Hardware acceleration requires the matching host driver and device access inside the container. A listed FFmpeg encoder alone is not treated as proof that the GPU is usable.


## Audio/video sync calibration

Audio and video are paced independently against their media timestamps. OrbisCast logs the observed A/V PTS offset every 30 seconds. If a real playback test confirms a consistent offset, `ORBISCAST_AV_SYNC_MS` can apply a small one-time audio start adjustment:

- Positive values discard initial audio frames to advance audio when it is behind.
- Negative values delay audio start when audio is ahead.
- The default is `0` (no adjustment); values are clamped to +/-5000 ms.

Do not set an offset based on guesswork. Measure playback first, change the value, and re-test both IPTV and on-demand streams.


## FFmpeg source resilience

All profiles now tolerate corrupt input packets and avoid aborting on isolated decode errors. HTTP IPTV and on-demand media sources receive reconnect handling; local media files do not receive network reconnect flags. The `low-latency` profile retains its low-buffering settings while also discarding corrupt packets. The `iptv-resilience` profile keeps its longer retry window and larger probe settings.


## Streaming diagnostics

Every 30 seconds, OrbisCast reports submitted frame rate, sender-call duration, paced and late frames, cumulative/max lateness, and audio/video presentation-timestamp offset. It also reports average and maximum FFmpeg demux packet-arrival gaps for video and audio. Packet-arrival gaps help distinguish upstream FFmpeg decode/encode stalls from Discord sender pacing delays; they are not an RTP packet-delivery counter.


On startup, the audio sender waits for the first video frame before submitting its first audio packet, with a 1.5-second safety timeout if video does not arrive. This prevents an indefinite audio stall while keeping initial audio submission aligned with video startup.


## IPTV HLS master playlists

For HTTP `.m3u8` master playlists, OrbisCast checks the manifest and selects the highest-bandwidth video variant when it can do so without dropping a separate external audio rendition. If the manifest uses an external audio playlist, is not a master playlist, is too large, or cannot be fetched with the supplied provider headers, OrbisCast leaves the original URL unchanged for FFmpeg. Relative variant URLs inherit the master query token only when they remain on the same origin.

If a provider's external HLS audio playlist is known to fail while its selected video variant contains embedded audio, `ORBISCAST_HLS_IGNORE_EXTERNAL_AUDIO=1` opts into selecting the video variant anyway. This is off by default because it can remove audio when the provider truly uses a separate audio track.
