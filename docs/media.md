# Media sources

## Overview

OrbisCast treats Plex, Jellyfin, and Emby as on-demand media sources. Each configured source owns a virtual Discord channel. Selecting that channel joins voice and plays the OrbisCast placeholder. Real content starts from the WebUI queue or the Discord `/media` command. The queue is global, but every entry points at the source that provided it.

Older databases stored one Plex server in the `settings` table. On first boot, `MediaService` copies the legacy Plex settings, libraries, and queue into a normal media source. New installs add sources on the Media sources page at `/media/sources`.

## Key files

| File | Purpose |
|---|---|
| `src/modules/media/service.ts` | Source registry, browsing, queue, playback, placeholder, stall recovery |
| `src/modules/media/types.ts` | Provider contract and normalized media models |
| `src/modules/media/providers/plex.ts` | Plex adapter |
| `src/modules/media/providers/jellyfin.ts` | Jellyfin adapter |
| `src/modules/media/providers/emby.ts` | Emby adapter |
| `src/modules/media/direct-play.ts` | Direct-play eligibility helpers, seek options, and audio ordinal mapping |
| `src/modules/media/audio-selection.ts` | English-first audio stream selection |
| `src/modules/media/auth-proxy.ts` | Loopback proxy that injects provider credentials and logs redacted error snippets |
| `src/modules/media/quality.ts` | Shared quality presets |
| `src/modules/media/resume.ts` | Resume thresholds and saved-position clamping |
| `src/modules/plex/client.ts` | Plex Media Server HTTP client |
| `src/modules/plex/transcode.ts` | Plex transcode URL and subtitle and audio selection |
| `src/modules/jellyfin/client.ts` | Jellyfin HTTP client and response normalization |
| `src/modules/emby/client.ts` | Emby HTTP client, URL normalization, and response normalization |
| `src/modules/emby/types.ts` | Raw Emby response types |
| `src/modules/playback/engine.ts` | Global playback state and exclusivity |
| `src/modules/streaming/index.ts` | Voice connection and FFmpeg pipeline |
| `src/modules/streaming/ffmpeg.ts` | FFmpeg profile options and stderr tail |
| `src/modules/streaming/encoder.ts` | Software and hardware H.264 encoder probing and fallback |
| `src/modules/streaming/persistent-session.ts` | Stream session, source swaps, stall watchdog, and teardown |
| `src/modules/streaming/demux-stream.ts` | NUT demuxer with backpressure and cleanup |
| `src/modules/discord/media-commands.ts` | Interactive `/media` slash command for browsing, queue, and history |
| `assets/plex-placeholder.png` | Source image for the placeholder clip |
| `test/media/` | Media source, provider, audio, proxy, and stall-recovery tests |

## Sources

A media source row stores:

- `kind`: `plex`, `jellyfin`, or `emby`
- A display name and server URL
- An encrypted token and its last four characters
- A generated client identifier
- The Jellyfin or Emby user id and name chosen during validation
- The virtual Discord channel name
- Idle and empty-channel timers
- A default quality preset
- An enabled flag
- A direct play flag (off by default)

Libraries start disabled. The operator enables the ones to browse. Deleting a source cascades its libraries, queue entries, and saved playback history.

### Direct play

Each source has a `Direct play` switch on `/media/sources`. When enabled, OrbisCast fetches the original media file from the provider through `AuthProxy` and lets its own FFmpeg pipeline transcode it into the Discord NUT stream. When disabled, playback uses the provider transcode or HLS URL as before.

