/**
 * The ports the adapter hands to every module but the compaction owner carry no compact member. The compact
 * capability is passed on its own, and reaches pi's compact through the idle scheduler's timer, a box choice or
 * /compact-once. The fake context's compact is a spy: the tests walk every port for the name, call every member, and
 * drive every handler and the profile and idle commands.
 */

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandPortOf, compactCapabilityOf, registerControlledCompactor, sessionPortOf, summarizerPortOf } from "../src/pi/extension.ts";
import { notifyPerson } from "../src/pi/diagnostic.ts";
import { createIdleCompactScheduler } from "../src/pi/idle-compact.ts";
import { compactEvent, fakePi, preparation } from "./compaction-fakes.ts";

const IDLE_MINUTES = 1;
const EVERY_HANDLER = ["session_before_compact", "session_compact", "session_compact_failed", "session_shutdown", "agent_end", "agent_start", "input", "agent_settled", "model_select"];

const SESSION_MEMBERS = ["chatModel", "choose", "customEntries", "cwd", "findModel", "getContextUsage", "hasPendingMessages", "hasUI", "isIdle", "isProjectTrusted", "mode", "model", "notify", "openWindow", "sessionId", "setStatus", "setWidget", "summarizer", "transcriptPath"];
const SUMMARIZER_MEMBERS = ["streamSimple", "thinkingLevel"];

const CHAT_MODEL = { provider: "chat", id: "chat-model", contextWindow: 32768, maxTokens: 4096, reasoning: false };

function fakeContext() {
  const compact = mock.fn();
  const notified = [];
  const statuses = [];
  const context = {
    cwd: "/work/project",
    mode: "tui",
    hasUI: true,
    thinkingLevel: "low",
    model: CHAT_MODEL,
    ui: {
      notify: (message, level) => { notified.push([message, level]); },
      setStatus: (key, text) => { statuses.push([key, text]); },
      setWidget: () => undefined,
      select: async () => undefined,
      custom: async () => undefined,
    },
    modelRegistry: {
      find: () => CHAT_MODEL,
      streamSimple: () => ({}),
    },
    sessionManager: { getBranch: () => [{ type: "custom", customType: "other" }, { type: "message" }], getSessionId: () => "session-1", getSessionFile: () => "/sessions/session-1.jsonl" },
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 300_000, contextWindow: 872_000, percent: null }),
    isProjectTrusted: () => true,
    compact,
  };
  return { context, compact, notified, statuses };
}

function reaching(root, name) {
  const found = [];
  const seen = new Set();
  const visit = (value, path) => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null || seen.has(value)) return;
    seen.add(value);
    for (let holder = value; holder !== null; holder = Object.getPrototypeOf(holder)) {
      for (const key of Reflect.ownKeys(holder)) {
        const here = `${path}.${String(key)}`;
        if (key === name) found.push(here);
        const descriptor = Object.getOwnPropertyDescriptor(holder, key);
        if (descriptor !== undefined && "value" in descriptor) visit(descriptor.value, here);
      }
    }
  };
  visit(root, "port");
  return found;
}

async function callEveryMember(port) {
  const called = [];
  const visit = async (holder, path) => {
    for (const [key, value] of Object.entries(holder)) {
      if (typeof value === "function") {
        await value("a", "b", "c");
        called.push(`${path}${key}`);
      } else if (typeof value === "object" && value !== null) {
        await visit(value, `${path}${key}.`);
      }
    }
  };
  await visit(port, "");
  return called;
}

test("the walk finds a compact member however it is held: own, inherited, nested or on a function", () => {
  const inherited = Object.create({ compact() { return 1; } });
  const onFunction = Object.assign(() => 1, { compact: 1 });
  assert.deepEqual(reaching({ compact: 1 }, "compact"), ["port.compact"]);
  assert.deepEqual(reaching(inherited, "compact"), ["port.compact"]);
  assert.deepEqual(reaching({ inner: { deeper: { compact: 1 } } }, "compact"), ["port.inner.deeper.compact"]);
  assert.deepEqual(reaching({ run: onFunction }, "compact"), ["port.run.compact"]);
  assert.deepEqual(reaching({ run: () => 1 }, "compact"), []);
});

test("the raw context carries compact and the ports built from it do not, own or inherited, at any depth", () => {
  const { context } = fakeContext();
  const pi = fakePi();
  assert.deepEqual(reaching(context, "compact"), ["port.compact"]);
  assert.deepEqual(reaching(sessionPortOf(context), "compact"), []);
  assert.deepEqual(reaching(summarizerPortOf(context), "compact"), []);
  assert.deepEqual(reaching(commandPortOf(context, pi.api), "compact"), []);
});

