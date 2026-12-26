/**
 * The compactor as a user meets it through pi's hook and its slash commands: what it cancels, what it passes back
 * to pi, what it tells the user and what it writes to the user's configuration. The context, the pi extension API and
 * the summary adapter are fakes; the configuration files are real files in a temporary directory.
 */

import { setImmediate } from "node:timers/promises";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { SESSION_PROFILE_ENTRY } from "../src/core/session-profile.ts";
import { COMPACT_FAILURE_STATUS_KEY, COMPACT_STATUS_KEY } from "../src/core/status-labels.ts";
import { CompactInputBudgetError } from "../src/core/summary.ts";
import registerWithPiAgentDir, { registerControlledCompactor } from "../src/pi/extension.ts";
import { CONFIG_FILE_NAME } from "../src/store/config-files.ts";
import { abortedSignal, assistantResponse, compactEvent, fakeModel, fakePi, replyStream } from "./compaction-fakes.ts";

const UNAVAILABLE = "ghost/missing wrote no summary: it is not available";
const headline = (what) => `Not compacted: ${what}`;
const offered = (what, again = "Try again") => [
  `${headline(what)}\nYour chat is unchanged. Compacting once with ${CHAT} changes no setting.`,
  [again, `Compact once with ${CHAT}, this chat's own model`, "Not now"],
];
const switchModel = (what, again = `Try ${CHAT} again`) => [
  `${headline(what)}\nYour chat is unchanged. Switch this chat's model, then type /compact-once.`,
  [again, "Not now"],
];
const INVALID_PREFIX = "Compaction profile configuration is invalid: ";
const WAY_OUT = "Compaction was canceled. Fix the configuration, or type /compact-once to compact with this chat's model.";
const IDLE_USAGE = "Usage: /compact-idle [on [minutes]|off|status]";
const CHAT = "chat/chat-model";
const DEFAULT_IDLE = "on, after 60 min idle, at least 50000 context tokens";
const ONE_IDLE_PERIOD = 60_000;

const specified = (model, rest = {}) => ({ summarizer: { mode: "specified", models: [model], summaryRetries: 0, ...rest } });
const sameModel = (rest) => ({ summarizer: { mode: "same-model", summaryRetries: 0, ...rest } });
const native = { summarizer: { mode: "native" } };

const sessionEntry = (profile) => ({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile } });

async function fixture(t, { mode = "tui", projectTrusted = true, hasUI = mode === "tui" || mode === "rpc" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "psc-compactor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  const chat = fakeModel("chat", "chat-model");
  const alternate = fakeModel("other", "summarizer");
  const models = new Map([[CHAT, chat], ["other/summarizer", alternate]]);
  const notified = [];
  const statuses = [];
  const widgets = [];
  const boxes = [];
  const branch = [];
  const adapterRequests = [];
  const adapter = {
    behavior: async (request) => ({
      summary: "adapter summary",
      firstKeptEntryId: request.event.preparation.firstKeptEntryId,
      tokensBefore: request.event.preparation.tokensBefore,
      details: {},
    }),
    summarize(request) {
      adapterRequests.push(request);
      return this.behavior(request);
    },
  };
  const context = {
    cwd,
    mode,
    hasUI,
    thinkingLevel: "off",
    model: chat,
    ui: {
      notify: (message, level) => { notified.push([message, level]); },
      setStatus: (key, text) => { statuses.push([key, text]); },
      setWidget: (key, lines) => { widgets.push([key, lines]); },
      select: async (title, options) => { boxes.push([title, options]); return undefined; },
    },
    modelRegistry: {
      find: (provider, id) => models.get(`${provider}/${id}`),
      streamSimple: () => replyStream(async () => assistantResponse("registry stream")),
    },
    sessionManager: { getBranch: () => branch, getSessionId: () => "session-1", getSessionFile: () => join(root, "session-1.jsonl") },
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 300_000, contextWindow: 872_000, percent: null }),
    isProjectTrusted: () => projectTrusted,
    compact: mock.fn(),
  };
  const pi = fakePi();
  registerControlledCompactor(pi.api, adapter, { agentDir });
  // pi reports every canceled compaction straight back as a failed one, with no error message of its own.
  const compactWith = async (overrides = {}) => {
    const event = compactEvent(overrides);
    const result = await pi.handlers.get("session_before_compact")(event, context);
    if (result?.cancel) await failed(undefined, false, event.reason);
    await setImmediate();
    return result;
  };
  const run = (command, args) => pi.commands.get(command).handler(args, context);
  const persisted = async (event) => {
    await pi.handlers.get("session_compact")({ type: "session_compact", ...event }, context);
  };
  const saved = (result) => persisted({ fromExtension: result !== undefined, compactionEntry: { details: result?.compaction.details } });
  const failed = async (errorMessage, fromExtension = false, reason = "manual") => {
    await pi.handlers.get("session_compact_failed")({ type: "session_compact_failed", reason, errorMessage, fromExtension }, context);
    await setImmediate();
  };
  return { root, cwd, agentDir, chat, alternate, context, notified, statuses, widgets, boxes, branch, adapter, adapterRequests, pi, compactWith, run, persisted, saved, failed };
}

