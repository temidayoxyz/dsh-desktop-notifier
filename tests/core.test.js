import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BODY_MAX_LENGTH,
  FailureWarner,
  LastNotifyTracker,
  TITLE_MAX_LENGTH,
  appleScriptString,
  isSubagentOrigin,
  buildNotificationTexts,
  buildSpawnSpec,
  normalizeConfig,
  sanitizeText,
  windowsScript,
} from "../core.js";

describe("normalizeConfig", () => {
  it("applies defaults when config is missing", () => {
    assert.deepEqual(normalizeConfig(undefined), { enabled: true, cooldownMs: 2000, notifySubagentTurns: false });
    assert.deepEqual(normalizeConfig(null), { enabled: true, cooldownMs: 2000, notifySubagentTurns: false });
  });

  it("overrides individual values", () => {
    assert.deepEqual(normalizeConfig({ cooldownMs: 5000 }), { enabled: true, cooldownMs: 5000, notifySubagentTurns: false });
    assert.deepEqual(normalizeConfig({ enabled: false }), { enabled: false, cooldownMs: 2000, notifySubagentTurns: false });
  });

  it("defaults notifySubagentTurns to false and coerces opt-in", () => {
    assert.equal(normalizeConfig({}).notifySubagentTurns, false);
    assert.equal(normalizeConfig({ notifySubagentTurns: true }).notifySubagentTurns, true);
    assert.equal(normalizeConfig({ notifySubagentTurns: 1 }).notifySubagentTurns, true);
  });

  it("clamps cooldownMs into [0, 60000] and floors fractional values", () => {
    assert.equal(normalizeConfig({ cooldownMs: -500 }).cooldownMs, 0);
    assert.equal(normalizeConfig({ cooldownMs: 999_999 }).cooldownMs, 60_000);
    assert.equal(normalizeConfig({ cooldownMs: 2500.9 }).cooldownMs, 2500);
  });

  it("falls back to the default cooldown for non-finite values instead of disabling it", () => {
    // Regression: Number(x) || 0 turned invalid config into zero-cooldown spam.
    assert.equal(normalizeConfig({ cooldownMs: "abc" }).cooldownMs, 2000);
    assert.equal(normalizeConfig({ cooldownMs: Number.NaN }).cooldownMs, 2000);
    assert.equal(normalizeConfig({ cooldownMs: Infinity }).cooldownMs, 2000);
    assert.equal(normalizeConfig({ cooldownMs: "5000" }).cooldownMs, 5000);
  });

  it("coerces enabled explicitly", () => {
    assert.equal(normalizeConfig({ enabled: 0 }).enabled, false);
    assert.equal(normalizeConfig({ enabled: 1 }).enabled, true);
  });
});

describe("FailureWarner", () => {
  it("emits once per interval and throttles repeats", () => {
    const messages = [];
    let now = 1_700_000_000_000;
    const warner = new FailureWarner({ intervalMs: 60_000, warn: (m) => messages.push(m), now: () => now });
    assert.equal(warner.warnThrottled("first"), true);
    assert.equal(warner.warnThrottled("second"), false);
    now += 60_000;
    assert.equal(warner.warnThrottled("third"), true);
    assert.deepEqual(messages, ["first", "third"]);
  });

  it("survives a throwing warn sink", () => {
    const warner = new FailureWarner({
      warn: () => {
        throw new Error("sink broke");
      },
    });
    assert.equal(warner.warnThrottled("x"), true);
  });
});

