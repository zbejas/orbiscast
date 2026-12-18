# WebUI and API

## Overview

The WebUI is a React single-page app served by the same Express process that runs the bot. It replaces environment files and JSON databases with a SQLite-backed settings model, a channel curation table, a timezone-aware guide with Now & Next and timeline views, Plex, Jellyfin, and Emby browsing, saved playback progress, a shared playback queue, Discord permissions and voice routing, optional stream announcements, live logs, and a signed public asset proxy for Discord embed images. Authentication is optional and off by default.

## Key files

| File | Purpose |
|---|---|
| `src/index.ts` | Boot sequence, service construction, HTTP listener, shutdown |
| `src/runtime.ts` | Process-wide service container for command modules |
| `src/web/app.ts` | Express factory, routes, SSE, auth middleware, static serving |
| `src/web/public-assets.ts` | Public `/embed/assets` router and route-level asset resolution |
| `src/web/auth.ts` | Better Auth instance and Express adapter |
| `src/modules/assets/` | Asset capability tokens, safe remote image fetching, signed URL builder |
| `src/shared/types.ts` | DTOs shared by the API and WebUI |
| `src/shared/voice-routes.ts` | Shared voice route category keys and labels |
| `src/utils/timezone.ts` | Timezone and DST-aware guide day helpers |
| `src/modules/settings/index.ts` | Typed settings, defaults, encryption, asset signing key, public DTOs |
| `src/modules/setup/onboarding.ts` | Bot invite, one-time streamer invite, auto-join, fallback watcher |
| `src/modules/setup/invite.ts` | Bot OAuth2 invite URL and required permissions |
| `src/modules/discord/service.ts` | Bot commands, interactions, announcements, and onboarding |
| `src/modules/discord/voice-routing.ts` | Deterministic IPTV voice route classifier and channel resolution |
| `src/modules/discord/auto-routing.ts` | Current programme lookup and routing context builder |
| `src/modules/discord/announcements.ts` | Stream-start announcement embeds and dedupe keys |
| `src/modules/discord/media-commands.ts` | Interactive `/media` command handler and session cache |
| `web/src/App.tsx` | Router and application shell |
| `web/src/components/` | Design system primitives and shell |
| `web/src/routes/` | Dashboard, Channels, IPTV, Guide, Media, Media sources, Discord, Logs, Settings, Setup, Login |
| `web/src/lib/api.ts` | Typed fetch wrapper and API helpers |
| `web/src/lib/sse.ts` | EventSource hooks for playback and logs |
| `test/api/app.test.ts` | Express app tests with a temporary SQLite database |
| `test/e2e/` | Playwright tests (see the test section) |

## How it works

### Request flow

```
Browser -> Express
  /api/health             public
  /api/auth/*             Better Auth handler plus config and enable routes
  /api/*                  session middleware when auth is enabled
  /api/events             SSE: playback, sources, discord, media, queue, history, settings
  /api/logs/stream        SSE: log lines
  /embed/assets/:token    public signed image proxy, no auth or session
  everything else         web/dist SPA, with history fallback
```

`createApp` is a factory. It takes the database, settings, IPTV, playback, media, Discord, event emitter, and auth adapter. Tests construct the same services against a temporary database. `createApp` also wires the media service into `DiscordService` for `/media` commands.

The public asset router is mounted at `/embed/assets` before the static files and SPA fallback. It is outside `/api`, so it is not covered by the session middleware or origin checks. Its catch-all answers every other path under `/embed/assets` with a generic `404` and never falls through to the SPA.

### Public asset proxy

Discord embed images use capability URLs at `/embed/assets/:token`.