const userFile = (fx) => join(fx.agentDir, CONFIG_FILE_NAME);
const projectFile = (fx) => join(fx.cwd, ".pi", CONFIG_FILE_NAME);

async function writeUser(fx, config) {
  await mkdir(fx.agentDir, { recursive: true });
  await writeFile(userFile(fx), typeof config === "string" ? config : JSON.stringify(config), "utf8");
}

async function writeProject(fx, config) {
  await mkdir(join(fx.cwd, ".pi"), { recursive: true });
  await writeFile(join(fx.cwd, ".pi", "settings.json"), "{}", "utf8");
  await writeFile(projectFile(fx), JSON.stringify(config), "utf8");
}

test("a configuration that cannot be read cancels compaction and tells the user why and how to get out", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, "{invalid");
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  assert.deepEqual(fx.notified, [[`${INVALID_PREFIX}${userFile(fx)} is not valid JSON (line 1, column 2). ${WAY_OUT}`, "error"]]);
  assert.equal(fx.adapterRequests.length, 0);
  assert.deepEqual(fx.boxes, [offered("the compactor settings are invalid")]);
  assert.ok(fx.statuses.every(([key]) => key === COMPACT_FAILURE_STATUS_KEY), "no summarizer ran, so only the failure line is set");
});

test("an unreadable configuration file is reported by what the system said, and a bad layer of a readable one by its path", async (t) => {
  const directory = await fixture(t);
  await mkdir(userFile(directory), { recursive: true });
  assert.deepEqual(await directory.compactWith(), { cancel: true });
  assert.match(directory.notified[0][0], /^Compaction profile configuration is invalid: EISDIR: illegal operation on a directory, read\. Compaction was canceled\./);

  const shape = await fixture(t);
  await writeProject(shape, { version: 2, default: sameModel({ failurePolicy: "retry" }) });
  assert.deepEqual(await shape.compactWith(), { cancel: true });
  assert.equal(shape.notified[0][0], `${INVALID_PREFIX}${projectFile(shape)}.default.summarizer.failurePolicy must be one of "fail", "native". ${WAY_OUT}`);
});

test("the reason is trimmed and loses a closing period, and an error with no words is called unknown", async (t) => {
  const reasonFor = async (thrown) => {
    const fx = await fixture(t);
    fx.context.sessionManager.getBranch = () => { throw thrown; };
    assert.deepEqual(await fx.compactWith(), { cancel: true });
    return fx.notified[0][0];
  };
  assert.equal(await reasonFor(new Error("  Disk is full.  ")), `${INVALID_PREFIX}Disk is full. ${WAY_OUT}`);
  assert.equal(await reasonFor(new Error("   ")), `${INVALID_PREFIX}unknown configuration error. ${WAY_OUT}`);
  assert.equal(await reasonFor("not an error object"), `${INVALID_PREFIX}unknown configuration error. ${WAY_OUT}`);
});

test("a compaction the user already cancelled is not blamed on the configuration", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, "{invalid");
  assert.deepEqual(await fx.compactWith({ signal: abortedSignal() }), { cancel: true });
  assert.deepEqual(fx.notified, []);
});

test("a session set to native passes compaction to pi even when the configuration is broken", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, "{invalid");
  fx.branch.push(sessionEntry("native"));
  assert.equal(await fx.compactWith(), undefined);
  assert.deepEqual(fx.notified, []);
  assert.equal(fx.adapterRequests.length, 0);
});

test("a profile that only sets thinking, or says native, leaves compaction to pi", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ thinkingLevel: "high", failurePolicy: "native" }) });
  assert.equal(await fx.compactWith(), undefined);
  await writeUser(fx, { version: 2, default: native });
  assert.equal(await fx.compactWith(), undefined);
  assert.equal(fx.adapterRequests.length, 0);
  assert.deepEqual(fx.statuses, []);
});

test("a file written for an older release cancels compaction and says how to rewrite it, instead of being read as the current shape", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { default: { model: "other/summarizer", idleCompact: { afterIdleMinutes: 5 } } });
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  assert.equal(fx.notified.length, 1);
  assert.ok(
    fx.notified[0][0].startsWith(`${INVALID_PREFIX}${userFile(fx)} has no "version" key: config version 2 changed the shape of this file and nothing is migrated`),
    fx.notified[0][0],
  );
  assert.equal(fx.adapterRequests.length, 0);
  await fx.pi.handlers.get("agent_end")({ type: "agent_end" }, fx.context);
  assert.equal(fx.context.compact.mock.callCount(), 0);
});

test("the session's own overrides in the user file apply to the session pi names, and to no other", async (t) => {
  const fx = await fixture(t);
  const enrolled = { overrides: sameModel({ prompt: "summarize {{conversation}}" }) };
  await writeUser(fx, { version: 2, sessions: { "session-1": enrolled, "session-2": { ...enrolled, overrides: specified("ghost/missing") } } });
  await fx.compactWith();
  assert.equal(fx.adapterRequests.length, 1, "this session's override sets a replacement prompt");
  assert.equal(fx.adapterRequests[0].summarizer.prompt, "summarize {{conversation}}");
  assert.equal(fx.adapterRequests[0].model, fx.chat);
  fx.context.sessionManager.getSessionId = () => "session-3";
  assert.equal(await fx.compactWith(), undefined, "a session the file does not name keeps pi's compaction");
  assert.equal(fx.adapterRequests.length, 1);
});