- Plex uses the primary part's `key` path (`/library/parts/{id}/{updatedAt}/{file}`) with Plex headers injected by the proxy. No `selectStreams` PUT or transcode decision request is made.
- Jellyfin and Emby use `/Videos/{itemId}/stream` with `MediaSourceId`, `PlaySessionId`, `DeviceId`, and `Static=true`; quality, codec, and `StartTimeTicks` query parameters are omitted.
- Direct play falls back to the normal provider transcode when a subtitle stream is requested. Provider-side subtitle burn-in needs the provider encoder; OrbisCast does not burn subtitles from direct files.
- Seek and resume use FFmpeg input `-ss` options because raw direct URLs have no offset parameter. Direct inputs also request `-reconnect_at_eof 0`; the FFmpeg library patch keeps the streaming library's appended reconnect-at-EOF flag disabled so finite files end normally.
- The selected non-default audio stream is mapped by its zero-based audio ordinal, replacing the streaming library's default first-audio mapping.
- Direct static playback creates no provider transcode session, so its stop callback is a no-op. Provider transcode fallback keeps its existing stop-session cleanup.
- `MediaService` threads prepared `inputOptions` and `audioStreamIndex` through start, seek, subtitle swaps, and stall recovery into `PersistentStream`.

The WebUI shows sources as tabs with the source kind beside the name. The first tab is active by default. Dragging a tab, using the arrow buttons, or pressing Alt plus Left or Right Arrow on a focused tab saves the new order in `settings.ui.mediaSourceOrder`.

Each virtual channel appears in the Channels page, `/channels`, and `/stream` autocomplete. A channel is listed while its source is enabled and has a token stored.

Plex, Jellyfin, and Emby items expose genres in `MediaItemDto.genres`. Plex requests the `Genre` field on library and search calls and reads `Genre` tags. Jellyfin and Emby request `Genres` and deduplicate the string list. The Media page builds a genre filter from the currently loaded library items; filtering is client-side over those loaded items.

## Plex

`PlexClient` sends `Accept: application/json` and an `X-Plex-Token` header. On success the service syncs `/library/sections` into `media_libraries`. Libraries start disabled; the operator enables the ones to browse. Music and photo libraries are not playable.

| Operation | Plex endpoint |
|---|---|
| Library page | `/library/sections/{key}/all` with container start and size, `includeFields=Genre` |
| Search | `/search?query=` then filter by enabled library key, `includeFields=Genre` |
| Show seasons | `/library/metadata/{show}/children` |
| Season episodes | `/library/metadata/{season}/children` |
| All show episodes | `/library/metadata/{show}/allLeaves` |
| Item detail | `/library/metadata/{ratingKey}` including `Media`, `Part`, `Stream` |
| Thumbnail | `/photo/:/transcode?url=/library/metadata/{key}/thumb&width=&height=` |

Thumbnails are fetched by the server and returned through `/api/media/thumb/:sourceId/:itemId`. The browser never receives a Plex URL containing the token.

Plex stream language normalization checks `language`, then `languageCode`, then `languageTag` so audio preference can recognize English tracks.

## Jellyfin

`JellyfinClient` sends `Authorization: MediaBrowser Token="..."` and `X-Emby-Token` headers and reads JSON. Validation calls `/System/Info` and `/Users`. The first administrator is used for user-scoped requests, and its id and name are saved on the source.

| Operation | Jellyfin endpoint |
|---|---|
| Libraries | `/Library/MediaFolders` |
| Library page | `/Items?parentId=&recursive=true&includeItemTypes=Movie,Series` |
| Search | `/Items?parentId=&searchTerm=` per enabled library |
| Seasons | `/Shows/{seriesId}/Seasons` |
| Season episodes | `/Items?parentId={seasonId}&includeItemTypes=Episode` |
| All show episodes | `/Shows/{seriesId}/Episodes` |
| Item detail | `/Users/{userId}/Items/{itemId}` with `MediaSources` and `MediaStreams` |
| Thumbnail | `/Items/{itemId}/Images/Primary?maxWidth=&maxHeight=` |

Jellyfin playback uses `/Videos/{itemId}/master.m3u8` with H.264 and AAC forced, a device id, a play session id, the chosen quality, and the selected audio index. Seeking adds `StartTimeTicks`. With direct play enabled and no subtitles, it uses the static `/Videos/{itemId}/stream` endpoint instead. The server returns a master manifest and a relative segment manifest for the transcode path.

Jellyfin rejects `StartTimeTicks` on segment requests. The proxy strips that parameter from every non-manifest request, so a seek starts at the requested offset and the segments still load.

Stopping playback calls `DELETE /Videos/ActiveEncodings?deviceId=&playSessionId=`.

## Emby

