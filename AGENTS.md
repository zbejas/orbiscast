# AGENTS.md

Guidance for AI coding agents and humans working in this repository.

## What this is

OrbisCast is a Discord bot that streams IPTV channels and on-demand Plex, Jellyfin, or Emby media into Discord voice channels. A browser WebUI manages configuration, IPTV curation, the EPG, media sources, Discord permissions, voice routing, announcements, streaming settings, logs, and optional authentication.

It uses a **bot token** for slash commands and a **user (self-bot) token** for the actual video stream. Discord does not allow regular bots to send video.

> [!CAUTION]
> Self-bots violate Discord's Terms of Service and can get an account banned. Never commit real tokens or credentials. All configuration is stored in SQLite, and Discord and media server tokens are encrypted at rest.

## Tech stack

- **Language:** TypeScript, compiled to **CommonJS** for the server (`tsconfig.json`). The WebUI is ESM and built with Vite.
- **Runtime:** Node.js >= 22.22. Better Auth 1.7.x is ESM-only and relies on `require(esm)`.
- **Bot client:** `discord.js` v14.
- **Streaming:** `@dank074/discord-video-stream` v7, its peer `@lng2004/discord.js-selfbot-v13`, `node-av` 6.2.0, and `@lng2004/node-datachannel` 0.33.2-20260921 (node-datachannel is forced via `package.json` override for RTX; node-av stays within the streaming library's `^6.1.1` range).
- **HTTP:** Express 5, Helmet, compression, Zod.
- **Database:** SQLite with Drizzle ORM and `better-sqlite3`. Migrations live in `drizzle/`.
- **WebUI:** React 19, Vite 8, Tailwind CSS 4, React Router 8, TanStack Query 5.
- **Auth:** Better Auth with the username plugin, disabled by default.
- **Logging:** Winston with a rotating file in `data/logs/app.log` and an in-memory ring buffer for the WebUI.
- **Tests:** Vitest for unit and API tests, Playwright for browser tests.

## Requirements

- Node.js >= 22.22
- FFmpeg on `PATH`, built with **libzmq** for the `azmq` audio filter. Debian's `ffmpeg` package has it. Static builds bundled with `node-av` do not.
- Docker base image must be glibc-based and recent. `node:22-trixie-slim` is used because `node-datachannel` needs GLIBC 2.38+.
- At least one IPTV M3U playlist for IPTV, and a Plex, Jellyfin, or Emby server for on-demand playback.

## Repository layout

```
src/
  index.ts                       Boot: SQLite, settings, services, HTTP server
  runtime.ts                     Process-wide service container
  cli/admin.ts                   Auth lockout recovery CLI
  interfaces/iptv.ts             Legacy parser types used by the IPTV embeds
  shared/types.ts                DTOs shared by the API and WebUI
  shared/voice-routes.ts         Shared automatic voice route category keys and labels
  utils/
    crypto.ts                    AES-256-GCM token encryption and key file
    logger.ts                    Winston logger, file rotation, memory transport
    log-bus.ts                   Ring buffer and SSE log subscriptions
    redact.ts                    Secret redaction for log lines
    cache.ts                     data/cache helpers
    channels.ts                  Channel id sanitization helpers
    timezone.ts                  IANA timezone validation, date keys, DST-aware day bounds
  modules/
    assets/
      index.ts                   Public asset module exports
      token.ts                   Capability token encode/decode and payload validation
      remote-image.ts            Safe remote image fetch, SSRF checks, size and magic-byte checks
      types.ts                   Asset payload and URL builder types
      url-builder.ts             Signed no-expiry asset URL builder gated by publicUrl
    database/
      schema.ts                  Drizzle schema for app tables
      client.ts                  SQLite open, pragmas, migrations
      repo.ts                    Typed queries and transactions
    settings/index.ts            Typed settings, defaults, token encryption, asset signing key
    setup/import-env.ts          One-time legacy .env import
    iptv/
      service.ts                 Paired source refresh, parsing, DB sync
      downloaders.ts             Fetch with retries, timeout, size cap
      parsers/                   M3U and XMLTV parsers (quoted and unquoted attributes, multi-category, images)
      utils.ts                   XMLTV date parsing
    discord/
      service.ts                 Bot client, commands, role allowlist, live reconnect, announcements
      voice-routing.ts           Deterministic IPTV route classifier and channel resolution
      auto-routing.ts            Current programme lookup and routing context
      announcements.ts           Stream-start embeds and dedupe keys
      media-commands.ts          Interactive /media command and bounded session cache
    streaming/
      index.ts                   Self-bot voice connection and FFmpeg playback
      encoder.ts                 Software and NVENC/VAAPI probing, selection, fallback
      ffmpeg.ts                  FFmpeg profile presets, low-latency options, stderr tail
      hls-variant.ts             IPTV HLS master parsing and capped variant selection
      media-stream.ts            Packet pacing for the persistent provider stream and A/V offset
      persistent-session.ts      Stream session that survives source swaps and stall watchdog
      demux-stream.ts            NUT demuxer with drain-based backpressure
      library-fixes.ts           Runtime patches for the streaming library
      viewers.ts                 Voice-channel viewer list from self-bot state cache
    playback/engine.ts           Global playback state machine and conflict rules
    media/
      service.ts                 Media sources, browsing, queue, playback, placeholder, stall recovery
      types.ts                   Provider contract and normalized media models
      audio-selection.ts         English-first audio stream selection
      auth-proxy.ts              Loopback proxy that injects provider headers, bounded error snippets
      quality.ts                 Shared quality presets
      resume.ts                  Resume thresholds and saved-position clamping
      providers/                 Plex, Jellyfin, and Emby adapters
    plex/
      client.ts                  Plex Media Server HTTP client
      transcode.ts               HLS transcode URL and subtitle and audio selection
    jellyfin/
      client.ts                  Jellyfin HTTP client and response normalization
      types.ts                   Jellyfin raw response types
    emby/
      client.ts                  Emby HTTP client, base URL normalization, response normalization
      types.ts                   Emby raw response types
    auth/                        Better Auth schema, factory, setup helpers
    embeds/
      images.ts                  Signed embed image URL resolution
      channel.ts, programme.ts   Discord embed builders
  web/
    app.ts                       Express API, SSE, static SPA serving
    auth.ts                      Better Auth Express adapter
    public-assets.ts             Public /embed/assets router
web/                             React SPA (workspace package)
test/                            Vitest tests, fixtures, and Playwright tests
drizzle/                         Generated SQL migrations
assets/                          Media placeholder slide
docs/                            Subsystem documentation
```

## Commands

```bash
npm ci                  # install server and WebUI dependencies
npm run dev             # API on :3000, Vite on :5173
npm run dev:api         # API only, watch mode
npm run dev:web         # Vite only
npm run build           # type-safe server build and WebUI build
npm run build:api
npm run build:web
npm run start:prod      # run dist/index.js
npm start               # run TypeScript directly with tsx
npm run typecheck       # server and WebUI
npm test                # Vitest
npm run test:watch
npm run test:coverage
npm run test:e2e        # Playwright
npm run db:generate     # generate a Drizzle migration
npm run db:check        # check migration consistency
npm run admin -- auth status
npm run admin -- auth disable
npm run admin -- auth reset <username> <password>
```

Before proposing changes, run `npm run typecheck`, `npm test`, and `npm run build`. For WebUI work, also run `npm run test:e2e` and inspect the rendered page at desktop and mobile widths.

## Boot sequence

1. Parse `--port`, `--data-dir`, and `--test-mode`.
2. Open `data/orbiscast.db`, enable WAL, foreign keys, and a busy timeout.
3. Run pending Drizzle migrations.
4. Load or create `data/keys.json` with mode 0600.
5. Construct `SettingsService`, run the one-time `.env` import if the database is pristine, then write defaults.
6. Apply the timezone and log level from settings.
7. Construct `IptvService`, `PlaybackEngine`, `MediaService`, `DiscordService`, and the auth adapter.
8. Start Express, then start Discord, media validation, and the IPTV scheduler.

`--test-mode` skips Discord login, IPTV refresh, and media validation. Playwright uses it.

## Configuration and secrets

- There are no required environment variables. `PORT` is an optional override. Optional streaming overrides are listed under Environment variables.
- All settings live in SQLite. The `settings` table stores one JSON row per section: `stream`, `playback`, `plex`, `discord`, `auth`, `announcements`, `ui`, and `meta`.
- `data/keys.json` holds the AES-256-GCM key and the Better Auth secret. Losing it makes saved provider tokens unrecoverable. The public asset signing key is derived from the encryption key with HMAC-SHA256 and the label `orbiscast:public-assets:v1`, so replacing `keys.json` invalidates existing signed asset URLs.
- Discord and media server tokens are encrypted with AES-256-GCM. API responses return only masked values or the last four characters.
- IPTV source URLs are stored plaintext by decision. Do not add them to logs or docs.
- `.env` is read once by `src/modules/setup/import-env.ts` when the database is pristine. It checks the project root and `data/.env`. After the import marker is set, `.env` is ignored. The import maps `FFMPEG_PROFILE` and `FFMPEG_MEDIA_PROFILE` into stream settings; legacy names `segmentarr` and `custom` map to `default`.
- Never log tokens, session cookies, provider transcode URLs, asset capability tokens, guide image URLs, or source URLs with credentials. Use `redactSecrets` from `src/utils/redact.ts`.

## IPTV pipeline

- A source pairs one M3U playlist with an optional XMLTV guide.
- `IptvService.refreshSource` downloads both, parses the playlist, merges XMLTV channel metadata by `tvg-id` then name, and writes channels and programmes.
- Only playlist entries with a stream URL become channels. XMLTV-only channels are not playable rows.
- Channel rows are upserted by `(source_id, stable_key)` and preserve the `visible` flag. Newly inserted channels inherit the saved group default from `iptv_group_visibility` for their source and group, or start hidden. Rows not seen in a successful refresh are deleted.
- `iptv_group_visibility` stores one saved default per `(source_id, group_title)`. `listGroupVisibility` returns group counts and a `visible` of `null` when no default is saved. `setGroupVisibility` saves the default and updates every channel in that source and group. Per-channel changes after a group toggle still survive refreshes.
- A failed playlist download aborts the refresh and keeps the last good data. A failed guide download updates channels and keeps the old guide.
- Programmes older than seven days are pruned after a successful guide refresh.
- Each source has its own refresh timer. `refreshSource` coalesces concurrent refreshes for the same source.
- M3U `fromPlaylistLine` accepts attribute values in double quotes, single quotes, or unquoted, in any order, and ignores commas inside quoted values. XMLTV parsing joins multiple categories with ` / ` and extracts `image` and `icon` from element text or `src`/`url` attributes.
- Guide day boundaries use `src/utils/timezone.ts` with `settings.ui.timezone`, including DST-aware `getDayBounds`. `GET /api/guide?day=` returns visible channels and overlapping programmes with `category`, `icon`, and `image`; invalid dates return 400. Do not use process timezone math for guide days.

## Discord

- `DiscordService` owns the bot client, command registration, guild lookup, role allowlists, live token reconnect, the streamer onboarding flow, stream announcements, and the `/media` command.
- Commands are registered per guild on ready and on `guildCreate`.
- `StreamerOnboarding` (in `src/modules/setup/onboarding.ts`) adds the streaming account to every guild the bot is in. It creates a one-time invite with the bot client, accepts it with the self-bot token, and exposes a fallback invite when Discord blocks the automatic join. Never accept invites on behalf of the bot token.
- The bot invite URL is built from the OAuth2 application ID, which is the bot user ID. It requests Create Instant Invite, View Channels, Send Messages, Embed Links, Read Message History, Connect, and Speak.
- The per-guild role allowlist protects every command, button, and select menu. An empty allowlist means only Manage Server or Administrator. Manage Server bypasses.
- The bot and streamer clients are recreated on token changes. Never call `logout()` on the self-bot; it revokes the user token. Use `destroy()` through `shutdownStreamer()`.
- Playback is global. One self-bot can only join one voice channel, so a second real playback is rejected while IPTV or media is active.
- `/stream` on a media channel starts the placeholder, not content playback, and requires the member to be in a voice channel. Content starts from the WebUI or `/media`.
- `/media browse|search|queue|history` uses ephemeral embeds, select menus, and buttons. `MediaCommandHandler` keeps opaque session tokens in a bounded 10 minute cache. `Play now` joins the member's current voice channel and uses the source default quality and Auto subtitles, or Off when `subtitlePlaybackEnabled` is false.
- Per-guild voice routes live in `discord_guild_settings.voice_routes` as a JSON map from `VOICE_ROUTE_CATEGORIES` keys to Discord voice channel ids. `PUT /api/discord/guilds/:id/voice-routes` replaces routes with strict key and numeric id validation while preserving roles and enabled state. Role updates preserve existing routes.
- `resolvePlaybackVoiceChannel` and `resolveAutoVoiceChannel` in `discord/voice-routing.ts` treat an explicit voice channel as manual and omitted or `auto` as automatic. `classifyVoiceRoute` is deterministic over programme metadata first, then channel name and group, with specific sports before general sports and live-stream rules (WNBA before NBA, NCAAF before NFL, NCAAB before NBA, ATP and WTA before tennis). An unrouted category falls back to the configured `default` route. No external sports API or odds data is used.
- Discord `/stream` and channel buttons use the member's voice channel when present, otherwise the automatic route; missing routes produce a hint. `POST /api/playback/iptv` accepts omitted or `auto` `voiceChannelId` and resolves the same way, returning `409 voice_route_not_configured` when no route matches. `/media` Play now always uses the member's voice channel.
- `settings.announcements` defaults to `{ enabled: false, channelId: '' }`. When enabled with a channel id, `DiscordService` posts one embed per real IPTV or media playback run, deduped by `startedAt`, mode, title, and item or channel id. Messages use `allowedMentions: { parse: [] }`. IPTV embeds include channel and current programme info; media embeds include title, show, summary, source, and thumbnail. Images are signed asset URLs and are omitted when `publicUrl` is unset or invalid. Failures are logged and never interrupt playback.
- Channel and programme embeds resolve images through `embeds/images.ts` and `createAssetUrlBuilder`. Pass signed asset URLs or a builder; never put raw provider URLs or tokens into embeds.

## Playback

`PlaybackEngine` is the single state machine:

```
idle -> placeholder -> iptv | media
iptv | media -> idle on stop, natural end, or queue end
```

- The placeholder is idle and replaceable. It is not a conflict.
- Real playback is exclusive. `isBusy()` covers IPTV and media only.
- The placeholder uses a generated 6-second MP4 loop from `assets/plex-placeholder.png`. The FFmpeg pipeline loops it with `-stream_loop -1`.
- The spectator monitor applies to IPTV and media playback, not the placeholder.
- The Dashboard viewer list is the non-bot members of the stream voice channel, excluding the streamer, from the self-bot voice state cache (`streaming/viewers.ts`). The same count appears next to the Dashboard playback status and in the persistent now-playing card, rail, and mobile bar. `PlaybackEngine` re-emits playback state on `voiceStateUpdate` for the active channel. It is not Discord's per-stream viewer list.
- `PlaybackStateDto` carries `description`, `itemId` for media, and `iptvChannelId` for IPTV. Announcements and the Dashboard IPTV programme card depend on those fields.
- Media pause sends Discord's `STREAM_SET_PAUSED` and suspends FFmpeg with SIGSTOP: the voice connection and provider session stay open, and viewers see Discord's paused screen. Buffered frames are held while paused. Resume sends SIGCONT, clears the pause state, and rebases both packet pacers so audio cannot catch up in a burst. Seek replaces the provider transcode at the chosen offset without recreating the Discord stream; a seek while paused also clears the pause state. Stop and skip stop the transcode.
- The queue is persisted in SQLite and managed from the WebUI and `/media`. Stop and skip remove the current queue row. Stopping or skipping at or after 85 percent marks the history row completed.
- `settings.playback.autoplayNextEpisode` queues and starts the next episode when an episode ends naturally and the queue is empty. `settings.playback.autoSkipIntro` skips a Plex intro marker once per item. Both default to off.
- `settings.playback.subtitlePlaybackEnabled` defaults to true. When false, start paths pass no subtitle stream index, `MediaService.setSubtitleMode` rejects non-off changes, and the WebUI disables subtitle controls and sends off.

## Streaming library

- `streaming/library-fixes.ts` patches the signed Exp-Golomb writer, contains frame-preparation errors, floors the WebRTC video pacer at 2.5x the configured maximum bitrate, and wires Discord's RTX SSRC into the video track before `setPacketizer` runs the upstream RTX fix. The pacer floor stops keyframe bursts from collapsing during low-motion scenes; the RTX SSRC makes NACK retransmissions use RFC 4588 RTX. Both the CommonJS require copies and the ESM dynamic import copies are patched because `tsx` loads separate module instances. `applyLibraryFixes()` runs once and is awaited before IPTV or media playback starts.
- Do not use the library's `demux`. Its node-av packet thread busy-spins on `setImmediate` when its queue fills, and a stopped stream that only destroys the output pipe leaves that loop running forever. `streaming/demux-stream.ts` reads the format context directly with `skipStreamInfo: true` so the initial keyframe and SPS/PPS are not discarded by probing, waits on pipe drain events, and closes the demuxer during stop and source swaps. IPTV, placeholder, and media playback all use `PersistentStream`. Its pipe high-water mark is 16 packets, the H.264/H.265 chain removes AUD units with `filter_units` and dumps parameter sets on keyframes, and the frame rate comes from `avGuessFrameRate`.
- Do not use the library's `minimizeLatency` option. It passes `-flags lowdelay`, which FFmpeg rejects. Live IPTV uses the valid `low_delay` options from `streaming/ffmpeg.ts` as `customInputOptions` instead. The legacy `settings.stream.minimizeLatency` switch applies those valid options only when the IPTV profile is `default`; an explicit profile wins. On-demand media never receives the legacy low-latency flags.
- Do not use the library's one-second forced keyframe interval. `KEYFRAME_OPTIONS` in `streaming/ffmpeg.ts` overrides it with two seconds. At 1080p a one-second keyframe is large enough to arrive as a visible stall while audio continues. `defaultSoftwareEncoder` uses `veryfast` with `tune zerolatency` and `scenecut=0` for libx264 so extra scene-cut IDRs do not spike high-motion scenes. Every NUT output also gets `-flush_packets 1` (`OUTPUT_FLUSH_OPTIONS`) so frames reach the demuxer immediately.
- IPTV playback is capped to 1080p with `buildScaleFilter` before encoding, like on-demand playback. `streaming/media-stream.ts` sends `AV_NOPTS_VALUE` packets immediately, re-anchors pacing after PTS jumps over 250ms or four frame durations, and paces audio and video independently. Never block video waiting on the audio PTS; that produced half-second freezes when the audio timestamp stalled while audio kept playing.
- `FFMPEG_PROFILES` in `src/shared/types.ts` defines `default`, `smooth`, `low-latency`, `quality`, `iptv-resilience`, and `recommended`. `settings.stream.ffmpegProfile` applies to IPTV and `ffmpegMediaProfile` applies to on-demand media. `resolveFfmpegProfileOptions` uses separate live and media-safe option lists. No profile uses `-af`, `-filter:a`, `-re`, or live low-latency flags for media input. `filterFfmpegOptionsForUrl` strips HTTP-only reconnect options from non-HTTP inputs such as the local placeholder file.
- `streaming/encoder.ts` resolves the H.264 encoder. `ORBISCAST_VIDEO_ENCODER` accepts `auto`, `software`, `nvenc`, or `vaapi`; unknown values warn and fall back to `auto`. `auto` prefers software `libx264`, then `libopenh264`, and only uses hardware if no software encoder is reported. Explicit NVENC or VAAPI runs a tiny probe and falls back to software with a warning when unavailable. Probes are bounded and cached; no FFmpeg process starts at import time. `disableTranscode` uses the default software encoder without probing.
- `ORBISCAST_VAAPI_DEVICE` defaults to `/dev/dri/renderD128`. `ORBISCAST_AV_SYNC_MS` is clamped to `-5000` to `5000` and applied as audio pacing offset via `media-stream.ts`; positive values delay audio, negative values make audio lead. It does not alter FFmpeg audio filters.
- IPTV playback resolves HTTP(S) HLS master playlists through `hls-variant.ts`: 2 second fetch timeout, 512 KB cap, same-origin variants and final redirect only, highest-bandwidth variant fitting 1080p and 8 Mbps. Cross-origin candidates are skipped. Fetch failures, cross-origin final redirects, oversized playlists, timeouts, or no fitting same-origin variant return the original URL. On-demand provider URLs do not go through this resolver.
- `PersistentStream` supports a media-only stall watchdog. `MediaService` passes `onStall` and a 30 second `stallTimeoutMs` to `startMediaStreaming`. Video progress resets and rearms the timer, and the callback fires at most once per stall episode while active and not paused. Paused states clear the timer. IPTV and placeholder playback do not pass `onStall`.
- `MediaService.recoverStalledPlayback` rebuilds the provider source at the current position with a new session, swaps it into the live Discord stream, stops the previous session, saves progress, and allows at most two attempts per item. Seek and subtitle swaps reset the attempt count.
- FFmpeg stderr is kept in a bounded tail and logged on failure through `redactSecrets`, so provider credentials stay out of logs.

## Media sources

- `MediaService` owns every Plex, Jellyfin, and Emby source, the shared queue, playback, pause, seek, subtitle switching, saved history, stall recovery, and the placeholder.
- `media_history` stores one resume row per `(source_id, item_id)`. Progress is saved every 15 seconds and on pause, seek, stop, skip, end, and shutdown. Deleting a source cascades its history.
- `resolveResumePosition` skips completed items, short starts, and the end guard. Never resume a finished item without clearing its completed flag.
- `setSubtitleMode` rebuilds the provider source at the current position and swaps it into the live Discord stream. It updates both the queue row and the history row. Only one source swap runs at a time. When `subtitlePlaybackEnabled` is off it rejects non-off modes; do not bypass that check in provider preparation.
- Plex `subtitleStreamID` is the global `Stream.id`. The service resolves a mode to a per-part index; `PlexProvider.preparePlayback` maps that index to the stream id, persists it with `PUT /library/parts/{partId}`, then builds the transcode URL. Subtitles off persists `0` and sends `subtitles=none`. Jellyfin and Emby take the index directly and use `SubtitleMethod=Encode`.
- `selectAudioStream` in `media/audio-selection.ts` prefers default English, non-default English, default audio, then first audio. Plex passes the global stream id as `audioStreamID` and does not persist it; Jellyfin and Emby pass the per-part index as `AudioStreamIndex`. Plex normalizes stream language from `language`, `languageCode`, then `languageTag`.
- `GET /api/media/history` uses `getHistoryWithNext`, which appends synthetic `recommended` rows for the next unwatched episode of a finished series. Recommendation ids are negative; do not pass them to delete-history routes.
- Plex `getItem` requests `includeMarkers=1`. An `intro` marker becomes `MediaItemDetail.intro`; Jellyfin and Emby items have no intro marker.
- Plex, Jellyfin, and Emby items include `genres`. Plex requests `includeFields=Genre` and reads `Genre` tags; Jellyfin and Emby request `Genres`. The Media page filters the loaded library items by genre on the client.
- A source row stores the kind, server URL, encrypted token, client identifier, Jellyfin or Emby user id and name, virtual channel name, timers, default quality, enabled flag, and `directPlay` flag. `kind` is `plex`, `jellyfin`, or `emby`. Changing kind clears the stored provider user id. Direct play is off by default and is passed to the provider constructor when the source is created or rebuilt.
- Direct play uses the original provider file through `AuthProxy`: Plex primary part `key` (stored as internal `MediaItemDetail.partKey`), Jellyfin and Emby `/Videos/{itemId}/stream?Static=true...` without quality or `StartTimeTicks` params. It falls back to provider transcode whenever a subtitle stream is requested or Plex has no valid part key. Direct paths return `PreparedPlayback.inputOptions` with `-ss` seek and `-reconnect_at_eof 0`, plus `audioStreamIndex` (zero-based audio ordinal when not first). `MediaService` must thread both through `startMediaStreaming` and `replaceMediaStreamingSource`; never drop them on seek, subtitle swap, or stall recovery. Streaming maps non-default audio with `-map 0:a:N? -map -0:a:0?`; the FFmpeg input-options patch keeps `-reconnect_at_eof` disabled once a direct source requests it.
- `EmbyClient` normalizes base URLs by appending `/emby` unless a path segment is already `emby`; it rejects credentials, query strings, fragments, and non-HTTP(S) URLs. Requests send both `X-Emby-Token` and `Authorization: MediaBrowser Token="..."`. Validation picks the saved user or first administrator and uses `/System/Info`, `/Users`, `/Library/MediaFolders`, `/Items`, `/Shows/{id}/Seasons`, `/Shows/{id}/Episodes`, `/Users/{userId}/Items/{id}`, and `/Items/{id}/Images/Primary`. Playback uses proxied `/emby/Videos/{id}/master.m3u8` and stops with `DELETE /emby/Videos/ActiveEncodings`.
- `media_libraries` is unique on `(source_id, library_key)` and preserves enabled flags across validation.
- `media_queue_items` is global. Every entry carries `source_id` and cascades when the source is deleted. Clearing the queue keeps the active playback row so the queue panel and playback state stay aligned.
- The legacy `plex_libraries`, `plex_queue_items`, and `settings.plex` rows are migrated once when no media source exists.
- `PlexProvider`, `JellyfinProvider`, and `EmbyProvider` implement the shared `MediaProvider` contract. Keep provider-specific HTTP, transcode URLs, and stream mapping inside those adapters.
- The Discord re-encode fits a 1920x1080 box (`discordHeightForQuality`, then `buildScaleFilter`) without upscaling either dimension. A 4K preset is a provider resolution only; the app downscales it because the software encoder cannot sustain 4K. Do not return to `scale=-2:height`, which upscaled 1920x800 content to 2592x1080.
- On-demand media keeps FFmpeg's input buffering. Do not pass `-re` or the low-latency input options to Plex, Jellyfin, or Emby playback: they starve the demuxer read-ahead and freeze the picture while audio continues. The low-latency options are for live IPTV.
- `AuthProxy` injects Plex, Jellyfin, or Emby headers on loopback. Never put a provider token in an FFmpeg URL. For upstream 4xx or 5xx responses it logs at most 512 bytes after replacing provider URLs and running `redactSecrets`; keep responses preserved and logs bounded.
- Jellyfin and Emby reject `StartTimeTicks` on segment requests. The proxy strips it from non-manifest requests.
- Thumbnails go through `/api/media/thumb/:sourceId/:itemId`. Never send a provider URL with a token to the browser. Discord media embeds use signed `/embed/assets` media-thumb tokens.
- The placeholder timers are per source: idle timeout and empty-channel grace.
- The placeholder stream uses the same voice connection but does not start the normal spectator monitor.

## WebUI and API

- Express serves `/api`, SSE streams, `/embed/assets`, and the built SPA from `web/dist`.
- `createApp` is a factory so API tests can inject a temporary database and real service instances. It wires `DiscordService.setMediaService(services.media)`.
- `/embed/assets/:token` is a public signed image proxy mounted outside `/api` and before static files and the SPA fallback. It requires no auth, session, or cookies, supports only GET and HEAD, serves images only (PNG, JPEG, WebP, GIF, AVIF), returns a generic 404 for invalid tokens or unknown paths, has no listing, blocks private/loopback/metadata hosts and unsafe redirects, enforces a 4 MB cap and 5 second remote timeout, caches successful images with `public, max-age=86400`, and sends `nosniff` and `no-referrer`. Tokens are AES-256-GCM encrypted descriptors with a derived key from `keys.json` and have no expiry. Never log tokens or target URLs.
- Discord embeds build absolute asset URLs with `createAssetUrlBuilder`. When `settings.ui.publicUrl` is unset, empty, or invalid, the builder returns `null` and embeds omit images. `publicUrl` is also Better Auth's base URL and requires a restart for auth changes, while asset URLs read the current setting per call.
- WebUI image routes `/api/channels/:id/logo` and `/api/guide/programmes/:id/artwork` are under `/api`, require a session when auth is enabled, and use the same safe remote image pipeline as the public proxy: public hosts only, revalidated redirects, 5 second timeout, 4 MB cap, raster image allowlist, and magic-byte checks. They are separate from the public capability proxy.
- When auth is enabled, every `/api` route except health and auth requires a Better Auth session. SSE endpoints use the same middleware. `/embed/assets` is outside `/api` and intentionally public.
- Mutations check the `Origin` header. Same-origin requests pass; localhost Vite origins pass in non-production; additional origins come from settings.
- SSE endpoints: `/api/events` for playback, sources, Discord, queue, history, and settings; `/api/logs/stream` for log lines.
- IPTV and guide routes include group visibility at `GET`/`PATCH /api/channels/group-visibility`, `/api/channels/:id/logo`, `/api/guide/programmes/:id/artwork`, and `/api/guide?day=`. `GET /api/guide` uses `settings.ui.timezone`, pages through all visible channels, filters programmes by source and tvg-id, returns `dayStart` and `dayEnd`, and exposes `logo`, `icon`, and `image` as same-origin proxy paths rather than raw provider URLs.
- Discord voice routes are written by `PUT /api/discord/guilds/:id/voice-routes` with `{ routes }`. `POST /api/playback/iptv` resolves omitted or `auto` `voiceChannelId` through the guild routes and current programme, returning `409 voice_route_not_configured` when none match.
- Settings validation limits video and max bitrate to 500 to 50000 kbps, stream timeout to 1 to 720 minutes, and announcements channel ids to blank or 5 to 32 digits. `PATCH /api/settings` accepts `announcements` and `playback.subtitlePlaybackEnabled`.
- The WebUI uses native `<dialog>`, `popover="manual"` toasts, semantic tables, and responsive container queries. Read `PRODUCT.md`, `docs/webui.md`, and the local ignored `.impeccable/surfaces/webui.md` when present before UI work.
- The Media page selects sources with draggable tabs. The order lives in `settings.ui.mediaSourceOrder`; the first tab is the default. Keep drag, arrow-button, and Alt plus arrow reordering in sync. Source tabs show kind labels, the library toolbar has a client-side genre filter, and `/media?queue=open` opens and syncs the queue panel.
- The Channels page has a Group visibility panel backed by `/api/channels/group-visibility`. The Guide supports Timeline and Now & Next views, search, group filter, day navigation, Jump to now, artwork, and a Play in Discord dialog with manual or Automatic routing. The Dashboard shows the current and next IPTV programme using the settings timezone and links queue actions to `/media?queue=open`.
- The Discord page edits per-guild voice routes and stream announcements. The Settings page edits IPTV and on-demand FFmpeg profiles, subtitle behavior, and the Public URL.
- `/media/sources` manages Plex, Jellyfin, and Emby sources and libraries with inline forms, including the per-source Direct play switch. Do not reintroduce source or library dialogs on the Media page.

## Environment variables

No required variables. `PORT` is optional. `ORBISCAST_VIDEO_ENCODER` accepts `auto`, `software`, `nvenc`, or `vaapi` (default `auto` prefers software). `ORBISCAST_VAAPI_DEVICE` defaults to `/dev/dri/renderD128`. `ORBISCAST_AV_SYNC_MS` is clamped to `-5000` to `5000`. `DATA_DIR` is not read; use `--data-dir` for manual runs or the Docker volume. See [docs/operations.md](docs/operations.md) for the canonical table.

## Coding conventions

- Match the existing style: 4-space indentation, single quotes, JSDoc on exported functions.
- Keep changes small and focused. Prefer the existing module boundaries.
- Never log tokens, session cookies, asset capability tokens, or full transcode URLs.
- Add a test for pure logic: parsers, crypto, settings, queue math, transcode URLs, redaction, asset tokens, timezones, FFmpeg profiles, HLS variants, encoder selection, voice routing, and audio selection.
- Do not commit `node_modules`, `dist`, `web/dist`, `data/`, `cache/`, `.env`, `.tmp`, or Playwright output.

## Testing notes

- Tests live in `test/`. Vitest uses Node and does not need Discord or media servers.
- `test/api/app.test.ts` builds the real Express app with a temporary SQLite database and real services. It covers settings, sources, channels, group visibility, guide timezone and artwork, voice routes, automatic routing, auth, and the media queue.
- `test/assets.test.ts` covers asset tokens, URL building, public routing, SSRF and redirect checks, image validation, and generic 404 behavior.
- `test/group-visibility.test.ts`, `test/timezone.test.ts`, `test/playlist-parser.test.ts`, and `test/xmltv-parser.test.ts` cover IPTV visibility, guide date math, and parser behavior.
- `test/ffmpeg-profile.test.ts`, `test/hls-variant.test.ts`, `test/streaming-encoder.test.ts`, `test/media-stream.test.ts`, and `test/persistent-stream.test.ts` cover profiles, capped HLS selection, encoder probing and fallback, A/V offset, and stall watchdog behavior.
- `test/media/` covers the provider contract, Plex and Jellyfin and Emby mapping, audio selection, auth proxy diagnostics, stall recovery, resume thresholds, quality presets, and media queue behavior.
- `test/discord/` covers voice routing, guild voice route repository behavior, announcements, announcement delivery, and the media session cache.
- `test/auth/` covers Better Auth sign-up, sign-in, sessions, and validation.
- Playwright should seed data through the API and use `--test-mode`. Real Discord and media servers are manual acceptance tests.
- A full manual acceptance pass needs a real guild, a real voice channel, a real IPTV source, and a real Plex, Jellyfin, or Emby library. Transcode sessions, subtitles, audio selection, and announcements must be checked on the server.

## Known issues

- **ZMQ port 42069:** `discord-video-stream` binds a ZMQ socket for volume control. Only one OrbisCast stream can run per host. Another process using 42069 makes FFmpeg fail with `Address already in use`. Run OrbisCast in its own container and do not expose 42069.
- **Image subtitles:** Some Plex image tracks have no stream index and cannot be burned. They appear in the picker as unavailable. Jellyfin and Emby image subtitles work when the server can burn them.
- **Provider transcode 400:** Plex, Jellyfin, or Emby can reject a transcode for an unsupported file or while the transcoder is unhealthy. Check the bounded redacted upstream snippet in the logs. Try another item, quality, or with subtitles off.
- **Jellyfin and Emby seek:** Segment requests reject `StartTimeTicks`; the proxy strips it. Keep that behavior.
- **Hardware encoder fallback:** NVENC and VAAPI are only used when explicitly selected or when no software encoder is reported. A failed probe logs a warning and falls back to software; check FFmpeg encoders and the VAAPI device path before expecting hardware.
- **Embed images need a public URL:** Discord embeds omit images when `settings.ui.publicUrl` is unset, empty, or invalid, or when `/embed/assets` is not reachable from Discord.
- **`node-av` / `node-datachannel`:** Native bindings need a recent glibc. Alpine and `bookworm` fail. Use `node:22-trixie-slim`. `package.json` overrides `@lng2004/node-datachannel` to `0.33.2-20260921` for the RTX patch; `node-av` stays at `6.2.0` inside `discord-video-stream` 7.0.0's `^6.1.1` range. Keep Node >=22.22. OrbisCast uses system `ffmpeg`.
- **`tsx` and `unicorn-magic`:** `package.json` overrides `unicorn-magic` to `^0.4.1` because the older conditional exports are import-only. Keep the override until `npm-run-path` updates.
- **`npm audit`:** Reports transitive issues in development tooling (`drizzle-kit`/`esbuild`), `sharp`, `undici`, and `ws`. There is no non-breaking fix upstream. Do not run `npm audit fix --force`.
- **Self-bot ToS:** Using a user token for streaming violates Discord's Terms of Service. The product keeps the caution visible.

## Docs and routing

| Task | Read |
|---|---|
| Product intent, users, principles | [PRODUCT.md](PRODUCT.md) |
| Visual system, tokens, components | [DESIGN.md](DESIGN.md) |
| WebUI direction and surface contract | [docs/webui.md](docs/webui.md) and the local ignored `.impeccable/surfaces/webui.md` when present |
| WebUI, API, public assets, Discord routing and commands | [docs/webui.md](docs/webui.md) |
| Media sources, providers, proxy, audio, subtitles, stall recovery, queue | [docs/media.md](docs/media.md) |
| IPTV sources, sync, group visibility, guide, parsers | [docs/iptv.md](docs/iptv.md) |
| Deployment, env overrides, public asset proxy, data, admin CLI | [docs/operations.md](docs/operations.md) |
| Database schema and migrations | [docs/database.md](docs/database.md) |

## Pull requests

- Branch from `master`, keep commits scoped and descriptive.
- CI runs typecheck and tests on pushes and pull requests.
- Bump the version in root `package.json` in the PR that should ship. The release workflow does not bump versions.
- `.github/workflows/release.yml` runs on `master` when `package.json` or either release workflow changes. It skips an existing GitHub Release, runs typecheck and tests, publishes the Docker Hub and GHCR images through `docker-publish.yml`, then creates tag `<version>` and the GitHub Release. Editing `package.json` without a version bump is a no-op.
- `workflow_dispatch` with `force` rebuilds and pushes the image for the version already in `package.json` without creating a second release or moving `latest`. Verification and the image build check out the existing release tag.
- Registry tags on Docker Hub and GHCR: `<version>` for every release; `latest` only for stable new releases through the release workflow. Manual release publication pushes `<version>` without moving `latest`.