describe("isSubagentOrigin", () => {
  it("matches only the subagent session origin", () => {
    assert.equal(isSubagentOrigin("subagent"), true);
    assert.equal(isSubagentOrigin("side"), false);
    assert.equal(isSubagentOrigin("rewind"), false);
    assert.equal(isSubagentOrigin(undefined), false);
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

  it("does not double-prefix an existing DSH: title", () => {
    assert.equal(buildNotificationTexts({ title: "DSH: Already" }).title, "DSH: Already");
    assert.equal(buildNotificationTexts({ title: "dsh: lower" }).title, "dsh: lower");
  });

  it("bounds title and body length", () => {
    const texts = buildNotificationTexts({ title: "x".repeat(500), cwd: "y".repeat(500) });
    assert.ok([...texts.title].length <= TITLE_MAX_LENGTH + "DSH: ".length);
    assert.ok([...texts.body].length <= BODY_MAX_LENGTH);
  });

  it("flattens newlines and control characters in title and cwd", () => {
    const texts = buildNotificationTexts({ title: "line1\nline2\u0007", cwd: "C:\\a\nb" });
    assert.equal(texts.title, "DSH: line1 line2");
    assert.equal(texts.body, "Finished in C:\\a b");
  });
});

describe("sanitizeText", () => {
  it("handles nullish and non-string input", () => {
    assert.equal(sanitizeText(null, 10), "");
    assert.equal(sanitizeText(undefined, 10), "");
    assert.equal(sanitizeText(42, 10), "42");
  });

  it("collapses whitespace and trims", () => {
    assert.equal(sanitizeText("  a \t\n  b  ", 10), "a b");
  });

  it("truncates by code point without splitting surrogates", () => {
    const out = sanitizeText("ab\u{1F600}cd", 3);
    assert.equal(out, "ab\u{1F600}");
    assert.equal([...out].length, 3);
  });
});

describe("appleScriptString", () => {
  it("escapes backslashes and quotes, keeps unicode literal", () => {
    assert.equal(appleScriptString('a "b" \\ c'), '"a \\"b\\" \\\\ c"');
    assert.equal(appleScriptString("café"), '"café"');
  });

  it("flattens control characters so the literal stays one line", () => {
    assert.equal(appleScriptString("a\nb"), '"a b"');
  });
});

describe("windowsScript", () => {
  it("disposes the NotifyIcon in finally and reads text from env only", () => {
    const script = windowsScript();
    assert.match(script, /\} finally \{ if \(\$n\) \{ \$n\.Dispose\(\) \} \}/);
    assert.match(script, /\$env:DSH_NOTIFY_TITLE/);
    assert.match(script, /\$env:DSH_NOTIFY_TEXT/);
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
    assert.deepEqual(spec.argv.slice(1, 5), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden"]);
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

  it("darwin: quotes and backslashes in text are escaped, not JSON-encoded", () => {
    const spec = buildSpawnSpec({
      platform: "darwin",
      title: 'DSH: say "hi" \\ now',
      body: "Done",
      cwd: "/w",
      env: {},
    });
    assert.ok(spec.argv[2].includes('with title "DSH: say \\"hi\\" \\\\ now"'));
    assert.ok(!spec.argv[2].includes("\\u"));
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

  it("dedups the same turn even after the cooldown has elapsed", () => {
    // turn-stopping can re-fire for one turn when another listener steers.
    const tracker = new LastNotifyTracker();
    assert.equal(tracker.check("a", 7, T0, 2000), true);
    tracker.record("a", 7, T0);
    assert.equal(tracker.check("a", 7, T0 + 60_000, 2000), false, "same turn");
    assert.equal(tracker.check("a", 8, T0 + 60_000, 2000), true, "next turn");
    assert.equal(tracker.check("a", 8, T0 + 1000, 2000), false, "still cooling down");
  });

  it("check() does not consume the slot; only record() does", () => {
    const tracker = new LastNotifyTracker();
    assert.equal(tracker.check("a", 1, T0, 2000), true);
    assert.equal(tracker.check("a", 1, T0, 2000), true, "failed spawn may retry");
    tracker.record("a", 1, T0);
    assert.equal(tracker.check("a", 1, T0, 2000), false);
  });

  it("falls back to cooldown-only dedup when turn is absent", () => {
    const tracker = new LastNotifyTracker();
    tracker.record("a", undefined, T0);
    assert.equal(tracker.check("a", undefined, T0 + 1000, 2000), false);
    assert.equal(tracker.check("a", undefined, T0 + 2000, 2000), true);
  });

  it("forget() releases an agent immediately", () => {
    const tracker = new LastNotifyTracker();
    tracker.record("a", 3, T0);
    tracker.forget("a");
    assert.equal(tracker.check("a", 3, T0, 2000), true);
  });

  it("bounds memory: retention pruning and maxEntries eviction", () => {
    const tracker = new LastNotifyTracker({ maxEntries: 2, retentionMs: 10_000 });
    tracker.record("a", 1, T0);
    tracker.record("b", 1, T0);
    tracker.record("c", 1, T0);
    assert.equal(tracker.size, 2);
    assert.equal(tracker.check("a", 2, T0, 0), true, "oldest evicted");
    tracker.record("d", 1, T0 + 20_000);
    assert.equal(tracker.check("b", 2, T0 + 20_000, 0), true, "stale entries pruned");
  });
});