- `createAssetUrlBuilder(settings).buildPath(asset)` encodes a descriptor (`remote-image` with a URL, or `media-thumb` with source id and item id) into a base64url token. `buildUrl` returns an absolute URL only when `settings.ui.publicUrl` is a valid `http` or `https` URL without credentials. When the public URL is unset, empty, or invalid, `buildUrl` returns `null` and embeds omit images.
- Token encryption uses AES-256-GCM with a signing key derived from the `keys.json` encryption key via HMAC-SHA256 and the label `orbiscast:public-assets:v1`. Tokens have no expiry. Changing `keys.json` invalidates existing links.
- Invalid, tampered, or wrong-key tokens return `404 Not found`. Only `GET` and `HEAD` exist; there is no listing. `GET` and `HEAD` return image bytes with `Cache-Control: public, max-age=86400`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. Errors use `no-store`.
- Allowed image types are `image/png`, `image/jpeg`, `image/webp`, `image/gif`, and `image/avif`. Remote images are capped at 4 MB, fetched with a 5 second timeout, limited to two redirects with URL and DNS revalidation at each hop, and checked for matching magic bytes. URL validation rejects credentials, non-HTTP(S) schemes, loopback, private, link-local, metadata, and other non-public hosts, including hostnames whose DNS records resolve to blocked addresses.
- Media thumbnails are fetched server-side with the stored provider token through `MediaService.fetchThumbnail`, then checked for content type and the 4 MB cap. Provider thumbnails are trusted for image encoding, so magic bytes are not enforced for that path.
- Invalid tokens, malformed descriptors, unsafe remote targets, and failed media thumbnail provider fetches return a generic `404`. Remote image fetch failures and content-type, magic-byte, or size validation failures on either path return `502 Bad gateway`. Responses never echo the descriptor URL or provider error text.
- The WebUI's own image routes are separate: `/api/channels/:id/logo` and `/api/guide/programmes/:id/artwork` live under `/api`, require a session when auth is enabled, and call the same safe remote image pipeline: public hosts only, up to two revalidated redirects, 5 second timeout, 4 MB cap, raster image allowlist, and magic-byte checks. They serve channel logos and programme artwork in the Guide.

### Settings

`SettingsService` loads one JSON row per section from the `settings` table, merges defaults, and validates with Zod. Updates write only the changed sections and emit a `settings` event. Discord tokens stay in settings. Media source tokens are encrypted in `media_sources`; the public DTO returns `tokenSet` and `tokenLast4`, never the token.

- `stream` validates video and maximum bitrate between `500` and `50000` kbps, `defaultStreamTimeout` between 1 and 720 minutes, and the IPTV and on-demand FFmpeg profiles. Valid profiles are `default`, `smooth`, `low-latency`, `quality`, `iptv-resilience`, and `recommended`; legacy names `segmentarr` and `custom` normalize to `default`.
- `playback` contains `autoplayNextEpisode`, `autoSkipIntro`, and `subtitlePlaybackEnabled` (default true).
- `announcements` contains `enabled` (default false) and `channelId` (default empty; must be blank or 5 to 32 digits).
- `ui` contains the timezone, log level, public URL, trusted origins, media source order, and recent voice channels.

### Authentication

Better Auth is created at boot even when auth is disabled, so enabling it does not require a restart. The username plugin is used with a single admin. The synthetic email address required by Better Auth is never shown in the UI.

- `GET /api/auth/config` returns `enabled` and `hasUser`.
- `POST /api/auth/enable` creates the first admin or enables auth for an existing user.
- `POST /api/auth/disable` requires a valid session.
- `GET /api/auth/session` returns the current user or null.
- `POST /api/auth/login` and `POST /api/auth/logout` wrap the Better Auth username sign-in and sign-out APIs for the SPA.
- Better Auth also handles its own routes under `/api/auth/*`.
- The session cookie is HttpOnly, SameSite=Lax, and lasts seven days.

The adapter is built with the public URL and trusted origins present at boot. Changing those values requires a restart. The default empty base URL derives the origin from the request, which works for same-origin LAN access.

### SSE

`/api/events` sends an initial snapshot for playback, sources, Discord, media, queue, and history, then forwards `playback`, `sources`, `discord`, `media`, `queue`, `history`, and `settings` events. Voice state changes in the active stream channel re-emit `playback`, so the Dashboard viewer list updates when someone joins or leaves. `/api/logs/stream` sends the last 200 lines and then forwards new lines. Both endpoints send a comment heartbeat every 20 seconds and clean up listeners on close. When auth is enabled, the session middleware protects both.

### Origin checks and dev proxy

