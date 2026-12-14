import {
  buildNotificationTexts,
  buildSpawnSpec,
  FailureWarner,
  LastNotifyTracker,
  isSubagentOrigin,
  normalizeConfig,
} from "./core.js";

// `subprocess` and `sessions` are required to do anything useful.
// `sessionTitle` and `workingDirectory` are nice-to-haves (prettier toast
// text, per-session spawn cwd) and are read optionally via ctx.get() so
// the notifier still works in profiles without them.
export const inject = ["subprocess", "sessions"];

const LOG_PREFIX = "[dsh-desktop-notifier]";

/** Read an optional service without requiring it in `inject`. */
function optionalService(ctx, name) {
  try {
    if (typeof ctx.get === "function") {
      const service = ctx.get(name);
      if (service) return service;
    }
  } catch {}
  try {
    return ctx[name] ?? undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The session's committed directory when it runs on the local host.
 * When the session selected a remote execution host, its directory is
 * not a valid local spawn cwd, so this returns undefined.
 */
function localSessionDirectory(ctx, session) {
  if (!session) return undefined;
  const workingDirectory = optionalService(ctx, "workingDirectory");
  if (!workingDirectory) return undefined;
  try {
    if (typeof workingDirectory.host === "function" && workingDirectory.host(session)) return undefined;
    const directory = typeof workingDirectory.get === "function" ? workingDirectory.get(session) : undefined;
    return typeof directory === "string" && directory ? directory : undefined;
  } catch {
    return undefined;
  }
}

function resolveSpawnCwd(ctx, session) {
  const local = localSessionDirectory(ctx, session);
  if (local) return local;
  try {
    const directory = optionalService(ctx, "workingDirectory")?.defaultDirectory;
    if (typeof directory === "string" && directory) return directory;
  } catch {}
  return process.cwd();
}

/**
 * Hand the toast to the OS notifier. Returns true when spawn accepted
 * the spec (the toast may still fail asynchronously; that is reported
 * through the warner, not retried, to avoid duplicate toasts).
 */
function notify(ctx, cfg, title, body, { session, warner }) {
  if (!cfg.enabled) return false;
  const spec = buildSpawnSpec({
    platform: process.platform,
    title,
    body,
    cwd: resolveSpawnCwd(ctx, session),
    env: process.env,
  });
  let handle;
  try {
    handle = ctx.subprocess?.spawn?.(spec);
  } catch (error) {
    warner.warnThrottled(`${LOG_PREFIX} failed to show notification: ${errorMessage(error)}`);
    return false;
  }
  if (!handle) {
    warner.warnThrottled(`${LOG_PREFIX} subprocess spawn returned no handle`);
    return false;
  }
  const done = handle.done;
  if (done && typeof done.then === "function") {
    done.then(
      (outcome) => {
        if (outcome && (outcome.signal || (outcome.exitCode !== null && outcome.exitCode !== undefined && outcome.exitCode !== 0))) {
          warner.warnThrottled(
            `${LOG_PREFIX} notifier exited abnormally (exitCode=${outcome.exitCode}, signal=${outcome.signal})`,
          );
        }
      },
      (error) => {
        warner.warnThrottled(`${LOG_PREFIX} notifier failed: ${errorMessage(error)}`);
      },
    );
  }
  return true;
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  if (!cfg.enabled) return () => {};
  const tracker = new LastNotifyTracker();
  const warner = new FailureWarner();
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
          const sessionTitle = optionalService(ctx, "sessionTitle");
          const snap = session ? sessionTitle?.get?.(session) : undefined;
          if (snap?.title) title = snap.title;
        } catch {}
        const cwd = session?.header?.cwd || localSessionDirectory(ctx, session);
        const texts = buildNotificationTexts({ title, cwd });
        // Only consume the cooldown/dedup slot when the OS notifier
        // actually accepted the spawn; a synchronous spawn failure may
        // retry on the next turn-stopping dispatch instead of being
        // suppressed for the whole cooldown.
        if (notify(ctx, cfg, texts.title, texts.body, { session, warner })) {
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