test("each port has exactly the members the compactor uses, so a new member is a visible change", () => {
  const { context } = fakeContext();
  const pi = fakePi();
  assert.deepEqual(Object.keys(sessionPortOf(context)).sort(), SESSION_MEMBERS);
  assert.deepEqual(Object.keys(sessionPortOf(context).summarizer).sort(), SUMMARIZER_MEMBERS);
  assert.deepEqual(Object.keys(summarizerPortOf(context)).sort(), SUMMARIZER_MEMBERS);
  assert.deepEqual(Object.keys(commandPortOf(context, pi.api)).sort(), [...SESSION_MEMBERS, "appendEntry"].sort());
});

test("calling every member of every port, nested ones included, never calls the context's compact", async () => {
  const { context, compact, notified, statuses } = fakeContext();
  const pi = fakePi();
  const session = await callEveryMember(sessionPortOf(context));
  const summarizer = await callEveryMember(summarizerPortOf(context));
  const command = await callEveryMember(commandPortOf(context, pi.api));
  assert.deepEqual(session.sort(), [...SESSION_MEMBERS.filter((name) => name !== "summarizer"), ...SUMMARIZER_MEMBERS.map((name) => `summarizer.${name}`)].sort());
  assert.deepEqual(summarizer.sort(), SUMMARIZER_MEMBERS);
  assert.deepEqual(command.sort(), [...session, "appendEntry"].sort());
  assert.equal(compact.mock.callCount(), 0);
  assert.equal(notified.length, 2);
  assert.equal(statuses.length, 2);
  assert.deepEqual(pi.entries, [{ customType: "a", data: "b" }]);
});

test("a port reads the context when a member is called, not when the port is built", () => {
  const { context } = fakeContext();
  const session = sessionPortOf(context);
  assert.equal(session.mode(), "tui");
  context.mode = "print";
  context.cwd = "/elsewhere";
  context.model = undefined;
  assert.equal(session.mode(), "print");
  assert.equal(session.cwd(), "/elsewhere");
  assert.equal(session.model(), undefined);
  assert.deepEqual(session.customEntries(), [{ type: "custom", customType: "other" }]);
});

test("the compact capability hands pi's compact the request it was given, and nothing else", () => {
  const { context, compact } = fakeContext();
  const request = { onComplete() { return undefined; }, onError() { return undefined; } };
  compactCapabilityOf(context)(request);
  assert.equal(compact.mock.callCount(), 1);
  assert.equal(compact.mock.calls[0].arguments.length, 1);
  assert.equal(compact.mock.calls[0].arguments[0], request);
});

async function emptyAgentDir() {
  return mkdtemp(join(tmpdir(), "psc-port-"));
}

test("handlers and the profile and idle commands never reach the context's compact", async (t) => {
  const agentDir = await emptyAgentDir();
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const { context, compact } = fakeContext();
  context.sessionManager = { getBranch: () => [], getSessionId: () => "session-1", getSessionFile: () => "/sessions/session-1.jsonl" };
  const pi = fakePi();
  registerControlledCompactor(pi.api, undefined, { agentDir });
  assert.deepEqual([...pi.handlers.keys()], EVERY_HANDLER);
  assert.deepEqual([...pi.commands.keys()], ["compact-profile", "compact-once", "compact-idle"]);

  assert.equal(await pi.handlers.get("session_before_compact")(compactEvent({ preparation: preparation({ messagesToSummarize: [], fileOps: { read: new Set(), written: new Set(), edited: new Set() } }) }), context), undefined);
  for (const name of EVERY_HANDLER.filter((handler) => handler !== "session_before_compact")) {
    context.mode = name === "agent_end" ? "print" : "tui";
    await pi.handlers.get(name)({ type: name, fromExtension: false, compactionEntry: {} }, context);
  }
  for (const args of ["", "reset", "native", "bad name", "unknown-profile"]) await pi.commands.get("compact-profile").handler(args, context);
  for (const args of ["bogus", "off 5"]) await pi.commands.get("compact-idle").handler(args, context);
  assert.deepEqual(pi.commands.get("compact-idle").getArgumentCompletions(" of"), [{ value: "off", label: "off", description: "Turn off for all chats" }]);
  assert.equal(compact.mock.callCount(), 0);
  assert.equal(pi.entries.length, 2);
});

test("the idle report reaches the user's UI, prints nothing without one, and survives a UI that throws", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const printed = [mock.method(console, "error", () => undefined), mock.method(console, "log", () => undefined)];
  t.after(() => printed.forEach((method) => method.mock.restore()));
  const reported = async (change) => {
    const { context, notified } = fakeContext();
    change(context);
    const scheduler = createIdleCompactScheduler({ resolve: async () => ({ afterIdleMinutes: IDLE_MINUTES, minContextTokens: 1 }), report: notifyPerson });
    await scheduler.schedule(sessionPortOf(context), compactCapabilityOf(context));
    mock.timers.tick(IDLE_MINUTES * 60_000);
    return notified;
  };
  assert.match((await reported(() => undefined))[0][0], /Compacting 300000 context tokens/);
  assert.deepEqual(await reported((context) => { context.hasUI = false; }), []);
  await reported((context) => { context.ui.notify = () => { throw new Error("stale ui"); }; });
  assert.deepEqual(printed.map((method) => method.mock.callCount()), [0, 0]);
});

