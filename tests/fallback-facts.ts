// Intent (the user's ask): when a listed model cannot write the summary, the next listed one does, and the person can
// see who wrote it and why the others did not. Node's runner and vitest each hold their own coverage floor.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  appendConversation,
  createOfflineCompactionHarness,
  fauxAssistantMessage,
  getCompactionEntries,
  OFFLINE_MODEL_ID,
  OFFLINE_PROVIDER_ID,
} from "./offline-compaction-harness.ts";
import { registerControlledCompactor } from "../src/index.ts";
import { attemptAfter, FIRST_ATTEMPT } from "../src/core/attempts.ts";
import { failureWords, reasonFromReply, type FailureReason } from "../src/core/failure.ts";
import { watchSilence } from "../src/pi/idle-compact.ts";
import { summarizeWithPiPrompt, promptSummaryAdapter, type SummarizerPort } from "../src/pi/summary-adapter.ts";
import { abortedSignal, assistantResponse, compactEvent, fakeModel, replyStream } from "./compaction-fakes.ts";

const STALE = "The models changed after you asked for that. Nothing was compacted.";

const summary = (text: string) => () => fauxAssistantMessage(text);
const down = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." });
const broken = () => fauxAssistantMessage("HALF_A_SUMMARY", { stopReason: "error", errorMessage: "500 stand-in server error" });
const silent = () => new Promise<never>(() => undefined);

interface Stand {
  id: string;
  contextWindow?: number;
  replies?: FauxResponseStep[];
  signedOut?: boolean;
}

interface Options {
  stands: Stand[];
  settings?: Record<string, unknown>;
  listed?: string[];
  answers?: Array<string | (() => Promise<string>)>;
  mode?: "rpc" | "tui";
  /** How the host takes a request for a window: it builds it at once unless this says otherwise. */
  windowHost?: (build: () => Promise<undefined>) => Promise<undefined>;
}

/** A window the extension opened: its lines, whether it is still up, a key press, and the host's own close button. */
interface Window {
  lines: string[];
  open: boolean;
  press(key: string): void;
  hostClose(): void;
}

/** Each runner lends its fake `setTimeout`, so a minute of silence does not take a minute. */
export interface Clock {
  fake(): void;
  tick(ms: number): void;
  real(): void;
}

const keyOf = (id: string) => (id.includes("/") ? id : `${id}-provider/${id}`);