Mutations check the `Origin` header. Same-origin requests pass. In non-production, localhost origins pass so the Vite dev server on port 5173 can proxy to the API on 3000. Additional origins come from `settings.ui.trustedOrigins`. Health and auth routes are exempt.

### Settings application

`PATCH /api/settings` reloads the playback stream settings, applies the timezone to `process.env.TZ`, and reconfigures the logger level. It accepts `stream`, `playback`, `discord`, `auth`, `announcements`, and `ui` sections. Discord token changes validate both tokens first, then save and reconnect. Media source changes rebuild that source's provider and proxy. `POST /api/settings/recent-voice-channels` stores up to three recent playback channels in `settings.ui.recentVoiceChannels` for the voice prompt.

### Discord onboarding

The Discord page handles the full invitation flow:

1. `GET /api/discord/status` includes `botInviteUrl` when the bot token is stored and the application ID is known.
2. The user opens the invite URL, picks a server, and authorizes the bot with the requested permissions.
3. `DiscordService` sees `guildCreate`, registers the slash commands, and starts `StreamerOnboarding` for that guild.
4. The onboarding controller creates a one-time invite with the bot client and accepts it with the self-bot token.
5. A 20 second poll confirms the join. `streamerJoin` reports `joining`, `joined`, `partial`, or `error` in the status payload.
6. When Discord blocks the automatic join (verification or onboarding), the status carries `fallbackInviteUrl` and a one-hour watcher marks the guild joined once the user accepts it manually.

`POST /api/discord/streamer/join` retries one guild (`{"guildId": "..."}`) or every guild (empty body). It returns `202` with the current status; the page polls every two seconds while `streamerJoin.state` is `joining`. The endpoint returns `409` when the bot or streamer is offline.

The status payload never contains tokens. `streamerGuildIds` lists the guilds the streaming account is in, and `guildReady` in `/api/setup/status` is true only when the streaming account is in every guild the bot is in.

### Discord voice routing

Each guild stores a JSON map from route category key to Discord voice channel id in `discord_guild_settings.voice_routes`. The shared keys and labels live in `src/shared/voice-routes.ts`: `nfl`, `ncaaf`, `nba`, `ncaab`, `wnba`, `nhl`, `mlb`, `epl`, `atp`, `wta`, `tennis`, `other-sports`, `live-stream`, and `default` (Other channels).

- `GET /api/discord/status` includes `voiceRoutes` on each guild.
- `PUT /api/discord/guilds/:id/voice-routes` accepts `{ "routes": { "<category>": "<channel id>" } }`. Keys are restricted to the shared categories, values must be numeric channel ids, and omitted keys clear a route. The update replaces routes and preserves the guild allowlist and enabled flag. Updating roles preserves existing routes.
- `POST /api/playback/iptv` accepts `{ guildId, channelId, voiceChannelId? }`. An explicit voice channel id always wins. When `voiceChannelId` is omitted or `auto`, the server loads the current programme for the channel using the guide and resolves the route. An unrouted category falls back to the configured `default` route. If neither matches, the route returns `409` with code `voice_route_not_configured`.
- `classifyVoiceRoute` is a deterministic keyword classifier over programme title, category, and description first, then channel name and group. Programme matches beat channel matches; specific sport rules beat general sports and live-stream rules. Specific rule order checks WNBA before NBA, NCAAF before NFL, and NCAAB before NBA, and ATP and WTA before generic tennis.
- The classifier uses only stored metadata. It calls no external sports API and has no odds data.
- Discord `/stream` and channel buttons use the member's current voice channel when present, otherwise the automatic route. `/stream` on a media virtual channel still starts the placeholder and requires the member to be in a voice channel. `/media` Play now also requires the member to be in a voice channel.

### Stream announcements

`settings.announcements` controls bot-posted stream-start embeds. It is off by default with an empty channel id.