`EmbyClient` targets the same MediaBrowser-style API. `normalizeEmbyBaseUrl` strips trailing slashes and appends `/emby` unless a path segment is already `emby` (case-insensitive), preserving reverse-proxy prefixes. It rejects non-HTTP(S) URLs, credentials, query strings, and fragments.

Requests send the API key in both `X-Emby-Token` and `Authorization: MediaBrowser Token="..."` headers. Validation calls `/System/Info` and `/Users`. The saved user id is preferred when present; otherwise the first administrator is chosen, then the first user. The resolved user id and name are saved on the source, like Jellyfin.

| Operation | Emby endpoint |
|---|---|
| Libraries | `/emby/Library/MediaFolders` |
| Library page | `/emby/Items?parentId=&recursive=true&includeItemTypes=Movie,Series&startIndex=&limit=` |
| Search | `/emby/Items?parentId=&recursive=true&includeItemTypes=Movie,Series,Episode&searchTerm=` per enabled library |
| Seasons | `/emby/Shows/{showId}/Seasons` |
| Season episodes | `/emby/Items?parentId={seasonId}&recursive=false&includeItemTypes=Episode` |
| All show episodes | `/emby/Shows/{showId}/Episodes` |
| Item detail | `/emby/Users/{userId}/Items/{itemId}` with `MediaSources` and `MediaStreams` |
| Thumbnail | `/emby/Items/{itemId}/Images/Primary?maxWidth=&maxHeight=&quality=90` |

Emby playback uses the loopback proxy with `/emby/Videos/{itemId}/master.m3u8`. The provider passes `MediaSourceId`, `PlaySessionId`, `DeviceId`, `VideoCodec=h264`, `AudioCodec=aac`, bitrate and max width and height, audio channels, `SegmentContainer=ts`, `MinSegments=1`, `BreakOnNonKeyFrames=True`, optional subtitle parameters, the selected `AudioStreamIndex`, and `StartTimeTicks` for seeks. Stopping playback calls `DELETE /emby/Videos/ActiveEncodings?deviceId=&playSessionId=` best effort.

With direct play enabled and no subtitles, Emby uses the static `/Videos/{itemId}/stream` endpoint through the same proxy. Emby streaming uses the same `AuthProxy` as Jellyfin and strips `StartTimeTicks` from non-manifest segment requests. Emby items have no Plex intro marker; `intro` is null.

## Queue

The queue is global, persisted in `media_queue_items`, and managed from the WebUI. Items carry a source id, a quality preset, and a subtitle mode. The Discord `/media` command can browse, search, view the queue and history, add items, and play a movie or episode into the member's current voice channel; it uses the source default quality and Auto subtitles unless the subtitle master switch is off.

- Supported statuses: `queued`, `playing`, `played`, `failed`. Current code no longer writes `played`; rows with it are legacy and hidden by the queue panel.
- Adding a movie or single episode appends one item. Adding a season or show expands to episodes.
- Reorder, shuffle, remove, and clear rewrite positions.
- A queue item that fails to start or play is marked `failed` with a redacted error.
- Stop removes the current item from the queue and saves its position. Stopping at or after 85 percent of the duration marks the history row completed instead of resumable.
- Skip removes the current item and saves its position. A skip at or after 85 percent also completes it.
- Natural end removes the item and marks the history row completed.
- Clear removes queued, played, and failed rows but keeps the active playback row, so the queue panel and playback state stay aligned.
- On boot, stale `playing` rows return to `queued`.

## Quality presets

| Value | Resolution | Bitrate |
|---|---|---|
| `720p-4` | 1280x720 | 4000 kbps |
| `1080p-8` | 1920x1080 | 8000 kbps (default) |
| `1080p-12` | 1920x1080 | 12000 kbps |
| `4k-20` | 3840x2160 | 20000 kbps |

Each source stores a default for new items. The quality can be changed per queued item in the WebUI.

## Audio selection

`selectAudioStream` in `src/modules/media/audio-selection.ts` chooses one audio stream automatically. There is no user-facing audio picker.

Preference order:

1. A default English audio stream
2. A non-default English audio stream
3. The default audio stream
4. The first audio stream

