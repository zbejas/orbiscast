# Development Guide

## Project overview

OrbisCast is a self-hosted application for streaming IPTV channels and on-demand media from Plex, Jellyfin, and Emby to Discord voice channels. The Express server hosts the API and React WebUI alongside the Discord clients, IPTV services, media providers, and playback pipeline.

## Technology

- Node.js 22.12 or newer
- TypeScript and Express 5
- React and Vite
- SQLite with Drizzle ORM and better-sqlite3
- Discord.js for bot commands and the Discord streaming client
- FFmpeg with the `libzmq` filter for Discord video delivery
- Vitest for unit and API tests; Playwright for browser tests

The Docker image uses a glibc-based Node.js runtime. The native media and WebRTC dependencies require a recent glibc release.

## Repository layout

| Path | Responsibility |
|---|---|
| `src/modules/iptv/` | M3U/XMLTV retrieval, parsing, channel and programme synchronization |
| `src/modules/discord/` | Discord bot, slash commands, permissions, voice routing, announcements |
| `src/modules/streaming/` | Voice connection, FFmpeg profiles, encoder selection, stream recovery |
| `src/modules/media/` | Plex, Jellyfin, and Emby providers, source management, queue and history |
| `src/modules/playback/` | Global playback state and single-stream coordination |
| `src/modules/database/` | SQLite schema, queries, and migrations |
| `src/modules/settings/` | Validated settings and encrypted credentials |
| `src/web/` | Express API and server-side WebUI integration |
| `web/src/` | React application |
| `test/` | Unit, API, and integration tests |
| `docs/` | Subsystem, deployment, and recovery documentation |

## Local development

Install dependencies and run the development servers:

```bash
npm ci
npm run dev
```

The API listens on port 3000 and Vite serves the WebUI on port 5173.

Run the project checks before submitting changes:

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
```

Playwright tests require the configured browser dependencies. Unit and API tests use isolated test data and do not require live Discord or media-server credentials.

## Configuration and data

Application settings are managed through the WebUI and stored in SQLite. `PORT` is the optional HTTP port override. For manual deployments, `--data-dir` selects the persistent data directory.

The data directory contains the SQLite database, encryption keys, logs, and cached assets. Back up the database and `keys.json` together. Never commit credentials, tokens, private playlist URLs, or application data.

## Engineering constraints

- Only one real stream can be active at a time because the Discord streaming account has one active voice connection.
- FFmpeg must include `libzmq`; the streaming library uses port 42069 locally for volume control. Do not expose that port publicly.
- Use the graceful shutdown path to destroy the Discord streaming client. Do not call `logout()` on the streaming account.
- Never log tokens, session cookies, or complete provider transcode URLs.
- Subtitle playback is opt-in and disabled by default. Preserve that default.
- Keep provider-specific authentication and transcode URLs behind the server-side media proxy.
- Keep database migrations backward-compatible with existing application data.

## Further documentation

- [User setup and feature guide](README.md)
- [Subsystem documentation](docs/README.md)
- [Contribution guidelines](CONTRIBUTING.md)
- [Product requirements](PRODUCT.md)
- [Design system](DESIGN.md)
