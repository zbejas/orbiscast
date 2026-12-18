# OrbisCast

[![GitHub build status](https://img.shields.io/github/actions/workflow/status/zbejas/orbiscast/ci.yml?label=master%20build)](https://github.com/zbejas/orbiscast/actions/workflows/ci.yml)
[![GitHub last commit](https://img.shields.io/github/last-commit/zbejas/orbiscast)](https://github.com/zbejas/orbiscast/commits/master)
[![GitHub issues](https://img.shields.io/github/issues/zbejas/orbiscast)](https://github.com/zbejas/orbiscast/issues)
[![GitHub pull requests](https://img.shields.io/github/issues-pr/zbejas/orbiscast)](https://github.com/zbejas/orbiscast/pulls)
[![GitHub license](https://img.shields.io/github/license/zbejas/orbiscast)](https://github.com/zbejas/orbiscast/blob/master/LICENSE.md)
[![Release](https://img.shields.io/github/v/release/zbejas/orbiscast)](https://github.com/zbejas/orbiscast/releases)
[![Docker Image Size (latest by date)](https://img.shields.io/docker/image-size/zbejas/orbiscast?sort=date)](https://hub.docker.com/r/zbejas/orbiscast)
[![Docker Pulls](https://img.shields.io/docker/pulls/zbejas/orbiscast)](https://hub.docker.com/r/zbejas/orbiscast)

OrbisCast streams IPTV channels and on-demand Plex, Jellyfin, or Emby media into Discord voice channels. A browser-based WebUI manages the bot, IPTV sources, channel visibility, the EPG, media sources, Discord permissions, streaming settings, and logs. Configuration lives in SQLite, not in environment variables.

Each media source adds a virtual on-demand channel. When selected in Discord it joins the voice channel and loops a branded placeholder. Playback starts only when someone picks a movie or episode in the WebUI or through the `/media` command. One queue can mix Plex, Jellyfin, and Emby items, with play, pause, resume, stop, skip, reorder, shuffle, and clear. OrbisCast saves playback progress, so the Dashboard and Media page offer Continue watching with Resume from the last position. The Dashboard lists the viewers currently in the stream voice channel, and the viewer count stays visible in the now-playing surfaces on every page. When an episode is finished, it recommends the next episode of that series. The Guide offers timezone-aware Timeline and Now & Next views, per-guild automatic voice routing can pick a voice channel from the current programme, and optional announcements can post stream starts to a Discord text channel.

> [!CAUTION]
> Self-bots violate Discord's Terms of Service and can get an account banned. Use a secondary account and accept the risk. Never commit real tokens. The WebUI encrypts Discord and media server tokens at rest, but the host and the `data/` volume still need protection.

> [!NOTE]
> This project streams content you are allowed to access. You are responsible for complying with copyright law and your IPTV, Plex, Jellyfin, or Emby provider's terms.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js 22.22 or newer | Better Auth is ESM-only and needs `require(esm)` support. |
| FFmpeg on `PATH` | Must include `libzmq` for the `azmq` audio filter used by the streaming library. Debian's `ffmpeg` package includes it. Static builds bundled with `node-av` do not. |
| A Discord bot token and a Discord user token | The bot exposes slash commands. The user token performs the actual voice stream. |
| An IPTV M3U playlist | One or more sources. XMLTV is optional. |
| A Plex server and token, a Jellyfin server and API key, or an Emby server and API key | Optional. Required only for on-demand playback from that source. |
| A recent glibc for Docker | `node-datachannel` needs GLIBC 2.38+. The provided image uses `node:22-trixie-slim`. |

## Quick start with Docker

```bash
git clone https://github.com/zbejas/orbiscast
cd orbiscast
docker compose up -d
```

Open `http://localhost:3000` or `http://<host-ip>:3000` and follow the setup checklist:

1. Save your Discord bot token and user token, then add the bot to your server from the Discord page. The bot creates a one-time invite and the streaming account joins automatically. The connection cards turn green when both clients log in.
2. Add an IPTV source. Paste the M3U URL and, optionally, an XMLTV URL.
3. Pick which channels are visible. New sources start with every channel hidden. The Channels page also has group toggles that apply to every channel in a group and save a default for new channels.
4. Add a Plex, Jellyfin, or Emby source on the Media sources page if you want on-demand playback. Enter the server URL and token or API key, then enable the libraries you want to browse.
5. Optionally set the Public URL in Settings, enable stream announcements on the Discord page, and enable WebUI auth.

All data lives in `./data` on the host, mounted at `/app/data` in the container. The SQLite database, encryption keys, logs, cache, and generated placeholder clip live there.

### Upgrading from an env-based install

Older versions read `.env`. The new version imports that file once and then ignores it:

- Docker: place the old `.env` at `./data/.env` before the first start. Remove it after the import is logged.
- Manual: keep `.env` in the project root for the first start, then delete it.

The import maps `PLAYLIST`, `XMLTV`, `REFRESH_IPTV`, the Discord tokens, streaming settings including `FFMPEG_PROFILE` and `FFMPEG_MEDIA_PROFILE`, `DEBUG`, and `TZ`. `GUILD` is ignored because commands are registered in every guild the bot joins. `RAM_CACHE`, `CACHE_DIR`, and `OPENVPN_*` are ignored. The Discord and media server tokens are encrypted immediately.

## Manual install

```bash
git clone https://github.com/zbejas/orbiscast
cd orbiscast
npm ci
npm run build
npm run start:prod
```

The WebUI and API listen on port `3000`. `PORT` is an optional override; everything else is configured in the browser, with the optional streaming environment overrides listed under Configuration.

For development:

```bash
npm run dev
```

This starts the API on `3000` and Vite on `5173`. Open `http://localhost:5173`. Vite proxies `/api` to the API process.

## Discord commands

Commands are registered in every guild the bot joins. The per-guild role allowlist protects all commands and their interactive buttons and menus. An empty allowlist means only members with Manage Server or Administrator can use commands. Members with Manage Server always bypass the allowlist.

| Command | Description |
|---|---|
| `/stream <channel>` | Stream a visible IPTV channel, or select a media on-demand channel to show its placeholder. IPTV starts in your voice channel when you are in one, otherwise it uses the guild's automatic voice route when configured. |
| `/stop` | Stop the current stream. |
| `/channels [page]` | List visible channels and every media on-demand channel. |
| `/programme <channel>` | Show the programme guide for a channel. |
| `/refresh <type>` | Refresh every IPTV source. |
| `/media` (`browse`, `search`, `queue`, `history`) | Browse and search enabled media sources, add items, play a movie or episode into your current voice channel, view the queue, and view saved history through interactive ephemeral menus. |

Media channels are not separate commands. Each appears in `/channels` and in the `/stream` autocomplete using the channel name saved on its source. `/stream` on a media channel still shows the placeholder. `/media` Play now requires you to be in a voice channel.

## IPTV sources and channels

- A source pairs one M3U playlist with an optional XMLTV guide and refreshes both together.
- New sources start with every channel hidden. Use the Channels page to search, filter by group, and select what should appear in Discord.
- Channels has a Group visibility panel. Toggling a group sets every channel in that group and saves a default for new channels from that group. Per-channel visibility survives source refreshes.
- A failed refresh keeps the last good channels and guide.
- The Guide tab renders Timeline and Now & Next views for visible channels. Days, times, and the current-time marker use the timezone configured in Settings. The Guide supports search, a group filter, channel logos, programme artwork, and a Play in Discord dialog with manual or automatic voice routing.

## Discord routing and announcements

The Discord page stores per-guild voice routes for these categories: NFL, NCAAF, NBA, NCAAB, WNBA, NHL, MLB, EPL, ATP, WTA, Tennis, Other Sports, Live Stream, and Other channels.

- When an IPTV stream starts without a member-selected voice channel, OrbisCast classifies the current programme and channel metadata with a deterministic keyword matcher. More specific sports win collisions, such as WNBA before NBA. An unrouted category falls back to Other channels if configured.
- Routing uses only channel and guide metadata. It does not call external sports APIs or odds services.
- If no route matches and nobody is in a voice channel, `/stream` asks for a voice channel or route.
- Members already in a voice channel use their own channel. `/stream` on a media on-demand channel still requires a voice channel and shows the placeholder.

Stream announcements are off by default. Enable them on the Discord page and enter a Discord text channel id:

- The bot posts an embed when IPTV or on-demand media actually starts. Idle, placeholder, viewer, and seek updates do not repeat the announcement.
- IPTV embeds show the channel, current programme, time in UTC, and available logo or artwork. Media embeds show the title, show name, summary, source, and available thumbnail.
- Announcements never mention roles or everyone. Delivery failures are logged and never interrupt playback.
- Embed images use signed `/embed/assets/<token>` URLs and require a valid Public URL in Settings. Without one, embeds omit images.

## Media on demand

1. Open the Media sources page from the Media tab and add a source. Choose Plex, Jellyfin, or Emby, enter the server URL, and paste a Plex token or Jellyfin or Emby API key. For Emby, `/emby` is appended automatically when the URL does not already contain it.
2. OrbisCast validates the connection and lists libraries. Enable the movie and TV show libraries you want to browse.
3. Select the source's virtual channel in Discord. The streamer joins your voice channel and loops the placeholder.
4. In the WebUI Media page, browse or search, filter by genre, choose a movie or episode, set the quality and subtitle track, and add it to the queue. The queue can also be opened directly at `/media?queue=open`.
5. Press Play and choose the guild and voice channel, or use `/media` Play now while in a voice channel. The placeholder is replaced by the selected source's stream.

Behavior details:

- One self-bot means one stream. Starting a new real playback while IPTV or media is active is rejected. Stop the current stream first.
- The placeholder is an idle state, not a stream. Starting real playback replaces it.
- The placeholder leaves after the configured idle timeout (default 5 minutes), or after the configured grace period when the voice channel is empty (default 30 seconds).
- Plex, Jellyfin, and Emby transcode on the server by default. Quality presets are 720p 4 Mbps, 1080p 8 Mbps (default), 1080p 12 Mbps, and 4K 20 Mbps. The quality is chosen per play in the WebUI.
- Each media source has a Direct play switch on the Media sources page. When enabled, OrbisCast downloads the original file through its header proxy and transcodes it for Discord itself. Subtitles still use the provider transcode path because burn-in needs the provider encoder.
- Subtitles are burned in. Auto picks the default track, then a forced track, then the first track the server can burn. You can switch the track from the queue panel or Dashboard while playback continues. Image subtitle tracks work when the server supports them. A Subtitles master switch in the queue panel turns subtitle selection and burn-in off globally when disabled.
- Audio automatically prefers a default English track, then any English track, then the default audio track, then the first track.
- Pause shows Discord's paused state and suspends the encoder. Resume continues the same stream. Seek replaces the provider transcode at the chosen offset without recreating the Discord stream.
- If on-demand video stalls for 30 seconds, OrbisCast rebuilds the provider transcode at the current position and swaps it into the live stream, up to two attempts per item.
- Stopping removes the current item from the queue and saves its position. Stopping or skipping at 85 percent or later marks the item watched.
- The queue panel has Autoplay next episode, which continues a series when an episode ends, Skip intros, which jumps past Plex intro markers, and Subtitles, the master switch.
- When the queue ends, OrbisCast stops playback and leaves the voice channel.
- Thumbnails are proxied through the WebUI so provider tokens never reach the browser. Discord media embeds use signed asset URLs instead of provider URLs.
- The IPTV and on-demand FFmpeg profiles can be selected separately in Settings: Default, Smooth, Low latency, Quality, IPTV resilience, and Recommended. IPTV playback resolves HLS master playlists to a same-origin variant capped at 1080p and 8 Mbps when one fits, otherwise it keeps the original URL.

## Configuration

There are no required environment variables. These optional variables override specific behavior:

| Variable | Purpose |
|---|---|
| `PORT` | Override the HTTP port. Default `3000`. |
| `ORBISCAST_VIDEO_ENCODER` | `auto`, `software`, `nvenc`, or `vaapi`. Default `auto` prefers software `libx264` then `libopenh264`; explicit hardware modes probe FFmpeg and fall back to software with a warning. |
| `ORBISCAST_VAAPI_DEVICE` | VAAPI render device. Default `/dev/dri/renderD128`. |
| `ORBISCAST_AV_SYNC_MS` | Audio pacing offset in milliseconds, clamped to `-5000` to `5000`. Positive values delay audio; negative values make audio lead. |

Application settings live in SQLite:

```
data/
  orbiscast.db
  keys.json          # AES-GCM key and Better Auth secret, mode 0600
  logs/app.log
  cache/
```

`data/keys.json` is required to decrypt saved provider tokens and derives the signing key for public asset links. Back it up with the database. Losing or changing it means re-entering the Discord and media server tokens and invalidates existing embed image links. Treat the whole directory as secret.

### WebUI auth

Auth is off by default. To enable it, open Settings, choose a username and password, and save. Auth uses Better Auth with a single admin account and a seven-day session cookie.

- If auth is enabled and you lose the password, run `npm run admin -- auth reset <username> <password>` on the host.
- To turn auth off from the host, run `npm run admin -- auth disable`.
- Behind a reverse proxy, set the public URL in Settings before enabling auth. Changing it requires a restart for auth. The public URL also builds signed Discord embed image URLs; new embeds use a changed URL immediately, and embeds omit images while it is blank or invalid.
- `/embed/assets/<token>` is public and requires no login or cookie so Discord can fetch embed images. Expose it through the reverse proxy without auth, and do not log the capability tokens.
- Auth is not a substitute for network isolation. If the WebUI is reachable from the internet, put it behind HTTPS and enable auth.

## Updating

Pull the new image or code, keep the `data/` volume, and restart. Database migrations run automatically on boot. Back up `data/` before a major version change.

## Troubleshooting

| Symptom | Check |
|---|---|
| The bot is online but the streamer is not | The user token is invalid or the account is logged out. Generate a fresh token and save it in Discord settings. |
| The bot joins voice but no video | FFmpeg is missing `libzmq`, or another process on the same host uses port `42069`. Only one OrbisCast stream can run on a host. In Docker, do not expose `42069`. |
| The streamer cannot join the voice channel | The self-bot account must be a member of the guild and have permission to join that voice channel. |
| `/stream` says no voice route matched | Join a voice channel or configure a matching voice route, or the Other channels fallback, on the Discord page. |
| Discord embeds have no images | Set the Public URL to the externally reachable http(s) WebUI origin and confirm `/embed/assets/<token>` is reachable from Discord. |
| A media item fails with a 400 | The Plex, Jellyfin, or Emby server rejected the transcode. Check that server transcoding is enabled, the file is readable, and the chosen subtitle track is burnable. Try another quality or turn subtitles off. Look for the redacted upstream error snippet in the logs. |
| Metadata works but playback fails | Provider transcoding can fail on unsupported files or under load. Check the Plex, Jellyfin, or Emby logs and try a lower quality. |
| Hardware encoding is not used | With `auto`, software is preferred. Set `ORBISCAST_VIDEO_ENCODER=nvenc` or `vaapi` to probe hardware, and check the fallback warning in the logs. |
| Media picture freezes while audio continues | OrbisCast tries to rebuild the media source at the current position up to two times. If it still stalls, toggle Direct play on the source or try another quality or profile. Direct play falls back to provider transcoding while subtitles are selected. |
| Guide times or day boundaries are wrong | Set the timezone in Settings. Guide days and times use that timezone. |
| No channels in Discord | Channels are hidden by default. Open Channels and select the ones you want, or use group visibility. |
| Source refresh fails | Check the source URL and credentials. The last good channels and guide stay available. |
| Auth lockout | Use the admin CLI commands above. |
| Port 3000 is taken | Set `PORT` or change the Docker port mapping. |

## Development

```bash
npm run typecheck       # server and WebUI
npm test                # unit and API tests
npm run build           # server and WebUI
npm run test:e2e        # Playwright
```

The server is TypeScript compiled to CommonJS. The WebUI is a React SPA built with Vite. The API is Express. See [AGENTS.md](AGENTS.md) for the architecture and [docs/](docs/README.md) for subsystem docs.

## License

GPL-3.0. See [LICENSE.md](LICENSE.md).
