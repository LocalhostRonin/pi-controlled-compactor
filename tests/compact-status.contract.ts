import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import {
  appendConversation,
  createOfflineCompactionHarness,
  fauxAssistantMessage,
  getCompactionEntries,
  OFFLINE_MODEL_ID,
  OFFLINE_PROVIDER_ID,
  OFFLINE_SUMMARIZER_MODEL_ID,
  OFFLINE_SUMMARIZER_PROVIDER_ID,
} from "./offline-compaction-harness.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { registerControlledCompactor } from "../src/index.ts";

function compactorExtension(paths: { agentDir: string }): InlineExtension {
  return {
    name: "controlled-compactor-status-integrated",
    hidden: true,
    factory(pi: ExtensionAPI) {
      registerControlledCompactor(pi, undefined, { agentDir: paths.agentDir });
    },
  };
}

async function writeProfile(cwd: string, profile: unknown): Promise<void> {
  const piDir = join(cwd, ".pi");
  await mkdir(piDir, { recursive: true });
  await writeFile(join(piDir, "settings.json"), "{}", "utf8");
  await writeFile(join(piDir, "pi-controlled-compactor.json"), JSON.stringify(profile), "utf8");
}

interface UICall {
  method: "setStatus" | "setWidget" | "notify" | "select";
  args: unknown[];
}

/** Dialog-capable no-op UI that records footer status and notification calls. */
function recordingUI(): { ui: ExtensionUIContext; calls: UICall[] } {
  const calls: UICall[] = [];
  const ui = {
    select: async (...args: unknown[]) => { calls.push({ method: "select", args }); return undefined; },
    confirm: async () => false,
    input: async () => undefined,
    notify: (...args: unknown[]) => { calls.push({ method: "notify", args }); },
    onTerminalInput: () => () => undefined,
    setStatus: (...args: unknown[]) => { calls.push({ method: "setStatus", args }); },
    setWorkingMessage: () => undefined,
    setWorkingVisible: () => undefined,
    setWorkingIndicator: () => undefined,
    setHiddenThinkingLabel: () => undefined,
    setWidget: (...args: unknown[]) => { calls.push({ method: "setWidget", args }); },
    setFooter: () => undefined,
    setHeader: () => undefined,
    setTitle: () => undefined,
    custom: async () => undefined,
    pasteToEditor: () => undefined,
    setEditorText: () => undefined,
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => undefined,
    setEditorComponent: () => undefined,
    getEditorComponent: () => undefined,
    get theme() { return {} as never; },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => undefined,
  } as unknown as ExtensionUIContext;
  return { ui, calls };
}

async function bindMode(harness: Awaited<ReturnType<typeof createOfflineCompactionHarness>>, mode: ExtensionContext["mode"]) {
  const { ui, calls } = recordingUI();
  await harness.session.bindExtensions({ uiContext: ui, mode });
  return { calls };
}

const CHAT = `${OFFLINE_PROVIDER_ID}/${OFFLINE_MODEL_ID}`;
const SUMMARIZER = `${OFFLINE_SUMMARIZER_PROVIDER_ID}/${OFFLINE_SUMMARIZER_MODEL_ID}`;

test("a real configured manual compact shows a TUI status only while running and then names its writer", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    await writeProfile(harness.cwd, {
      version: 2,
      default: { summarizer: { mode: "specified", models: [`${OFFLINE_SUMMARIZER_PROVIDER_ID}/${OFFLINE_SUMMARIZER_MODEL_ID}`] } },
    });
    const { calls } = await bindMode(harness, "tui");
    appendConversation(harness, [
      { user: "TUI_STATUS_EARLY_TASK_FACT_".repeat(3), assistant: "TUI_STATUS_EARLY_PROGRESS_FACT_".repeat(3) },
      { user: "retained recent input", assistant: "retained recent tail" },
    ]);
    harness.summarizerProvider.setResponses([
      () => fauxAssistantMessage("CONFIGURED_SUMMARIZER_HISTORY_SUMMARY"),
      () => fauxAssistantMessage("CONFIGURED_SUMMARIZER_SPLIT_PREFIX_SUMMARY"),
    ]);

    const result = await harness.session.compact();

    assert.equal(getCompactionEntries(harness).at(-1)?.fromHook, true);
    assert.ok(result.summary.includes("CONFIGURED_SUMMARIZER_HISTORY_SUMMARY"));
    assert.deepEqual(calls, [
      { method: "setStatus", args: ["pi-controlled-compactor", `Manual compact (${OFFLINE_SUMMARIZER_MODEL_ID})`] },
      { method: "setStatus", args: ["pi-controlled-compactor", undefined] },
      { method: "setWidget", args: ["pi-controlled-compactor", [`Compaction summary written by ${SUMMARIZER}.`]] },
    ]);
  } finally {
    await harness.close();
  }
});

