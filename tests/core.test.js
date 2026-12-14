import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LastNotifyTracker,
  buildNotificationTexts,
  buildSpawnSpec,
  normalizeConfig,
} from "../core.js";

describe("normalizeConfig", () => {
  it("applies defaults when config is missing", () => {
    assert.deepEqual(normalizeConfig(undefined), { enabled: true, cooldownMs: 2000 });
    assert.deepEqual(normalizeConfig(null), { enabled: true, cooldownMs: 2000 });
  });

  it("overrides individual values", () => {
    assert.deepEqual(normalizeConfig({ cooldownMs: 5000 }), { enabled: true, cooldownMs: 5000 });
    assert.deepEqual(normalizeConfig({ enabled: false }), { enabled: false, cooldownMs: 2000 });
  });
});

describe("buildNotificationTexts", () => {
  it("prefixes the session title and reports the cwd", () => {
    assert.deepEqual(buildNotificationTexts({ title: "My session", cwd: "D:\\work" }), {
      title: "DSH: My session",
      body: "Finished in D:\\work",
    });
  });

  it("falls back to generic text without title or cwd", () => {
    assert.deepEqual(buildNotificationTexts({}), {
      title: "DSH: Turn complete",
      body: "A session completed a turn.",
    });
  });
});

describe("buildSpawnSpec", () => {
  it("uses contract-valid stdio modes on every platform", () => {
    // SubprocessStdio: stdout/stderr must be "pipe" | "inherit" | collect —
    // never "ignore" (that mode exists only for stdin).
    for (const platform of ["win32", "darwin", "linux"]) {
      const spec = buildSpawnSpec({ platform, title: "t", body: "b", cwd: "/w", env: {} });
      assert.equal(spec.stdio.stdin, "ignore");
      for (const stream of ["stdout", "stderr"]) {
        const mode = spec.stdio[stream];
        assert.ok(mode === "pipe" || mode === "inherit" || typeof mode?.maxBytes === "number", `${platform}.${stream}`);
      }
    }
  });

  it("windows: encoded PowerShell command, toast text only in env", () => {
    const spec = buildSpawnSpec({
      platform: "win32",
      title: "DSH: Hello",
      body: "Finished in C:\\work",
      cwd: "C:\\work",
      env: { KEEP: "1" },
    });
    assert.equal(spec.cwd, "C:\\work");
    assert.equal(spec.graceMs, 8000);
    assert.equal(spec.argv[0], "powershell.exe");
    assert.ok(spec.argv.includes("-EncodedCommand"));
    const encoded = spec.argv[spec.argv.length - 1];
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    assert.match(script, /DSH_NOTIFY_TITLE/);
    assert.match(script, /NotifyIcon/);
    assert.ok(!script.includes("Hello"), "title must not be interpolated into the script");
    assert.equal(spec.env.DSH_NOTIFY_TITLE, "DSH: Hello");
    assert.equal(spec.env.DSH_NOTIFY_TEXT, "Finished in C:\\work");
    assert.equal(spec.env.KEEP, "1");
  });

  it("darwin: osascript display notification", () => {
    const spec = buildSpawnSpec({ platform: "darwin", title: "DSH: Hi", body: "Done", cwd: "/w", env: {} });
    assert.equal(spec.argv[0], "osascript");
    assert.match(spec.argv[2], /^display notification /);
    assert.match(spec.argv[2], /with title "DSH: Hi"/);
    assert.equal(spec.graceMs, 4000);
  });

  it("linux: notify-send argv", () => {
    const spec = buildSpawnSpec({ platform: "linux", title: "DSH: Hi", body: "Done", cwd: "/w", env: {} });
    assert.deepEqual(spec.argv, ["notify-send", "DSH: Hi", "Done"]);
  });
});

describe("LastNotifyTracker", () => {
  // Realistic epoch base: the tracker treats a missing entry as timestamp 0.
  const T0 = 1_700_000_000_000;

  it("allows the first notification and suppresses bursts inside the cooldown", () => {
    const tracker = new LastNotifyTracker();
    assert.equal(tracker.shouldNotify("a", T0, 2000), true);
    assert.equal(tracker.shouldNotify("a", T0 + 1000, 2000), false);
    assert.equal(tracker.shouldNotify("a", T0 + 2000, 2000), true);
  });

  it("tracks agents independently", () => {
    const tracker = new LastNotifyTracker();
    assert.equal(tracker.shouldNotify("a", T0, 2000), true);
    assert.equal(tracker.shouldNotify("b", T0, 2000), true);
  });
});