test("a session profile that is no longer configured cancels compaction and names the way out", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: specified("other/summarizer") });
  fx.branch.push(sessionEntry("gone"));
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  assert.equal(
    fx.notified[0][0],
    `${INVALID_PREFIX}This session selected compaction profile "gone", which is no longer configured. Run /compact-profile reset or choose another profile. ${WAY_OUT}`,
  );
  assert.equal(fx.adapterRequests.length, 0);
});

test("a configured model that is not available cancels compaction, says why, and keeps saying so until a compaction succeeds", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: specified("ghost/missing") });
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  assert.deepEqual(fx.boxes, [offered("missing is not in your model list", "Try missing again")]);
  assert.deepEqual(fx.notified, [], "the box says it, so nothing else does");
  assert.equal(fx.adapterRequests.length, 0);
  const note = ["Not compacted: missing is not in your model list.", `To compact now with ${CHAT}: /compact-once`, "To try again: /compact"];
  assert.deepEqual(fx.widgets.at(-1), ["Compaction", note]);

  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  const result = await fx.compactWith();
  assert.deepEqual(fx.statuses.filter(([key]) => key === COMPACT_FAILURE_STATUS_KEY).at(-1), [COMPACT_FAILURE_STATUS_KEY, "Not compacted: type /compact-once"], "a run that has not been saved clears nothing");
  await fx.saved(result);
  assert.deepEqual(fx.statuses.at(-1), [COMPACT_FAILURE_STATUS_KEY, undefined]);
  assert.deepEqual(fx.widgets.slice(-2), [["Compaction", undefined], [COMPACT_STATUS_KEY, [`Compaction summary written by ${CHAT}.`]]]);
});

test("with failurePolicy native a failed configured compaction hands over to pi, and the one notice says who wrote it and why", async (t) => {
  const fx = await fixture(t, { mode: "rpc" });
  await writeUser(fx, { version: 2, default: specified("ghost/missing", { failurePolicy: "native" }) });
  assert.equal(await fx.compactWith(), undefined);
  assert.deepEqual(fx.notified, [], "nothing is said until the outcome is known");
  await fx.saved();
  assert.deepEqual(fx.notified, [[`Compaction summary written by ${CHAT}, the chat model (Pi's own summary), because ${UNAVAILABLE}.`, "warning"]]);
  assert.deepEqual(await fx.compactWith({ signal: abortedSignal() }), { cancel: true });
  await fx.failed(undefined);
  assert.equal(fx.notified.length, 1, "a cancelled compaction says nothing more");
});

test("when pi's own summary fails the chat model is named as the one that failed, and a cancelled run says nothing", async (t) => {
  const fx = await fixture(t);
  await fx.compactWith();
  await fx.failed(undefined);
  await fx.failed("Compaction failed: never announced by this run");
  assert.deepEqual([fx.notified, fx.boxes, fx.statuses], [[], [], []]);

  await fx.compactWith();
  await fx.failed("Compaction failed: provider exploded: secret-token");
  assert.deepEqual(fx.boxes, [switchModel(`${CHAT} answered with an error`)]);
  assert.deepEqual(fx.notified, []);
  assert.equal(JSON.stringify([fx.boxes, fx.widgets, fx.statuses]).includes("secret-token"), false);
  assert.deepEqual(fx.widgets.at(-1), ["Compaction", [`Not compacted: ${CHAT} answered with an error.`, "Switch this chat's model, then type /compact-once."]]);
  assert.deepEqual(fx.statuses.at(-1), [COMPACT_FAILURE_STATUS_KEY, "Not compacted: switch chat model"]);
});

test("a compaction no run of ours announced still gets one notice naming its writer", async (t) => {
  const fx = await fixture(t, { mode: "rpc" });
  await fx.saved();
  await fx.persisted({ fromExtension: true, compactionEntry: {} });
  assert.deepEqual(fx.notified, [
    [`Compaction summary written by ${CHAT}, the chat model (Pi's own summary).`, "info"],
    ["Compaction summary written by another extension.", "info"],
  ]);
});

test("a replacement prompt with no model and no chat model to fall back on cancels compaction before the adapter", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  fx.context.model = undefined;
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  assert.deepEqual(fx.boxes, [["Not compacted: the summary model answered with an error\nYour chat is unchanged.", ["Try again", "Not now"]]]);
  assert.equal(fx.adapterRequests.length, 0);

  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}", failurePolicy: "native" }) });
  assert.equal(await fx.compactWith(), undefined);
  await fx.saved();
  assert.match(fx.widgets.at(-1)[1][0], /because the request to an unknown model failed\.$/);
});

