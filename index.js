import { buildNotificationTexts, buildSpawnSpec, LastNotifyTracker, normalizeConfig } from "./core.js";

export const inject = ["subprocess", "sessions", "sessionTitle", "workingDirectory"];

function notify(ctx, cfg, title, body) {
  if (!cfg.enabled) return;
  const spec = buildSpawnSpec({
    platform: process.platform,
    title,
    body,
    cwd: ctx.workingDirectory?.defaultDirectory ?? process.cwd(),
    env: process.env,
  });
  try {
    const handle = ctx.subprocess.spawn(spec);
    void (handle?.done?.catch?.(() => {}));
  } catch {
    // Notification failures (e.g., missing OS notifier) shouldn't block the turn.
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
        if (!agentId) return;
        if (!tracker.shouldNotify(agentId, now, cfg.cooldownMs)) return;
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
        notify(ctx, cfg, texts.title, texts.body);
      } catch {
        // Never let notification failures interrupt the turn.
      }
    });
  } catch {
    return () => {};
  }
  return typeof dispose === "function" ? dispose : () => {};
}
