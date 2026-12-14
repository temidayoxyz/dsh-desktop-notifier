import { buildNotificationTexts, buildSpawnSpec, LastNotifyTracker, normalizeConfig } from "./core.js";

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
        if (!tracker.check(key, turn, now, cfg.cooldownMs)) return;
        let session = null;
        try {
          session = ctx.sessions?.get?.(agentId);
        } catch {
          session = null;
        }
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
  return typeof dispose === "function" ? dispose : () => {};
}