test("a replacement prompt reaches the adapter with the chosen model, and the status names it by why compaction runs", async (t) => {
  const fx = await fixture(t);
  const summarizer = { mode: "specified", models: ["other/summarizer"], prompt: "summarize {{conversation}}", thinkingLevel: "low" };
  await writeUser(fx, { version: 2, default: { summarizer } });
  const event = compactEvent({ reason: "threshold" });
  const result = await fx.pi.handlers.get("session_before_compact")(event, fx.context);
  assert.equal(result.compaction.firstKeptEntryId, "keep-1");
  assert.equal(result.compaction.tokensBefore, 128);
  assert.deepEqual(result.compaction.details, { writtenBy: "other/summarizer" });
  assert.match(result.compaction.summary, /^adapter summary\n\n<context-recovery>\n[\s\S]*\nSummary written by other\/summarizer\.\n<\/context-recovery>$/);
  assert.ok(result.compaction.summary.includes(join(fx.root, "session-1.jsonl")), "the section names the transcript");
  assert.deepEqual(fx.statuses, [[COMPACT_STATUS_KEY, "Auto compact (summarizer)"]]);
  assert.equal(fx.adapterRequests.length, 1);
  const [request] = fx.adapterRequests;
  assert.equal(request.event, event);
  assert.equal(request.model, fx.alternate);
  assert.deepEqual(request.summarizer, summarizer);
  assert.deepEqual(Object.keys(request.session).sort(), ["streamSimple", "thinkingLevel"]);
  await fx.saved(result);
  assert.deepEqual(fx.statuses.at(-1), [COMPACT_STATUS_KEY, undefined], "pi saving the result clears the status");

  await fx.compactWith({ reason: "overflow" });
  await fx.compactWith({ reason: "manual" });
  assert.deepEqual(fx.statuses.map(([, text]) => text), ["Auto compact (summarizer)", undefined, "Auto compact (summarizer)", "Manual compact (summarizer)"]);
});

test("a replacement prompt without a model of its own runs on the chat model and the status names that model", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  await fx.compactWith();
  assert.equal(fx.adapterRequests[0].model, fx.chat);
  assert.deepEqual(fx.statuses, [[COMPACT_STATUS_KEY, "Manual compact (chat-model)"]]);
});

test("a result that is empty or moves pi's boundary is refused, and one that keeps it is passed on", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  const base = { summary: "ok", firstKeptEntryId: "keep-1", tokensBefore: 128 };
  const outcomes = [];
  const onlyRecovery = { summary: "<context-recovery>\nnothing else\n</context-recovery>" };
  for (const changed of [{ summary: " \n " }, onlyRecovery, { firstKeptEntryId: "keep-2" }, { tokensBefore: 129 }, {}]) {
    fx.adapter.behavior = async () => ({ ...base, ...changed });
    outcomes.push(await fx.compactWith());
  }
  assert.deepEqual(outcomes.slice(0, 4), [{ cancel: true }, { cancel: true }, { cancel: true }, { cancel: true }]);
  assert.ok(outcomes[4].compaction.summary.startsWith("ok\n\n"));
  const failure = switchModel(`${CHAT} answered with an error`);
  const empty = switchModel(`${CHAT}'s reply was cut off or empty`);
  assert.deepEqual(fx.boxes, [empty, empty, failure, failure]);
});

test("an adapter that throws cancels with a message that fits the failure, and says nothing once compaction is cancelled", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  fx.adapter.behavior = async () => { throw new CompactInputBudgetError("Compact replacement request is 9 characters; model input budget is 1"); };
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  fx.adapter.behavior = async () => { throw new Error("provider exploded: secret-token"); };
  assert.deepEqual(await fx.compactWith(), { cancel: true });
  assert.deepEqual(fx.boxes, [switchModel(`this chat is too large for ${CHAT}`), switchModel(`${CHAT} answered with an error`)]);
  assert.equal(JSON.stringify(fx.boxes).includes("secret-token"), false, "provider detail never reaches the user");
  assert.deepEqual(await fx.compactWith({ signal: abortedSignal() }), { cancel: true });
  assert.equal(fx.boxes.length, 2);

  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}", failurePolicy: "native" }) });
  assert.equal(await fx.compactWith(), undefined);
  await fx.saved();
  assert.match(fx.widgets.at(-1)[1][0], /because the request to chat\/chat-model failed\.$/);
  assert.equal(fx.notified.some(([message]) => message.includes("secret-token")), false);
});

test("without a UI neither a refusal nor a finished compaction prints or draws anything", async (t) => {
  const printed = [mock.method(console, "error", () => undefined), mock.method(console, "log", () => undefined)];
  t.after(() => printed.forEach((method) => method.mock.restore()));
  for (const mode of ["print", "json"]) {
    const fx = await fixture(t, { mode });
    await writeUser(fx, { version: 2, default: specified("ghost/missing") });
    assert.deepEqual(await fx.compactWith(), { cancel: true });
    await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    await fx.saved(await fx.compactWith());
    assert.deepEqual([fx.notified, fx.statuses], [[], []], mode);
  }
  assert.deepEqual(printed.map((method) => method.mock.callCount()), [0, 0]);
});

// Pi's terminal UI redraws the chat after a compaction, so there the notice is a widget that stays until it is stale.
test("in the terminal UI the writer line stays until the next message, the next compaction or shutdown", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  const line = [COMPACT_STATUS_KEY, [`Compaction summary written by ${CHAT}.`]];
  const cleared = [COMPACT_STATUS_KEY, undefined];
  const compactAndSave = async () => fx.saved(await fx.compactWith());

  await compactAndSave();
  await fx.pi.handlers.get("input")({ type: "input" }, fx.context);
  await fx.pi.handlers.get("input")({ type: "input" }, fx.context);
  await compactAndSave();
  await compactAndSave();
  await fx.pi.handlers.get("session_shutdown")({ type: "session_shutdown" }, fx.context);
  assert.deepEqual(fx.widgets, [line, cleared, line, cleared, line, cleared]);
  assert.deepEqual(fx.notified, []);
});

