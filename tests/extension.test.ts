import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerControlledCompactor } from "../src/index.ts";
import { SESSION_PROFILE_ENTRY } from "../src/core/session-profile.ts";
import { abortedSignal, assistantResponse, compactEvent, fakeModel, preparation, usage, replyStream } from "./compaction-fakes.ts";

type ExtensionMode = ExtensionContext["mode"];
type RegisteredCommand = { handler: (args: string, ctx: never) => Promise<void> };

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function fixture(options: { projectTrusted?: boolean; mode?: ExtensionMode } = {}) {
  const root = await mkdtemp(join(tmpdir(), "controlled-compactor-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  const projectTrusted = options.projectTrusted ?? true;
  const mode: ExtensionMode = options.mode ?? "print";
  const chatModel = fakeModel("chat", "chat-model");
  const alternateModel = fakeModel("other", "summarizer");
  const models = new Map([
    [`${chatModel.provider}/${chatModel.id}`, chatModel],
    [`${alternateModel.provider}/${alternateModel.id}`, alternateModel],
  ]);
  const replies: ReturnType<typeof assistantResponse>[] = [];
  const modelRegistry = {
    find: vi.fn((provider: string, id: string) => models.get(`${provider}/${id}`)),
    streamSimple: vi.fn((
      _model: unknown,
      _request: { messages: Array<{ content: Array<{ type: string; text?: string }> }> },
      _options: unknown,
    ) => replyStream(async () => replies.shift() ?? assistantResponse("offline summary"))),
  };
  const sessionEntries: Array<{ type: "custom"; customType: string; data?: unknown }> = [];
  const sessionManager = {
    getSessionId: () => "offline-session",
    getBranch: () => sessionEntries,
    getSessionFile: () => join(root, "offline-session.jsonl"),
  };
  const ui = { notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn(), select: vi.fn(async (_title: string, _options: string[]): Promise<string | undefined> => undefined) };
  const compact = vi.fn((_request: { customInstructions?: string }) => undefined);
  const context = {
    cwd,
    mode,
    model: chatModel,
    modelRegistry,
    sessionManager,
    thinkingLevel: "off",
    isProjectTrusted: () => projectTrusted,
    isIdle: () => true,
    compact,
    hasUI: mode === "tui" || mode === "rpc",
    ui,
  } as unknown as ExtensionContext;

  let beforeCompact: ((ev: unknown, ctx: unknown) => unknown) | undefined;
  const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const commands = new Map<string, RegisteredCommand>();
  const api = {
    on: vi.fn((name: string, handler: (ev: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
      if (name === "session_before_compact") beforeCompact = handler;
      return () => undefined;
    }),
    registerCommand: vi.fn((name: string, registered: RegisteredCommand) => { commands.set(name, registered); }),
    appendEntry: vi.fn((customType: string, data: unknown) => appendedEntries.push({ customType, data })),
  } as unknown as ExtensionAPI;
  registerControlledCompactor(api, undefined, { agentDir });
  const command = commands.get("compact-profile");
  if (!beforeCompact || !command) throw new Error("Extension did not register its compact hook and command");

  return {
    root,
    cwd,
    agentDir,
    chatModel,
    alternateModel,
    context,
    ui,
    compact,
    mode,
    modelRegistry,
    replies,
    sessionEntries,
    sessionManager,
    handlers,
    beforeCompact: beforeCompact as (ev: unknown, ctx: unknown) => Promise<unknown>,
    command,
    commands,
    appendedEntries,
  };
}

// Every plugin summary ends with its recovery section; these tests read what the summarizer wrote ahead of it.
const beforeRecovery = (summary: string): string => summary.split("\n\n<context-recovery>\n")[0]!;

const specified = (model: string, rest: object = {}) => ({ summarizer: { mode: "specified", models: [model], summaryRetries: 0, ...rest } });
const sameModel = (rest: object) => ({ summarizer: { mode: "same-model", summaryRetries: 0, ...rest } });

async function compactOnce(fx: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await fx.commands.get("compact-once")!.handler("", fx.context as never);
}

async function writeUserConfig(agentDir: string, config: unknown): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "pi-controlled-compactor.json"), JSON.stringify(config), "utf8");
}

async function writeProjectConfig(cwd: string, config: unknown, settingsCompanion = true): Promise<void> {
  const dir = join(cwd, ".pi");
  await mkdir(dir, { recursive: true });
  if (settingsCompanion) await writeFile(join(dir, "settings.json"), "{}", "utf8");
  await writeFile(join(dir, "pi-controlled-compactor.json"), JSON.stringify(config), "utf8");
}