function schedulerFixture(policy) {
  const { context, compact } = fakeContext();
  const reports = [];
  const scheduler = createIdleCompactScheduler({
    resolve: async () => policy,
    report: (_session, message, level) => { reports.push([message, level]); },
  });
  const schedule = () => scheduler.schedule(sessionPortOf(context), compactCapabilityOf(context));
  return { context, compact, reports, scheduler, schedule };
}

const POLICY = { afterIdleMinutes: IDLE_MINUTES, minContextTokens: 1 };
const ONE_IDLE_PERIOD = IDLE_MINUTES * 60_000;

test("the scheduler's timer reaches the context's compact with the request and nothing else", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { compact, reports, scheduler, schedule } = schedulerFixture(POLICY);
  await schedule();
  mock.timers.tick(ONE_IDLE_PERIOD - 1);
  assert.equal(compact.mock.callCount(), 0, "the timer has not fired yet");
  mock.timers.tick(1);
  assert.equal(compact.mock.callCount(), 1);
  const [request] = compact.mock.calls[0].arguments;
  assert.deepEqual(Object.keys(request).sort(), ["onComplete", "onError"]);
  assert.match(reports[0][0], /Compacting 300000 context tokens/);
  assert.equal(scheduler.consumeIdleTrigger(), true);
  assert.equal(scheduler.consumeIdleTrigger(), false);
  mock.timers.tick(ONE_IDLE_PERIOD * 5);
  assert.equal(compact.mock.callCount(), 1, "one schedule is one compaction");
});

test("the scheduler does not compact a busy, small or unmeasured session, or after cancel or a newer schedule", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const skips = {
    busy: (context) => { context.isIdle = () => false; },
    pending: (context) => { context.hasPendingMessages = () => true; },
    "no usage": (context) => { context.getContextUsage = () => undefined; },
    "unknown tokens": (context) => { context.getContextUsage = () => ({ tokens: null }); },
    "small context": (context) => { context.getContextUsage = () => ({ tokens: 0 }); },
  };
  for (const [name, change] of Object.entries(skips)) {
    const { context, compact, scheduler, schedule } = schedulerFixture(POLICY);
    change(context);
    await schedule();
    mock.timers.tick(ONE_IDLE_PERIOD);
    assert.equal(compact.mock.callCount(), 0, name);
    assert.equal(scheduler.consumeIdleTrigger(), false, name);
  }
  const cancelled = schedulerFixture(POLICY);
  await cancelled.schedule();
  cancelled.scheduler.cancel();
  mock.timers.tick(ONE_IDLE_PERIOD);
  assert.equal(cancelled.compact.mock.callCount(), 0, "cancel");
  const none = schedulerFixture(undefined);
  await none.schedule();
  mock.timers.tick(ONE_IDLE_PERIOD);
  assert.equal(none.compact.mock.callCount(), 0, "no policy");
  const printed = schedulerFixture(POLICY);
  printed.context.mode = "json";
  await printed.schedule();
  mock.timers.tick(ONE_IDLE_PERIOD);
  assert.equal(printed.compact.mock.callCount(), 0, "json run");
});

test("the scheduler reports a failed idle compaction, stays quiet on a cancellation, and survives a context that throws", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const failing = schedulerFixture(POLICY);
  await failing.schedule();
  mock.timers.tick(ONE_IDLE_PERIOD);
  failing.compact.mock.calls[0].arguments[0].onError(new Error("Compaction cancelled"));
  await failing.schedule();
  mock.timers.tick(ONE_IDLE_PERIOD);
  const [request] = failing.compact.mock.calls[1].arguments;
  request.onError(new Error("model unavailable"));
  assert.deepEqual(failing.reports.filter(([, level]) => level === "warning"), [["Idle compaction failed: model unavailable", "warning"]]);
  request.onComplete();
  assert.equal(failing.scheduler.consumeIdleTrigger(), false);

  const throwing = schedulerFixture(POLICY);
  throwing.compact.mock.mockImplementation(() => { throw new Error("stale context"); });
  await throwing.schedule();
  mock.timers.tick(ONE_IDLE_PERIOD);
  assert.equal(throwing.compact.mock.callCount(), 1);
  assert.equal(throwing.scheduler.consumeIdleTrigger(), false);
});