- `DiscordService` listens to `playback` events. Only real IPTV and media starts are announced; idle, placeholder, state updates, viewer changes, and seeks for the same run are ignored.
- `announcementDedupeKey` uses the start timestamp, mode, title, and item id or IPTV channel id. The last key is remembered so one playback run announces once. A new item, channel, or start timestamp announces again.
- IPTV embeds include channel name, group, current programme title, UTC programme time, description, channel logo, and programme artwork. Media embeds include title, show name, summary, source name and kind, and a media thumbnail.
- Images use signed asset URLs from `createAssetUrlBuilder`. When the public URL is missing or invalid, the image fields are omitted.
- Announcements are sent only when the bot client is ready and the target resolves to a text channel with a send method. Messages use `allowedMentions: { parse: [] }`, so roles and everyone are never mentioned.
- Announcement failures are logged with `redactSecrets` and never interrupt playback.

### Discord media commands

`/media` has four subcommands: `browse`, `search`, `queue`, and `history`. Responses are ephemeral embeds with select menus and buttons handled by `MediaCommandHandler`.

- `browse` selects an enabled source, then an enabled playable library, then paginates items. Item detail offers Play now and Add to queue for movies and episodes, and seasons or episodes to browse and Add show or Add season to queue.
- `search` queries every enabled source, tolerates individual source failures, and lists matching movies, shows, and episodes.
- `queue` lists the first 25 non-played items with Remove buttons for non-playing entries.
- `history` shows the 10 most recent saved history rows with progress and UTC timestamps.
- Play now uses the member's current voice channel and the source default quality. Subtitle mode is `auto` unless the subtitle master switch is off, in which case it is `off`.
- Permissions use the same per-guild allowlist check as other commands for commands, buttons, and select menus. Interactive sessions are opaque tokens in a bounded TTL cache (10 minutes, at most 500 entries).

### IPTV, guide, and asset routes

| Route | Purpose |
|---|---|
| `GET /api/channels` | Paginated channels with current and next programme titles |
| `GET /api/channels/groups` | Distinct groups, optionally filtered by `sourceId` |
| `GET /api/channels/group-visibility` | Group defaults and counts, optionally filtered by `sourceId` |
| `PATCH /api/channels/group-visibility` | Save a group default and update every channel in that source and group |
| `PATCH /api/channels/visibility` | Bulk per-channel visibility update |
| `PATCH /api/channels/:id/visibility` | Single-channel visibility update |
| `GET /api/channels/:id/logo` | Authenticated same-origin proxy for a channel logo |
| `GET /api/guide?day=YYYY-MM-DD` | Visible channels and programmes for one local day in the configured timezone |
| `GET /api/guide/programmes/:id/artwork` | Authenticated same-origin proxy for programme image or icon |
| `GET /api/epg` | Programme rows overlapping an epoch-second window |

`PATCH /api/channels/group-visibility` takes `{ sourceId, group, visible }`, returns `{ updated, group }`, and returns `404` when the source does not exist. `GET /api/guide` defaults to today in `settings.ui.timezone`, returns `dayStart` and `dayEnd` in milliseconds, pages through all visible channels, filters programmes by source and tvg-id, and rejects invalid calendar dates with `400 invalid_day`. Programmes include `category` plus same-origin `icon` and `image` proxy paths, and channels expose same-origin logo paths instead of raw provider URLs. The logo and artwork routes return `404` when no image is stored or the URL is unusable, and `502` when the remote fetch fails, is not an image, or exceeds 4 MB.

### Media routes