describe("compact-only extension", () => {
  it("returns undefined for absent configuration for manual, threshold, and overflow triggers", async () => {
    const fx = await fixture({ projectTrusted: false });
    for (const reason of ["manual", "threshold", "overflow"]) {
      await expect(fx.beforeCompact(compactEvent({ reason }), fx.context)).resolves.toBeUndefined();
    }
    expect(fx.modelRegistry.find).not.toHaveBeenCalled();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });

  it("ignores a lone custom project config even when Pi's trust boolean is true", async () => {
    const fx = await fixture({ projectTrusted: true });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") }, false);

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.find).not.toHaveBeenCalled();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });

  it("ignores an untrusted project-local alternate-provider profile and yields to Pi native compaction", async () => {
    const fx = await fixture({ projectTrusted: false });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    await writeFile(join(fx.cwd, ".pi", "pi-controlled-compactor.json"), "{invalid", "utf8");
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.find).not.toHaveBeenCalled();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });

  it("keeps user configuration active while ignoring a project's untrusted native override", async () => {
    const fx = await fixture({ projectTrusted: false });
    await writeProjectConfig(fx.cwd, { version: 2, default: { summarizer: { mode: "native" } } });
    await writeUserConfig(fx.agentDir, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("user-configured compact summary"));

    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string } };
    expect(result.compaction.summary).toContain("user-configured compact summary");
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![0]).toBe(fx.alternateModel);
  });

  it("honors an explicit native profile and a branch-local native override", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: { summarizer: { mode: "native" } } });
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();

    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.sessionEntries.push({
      type: "custom",
      customType: SESSION_PROFILE_ENTRY,
      data: { version: 1, profile: "native" },
    });
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.find).not.toHaveBeenCalled();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });

  it("fails closed on invalid configuration rather than allowing Pi's error-swallowing hook runner to fall through", async () => {
    const fx = await fixture({ mode: "tui" });
    const dir = join(fx.cwd, ".pi");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), "{}", "utf8");
    await writeFile(join(dir, "pi-controlled-compactor.json"), "{invalid SECRET-LOOKING-CONTENT", "utf8");

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
    await emit(fx, "session_compact_failed", compactFailedEvent());
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
    expect(fx.ui.notify).toHaveBeenCalledOnce();
    const message = String(fx.ui.notify.mock.calls[0]![0]);
    expect(message).toMatch(/^Compaction profile configuration is invalid: .*pi-controlled-compactor\.json is not valid JSON \(line 1, column 2\)\./);
    expect(message).toContain("/compact-once");
    expect(message).not.toContain("SECRET-LOOKING-CONTENT");
    expect(message).not.toContain("invalid S");
  });

  it("lets a session native override bypass a broken configuration file", async () => {
    const fx = await fixture({ mode: "tui" });
    const dir = join(fx.cwd, ".pi");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), "{}", "utf8");
    await writeFile(join(dir, "pi-controlled-compactor.json"), "{invalid", "utf8");
    fx.sessionEntries.push({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: "native" } });

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("keeps a fail-closed cancellation when the diagnostic channel itself throws", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeUserConfig(fx.agentDir, { version: 2, default: sameModel({ thinkingLevel: "ultra" }) });
    const brokenNotifyUi = { notify: vi.fn(() => { throw new Error("notification channel down"); }), setStatus: vi.fn() };

    const context = { ...fx.context, ui: brokenNotifyUi } as unknown as ExtensionContext;
    await expect(fx.beforeCompact(compactEvent(), context)).resolves.toEqual({ cancel: true });
    expect(() => fx.handlers.get("session_compact_failed")!(compactFailedEvent(), context)).not.toThrow();
    expect(brokenNotifyUi.notify).toHaveBeenCalledOnce();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });

  it("names a removed session profile and the way out instead of a generic failure", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.sessionEntries.push({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: "gone" } });

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
    await emit(fx, "session_compact_failed", compactFailedEvent());
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
    const message = String(fx.ui.notify.mock.calls[0]![0]);
    expect(message).toContain('compaction profile "gone", which is no longer configured');
    expect(message).toContain("/compact-profile reset");
  });

  it("sends a trusted project model-only profile's model the plugin's own handover prompt through the provider-neutral stream", async () => {
    const fx = await fixture({ projectTrusted: true });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("native-prompt alternate-model summary"));
    const originalChatModel = fx.context.model;

    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string; firstKeptEntryId: string; details: unknown } };

    expect(result.compaction.summary).toContain("native-prompt alternate-model summary");
    expect(result.compaction.firstKeptEntryId).toBe("keep-1");
    expect(fx.modelRegistry.streamSimple).toHaveBeenCalledOnce();
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![0]).toBe(fx.alternateModel);
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![2]).not.toMatchObject({ sessionId: "offline-session" });
    const sent = String(fx.modelRegistry.streamSimple.mock.calls[0]![1].messages[0]!.content[0]!.text);
    expect(sent).toContain("Write a handover note for the assistant");
    // Regression: notes dropped the user's rules that no open step needed or that a memory file seemed to hold.
    const rulesSection = sent.slice(sent.indexOf("## Goal and rules"), sent.indexOf("## Where things stand"));
    expect(rulesSection).toContain("also when no open step needs it and when you think a file holds it");
    expect(fx.context.model).toBe(originalChatModel);
    expect(result.compaction.details).toEqual({
      readFiles: ["src/a.ts"],
      modifiedFiles: ["src/b.ts"],
      strategy: "handover-v1",
      stages: [{ label: "whole-summary", provider: "other", model: "summarizer", usage: usage() }],
      writtenBy: "other/summarizer",
    });
    expect(result.compaction.summary).not.toContain("[HISTORY]");
    expect(result.compaction.summary).not.toContain("[TURN_PREFIX]");
  });

  // Pi's own prompt is left to a one-time run with no summary model set: nothing changes for the unconfigured.
  it("labels native split input segments without implying quoted turn-prefix tasks are fresher facts", async () => {
    const fx = await fixture();
    const history = "## Goal\nShip the extension\n\n## Progress\n- Tests passed after the status fix.";
    const turnPrefix = "## Original Request\n- [ ] Run tests (quoted from older notes).";
    fx.replies.push(assistantResponse(history), assistantResponse(turnPrefix));
    const split = compactEvent({
      preparation: preparation({
        previousSummary: "## Goal\nShip the extension",
        turnPrefixMessages: [{ role: "user", content: "Quoted older task: run tests", timestamp: 2 }],
        isSplitTurn: true,
      }),
    });

    await compactOnce(fx);

    const result = await fx.beforeCompact(split, fx.context) as {
      compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number; usage: ReturnType<typeof usage>; details: unknown };
    };
    const text = beforeRecovery(result.compaction.summary);
    expect(text.startsWith("## Goal\n")).toBe(true);
    expect(text).toContain(history);
    expect(text).toContain(turnPrefix);
    expect(text).toMatch(/\[HISTORY\][^\n]*before the split turn/i);
    expect(text).toMatch(/\[TURN_PREFIX\][^\n]*earlier part of the split turn/i);
    expect(text).toContain("may quote older material");
    expect(text).toContain("explicit completion evidence and retained messages, not section order alone");
    expect(text).not.toContain("prefer this section");
    expect(text.indexOf(history)).toBeLessThan(text.indexOf("[HISTORY]"));
    expect(text.indexOf("[HISTORY]")).toBeLessThan(text.indexOf("**Turn Context (split turn):**"));
    expect(text.indexOf("**Turn Context (split turn):**")).toBeLessThan(text.indexOf("[TURN_PREFIX]"));
    expect(text.indexOf("[TURN_PREFIX]")).toBeLessThan(text.indexOf(turnPrefix));
    expect(text.match(/\[HISTORY\]/g)).toHaveLength(1);
    expect(text.match(/\[TURN_PREFIX\]/g)).toHaveLength(1);
    expect(text.endsWith("<modified-files>\nsrc/b.ts\n</modified-files>")).toBe(true);
    expect(text).toContain("<read-files>\nsrc/a.ts\n</read-files>");
    expect(result.compaction).toMatchObject({ firstKeptEntryId: "keep-1", tokensBefore: 128, details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] } });
    expect(result.compaction.usage?.input).toBe(24);
    expect(fx.modelRegistry.streamSimple).toHaveBeenCalledTimes(2);
    expect(fx.context.model?.id).toBe("chat-model");
  });

  it("leaves an ambiguous split marker unchanged instead of guessing which part is recent", async () => {
    const fx = await fixture();
    const marker = "\n\n---\n\n**Turn Context (split turn):**\n\n";
    fx.replies.push(assistantResponse(`History quotes the marker${marker}as a literal example`), assistantResponse("Newer turn prefix"));
    const split = compactEvent({
      preparation: preparation({
        turnPrefixMessages: [{ role: "user", content: "Later work", timestamp: 2 }],
        isSplitTurn: true,
      }),
    });

    await compactOnce(fx);

    const result = await fx.beforeCompact(split, fx.context) as { compaction: { summary: string } };
    expect(result.compaction.summary.split(marker)).toHaveLength(3);
    expect(result.compaction.summary).not.toContain("[HISTORY]");
    expect(result.compaction.summary).not.toContain("[TURN_PREFIX]");
  });

  it("does not label a split turn with no prefix messages, matching when Pi writes the split section", async () => {
    const fx = await fixture();
    const marker = "\n\n---\n\n**Turn Context (split turn):**\n\n";
    fx.replies.push(assistantResponse(`History that quotes the marker${marker}once`));
    const split = compactEvent({ preparation: preparation({ turnPrefixMessages: [], isSplitTurn: true }) });

    await compactOnce(fx);

    const result = await fx.beforeCompact(split, fx.context) as { compaction: { summary: string } };
    expect(result.compaction.summary).toContain(marker);
    expect(result.compaction.summary).not.toContain("[HISTORY]");
    expect(result.compaction.summary).not.toContain("[TURN_PREFIX]");
  });

  it("fails clearly before streaming when the summary model cannot fit the prepared request", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.alternateModel.contextWindow = 128;

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
    await emit(fx, "session_compact_failed", compactFailedEvent());
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
    expect(fx.ui.select.mock.calls[0]![0]).toMatch(/^Not compacted: this chat is too large for other\/summarizer\n/);
  });

  it("rejects non-final or empty alternate-model results before Pi can persist a checkpoint", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("partial", "aborted"));

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
    await emit(fx, "session_compact_failed", compactFailedEvent());
    expect(fx.ui.select).toHaveBeenCalledOnce();
    expect(JSON.stringify([fx.ui.select.mock.calls, fx.ui.notify.mock.calls])).not.toContain("partial");
  });

  it("matches compact model overrides only against the exact active chat provider/model", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, models: { "chat/other-model": specified("other/summarizer") } });
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.find).not.toHaveBeenCalled();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });

  it("uses fresh non-chat IDs for replacement-prompt requests and keeps its prompt slots separate", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, {
      version: 2,
      default: specified("other/summarizer", {
        prompt: "conversation={{conversation}}\nprevious={{previousSummary}}\nprefix={{turnPrefix}}\nfocus={{customInstructions}}",
      }),
    });
    fx.replies.push(assistantResponse("whole-span split-turn summary"));
    const splitEvent = compactEvent({
      preparation: preparation({
        messagesToSummarize: [{ role: "user", content: "old goals", timestamp: 1 }],
        turnPrefixMessages: [{ role: "assistant", content: [{ type: "text", text: "current long turn" }], timestamp: 2 }],
        isSplitTurn: true,
        previousSummary: "earlier decisions",
      }),
      customInstructions: "focus on unresolved decisions",
    });

    const result = await fx.beforeCompact(splitEvent, fx.context) as {
      compaction: { summary: string; usage: ReturnType<typeof usage>; details: { stages: unknown[] } };
    };

    expect(fx.modelRegistry.streamSimple).toHaveBeenCalledOnce();
    const firstSessionId = (fx.modelRegistry.streamSimple.mock.calls[0]![2] as { sessionId?: string }).sessionId;
    expect(firstSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(firstSessionId).not.toBe(fx.sessionManager.getSessionId());
    const prompt = fx.modelRegistry.streamSimple.mock.calls[0]![1].messages[0]!.content[0]!.text;
    expect(prompt).toContain("old goals");
    expect(prompt).toContain("earlier decisions");
    expect(prompt).toContain("current long turn");
    expect(prompt).toContain("focus on unresolved decisions");
    expect(prompt?.match(/current long turn/g)).toHaveLength(1);
    expect(result.compaction.summary).toContain("whole-span split-turn summary");
    expect(result.compaction.summary).not.toContain("current long turn");
    expect(result.compaction.usage?.input).toBe(12);
    expect(result.compaction.details.stages).toHaveLength(1);

    fx.replies.push(assistantResponse("second whole-span summary"));
    await fx.beforeCompact(splitEvent, fx.context);
    const sessionIds = fx.modelRegistry.streamSimple.mock.calls.map((call) => (call[2] as { sessionId?: string }).sessionId);
    expect(new Set(sessionIds).size).toBe(2);
    expect(sessionIds.every((sessionId) => sessionId && sessionId !== fx.sessionManager.getSessionId())).toBe(true);
  });

  it("cancels configured failures unless native fallback is explicit; cancellation never falls back", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, {
      version: 2,
      default: sameModel({ prompt: "summarize {{conversation}}", failurePolicy: "native" }),
    });
    fx.replies.push(assistantResponse("partial output", "length"));
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();

    await expect(fx.beforeCompact(compactEvent({ signal: abortedSignal() }), fx.context)).resolves.toEqual({ cancel: true });
    expect(fx.modelRegistry.streamSimple).toHaveBeenCalledOnce();
  });

  it("rejects empty, length, error, aborted, and tool-calling custom summaries", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    const responses = [
      assistantResponse("", "stop"),
      assistantResponse("partial", "length"),
      assistantResponse("", "error"),
      assistantResponse("partial", "aborted"),
      assistantResponse("", "stop", [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo no" } }]),
    ];
    for (const response of responses) {
      fx.replies.push(response);
      await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
      await emit(fx, "session_compact_failed", compactFailedEvent());
    }
    expect(fx.ui.select).toHaveBeenCalledTimes(responses.length);
    expect(JSON.stringify([fx.ui.select.mock.calls, fx.ui.notify.mock.calls])).not.toMatch(/offline-fixture|partial|token cap|echo no/);
    const sessionIds = fx.modelRegistry.streamSimple.mock.calls.map((call) => (call[2] as { sessionId?: string }).sessionId);
    expect(sessionIds.every((sessionId) => sessionId && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId))).toBe(true);
    expect(new Set(sessionIds).size).toBe(responses.length);
    expect(sessionIds).not.toContain(fx.sessionManager.getSessionId());
  });

  it("carries prior hook file metadata into visible model-only file tags", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("summary with carried file context"));
    const eventWithPreviousFiles = compactEvent({
      branchEntries: [{
        type: "compaction",
        id: "previous-compaction",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        summary: "previous summary",
        firstKeptEntryId: "keep-1",
        tokensBefore: 512,
        fromHook: true,
        details: { readFiles: ["older-read.ts"], modifiedFiles: ["older-write.ts"] },
      }],
      preparation: preparation({ fileOps: { read: new Set(["new-read.ts"]), written: new Set(), edited: new Set() } }),
    });

    const result = await fx.beforeCompact(eventWithPreviousFiles, fx.context) as { compaction: { summary: string; details: { readFiles: string[]; modifiedFiles: string[] } } };
    expect(result.compaction.details.readFiles).toEqual(["new-read.ts", "older-read.ts"]);
    expect(result.compaction.details.modifiedFiles).toEqual(["older-write.ts"]);
    expect(result.compaction.summary).toContain("<read-files>\nnew-read.ts\nolder-read.ts\n</read-files>");
    expect(result.compaction.summary).toContain("<modified-files>\nolder-write.ts\n</modified-files>");
  });

  it("fails closed on a replacement prompt larger than the selected model context", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "{{conversation}}" }) });
    const large = compactEvent({ preparation: preparation({ messagesToSummarize: [{ role: "user", content: "x".repeat(120_000), timestamp: 1 }] }) });

    await expect(fx.beforeCompact(large, fx.context)).resolves.toEqual({ cancel: true });
    await emit(fx, "session_compact_failed", compactFailedEvent());
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
    expect(fx.ui.select).toHaveBeenCalledOnce();
    expect(JSON.stringify([fx.ui.select.mock.calls, fx.ui.notify.mock.calls, fx.ui.setWidget.mock.calls])).not.toContain("x".repeat(128));
  });

  it("bounds file tags in a replacement-prompt summary so a long file list cannot fail it", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { prompt: "summarize {{conversation}}" }) });
    fx.replies.push(assistantResponse("tagged summary"));
    const read = new Set(Array.from({ length: 5_000 }, (_, index) => `src/generated/file-${index}.ts`));
    const longFileList = compactEvent({ preparation: preparation({ fileOps: { read, written: new Set<string>(), edited: new Set<string>() } }) });

    const result = await fx.beforeCompact(longFileList, fx.context) as { compaction: { summary: string } };

    const tags = beforeRecovery(result.compaction.summary).slice("tagged summary".length);
    expect(tags.length).toBeLessThanOrEqual(8_000);
    expect(tags).toMatch(/\[\d+ more not shown\]/);
  });

  it("persists a session profile override and a reset marker through the Pi extension entry API", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, profiles: { fast: specified("other/summarizer") } });
    const commandContext = {
      cwd: fx.cwd,
      isProjectTrusted: () => true,
      ui: { notify: vi.fn() },
    } as never;

    await fx.command.handler("fast", commandContext);
    await fx.command.handler("native", commandContext);
    await fx.command.handler("reset", commandContext);
    expect(fx.appendedEntries).toEqual([
      { customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: "fast" } },
      { customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: "native" } },
      { customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: null } },
    ]);
  });

  it("round-trips one hook result through Pi's session projection without rewriting raw messages", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    fx.replies.push(assistantResponse("compact summary for the old request"));
    const session = SessionManager.inMemory(fx.cwd);
    const oldUserId = session.appendMessage({ role: "user", content: "old request to retain in summary", timestamp: 1 });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "prior answer" }],
      api: "openai-completions",
      provider: "chat",
      model: "chat-model",
      usage: usage(),
      stopReason: "stop",
      timestamp: 2,
    });
    const keptUserId = session.appendMessage({ role: "user", content: "newest user message stays visible", timestamp: 3 });
    const beforeMessages = session.buildSessionContext().messages;
    const sdkContext = { ...fx.context, sessionManager: session } as unknown as ExtensionContext;
    const hookEvent = compactEvent({
      preparation: preparation({
        firstKeptEntryId: keptUserId,
        messagesToSummarize: beforeMessages.slice(0, 2),
        tokensBefore: 41,
      }),
    });

    const hookResult = await fx.beforeCompact(hookEvent, sdkContext) as {
      compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number; details: unknown; usage: ReturnType<typeof usage> };
    };
    expect(hookResult.compaction.firstKeptEntryId).toBe(keptUserId);
    expect(hookResult.compaction.summary).toContain("compact summary for the old request");
    session.appendCompaction(
      hookResult.compaction.summary,
      hookResult.compaction.firstKeptEntryId,
      hookResult.compaction.tokensBefore,
      hookResult.compaction.details,
      true,
      hookResult.compaction.usage,
    );

    const rebuilt = session.buildSessionContext().messages;
    expect(rebuilt.map((message) => message.role)).toEqual(["compactionSummary", "user"]);
    expect(rebuilt[0]).toMatchObject({ role: "compactionSummary", summary: hookResult.compaction.summary });
    expect(rebuilt[1]).toMatchObject({ role: "user", content: "newest user message stays visible" });
    expect(session.getEntry(oldUserId)).toMatchObject({ type: "message", message: { content: "old request to retain in summary" } });
  });

  it("passes a configured high thinking level to the alternate summarizer while chat thinking stays off", async () => {
    const fx = await fixture();
    fx.alternateModel.reasoning = true;
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { thinkingLevel: "high" }) });
    fx.replies.push(assistantResponse("high-reasoning alternate-model summary"));

    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string } };

    expect(fx.context.thinkingLevel).toBe("off");
    expect(result.compaction.summary).toContain("high-reasoning alternate-model summary");
    expect(fx.modelRegistry.streamSimple).toHaveBeenCalledOnce();
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![0]).toBe(fx.alternateModel);
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "high" });
  });

  // README: a one-time run sends the chat model the request the configured summarizer would have had.
  it("sends a one-time run the configured thinking level", async () => {
    const fx = await fixture();
    fx.chatModel.reasoning = true;
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { thinkingLevel: "high" }) });

    await compactOnce(fx);
    await fx.beforeCompact(compactEvent(), fx.context);

    expect(fx.modelRegistry.streamSimple.mock.calls[0]![0]).toBe(fx.chatModel);
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "high" });
  });

  // README: a thinkingLevel on its own changes nothing, so the one-time run keeps the chat's level.
  it("leaves a one-time run at the chat's thinking level when only a thinking level is configured", async () => {
    const fx = await fixture();
    fx.chatModel.reasoning = true;
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ thinkingLevel: "high" }) });
    const thinkingContext = { ...fx.context, thinkingLevel: "low" } as ExtensionContext;

    await compactOnce(fx);
    await fx.beforeCompact(compactEvent(), thinkingContext);

    expect(fx.modelRegistry.streamSimple.mock.calls[0]![0]).toBe(fx.chatModel);
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "low" });
  });

  it("inherits the chat thinking level for the compact summarizer when no profile level is set", async () => {
    const fx = await fixture();
    fx.alternateModel.reasoning = true;
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("inherited-level summary"));
    const thinkingContext = { ...fx.context, thinkingLevel: "low" } as ExtensionContext;

    await fx.beforeCompact(compactEvent(), thinkingContext);

    expect(fx.modelRegistry.streamSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "low" });

    fx.replies.push(assistantResponse("chat-off summary"));
    await fx.beforeCompact(compactEvent(), fx.context);
    expect("reasoning" in (fx.modelRegistry.streamSimple.mock.calls[1]![2] as object)).toBe(false);
  });

  it("lets an explicit off profile level beat an active chat thinking level", async () => {
    const fx = await fixture();
    fx.alternateModel.reasoning = true;
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { thinkingLevel: "off" }) });
    fx.replies.push(assistantResponse("no-reasoning summary"));
    const thinkingContext = { ...fx.context, thinkingLevel: "high" } as ExtensionContext;

    const result = await fx.beforeCompact(compactEvent(), thinkingContext) as { compaction: { summary: string } };

    expect(result.compaction.summary).toContain("no-reasoning summary");
    expect("reasoning" in (fx.modelRegistry.streamSimple.mock.calls[0]![2] as object)).toBe(false);
  });

  it("omits the reasoning request field when the selected summarizer model does not support reasoning", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { thinkingLevel: "high" }) });
    fx.replies.push(assistantResponse("non-reasoning model summary"));

    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string } };

    expect(result.compaction.summary).toContain("non-reasoning model summary");
    expect("reasoning" in (fx.modelRegistry.streamSimple.mock.calls[0]![2] as object)).toBe(false);
  });

  it("applies the summarizer thinking level to replacement-prompt requests when the model supports reasoning", async () => {
    const fx = await fixture();
    fx.alternateModel.reasoning = true;
    await writeProjectConfig(fx.cwd, {
      version: 2,
      default: specified("other/summarizer", { prompt: "summarize {{conversation}}", thinkingLevel: "high" }),
    });
    fx.replies.push(assistantResponse("replacement-prompt high summary"));

    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string } };

    expect(fx.context.thinkingLevel).toBe("off");
    expect(result.compaction.summary).toContain("replacement-prompt high summary");
    expect(fx.modelRegistry.streamSimple.mock.calls[0]![2]).toMatchObject({ reasoning: "high" });
  });

  it("keeps replacement-prompt requests without a reasoning-capable model free of a reasoning field", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, {
      version: 2,
      default: sameModel({ prompt: "summarize {{conversation}}", thinkingLevel: "high" }),
    });
    fx.replies.push(assistantResponse("chat-model prompt summary"));

    await fx.beforeCompact(compactEvent(), fx.context);

    expect(fx.modelRegistry.streamSimple.mock.calls[0]![0]).toBe(fx.chatModel);
    expect("reasoning" in (fx.modelRegistry.streamSimple.mock.calls[0]![2] as object)).toBe(false);
  });

  it("does not intercept compaction for a thinking-level-only profile", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ thinkingLevel: "high" }) });

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.find).not.toHaveBeenCalled();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });
});