English detection checks `language` (`en`, `eng`, `english`, or an `en-*` tag), then falls back to the display title for an English word.

The selection returns the provider global stream id (`streamId`), the per-part stream index (`streamIndex`), and the reason (`default-english`, `english`, `default`, or `first`). Plex passes `streamId` as the `audioStreamID` transcode parameter; it is validated as a non-negative integer and is not persisted on the library part. Jellyfin and Emby pass `streamIndex` as `AudioStreamIndex`. When an item has no audio streams, no audio parameter is added.

## Subtitles

Plex expects the **global stream id** (`Stream.id`) in `subtitleStreamID`, not the per-part stream index. The WebUI and queue store a stream id; `MediaService` resolves it to a burnable stream, and `PlexProvider` maps that stream index back to its global id before building the transcode URL.

Plex also persists the choice on the media part. `PlexProvider.preparePlayback` calls `PUT /library/parts/{partId}?subtitleStreamID={id}` before starting the transcode, because the transcode URL alone does not override a part whose saved selection points at a different track. Subtitles off persists `0` and requests `subtitles=none` with `subtitleStreamID=0`.

- A stream is burnable when it is a subtitle and has an integer `index` of zero or more.
- Auto prefers the default burnable track, then a forced burnable track, then the first burnable track.
- Off omits the subtitle parameters.
- An explicit WebUI choice is the stream id. The service resolves it to the stream index for the provider contract; Plex maps the index to the global id, Jellyfin and Emby use the index directly.

Jellyfin and Emby use `SubtitleStreamIndex` plus `SubtitleMethod=Encode`. Image subtitles work when the server can burn them. The same normalized stream list drives all providers.

`settings.playback.subtitlePlaybackEnabled` is the master switch, on by default. When it is off:

- New playback starts with no subtitle stream index, and provider sources are prepared without subtitle parameters.
- `MediaService.setSubtitleMode` rejects non-`off` changes with a message telling the operator to enable subtitles in playback settings.
- The WebUI disables the subtitle pickers on the Media page, queue panel, and Dashboard and displays them as off.
- Discord `/media` uses `off` for new queue items and playback.
- Stored queue and history modes are untouched. Re-enabling subtitles makes saved modes active again.

`MediaService.setSubtitleMode` switches tracks while playback is active. It resolves the mode to a stream index, builds a new provider transcode at the current position, swaps it into the existing Discord stream with `replaceMediaStreamingSource`, and updates the queue row and history row. A paused item stays paused after the swap. The operation resets the stall recovery attempt count.

- `GET /api/media/playback/item` returns the active item with its streams.
- `POST /api/media/playback/subtitle` accepts `{ "mode": "auto" | "off" | <stream id> }`.
- Only one source swap runs at a time. A concurrent seek or subtitle change is rejected with a conflict result.

## Autoplay and intro skip

Both behaviors live in `settings.playback` and are toggled from the queue panel.

- `autoplayNextEpisode` is off by default. When an episode ends naturally and no queued item remains, `MediaService` loads the show's episodes with `getAllEpisodes(showItemId)`, finds the next episode, queues it, and starts it. Stop and skip do not autoplay. The last episode of a show ends playback.
- `autoSkipIntro` is off by default. Plex item metadata is requested with `includeMarkers=1`; an intro marker becomes `MediaItemDetail.intro`. If resume lands inside the marker, playback starts at its end. While playing, a two-second timer calls `seek(intro.endMs)` once per item. Jellyfin and Emby items have no intro marker.
- The active item stores `introSkipped`, so a manual seek back into an intro does not trigger another skip.

## Transcode and proxy

Plex needs its `X-Plex-*` headers; Jellyfin and Emby need `Authorization: MediaBrowser Token="..."` and `X-Emby-Token`. FFmpeg does not receive any provider token. `AuthProxy` listens on a random loopback port, forwards the path and query to the source, and injects the provider headers.

