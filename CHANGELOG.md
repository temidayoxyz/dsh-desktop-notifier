# Changelog

All notable changes to this package are documented here. This project
follows [Semantic Versioning](https://semver.org/).

## 1.1.0

Deep quality overhaul on branch `ecosystem-overhaul`.

### Fixed

- **Spawn spec stdio (critical):** `stdout`/`stderr: "ignore"` is not a
  valid `SubprocessStdio` output mode and could make `ctx.subprocess.spawn`
  throw before a handle existed, silently disabling every toast. Output
  is now collected with a bounded 4 KiB cap.
- **Cooldown validation:** invalid `cooldownMs` values previously became
  `0` (or negative, bypassing the check entirely) via `Number(x) || 0`,
  allowing burst spam. Values are now validated, defaulted, and clamped
  to `[0, 60000]`.
- **Duplicate toasts:** `agent/turn-stopping` can re-fire for the same
  turn; notifications are now deduped per `(session, turn)` in addition
  to the time-based cooldown.
- **Cooldown consumed on failure:** the timestamp is now recorded only
  when the notifier spawn is accepted, so a failed spawn can retry on
  the next dispatch instead of being suppressed.
- **macOS quoting:** `JSON.stringify` was used for AppleScript literals;
  its `\uXXXX` escapes render verbatim in AppleScript. Real AppleScript
  string quoting is now used.
- **Windows console flash & disposal:** the PowerShell notifier now runs
  with `-WindowStyle Hidden` and disposes its `NotifyIcon` in a
  `finally` block.

### Added

- `notifySubagentTurns` option (default `false`): internal subagent
  sessions no longer toast by default.
- Toast text sanitization and length bounds for session titles/paths.
- Per-session local spawn working directory (remote exec-host sessions
  fall back to the default directory).
- Throttled host-log warnings for spawn failures and abnormal notifier
  exits (previously swallowed silently).
- Optional `sessionTitle`/`workingDirectory` handling: a missing
  nice-to-have service no longer disables notifications.
- Automated test suite (`npm test`, `node --test`): 45 tests covering
  the pure core and the Host wiring with a fake context.
- Bounded in-memory dedup state (retention + size cap, forgotten on
  `agent/disposed`).

### Changed

- Package metadata: `engines.dsh` declared, `license` field added,
  `core.js` included in shipped `files`, version `1.0.0` → `1.1.0`.
- README rewritten to match verified behaviour.

## 1.0.0

- Initial implementation: OS toast on `agent/turn-stopping` via Windows
  PowerShell tray balloon, macOS `display notification`, or Linux
  `notify-send`, with a per-session 2000 ms cooldown.
