/**
 * Pure notification core for dsh-desktop-notifier.
 *
 * Everything here is deterministic and host-free so it can be unit tested
 * with `node --test` (see tests/). index.js is the thin Cordis wiring:
 * it resolves services, builds a notification through these helpers, and
 * spawns the platform notifier through ctx.subprocess.
 */

export const DEFAULTS = { enabled: true, cooldownMs: 2000 };

export const DEFAULT_TITLE = "Turn complete";
export const DEFAULT_BODY = "A session completed a turn.";

/** Merge user config over the defaults (baseline semantics). */
export function normalizeConfig(config) {
  return { ...DEFAULTS, ...(config || {}) };
}

/** Build the toast title/body shown to the user. */
export function buildNotificationTexts({ title, cwd } = {}) {
  const resolvedTitle = title ? String(title) : DEFAULT_TITLE;
  const body = cwd ? `Finished in ${cwd}` : DEFAULT_BODY;
  return { title: `DSH: ${resolvedTitle}`, body };
}

/**
 * Build the ctx.subprocess spawn spec for the platform notifier.
 * `env` is the base environment; Windows receives the toast text through
 * environment variables so quotes in titles/paths never reach the script.
 */
export function buildSpawnSpec({ platform, title, body, cwd, env = {} }) {
  // SubprocessStdio contract (verified via cordis_inspect): stdin accepts
  // "ignore", but stdout/stderr are output modes ("pipe" | "inherit" |
  // collect) — "ignore" is not valid there and can make spawn throw before
  // a handle exists. Collect with a small cap bounds memory; we never read it.
  const stdio = { stdin: "ignore", stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } };
  if (platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "Add-Type -AssemblyName System.Drawing",
      "$n = New-Object System.Windows.Forms.NotifyIcon",
      "$n.Icon = [System.Drawing.SystemIcons]::Information",
      "$n.Visible = $true",
      "$n.BalloonTipTitle = $env:DSH_NOTIFY_TITLE",
      "$n.BalloonTipText = $env:DSH_NOTIFY_TEXT",
      "$n.ShowBalloonTip(4000)",
      "Start-Sleep -Seconds 5",
      "$n.Dispose()",
    ].join("; ");
    const buf = Buffer.from(script, "utf16le");
    return {
      argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", buf.toString("base64")],
      cwd,
      env: { ...env, DSH_NOTIFY_TITLE: title, DSH_NOTIFY_TEXT: body },
      stdio,
      graceMs: 8000,
    };
  }
  if (platform === "darwin") {
    const appleScript = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
    return {
      argv: ["osascript", "-e", appleScript],
      cwd,
      env: { ...env },
      stdio,
      graceMs: 4000,
    };
  }
  return {
    argv: ["notify-send", title, body],
    cwd,
    env: { ...env },
    stdio,
    graceMs: 4000,
  };
}

/**
 * Per-agent last-notification timestamps with a cooldown window.
 * `shouldNotify` mirrors the original behaviour: it records the attempt
 * time when it returns true.
 */
export class LastNotifyTracker {
  #last = new Map();

  shouldNotify(agentId, now, cooldownMs) {
    const previous = this.#last.get(agentId) ?? 0;
    if (now - previous < (Number(cooldownMs) || 0)) return false;
    this.#last.set(agentId, now);
    return true;
  }

  clear() {
    this.#last.clear();
  }
}