async function start(options: Options) {
  const listed = options.listed ?? options.stands.map(({ id }) => keyOf(id));
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    createExtensions: (paths) => [{
      name: "controlled-compactor-fallback",
      hidden: true,
      factory(pi: ExtensionAPI) {
        registerControlledCompactor(pi, undefined, { agentDir: paths.agentDir });
      },
    }],
  });
  const stands = new Map(options.stands.map(({ id, contextWindow = 32_000, replies = [], signedOut = false }) => {
    const faux = fauxProvider({ provider: `${id}-provider`, api: `${id}-api`, models: [{ id, contextWindow, maxTokens: 2_048 }] });
    const signedIn = faux.provider.auth;
    const auth = signedOut ? { apiKey: { name: "Faux", resolve: async () => undefined } } : signedIn;
    harness.modelRuntime.registerNativeProvider({ ...faux.provider, auth });
    faux.setResponses(replies);
    return [id, faux];
  }));
  const settingsFile = join(harness.cwd, ".pi", "pi-controlled-compactor.json");
  const save = (models: string[]) =>
    writeFile(settingsFile, JSON.stringify({ version: 2, default: { summarizer: options.settings?.["mode"] === "same-model" ? options.settings : { mode: "specified", models, ...options.settings } } }), "utf8");
  await mkdir(join(harness.cwd, ".pi"), { recursive: true });
  await writeFile(join(harness.cwd, ".pi", "settings.json"), "{}", "utf8");
  await save(listed);

  const boxes: Array<[string, string[]]> = [];
  const notices: Array<[string, string]> = [];
  const answers = [...(options.answers ?? [])];
  let note: string[] | undefined;
  let waiting: string[] | undefined;
  const windows: Window[] = [];
  const build = (factory: (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void; invalidate(): void }) =>
    new Promise<undefined>((resolve) => {
      const window: Window = { lines: [], open: true, press: () => undefined, hostClose: () => undefined };
      const done = () => {
        window.open = false;
        resolve(undefined);
      };
      const component = factory(undefined, undefined, undefined, done);
      // pi drops a component's cached drawing this way when the theme changes.
      component.invalidate();
      window.lines = component.render(80);
      window.press = (key) => component.handleInput(key);
      window.hostClose = done;
      windows.push(window);
    });
  const host = options.windowHost ?? ((open) => open());
  const custom = (factory: Parameters<typeof build>[0]) => host(() => build(factory));
  const ui = {
    custom,
    select: async (title: string, choices: string[]) => {
      boxes.push([title, choices]);
      const answer = answers.shift();
      return typeof answer === "function" ? answer() : answer;
    },
    notify: (message: string, level: string) => { notices.push([message, level]); },
    setStatus: () => undefined,
    setWidget: (key: string, lines: string[] | undefined) => {
      if (key === "Compaction") note = lines;
      if (key === "Summary model") waiting = lines;
    },
    setWorkingMessage: () => undefined,
    onTerminalInput: () => () => undefined,
    get theme() { return {} as never; },
  } as unknown as ExtensionUIContext;
  await harness.session.bindExtensions({ uiContext: ui, mode: options.mode ?? "rpc" });
  let ended = 0;
  harness.session.subscribe((event) => {
    if (event.type === "compaction_end") ended++;
  });
  appendConversation(harness, [
    { user: "first topic ".repeat(8), assistant: "noted ".repeat(20) },
    { user: "retained recent input", assistant: "retained recent tail" },
  ]);
  const calls = (id: string) => stands.get(id)!.state.callCount;
  return {
    stand: (id: string) => stands.get(id)!,
    harness,
    boxes,
    notices,
    note: () => note,
    waiting: () => waiting,
    windows,
    calls,
    save,
    compactions: (count: number) => until(`compaction ${count} to end`, () => ended >= count),
    entry: () => getCompactionEntries(harness).at(-1),
  };
}

async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const OWN_PROMPT = { prompt: "Summarize {{conversation}}" };

/** A reply the test sends when it chooses. */
function held() {
  let send!: (reply: ReturnType<typeof fauxAssistantMessage>) => void;
  const reply = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { send = resolve; });
  return { step: () => reply, send };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

const ENTER = "\r";
const ESCAPE = "\x1b";