type Saved = string | { summary: string; details?: unknown };

function sessionCompactEvent(saved: Saved, fromExtension: boolean, reason: "manual" | "threshold" | "overflow" = "manual") {
  return {
    type: "session_compact",
    compactionEntry: { type: "compaction", ...(typeof saved === "string" ? { summary: saved } : saved), fromHook: fromExtension },
    fromExtension,
    reason,
    willRetry: false,
  };
}

function compactFailedEvent(reason: "manual" | "threshold" | "overflow" = "manual") {
  return { type: "session_compact_failed", reason, aborted: true, willRetry: false, fromExtension: false };
}

const piSummary = "Compaction summary written by chat/chat-model, the chat model (Pi's own summary).";
const namedBy = (model: string) => `Compaction summary written by ${model}.`;
const widgetShowing = (text: string) => ["pi-controlled-compactor", [text]];

async function emit(fx: Awaited<ReturnType<typeof fixture>>, name: string, event: unknown): Promise<void> {
  const handler = fx.handlers.get(name);
  if (!handler) throw new Error(`Extension did not register a ${name} handler`);
  await handler(event, fx.context);
}

describe("compact activity status", () => {
  it("names pi as the writer for zero-config and explicit native pass-through, with no status", async () => {
    const fx = await fixture({ mode: "tui" });
    for (const reason of ["manual", "threshold", "overflow"] as const) {
      await expect(fx.beforeCompact(compactEvent({ reason }), fx.context)).resolves.toBeUndefined();
    }
    await writeProjectConfig(fx.cwd, { version: 2, default: { summarizer: { mode: "native" } } });
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    await emit(fx, "session_compact", sessionCompactEvent("native summary", false, "threshold"));
    await emit(fx, "session_compact_failed", compactFailedEvent("overflow"));
    expect(fx.ui.setStatus).not.toHaveBeenCalled();
    expect(fx.ui.setWidget.mock.calls).toEqual([widgetShowing(piSummary)]);
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("shows Auto compact with the selected model while a configured model-only summarizer runs", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    let release!: (value: ReturnType<typeof assistantResponse>) => void;
    const gated = new Promise<ReturnType<typeof assistantResponse>>((resolve) => { release = resolve; });
    fx.modelRegistry.streamSimple = vi.fn(() => replyStream(() => gated));

    const operation = fx.beforeCompact(compactEvent({ reason: "threshold" }), fx.context);
    await vi.waitFor(() => expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Auto compact (summarizer)"));
    expect(fx.ui.setStatus).toHaveBeenCalledTimes(1);

    release(assistantResponse("delayed native-prompt summary"));
    const result = await operation as { compaction: { summary: string } };
    expect(result.compaction.summary).toContain("delayed native-prompt summary");
    // The transient status stays visible until Pi confirms the persisted compaction.
    expect(fx.ui.setStatus).toHaveBeenCalledTimes(1);
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("uses a distinct Manual label only while running and clears it after Pi persists the result", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("manual compact summary"));

    const result = await fx.beforeCompact(compactEvent({ reason: "manual" }), fx.context) as { compaction: { summary: string } };
    expect(fx.ui.setStatus).toHaveBeenCalledTimes(1);
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Manual compact (summarizer)");

    await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true, "manual"));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
    expect(fx.ui.setStatus).toHaveBeenCalledTimes(2);
    expect(fx.ui.setWidget.mock.calls).toEqual([widgetShowing(namedBy("other/summarizer"))]);
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("leaves no footer after success, native pass-through, or a later session shutdown", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("earlier configured summary"));
    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string; details: unknown } };
    await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);

    await writeProjectConfig(fx.cwd, { version: 2, default: { summarizer: { mode: "native" } } });
    await expect(fx.beforeCompact(compactEvent({ reason: "threshold" }), fx.context)).resolves.toBeUndefined();
    await emit(fx, "session_compact", sessionCompactEvent("native summary", false, "threshold"));
    await emit(fx, "session_shutdown", { type: "session_shutdown", reason: "new" });
    expect(fx.ui.setStatus).toHaveBeenCalledTimes(2);
    expect(fx.ui.setWidget.mock.calls).toEqual([
      widgetShowing(namedBy("other/summarizer")), ["pi-controlled-compactor", undefined], widgetShowing(piSummary), ["pi-controlled-compactor", undefined],
    ]);
  });

  it("labels a whole-prompt profile without a model override with the current chat model id", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    fx.replies.push(assistantResponse("replacement-prompt summary"));

    const result = await fx.beforeCompact(compactEvent({ reason: "overflow" }), fx.context) as { compaction: { summary: string } };
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Auto compact (chat-model)");
    await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true, "overflow"));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
    expect(fx.ui.setWidget.mock.calls).toEqual([widgetShowing(namedBy("chat/chat-model"))]);
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("preserves the selected model ID's case in the running status", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    fx.replies.push(assistantResponse("case-sensitive model summary"));
    const mixedCaseContext = { ...fx.context, model: { ...fx.chatModel, id: "Model-MiX-2" } } as ExtensionContext;
    const result = await fx.beforeCompact(compactEvent({ reason: "threshold" }), mixedCaseContext) as { compaction: { summary: string } };
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Auto compact (Model-MiX-2)");
    await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true, "threshold"));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
  });

  it("labels a running compaction with a generic name when the configured summarizer model is unavailable", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/missing") });

    await expect(fx.beforeCompact(compactEvent({ reason: "threshold" }), fx.context)).resolves.toEqual({ cancel: true });
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Auto compact (configured summarizer)");
    await emit(fx, "session_compact_failed", compactFailedEvent("threshold"));
    expect(fx.ui.notify).toHaveBeenCalledWith("Not compacted: missing is not in your model list. Your chat is unchanged. To compact now with chat/chat-model, type /compact-once.", "error");
  });

  it("clears the status on fail-closed failures without claiming success", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    fx.replies.push(assistantResponse("", "stop"));

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Manual compact (chat-model)");
    await emit(fx, "session_compact_failed", compactFailedEvent("manual"));
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", undefined);
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor:failed", "Not compacted: switch chat model");
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("clears the status on cancellation", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });

    await expect(fx.beforeCompact(compactEvent({ signal: abortedSignal() }), fx.context)).resolves.toEqual({ cancel: true });
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Manual compact (summarizer)");
    await emit(fx, "session_compact_failed", compactFailedEvent("manual"));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
    expect(fx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("complete"), "info");
  });

  it("announces an explicit native fallback once, naming pi's writer and why", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}", failurePolicy: "native" }) });
    fx.replies.push(assistantResponse("partial", "length"));

    await expect(fx.beforeCompact(compactEvent({ reason: "threshold" }), fx.context)).resolves.toBeUndefined();
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Auto compact (chat-model)");
    await emit(fx, "session_compact", sessionCompactEvent("pi native summary", false, "threshold"));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
    expect(fx.ui.setWidget.mock.calls).toEqual([widgetShowing(
      "Compaction summary written by chat/chat-model, the chat model (Pi's own summary), because chat/chat-model wrote no summary: the reply was cut off at its length limit.",
    )]);
  });

  it("clears the status when another extension's result is persisted instead of ours", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("our summary"));
    await fx.beforeCompact(compactEvent(), fx.context);
    await emit(fx, "session_compact", sessionCompactEvent("a later extension's different summary", true, "manual"));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
    expect(fx.ui.setWidget.mock.calls).toEqual([widgetShowing(namedBy("another extension"))]);
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("clears the status on session shutdown and leaves no status behind", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    let release!: (value: ReturnType<typeof assistantResponse>) => void;
    const gated = new Promise<ReturnType<typeof assistantResponse>>((resolve) => { release = resolve; });
    fx.modelRegistry.streamSimple = vi.fn(() => replyStream(() => gated));

    const operation = fx.beforeCompact(compactEvent(), fx.context);
    await vi.waitFor(() => expect(fx.ui.setStatus).toHaveBeenCalledTimes(1));
    await emit(fx, "session_shutdown", { type: "session_shutdown", reason: "reload" });
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith("pi-controlled-compactor", undefined);
    release(assistantResponse("late summary"));
    const result = await operation as { compaction: { summary: string; details: unknown } };
    await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true, "manual"));
    expect(fx.ui.setStatus).toHaveBeenCalledTimes(2);
  });

  it("only names the writer for compact outcomes no run of its own announced", async () => {
    const fx = await fixture({ mode: "tui" });
    await emit(fx, "session_compact", sessionCompactEvent("native summary", false, "manual"));
    await emit(fx, "session_compact", sessionCompactEvent("other extension summary", true, "threshold"));
    await emit(fx, "session_compact_failed", compactFailedEvent("overflow"));
    await emit(fx, "session_shutdown", { type: "session_shutdown", reason: "quit" });
    expect(fx.ui.setStatus).not.toHaveBeenCalled();
    expect(fx.ui.setWidget.mock.calls).toEqual([
      widgetShowing(piSummary), widgetShowing(namedBy("another extension")), ["pi-controlled-compactor", undefined],
    ]);
  });

  it("names the writer in rpc without the running status, and shows nothing in json and print", async () => {
    for (const mode of ["rpc", "json", "print"] as const) {
      const fx = await fixture({ mode });
      await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
      fx.replies.push(assistantResponse("mode-gated summary"));
      const result = await fx.beforeCompact(compactEvent({ reason: "threshold" }), fx.context) as { compaction: { summary: string; details: unknown } };
      expect(result.compaction.summary).toContain("mode-gated summary");
      await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true, "threshold"));
      expect(fx.ui.setStatus.mock.calls, `mode=${mode}`).toEqual(mode === "rpc" ? [["pi-controlled-compactor:failed", undefined]] : []);
      expect(fx.ui.notify.mock.calls, `mode=${mode}`).toEqual(mode === "rpc" ? [[namedBy("other/summarizer"), "info"]] : []);
    }
  });

  it("names the designated model in a chat that has no model selected", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("summary without a chat model"));
    const context = { ...fx.context, model: undefined } as unknown as ExtensionContext;
    const result = await fx.beforeCompact(compactEvent(), context) as { compaction: { summary: string; details: unknown } };
    await fx.handlers.get("session_compact")!(sessionCompactEvent(result.compaction, true), context);
    expect(fx.ui.notify.mock.calls).toEqual([[namedBy("other/summarizer"), "info"]]);
  });

  it("keeps compaction results intact when UI calls fail", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("summary despite broken footer"));
    const brokenStatusUi = { notify: vi.fn(), setStatus: vi.fn(() => { throw new Error("footer unavailable"); }) };

    const result = await fx.beforeCompact(compactEvent(), { ...fx.context, ui: brokenStatusUi } as unknown as ExtensionContext) as { compaction: { summary: string } };
    expect(result.compaction.summary).toContain("summary despite broken footer");
    expect(brokenStatusUi.setStatus).toHaveBeenCalledTimes(1);

    const brokenCompletionUi = { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn(() => { throw new Error("footer unavailable"); }) };
    const compactHandler = fx.handlers.get("session_compact")!;
    expect(() => compactHandler(sessionCompactEvent(result.compaction, true, "manual"), {
      ...fx.context,
      ui: brokenCompletionUi,
    } as unknown as ExtensionContext)).not.toThrow();
    expect(brokenCompletionUi.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", undefined);
  });
});

