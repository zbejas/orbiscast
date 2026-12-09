# OrbisCast Docs

Subsystem documentation for OrbisCast. The root [README](../README.md) is the user-facing installation and feature guide. [Development Guide](../DEVELOPMENT.md) describes the architecture and contributor workflow.

## Layout

| Folder | Covers |
|---|---|
| [webui.md](webui.md) | Express API, React WebUI, auth, SSE, and browser testing |
| [media.md](media.md) | Plex, Jellyfin, and Emby providers, transcode proxy, playback queue, and resume history |
| [iptv.md](iptv.md) | Paired sources, channel sync, visibility, EPG, and refresh |
| [database.md](database.md) | SQLite schema, migrations, settings rows, and auth tables |
| [operations.md](operations.md) | Data directory, keys, admin CLI, Docker, logs, and recovery |

## Reading paths

| If you are | Read in order |
|---|---|
| New to the project | [README](../README.md) -> [Development Guide](../DEVELOPMENT.md) -> webui.md |
| Debugging playback | [media.md](media.md) -> [operations.md](operations.md) |
| Debugging IPTV or the guide | [iptv.md](iptv.md) -> [database.md](database.md) |
| Changing the schema | [database.md](database.md) -> [iptv.md](iptv.md) -> [media.md](media.md) |
| Deploying or recovering | [operations.md](operations.md) |

## Writing docs

- Follow the five-section shape: Overview, Key files, How it works, Gotchas and invariants, Related docs.
- The code is the source of truth. Verify every path, command, and default.
- Cross-cutting facts have one canonical doc. Link instead of repeating.
- Keep user behavior in the README and mechanism here.

## Related docs

- [`../README.md`](../README.md) - install and user behavior
- [`../DEVELOPMENT.md`](../DEVELOPMENT.md) - architecture and contributor workflow