| Route | Purpose |
|---|---|
| `GET /api/media/sources` | List configured sources with connection state |
| `POST /api/media/sources/order` | Save the WebUI source tab order |
| `POST /api/media/sources` | Add a Plex, Jellyfin, or Emby source and validate it |
| `PATCH /api/media/sources/:id` | Update connection, timers, channel settings, or direct play |
| `DELETE /api/media/sources/:id` | Remove a source, its libraries, and queue entries |
| `POST /api/media/sources/:id/validate` | Re-test the saved connection |
| `GET /api/media/sources/:id/libraries` | List libraries |
| `PATCH /api/media/sources/:id/libraries/:key` | Enable or disable a library |
| `GET /api/media/sources/:id/items` | Browse or search one source. Library browse accepts `start` and `size` (max 200 per request) and returns `{ items, total, start, size }`. The WebUI walks every page up to 5,000 items, then reveals 60 at a time. |
| `GET /api/media/items/:sourceId/:itemId` | Item detail with streams and genres |
| `GET /api/media/items/:sourceId/:itemId/children` | Seasons or episodes |
| `GET /api/media/thumb/:sourceId/:itemId` | Server-side thumbnail proxy |
| `GET /api/media/queue` | Global queue |
| `GET /api/media/playback/item` | Active item with its streams |
| `POST /api/media/playback/subtitle` | Switch the active subtitle track; returns `409` when subtitles are disabled or a swap is in progress |
| `GET /api/media/history` | Resumable playback history, newest first |
| `DELETE /api/media/history/:id` | Remove one resume entry |
| `POST /api/media/queue` | Add a movie or episode |
| `POST /api/media/queue/season`, `/show` | Expand a season or show |
| `POST /api/media/queue/:id/play` | Start a queued item |
| `POST /api/media/play` | Add and start an item |
| `POST /api/media/sources/:id/placeholder` | Open a source's virtual channel |
| `GET /api/channels/media` | Virtual channels for enabled sources |

The old `/api/plex/*` and `/api/queue` aliases were removed. The WebUI uses the media routes only. Item DTOs include `genres`. `POST /api/media/sources` accepts `kind` `plex`, `jellyfin`, or `emby`.

### WebUI behavior