describe("the recovery section of a plugin summary", () => {
  it("is rebuilt from the session's own entries on a second compaction, and a session with no file says so", async () => {
    const fx = await fixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: specified("other/summarizer") });
    const session = SessionManager.inMemory(fx.cwd);
    const say = (content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>) => session.appendMessage({ role: "user", content, timestamp: 1 });
    const compactUpTo = async (keptId: string, previousSummary?: string) => {
      fx.replies.push(assistantResponse("what happened so far"));
      const { compaction } = await fx.beforeCompact(
        compactEvent({ branchEntries: session.getBranch(), preparation: preparation({ firstKeptEntryId: keptId, previousSummary }) }),
        { ...fx.context, sessionManager: session } as unknown as ExtensionContext,
      ) as { compaction: { summary: string } };
      session.appendCompaction(compaction.summary, keptId, 128, undefined, true);
      return compaction.summary;
    };

    say("Forget this once it no longer fits.");
    for (const bed of "ABCDEFGH") say(`Bed ${bed}: ${"compost ".repeat(130)}`);
    session.appendMessage(assistantResponse("Noted: eight beds.") as unknown as Parameters<SessionManager["appendMessage"]>[0]);
    say([{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "Never water after noon." }]);
    say("Never water after noon.");
    session.appendContextEdit(say("The shed code is 4417."), null);
    session.appendContextEdit(say("Use the south bed."), { content: "Use the north bed." });
    const first = await compactUpTo(say("What is planted where?"));

    expect(beforeRecovery(first)).toContain("what happened so far");
    expect(first).toContain("Transcript: none, this session is not saved.");
    expect(first.match(/^> Never water after noon\.$/gm)).toHaveLength(1);
    expect(first).toContain(" [cut]\n");
    expect(first).not.toContain("Forget this once it no longer fits.");
    expect(first).not.toContain("4417");
    expect(first).toContain("> Use the north bed.");
    expect(first).not.toContain("south bed");
    expect(first).not.toContain("> Noted: eight beds.");

    say("Move the beans to bed C.");
    const second = await compactUpTo(say("And the peas?"), first);

    expect(second.match(/^<context-recovery>$/gm)).toHaveLength(1);
    expect(second).toContain("> Move the beans to bed C.\nSummary written by other/summarizer.\n</context-recovery>");
    expect(JSON.stringify(fx.modelRegistry.streamSimple.mock.calls[1]![1])).not.toContain("Compacted user messages");
  });
});