test("a status line that cannot be drawn does not stop a compaction", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
  fx.context.ui.setStatus = () => { throw new Error("terminal gone"); };
  fx.context.ui.setWidget = () => { throw new Error("terminal gone"); };
  const result = await fx.compactWith();
  assert.ok(result.compaction.summary.startsWith("adapter summary"));
  await fx.saved(result);
});

test("the status of a compaction the idle timer started is labelled idle, and only that one", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: { ...sameModel({ prompt: "summarize {{conversation}}" }), idle: { afterIdleMinutes: 1, minContextTokens: 1 } } });
  await fx.pi.handlers.get("agent_end")({ type: "agent_end" }, fx.context);
  mock.timers.tick(ONE_IDLE_PERIOD);
  assert.equal(fx.context.compact.mock.callCount(), 1);
  assert.deepEqual(fx.notified, [["Idle for 1 min; the prompt cache is likely cold. Compacting 300000 context tokens before the next turn.", "info"]]);
  await fx.compactWith();
  await fx.compactWith();
  assert.deepEqual(fx.statuses.map(([, text]) => text), ["Idle compact (chat-model)", "Manual compact (chat-model)"]);
});

test("no idle compaction is scheduled when the configuration cannot be read or the session is native", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const broken = await fixture(t);
  await writeUser(broken, "{invalid");
  await broken.pi.handlers.get("agent_end")({ type: "agent_end" }, broken.context);
  mock.timers.tick(ONE_IDLE_PERIOD * 100);
  assert.equal(broken.context.compact.mock.callCount(), 0);
  assert.deepEqual(broken.notified, []);

  const native = await fixture(t);
  await writeUser(native, { version: 2, default: { idle: { afterIdleMinutes: 1, minContextTokens: 1 } } });
  native.branch.push(sessionEntry("native"));
  await native.pi.handlers.get("agent_end")({ type: "agent_end" }, native.context);
  mock.timers.tick(ONE_IDLE_PERIOD * 100);
  assert.equal(native.context.compact.mock.callCount(), 0);
});

test("/compact-profile with nothing to say explains itself, and reset and native write one entry each", async (t) => {
  const fx = await fixture(t);
  await fx.run("compact-profile", "  ");
  await fx.run("compact-profile", "reset");
  await fx.run("compact-profile", " native ");
  assert.deepEqual(fx.notified, [
    ["Usage: /compact-profile <native|profile-name|reset>", "info"],
    ["Compaction profile override cleared; inherited settings apply.", "info"],
    ["This session's compaction now uses Pi's native behavior.", "info"],
  ]);
  assert.deepEqual(fx.pi.entries, [
    { customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: null } },
    { customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: "native" } },
  ]);
});

test("/compact-profile only accepts a name that a configured profile has, from the project or the user file", async (t) => {
  const fx = await fixture(t);
  await writeProject(fx, { version: 2, profiles: { fast: specified("other/summarizer") } });
  await writeUser(fx, { version: 2, profiles: { slow: sameModel({ prompt: "summarize {{conversation}}" }) } });
  await fx.run("compact-profile", "fast");
  await fx.run("compact-profile", "slow");
  await fx.run("compact-profile", "gone");
  await fx.run("compact-profile", "has space");
  await fx.run("compact-profile", "-leading");
  assert.deepEqual(fx.notified, [
    ["Compaction profile set for this session: fast", "info"],
    ["Compaction profile set for this session: slow", "info"],
    ['Could not set compaction profile: Unknown compaction profile "gone"', "error"],
    ["Profile names may contain letters, digits, dot, underscore, and hyphen.", "error"],
    ["Profile names may contain letters, digits, dot, underscore, and hyphen.", "error"],
  ]);
  assert.deepEqual(fx.pi.entries.map((entry) => entry.data), [{ version: 1, profile: "fast" }, { version: 1, profile: "slow" }]);
});

test("/compact-profile does not use a project's profile when the project is not trusted, and reports a broken file", async (t) => {
  const untrusted = await fixture(t, { projectTrusted: false });
  await writeProject(untrusted, { version: 2, profiles: { fast: specified("other/summarizer") } });
  await untrusted.run("compact-profile", "fast");
  assert.deepEqual(untrusted.notified, [["Could not set compaction profile: Unknown compaction profile \"fast\"", "error"]]);

  const broken = await fixture(t);
  await writeUser(broken, "{invalid");
  await broken.run("compact-profile", "fast");
  assert.deepEqual(broken.notified, [[`Could not set compaction profile: ${userFile(broken)} is not valid JSON (line 1, column 2)`, "error"]]);
  assert.deepEqual(broken.pi.entries, []);
});