- The shell uses an 80px icon rail from 768px to 1023px, a 240px extended rail at 1024px and wider, and a drawer below 768px. Navigation is grouped into Watch (Dashboard, Media, Channels, IPTV) and System (Discord, Logs, Settings), with a 64px top app bar and a persistent now-playing mini player on desktop and mobile. The mobile mini player is a safe-area bottom bar and reserves body scroll padding so it never covers the last control.
- When auth is enabled, the shell waits for `/api/auth/session` and redirects unauthenticated visitors to `/login`, preserving the intended path. The login page redirects back after sign-in. When auth is disabled, the login page redirects home.
- Settings uses a sticky Configuration rail on desktop (Streaming, Sources, General, Security) with the active panel beside it. Below 768px the rail hides and the sections stack. Deep links such as `#auth` select Security, and validation jumps to the section with errors.
- Settings exposes IPTV playback profile and On-demand playback profile selects with the shared six profiles. Minimize latency is described as a legacy option that applies low-latency input flags only when the IPTV profile is Default. Bitrates are limited to 500 to 50000 kbps, fallback timeout to 1 to 720 minutes, and public URL accepts an empty value or an http(s) URL.
- The Channels page includes a Group visibility panel. Each row shows the saved default state (`Default shown`, `Default hidden`, or `No default`), visible and total channel counts, and a switch. Toggling calls `PATCH /api/channels/group-visibility` and updates every channel in that group. Switching source filters resets the group filter.
- The Guide tab supports Previous and Next day, a Today button, and day labels in the configured timezone. It has Now & Next and Timeline views (Timeline on desktop, Now & Next on mobile by default), search over channel name, group, tvg-id, and programme title, a group filter with an Ungrouped option, a Clear action, and Jump to now plus automatic scroll to the current time on today's timeline.
- Guide rows show channel logos through `/api/channels/:id/logo`; programme cells and detail dialogs show artwork through `/api/guide/programmes/:id/artwork` with `image` preferred over `icon`. Programme detail shows categories split from the joined XMLTV value, description, times, and a Play in Discord panel.
- The Guide programme dialog lets the operator pick a guild and a voice channel, shows up to three recent manual channels, and offers Automatic routing when that guild has configured voice routes. Starting a manual channel saves it to recent channels.
- The Discord page shows per-guild Voice routing selects for every shared route category, saving automatically through `PUT /api/discord/guilds/:id/voice-routes`. It also shows a Stream announcements card with an enable switch and Discord channel id field.
- Confirmation dialogs use native `<dialog>` with `showModal()`. There is no manual focus trap and no `role="dialog"`.
- Media source add, edit, library toggles, and removal are inline on `/media/sources`, not dialogs. The playback voice prompt and destructive playback confirmations still use dialogs. The source form supports Plex, Jellyfin, and Emby, with kind-specific labels, an Emby hint that `/emby` is added automatically, and a per-source Direct play switch that fetches original media for OrbisCast to transcode (subtitles fall back to provider transcoding).
- Toasts use `popover="manual"` and dismiss themselves after 6 seconds (10 seconds for errors). The dismiss button removes one immediately. Do not add hover-pause: toasts often appear under the pointer after a bottom-right action, which would keep them on screen. Inline errors are used for forms.
- The queue is closed by default. Below 1280px it opens as a native right sheet with focus containment, Escape dismissal, and focus return to the Queue button. At 1280px and wider it is a sticky column beside the library. `/media?queue=open` opens the queue panel and the Media page syncs the `queue` query parameter as the panel opens and closes.
- The queue uses move up and move down buttons for keyboard access; drag is an enhancement. Clear removes queued, played, and failed rows but keeps the active playback row.
- The queue panel always shows Autoplay next episode, Skip intros, and Subtitles switches. All write `settings.playback`. While media is playing it also shows a subtitle picker that posts to `/api/media/playback/subtitle`; the picker is disabled and shown as off while the Subtitles master switch is off. The Dashboard playback card shows the same picker with the same disable behavior.
- The media progress bar is a seek control. Dragging it restarts the provider transcode at the chosen offset through `POST /api/playback/seek`.
- An episode detail page links its series name, and the breadcrumb links the show, to the show view. The link works when the item was opened from history and has no show key in the URL.
- A season detail page has a Play this season action beside the poster. It uses the same voice channel prompt as Play now, queues the whole season through `POST /api/media/queue/season`, then starts episode 1. The remaining episodes stay queued in provider order.
- The playback voice prompt shows up to three recently selected channels under Last selected and preselects the most recent one. Starting playback saves the channel through `POST /api/settings/recent-voice-channels`; duplicates are removed and the list is capped at three.
- The Media page selects a source with a tab strip showing each source name and kind, not a dropdown. The first tab is selected by default. Drag a tab to reorder it, use the arrow buttons beside the tabs, or focus a tab and press Alt plus Left or Right Arrow. The order is stored in `settings.ui.mediaSourceOrder`.
- The library toolbar has search and a genre filter built from the loaded items' `genres`. Switching library or source resets the genre filter. Empty filtered results offer Clear filters.
- The library grid reveals 60 items at a time with Load more. The client walks the paginated items endpoint up to 5,000 items, so a large library is not silently truncated at the old 200-item page cap. Provider search is still limited by the adapter search cap.
- `/media/sources` manages Plex, Jellyfin, and Emby sources and libraries. Add, edit, test, remove, and enable libraries inline. Source forms and library toggles are page sections, not dialogs. The Media nav item stays active there.
- `/plex` redirects to `/media/sources`.
- The Dashboard shows a Continue watching card when resumable media exists. Each row links to `/media?source=<id>&item=<id>&play=1`; the media page opens that item and the voice channel prompt automatically.
- The Dashboard playback card lists the non-bot members in the stream voice channel under Watching now, excluding the streaming account. Names come from the self-bot voice state cache. The current viewer count sits next to the playback status chip, and the persistent now-playing card, rail, and mobile bar carry the same count on every page.
- During IPTV playback, the Dashboard playback card loads the guide for today in the settings timezone and shows the current programme title and time range with the next programme when available.
- Dashboard queue links point to `/media?queue=open`. The Dashboard shows media source kind labels for Plex, Jellyfin, and Emby.
- The Media page puts Continue watching above the library tabs. Resume starts playback from the saved position; opening the row shows the item detail. Each saved row can be removed from the list. A completed episode adds an Up next recommendation for the next episode, which starts from the beginning and cannot be removed.
- An item detail page with saved progress labels the primary action `Resume from <time>` and adds Start over.
- Every page has one `<h1>`, a skip link, landmarks, visible focus, and labeled controls.

## Gotchas and invariants