test("a native zero-config compact shows no extension status and names pi as the writer", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    const { calls } = await bindMode(harness, "tui");
    appendConversation(harness, [
      { user: "NATIVE_TUI_PASSTHROUGH_FACT_".repeat(3), assistant: "old answer" },
      { user: "retained recent input", assistant: "retained recent tail" },
    ]);
    harness.provider.setResponses([() => fauxAssistantMessage("NATIVE_MODEL_SUMMARY")]);

    const result = await harness.session.compact();

    assert.equal(getCompactionEntries(harness).at(-1)?.fromHook, false);
    assert.match(result.summary, /NATIVE_MODEL_SUMMARY/);
    assert.deepEqual(calls, [
      { method: "setWidget", args: ["pi-controlled-compactor", [`Compaction summary written by ${CHAT}, the chat model (Pi's own summary).`]] },
    ]);
  } finally {
    await harness.close();
  }
});

test("noninteractive print mode runs the configured compaction and prints nothing", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    await writeProfile(harness.cwd, {
      version: 2,
      default: { summarizer: { mode: "specified", models: [`${OFFLINE_SUMMARIZER_PROVIDER_ID}/${OFFLINE_SUMMARIZER_MODEL_ID}`] } },
    });
    const { calls } = await bindMode(harness, "print");
    appendConversation(harness, [
      { user: "PRINT_MODE_STATUS_MUST_STAY_SILENT_".repeat(3), assistant: "old answer" },
      { user: "retained recent input", assistant: "retained recent tail" },
    ]);
    harness.summarizerProvider.setResponses([() => fauxAssistantMessage("PRINT_MODE_EXTENSION_SUMMARY")]);

    const printed = [mock.method(console, "error", () => undefined), mock.method(console, "log", () => undefined)];
    const result = await harness.session.compact();
    const writes = printed.map((method) => method.mock.callCount());
    printed.forEach((method) => method.mock.restore());

    assert.equal(getCompactionEntries(harness).at(-1)?.fromHook, true);
    assert.match(result.summary, /PRINT_MODE_EXTENSION_SUMMARY/);
    assert.deepEqual(writes, [0, 0]);
    assert.deepEqual(calls, []);
  } finally {
    await harness.close();
  }
});

test("a fail-closed configured failure clears the status without a success notice", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    // One attempt: an empty reply is otherwise asked for again, and fallback.contract.ts owns that.
    await writeProfile(harness.cwd, { version: 2, default: { summarizer: { mode: "same-model", prompt: "summarize {{conversation}}", summaryRetries: 0 } } });
    const { calls } = await bindMode(harness, "tui");
    appendConversation(harness, [
      { user: "FAIL_CLOSED_STATUS_TASK_FACT_".repeat(3), assistant: "old answer" },
      { user: "retained recent input", assistant: "retained recent tail" },
    ]);
    harness.provider.setResponses([() => fauxAssistantMessage("")]);

    await assert.rejects(harness.session.compact(), /Compaction cancelled/);
    assert.equal(getCompactionEntries(harness).length, 0);

    assert.deepEqual(calls.filter((call) => call.method === "select").map((call) => call.args.slice(0, 2)), [[
      `Not compacted: ${OFFLINE_MODEL_ID}'s reply was cut off or empty\nYour chat is unchanged. Switch this chat's model, then type /compact-once.`,
      [`Try ${OFFLINE_MODEL_ID} again`, "Not now"],
    ]]);
    assert.deepEqual(calls.filter((call) => call.args[0] === "pi-controlled-compactor").map((call) => call.args[1]), [`Manual compact (${OFFLINE_MODEL_ID})`, undefined]);
    assert.deepEqual(calls.filter((call) => call.method === "notify"), [], "the box is the one report");
    assert.ok(!JSON.stringify(calls).includes("FAIL_CLOSED_STATUS_TASK_FACT"), "nothing shown may carry transcript text");
  } finally {
    await harness.close();
  }
});