- Plex transcode URLs point at the proxy with no token.
- Jellyfin and Emby HLS URLs point at the proxy with no token.
- The proxy rewrites absolute manifest URLs to its own origin and drops the stale `content-length`.
- Jellyfin and Emby segment requests drop `StartTimeTicks` because the server rejects it there.
- Only one proxy per source is running at a time. Changing the source URL or token rebuilds it.
- The Discord re-encode fits a 1920x1080 box, or 1280x720 for the 720p preset, without upscaling either dimension. Scaling by height alone turned a 1920x800 movie into 2592x1080, which is more pixels than the encoder target covers. IPTV streams cap at 1080p the same way before encoding.
- Forced IDR frames are every two seconds (`KEYFRAME_OPTIONS`). The library's one-second interval produced 150 KB or larger keyframes at 1080p, which arrived as visible video stalls while audio continued. The default software encoder uses `veryfast` with `tune zerolatency` and `scenecut=0` for libx264, and every NUT output passes `-flush_packets 1` so frames are not held in FFmpeg's output buffer.
- The streaming library patch adds Discord's RTX SSRC to the video track before packetizer setup, so NACK retransmissions use RFC 4588 RTX. The pacer floor stays at 2.5x the configured maximum bitrate. Default stream bitrates are 3500 kbps target and 4500 kbps max to stay near Discord's non-Nitro delivery ceiling; raise them in Settings when the account and network support more.
- A 4K queue preset still asks the provider for 4K, but the Discord output fits 1080p. Without the cap the software encoder cannot keep up and viewers get a frozen or black frame.
- Video and audio pace independently; video never waits for the audio PTS, which previously caused half-second freezes when audio timestamps stalled while audio kept playing. Pacing sends `AV_NOPTS_VALUE` packets immediately and re-anchors after PTS jumps over 250ms or four frames. The demuxer opens with `skipStreamInfo: true` so the initial keyframe and SPS/PPS are not discarded, keeps 16 packets queued, removes AUD NAL units with `filter_units`, and dumps SPS/PPS on every keyframe for late joiners.
- On-demand playback uses `settings.stream.ffmpegMediaProfile` (default `default`). The profile resolves through `resolveFfmpegProfileOptions(..., 'media')`, which uses only provider-safe `mediaInputOptions`. The low-latency profile keeps media input options empty, and no media profile adds `-re` or live low-latency flags.
- On-demand playback keeps FFmpeg's default input buffering. `-re` and the low-latency input flags are for live IPTV; they leave the demuxer without the read-ahead that absorbs provider jitter, which shows up as a frozen picture while audio keeps playing.
- Encoder selection uses `resolveVideoEncoder`: `auto` prefers software `libx264` then `libopenh264`, and only falls back to NVENC or VAAPI when no software encoder is reported. Explicit encoder modes probe a tiny encode and fall back to software with a warning. See [operations.md](operations.md) for the environment overrides.
- Jellyfin and Emby can take 15 to 20 seconds to produce the first HLS segment for a 4K source. The Discord stream shows black until that first frame arrives.

Plex builds `/video/:/transcode/universal/start.mkv` with `hasMDE=1`, `path=/library/metadata/{ratingKey}`, `mediaIndex`, `partIndex`, `protocol=http`, `fastSeek=1`, `location=lan`, `directPlay=0`, `directStream=1`, `directStreamVideo=1`, client profile headers, subtitle burn or none parameters, optional `audioStreamID`, `videoResolution`, `videoBitrate`, `maxVideoBitrate`, `offset`, `session`, and the client identifier. `preparePlayback` requests the matching `/decision` URL with the same session and stream selection before returning the start URL. Jellyfin and Emby build `/Videos/{itemId}/master.m3u8` with quality, subtitle, audio, seek, and session parameters.

### Upstream diagnostics

`AuthProxy` preserves the provider's status and response body. For upstream responses with status 400 or higher, it also logs a bounded warning snippet:

- At most 512 bytes of the response body are collected, for both manifests and regular responses.
- The configured provider base URL and origin are replaced with `[upstream]`.
- `redactSecrets` runs, then HTTP(S) strings are replaced with `[upstream-url]` and whitespace is collapsed.
- Tokens, provider URLs, and local proxy addresses must not appear in the warning.

### Stall recovery

`PersistentStream` runs an optional media-only stall watchdog. IPTV playback does not pass a stall callback.

