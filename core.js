/**
 * Pure notification core for dsh-desktop-notifier.
 *
 * Everything here is deterministic and host-free so it can be unit tested
 * with `node --test` (see tests/). index.js is the thin Cordis wiring:
 * it resolves services, builds a notification through these helpers, and
 * spawns the platform notifier through ctx.subprocess.
 */

export const DEFAULTS = { enabled: true, cooldownMs: 2000, notifySubagentTurns: false };

/** Upper bound for cooldownMs; larger values are clamped, not rejected. */
export const MAX_COOLDOWN_MS = 60_000;

export const DEFAULT_TITLE = "Turn complete";
export const DEFAULT_BODY = "A session completed a turn.";

/** Toast text bounds (balloon tips truncate/misrender beyond these). */
export const TITLE_MAX_LENGTH = 120;
export const BODY_MAX_LENGTH = 240;

/**
 * Make arbitrary session text safe for a one-line OS toast: control
 * characters and newlines become spaces, whitespace is collapsed, and
 * the result is truncated by code point (never splitting a surrogate
 * pair) to `maxLength`.
 */
export function sanitizeText(value, maxLength) {
  if (value === undefined || value === null) return "";
  const collapsed = String(value)
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!Number.isFinite(maxLength) || maxLength <= 0) return collapsed;
  return [...collapsed].slice(0, maxLength).join("").trimEnd();
}

/**
 * Validate user config. Invalid cooldown values fall back to the default
 * rather than silently disabling the cooldown (the old `Number(x) || 0`
 * behaviour turned NaN/negative input into burst spam), and valid values
 * are clamped to [0, MAX_COOLDOWN_MS].
 */
export function normalizeConfig(config) {
  const enabled = config?.enabled === undefined ? DEFAULTS.enabled : Boolean(config.enabled);
  let cooldownMs = DEFAULTS.cooldownMs;
  if (config?.cooldownMs !== undefined) {
    const value = Number(config.cooldownMs);
    if (Number.isFinite(value)) {
      cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(0, Math.floor(value)));
    }
  }
  const notifySubagentTurns =
    config?.notifySubagentTurns === undefined ? DEFAULTS.notifySubagentTurns : Boolean(config.notifySubagentTurns);
  return { enabled, cooldownMs, notifySubagentTurns };
}

/**
 * True when a session header marks a subagent run (SessionOrigin
 * "subagent", verified via cordis_inspect). Internal subagent turns are
 * not user-facing completions, so they are skipped by default.
 */
export function isSubagentOrigin(origin) {
  return origin === "subagent";
}

/** Build the toast title/body shown to the user, sanitized and bounded. */
export function buildNotificationTexts({ title, cwd } = {}) {
  const rawTitle = sanitizeText(title, TITLE_MAX_LENGTH) || DEFAULT_TITLE;
  const resolvedTitle = /^dsh:/i.test(rawTitle) ? rawTitle : `DSH: ${rawTitle}`;
  const prefix = "Finished in ";
  const cleanCwd = sanitizeText(cwd, BODY_MAX_LENGTH - prefix.length);
  const body = cleanCwd ? `${prefix}${cleanCwd}` : DEFAULT_BODY;
  return { title: resolvedTitle, body };
}

/**
 * Quote a string as an AppleScript literal. JSON.stringify is not a
 * substitute: it emits \uXXXX escapes AppleScript would show verbatim.
 * Control characters are flattened first so the literal stays one line.
 */
export function appleScriptString(value) {
  const clean = String(value ?? "").replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ");
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** PowerShell tray-balloon script; toast text arrives via env vars only. */
export function windowsScript() {
  return [
    "try {",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$n = New-Object System.Windows.Forms.NotifyIcon",
    "$n.Icon = [System.Drawing.SystemIcons]::Information",
    "$n.Visible = $true",
    "$n.BalloonTipTitle = $env:DSH_NOTIFY_TITLE",
    "$n.BalloonTipText = $env:DSH_NOTIFY_TEXT",
    "$n.ShowBalloonTip(4000)",
    "Start-Sleep -Seconds 5",
    "} finally { if ($n) { $n.Dispose() } }",
  ].join("\n");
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
    const buf = Buffer.from(windowsScript(), "utf16le");
    return {
      argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", buf.toString("base64")],
      cwd,
      env: { ...env, DSH_NOTIFY_TITLE: title, DSH_NOTIFY_TEXT: body },
      stdio,
      graceMs: 8000,
    };
  }
  if (platform === "darwin") {
    const appleScript = `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`;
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
 * Rate-limited failure reporter. A missing/broken OS notifier must stay
 * visible in the host log without spamming it on every turn.
 */
export class FailureWarner {
  #intervalMs;
  #warn;
  #now;
  #lastWarnedAt = null;

  constructor({ intervalMs = 60_000, warn = (message) => console.warn(message), now = () => Date.now() } = {}) {
    this.#intervalMs = Number.isFinite(intervalMs) && intervalMs >= 0 ? intervalMs : 60_000;
    this.#warn = typeof warn === "function" ? warn : () => {};
    this.#now = typeof now === "function" ? now : () => Date.now();
  }

  /** Returns true when the warning was emitted (not throttled). */
  warnThrottled(message) {
    const at = this.#now();
    if (this.#lastWarnedAt !== null && at - this.#lastWarnedAt < this.#intervalMs) return false;
    this.#lastWarnedAt = at;
    try {
      this.#warn(message);
    } catch {}
    return true;
  }
}

function normalizeTurn(turn) {
  return typeof turn === "number" && Number.isFinite(turn) ? turn : null;
}

/**
 * Per-agent notification ledger: last notified turn + timestamp.
 *
 * `agent/turn-stopping` is awaited before the turn boundary commits, and
 * another listener steering the agent can make it fire again for the
 * same turn — so dedup keys on (agent, turn), with the cooldown as a
 * second guard for distinct turns arriving in a burst.
 *
 * Split into check()/record() so callers only consume the cooldown when
 * a notification was actually handed to the OS. Entries are pruned by
 * retention and by a hard size cap so the map cannot grow for the whole
 * host lifetime.
 */
export class LastNotifyTracker {
  #entries = new Map();
  #maxEntries;
  #retentionMs;

  constructor({ maxEntries = 512, retentionMs = 600_000 } = {}) {
    this.#maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : 512;
    this.#retentionMs = Number.isFinite(retentionMs) && retentionMs >= 0 ? retentionMs : 600_000;
  }

  /** True when this (agent, turn) may notify now. Does not record. */
  check(agentId, turn, now, cooldownMs) {
    const entry = this.#entries.get(agentId);
    if (!entry) return true;
    const turnNumber = normalizeTurn(turn);
    if (turnNumber !== null && entry.turn !== null && entry.turn === turnNumber) return false;
    if (now - entry.at < cooldownMs) return false;
    return true;
  }

  /** Remember a successful notification and prune stale/overflow entries. */
  record(agentId, turn, now) {
    this.#entries.set(agentId, { turn: normalizeTurn(turn), at: now });
    this.#prune(now);
  }

  /** check + record in one step (kept for simple callers/tests). */
  shouldNotify(agentId, now, cooldownMs, turn = null) {
    if (!this.check(agentId, turn, now, cooldownMs)) return false;
    this.record(agentId, turn, now);
    return true;
  }

  forget(agentId) {
    this.#entries.delete(agentId);
  }

  clear() {
    this.#entries.clear();
  }

  get size() {
    return this.#entries.size;
  }

  #prune(now) {
    for (const [agentId, entry] of this.#entries) {
      if (now - entry.at > this.#retentionMs) this.#entries.delete(agentId);
    }
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }
}