test("each compaction rebuilds one recovery section from what it compacted, and the chat keeps its model", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    await writeProfile(harness.cwd, { version: 2, default: { summarizer: { mode: "specified", models: [SUMMARIZER] } } });
    await bindMode(harness, "rpc");
    harness.summarizerProvider.setResponses(Array.from({ length: 8 }, () => () => fauxAssistantMessage("SUMMARY_BODY")));

    appendConversation(harness, [
      { user: "Plant tomatoes in the north bed", assistant: "noted ".repeat(20) },
      { user: "keep this recent one", assistant: "tail ".repeat(20) },
    ]);
    const first = await harness.session.compact();
    appendConversation(harness, [
      { user: "Water on Fridays", assistant: "noted ".repeat(20) },
      { user: "keep this newest one", assistant: "tail ".repeat(20) },
    ]);
    const second = await harness.session.compact();

    for (const summary of [first.summary, second.summary]) {
      assert.equal(summary.split("<context-recovery>").length, 2, summary);
      assert.ok(summary.endsWith(`Summary written by ${SUMMARIZER}.\n</context-recovery>`), summary);
    }
    assert.match(first.summary, /\n> Plant tomatoes in the north bed\n/);
    assert.doesNotMatch(first.summary, /Water on Fridays/);
    assert.match(second.summary, /\n> Water on Fridays\n/);
    assert.equal(harness.provider.state.callCount, 0, "the chat model gets no summary request");
    assert.equal(harness.session.model?.id, OFFLINE_MODEL_ID);
  } finally {
    await harness.close();
  }
});

test("a failure line stays in the chat until a compaction succeeds, and an edited model name is used at once", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    const named = (model: string) => ({ version: 2, default: { summarizer: { mode: "specified", models: [model] } } });
    await writeProfile(harness.cwd, named("ghost/missing"));
    const { calls } = await bindMode(harness, "rpc");
    const failureLine = () => calls.filter((call) => call.args[0] === "pi-controlled-compactor:failed").map((call) => call.args[1]);
    appendConversation(harness, [
      { user: "early request ".repeat(8), assistant: "old answer" },
      { user: "retained recent input", assistant: "retained recent tail" },
    ]);

    await assert.rejects(harness.session.compact(), /Compaction cancelled/);
    assert.equal(failureLine().at(-1), "Not compacted: type /compact-once");

    await writeProfile(harness.cwd, named(SUMMARIZER));
    harness.summarizerProvider.setResponses(Array.from({ length: 2 }, () => () => fauxAssistantMessage("SUMMARY_BODY")));
    await harness.session.compact();
    assert.equal(failureLine().at(-1), undefined);
    assert.deepEqual(calls.at(-1), { method: "notify", args: [`Compaction summary written by ${SUMMARIZER}.`, "info"] });
  } finally {
    await harness.close();
  }
});

test("when pi's own summary by the chat model fails, one box says to switch models and offers no one-time choice", async () => {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [compactorExtension(paths)],
  });
  try {
    const { calls } = await bindMode(harness, "tui");
    appendConversation(harness, [
      { user: "early request ".repeat(8), assistant: "old answer" },
      { user: "retained recent input", assistant: "retained recent tail" },
    ]);
    harness.provider.setResponses([() => fauxAssistantMessage("cut", { stopReason: "length" })]);

    await assert.rejects(harness.session.compact());

    assert.deepEqual(calls.filter((call) => call.method === "select").map((call) => call.args.slice(0, 2)), [[
      `Not compacted: ${OFFLINE_MODEL_ID}'s reply was cut off or empty\nYour chat is unchanged. Switch this chat's model, then type /compact-once.`,
      [`Try ${OFFLINE_MODEL_ID} again`, "Not now"],
    ]]);
    assert.deepEqual(calls.filter((call) => call.method === "notify"), []);
    assert.equal(calls.filter((call) => call.args[0] === "pi-controlled-compactor:failed").at(-1)?.args[1], "Not compacted: switch chat model");
  } finally {
    await harness.close();
  }
});
