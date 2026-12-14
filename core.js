/**
 * Pure notification core for dsh-desktop-notifier.
 *
 * Everything here is deterministic and host-free so it can be unit tested
 * with `node --test` (see tests/). index.js is the thin Cordis wiring:
 * it resolves services, builds a notification through these helpers, and
 * spawns the platform notifier through ctx.subprocess.
 */

export const DEFAULTS = { enabled: true, cooldownMs: 2000 };

/** Upper bound for cooldownMs; larger values are clamped, not rejected. */
export const MAX_COOLDOWN_MS = 60_000;

export const DEFAULT_TITLE = "Turn complete";
export const DEFAULT_BODY = "A session completed a turn.";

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
  return { enabled, cooldownMs };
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
