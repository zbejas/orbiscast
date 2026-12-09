# OrbisCast

[![Upstream build](https://img.shields.io/github/actions/workflow/status/zbejas/orbiscast/master.yml?label=upstream%20build)](https://github.com/zbejas/orbiscast/actions)
[![License](https://img.shields.io/github/license/zbejas/orbiscast)](LICENSE.md)

OrbisCast brings live IPTV and on-demand media from Plex, Jellyfin, and Emby into Discord voice channels. Its web interface manages IPTV sources, channel visibility, programme data, media libraries, playback queues, Discord access, streaming settings, and logs.

## Features

- **Live IPTV:** Add one or more M3U sources with optional XMLTV programme guides.
- **Persistent channel groups:** Save group visibility independently of the current playlist contents. If a provider temporarily removes a group, its saved selection remains available and is restored when the group returns. Newly available channels inherit the group's saved visibility.
- **Channel artwork:** Display channel logos supplied by M3U `tvg-logo` metadata or XMLTV icons, with a fallback mark when artwork is unavailable.
- **Electronic programme guide:** Browse programme schedules for visible channels.
- **Plex, Jellyfin, and Emby:** Connect media servers, enable libraries, and browse movies and television.
- **Media discovery:** Search and filter titles by genre and enabled library.
- **Playback queue:** Mix media from connected providers in one queue. Play, pause, resume, seek, stop, skip, reorder, shuffle, and clear items.
- **Playback progress:** Save viewing progress and resume from the Dashboard or Media page. Completed episodes can recommend the next episode in the series.
- **Discord integration:** Use slash commands to select channels and manage streams. Configure stream-start announcements and their destination text channel in Settings.
- **Stream recovery:** Detect stalled media playback and attempt to resume the provider stream without rebuilding the Discord voice connection.
- **Web interface:** Manage sources, libraries, permissions, playback, settings, and application logs in one place.
- **Local configuration:** Store application settings and encrypted credentials in SQLite-backed application data.

> [!CAUTION]
> OrbisCast uses a Discord user account for voice streaming. Automating a user account may violate Discord's Terms of Service and can result in account restrictions. Review Discord's rules and understand the risks before using this software. Never commit real tokens or credentials.

> [!NOTE]
> Use OrbisCast only with content you are authorized to access. You are responsible for complying with applicable copyright laws and the terms of your IPTV and media providers.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js 22.12 or newer | Required for the server and build tooling. |
| FFmpeg on `PATH` | Must include `libzmq` for the `azmq` audio filter. |
| Discord bot token and Discord user token | The bot provides slash commands; the user account handles voice streaming. |
| M3U playlist | At least one IPTV source. XMLTV is optional. |
| Plex, Jellyfin, or Emby server credentials | Optional; required only for on-demand playback from that provider. |
| Recent glibc for Docker | The supplied image uses `node:22-trixie-slim`; `node-datachannel` requires GLIBC 2.38 or newer. |

## Quick start with Docker

```bash
git clone https://github.com/zbejas/orbiscast
cd orbiscast
docker compose up -d
```

Open `http://localhost:3000` or `http://<host-ip>:3000` and complete the setup checklist.

1. Add the Discord bot and user tokens in the Discord settings. Invite the bot to your server and verify that both connections are online.
2. Configure the stream-start announcement toggle and destination text channel. The destination must allow the bot to send messages and mention everyone if that option is enabled.
3. Add an IPTV source with an M3U URL and, optionally, an XMLTV URL.
4. Open Channels to choose which groups and channels should be visible in Discord. New sources start with channels hidden.
5. Add Plex, Jellyfin, or Emby sources if you want on-demand playback. Enter the server URL and the appropriate token or API key, then enable the libraries you want to browse.
6. Optionally enable WebUI authentication in Settings.

Docker Compose stores persistent application data in `./data`, mounted at `/app/data` in the container. This directory contains the database, encryption keys, logs, cache, and generated media assets. Back it up and keep it private.

## Manual installation

```bash
git clone https://github.com/zbejas/orbiscast
cd orbiscast
npm ci
npm run build
npm run start:prod
```

The API and WebUI listen on port `3000`. Set `PORT` to use a different port.

For development:

```bash
npm run dev
```

This starts the API on port `3000` and Vite on port `5173`. Open `http://localhost:5173`; Vite proxies API requests to the server.

## Discord commands

Commands are registered in every guild the bot joins. A per-guild role allowlist controls who can use them. When the allowlist is empty, members with Manage Server or Administrator permissions can use commands. Members with Manage Server always bypass the allowlist.

| Command | Description |
|---|---|
| `/stream <channel>` | Start a visible IPTV channel or select a media source's virtual channel. |
| `/stop` | Stop the active stream. |
| `/channels [page]` | List visible IPTV channels and media virtual channels. |
| `/programme <channel>` | Show the programme guide for a channel. |
| `/refresh <type>` | Refresh IPTV sources. |

Each media source provides a virtual channel that appears in `/channels` and in the `/stream` autocomplete. Selecting it joins the voice channel and displays the idle placeholder until playback is started from the WebUI.

## IPTV sources and channels

- Each source combines an M3U playlist with an optional XMLTV guide.
- Channel names, groups, and logo URLs are read from playlist metadata. XMLTV programme data and channel icons are also supported.
- Use the Channels page to search, filter by group, and control channel visibility.
- Group selections are saved separately from the current channel list. Temporary provider changes do not reset saved group preferences.
- Individual channel visibility can be managed in the Channels page.
- A failed source refresh keeps the last successfully imported channel and guide data.
- The Guide page displays a schedule for visible channels. Times use the timezone configured in Settings.

## On-demand media

1. Open Media sources and add a Plex, Jellyfin, or Emby server.
2. Enter the server URL and provider credentials. OrbisCast validates the connection and retrieves available libraries.
3. Enable the movie and television libraries you want to use.
4. Open the Media page to search and browse titles. Filter by library or genre, select playback quality and subtitles, and add items to the queue.
5. Select Play and choose the Discord guild and voice channel.

Playback supports a shared queue across connected providers, pause and resume, seeking, skipping, reordering, shuffle, and saved progress. The queue can continue to the next episode in a series when autoplay is enabled. Plex intro markers can be used by the Skip intros option when available.

A single streaming session is supported at a time. Stop the current stream before starting a different IPTV or on-demand stream. The idle placeholder is not active media playback and is replaced when an item starts.

Plex, Jellyfin, and Emby perform media transcoding on their respective servers. Available quality presets are selected per playback. Subtitle tracks are burned into the video when supported by the provider. Media artwork is proxied through the WebUI so provider credentials are not exposed to the browser.

## Configuration and data

Application settings are managed in the WebUI and stored in the application database. The only optional environment variable is:

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port. Defaults to `3000`. |

The persistent data directory contains:

```text
data/
  orbiscast.db
  keys.json
  logs/
  cache/
```

The keys file contains the encryption key and authentication secret used by the application. It is required to decrypt stored provider credentials. Back it up together with the database, restrict access to the directory, and never commit it to source control.

### WebUI authentication

Authentication is disabled by default. Enable it in Settings by creating an administrator username and password. Authentication uses a single administrator account and a seven-day session cookie.

- Reset a password from the host with `npm run admin -- auth reset <username> <password>`.
- Disable authentication from the host with `npm run admin -- auth disable`.
- When using a reverse proxy, configure the public URL in Settings before enabling authentication.
- Use HTTPS and network controls whenever the WebUI is reachable outside your local network.

## Updating

Pull the latest image or source code and restart the application. Keep the persistent `data/` directory when upgrading; database migrations run automatically at startup. Back up the data directory before major upgrades.

## Troubleshooting

| Symptom | Check |
|---|---|
| The bot is online but the streamer is not | Verify the Discord user token and account session. |
| The bot joins voice but no video appears | Check that FFmpeg includes `libzmq` and that another process is not using port `42069`. Only one OrbisCast stream can run on a host. |
| The streamer cannot join a voice channel | Confirm that the streaming account belongs to the guild and can join the selected channel. |
| A media item fails to play | Check provider transcoding, file access, subtitle compatibility, and server logs. Try another quality preset. |
| No IPTV channels appear in Discord | Open Channels and enable the groups or individual channels you want to expose. |
| A channel logo is missing | Check the M3U `tvg-logo` value or XMLTV channel icon URL. Missing or unreachable artwork uses the fallback channel mark. |
| An IPTV refresh fails | Check the source URL and provider availability. The last successful channel and guide data is retained. |
| The WebUI is inaccessible | Check the configured port, Docker port mapping, and reverse-proxy settings. |

## Development

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
```

The server is TypeScript compiled to CommonJS. The WebUI is a React application built with Vite, and the API uses Express. Architecture and subsystem notes are available in [AGENTS.md](AGENTS.md) and [docs/](docs/README.md).

## License

OrbisCast is distributed under the GNU General Public License v3.0. See [LICENSE.md](LICENSE.md).
