# Desktop turn notifier

A DeepSeek Harness (DSH) Host plugin that shows a native OS desktop
notification when a session finishes a turn — so you can look away from
the GUI while a long turn runs and still notice when it completes.

It has no web UI, registers no tools or commands, and stores nothing.
It listens for the Host `agent/turn-stopping` event and hands the toast
to the operating system's normal notifier, launched as a short-lived
subprocess through `ctx.subprocess`.

## What it does

- Fires when a user-facing session's turn is about to close
  (`agent/turn-stopping`).
- Title: `DSH: <session title>` (resolved via the Host `sessionTitle`
  service, falling back to `DSH: Turn complete` when no title exists).
- Body: `Finished in <session working directory>`, or a generic line
  when the directory is unknown.
- Suppresses duplicates: the same `(session, turn)` never toasts twice,
  and distinct turns closer than `cooldownMs` are coalesced.
- Skips internal subagent turns by default (see configuration).

| Platform | Mechanism | Requirements |
| --- | --- | --- |
| Windows | PowerShell `NotifyIcon` balloon tip, launched hidden via `-EncodedCommand` | `powershell.exe` on `PATH` (standard on supported Windows versions) |
| macOS | `osascript` `display notification` | `osascript` (built in); notifications allowed for the invoking app in System Settings |
| Linux | `notify-send <title> <body>` | `notify-send` (usually `libnotify-bin`) **and** a running notification daemon |

## Install

There is no build step and there are no dependencies to install. Clone
or copy this directory, then install it as a local bundle:

1. Clone: `git clone https://github.com/temidayoxyz/dsh-desktop-notifier.git`
2. In DeepSeek Harness, open **Plugins → Add plugin** and choose the
   cloned directory — or, where the host `plugin_manager` tool is
   available, call `install_bundle` with the absolute path of the
   directory.

The bundle inserts one plugin row (`desktop-turn-notifier`) enabled by
default. Disable the row in **Plugins** (or set `enabled: false`, see
below) to turn notifications off without uninstalling.

> **Note:** install from a local directory. `private: true` in
> `package.json` is deliberate — this package is distributed as a
> local Harness bundle, not published to npm.

## Configuration

Edit the plugin row's config in your profile patch
(`cordis.patch.yml` layer) or in this repo's `cordis.patch.yml`:

```yaml
- insert:
    - id: desktop-turn-notifier
      name: 'dsh-desktop-notifier'
      config:
        enabled: true
        cooldownMs: 2000
        notifySubagentTurns: false
```

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. When `false`, the plugin registers no listeners. |
| `cooldownMs` | `2000` | Minimum milliseconds between toasts for the same session. Must be a finite number; invalid values fall back to the default, valid values are clamped to `[0, 60000]`. `0` disables the cooldown (same-turn dedup still applies). |
| `notifySubagentTurns` | `false` | Also toast when an internal subagent session finishes a turn. Leave `false` unless you want a ping for every child agent. |

## How notifications and the cooldown work

- `agent/turn-stopping` is dispatched (serially, awaited) just before
  the turn boundary commits. The listener therefore stays synchronous
  and fast: it only resolves the session title/directory and spawns
  the notifier — it never awaits the notifier process.
- **Same-turn dedup:** if the event fires again for the same turn
  (for example because another plugin's listener steers the agent and
  the turn re-enters stopping), the second toast is suppressed.
- **Cooldown:** a different turn for the same session toasts again
  only once `cooldownMs` has elapsed since the last successful toast.
- **Recorded on success only:** the dedup/cooldown slot is consumed
  only when the subprocess spawn is accepted. A synchronous spawn
  failure (e.g. missing `notify-send`) may retry on the next dispatch
  instead of being suppressed. Asynchronous notifier failures are
  logged, not retried, so you never get duplicate toasts.
- **Failures never break a turn:** every code path is guarded; the
  worst case is a throttled warning in the host log (at most one per
  minute), never a failed turn.
- **Text hygiene:** titles and paths are arbitrary session text, so
  control characters and newlines are flattened, whitespace is
  collapsed, and title/body are bounded (120/240 characters) before
  they reach the OS. On Windows the text travels via environment
  variables into an encoded PowerShell command — never interpolated
  into the script — so quotes in paths are harmless.
- **Spawn directory:** the notifier subprocess runs in the session's
  local working directory when the session uses the local exec host,
  otherwise the deployment default directory.

## Permissions and storage

- **Processes:** spawns exactly one short-lived notifier process per
  accepted toast (`powershell.exe` / `osascript` / `notify-send`) via
  the Host subprocess service, with stdin ignored and output collected
  into a small bounded buffer that is discarded.
- **Network:** none.
- **Files:** reads no files and writes none.
- **Credentials:** none. The Windows path passes the toast text to the
  child through environment variables, as documented above.
- **Storage:** none persisted. The per-session dedup map lives only in
  memory, is pruned by age/size and on `agent/disposed`, and is
  discarded when the plugin unloads.

## Development

Plain JavaScript (ES modules), no build step, no dependencies:

```text
index.js          Cordis wiring: services, listeners, spawn, logging
core.js           Pure logic: config validation, text building,
                  spawn-spec building, dedup tracker, failure warner
tests/
  core.test.js    Unit tests for core.js
  index.test.js   Fake-context tests for the Host wiring in index.js
cordis.patch.yml  Bundle patch inserting the plugin row
locale/en.json    Plugin Manager display metadata
icon.svg          Plugin icon
```

Requirements: Node.js with the built-in test runner (Node 20+ tested
through the Node 25 line) for development only — the plugin itself
runs inside DeepSeek Harness and needs no separate runtime.

```sh
node --check index.js
node --check core.js
npm test            # node --test: core unit tests + fake-context wiring tests
```

The tests cover config validation, text sanitization, per-platform
spawn specs (including the Windows encoded command and macOS quoting),
cooldown/dedup timing, subagent filtering, service-failure fallbacks,
and spawn-failure handling. They run headlessly: actual OS toast
rendering is not — and cannot be — verified by the test suite.

## Limitations

- **Pre-close timing:** the toast fires at `agent/turn-stopping`,
  i.e. as the turn is about to close. If another plugin steers the
  agent afterwards, the turn continues after the toast was shown; the
  same-turn dedup prevents a second toast for that turn.
- **Windows balloons are legacy:** `NotifyIcon` balloon tips can be
  suppressed by Focus Assist, Do Not Disturb, notification settings,
  or Windows version policies. If balloons are disabled, no toast
  appears and no error is raised by the OS.
- **Linux needs a daemon:** `notify-send` without a running
  notification server (or desktop session) silently shows nothing.
- **macOS attribution:** `display notification` from `osascript` may
  be attributed to the scripting app and can be silenced by per-app
  notification settings.
- **No interaction:** toasts are fire-and-forget. Clicking does not
  focus the session, and there is no sound/persistence configuration.
- **English only:** toast text (`Turn complete`, `Finished in …`) is
  string literals in `core.js`; there is no Host-side locale service
  for OS toasts. Plugin Manager metadata is English (`locale/en.json`).
- **Best effort:** like all desktop notifications, delivery depends on
  OS settings outside the plugin's control (Focus Assist/DND, per-app
  permissions, session lock state).

## Version

`1.1.0` — see `CHANGELOG.md`. Requires DeepSeek Harness `^0.3.0-rc.2`
(declared in `package.json` `engines.dsh`).

## License

MIT — see `LICENSE`.
