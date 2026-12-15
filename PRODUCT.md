# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

React 19 + Vite 8 SPA served by the existing Express 5 Node process. SQLite via Drizzle + better-sqlite3. Better Auth is optional. Streaming stays on discord-video-stream v7 with FFmpeg.

## Users

The primary user is a single self-hoster running OrbisCast for themselves and a small friend group. They operate from a desktop browser, sometimes a tablet or phone. Friends watch in Discord and may start or stop playback when granted a role. The operator is the only person who manages sources, channels, media servers, tokens, and settings.

## Product Purpose

OrbisCast streams IPTV channels and on-demand Plex, Jellyfin, or Emby media into Discord voice channels. The WebUI replaces hand-edited env files and JSON databases with one browser surface for setup, curation, playback, and diagnosis. Success means the operator never edits a file to run the bot, can curate a large playlist in minutes, and can add a Plex, Jellyfin, or Emby source and start a movie or episode in a few clicks.

## Positioning

One self-hosted control surface pairs a Discord self-bot streaming engine with IPTV curation, a timezone-aware guide, and a multi-source on-demand queue. Each Plex, Jellyfin, or Emby source owns a virtual Discord channel and a WebUI queue target: it shows a branded placeholder until someone starts playback.

## Operating Context

The app runs in Docker on a home server or LAN host. One bot token and one user token are configured. The bot serves commands in every guild it joins. The self-bot can only be in one voice channel, so playback is global. IPTV providers are large M3U playlists with optional XMLTV guides. Plex, Jellyfin, and Emby run on the LAN or through a public URL. The operator tests locally before exposing anything publicly. Automatic voice routing is a deterministic keyword classifier over channel and programme metadata; it does not call external sports APIs or odds services.

## Capabilities and Constraints

- Zero required env vars. SQLite owns all configuration. Optional `PORT` override plus streaming overrides `ORBISCAST_VIDEO_ENCODER`, `ORBISCAST_VAAPI_DEVICE`, and `ORBISCAST_AV_SYNC_MS`.
- Multiple paired IPTV sources, per-source and per-group visibility defaults, per-channel curation, and a timezone-aware EPG with Timeline and Now & Next views, search, group filters, channel logos, programme artwork, and Play in Discord.
- Multi-guild Discord commands with a per-guild role allowlist. An empty allowlist means Manage Server only.
- Discord `/media` command with interactive browse, search, queue, and history panels, plus per-guild automatic IPTV voice routing by category with a deterministic classifier and default route fallback.
- Optional stream-start announcements posted by the bot, off by default, with mentions disabled and signed embed images.
- Multiple Plex, Jellyfin, and Emby sources, server-side transcoding, one shared on-demand queue, pause, resume, seek, live subtitle switching with a subtitle master switch, English-first audio selection, saved Continue watching, next-episode autoplay, Plex intro skipping, and bounded stall recovery.
- Media source management is a dedicated page with inline add, edit, connection test, library toggles, and removal for Plex, Jellyfin, and Emby.
- Saved playback history with Continue watching on the Dashboard and Media page, and Resume from the last position. The Dashboard shows the current IPTV programme and next programme from the guide in the configured timezone.
- Each media virtual channel joins Discord, plays a generated placeholder, then leaves after configurable idle and empty-channel timers.
- Global single playback. New real playback is rejected while busy. The placeholder is idle and replaceable.
- Per-target FFmpeg profiles for IPTV and on-demand playback, software-first encoder selection with optional NVENC/VAAPI overrides and fallback to software, and capped IPTV HLS variant selection.
- Signed no-expiry capability URLs serve Discord embed images through the public `/embed/assets` route. Embeds omit images when the configured public URL is unset or invalid. The WebUI proxies channel logos and programme artwork through same-origin authenticated routes.
- Auth is off by default. Better Auth username and password with one admin can be enabled in Settings.
- Token values are encrypted at rest. IPTV source URLs are plaintext by decision. The asset signing key is derived from the encryption key in `keys.json`.
- No backup UI, no multi-streamer accounts, no YouTube or Twitch integration, and no external sports data or odds feeds.

## Brand Commitments

Name: OrbisCast. Existing product voice: plain, direct, mildly technical. New wordmark and orbital glyph. Dark Discord-adjacent palette with Plex amber reserved for on-demand media states. No emoji in UI copy. No em dashes in UI copy.

## Evidence on Hand

Existing bot code and README describe the IPTV and Discord behavior. Plex, Jellyfin, and Emby servers are reachable at the operator's LAN and public endpoints. Emby behavior is covered by synthetic client and provider tests; no committed Emby server fixture exists. Real library metadata is private and must not be committed. No product screenshots, testimonials, or public brand assets exist yet.

## Product Principles

1. The browser is the control plane. If it needs a file edit, it is unfinished.
2. One streamer, one stream. Make the active state and the conflict obvious.
3. Curate first. Large playlists are filtered down to a deliberate channel list.
4. Keep the operator in the loop. Show what is running, what failed, and what will happen next.
5. Self-hosted by default. No external service is required to run or recover the app.

## Accessibility & Inclusion

Standard WCAG AA for the WebUI. Keyboard operable, visible focus, semantic tables and forms, reduced motion respected, responsive from 390px to 1440px.
