export const inject = ["subprocess", "sessions", "sessionTitle", "workingDirectory"];

const DEFAULTS = { enabled: true, cooldownMs: 2000 };

function notify(ctx, cfg, title, body) {
  if (!cfg.enabled) return;
  const platform = process.platform;
  let spec;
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
    spec = {
      argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", buf.toString("base64")],
      cwd: ctx.workingDirectory?.defaultDirectory ?? process.cwd(),
      env: { ...process.env, DSH_NOTIFY_TITLE: title, DSH_NOTIFY_TEXT: body },
      stdio: { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      graceMs: 8000,
    };
  } else if (platform === "darwin") {
    const appleScript = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
    spec = {
      argv: ["osascript", "-e", appleScript],
      cwd: ctx.workingDirectory?.defaultDirectory ?? process.cwd(),
      stdio: { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      graceMs: 4000,
    };
  } else {
    spec = {
      argv: ["notify-send", title, body],
      cwd: ctx.workingDirectory?.defaultDirectory ?? process.cwd(),
      stdio: { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      graceMs: 4000,
    };
  }
  try {
    const handle = ctx.subprocess.spawn(spec);
    void (handle?.done?.catch?.(() => {}));
  } catch {
    // Polling failures (e.g., missing OS notifier) shouldn't block the turn.
  }
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  if (!cfg.enabled) return () => {};
  const last = new Map();
  let dispose;
  try {
    dispose = ctx.on("agent/turn-stopping", async (payload) => {
      try {
        if (!cfg.enabled) return;
        const now = Date.now();
        const agentId = payload?.agent?.id;
        if (!agentId) return;
        const previous = last.get(agentId) ?? 0;
        if (now - previous < (Number(cfg.cooldownMs) || 0)) return;
        last.set(agentId, now);
        let session = null;
        try {
          session = ctx.sessions?.get?.(agentId);
        } catch {
          session = null;
        }
        let title = "Turn complete";
        try {
          const snap = session ? ctx.sessionTitle?.get?.(session) : undefined;
          if (snap?.title) title = snap.title;
        } catch {}
        const cwd = session?.header?.cwd;
        const body = cwd ? `Finished in ${cwd}` : "A session completed a turn.";
        notify(ctx, cfg, `DSH: ${title}`, body);
      } catch {
        // Never let notification failures interrupt the turn.
      }
    });
  } catch {
    return () => {};
  }
  return typeof dispose === "function" ? dispose : () => {};
}