# IPTV

## Overview

IPTV sources are paired M3U playlists and optional XMLTV guides. `IptvService` downloads each pair, parses the playlist, merges guide metadata, and syncs channels and programmes into SQLite. The WebUI decides which channels are visible; per-channel flags and saved group defaults are the only gate between a playlist and Discord. Guide days are computed in the timezone configured in Settings.

## Key files

| File | Purpose |
|---|---|
| `src/modules/iptv/service.ts` | Source refresh, playlist parsing, channel and programme sync, timers |
| `src/modules/iptv/downloaders.ts` | Retry, timeout, size cap, cache fallback |
| `src/modules/iptv/parsers/playlist-parser.ts` | M3U `#EXTINF` line parsing |
| `src/modules/iptv/parsers/xmltv-parser.ts` | XMLTV channel and programme parsing |
| `src/modules/iptv/utils.ts` | XMLTV date parsing |
| `src/utils/timezone.ts` | Timezone validation, date keys, day shifts, and DST-aware day bounds |
| `src/modules/database/repo.ts` | `replaceSourceChannels`, `replaceSourceProgrammes`, visibility and group-default queries |
| `src/modules/setup/import-env.ts` | One-time legacy `PLAYLIST` and `XMLTV` import |

## How it works

### Refresh flow

```
refreshSource(sourceId)
  -> download playlist (3 attempts, 30s timeout, 50 MB cap)
  -> parse M3U entries that have a stream URL
  -> download XMLTV when configured
  -> merge XMLTV channel metadata by tvg-id, then by name
  -> upsert channels by (source_id, stable_key), preserving visible
     new channels inherit the saved group default, or false when none exists
  -> delete channels not seen in this successful refresh
  -> replace programmes for the source
  -> prune programmes older than seven days
```

- A failed playlist download aborts the refresh and leaves the last good channels and guide in place.
- A failed guide download updates channels but keeps the previous programmes.
- An empty playlist or a playlist with no playable entries is a failure.
- Concurrent refreshes for the same source are coalesced. The second caller gets `false` immediately.
- `lastRefreshedAt` and `lastError` are written after every attempt and surfaced in the WebUI.

### Channel identity

`stableKey` is the trimmed `tvg-id` when present, otherwise the lowercased trimmed name, otherwise `channel-<index>`. Duplicate keys within one playlist get an index suffix. A refresh updates the row with that key instead of inserting a second one.

Only playlist entries with a stream URL become rows. XMLTV-only channels are metadata sources, not playable channels.

### Parsers

- M3U `fromPlaylistLine` accepts `#EXTINF` attributes in any order with double-quoted, single-quoted, or unquoted values. Commas inside quoted attribute values do not end the attribute section. Attribute keys are matched case-insensitively.
- The display name is the text after the attribute comma. The channel name prefers `tvg-name`, then the display name, then `tvg-id`. `channelid` or `channel-id` sets `xui_id` when numeric, otherwise `0`. The country prefix is the part of `group-title` before `: |`.
- XMLTV channel icons come from an `<icon>` element's text content or `src` or `url` attribute. Programme `image` and `icon` use the same extraction, preferring text content, then `src`, then `url`.
- Multiple XMLTV `<category>` elements are joined with ` / ` in programme order. The Guide and programme embeds split categories on ` / ` for display.
- XMLTV programme metadata includes description, subtitle, date, episode numbering, and previously-shown status.

### Visibility

- Every newly inserted channel with no saved group default starts `visible = false`.
- New channels whose group has a saved default in `iptv_group_visibility` inherit that default on insert.
- The upsert preserves an existing row's `visible` flag. A refresh never overwrites per-channel visibility.
- `iptv_group_visibility` stores one default per `(source_id, group_title)`. `setGroupVisibility` saves the default and updates every existing channel in that source and group.
- Toggling a group does not prevent later per-channel overrides. Those overrides survive future refreshes, while channels added later inherit the saved group default.
- Ungrouped channels have no group default and start hidden.
- `listGroupVisibility(db, sourceId?)` returns `sourceId`, `sourceName`, `group`, `visible` (`true`, `false`, or `null` when no default is saved), `channelCount`, and `visibleCount`. Saved defaults for groups with no current channels still appear with zero counts.
- The API exposes `GET /api/channels/group-visibility?sourceId=` and `PATCH /api/channels/group-visibility` with `{ sourceId, group, visible }`. The patch returns `{ updated, group }` and emits `sources`.
- Bulk per-channel visibility changes still use `PATCH /api/channels/visibility`.
- Deleting a source cascades to its channels, programmes, and group visibility defaults.

### Guide and timezone