describe("the failure line", () => {
  const footer = (text: string | undefined) => ["pi-controlled-compactor:failed", text];
  const offered = (fx: Awaited<ReturnType<typeof fixture>>) => fx.ui.select.mock.lastCall;

  it("says which model failed, pi's own included, and goes once a compaction succeeds", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.modelRegistry.streamSimple.mockReturnValueOnce(replyStream<never>(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:1"); }));
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
    await emit(fx, "session_compact_failed", compactFailedEvent());
    expect(offered(fx)).toEqual([
      "Not compacted: other/summarizer is not answering\nYour chat is unchanged. Compacting once with chat/chat-model changes no setting.",
      ["Try other/summarizer again", "Compact once with chat/chat-model, this chat's own model", "Not now"],
    ]);
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith(...footer("Not compacted: type /compact-once"));

    await writeProjectConfig(fx.cwd, { version: 2, default: { summarizer: { mode: "native" } } });
    await fx.beforeCompact(compactEvent(), fx.context);
    await emit(fx, "session_compact_failed", { ...compactFailedEvent(), aborted: false, errorMessage: "Summarization failed: 529 overloaded" });
    expect(offered(fx)).toEqual([
      "Not compacted: chat/chat-model answered with an error\nYour chat is unchanged. Switch this chat's model, then type /compact-once.",
      ["Try chat/chat-model again", "Not now"],
    ]);

    await fx.beforeCompact(compactEvent(), fx.context);
    await emit(fx, "session_compact", sessionCompactEvent("pi native summary", false));
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith(...footer(undefined));
    expect(fx.ui.setWidget).toHaveBeenCalledWith("Compaction", undefined);
  });

  it("says a summary pi could not save was not stored", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    await emit(fx, "session_compact_failed", { ...compactFailedEvent(), aborted: false, errorMessage: "Compaction failed: nothing to compact" });
    expect(fx.ui.select).not.toHaveBeenCalled();

    await fx.beforeCompact(compactEvent(), fx.context);
    await emit(fx, "session_compact_failed", { ...compactFailedEvent(), aborted: false, fromExtension: true, errorMessage: "Compaction failed: ENOSPC: no space left on device, write" });

    expect(offered(fx)).toEqual(["Not compacted: the summary could not be saved\nYour chat is unchanged.", ["Try other/summarizer again", "Not now"]]);
    expect(fx.ui.setStatus).toHaveBeenLastCalledWith(...footer("Not compacted: type /compact"));
  });

  // A complete summary is never refused for its length.
  it("saves a complete replacement summary longer than 32,000 characters", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { prompt: "summarize {{conversation}}" }) });
    fx.replies.push(assistantResponse("x".repeat(40_000)));

    const result = await fx.beforeCompact(compactEvent(), fx.context) as { compaction: { summary: string } };

    expect(result.compaction.summary).toContain("x".repeat(40_000));
    expect(fx.modelRegistry.streamSimple).toHaveBeenCalledOnce();
    expect(fx.ui.select).not.toHaveBeenCalled();
  });

  it("names a virtual chat model as a route", async () => {
    const fx = await fixture({ mode: "rpc" });
    const context = { ...fx.context, model: { ...fakeModel("router", "auto"), api: "pi-virtual" } } as unknown as ExtensionContext;
    await fx.beforeCompact(compactEvent(), context);
    await fx.handlers.get("session_compact")!(sessionCompactEvent("pi native summary", false), context);

    expect(fx.ui.notify.mock.calls).toEqual([["Compaction summary written by the route router/auto, the chat model (Pi's own summary).", "info"]]);
  });

  it("gives both reasons when pi fails after the configured model did", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { failurePolicy: "native" }) });
    fx.replies.push(assistantResponse("", "stop"));
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    await emit(fx, "session_compact_failed", { ...compactFailedEvent(), aborted: false, errorMessage: "Summarization failed: Connection error." });

    expect(offered(fx)).toEqual([
      "Not compacted: chat/chat-model is not answering\nTried first: other/summarizer's reply was cut off or empty.\nYour chat is unchanged. Switch this chat's model, then type /compact-once.",
      ["Try other/summarizer again", "Not now"],
    ]);
  });

  it("with failurePolicy native, a request that fails outright is named on pi's writer line", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer", { failurePolicy: "native" }) });
    fx.modelRegistry.streamSimple.mockReturnValueOnce(replyStream<never>(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:1"); }));

    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    await emit(fx, "session_compact", sessionCompactEvent("pi native summary", false));

    expect(fx.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/because the request to other\/summarizer failed\.$/), "warning");
  });

  it("offers only another try when there is no chat model to fall back on", async () => {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    const context = { ...fx.context, model: undefined } as unknown as ExtensionContext;

    await expect(fx.beforeCompact(compactEvent(), context)).resolves.toEqual({ cancel: true });
    await fx.handlers.get("session_compact_failed")!(compactFailedEvent(), context);

    expect(fx.ui.select.mock.lastCall).toEqual(["Not compacted: the summary model answered with an error\nYour chat is unchanged.", ["Try again", "Not now"]]);
  });

  it("is not drawn, and nothing is said, in json and print", async () => {
    for (const mode of ["json", "print"] as const) {
      const fx = await fixture({ mode });
      await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/missing") });
      await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
      await emit(fx, "session_compact_failed", compactFailedEvent());
      for (const channel of [fx.ui.setStatus, fx.ui.notify, fx.ui.select, fx.ui.setWidget]) {
        expect(channel, `mode=${mode}`).not.toHaveBeenCalled();
      }
    }
  });
});