test("/compact-idle status says what is on for all chats and for this session, and which layer decided", async (t) => {
  const fx = await fixture(t);
  await fx.run("compact-idle", "");
  assert.deepEqual(fx.notified.at(-1), ["Idle compaction for all chats: off.\nThis session (chat/chat-model): off.", "info"]);

  await writeUser(fx, {
    version: 2,
    default: { idle: { afterIdleMinutes: 20 } },
    profiles: { quick: { idle: { afterIdleMinutes: 2, minContextTokens: 7 } } },
  });
  await fx.run("compact-idle", "status");
  assert.deepEqual(fx.notified.at(-1), [
    "Idle compaction for all chats: on, after 20 min idle, at least 50000 context tokens.\nThis session (chat/chat-model): on, after 20 min idle, at least 50000 context tokens.",
    "info",
  ]);

  fx.branch.push(sessionEntry("quick"));
  await fx.run("compact-idle", "status");
  assert.equal(fx.notified.at(-1)[0].split("\n")[1], "This session (chat/chat-model): on, after 2 min idle, at least 7 context tokens, set by session profile quick.");

  fx.branch.push(sessionEntry("native"));
  await fx.run("compact-idle", "status");
  assert.equal(fx.notified.at(-1)[0].split("\n")[1], "This session (chat/chat-model): off, set by session profile native.");

  fx.branch.length = 0;
  await writeProject(fx, { version: 2, models: { [CHAT]: { idle: { enabled: false } } } });
  await fx.run("compact-idle", "status");
  assert.equal(fx.notified.at(-1)[0].split("\n")[1], "This session (chat/chat-model): off, set by project models.chat/chat-model.");

  fx.context.model = undefined;
  await fx.run("compact-idle", "status");
  assert.equal(fx.notified.at(-1)[0].split("\n")[1], "This session (no model): on, after 20 min idle, at least 50000 context tokens.");
});

test("/compact-idle status reports an unknown session profile instead of guessing, and a native summarizer does not switch idle off", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: { ...native, idle: { afterIdleMinutes: 20 } } });
  await fx.run("compact-idle", "status");
  assert.equal(fx.notified.at(-1)[0].split("\n")[1], "This session (chat/chat-model): on, after 20 min idle, at least 50000 context tokens.");

  await writeProject(fx, { version: 2, models: { [CHAT]: native } });
  await fx.run("compact-idle", "status");
  assert.equal(fx.notified.at(-1)[0].split("\n")[1], "This session (chat/chat-model): on, after 20 min idle, at least 50000 context tokens.", "a native layer above is not a source");

  fx.branch.push(sessionEntry("gone"));
  await fx.run("compact-idle", "status");
  assert.deepEqual(fx.notified.at(-1), ['Could not read idle compaction: Unknown compaction profile "gone"', "error"]);
});

test("/compact-idle on and off write only the global default, create the file private, and say it applies next turn", async (t) => {
  const fx = await fixture(t);
  await fx.run("compact-idle", "on 5");
  assert.deepEqual(JSON.parse(await readFile(userFile(fx), "utf8")), { version: 2, default: { idle: { enabled: true, afterIdleMinutes: 5 } } });
  assert.equal(await readFile(userFile(fx), "utf8"), `${JSON.stringify({ version: 2, default: { idle: { enabled: true, afterIdleMinutes: 5 } } }, null, 2)}\n`);
  assert.equal((await stat(userFile(fx))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(fx.agentDir), [CONFIG_FILE_NAME], "no temporary file is left behind");
  assert.deepEqual(fx.notified.at(-1), [
    "Idle compaction for all chats: on, after 5 min idle, at least 50000 context tokens.\nThis session (chat/chat-model): on, after 5 min idle, at least 50000 context tokens.\nIt applies from the end of the next turn.",
    "info",
  ]);

  await fx.run("compact-idle", "off");
  assert.deepEqual(JSON.parse(await readFile(userFile(fx), "utf8")), { version: 2, default: { idle: { enabled: false, afterIdleMinutes: 5 } } });
  assert.equal(fx.notified.at(-1)[0], "Idle compaction for all chats: off.\nThis session (chat/chat-model): off.\nIt applies from the end of the next turn.");

  await fx.run("compact-idle", "on 1.5");
  await fx.run("compact-idle", "on");
  assert.deepEqual(JSON.parse(await readFile(userFile(fx), "utf8")).default.idle, { enabled: true, afterIdleMinutes: 1.5 });
  assert.match(fx.notified.at(-1)[0], /^Idle compaction for all chats: on, after 1\.5 min idle,/);
});

test("/compact-idle keeps every other setting and the permissions of a file that already exists", async (t) => {
  const fx = await fixture(t);
  const existing = {
    version: 2,
    models: { [CHAT]: specified("other/summarizer") },
    profiles: { fast: sameModel({ prompt: "summarize {{conversation}}" }) },
    default: { ...specified("other/summarizer"), idle: { minContextTokens: 9 } },
  };
  await writeUser(fx, existing);
  await chmod(userFile(fx), 0o640);
  await fx.run("compact-idle", "on 7");
  const written = JSON.parse(await readFile(userFile(fx), "utf8"));
  assert.deepEqual(written, { ...existing, default: { ...specified("other/summarizer"), idle: { minContextTokens: 9, enabled: true, afterIdleMinutes: 7 } } });
  assert.equal((await stat(userFile(fx))).mode & 0o777, 0o640);

  const bare = await fixture(t);
  await writeUser(bare, { version: 2, default: specified("other/summarizer") });
  await bare.run("compact-idle", "off");
  assert.deepEqual(JSON.parse(await readFile(userFile(bare), "utf8")), { version: 2, default: { ...specified("other/summarizer"), idle: { enabled: false } } });
});

test("/compact-idle refuses a bad argument without touching the file, and names the usage or the bad minutes", async (t) => {
  const fx = await fixture(t);
  for (const args of ["on 5 6", "off 5", "status now", "bogus", "ON", "bogus 5"]) await fx.run("compact-idle", args);
  assert.deepEqual(fx.notified, Array.from({ length: 6 }, () => [IDLE_USAGE, "error"]));
  fx.notified.length = 0;
  for (const args of ["on abc", "on 0", "on 0.5", "on 1441", "on -3", "on Infinity"]) await fx.run("compact-idle", args);
  assert.deepEqual(fx.notified, Array.from({ length: 6 }, () => ["Idle minutes must be a number from 1 to 1440.", "error"]));
  await assert.rejects(readFile(userFile(fx), "utf8"), { code: "ENOENT" });
});

test("/compact-idle never overwrites a file it cannot read, and reports it as it would any other failure", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, "{invalid");
  await fx.run("compact-idle", "on 5");
  await fx.run("compact-idle", "status");
  const reason = `${userFile(fx)} is not valid JSON (line 1, column 2)`;
  assert.deepEqual(fx.notified, [[`Could not change idle compaction: ${reason}`, "error"], [`Could not read idle compaction: ${reason}`, "error"]]);
  assert.equal(await readFile(userFile(fx), "utf8"), "{invalid");
  assert.deepEqual(await readdir(fx.agentDir), [CONFIG_FILE_NAME]);

  const invalidSetting = await fixture(t);
  await writeUser(invalidSetting, { version: 2, default: { idle: { afterIdleMinutes: 0 } } });
  await invalidSetting.run("compact-idle", "off");
  assert.equal(invalidSetting.notified[0][0], `Could not change idle compaction: ${userFile(invalidSetting)}.default.idle.afterIdleMinutes must be >= 1`);
  assert.deepEqual(JSON.parse(await readFile(userFile(invalidSetting), "utf8")), { version: 2, default: { idle: { afterIdleMinutes: 0 } } });
});

