# OrbisCast

[![License: GPL-3.0](https://img.shields.io/github/license/zbejas/orbiscast)](LICENSE.md)
[![Node.js](https://img.shields.io/badge/Node.js-22.12%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-supported-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)

OrbisCast brings live IPTV and on-demand media from Plex, Jellyfin, and Emby into Discord voice channels. Manage sources, channels, programme schedules, media libraries, playback, Discord access, and application settings from its web interface.

## Features

### Live television and IPTV
- Import multiple M3U playlist sources with optional XMLTV programme guides.
- Refresh playlists and guide data independently while preserving the last successful data when a provider is unavailable.
- Organize channels by playlist group and control which channels are exposed to Discord.
- Retain saved group and channel visibility across playlist refreshes.
- Display channel artwork from M3U `tvg-logo` metadata and XMLTV icons, with a fallback when artwork cannot be loaded.
- Browse programme schedules in the electronic programme guide, with times shown in the configured timezone.
- View current and upcoming programme information for channels.

### On-demand media
- Connect Plex, Jellyfin, and Emby media servers.
- Browse enabled movie and television libraries, search titles, and filter by library or genre.
- View media details, artwork, seasons, and episodes.
- Prefer the default English audio track, or the first available English track, when provider metadata identifies one.
- Add individual titles, episodes, seasons, or shows to a shared playback queue.
- Control playback with play, pause, resume, seek, stop, skip, reorder, shuffle, and remove actions.
- Save playback history and resume titles from the Dashboard or Media page.
- Optionally continue to the next episode when an episode finishes.
- Use Plex intro markers with the optional Skip intros setting when marker data is available.
- Choose a playback quality preset for each queued item.

### Discord streaming
- Connect a Discord bot for slash commands and a Discord streaming account for voice playback.
- Invite the bot to Discord servers and complete the streamer account join flow.
- Route playback to a selected guild voice channel, with configurable voice destinations for IPTV programme categories.
- Register slash commands in each guild and manage command access with a per-guild role allowlist.
- Automatically route IPTV playback to configured Discord voice channels using detected sports and programme categories, with fallback destinations.
- Publish stream-start announcements with current programme details and, for recognized sports matchups, available spread, total, moneyline, and odds-source information.
- Recover stalled media playback without unnecessarily rebuilding the Discord voice connection.
- Show active playback state and viewer information in the Dashboard.

### Web interface and administration
- Dashboard for current playback, stream status, viewers, and continue-watching history.
- IPTV source management, channel curation, group visibility, and guide browsing.
- Media source and library management with connection validation.
- Shared playback queue and saved playback history.
- Discord connection, guild access, voice routing, and announcement settings.
- Application logs, live status updates, and configurable application settings.
- Optional WebUI authentication with a single administrator account.
- SQLite-backed configuration and encrypted provider credentials.

### Streaming and playback pipeline
- FFmpeg-based video and audio processing for Discord delivery.
- Separate IPTV and on-demand encoding profiles for their different buffering requirements.
- Hardware encoder detection and tested software fallback.
- HTTP input recovery for network-based streams and source-aware timestamp handling.
- Audio/video timing diagnostics and optional measured sync calibration.
- HLS master-playlist variant selection when the manifest can be safely interpreted.
- Provider-side transcoding for Plex, Jellyfin, and Emby media.

> [!IMPORTANT]
> Subtitle playback is opt-in and disabled by default. The Media-page subtitle controls remain disabled unless the setting is explicitly enabled. Keep the default disabled.

## Requirements

| Requirement | Details |
|---|---|
| Docker Engine and Docker Compose | Recommended deployment method. |
| Node.js 22.12 or newer | Required for manual installation and development. |
| FFmpeg | Required for media processing. The supplied Docker image includes FFmpeg with the filters used by OrbisCast. |
| Discord bot token | Used for slash commands, server access, and announcements. |
| Discord user token | Used by the streaming account for voice playback. |
| M3U playlist URL | At least one IPTV source. |
| XMLTV guide URL | Optional; provides programme schedules and guide metadata. |
| Plex, Jellyfin, or Emby server | Optional; required only for on-demand media from that server. |

OrbisCast uses a Discord user account for voice streaming. Automating a user account may violate Discord's Terms of Service and can result in account restrictions. Review Discord's rules and understand the risks before using this software.

Use OrbisCast only with content you are authorized to access. You are responsible for complying with applicable copyright laws and the terms of your IPTV and media providers. Never commit tokens, credentials, playlist URLs containing secrets, or application data.

## Quick start with Docker

1. Clone the repository and enter the project directory:

   ```bash
   git clone https://github.com/zbejas/orbiscast.git
   cd orbiscast
   ```

2. Start OrbisCast:

   ```bash
   docker compose up -d
   ```

3. Open [http://localhost:3000](http://localhost:3000) and complete the setup checklist.

4. In the WebUI:
   - Add the Discord bot and streaming account tokens, then verify both connections.
   - Invite the bot to your Discord server and complete the streamer account join flow.
   - Add an M3U source and, if available, its XMLTV guide URL.
   - Open Channels and enable the groups or individual channels you want available in Discord.
   - Add Plex, Jellyfin, or Emby sources if you want on-demand playback, then enable the libraries to browse.
   - Configure voice routing, stream announcements, and optional WebUI authentication.

Docker Compose maps port `3000` and persists application data in `./data`, mounted at `/app/data` in the container. Keep this directory private and back it up regularly.

## Manual installation

Manual installation is intended for development or users who prefer to manage the Node.js runtime themselves.

```bash
git clone https://github.com/zbejas/orbiscast.git
cd orbiscast
npm ci
npm run build
npm run start:prod
```

The WebUI and API listen on port `3000` by default. Set `PORT` to use a different port.

For local development, run:

```bash
npm run dev
```

This starts the API on port `3000` and the Vite development server on port `5173`. Open [http://localhost:5173](http://localhost:5173); the development server proxies API requests to the backend.

## Discord commands

OrbisCast registers slash commands in each guild the bot joins.

| Command | Description |
|---|---|
| `/stream <channel>` | Start a visible IPTV channel or select a media source's virtual channel. |
| `/stop` | Stop the active stream. |
| `/channels [page]` | List visible IPTV channels and media virtual channels. |
| `/programme <channel>` | Show programme information for a channel. |
| `/refresh <type>` | Refresh IPTV sources. |

A media source's virtual channel opens the voice session and displays the idle placeholder. Start actual on-demand content from the WebUI queue.

Command access is controlled by a per-guild role allowlist. When the allowlist is empty, members with Manage Server or Administrator permissions can use commands. Members with Manage Server always bypass the allowlist.

## IPTV setup and guide

1. Add an IPTV source with an M3U playlist URL. Add an XMLTV URL if the provider supplies one.
2. Refresh the source and review its imported groups and channels.
3. Enable the groups or individual channels you want to make available in Discord.
4. Open the Guide to browse programme schedules for visible channels.

New channels are hidden until enabled. Existing visibility preferences are retained when a source refreshes. If a playlist refresh fails, OrbisCast keeps the last successful channel data. If an XMLTV download fails, the previous programme data is retained.

Guide times use the timezone configured in Settings. Programme data older than seven days is pruned after a successful guide refresh.

## On-demand media

1. Open Media sources and add a Plex, Jellyfin, or Emby server.
2. Enter the server URL and the provider's token or API key, then validate the connection.
3. Enable the movie and television libraries you want to browse.
4. Open Media to search and browse titles.
5. Add titles or episodes to the queue, select a quality preset, and start playback in a Discord voice channel.

The queue can contain media from multiple configured providers. Playback history is saved so supported titles can be resumed later. Autoplay next episode and Plex intro skipping are optional playback settings.

Only one real OrbisCast stream can run at a time. Stop the current stream before starting a different IPTV or on-demand stream. Plex, Jellyfin, and Emby handle their own media transcoding; OrbisCast processes the resulting stream for Discord delivery.

## Configuration and data

Most application configuration is managed in the WebUI. The following environment variables provide optional runtime and advanced streaming overrides:

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | HTTP port used by the WebUI and API. | `3000` |
| `ORBISCAST_VIDEO_ENCODER` | Encoder preference: `auto`, `software`, `nvenc`, or `vaapi`. Hardware choices are tested before use. | `auto` |
| `ORBISCAST_VAAPI_DEVICE` | VAAPI render device when using VAAPI encoding. | `/dev/dri/renderD128` |
| `ORBISCAST_ALLOW_LIBX264_FALLBACK` | Set to `1` to permit the unverified libx264 fallback if libopenh264 is unavailable. | unset |
| `ORBISCAST_AV_SYNC_MS` | Measured one-time audio start adjustment in milliseconds, clamped to -5000 through 5000. | `0` |
| `ORBISCAST_HLS_IGNORE_EXTERNAL_AUDIO` | Set to `1` to ignore a separate HLS audio rendition when a provider's external audio playlist is known to fail. | unset |

The persistent data directory contains:

```text
data/
  orbiscast.db
  keys.json
  logs/
  cache/
```

The database stores application settings, source metadata, channel and guide data, queue items, and playback history. `keys.json` contains the encryption key and authentication secret used by the application. It is required to decrypt stored provider credentials. Back up the entire data directory together and restrict access to it.

### WebUI authentication

Authentication is disabled by default. Enable it in Settings by creating an administrator username and password. Sessions last seven days.

The administrator CLI can be used for account recovery:

```bash
npm run admin -- auth status
npm run admin -- auth reset <username> <password>
npm run admin -- auth disable
```

When running in Docker, use `docker compose exec orbiscast` before the corresponding `node dist/cli/admin.js` command. When using a reverse proxy, configure the public URL in Settings and use HTTPS before exposing the WebUI outside a trusted network.

## Updating and backups

Before updating, back up the complete `data/` directory. Pull the updated image or source code and restart OrbisCast. Database migrations are applied automatically during startup.

Do not delete `keys.json` when replacing or restoring the database. The database and encryption keys must be restored together or stored provider credentials may become unreadable.

## Troubleshooting

| Symptom | Checks |
|---|---|
| Bot is online but the streamer is offline | Verify the Discord user token and account session. |
| Bot joins voice but no video appears | Check FFmpeg availability, the `libzmq` filter, and whether another process is using port `42069`. |
| Streamer cannot join a voice channel | Confirm the streaming account is a member of the guild and can join the selected channel. |
| IPTV channels are missing | Check the playlist URL, refresh status, and channel/group visibility settings. |
| Guide data is missing | Check the XMLTV URL and the source's last refresh status. |
| A channel logo is missing | Check M3U `tvg-logo` metadata or XMLTV icon URLs. |
| On-demand media fails to start | Check the provider connection, enabled libraries, server transcoding, and application logs. |
| WebUI is inaccessible | Check the container status, port mapping, and reverse-proxy configuration. |
| Stored provider credentials cannot be read | Restore `keys.json` from the same backup as the database. |

## Development

The server is written in TypeScript and runs on Node.js. The WebUI is a React application built with Vite. The API is served by Express, and application data is stored in SQLite.

Run the project checks with:

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
```

Additional architecture and operations documentation is available in [docs/](docs/README.md). Contribution guidelines are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

OrbisCast is distributed under the GNU General Public License v3.0. See [LICENSE.md](LICENSE.md).