// A long note is shortened and the person is told, never refused; listed paths are checked.
describe("the handover note the extension saves", () => {
  async function compactedWith(replies: ReturnType<typeof assistantResponse>[], event = compactEvent()) {
    const fx = await fixture({ mode: "rpc" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(...replies);
    const result = await fx.beforeCompact(event, fx.context) as { compaction: { summary: string; usage: ReturnType<typeof usage>; details: unknown } };
    await emit(fx, "session_compact", sessionCompactEvent(result.compaction, true));
    return { note: beforeRecovery(result.compaction.summary), usage: result.compaction.usage, told: fx.ui.notify.mock.calls.at(-1)![0] as string };
  }

  it.each([
    ["a shorter one", assistantResponse("short note"), "short note", "The summary was shortened from 60,000 to 10 characters."],
    ["one still too long", assistantResponse("b".repeat(55_000)), "b".repeat(55_000), "The summary was shortened from 60,000 to 55,000 characters, still over the 50,000 character limit."],
    ["a cut-off one", assistantResponse("half", "length"), "a".repeat(60_000), "The summary is 60,000 characters, over the 50,000 character limit. Asking once for a shorter one gave none, so it was saved whole."],
  ])("saves the right note and says what happened when asking again gives %s", async (_name, second, kept, said) => {
    const { note, told } = await compactedWith([assistantResponse("a".repeat(60_000)), second]);
    expect(note.startsWith(`${kept}\n\n<read-files>`)).toBe(true);
    expect(told).toBe(`Compaction summary written by other/summarizer. ${said}`);
  });

  it("counts both requests in the usage of a shortened note", async () => {
    const shortened = await compactedWith([assistantResponse("a".repeat(60_000)), assistantResponse("short note")]);
    expect(shortened.usage).toEqual({ ...usage(24, 8) });
  });

  it("marks a Read first path the input never showed and keeps one whose folder and file both appear", async () => {
    const messagesToSummarize = [{ role: "user", content: "The docs/memory folder holds log.md and notes.md", timestamp: 1 }];
    const reply = "## Read first\n- `docs/memory/log.md` log\n- `docs/memory/` folder\n- `invented.md` none";
    const { note } = await compactedWith([assistantResponse(reply)], compactEvent({ preparation: preparation({ messagesToSummarize }) }));
    expect(note).toContain("- `docs/memory/log.md` log\n- `docs/memory/` folder\n- `invented.md` (path not found in the conversation) none");
  });

  it("refuses a reply that holds nothing but file lists", async () => {
    const fx = await fixture({ mode: "tui" });
    await writeProjectConfig(fx.cwd, { version: 2, default: specified("other/summarizer") });
    fx.replies.push(assistantResponse("<read-files>\nsrc/a.ts\n</read-files>"));
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toEqual({ cancel: true });
  });

  it("keeps the files of an earlier compaction in a one-time run that uses Pi's prompt", async () => {
    const fx = await fixture();
    const earlier = { type: "compaction", id: "c1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", summary: "earlier", firstKeptEntryId: "keep-1", tokensBefore: 512, fromHook: true, details: { readFiles: ["older-read.ts"], modifiedFiles: ["older-write.ts"] } };
    await compactOnce(fx);
    const result = await fx.beforeCompact(compactEvent({ branchEntries: [earlier] }), fx.context) as { compaction: { details: { readFiles: string[]; modifiedFiles: string[] } } };
    expect(result.compaction.details.readFiles).toEqual(["older-read.ts", "src/a.ts"]);
    expect(result.compaction.details.modifiedFiles).toEqual(["older-write.ts", "src/b.ts"]);
  });

  it("leaves a one-time run to Pi when the chat does not fit the size check for Pi's prompt", async () => {
    const fx = await fixture();
    fx.chatModel.contextWindow = 128;
    await compactOnce(fx);
    await expect(fx.beforeCompact(compactEvent(), fx.context)).resolves.toBeUndefined();
    expect(fx.modelRegistry.streamSimple).not.toHaveBeenCalled();
  });
});

describe("the port a custom summarizer receives", () => {
  it("has the two members the summarizer uses and no compact, and calling them leaves pi's compact alone", async () => {
    const fx = await fixture();
    await writeProjectConfig(fx.cwd, { version: 2, default: sameModel({ prompt: "summarize {{conversation}}" }) });
    const compact = vi.fn();
    Object.assign(fx.context, { compact });
    let received: { session: Record<string, unknown>; model: unknown } | undefined;
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
    const api = {
      on: vi.fn((name: string, handler: (ev: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); return () => undefined; }),
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
    } as unknown as ExtensionAPI;
    const summarize = async (request: unknown) => {
      received = request as typeof received;
      return { summary: "custom summary", firstKeptEntryId: "keep-1", tokensBefore: 128 };
    };
    registerControlledCompactor(api, { summarize }, { agentDir: fx.agentDir });

    const result = await handlers.get("session_before_compact")!(compactEvent(), fx.context) as { compaction: { summary: string } };
    expect(beforeRecovery(result.compaction.summary)).toBe("custom summary");
    expect(received?.model).toBe(fx.chatModel);
    const session = received!.session;
    expect(Object.keys(session).sort()).toEqual(["streamSimple", "thinkingLevel"]);
    expect("compact" in session).toBe(false);
    expect(Object.getPrototypeOf(session)).toBe(Object.prototype);
    for (const member of Object.values(session)) await (member as (...args: unknown[]) => unknown)(fx.chatModel, {}, {});
    expect(compact).not.toHaveBeenCalled();
  });
});

describe("idle compaction after the prompt cache goes cold", () => {
  afterEach(() => vi.useRealTimers());

  async function idleFixture(options: { mode?: ExtensionMode; tokens?: number | null; idle?: boolean } = {}) {
    const fx = await fixture({ mode: options.mode ?? "tui" });
    const compact = vi.fn();
    Object.assign(fx.context, {
      isIdle: vi.fn(() => options.idle ?? true),
      hasPendingMessages: vi.fn(() => false),
      getContextUsage: vi.fn(() => ({ tokens: options.tokens === undefined ? 300_000 : options.tokens, contextWindow: 872_000, percent: null })),
      compact,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const handler = (name: string) => fx.handlers.get(name)!;
    const endRun = () => handler("agent_end")({ type: "agent_end", messages: [] }, fx.context) as Promise<void>;
    return { ...fx, compact, handler, endRun };
  }

  it("does nothing without an idle policy", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: specified("other/summarizer") });
    await fx.endRun();
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(fx.compact).not.toHaveBeenCalled();
  });

  it("compacts once after the configured idle time and labels the running compaction", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, models: { "chat/chat-model": { ...specified("other/summarizer"), idle: { afterIdleMinutes: 10, minContextTokens: 100_000 } } } });
    await fx.endRun();
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(fx.compact).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fx.compact).toHaveBeenCalledTimes(1);
    expect(fx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Compacting 300000 context tokens"), "info");

    fx.replies.push(assistantResponse("idle summary"));
    const result = await fx.beforeCompact(compactEvent({ reason: "manual" }), fx.context) as { compaction: { summary: string } };
    expect(result.compaction.summary).toContain("idle summary");
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Idle compact (summarizer)");
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(fx.compact).toHaveBeenCalledTimes(1);
  });

  it("is cancelled by new activity, a model change, or shutdown before it fires", async () => {
    for (const name of ["agent_start", "input", "model_select", "session_shutdown"]) {
      const fx = await idleFixture();
      await writeUserConfig(fx.agentDir, { version: 2, default: { idle: { afterIdleMinutes: 5 } } });
      await fx.endRun();
      vi.advanceTimersByTime(4 * 60_000);
      fx.handler(name)({ type: name }, fx.context);
      vi.advanceTimersByTime(60 * 60_000);
      expect(fx.compact, name).not.toHaveBeenCalled();
      vi.useRealTimers();
    }
  });

  it("skips small contexts, busy sessions, unknown usage, and print/json runs", async () => {
    const cases = [{ tokens: 49_999 }, { idle: false }, { tokens: null }, { mode: "print" as const }, { mode: "json" as const }];
    for (const options of cases) {
      const fx = await idleFixture(options);
      await writeUserConfig(fx.agentDir, { version: 2, default: { idle: { afterIdleMinutes: 5 } } });
      await fx.endRun();
      vi.advanceTimersByTime(60 * 60_000);
      expect(fx.compact, JSON.stringify(options)).not.toHaveBeenCalled();
      vi.useRealTimers();
    }
  });

  it("leaves pi's compact alone in these handlers and in the profile and idle commands", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: { idle: { afterIdleMinutes: 5 } } });
    for (const name of ["session_compact", "session_compact_failed", "session_shutdown", "agent_start", "input", "model_select"]) {
      fx.handler(name)({ type: name, fromExtension: false, compactionEntry: {} }, fx.context);
    }
    await fx.beforeCompact(compactEvent(), fx.context);
    for (const args of ["native", "reset"]) await fx.command.handler(args, fx.context as never);
    for (const args of ["status", "on 5", "off", "on 5"]) await fx.commands.get("compact-idle")!.handler(args, fx.context as never);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(fx.compact).not.toHaveBeenCalled();

    await fx.endRun();
    vi.advanceTimersByTime(5 * 60_000);
    expect(fx.compact).toHaveBeenCalledTimes(1);
  });

  it("reports a real idle compaction failure but not a fail-closed cancellation", async () => {
    const fx = await idleFixture({ mode: "rpc" });
    await writeUserConfig(fx.agentDir, { version: 2, default: { idle: { afterIdleMinutes: 5 } } });
    for (const [message, reported] of [["Compaction cancelled", false], ["Codex error: overloaded", true]] as const) {
      fx.compact.mockClear();
      fx.ui.notify.mockClear();
      await fx.endRun();
      vi.advanceTimersByTime(5 * 60_000);
      const options = fx.compact.mock.calls[0]![0] as { onError: (error: Error) => void };
      options.onError(new Error(message));
      const warned = fx.ui.notify.mock.calls.some(([text, level]) => level === "warning" && String(text).includes(message));
      expect(warned, message).toBe(reported);
    }
  });

  it("labels only the compaction the timer started: once pi reports it done, the next one is an ordinary compaction", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: { ...specified("other/summarizer"), idle: { afterIdleMinutes: 5, minContextTokens: 1 } } });
    await fx.endRun();
    vi.advanceTimersByTime(5 * 60_000);
    expect(fx.compact).toHaveBeenCalledTimes(1);
    (fx.compact.mock.calls[0]![0] as { onComplete: () => void }).onComplete();

    fx.replies.push(assistantResponse("later summary"));
    await fx.beforeCompact(compactEvent(), fx.context);
    expect(fx.ui.setStatus).toHaveBeenCalledWith("pi-controlled-compactor", "Manual compact (summarizer)");
    expect(fx.ui.setStatus).not.toHaveBeenCalledWith("pi-controlled-compactor", expect.stringContaining("Idle compact"));
  });

  it("schedules nothing and says nothing when the configuration cannot be read at the end of a run", async () => {
    const fx = await idleFixture();
    await mkdir(fx.agentDir, { recursive: true });
    await writeFile(join(fx.agentDir, "pi-controlled-compactor.json"), "{invalid", "utf8");
    await fx.endRun();
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(fx.compact).not.toHaveBeenCalled();
    expect(fx.ui.notify).not.toHaveBeenCalled();
  });

  it("follows the session's /compact-profile choice: a named profile or native", async () => {
    for (const [profile, expected] of [[undefined, 1], ["quiet", 0], ["native", 0]] as const) {
      const fx = await idleFixture();
      await writeUserConfig(fx.agentDir, {
        version: 2,
        models: { "chat/chat-model": { idle: { afterIdleMinutes: 5 } } },
        profiles: { quiet: { idle: { enabled: false } } },
      });
      if (profile) fx.sessionEntries.push({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile } });
      await fx.endRun();
      vi.advanceTimersByTime(5 * 60_000);
      expect(fx.compact, String(profile)).toHaveBeenCalledTimes(expected);
      vi.useRealTimers();
    }
  });

  it("/compact-idle on|off writes only the global default and keeps every other setting", async () => {
    const fx = await idleFixture();
    const run = (args: string) => fx.commands.get("compact-idle")!.handler(args, fx.context as never);
    const file = join(fx.agentDir, "pi-controlled-compactor.json");
    const read = async () => JSON.parse(await readFile(file, "utf8"));

    await run("on");
    expect(await read()).toEqual({ version: 2, default: { idle: { enabled: true } } });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(fx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("all chats: on, after 60 min idle"), "info");
    await fx.endRun();
    vi.advanceTimersByTime(60 * 60_000);
    expect(fx.compact).toHaveBeenCalledTimes(1);

    await writeUserConfig(fx.agentDir, {
      version: 2,
      default: { ...specified("other/summarizer"), idle: { minContextTokens: 1000 } },
      models: { "x/y": sameModel({ prompt: "Summarize {{conversation}}" }) },
    });
    await run("on 30");
    expect(await read()).toEqual({
      version: 2,
      default: { ...specified("other/summarizer"), idle: { minContextTokens: 1000, enabled: true, afterIdleMinutes: 30 } },
      models: { "x/y": sameModel({ prompt: "Summarize {{conversation}}" }) },
    });
    await run("off");
    expect((await read()).default.idle).toEqual({ minContextTokens: 1000, enabled: false, afterIdleMinutes: 30 });
    expect(fx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("all chats: off"), "info");
    fx.compact.mockClear();
    await fx.endRun();
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(fx.compact).not.toHaveBeenCalled();
  });

  it("/compact-idle keeps the permissions of an existing config file", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: specified("other/summarizer") });
    const file = join(fx.agentDir, "pi-controlled-compactor.json");
    await chmod(file, 0o664);

    const previousUmask = process.umask(0o022);
    try {
      await fx.commands.get("compact-idle")!.handler("on", fx.context as never);
    } finally {
      process.umask(previousUmask);
    }

    expect((await stat(file)).mode & 0o777).toBe(0o664);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 2, default: { ...specified("other/summarizer"), idle: { enabled: true } } });
  });

  it("/compact-idle status names a higher layer that overrides the global setting", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: { idle: {} }, models: { "chat/chat-model": { idle: { enabled: false } } } });
    await fx.commands.get("compact-idle")!.handler("", fx.context as never);
    const text = String(fx.ui.notify.mock.calls.at(-1)![0]);
    expect(text).toContain("all chats: on, after 60 min idle, at least 50000 context tokens");
    expect(text).toContain("This session (chat/chat-model): off, set by models.chat/chat-model");
  });

  it("/compact-idle status names a native session, refuses an unknown profile, and says so when there is no chat model", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: { idle: { afterIdleMinutes: 20 } } });
    const status = async () => {
      await fx.commands.get("compact-idle")!.handler("status", fx.context as never);
      return fx.ui.notify.mock.calls.at(-1)!;
    };
    const select = (profile: string) => {
      fx.sessionEntries.length = 0;
      fx.sessionEntries.push({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile } });
    };

    select("native");
    expect(String((await status())[0]).split("\n")[1]).toBe("This session (chat/chat-model): off, set by session profile native.");
    select("gone");
    expect(await status()).toEqual(['Could not read idle compaction: Unknown compaction profile "gone"', "error"]);
    fx.sessionEntries.length = 0;
    (fx.context as unknown as { model: undefined }).model = undefined;
    expect(String((await status())[0]).split("\n")[1]).toBe("This session (no model): on, after 20 min idle, at least 50000 context tokens.");
  });

  it("/compact-idle never overwrites an invalid file and rejects bad arguments", async () => {
    const fx = await idleFixture();
    const run = (args: string) => fx.commands.get("compact-idle")!.handler(args, fx.context as never);
    await mkdir(fx.agentDir, { recursive: true });
    const file = join(fx.agentDir, "pi-controlled-compactor.json");
    await writeFile(file, "{ broken", "utf8");
    await run("on");
    expect(await readFile(file, "utf8")).toBe("{ broken");
    expect(fx.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/Could not change idle compaction: .*not valid JSON/), "error");
    for (const args of ["on 0", "on soon", "off 5", "maybe", "on 5 6"]) {
      await run(args);
      expect(fx.ui.notify, args).toHaveBeenLastCalledWith(expect.stringMatching(/Usage|1 to 1440/), "error");
    }
    expect(await readFile(file, "utf8")).toBe("{ broken");
  });

  it("ignores a stale context instead of throwing from the timer", async () => {
    const fx = await idleFixture();
    await writeUserConfig(fx.agentDir, { version: 2, default: { idle: { afterIdleMinutes: 5 } } });
    await fx.endRun();
    (fx.context as unknown as { isIdle: () => boolean }).isIdle = () => { throw new Error("stale extension context"); };
    expect(() => vi.advanceTimersByTime(5 * 60_000)).not.toThrow();
    expect(fx.compact).not.toHaveBeenCalled();
  });
});