- `src/utils/timezone.ts` validates and resolves IANA timezones with UTC fallback, computes date keys with `getDateKey`, shifts calendar days without the process timezone with `shiftDateKey`, and computes UTC millisecond bounds for one local calendar day with `getDayBounds`. `getDayBounds` handles 23-hour and 25-hour DST days.
- `GET /api/guide?day=YYYY-MM-DD` uses the timezone from `settings.ui.timezone`. With no `day` parameter it selects today in that timezone. An invalid calendar date returns `400` with `invalid_day`.
- The guide response contains `dayStart` and `dayEnd` in epoch milliseconds, all visible channels, and programmes overlapping the day in epoch milliseconds. Programmes include `category`, `icon`, and `image` as same-origin proxy paths when artwork exists; channels expose same-origin logo paths. Programmes are scoped by source and tvg-id so duplicate tvg-ids do not cross-match.
- `GET /api/channels` attaches the current and next programme title to each row for the Channels table.
- `GET /api/epg?start=&end=&channelIds=` returns rows that overlap a window in epoch seconds.
- Programme rows store `start_timestamp` and `stop_timestamp` as epoch seconds for range queries; the original XMLTV strings are kept in `start` and `stop`.
- Rows older than seven days are pruned after a successful guide refresh.
- Discord and WebUI artwork use the stored channel logo and programme `image` or `icon`. The WebUI serves them through `/api/channels/:id/logo` and `/api/guide/programmes/:id/artwork`; Discord embeds use signed `/embed/assets/:token` URLs and omit images when a valid public URL is not configured.

### Discord routing metadata

Automatic IPTV voice routing reads the channel name, group, and current programme from the guide at playback time. The classifier and route resolution live in `src/modules/discord/voice-routing.ts` and `src/modules/discord/auto-routing.ts`; see [webui.md](webui.md) for the routing API and classifier rules.

### Scheduling

- Each enabled source has its own `setTimeout` based on `refreshMinutes` (default 1440).
- On boot, a source refreshes immediately when it has never refreshed, when the refresh interval has elapsed, or when it has zero channels.
- Timers are `unref()`ed so they do not keep the process alive.
- Deleting or editing a source clears and rebuilds its timer.

### Cache

Downloads are cached under `data/cache/source-<id>/playlist.m3u` and `xmltv.xml`. A download failure returns the last cached copy when one exists. The cache is not a second source of truth: a successful download always replaces it.

### Legacy import

When the database is pristine, the importer maps:

| Legacy variable | Destination |
|---|---|
| `PLAYLIST` | New source named `Imported IPTV` |
| `XMLTV` | The same source's guide URL |
| `REFRESH_IPTV` | Source `refreshMinutes` |
| `DISCORD_BOT_TOKEN`, `DISCORD_USER_TOKEN` | Encrypted Discord settings |
| `BITRATE_VIDEO`, `BITRATE_VIDEO_MAX`, `MINIMIZE_LATENCY`, `DISABLE_TRANSCODE`, `DEFAULT_STREAM_TIMEOUT`, `FFMPEG_PROFILE`, `FFMPEG_MEDIA_PROFILE` | Stream settings |
| `DEBUG`, `TZ` | UI log level and timezone |

`FFMPEG_PROFILE` and `FFMPEG_MEDIA_PROFILE` accept the shared profile names; legacy `segmentarr` and `custom` import as `default`. `GUILD` is ignored because commands register in every guild. `RAM_CACHE`, `CACHE_DIR`, and `OPENVPN_*` are ignored.

## Gotchas and invariants

- **The playlist is the channel source of truth.** A successful refresh deletes rows that disappeared, even if they were visible.
- **Visibility must survive refresh.** Never add `visible` to the upsert update set. Group defaults apply only to inserted rows.
- **Group toggles overwrite current channels.** `setGroupVisibility` updates every channel in that source and group as well as the stored default.
- **Do not treat XMLTV-only channels as playable.** They have no stream URL and must not become channel rows.
- **A failed guide must not wipe programmes.** Only replace programmes after a successful parse with rows.
- **Guide days use the configured timezone.** Do not use the process timezone or assume a day is 24 hours; use `timezone.ts` helpers so DST transitions stay correct.
- **Keep the category separator.** Multiple XMLTV categories are stored joined with ` / `, and the Guide splits on that separator.
- **Downloads are capped.** Keep the 50 MB limit and the 30 second timeout unless a known provider needs more.
- **Source URLs are secret.** They can contain credentials. Log only a host label and never send them to the WebUI logs.
- **The cache can be stale.** A cached playlist is a fallback, not proof that the provider is healthy. Surface `lastError`.
- **Parsers are heuristics.** Playlist formats vary. Add fixtures to `test/` before changing `fromPlaylistLine` or the XMLTV image and category extraction.
- **Remote artwork is untrusted.** WebUI image routes proxy the operator's guide URLs; Discord embeds use signed public asset URLs gated by a valid public URL.

## Related docs

- [Database](database.md) - channel, programme, and group visibility tables
- [WebUI and API](webui.md) - channels, guide, asset, and source routes
- [Operations](operations.md) - data directory, cache, and public asset proxy
