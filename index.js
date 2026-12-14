import {
  buildNotificationTexts,
  buildSpawnSpec,
  LastNotifyTracker,
  isSubagentOrigin,
  normalizeConfig,
} from "./core.js";

export const inject = ["subprocess", "sessions", "sessionTitle", "workingDirectory"];

/** Hand the toast to the OS notifier. Returns true when spawn accepted the spec. */
function notify(ctx, cfg, title, body) {
  if (!cfg.enabled) return false;
  const spec = buildSpawnSpec({
    platform: process.platform,
    title,
    body,
    cwd: resolveSpawnCwd(ctx),
    env: process.env,
  });
  try {
    const handle = ctx.subprocess?.spawn?.(spec);
    if (!handle) return false;
    void (handle?.done?.catch?.(() => {}));
    return true;
  } catch {
    // Notification failures (e.g., missing OS notifier) shouldn't block the turn.
    return false;
  }
}

function resolveSpawnCwd(ctx) {
  try {
    return ctx.workingDirectory?.defaultDirectory ?? process.cwd();
  } catch {
    return process.cwd();
  }
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  if (!cfg.enabled) return () => {};
  const tracker = new LastNotifyTracker();
  let dispose;
  try {
    dispose = ctx.on("agent/turn-stopping", async (payload) => {
      try {
        if (!cfg.enabled) return;
        const now = Date.now();
        const agentId = payload?.agent?.id;
        if (agentId === undefined || agentId === null || agentId === "") return;
        const key = String(agentId);
        const turn = payload?.turn;
        let session = null;
        try {
          session = ctx.sessions?.get?.(agentId) ?? null;
        } catch {
          session = null;
        }
        // Internal subagent turns are not user-facing completions.
        if (!cfg.notifySubagentTurns && isSubagentOrigin(session?.header?.origin)) return;
        if (!tracker.check(key, turn, now, cfg.cooldownMs)) return;
        let title;
        try {
          const snap = session ? ctx.sessionTitle?.get?.(session) : undefined;
          if (snap?.title) title = snap.title;
        } catch {}
        const cwd = session?.header?.cwd;
        const texts = buildNotificationTexts({ title, cwd });
        // Only consume the cooldown/dedup slot when the OS notifier
        // actually accepted the spawn; a failed spawn may retry on the
        // next turn-stopping dispatch instead of being suppressed.
        if (notify(ctx, cfg, texts.title, texts.body)) {
          tracker.record(key, turn, now);
        }
      } catch {
        // Never let notification failures interrupt the turn.
      }
    });
  } catch {
    return () => {};
  }
  let disposeAgent;
  try {
    disposeAgent = ctx.on("agent/disposed", (payload) => {
      try {
        const id = payload?.agent?.id;
        if (id !== undefined && id !== null && id !== "") tracker.forget(String(id));
      } catch {}
    });
  } catch {
    disposeAgent = undefined;
  }
  return () => {
    try {
      if (typeof dispose === "function") dispose();
    } catch {}
    try {
      if (typeof disposeAgent === "function") disposeAgent();
    } catch {}
    tracker.clear();
  };
}