- `MediaService` passes `onStall` and a 30-second `stallTimeoutMs` to `startMediaStreaming`. The session default is also 30 seconds when an `onStall` callback is supplied.
- Video progress resets and rearms the timer. The watchdog fires at most once per stall episode while the stream is active and not paused. It re-arms after video progress, a source replace, resume, or restart.
- `MediaService.recoverStalledPlayback` ignores stalls when the playback was replaced, paused, or another restart or source swap is in flight.
- Recovery prepares a new provider source at the current position with a new session id, swaps it into the live Discord stream, stops the previous provider session, saves progress, and resets the history timer.
- Each item allows at most two recovery attempts. A seek or subtitle source swap resets the counter.
- A recovery failure is logged with redacted text and leaves playback to its normal error handling.

## Pause and resume

Pause sends Discord's `STREAM_SET_PAUSED` opcode so viewers see Discord's paused screen, then suspends FFmpeg with `SIGSTOP`. The stream stays live, the provider transcode session stays open, and the voice connection is untouched. Frames already buffered by the demuxer are held while paused, so resume continues from the held frame instead of skipping the read-ahead. Pause resets the stall watchdog, and paused states ignore stall callbacks. Resume sends `SIGCONT` and `STREAM_SET_PAUSED` with `paused: false`; the same transcode and stream continue. Both packet pacers rebase their wall-clock origin on resume, so paused audio does not catch up in a burst.

Stop and skip still stop the provider session. A seek while paused replaces the source and clears the Discord pause state.

## Seek

The WebUI progress bar is also a seek control. A seek stops the current FFmpeg process and provider session, builds a new transcode at the requested offset, and swaps it into the existing Discord stream connection. The stream is not deleted or recreated, so viewers keep the last frame during the short rebuffer.

## History and resume

`media_history` stores one row per `(source_id, item_id)`: item metadata, position in milliseconds, quality, subtitle mode, completion state, and the last activity timestamp. `MediaService` writes progress every 15 seconds while media plays and on pause, seek, stop, skip, natural end, and shutdown.

- `resolveResumePosition` ignores history shorter than 30 seconds, completed items, and positions inside the end guard (the last 60 seconds, or the last 2 percent for short items).
- A resumed item is clamped to one second before its known duration.
- Starting an item resets its completed flag and saves the offset actually used. Natural end marks it completed. Stop or skip at or after 85 percent also marks it completed, so a near-finished item does not return to Continue watching.
- Resume uses the quality and subtitle mode saved with the history row. `POST /api/media/play` accepts `startOver: true` to ignore it. If the subtitle master switch is off, subtitle burn-in is disabled even when the saved mode is not off.
- The dashboard and Media page read `GET /api/media/history`. `MediaService.getHistory` reports the live position for the active item. The API route uses `getHistoryWithNext`, which appends synthetic next-episode recommendations for the most recently completed episode of each series.
- A recommendation has a negative id, a zero position, and `recommended: true`. `getNextEpisodeRecommendations` walks `getAllEpisodes(showItemId)` forward, skips episodes already completed, and stops when the next episode already has resumable progress. The WebUI shows it as Up next and does not offer Remove for it.
- Deleting a source cascades its history rows.

## Placeholder

`assets/plex-placeholder.png` is a 1280x720 branded slide. On first use the service generates a six-second H.264 and AAC clip at `data/cache/media-placeholder.mp4`. FFmpeg loops it with `-stream_loop -1`.

- Selecting a media channel in Discord joins voice and starts the loop.
- The placeholder is an idle state. `isBusy()` is false and real playback replaces it.
- Idle timeout defaults to 5 minutes per source.
- Empty-channel grace defaults to 30 seconds and is checked every 10 seconds.
- The spectator monitor does not apply to the placeholder.
- The placeholder stream uses the same streaming path, so HTTP-only reconnect options from an active profile are filtered out for the local file input.
- When the clip ends or fails unexpectedly, the placeholder stops and leaves voice.

## Playback lifecycle

```
idle -> placeholder -> media -> idle
idle -> media -> idle
```

