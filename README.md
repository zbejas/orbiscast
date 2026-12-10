# OrbisCast

[![License: GPL-3.0](https://img.shields.io/github/license/zbejas/orbiscast)](LICENSE.md)
[![Node.js](https://img.shields.io/badge/Node.js-22.12%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-supported-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)

OrbisCast brings live IPTV and on-demand media from Plex, Jellyfin, and Emby into Discord voice channels. Its web interface manages IPTV sources, channel visibility, programme guides, media libraries, playback queues, Discord access, voice routing, and application settings.

## Features

### IPTV and live television

- Import multiple M3U playlist sources and pair each source with an optional XMLTV programme guide.
- Refresh playlists and guide data independently.
- Retain the last successful channel and programme data when a provider download or guide refresh fails.
- Organize channels by playlist group and choose which channels are available to Discord.
- Preserve saved group and channel visibility when playlists are refreshed.
- Display channel logos from M3U \`tvg-logo\` metadata and XMLTV channel icons.
- Browse current and upcoming programmes or use the full-day electronic programme guide.
- Search channels and programme titles, filter by channel group, and inspect programme descriptions, categories, artwork, and start/end times.
- View a 24-hour timeline with a live position marker, current-programme highlighting, and a Jump to now control.
- Open a programme to view its details and start its channel in a selected Discord server and voice channel.

### Plex, Jellyfin, and Emby media

- Connect multiple Plex, Jellyfin, and Emby media servers.
- Browse enabled movie and television libraries, search titles, and filter by library or genre.
- View artwork, media details, shows, seasons, and episodes.
- Select the default English audio track when available, or the first available English track when no default English track is identified.
- Add movies, episodes, seasons, or shows to the shared playback queue.
- Play, pause, resume, seek, stop, skip, reorder, shuffle, and remove queued items.
- Save playback history and resume supported titles from the Dashboard or Media page.
- Optionally play the next episode after an episode finishes naturally.
- Optionally skip Plex intro markers when marker data is available.
- Choose a playback quality preset for each queued item and set a default quality per media source.
- Reorder media-source tabs and manage enabled libraries from the WebUI.

### Discord playback and voice routing

- Connect a Discord bot for slash commands, server access, and announcements.
- Connect a separate Discord streaming account for voice playback.
- Select a Discord server and voice channel for playback.
- Configure automatic IPTV voice destinations by sport or programme category, with a fallback destination for other channels.
- Supported routing categories include NFL, NCAAF, NBA, NCAAB, WNBA, NHL, MLB, EPL, ATP, WTA, Tennis, Other Sports, and Live Stream.
- Override automatic routing by selecting a specific voice channel when starting playback.
- Control slash-command access with a per-server role allowlist.
- Publish stream-start announcements with programme information and, for recognized sports matchups, available spread, total, moneyline, and odds-source details.
- View active playback and viewer status in the Dashboard.
- Recover stalled media playback without unnecessarily rebuilding the Discord voice connection.

### Web interface and administration

- Dashboard for playback status, connected services, viewers, and continue-watching history.
- IPTV source management, channel curation, group visibility, and programme-guide browsing.
- Media-server connections, library selection, browsing, queue management, and playback history.
- Discord token management, connection status, server access, voice routing, and announcement settings.
- Application logs, live status updates, and configurable settings.
- Optional WebUI authentication with an administrator account.
- SQLite-backed application data and encrypted provider credentials.

### Streaming and playback pipeline

- FFmpeg-based video and audio processing for Discord delivery.
- Separate IPTV and on-demand encoding profiles for different source and buffering requirements.
- Default, Smooth Playback, Low Latency, Quality, and IPTV Resilience profiles.
- Hardware encoder detection with software H.264 fallback support.
- Source-aware HTTP reconnect handling and timestamp recovery for live IPTV.
- Audio resampling for clock alignment and an optional measured audio-start offset.
- HLS master-playlist variant selection when the manifest can be interpreted safely.
- Provider-side transcoding for Plex, Jellyfin, and Emby media.
- Discord output scaling that preserves aspect ratio and avoids upscaling smaller source video.

> [!NOTE]
> Subtitle playback is disabled by default. It is not part of the standard playback experience.

## Requirements

| Requirement | Details |
|---|---|
| Docker Engine and Docker Compose | Recommended deployment method. |
| Node.js 22.12 or newer | Required for manual installation and development. |
| FFmpeg | Required for media processing. The supplied Docker image includes the FFmpeg components used by OrbisCast. |
| Discord bot token | Used for slash commands, server access, and announcements. |
| Discord user token | Used by the streaming account for voice playback. |
| M3U playlist URL | At least one IPTV source. |
| XMLTV guide URL | Optional; provides programme schedules and guide metadata. |
| Plex, Jellyfin, or Emby server | Optional; required only for on-demand media from that server. |

OrbisCast uses a Discord user account for voice streaming. Automating a user account may violate Discord's Terms of Service and can result in account restrictions. Review Discord's rules and understand the risks before using this software.

Use OrbisCast only with content you are authorized to access. You are responsible for complying with applicable copyright laws and the terms of your IPTV and media providers. Never commit tokens, credentials, playlist URLs containing secrets, or application data.

## Quick start with Docker

1. Clone the repository and enter the project directory:

   \`\`\`bash
   git clone https://github.com/zbejas/orbiscast.git
   cd orbiscast
   \`\`\`

2. Start OrbisCast:

   \`\`\`bash
   docker compose up -d
   \`\`\`

3. Open [http://localhost:3000](http://localhost:3000) and complete the setup checklist.

4. In the WebUI:
   - Add the Discord bot and streaming account tokens, then validate both connections.
   - Invite the bot to your Discord server and complete the streaming account join flow.
   - Add an M3U source and, if available, its XMLTV guide URL.
   - Open Channels and enable the groups or individual channels you want available in Discord.
   - Add Plex, Jellyfin, or Emby sources if you want on-demand playback, then enable the libraries to browse.
   - Configure voice routing, stream announcements, and optional WebUI authentication.

Docker Compose maps port \`3000\` and persists application data in \`./data\`, mounted at \`/app/data\` in the container. Keep this directory private and back it up regularly.

## Manual installation

Manual installation is intended for development or users who prefer to manage the Node.js runtime themselves.

\`\`\`bash
git clone https://github.com/zbejas/orbiscast.git
cd orbiscast
npm ci
npm run build
npm run start:prod
\`\`\`

The WebUI and API listen on port \`3000\` by default. Set \`PORT\` to use a different port.

For local development, run:

\`\`\`bash
npm run dev
\`\`\`

This starts the API on port \`3000\` and the Vite development server on port \`5173\`. Open [http://localhost:5173](http://localhost:5173); the development server proxies API requests to the backend.

## Discord commands

OrbisCast registers slash commands in each guild the bot joins.

| Command | Description |
|---|---|
| \`/stream <channel>\` | Start a visible IPTV channel or select a media source's virtual channel. |
| \`/stop\` | Stop the active stream. |
| \`/channels [page]\` | List visible IPTV channels and media virtual channels. |
| \`/programme <channel>\` | Show programme information for a channel. |
| \`/refresh <type>\` | Refresh IPTV sources. |

A media source's virtual channel opens the voice session and displays the idle placeholder. Start actual on-demand content from the WebUI queue.

Command access is controlled by a per-guild role allowlist. When the allowlist is empty, members with Manage Server or Administrator permissions can use commands. Members with Manage Server always bypass the allowlist.

## IPTV sources and programme guide

1. Add an IPTV source with an M3U playlist URL. Add an XMLTV URL if the provider supplies one.
2. Refresh the source and review its imported groups and channels.
3. Enable the groups or individual channels you want to make available in Discord.
4. Open IPTV > Guide to browse the programme schedule.

New channels are hidden until enabled. Existing visibility preferences are retained when a source refreshes. If a playlist refresh fails, OrbisCast keeps the last successful channel data. If an XMLTV download fails, the previous programme data is retained.

The Guide provides two views:

- **Now & Next** shows the current programme, its time range and progress, and the next scheduled programme for each visible channel.
- **Timeline** displays the full 24-hour schedule, channel logos, programme titles, start/end times, categories, and available programme artwork. The current-time marker is shown for today's schedule.

Use the date controls to move between days, Today to return to the current date, search to find channels or programmes, and the group selector to filter the channel list. Select a programme to view its description and duration and start its channel in Discord. Playback can use automatic category routing or a manually selected voice channel.

Guide times use Eastern Time. Programme data older than seven days is pruned after a successful guide refresh.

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
| \`PORT\` | HTTP port used by the WebUI and API. | \`3000\` |
| \`ORBISCAST_VIDEO_ENCODER\` | Encoder preference: \`auto\`, \`software\`, \`nvenc\`, or \`vaapi\`. Hardware choices are tested before use. | \`auto\` |
| \`ORBISCAST_VAAPI_DEVICE\` | VAAPI render device when using VAAPI encoding. | \`/dev/dri/renderD128\` |
| \`ORBISCAST_ALLOW_LIBX264_FALLBACK\` | Set to \`1\` to permit the libx264 fallback if libopenh264 is unavailable. | unset |
| \`ORBISCAST_AV_SYNC_MS\` | Optional audio-start adjustment in milliseconds, clamped to -5000 through 5000. | \`0\` |
| \`ORBISCAST_HLS_IGNORE_EXTERNAL_AUDIO\` | Set to \`1\` to ignore a separate HLS audio rendition when a provider's external audio playlist is known to fail. | unset |

The persistent data directory contains:

\`\`\`text
data/
  orbiscast.db
  keys.json
  logs/
  cache/
\`\`\`

The database stores application settings, source metadata, channel and guide data, queue items, and playback history. \`keys.json\` contains the encryption key and authentication secret used by the application. It is required to decrypt stored provider credentials. Back up the entire data directory together and restrict access to it.

### WebUI authentication

Authentication is disabled by default. Enable it in Settings by creating an administrator username and password. Sessions last seven days.

The administrator CLI can be used for account recovery:

\`\`\`bash
npm run admin -- auth status
npm run admin -- auth reset <username> <password>
npm run admin -- auth disable
\`\`\`

When running in Docker, use \`docker compose exec orbiscast\` before the corresponding \`node dist/cli/admin.js\` command. When using a reverse proxy, configure the public URL in Settings and use HTTPS before exposing the WebUI outside a trusted network.

## Updating and backups

Before updating, back up the complete \`data/\` directory. Pull the updated image or source code and restart OrbisCast. Database migrations are applied automatically during startup.

Do not delete \`keys.json\` when replacing or restoring the database. The database and encryption keys must be restored together or stored provider credentials may become unreadable.

## Troubleshooting

| Symptom | Checks |
|---|---|
| Bot is online but the streamer is offline | Verify the Discord user token and account session. |
| Bot joins voice but no video appears | Check FFmpeg availability, the \`libzmq\` filter, and whether another process is using port \`42069\`. |
| Streamer cannot join a voice channel | Confirm the streaming account is a member of the guild and can join the selected channel. |
| IPTV channels are missing | Check the playlist URL, refresh status, and channel/group visibility settings. |
| Guide data is missing | Check the XMLTV URL and the source's last refresh status. |
| A channel logo is missing | Check M3U \`tvg-logo\` metadata or XMLTV icon URLs. |
| On-demand media fails to start | Check the provider connection, enabled libraries, server transcoding, and application logs. |
| WebUI is inaccessible | Check the container status, port mapping, and reverse-proxy configuration. |
| Stored provider credentials cannot be read | Restore \`keys.json\` from the same backup as the database. |

## Development

The server is written in TypeScript and runs on Node.js. The WebUI is a React application built with Vite. The API is served by Express, and application data is stored in SQLite.

Run the project checks with:

\`\`\`bash
npm run typecheck
npm test
npm run build
npm run test:e2e
\`\`\`

Additional architecture and operations documentation is available in [docs/](docs/README.md). Contribution guidelines are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

OrbisCast is distributed under the GNU General Public License v3.0. See [LICENSE.md](LICENSE.md).
