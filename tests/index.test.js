import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { apply } from "../index.js";

const realNow = Date.now;
const realWarn = console.warn;
let now = 1_700_000_000_000;
let warnings = [];

beforeEach(() => {
  now = 1_700_000_000_000;
  warnings = [];
  Date.now = () => now;
  console.warn = (message) => warnings.push(String(message));
});

afterEach(() => {
  Date.now = realNow;
  console.warn = realWarn;
});

function makeCtx({
  session = { header: { cwd: "D:\\work" } },
  titleSnapshot = { title: "My session" },
  spawnImpl,
  omitOptionalServices = false,
  remoteHost = false,
  sessionsThrow = false,
} = {}) {
  const handlers = new Map();
  const disposed = [];
  const calls = [];
  const subprocess = {
    spawn(spec) {
      calls.push(spec);
      if (spawnImpl) return spawnImpl(spec);
      return { done: Promise.resolve({ exitCode: 0, signal: null }) };
    },
  };
  const sessions = {
    get() {
      if (sessionsThrow) throw new Error("store unavailable");
      return session;
    },
  };
  const sessionTitle = {
    get() {
      if (titleSnapshot instanceof Error) throw titleSnapshot;
      return titleSnapshot;
    },
  };
  const workingDirectory = {
    defaultDirectory: "D:\\default",
    get: () => "D:\\sessdir",
    host: () => (remoteHost ? { id: "remote", cwd: "C:\\remote" } : undefined),
  };
  const registry = { subprocess, sessions };
  if (!omitOptionalServices) {
    registry.sessionTitle = sessionTitle;
    registry.workingDirectory = workingDirectory;
  }
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => disposed.push(event);
    },
    get: (name) => registry[name],
    subprocess,
    sessions,
    sessionTitle: omitOptionalServices ? undefined : sessionTitle,
    workingDirectory: omitOptionalServices ? undefined : workingDirectory,
  };
  return { ctx, handlers, calls, disposed };
}

function specTexts(spec) {
  if (process.platform === "win32") return { title: spec.env.DSH_NOTIFY_TITLE, body: spec.env.DSH_NOTIFY_TEXT };
  if (process.platform === "darwin") return { title: spec.argv[2], body: spec.argv[2] };
  return { title: spec.argv[1], body: spec.argv[2] };
}