- Only one real stream can run. IPTV and every media source share `PlaybackEngine`.
- Starting media while IPTV is active is rejected.
- Starting IPTV while media is active is rejected.
- A finished item advances to the next queued item, even when it belongs to another source.
- When the queue is empty and `settings.playback.autoplayNextEpisode` is on, a finished episode queues and starts the next episode of the same show.
- When no queued or autoplay item remains, OrbisCast leaves the voice channel.
- Pause, resume, skip, stop, seek, and subtitle changes update the playback state and SSE subscribers.
- Stop, skip, natural end, and shutdown save the current position in `media_history`. Stop and skip also remove the queue row.

## Errors

`PlexError`, `JellyfinError`, and `EmbyError` carry a code (`UNAUTHORIZED`, `NOT_FOUND`, `TIMEOUT`, `NETWORK_ERROR`, `HTTP_ERROR`, `MALFORMED_RESPONSE`, `INVALID_REQUEST`). Token values are redacted from logs and stored queue errors.

- The Express error handler maps `PlexError`, `JellyfinError`, and `EmbyError` to `502`. Provider validation catches errors inside `MediaService.connect` and stores redacted `error` text on the source DTO, so connection tests do not throw this way.

## Gotchas and invariants

- **Legacy Plex migration runs once.** It creates the first media source only when no media source exists and a legacy Plex token is stored.
- **Tokens never reach the browser.** Use the thumbnail proxy and never return a provider URL with a token. The public asset proxy signs media thumbnails as descriptors that the server resolves.
- **Emby base path is normalized.** Use `normalizeEmbyBaseUrl`; do not hand-build `/emby` paths or accept URLs with credentials, query strings, or fragments.
- **Jellyfin and Emby seek need the segment strip.** Removing `StartTimeTicks` from segment requests is required on Jellyfin 12 and on Emby.
- **Plex subtitle index.** Passing the global id returns 400 from the transcode endpoint.
- **Subtitles have a master switch.** With `subtitlePlaybackEnabled` off, start paths pass no subtitle index, `setSubtitleMode` rejects changes, and the UI disables the pickers. Do not bypass the switch in provider calls.
- **Audio selection is automatic.** The helper prefers English, then the default track, then the first track. Plex uses the global stream id; Jellyfin and Emby use the per-part index.
- **Headers are required.** All three providers reject HLS requests without their auth header, so keep the proxy.
- **Upstream error snippets are bounded and redacted.** Keep the 512-byte cap, base URL scrubbing, and `redactSecrets` so provider credentials stay out of logs.
- **Stall recovery is media-only and bounded.** Do not pass `onStall` for IPTV or placeholder playback. Do not exceed two attempts per item without resetting on a new source.
- **Session cleanup is required.** Abandoned transcode sessions consume CPU until they time out. Pause keeps the session alive on purpose; stop or skip to release it.
- **Pause uses Discord's paused state.** Send `STREAM_SET_PAUSED` before `SIGSTOP`; removing the opcode changes the viewer experience to a frozen last frame.
- **Stream teardown closes the demuxer.** `PersistentStream` uses `streaming/demux-stream.ts` instead of the library `demux`. The library's node-av packet thread busy-spins when backpressure fills its queue, and a stopped stream that only destroys its output pipe leaves that loop running forever. Stop, natural end, and source swaps close the demuxer and kill FFmpeg. Pause uses `SIGSTOP`; resume sends `SIGCONT`.
- **The placeholder clip is cached.** Delete `data/cache/media-placeholder.mp4` after changing the source image.
- **Source deletion is permanent for queue entries.** The queue rows cascade with the source.
- **History is per item, not per queue entry.** Re-adding or re-queueing the same item resumes the saved position unless the request sets `startOver`.
- **Completed items do not resume.** Natural end sets `completed`, and `resolveResumePosition` returns zero until the item starts again.
- **Emby errors are a known API gap.** See the Errors section; do not assume the API maps them to 502 until the error handler is updated.

## Related docs

- [WebUI and API](webui.md) - media routes, Discord commands, and auth
- [Database](database.md) - media source, library, queue, and history tables
- [Operations](operations.md) - Docker, FFmpeg, encoder environment overrides, and the ZMQ port