test("/compact-idle completes the three words by their prefix", async (t) => {
  const fx = await fixture(t);
  const complete = fx.pi.commands.get("compact-idle").getArgumentCompletions;
  assert.deepEqual(complete("").map((item) => item.value), ["on", "off", "status"]);
  assert.deepEqual(complete("o").map((item) => item.value), ["on", "off"]);
  assert.deepEqual(complete(" st ").map((item) => item.value), ["status"]);
  assert.deepEqual(complete("x"), []);
});

test("the extension's entry point reads the configuration from pi's agent directory", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "psc-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  assert.equal(getAgentDir(), dir, "the variable this test sets is the one pi reads");
  await writeFile(join(dir, CONFIG_FILE_NAME), JSON.stringify({ version: 2, default: { idle: { enabled: true } } }), "utf8");

  const fx = await fixture(t);
  const pi = fakePi();
  registerWithPiAgentDir(pi.api);
  assert.deepEqual([...pi.commands.keys()], ["compact-profile", "compact-once", "compact-idle"]);
  await pi.commands.get("compact-idle").handler("status", fx.context);
  assert.deepEqual(fx.notified, [[`Idle compaction for all chats: ${DEFAULT_IDLE}.\nThis session (chat/chat-model): ${DEFAULT_IDLE}.`, "info"]]);
});

const REPLACEMENT = sameModel({ prompt: "summarize {{conversation}}" });
const OTHER = fakeModel("later", "model");
const summaryOf = (text, details = {}) => async (request) => ({
  summary: text,
  firstKeptEntryId: request.event.preparation.firstKeptEntryId,
  tokensBefore: request.event.preparation.tokensBefore,
  details,
});

test("the notice and the failure name the model that was asked, even when the chat model changes during the compaction", async (t) => {
  const native = await fixture(t, { mode: "rpc" });
  assert.equal(await native.compactWith(), undefined);
  native.context.model = OTHER;
  await native.saved();
  assert.deepEqual(native.notified, [[`Compaction summary written by ${CHAT}, the chat model (Pi's own summary).`, "info"]]);

  const failing = await fixture(t, { mode: "rpc" });
  await writeUser(failing, { version: 2, default: REPLACEMENT });
  failing.adapter.behavior = async () => {
    failing.context.model = OTHER;
    throw new Error("network");
  };
  await failing.compactWith();
  assert.equal(failing.boxes[0][0].split("\n")[0], headline(`${CHAT} is not answering`));
});

test("a virtual chat model is named as a route, not as the model that wrote", async (t) => {
  const fx = await fixture(t, { mode: "rpc" });
  fx.context.model = fakeModel("router", "auto", { api: "pi-virtual" });
  await fx.compactWith();
  await fx.saved();
  assert.deepEqual(fx.notified, [["Compaction summary written by the route router/auto, the chat model (Pi's own summary).", "info"]]);
});