async function flushMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("apply wiring", () => {
  it("registers no listener when disabled", () => {
    const { ctx, handlers } = makeCtx();
    const dispose = apply(ctx, { enabled: false });
    assert.equal(typeof dispose, "function");
    assert.equal(handlers.size, 0);
  });

  it("toasts the session title and cwd, spawning in the session directory", async () => {
    const { ctx, handlers, calls } = makeCtx();
    apply(ctx, {});
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(calls.length, 1);
    const texts = specTexts(calls[0]);
    assert.match(texts.title, /My session/);
    assert.match(texts.body, /Finished in D:\\work/);
    assert.equal(calls[0].cwd, "D:\\sessdir");
  });

  it("ignores payloads without an agent id", async () => {
    const { ctx, handlers, calls } = makeCtx();
    apply(ctx, {});
    const handler = handlers.get("agent/turn-stopping");
    await handler({});
    await handler({ agent: {} });
    await handler(undefined);
    assert.equal(calls.length, 0);
  });

  it("dedups the same turn and enforces the cooldown across turns", async () => {
    const { ctx, handlers, calls } = makeCtx();
    apply(ctx, { cooldownMs: 2000 });
    const handler = handlers.get("agent/turn-stopping");
    await handler({ agent: { id: "s1" }, turn: 1 });
    await handler({ agent: { id: "s1" }, turn: 1 });
    assert.equal(calls.length, 1, "same-turn repeat suppressed");
    await handler({ agent: { id: "s1" }, turn: 2 });
    assert.equal(calls.length, 1, "cooldown suppresses next turn");
    now += 2000;
    await handler({ agent: { id: "s1" }, turn: 2 });
    assert.equal(calls.length, 2, "fires again after cooldown");
  });

  it("skips subagent-origin sessions by default, notifies when opted in", async () => {
    const subagentSession = { header: { cwd: "D:\\work", origin: "subagent" } };
    const quiet = makeCtx({ session: subagentSession });
    apply(quiet.ctx, {});
    await quiet.handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(quiet.calls.length, 0);

    const loud = makeCtx({ session: subagentSession });
    apply(loud.ctx, { notifySubagentTurns: true });
    await loud.handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(loud.calls.length, 1);
  });

  it("falls back to generic text when sessionTitle fails or is absent", async () => {
    const throwing = makeCtx({ titleSnapshot: new Error("title boom") });
    apply(throwing.ctx, {});
    await throwing.handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(throwing.calls.length, 1);
    assert.match(specTexts(throwing.calls[0]).title, /Turn complete/);

    const absent = makeCtx({ omitOptionalServices: true });
    apply(absent.ctx, {});
    await absent.handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(absent.calls.length, 1);
    assert.equal(absent.calls[0].cwd, process.cwd());
  });

  it("still notifies when the session store lookup throws", async () => {
    const { ctx, handlers, calls } = makeCtx({ sessionsThrow: true });
    apply(ctx, {});
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(calls.length, 1);
    assert.match(specTexts(calls[0]).title, /Turn complete/);
  });

  it("uses defaultDirectory when the session runs on a remote exec host", async () => {
    const { ctx, handlers, calls } = makeCtx({ remoteHost: true });
    apply(ctx, {});
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(calls[0].cwd, "D:\\default");
  });

  it("survives synchronous spawn failure, warns, and may retry the same turn", async () => {
    let attempts = 0;
    const { ctx, handlers, calls } = makeCtx({
      spawnImpl: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("powershell missing");
        return { done: Promise.resolve({ exitCode: 0, signal: null }) };
      },
    });
    apply(ctx, {});
    const handler = handlers.get("agent/turn-stopping");
    await handler({ agent: { id: "s1" }, turn: 1 });
    assert.ok(warnings.some((w) => w.includes("failed to show notification")), warnings.join("\n"));
    await handler({ agent: { id: "s1" }, turn: 1 });
    assert.equal(calls.length, 2, "failed spawn did not consume the dedup slot");
  });

  it("warns on abnormal async notifier exit without throwing", async () => {
    const { ctx, handlers } = makeCtx({
      spawnImpl: () => ({ done: Promise.resolve({ exitCode: 127, signal: null }) }),
    });
    apply(ctx, {});
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    await flushMicrotasks();
    assert.ok(warnings.some((w) => w.includes("exited abnormally")), warnings.join("\n"));
  });

  it("warns when the notifier promise rejects", async () => {
    const { ctx, handlers } = makeCtx({
      spawnImpl: () => ({ done: Promise.reject(new Error("spawn blew up")) }),
    });
    apply(ctx, {});
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    await flushMicrotasks();
    assert.ok(warnings.some((w) => w.includes("notifier failed")), warnings.join("\n"));
  });

  it("forgets dedup state on agent/disposed", async () => {
    const { ctx, handlers, calls } = makeCtx();
    apply(ctx, {});
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    handlers.get("agent/disposed")({ agent: { id: "s1" } });
    await handlers.get("agent/turn-stopping")({ agent: { id: "s1" }, turn: 1 });
    assert.equal(calls.length, 2);
  });

  it("returned disposer unregisters both listeners", async () => {
    const { ctx, handlers, disposed } = makeCtx();
    const dispose = apply(ctx, {});
    assert.ok(handlers.has("agent/turn-stopping"));
    assert.ok(handlers.has("agent/disposed"));
    dispose();
    assert.deepEqual(disposed.sort(), ["agent/disposed", "agent/turn-stopping"]);
  });
});