export function defineFallbackFacts(test: (name: string, run: () => Promise<void>) => void, clock: Clock): void {
  const pass = async (ms: number) => {
    await settle();
    clock.tick(ms);
    await settle();
  };
  /** Runs `body` on the fake clock against a fresh chat. */
  const timed = async (options: Options, body: (run: Awaited<ReturnType<typeof start>>) => Promise<void>) => {
    const run = await start(options);
    clock.fake();
    try {
      await body(run);
    } finally {
      clock.real();
      await run.harness.close();
    }
  };

  test("each failure kind is either asked again up to the limit or passed to the next listed model", () => {
    const askedAgain: Record<FailureReason, boolean> = {
      unreachable: true,
      errored: true,
      // The person's choice: neither is retried, a short rate limit included.
      limit: false,
      credit: false,
      cut: true,
      silent: false,
      stopped: false,
      large: false,
      "sign-in": false,
      missing: false,
      unsaved: false,
      settings: false,
      "settings-unblocked": false,
    };
    const limits = { models: 2, retries: 2 };
    for (const [reason, again] of Object.entries(askedAgain) as Array<[FailureReason, boolean]>) {
      assert.deepEqual(attemptAfter(FIRST_ATTEMPT, reason, limits), again ? { model: 0, retried: 1 } : { model: 1, retried: 0 }, reason);
      assert.deepEqual(attemptAfter({ model: 0, retried: 2 }, reason, limits), { model: 1, retried: 0 }, reason);
      assert.equal(attemptAfter({ model: 1, retried: 2 }, reason, limits), undefined, reason);
    }
    return Promise.resolve();
  });

  test("an erroring model is asked three times with a pause, then the next listed one writes and is named with why", async () => {
    const run = await start({ settings: OWN_PROMPT, stands: [{ id: "first", replies: [broken, broken, broken] }, { id: "second", replies: [summary("BY_SECOND")] }] });
    try {
      const began = Date.now();
      await run.harness.session.compact();

      assert.ok(Date.now() - began >= 1_950, "two pauses of one second");
      assert.deepEqual([run.calls("first"), run.calls("second"), run.harness.provider.state.callCount], [3, 1, 0]);
      assert.equal(getCompactionEntries(run.harness).length, 1);
      assert.match(run.entry()!.summary, /^BY_SECOND[\s\S]*Summary written by second-provider\/second\./);
      assert.doesNotMatch(run.entry()!.summary, /HALF_A_SUMMARY/);
      assert.deepEqual(run.notices, [["Compaction summary written by second-provider/second. Skipped: first answered with an error.", "warning"]]);
    } finally {
      await run.harness.close();
    }
  });

  test("a note too long is shortened by the model that wrote it, and no other listed model is asked", async () => {
    const run = await start({
      settings: OWN_PROMPT,
      stands: [{ id: "first", replies: [summary("a".repeat(50_001)), summary("SHORTENED")] }, { id: "second" }],
    });
    try {
      await run.harness.session.compact();

      assert.deepEqual([run.calls("first"), run.calls("second")], [2, 0]);
      assert.match(run.entry()!.summary, /^SHORTENED/);
      assert.equal(
        run.notices[0]![0],
        "Compaction summary written by first-provider/first. The summary was shortened from 50,001 to 9 characters.",
      );
    } finally {
      await run.harness.close();
    }
  });

  test("an unlisted, an unsigned and a too-small model are passed over without a request, and summaryRetries is obeyed", async () => {
    const run = await start({
      settings: { ...OWN_PROMPT, summaryRetries: 0 },
      listed: ["ghost/model", keyOf("locked"), keyOf("tiny"), keyOf("failing"), keyOf("last")],
      stands: [
        { id: "locked", signedOut: true },
        { id: "tiny", contextWindow: 100 },
        { id: "failing", replies: [down] },
        { id: "last", replies: [summary("BY_LAST")] },
      ],
    });
    try {
      await run.harness.session.compact();

      assert.deepEqual([run.calls("locked"), run.calls("tiny"), run.calls("failing"), run.calls("last")], [0, 0, 1, 1]);
      assert.equal(
        run.notices[0]![0],
        "Compaction summary written by last-provider/last. Skipped: model is not in your model list. locked has no sign-in. This chat is too large for tiny. failing is not answering.",
      );
    } finally {
      await run.harness.close();
    }
  });

  test("a model that sends nothing is left after the silence limit, once, though it ignores being stopped", async () => {
    const run = await start({ settings: { silenceTimeoutSeconds: 1 }, stands: [{ id: "first", replies: [silent] }, { id: "second", replies: [summary("BY_SECOND")] }] });
    try {
      const began = Date.now();
      await run.harness.session.compact();

      assert.ok(Date.now() - began >= 950, "not before the limit");
      assert.equal(run.calls("first"), 1);
      assert.match(run.entry()!.summary, /BY_SECOND/);
      assert.equal(run.notices[0]![0], "Compaction summary written by second-provider/second. Skipped: first sent nothing in time.");
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once keeps the set silence limit for the chat model and asks it once", async () => {
    const run = await start({ settings: { ...OWN_PROMPT, silenceTimeoutSeconds: 1 }, stands: [{ id: "first" }] });
    try {
      run.harness.provider.setResponses([silent, summary("BY_A_RETRY")]);
      await run.harness.session.prompt("/compact-once");
      await until("the box", () => run.boxes.length === 1);

      assert.equal(run.boxes[0]![0].split("\n")[0], `Not compacted: ${run.harness.model.name} sent nothing in time`);
      assert.equal(run.harness.provider.state.callCount, 1);
      assert.equal(run.calls("first"), 0);
    } finally {
      await run.harness.close();
    }
  });

  // The person's silence setting holds even where /compact-once falls back to Pi's own prompt.
  test("/compact-once keeps the set silence limit with no summary model and no prompt", async () => {
    const run = await start({ settings: { mode: "same-model", silenceTimeoutSeconds: 1 }, stands: [] });
    try {
      run.harness.provider.setResponses([silent]);
      await run.harness.session.prompt("/compact-once");
      await until("the box", () => run.boxes.length === 1);

      assert.equal(run.boxes[0]![0].split("\n")[0], `Not compacted: ${run.harness.model.name} sent nothing in time`);
    } finally {
      await run.harness.close();
    }
  });

  test("Escape stops the request in hand, asks no other model and leaves the chat as it was", async () => {
    const run = await start({ settings: OWN_PROMPT, stands: [{ id: "first", replies: [silent] }, { id: "second", replies: [summary("BY_SECOND")] }] });
    try {
      const before = run.harness.sessionManager.getEntries().length;
      const compaction = assert.rejects(run.harness.session.compact());
      await until("the first request", () => run.calls("first") === 1);
      run.harness.session.abortCompaction();
      await compaction;

      assert.deepEqual([run.calls("first"), run.calls("second")], [1, 0]);
      assert.equal(run.harness.sessionManager.getEntries().length, before);
      assert.deepEqual([run.boxes, run.note()], [[], undefined]);
    } finally {
      await run.harness.close();
    }
  });

  test("Escape during the pause before a retry ends the compaction at once and starts no further request", async () => {
    const run = await start({ settings: OWN_PROMPT, stands: [{ id: "first", replies: [down, summary("BY_RETRY")] }] });
    try {
      const compaction = assert.rejects(run.harness.session.compact());
      await until("the first request", () => run.calls("first") === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stopped = Date.now();
      run.harness.session.abortCompaction();
      await compaction;

      assert.ok(Date.now() - stopped < 500, "the pause ends with Escape, not with its own clock");

      assert.equal(run.calls("first"), 1);
      assert.equal(getCompactionEntries(run.harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("when every listed model fails the chat is unchanged, the box gives each reason, and Try all asks them again", async () => {
    const run = await start({
      settings: { ...OWN_PROMPT, summaryRetries: 0 },
      answers: ["Try all 2 again"],
      stands: [{ id: "first", replies: [down, down] }, { id: "second", replies: [broken, summary("BY_SECOND")] }],
    });
    try {
      const before = run.harness.sessionManager.getEntries().length;
      await assert.rejects(run.harness.session.compact());
      assert.equal(run.harness.sessionManager.getEntries().length, before);
      await run.compactions(2);

      const title = "Not compacted: none of your 2 summary models could write it";
      const reasons = "first is not answering. second answered with an error.";
      const chat = run.harness.model.name;
      assert.deepEqual(run.boxes, [[
        `${title}\n${reasons}\nYour chat is unchanged. Compacting once with ${chat} changes no setting.`,
        ["Try all 2 again", `Compact once with ${chat}, this chat's own model`, "Not now"],
      ]]);
      assert.deepEqual([run.calls("first"), run.calls("second"), run.harness.provider.state.callCount], [2, 2, 0]);
      assert.match(run.entry()!.summary, /BY_SECOND/);
      assert.equal(run.note(), undefined);
    } finally {
      await run.harness.close();
    }
  });

  test("Try all is refused once the settings list a model the box did not name", async () => {
    let choose = (_choice: string) => {};
    const picked = new Promise<string>((resolve) => { choose = resolve; });
    const run = await start({
      settings: { ...OWN_PROMPT, summaryRetries: 0 },
      listed: [keyOf("first"), keyOf("second")],
      answers: [() => picked],
      stands: [{ id: "first", replies: [down] }, { id: "second", replies: [down] }, { id: "third" }],
    });
    try {
      await assert.rejects(run.harness.session.compact());
      await until("the box", () => run.boxes.length === 1);
      await run.save([keyOf("first"), keyOf("third")]);
      choose("Try all 2 again");
      await run.compactions(2);

      assert.deepEqual([run.calls("first"), run.calls("third")], [1, 0]);
      await until("the refusal", () => run.boxes.length === 2);
      assert.ok(run.notices.some(([message]) => message === STALE));
      assert.match(run.boxes[1]![0], /^Try all asks: first, third\.$/m);
      assert.equal(getCompactionEntries(run.harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("after /compact-once fails, the box names every model Try all will ask", async () => {
    const run = await start({ settings: { summaryRetries: 0 }, stands: [{ id: "first" }, { id: "second" }] });
    try {
      run.harness.provider.setResponses([broken, broken]);
      await run.harness.session.prompt("/compact-once");
      await until("the box", () => run.boxes.length === 1);

      assert.match(run.boxes[0]![0], /^Try all asks: first, second\.$/m);
      assert.ok(run.boxes[0]![1].includes("Try all 2 again"));
    } finally {
      await run.harness.close();
    }
  });

  test("after a summary could not be saved, the box names every model Try all will ask", async () => {
    const run = await start({
      settings: OWN_PROMPT,
      stands: [{ id: "first", replies: [summary("BY_FIRST")] }, { id: "second" }],
    });
    try {
      run.harness.sessionManager.appendCompaction = () => { throw new Error("ENOSPC: no space left on device, write"); };
      await assert.rejects(run.harness.session.compact());
      await until("the box", () => run.boxes.length === 1);

      assert.equal(run.boxes[0]![0].split("\n")[0], "Not compacted: the summary could not be saved");
      assert.match(run.boxes[0]![0], /^Try all asks: first, second\.$/m);
      assert.ok(run.boxes[0]![1].includes("Try all 2 again"));
    } finally {
      await run.harness.close();
    }
  });

  test("with failurePolicy native, pi writes only after every listed model failed and the line says why", async () => {
    const run = await start({ settings: { summaryRetries: 0, failurePolicy: "native" }, stands: [{ id: "first", replies: [down] }, { id: "second", replies: [down] }] });
    try {
      run.harness.provider.setResponses([summary("BY_PI"), summary("BY_PI_SPLIT")]);
      await run.harness.session.compact();

      assert.deepEqual([run.calls("first"), run.calls("second")], [1, 1]);
      const chat = `${run.harness.model.provider}/${run.harness.model.id}`;
      assert.equal(
        run.notices[0]![0],
        `Compaction summary written by ${chat}, the chat model (Pi's own summary), because none of your 2 summary models could write it (first is not answering; second is not answering).`,
      );
    } finally {
      await run.harness.close();
    }
  });

  test("a reply that keeps arriving is not cut off by the silence limit, and its opening event does not count", async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const portWith = (types: string[], gapMs: number): SummarizerPort => {
      const reply = () => replyStream(
        async () => assistantResponse("SLOW_BUT_WHOLE"),
        async function* () {
          for (const type of types) {
            await wait(gapMs);
            yield { type };
          }
        },
      );
      return { thinkingLevel: () => undefined, streamSimple: reply } as unknown as SummarizerPort;
    };
    const request = (session: SummarizerPort) => ({
      event: compactEvent() as never,
      session,
      model: fakeModel("other", "slow") as never,
      summarizer: { mode: "same-model" as const, prompt: "Summarize {{conversation}}" },
      silenceLimitMs: 300,
    });

    const talking = await promptSummaryAdapter.summarize(request(portWith(["text_delta", "text_delta", "text_delta"], 150)));
    assert.match(talking.summary, /^SLOW_BUT_WHOLE/);
    await assert.rejects(promptSummaryAdapter.summarize(request(portWith(["start", "text_delta"], 200))), { name: "SilentModelError" });
    await assert.rejects(summarizeWithPiPrompt(request(portWith(["start", "text_delta"], 200))), { name: "SilentModelError" });
  });

  // Guard: a hanging local machine must be let go. One that serves a single request at a time stays busy with a request
  // left open, so the next try would wait behind it.
  test("the request of a model that fell silent is stopped, with a replacement prompt and with pi's own", async () => {
    const signals: AbortSignal[] = [];
    const hang = (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => {
      signals.push(options.signal);
      return replyStream(() => new Promise<never>(() => undefined));
    };
    const request = {
      event: compactEvent() as never,
      session: { thinkingLevel: () => undefined, streamSimple: hang } as unknown as SummarizerPort,
      model: fakeModel("other", "slow") as never,
      summarizer: { mode: "same-model" as const, prompt: "Summarize {{conversation}}" },
      silenceLimitMs: 50,
    };

    await assert.rejects(promptSummaryAdapter.summarize(request), { name: "SilentModelError" });
    await assert.rejects(summarizeWithPiPrompt(request), { name: "SilentModelError" });

    assert.deepEqual(signals.map((signal) => signal.aborted), [true, true]);
  });

  // Escape can land after pi's own check and before the request is made, when no abort event follows.
  test("a request made after Escape is stopped at once", async () => {
    const watch = watchSilence(60_000, abortedSignal());

    assert.equal(watch.signal.aborted, true);
    await assert.rejects(watch.until(() => new Promise<never>(() => undefined)), { name: "AbortError" });
  });

  test("a status number or word inside an unrelated error does not name the wrong reason", () => {
    assert.equal(reasonFromReply("400 messages.402.content: field required"), "errored");
    assert.equal(reasonFromReply("400 Account status: terminated"), "errored");
    assert.equal(reasonFromReply("Your account has been terminated"), "errored");
    assert.equal(reasonFromReply("Summarization failed: 402 This request requires more credits"), "credit");
    assert.equal(failureWords({ reason: "silent", failed: { key: "a/b", name: "Qwen" } }, undefined).boxTitle.split("\n")[0], "Not compacted: Qwen sent nothing in time");
    return Promise.resolve();
  });

  // Intent: the user wants a single model's wait set per machine; every model without its own keeps the usual one.
  test("a model with its own wait is waited for that long, and the others keep the usual one", () => timed(
    { settings: { modelSilenceTimeoutSeconds: { "second-provider/second": 600 } }, stands: [{ id: "first", replies: [silent] }, { id: "second" }] },
    async (run) => {
      const reply = held();
      const second = run.stand("second");
      second.setResponses([reply.step]);
      const done = run.harness.session.compact();
      // The silence clock starts with the request, and a settings file is read first: moving the clock sooner moves nothing.
      await until("the first request", () => run.calls("first") === 1);
      await pass(119_999);
      assert.equal(run.calls("second"), 0);
      await pass(1);
      await until("the second request", () => run.calls("second") === 1);
      await pass(599_000);
      reply.send(fauxAssistantMessage("BY_SECOND"));
      await done;

      assert.match(run.entry()!.summary, /BY_SECOND/);
    },
  ));

  test("/compact-once waits for the chat model as long as its own wait says", () => timed(
    { settings: { ...OWN_PROMPT, modelSilenceTimeoutSeconds: { [`${OFFLINE_PROVIDER_ID}/${OFFLINE_MODEL_ID}`]: 600 } }, stands: [{ id: "first" }] },
    async (run) => {
      const reply = held();
      run.harness.provider.setResponses([reply.step]);
      await run.harness.session.prompt("/compact-once");
      await until("the request", () => run.harness.provider.state.callCount === 1);
      await pass(599_000);
      reply.send(fauxAssistantMessage("BY_CHAT"));
      await run.compactions(1);

      assert.match(run.entry()!.summary, /BY_CHAT/);
    },
  ));

  // Intent: the user's ask to see which model is waited for and to stop waiting for one that hangs. The minute of
  // silence before the window, once per model, is the reviewer's ruling: a working model can be silent that long.
  test("after a minute of silence a window names the model and Enter asks the next one", () => timed(
    { stands: [{ id: "first", replies: [silent] }, { id: "second", replies: [summary("BY_SECOND")] }] },
    async (run) => {
      const done = run.harness.session.compact();
      await until("the request", () => run.calls("first") === 1);
      assert.deepEqual(run.waiting(), ["Waiting for first to write the summary."]);
      await pass(59_999);
      assert.equal(run.windows.length, 0);
      await pass(1);
      assert.deepEqual(run.windows.map(({ lines }) => lines), [[
        "first has sent nothing for a minute.",
        "",
        "Enter  stop waiting and ask second",
        "Esc    keep waiting and close this window",
      ]]);

      run.windows[0]!.press(ENTER);
      await done;

      assert.equal(run.windows[0]!.open, false);
      assert.equal(run.waiting(), undefined);
      assert.match(run.entry()!.summary, /BY_SECOND/);
      assert.equal(run.notices[0]![0], "Compaction summary written by second-provider/second. Skipped: You stopped waiting for first.");
    },
  ));

  for (const [how, leave] of [["Escape", (window: Window) => window.press(ESCAPE)], ["the host's close button", (window: Window) => window.hostClose()]] as const) {
    test(`closing the window with ${how} keeps waiting for the same model`, () => timed(
      { stands: [{ id: "first" }, { id: "second" }] },
      async (run) => {
        const reply = held();
        run.stand("first").setResponses([reply.step]);
        const done = run.harness.session.compact();
        await until("the request", () => run.calls("first") === 1);
        await pass(60_000);
        run.windows[0]!.press("x");
        assert.equal(run.windows[0]!.open, true);
        leave(run.windows[0]!);
        await pass(30_000);
        reply.send(fauxAssistantMessage("LATE_BY_FIRST"));
        await done;

        assert.match(run.entry()!.summary, /LATE_BY_FIRST/);
        assert.deepEqual([run.windows.length, run.calls("second")], [1, 0]);
      },
    ));
  }

  test("the window closes when the summary arrives", () => timed(
    { stands: [{ id: "first" }] },
    async (run) => {
      const reply = held();
      run.stand("first").setResponses([reply.step]);
      const done = run.harness.session.compact();
      await until("the request", () => run.calls("first") === 1);
      await pass(60_000);
      assert.equal(run.windows[0]!.open, true);
      assert.equal(run.windows[0]!.lines[2], "Enter  stop waiting (no other model is left to ask)");
      reply.send(fauxAssistantMessage("BY_FIRST"));
      await done;

      assert.equal(run.windows[0]!.open, false);
      assert.match(run.entry()!.summary, /BY_FIRST/);
    },
  ));

  test("Escape on the compaction closes the window too", () => timed(
    { stands: [{ id: "first", replies: [silent] }, { id: "second" }] },
    async (run) => {
      const done = assert.rejects(run.harness.session.compact());
      await until("the request", () => run.calls("first") === 1);
      await pass(60_000);
      run.harness.session.abortCompaction();
      await done;

      assert.deepEqual([run.windows[0]!.open, run.waiting(), run.calls("second")], [false, undefined, 0]);
    },
  ));

  test("a model asked again gets no second window", () => timed(
    { settings: { summaryRetries: 1 }, stands: [{ id: "first" }, { id: "second", replies: [summary("BY_SECOND")] }] },
    async (run) => {
      const reply = held();
      run.stand("first").setResponses([reply.step, silent]);
      const done = run.harness.session.compact();
      await until("the request", () => run.calls("first") === 1);
      await pass(60_000);
      run.windows[0]!.press(ESCAPE);
      reply.send(down());
      await settle();
      await pass(1_000);
      await until("the retry", () => run.calls("first") === 2);
      await pass(60_000);
      assert.equal(run.windows.length, 1);
      await pass(60_000);
      await done;
    },
  ));

  // A window that arrives after its reason is gone would sit over a finished chat.
  test("a window the host builds only after the summary arrived closes at once", () => {
    let buildNow: (() => Promise<undefined>) | undefined;
    const windowHost = (build: () => Promise<undefined>) => {
      buildNow = build;
      return Promise.resolve(undefined);
    };
    return timed({ stands: [{ id: "first" }], windowHost }, async (run) => {
      const reply = held();
      run.stand("first").setResponses([reply.step]);
      const done = run.harness.session.compact();
      await until("the request", () => run.calls("first") === 1);
      await pass(60_000);
      reply.send(fauxAssistantMessage("BY_FIRST"));
      await done;
      void buildNow!();

      assert.deepEqual(run.windows.map(({ open }) => open), [false]);
    });
  });

  const noWindow = () => new Error("no window here");
  for (const [how, windowHost] of [["refuses", () => Promise.reject(noWindow())], ["throws on", () => { throw noWindow(); }]] as const) {
    test(`a host that ${how} a window still lets the summary finish`, () => timed(
      { stands: [{ id: "first" }], windowHost },
      async (run) => {
        const reply = held();
        run.stand("first").setResponses([reply.step]);
        const done = run.harness.session.compact();
        await until("the request", () => run.calls("first") === 1);
        await pass(60_000);
        reply.send(fauxAssistantMessage("BY_FIRST"));
        await done;

        assert.match(run.entry()!.summary, /BY_FIRST/);
      },
    ));
  }

  test("with failurePolicy native, a stopped wait hands over to pi and the line says who stopped", () => timed(
    { settings: { failurePolicy: "native" }, stands: [{ id: "only", replies: [silent] }] },
    async (run) => {
      run.harness.provider.setResponses([summary("BY_PI"), summary("BY_PI_SPLIT")]);
      const done = run.harness.session.compact();
      await until("the request", () => run.calls("only") === 1);
      await pass(60_000);
      run.windows[0]!.press(ENTER);
      await done;

      const chat = `${run.harness.model.provider}/${run.harness.model.id}`;
      assert.equal(
        run.notices[0]![0],
        `Compaction summary written by ${chat}, the chat model (Pi's own summary), because you stopped waiting for only-provider/only.`,
      );
    },
  ));

  test("stopping the wait for the only model leaves the chat unchanged and says so", () => timed(
    { stands: [{ id: "only", replies: [silent] }] },
    async (run) => {
      const before = run.harness.sessionManager.getEntries().length;
      const done = assert.rejects(run.harness.session.compact());
      await until("the request", () => run.calls("only") === 1);
      await pass(60_000);
      run.windows[0]!.press(ENTER);
      await done;
      await until("the box", () => run.boxes.length === 1);

      assert.equal(run.boxes[0]![0].split("\n")[0], "Not compacted: you stopped waiting for only");
      assert.equal(run.harness.sessionManager.getEntries().length, before);
    },
  ));

  // The terminal UI stops with Escape and names the model in its status line; a window would take its keyboard.
  test("the terminal UI gets no window and no waiting line", () => timed(
    { mode: "tui", stands: [{ id: "first", replies: [silent] }, { id: "second", replies: [summary("BY_SECOND")] }] },
    async (run) => {
      const done = run.harness.session.compact();
      await until("the request", () => run.calls("first") === 1);
      assert.equal(run.waiting(), undefined);
      await pass(60_000);
      assert.equal(run.windows.length, 0);
      await pass(60_000);
      await done;
    },
  ));

  // Intent: the user's ask for a shorter note, so that a small page no longer cuts off how to compact.
  test("after every model fails the note says how to compact and leaves the reasons to the box", async () => {
    const run = await start({ settings: { ...OWN_PROMPT, summaryRetries: 0 }, stands: [{ id: "first", replies: [down] }, { id: "second", replies: [broken] }] });
    try {
      await assert.rejects(run.harness.session.compact());
      await until("the note", () => run.note() !== undefined);

      assert.match(run.boxes[0]![0], /first is not answering\. second answered with an error\./);
      assert.deepEqual(run.note(), [
        "Not compacted: none of your 2 summary models could write it.",
        `To compact now with ${run.harness.model.name}: /compact-once`,
        "To try again: /compact",
      ]);
    } finally {
      await run.harness.close();
    }
  });
}