test("a successful compaction clears the failure line in rpc even after the extension was loaded again", async (t) => {
  const fx = await fixture(t, { mode: "rpc" });
  await fx.compactWith();
  await fx.saved();
  assert.deepEqual(fx.statuses, [[COMPACT_FAILURE_STATUS_KEY, undefined]]);
});

test("a summary pi could not save is reported, the extension's and another's alike", async (t) => {
  const fx = await fixture(t, { mode: "rpc" });
  await writeUser(fx, { version: 2, default: REPLACEMENT });
  await fx.compactWith();
  await fx.failed("Compaction failed: ENOSPC: no space left on device, write", true);
  assert.deepEqual(fx.boxes, [["Not compacted: the summary could not be saved\nYour chat is unchanged.", [`Try ${CHAT} again`, "Not now"]]]);
  assert.deepEqual(fx.statuses.at(-1), [COMPACT_FAILURE_STATUS_KEY, "Not compacted: type /compact"]);

  await writeUser(fx, { version: 2, default: native });
  await fx.compactWith();
  await fx.failed("Compaction failed: ENOSPC: no space left on device, write");
  assert.equal(fx.boxes.length, 2);
  assert.deepEqual(fx.boxes[1], ["Not compacted: the summary could not be saved\nYour chat is unchanged.", [`Try ${CHAT} again`, "Not now"]]);
});

test("pi's own failure says what kind it was, with the configured model's reason first, and repeats no provider text", async (t) => {
  const causes = [
    ["Summarization failed: generation hit the token cap and the summary is incomplete", `${CHAT}'s reply was cut off or empty`],
    ["No API key found for chat.", `${CHAT} has no sign-in`],
    ["429 rate limit exceeded for secret-token", `${CHAT} hit its usage limit`],
    ["400 maximum context length is 1000 tokens", `this chat is too large for ${CHAT}`],
    ["Connection error.", `${CHAT} is not answering`],
    ["Summarization failed: 500 secret-token", `${CHAT} answered with an error`],
  ];
  for (const [errorMessage, what] of causes) {
    const fx = await fixture(t, { mode: "rpc" });
    await fx.compactWith();
    await fx.failed(`Compaction failed: ${errorMessage}`);
    assert.deepEqual(fx.boxes, [switchModel(what)], errorMessage);
  }

  const both = await fixture(t, { mode: "rpc" });
  await writeUser(both, { version: 2, default: specified("ghost/missing", { failurePolicy: "native" }) });
  await both.compactWith();
  await both.failed("Compaction failed: Summarization failed: overloaded");
  assert.deepEqual(both.boxes, [[
    `${headline(`${CHAT} answered with an error`)}\nTried first: missing is not in your model list.\nYour chat is unchanged. Switch this chat's model, then type /compact-once.`,
    ["Try missing again", "Not now"],
  ]]);
});

test("print and json stay silent even when a host has bound a UI to them", async (t) => {
  for (const mode of ["print", "json"]) {
    const fx = await fixture(t, { mode, hasUI: true });
    await writeUser(fx, { version: 2, default: specified("ghost/missing") });
    await fx.compactWith();
    await writeUser(fx, { version: 2, default: REPLACEMENT });
    await fx.saved(await fx.compactWith());
    assert.deepEqual([fx.notified, fx.statuses, fx.widgets, fx.boxes], [[], [], [], []], mode);
  }
});

// A complete summary is never refused for its length.
test("the compactor saves a long summary with its recovery section whatever its length", async (t) => {
  const fx = await fixture(t, { mode: "rpc" });
  await writeUser(fx, { version: 2, default: REPLACEMENT });
  const long = "x".repeat(60_000);
  fx.adapter.behavior = summaryOf(long);
  const result = await fx.compactWith();
  assert.ok(result.compaction.summary.startsWith(`${long}\n\n<context-recovery>`));
  assert.deepEqual(fx.boxes, []);
});

test("a failed idle compaction is reported once, without the provider's text", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const fx = await fixture(t, { mode: "rpc" });
  await writeUser(fx, { version: 2, default: { idle: { afterIdleMinutes: 1, minContextTokens: 1 } } });
  await fx.pi.handlers.get("agent_end")({ type: "agent_end" }, fx.context);
  mock.timers.tick(ONE_IDLE_PERIOD);
  await fx.compactWith();
  const error = "Compaction failed: Summarization failed: 500 secret-token";
  await fx.failed(error);
  fx.context.compact.mock.calls[0].arguments[0].onError(new Error(error));
  assert.equal(fx.notified.filter(([, level]) => level !== "info").length, 1);
  assert.equal(JSON.stringify(fx.notified).includes("secret-token"), false);
});

// A shortened summary is saved, and the person is told.
test("the line naming the writer says what happened to a long summary", async (t) => {
  const fx = await fixture(t);
  await writeUser(fx, { version: 2, default: REPLACEMENT });
  fx.adapter.behavior = summaryOf("a note", { lengthNote: "The summary was shortened from 50,001 to 6 characters." });
  await fx.saved(await fx.compactWith());
  assert.deepEqual(fx.widgets.at(-1), ["pi-controlled-compactor", ["Compaction summary written by chat/chat-model. The summary was shortened from 50,001 to 6 characters."]]);
});