- **Auth adapter lifetime:** `baseURL` and `trustedOrigins` are fixed when the adapter is created. A public URL change needs a restart. Do not remove this note without making the adapter rebuild dynamically.
- **Public URL also signs embeds:** `createAssetUrlBuilder` reads `settings.ui.publicUrl` on each call. A changed public URL applies to new embeds without a restart, while the auth adapter still needs a restart. Embeds omit images when the value is unset, invalid, or not HTTP(S).
- **Public asset route is unauthenticated by design:** `/embed/assets/:token` sits outside `/api` and must remain before the SPA fallback. It uses no auth, session, or cookies, answers invalid or unknown paths with generic 404, and serves no listing. The token is a bearer capability; never log tokens or descriptor URLs.
- **Asset tokens never expire:** Rotating `keys.json` invalidates every signed asset URL. Treat `keys.json` as part of the backup set.
- **Remote image safety lives in the public proxy:** Do not bypass `validateRemoteImageUrl`, DNS checks, redirect revalidation, the 4 MB cap, the 5 second timeout, image type allowlist, or magic-byte checks. Media thumbnail magic bytes are not required because provider responses are trusted.
- **WebUI image routes are different:** `/api/channels/:id/logo` and `/api/guide/programmes/:id/artwork` are authenticated API routes that use the safe remote image pipeline (5 second timeout, 4 MB cap, public hosts, revalidated redirects, raster images with magic-byte checks). They are not a replacement for the public capability proxy in Discord embeds.
- **Auth enable guard:** `PATCH /api/settings` refuses to enable auth when no user exists. Use the auth enable route so the first admin is created. Disabling auth is allowed from settings.
- **Token fields are write-only:** A missing token field keeps the current token. An empty string clears it. Never return decrypted values from a route.
- **Guide days use settings timezone:** `/api/guide` computes day bounds in `settings.ui.timezone`, and invalid calendar dates return `400`. Do not fall back to the browser or server timezone on the server.
- **Group visibility is not per-channel visibility:** Toggling a group writes the saved default and overwrites every existing channel in that source and group. Refresh preserves per-channel flags and applies the group default only to inserted channels.
- **Voice routes are strict:** `PUT /api/discord/guilds/:id/voice-routes` rejects unknown route keys and non-numeric channel ids. It preserves role allowlists and enabled state. The classifier is deterministic metadata matching with no external sports or odds feed. An unrouted category without a `default` route returns `409 voice_route_not_configured`.
- **Announcements are off by default:** They require both `enabled` and a channel id, send with `allowedMentions: { parse: [] }`, dedupe per playback run, and log failures without stopping playback. Embed images require a valid public URL.
- **Static path:** Express serves `web/dist` relative to `process.cwd()`. The Docker image copies it to `/app/web/dist`. In development, Vite serves the app and proxies `/api`.
- **SPA fallback:** The fallback only handles GET requests outside `/api`. `/embed/assets` is handled earlier by its own router, which returns 404 for unknown paths and never falls through. Missing builds return a 404 with the build command.
- **Media items page:** `GET /api/media/sources/:id/items` returns `{ items, total, start, size }`. The 200 value is a per-request page size, not a library cap. The WebUI also accepts the legacy bare array while an older server is running. Do not reintroduce a total-item cap.
- **Subtitles master switch:** When `subtitlePlaybackEnabled` is false, the UI disables subtitle pickers and sends `off`, and the backend ignores stored subtitle modes and rejects non-`off` live changes with `409`.
- **Test mode:** `--test-mode` skips Discord login, IPTV refresh, and media validation. Playwright uses it. It does not fake playback.
- **CSP:** Helmet allows same-origin scripts and styles, data/blob images, and same-origin connections. A new external image or font host needs a CSP change.
- **Redaction:** Do not log full source, transcode, guide image, or media URLs. Use `redactSecrets`. Asset proxy rejections log only the reason.

## Related docs

- [Media sources](media.md) - Plex, Jellyfin, and Emby routes, proxy, audio, subtitles, stall recovery, queue, and resume behavior
- [IPTV](iptv.md) - source, channel, group visibility, parser, and guide data behind the WebUI
- [Database](database.md) - settings, permissions, and auth tables
- [Operations](operations.md) - environment overrides, public asset proxy, deployment, auth recovery, and data
