// Intent (the user's ask): when the model listed for compaction does not answer, say so plainly and give
// the person a way to compact right then, without changing any setting.
// Node's runner and vitest each hold their own coverage floor, so both register these one set of facts.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  appendConversation,
  createOfflineCompactionHarness,
  fauxAssistantMessage,
  getCompactionEntries,
  OFFLINE_MODEL_ID,
  OFFLINE_PROVIDER_ID,
  OFFLINE_SUMMARIZER_MODEL_ID,
  OFFLINE_SUMMARIZER_PROVIDER_ID,
  type OfflineCompactionHarness,
} from "./offline-compaction-harness.ts";
import { registerControlledCompactor } from "../src/index.ts";
import type { CompactSummaryAdapter } from "../src/pi/summary-adapter.ts";
import { failureWords, reasonFromPiError, reasonFromReply } from "../src/core/failure.ts";
import { COMPACT_STATUS_KEY } from "../src/core/status-labels.ts";

const CHAT = `${OFFLINE_PROVIDER_ID}/${OFFLINE_MODEL_ID}`;
const SUMMARIZER = `${OFFLINE_SUMMARIZER_PROVIDER_ID}/${OFFLINE_SUMMARIZER_MODEL_ID}`;
const TITLE = `Not compacted: ${OFFLINE_SUMMARIZER_MODEL_ID} is not answering`;
const ONCE = `Compact once with ${OFFLINE_MODEL_ID}, this chat's own model`;
const AGAIN = `Try ${OFFLINE_SUMMARIZER_MODEL_ID} again`;
const NOTE = [`${TITLE}.`, `To compact now with ${OFFLINE_MODEL_ID}: /compact-once`, "To try again: /compact"];
const STALE = "The models changed after you asked for that. Nothing was compacted.";
const DONE = "This chat is already compacted. Nothing was done.";
const ALERT = `${TITLE}. Your chat is unchanged. To compact now with ${OFFLINE_MODEL_ID}, type /compact-once.`;

// One attempt per model: retrying belongs to the fallback facts.
const listing = (model: string, rest: Record<string, string> = {}) =>
  JSON.stringify({ version: 2, default: { summarizer: { mode: "specified", models: [model], summaryRetries: 0, ...rest } } });
const down = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." });
const summary = (text: string) => () => fauxAssistantMessage(text);

interface Options {
  mode?: ExtensionContext["mode"];
  answers?: Array<string | Error | Promise<string>>;
  chatContextWindow?: number;
  settings?: string;
  widgetThrows?: boolean;
  adapter?: CompactSummaryAdapter;
}

async function start(options: Options = {}) {
  const harness = await createOfflineCompactionHarness({
    keepRecentTokens: 8,
    ...(options.chatContextWindow === undefined ? {} : { chatContextWindow: options.chatContextWindow }),
    createExtensions: (paths) => [{
      name: "controlled-compactor-failure",
      hidden: true,
      factory(pi: ExtensionAPI) {
        registerControlledCompactor(pi, options.adapter, { agentDir: paths.agentDir });
      },
    }],
  });
  const answers = [...(options.answers ?? [])];
  const boxes: Array<[string, string[]]> = [];
  const notices: string[] = [];
  let note: string[] | undefined;
  let writerLine: string[] | undefined;
  const ui = {
    select: async (title: string, choices: string[]) => {
      boxes.push([title, choices]);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    notify: (message: string) => { notices.push(message); },
    setStatus: () => undefined,
    setWidget: (key: string, lines: string[] | undefined) => {
      if (options.widgetThrows) throw new Error("this host draws no widget");
      if (key === "Compaction") note = lines;
      if (key === COMPACT_STATUS_KEY) writerLine = lines;
    },
    setWorkingMessage: () => undefined,
    onTerminalInput: () => () => undefined,
    get theme() { return {} as never; },
  } as unknown as ExtensionUIContext;
  await mkdir(join(harness.cwd, ".pi"), { recursive: true });
  const settingsFile = join(harness.cwd, ".pi", "pi-controlled-compactor.json");
  const settings = options.settings ?? listing(SUMMARIZER);
  await writeFile(join(harness.cwd, ".pi", "settings.json"), "{}", "utf8");
  await writeFile(settingsFile, settings, "utf8");
  await harness.session.bindExtensions({ uiContext: ui, mode: options.mode ?? "rpc" });
  let ended = 0;
  harness.session.subscribe((event) => {
    if (event.type === "compaction_end") ended++;
  });
  return {
    harness,
    boxes,
    notices,
    note: () => note,
    writerLine: () => writerLine,
    compactions: (count: number) => until(`compaction ${count} to end`, () => ended >= count),
    settingsUnchanged: async () => assert.equal(await readFile(settingsFile, "utf8"), settings),
  };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await turn();
  }
}

function fill(harness: OfflineCompactionHarness, topic: string): void {
  appendConversation(harness, [
    { user: `${topic} `.repeat(8), assistant: "noted ".repeat(20) },
    { user: "retained recent input", assistant: "retained recent tail" },
  ]);
}

const writer = (harness: OfflineCompactionHarness) => /Summary written by (\S+)\./.exec(getCompactionEntries(harness).at(-1)?.summary ?? "")?.[1];

export function defineCompactFailureFacts(test: (name: string, run: () => Promise<void>) => void): void {
  test("a typed /compact that fails opens one box, and taking the chat model compacts exactly once without changing a setting", async () => {
    const run = await start({ answers: [ONCE] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, summary("BY_LISTED_AGAIN")]);
      harness.provider.setResponses([summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);

      await assert.rejects(harness.session.compact());
      await run.compactions(2);

      assert.deepEqual(run.boxes, [[`${TITLE}\nYour chat is unchanged. Compacting once with ${OFFLINE_MODEL_ID} changes no setting.`, [AGAIN, ONCE, "Not now"]]]);
      assert.equal(getCompactionEntries(harness).length, 1);
      assert.equal(writer(harness), CHAT);
      assert.match(getCompactionEntries(harness)[0]!.summary, new RegExp(`<context-recovery>[\\s\\S]*\\n> ${"first topic ".repeat(8).trim()}`));
      assert.equal(run.note(), undefined);
      assert.deepEqual(harness.sessionManager.getEntries().filter((entry) => entry.type === "custom"), []);
      assert.equal(harness.session.model?.id, OFFLINE_MODEL_ID);
      await run.settingsUnchanged();

      fill(harness, "second topic");
      await harness.session.compact();
      assert.equal(writer(harness), SUMMARIZER, "the listed model is asked first again");
    } finally {
      await run.harness.close();
    }
  });

  test("Try again asks the listed model, and Not now compacts nothing and leaves the note until /compact-once", async () => {
    const run = await start({ answers: [AGAIN, "Not now"] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, summary("BY_LISTED"), down]);
      harness.provider.setResponses([summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);

      await assert.rejects(harness.session.compact());
      await run.compactions(2);
      assert.equal(writer(harness), SUMMARIZER);
      assert.equal(harness.provider.state.callCount, 0, "nothing by the chat model unasked");

      fill(harness, "second topic");
      await assert.rejects(harness.session.compact());
      await until("box 2", () => run.boxes.length === 2);
      assert.equal(getCompactionEntries(harness).length, 1);
      assert.equal(harness.provider.state.callCount, 0);
      assert.deepEqual(run.note(), NOTE);

      await harness.session.prompt("/compact-once");
      await run.compactions(4);
      assert.equal(writer(harness), CHAT);
      assert.equal(run.note(), undefined);
      await run.settingsUnchanged();
    } finally {
      await run.harness.close();
    }
  });

  test("an automatic failure opens no box, says the way out once until a success, and leaves the note", async () => {
    const run = await start({ chatContextWindow: 1_000 });
    try {
      const { harness } = run;
      fill(harness, "first topic ".repeat(20));
      harness.provider.setResponses([summary("reply ".repeat(600)), summary("second reply")]);
      harness.summarizerProvider.setResponses(Array.from({ length: 4 }, () => down));

      await harness.session.prompt("go on");
      await run.compactions(1);
      await harness.session.prompt("and again");
      await run.compactions(2);

      assert.deepEqual(run.boxes, []);
      assert.deepEqual(run.notices, [ALERT]);
      assert.deepEqual(run.note(), NOTE);
      assert.equal(getCompactionEntries(harness).length, 0);

      harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
      await harness.session.compact();
      // pi ignores the usage of a reply stamped no later than the last compaction, to the millisecond.
      const compactedAt = Date.parse(getCompactionEntries(harness)[0]!.timestamp);
      await until("the clock to pass the compaction", () => Date.now() > compactedAt);
      fill(harness, "second topic ".repeat(20));
      harness.provider.setResponses([summary("reply ".repeat(600))]);
      harness.summarizerProvider.setResponses([down, down]);
      await harness.session.prompt("go on after the success");
      await until("the second warning", () => run.notices.filter((notice) => notice === ALERT).length === 2);
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once during a reply waits for the reply to end and does not cut it off", async () => {
    const run = await start();
    try {
      const { harness } = run;
      fill(harness, "first topic");
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.provider.setResponses([
        async () => {
          await held;
          return fauxAssistantMessage("THE_WHOLE_REPLY");
        },
        summary("BY_CHAT"),
        summary("BY_CHAT_SPLIT"),
      ]);

      const reply = harness.session.prompt("a long question");
      await until("the reply to start", () => harness.provider.state.callCount === 1);
      await harness.session.prompt("/compact-once");
      assert.deepEqual(run.notices, ["Compaction starts when this reply ends."]);
      assert.equal(getCompactionEntries(harness).length, 0);
      release();
      await reply;
      await run.compactions(1);

      assert.ok(JSON.stringify(harness.sessionManager.getEntries()).includes("THE_WHOLE_REPLY"));
      assert.equal(writer(harness), CHAT);
    } finally {
      await run.harness.close();
    }
  });

  test("a /compact-once that finds nothing to compact does not carry over to the next /compact", async () => {
    const run = await start();
    try {
      const { harness } = run;
      await harness.session.prompt("/compact-once");
      await run.compactions(1);
      assert.equal(getCompactionEntries(harness).length, 0);

      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([summary("BY_LISTED")]);
      await harness.session.compact();
      assert.equal(writer(harness), SUMMARIZER);
    } finally {
      await run.harness.close();
    }
  });

  test("a /compact-once whose failure pi never reported to the plugin does not carry over to the next /compact", async () => {
    const run = await start();
    try {
      const { harness } = run;
      let thrown = false;
      const unsubscribe = harness.session.subscribe((event) => {
        if (event.type !== "compaction_end") return;
        unsubscribe();
        thrown = true;
        throw new Error("a subscriber of the host failed");
      });
      await harness.session.prompt("/compact-once");
      await until("the failed run to end", () => thrown);
      for (let step = 0; step < 20; step++) await turn();

      fill(harness, "first topic");
      harness.provider.setResponses([summary("BY_CHAT")]);
      harness.summarizerProvider.setResponses([summary("BY_LISTED")]);
      await harness.session.compact();

      assert.equal(writer(harness), SUMMARIZER);
      assert.equal(harness.provider.state.callCount, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("print mode shows no box, note or notice for a failed compaction", async () => {
    const run = await start({ mode: "print", answers: [ONCE] });
    try {
      fill(run.harness, "first topic");
      run.harness.summarizerProvider.setResponses([down]);

      await assert.rejects(run.harness.session.compact());

      assert.deepEqual([run.boxes, run.notices, run.note()], [[], [], undefined]);
      assert.equal(run.harness.provider.state.callCount, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("when the chat model fails the one-time try too, the box offers the listed model and no second try by the chat model", async () => {
    const run = await start({ answers: [ONCE] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      harness.provider.setResponses([down, down]);

      await assert.rejects(harness.session.compact());
      await until("box 2", () => run.boxes.length === 2);

      assert.deepEqual(run.boxes[1], [`Not compacted: ${OFFLINE_MODEL_ID} is not answering\nYour chat is unchanged. Switch this chat's model, then type /compact-once.`, [AGAIN, "Not now"]]);
      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("a choice made in an old box after the chat was compacted does nothing and says so", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());
      harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
      await harness.session.compact();

      answer(ONCE);
      await until("the already-compacted notice", () => run.notices.includes(DONE));

      assert.equal(getCompactionEntries(harness).length, 1);
      assert.equal(harness.provider.state.callCount, 0);
      assert.equal(run.note(), undefined);
    } finally {
      await run.harness.close();
    }
  });

  test("a host whose box fails still gets the note", async () => {
    const run = await start({ mode: "tui", answers: [new Error("no dialog here")] });
    try {
      fill(run.harness, "first topic");
      run.harness.summarizerProvider.setResponses([down, down]);

      await assert.rejects(run.harness.session.compact());
      await until("the note", () => run.note() !== undefined);

      assert.deepEqual(run.note(), NOTE);
    } finally {
      await run.harness.close();
    }
  });

  test("a host that cannot draw the note still gets the box, and its choice compacts", async () => {
    const run = await start({ answers: [ONCE], widgetThrows: true });
    try {
      fill(run.harness, "first topic");
      run.harness.summarizerProvider.setResponses([down, down]);
      run.harness.provider.setResponses([summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);

      await assert.rejects(run.harness.session.compact());
      await run.compactions(2);

      assert.equal(writer(run.harness), CHAT);
    } finally {
      await run.harness.close();
    }
  });

  test("switching the chat to the model that failed turns the note into the advice to switch", async () => {
    const run = await start();
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);

      await harness.session.setModel(harness.summarizerModel);

      assert.deepEqual(run.note(), [`${TITLE}.`, "Switch this chat's model, then type /compact-once."]);
    } finally {
      await run.harness.close();
    }
  });

  test("a broken settings file gets the same box, and /compact-once still compacts by the chat model", async () => {
    const run = await start({ answers: [ONCE], settings: "{ not json" });
    try {
      fill(run.harness, "first topic");
      run.harness.provider.setResponses([summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);

      await assert.rejects(run.harness.session.compact());
      await run.compactions(2);

      assert.equal(run.boxes[0]?.[0], `Not compacted: the compactor settings are invalid\nYour chat is unchanged. Compacting once with ${OFFLINE_MODEL_ID} changes no setting.`);
      assert.equal(writer(run.harness), CHAT);
      await run.settingsUnchanged();
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once keeps the configured replacement prompt", async () => {
    const prompt = "KEEP_MY_PROMPT {{conversation}}";
    const sameModel = JSON.stringify({ version: 2, default: { summarizer: { mode: "same-model", prompt } } });
    for (const settings of [listing(SUMMARIZER, { prompt }), sameModel]) {
      const run = await start({ settings });
      try {
        fill(run.harness, "first topic");
        let asked = "";
        run.harness.provider.setResponses([(context) => {
          asked = JSON.stringify(context.messages);
          return fauxAssistantMessage("BY_CHAT");
        }]);

        await run.harness.session.prompt("/compact-once");
        await run.compactions(1);

        assert.match(asked, /KEEP_MY_PROMPT/);
        assert.equal(writer(run.harness), CHAT);
      } finally {
        await run.harness.close();
      }
    }
  });

  test("a one-time try on a chat the size check refuses is written as pi's own summary by the chat model", async () => {
    const run = await start({ chatContextWindow: 600, settings: listing(SUMMARIZER, { prompt: "{{conversation}}" }) });
    try {
      fill(run.harness, "a long first topic ".repeat(40));
      run.harness.provider.setResponses([summary("PI_OWN"), summary("PI_OWN_SPLIT")]);

      await run.harness.session.prompt("/compact-once keep the dates");
      await run.compactions(1);

      assert.equal(getCompactionEntries(run.harness).at(-1)?.fromHook, false);
      assert.match(getCompactionEntries(run.harness).at(-1)!.summary, /PI_OWN/);
      assert.deepEqual([run.harness.provider.state.callCount, run.harness.summarizerProvider.state.callCount], [1, 0]);
      assert.match(run.notices.join(), new RegExp(`because the conversation is too large for ${CHAT}`));
      assert.deepEqual(run.boxes, []);
    } finally {
      await run.harness.close();
    }
  });

  test("Escape stops a one-time run without a box, a note or a second try", async () => {
    const run = await start();
    try {
      fill(run.harness, "first topic");
      run.harness.provider.setResponses([async () => {
        run.harness.session.abortCompaction();
        return fauxAssistantMessage("TOO_LATE");
      }]);

      await run.harness.session.prompt("/compact-once");
      await run.compactions(1);
      assert.deepEqual([run.harness.provider.state.callCount, run.harness.summarizerProvider.state.callCount], [1, 0]);

      assert.equal(getCompactionEntries(run.harness).length, 0);
      assert.deepEqual([run.boxes, run.notices, run.note()], [[], [], undefined]);
    } finally {
      await run.harness.close();
    }
  });

  test("the box names why in a short fixed reason and repeats no provider text", async () => {
    const reasons: Array<[string, string]> = [
      ["401 invalid api key secret-token", "has no sign-in"],
      ["429 rate limit secret-token", "hit its usage limit"],
      ["500 secret-token", "answered with an error"],
      ["connect: connection refused", "is not answering"],
      ["429 rate limit for API key secret-token", "hit its usage limit"],
      ["EACCES: permission denied, secret-token", "answered with an error"],
    ];
    for (const [errorMessage, reason] of reasons) {
      const run = await start();
      try {
        fill(run.harness, "first topic");
        const failed = () => fauxAssistantMessage("", { stopReason: "error", errorMessage });
        run.harness.summarizerProvider.setResponses([failed, failed]);

        await assert.rejects(run.harness.session.compact());
        await until("box 1", () => run.boxes.length === 1);

        assert.equal(run.boxes[0]?.[0].split("\n")[0], `Not compacted: ${OFFLINE_SUMMARIZER_MODEL_ID} ${reason}`);
        assert.ok(!JSON.stringify([run.boxes, run.note(), run.notices]).includes("secret-token"));
      } finally {
        await run.harness.close();
      }
    }
  });

  test("common provider errors each get their own plain reason", async () => {
    const reasons: Array<[string, string]> = [
      ["terminated", "qwen is not answering"],
      ["Turn prefix summarization failed: terminated", "qwen is not answering"],
      ["other side closed", "qwen is not answering"],
      ["Premature close", "qwen is not answering"],
      ["402 This request requires more credits", "qwen is out of credit"],
      ["400 Your credit balance is too low to access the API", "qwen is out of credit"],
      // The person's choice sends a limit or no credit to the next model at once, so each wording must be told apart from an error.
      [`xai API error (402): {"error":"Your team has used all available credits"}`, "qwen is out of credit"],
      [`400 {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. Add more and keep going."}}`, "qwen is out of credit"],
      [`400 {"type":"error","error":{"type":"invalid_request_error","message":"Third-party apps now draw from your extra usage, not your plan limits. Add more and keep going."}}`, "qwen is out of credit"],
      ["Throttling error: Too many tokens, please wait before trying again.", "qwen hit its usage limit"],
      ["400 request (9000 tokens) exceeds the available context size (8192 tokens)", "this chat is too large for qwen"],
    ];
    for (const [reply, headline] of reasons) {
      for (const reason of [reasonFromReply(reply), reasonFromPiError(reply)]) {
        const words = failureWords({ reason, failed: { key: "local/qwen", name: "qwen" } }, undefined);
        assert.equal(words.boxTitle.split("\n")[0], `Not compacted: ${headline}`, reply);
      }
    }
  });

  test("an automatic compaction stopped by a broken settings file names the fault in the file once", async () => {
    const run = await start({ chatContextWindow: 1_000, settings: "{ not json" });
    try {
      fill(run.harness, "first topic ".repeat(20));
      run.harness.provider.setResponses([summary("reply ".repeat(600)), summary("second reply")]);

      await run.harness.session.prompt("go on");
      await run.compactions(1);
      await run.harness.session.prompt("and again");
      await run.compactions(2);

      assert.deepEqual(run.boxes, []);
      assert.equal(run.notices.length, 1);
      assert.match(run.notices[0]!, /configuration is invalid: .*not valid JSON/);
    } finally {
      await run.harness.close();
    }
  });

  test("a listed model that is not in the model list is named as missing", async () => {
    const run = await start({ settings: listing("ghost/missing") });
    try {
      fill(run.harness, "first topic");

      await assert.rejects(run.harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);
      await run.harness.session.prompt("/compact-once");

      assert.equal(run.boxes[0]?.[0].split("\n")[0], "Not compacted: missing is not in your model list");
      await run.compactions(2);
    } finally {
      await run.harness.close();
    }
  });

  test("with failurePolicy native, a failure of pi's own summary too says what was tried first", async () => {
    const run = await start({ settings: listing(SUMMARIZER, { failurePolicy: "native" }) });
    try {
      fill(run.harness, "first topic");
      run.harness.summarizerProvider.setResponses([down]);
      run.harness.provider.setResponses([down, down]);

      await assert.rejects(run.harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);

      assert.deepEqual(run.boxes[0]?.[0].split("\n"), [
        `Not compacted: ${OFFLINE_MODEL_ID} is not answering`,
        `Tried first: ${OFFLINE_SUMMARIZER_MODEL_ID} is not answering.`,
        "Your chat is unchanged. Switch this chat's model, then type /compact-once.",
      ]);
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once works where the settings choose pi's native compaction", async () => {
    const run = await start({ settings: JSON.stringify({ version: 2, default: { summarizer: { mode: "native" } } }) });
    try {
      fill(run.harness, "first topic");
      run.harness.provider.setResponses([summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);

      await run.harness.session.prompt("/compact-once");
      await run.compactions(1);

      assert.equal(writer(run.harness), CHAT);
    } finally {
      await run.harness.close();
    }
  });

  test("a box answered or broken after the chat was compacted, or after shutdown, changes nothing", async () => {
    for (const after of ["compaction", "shutdown"]) {
      for (const ending of ["Not now", ONCE, "broken"]) {
        const state = `${ending} after ${after}`;
        let answer = (_choice: string) => {};
        let fail = (_error: Error) => {};
        const late = new Promise<string>((resolve, reject) => { answer = resolve; fail = reject; });
        const run = await start({ answers: [late] });
        try {
          const { harness } = run;
          fill(harness, "first topic");
          harness.summarizerProvider.setResponses([down, down]);
          await assert.rejects(harness.session.compact());
          for (let step = 0; step < 20 && run.boxes.length === 0; step++) await turn();
          assert.deepEqual(run.boxes.map(([title]) => title.split("\n")[0]), [TITLE], state);
          if (after === "compaction") {
            harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
            await harness.session.compact();
            assert.equal(run.note(), undefined, state);
          } else {
            await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          }
          const before = { note: run.note(), listedCalls: harness.summarizerProvider.state.callCount };

          if (ending === "broken") fail(new Error("the dialog went away"));
          else answer(ending);
          for (let step = 0; step < 20; step++) await turn();

          const toldItIsDone = after === "compaction" && ending === ONCE;
          assert.deepEqual(
            {
              chatCalls: harness.provider.state.callCount,
              listedCalls: harness.summarizerProvider.state.callCount,
              note: run.note(),
              said: run.notices.filter((notice) => notice.startsWith("This chat")),
            },
            { chatCalls: 0, ...before, said: toldItIsDone ? [DONE] : [] },
            state,
          );
        } finally {
          await run.harness.close();
        }
      }
    }
  });

  test("a one-time choice made after the chat's model changed sends nothing and offers the box again", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());
      const asked = harness.summarizerProvider.state.callCount;

      await harness.session.setModel(harness.summarizerModel);
      answer(ONCE);
      await until("box 2", () => run.boxes.length === 2);

      assert.equal(harness.provider.state.callCount, 0);
      assert.equal(harness.summarizerProvider.state.callCount, asked);
      assert.deepEqual(run.notices, [STALE]);
      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again after the settings stopped listing that model does not spend the chat model", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());

      await writeFile(join(harness.cwd, ".pi", "pi-controlled-compactor.json"), JSON.stringify({ version: 2, default: { summarizer: { mode: "native" } } }), "utf8");
      answer(AGAIN);
      await until("box 2", () => run.boxes.length === 2);

      assert.equal(harness.provider.state.callCount, 0);
      assert.equal(getCompactionEntries(harness).length, 0);
      assert.deepEqual(run.boxes[1]?.[1], ["Not now", ONCE]);
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once typed while another compaction runs is declined and never runs later", async () => {
    const run = await start();
    try {
      const { harness } = run;
      fill(harness, "first topic");
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.summarizerProvider.setResponses([
        async () => { await held; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." }); },
        down,
      ]);
      const failing = harness.session.compact();
      await until("the compaction to ask its model", () => harness.summarizerProvider.state.callCount > 0);

      await harness.session.prompt("/compact-once");
      release();
      await assert.rejects(failing);
      harness.provider.setResponses([summary("a later reply")]);
      await harness.session.prompt("go on");
      for (let step = 0; step < 20; step++) await turn();

      assert.deepEqual(run.notices, ["Pi is busy. Type /compact-once when it finishes."]);
      assert.equal(harness.provider.state.callCount, 1, "only the reply asked the chat model");
      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once typed during a reply is not sent to the model the chat switches to before the reply ends", async () => {
    const run = await start();
    try {
      const { harness } = run;
      fill(harness, "first topic");
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.provider.setResponses([async () => { await held; return fauxAssistantMessage("THE_WHOLE_REPLY"); }]);

      const reply = harness.session.prompt("a long question");
      await until("the reply to start", () => harness.provider.state.callCount === 1);
      await harness.session.prompt("/compact-once");
      await harness.session.setModel(harness.summarizerModel);
      release();
      await reply;
      await run.compactions(1);

      assert.equal(harness.summarizerProvider.state.callCount, 0);
      assert.equal(getCompactionEntries(harness).length, 0);
      assert.deepEqual(run.notices, ["Compaction starts when this reply ends.", STALE]);
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once typed while an automatic compaction runs after a reply is declined", async () => {
    const run = await start({ chatContextWindow: 1_000 });
    try {
      const { harness } = run;
      fill(harness, "first topic ".repeat(20));
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.summarizerProvider.setResponses([async () => { await held; return down(); }, down]);
      harness.provider.setResponses([summary("reply ".repeat(600)), summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);

      const reply = harness.session.prompt("go on");
      await until("the automatic compaction to ask its model", () => harness.summarizerProvider.state.callCount > 0);
      await harness.session.prompt("/compact-once");
      release();
      await reply;
      await run.compactions(1);
      for (let step = 0; step < 20; step++) await turn();

      assert.deepEqual(run.notices, ["Pi is busy. Type /compact-once when it finishes.", ALERT]);
      assert.equal(harness.provider.state.callCount, 1, "only the reply asked the chat model");
      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("Not now in an older box leaves a /compact-once that is waiting for the reply", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());

      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.provider.setResponses([
        async () => { await held; return fauxAssistantMessage("THE_WHOLE_REPLY"); },
        summary("BY_CHAT"),
        summary("BY_CHAT_SPLIT"),
      ]);
      const reply = harness.session.prompt("a long question");
      await until("the reply to start", () => harness.provider.state.callCount === 1);
      await harness.session.prompt("/compact-once");
      answer("Not now");
      for (let step = 0; step < 20; step++) await turn();
      release();
      await reply;
      await run.compactions(2);

      assert.equal(writer(harness), CHAT);
    } finally {
      await run.harness.close();
    }
  });

  test("after the size handoff fails too, Try again still asks the listed model", async () => {
    const run = await start({ chatContextWindow: 600, settings: listing(SUMMARIZER, { prompt: "{{conversation}}" }), answers: [AGAIN] });
    try {
      const { harness } = run;
      fill(harness, "a long first topic ".repeat(40));
      harness.provider.setResponses([down, down]);
      harness.summarizerProvider.setResponses([summary("BY_LISTED")]);

      await harness.session.prompt("/compact-once");
      await run.compactions(2);

      assert.deepEqual(run.boxes[0]?.[1], [AGAIN, "Not now"]);
      assert.equal(writer(harness), SUMMARIZER);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again after the settings list another model does not ask it, and offers it by name", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());

      await writeFile(join(harness.cwd, ".pi", "pi-controlled-compactor.json"), listing("ghost/other"), "utf8");
      answer(AGAIN);
      await until("box 2", () => run.boxes.length === 2);

      assert.deepEqual(run.boxes[1]?.[1], ["Try other again", ONCE, "Not now"]);
      assert.equal(harness.provider.state.callCount, 0);
      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again chosen while another compaction runs is declined", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());
      harness.summarizerProvider.setResponses([async () => { await held; return down(); }, down]);
      const asked = harness.summarizerProvider.state.callCount;
      const second = assert.rejects(harness.session.compact());
      await until("the second compaction to ask its model", () => harness.summarizerProvider.state.callCount > asked);

      answer(AGAIN);
      await until("the busy notice", () => run.notices.includes("Pi is busy. Type /compact when it finishes."));
      release();
      await second;

      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("a summary of pi's own that could not be saved blames no model", async () => {
    const run = await start({ settings: JSON.stringify({ version: 2, default: { summarizer: { mode: "native" } } }) });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.provider.setResponses([summary("BY_CHAT"), summary("BY_CHAT_SPLIT")]);
      harness.sessionManager.appendCompaction = () => { throw new Error("ENOSPC: no space left on device, write"); };

      await assert.rejects(harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);

      assert.deepEqual(run.boxes, [["Not compacted: the summary could not be saved\nYour chat is unchanged.", [`Try ${OFFLINE_MODEL_ID} again`, "Not now"]]]);
    } finally {
      await run.harness.close();
    }
  });

  // Intent (project rule): the compaction hook never throws, because pi would then compact by itself without being asked.
  test("an adapter that rejects with a value that cannot be read still cancels compaction", async () => {
    const unreadableMessage = Object.defineProperty(new Error(), "message", { get: () => { throw new Error("unreadable"); } });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const rejection of [Object.create(null), unreadableMessage, revoked.proxy]) {
      const run = await start({ settings: listing(SUMMARIZER, { prompt: "{{conversation}}" }), adapter: { summarize: async () => { throw rejection; } } });
      try {
        fill(run.harness, "first topic");
        run.harness.provider.setResponses([summary("PI_UNASKED"), summary("PI_UNASKED_SPLIT")]);

        await assert.rejects(run.harness.session.compact());
        await until("box 1", () => run.boxes.length === 1);

        assert.equal(run.boxes[0]?.[0].split("\n")[0], `Not compacted: ${OFFLINE_SUMMARIZER_MODEL_ID} answered with an error`);
        await run.harness.session.prompt("/compact-once");
        await run.compactions(2);
        await until("box 2", () => run.boxes.length === 2);

        assert.equal(run.harness.provider.state.callCount, 0);
        assert.equal(getCompactionEntries(run.harness).length, 0);
      } finally {
        await run.harness.close();
      }
    }
  });

  test("Try again on a box that could name no model sends nothing until the model has been shown", async () => {
    const settingsNow = "Not compacted: the compactor settings no longer block a retry";
    for (const repaired of [undefined, listing(SUMMARIZER)]) {
      let answer = (_choice: string) => {};
      const late = new Promise<string>((resolve) => { answer = resolve; });
      const run = await start({ settings: "{ broken", answers: [late] });
      try {
        const { harness } = run;
        fill(harness, "first topic");
        await assert.rejects(harness.session.compact());

        const file = join(harness.cwd, ".pi", "pi-controlled-compactor.json");
        if (repaired === undefined) await rm(file);
        else await writeFile(file, repaired, "utf8");
        answer("Try again");
        await until("box 2", () => run.boxes.length === 2);
        await until("the note", () => run.note() !== undefined);

        assert.deepEqual(run.boxes[1], [
          `${settingsNow}\nYour chat is unchanged. Compacting once with ${OFFLINE_MODEL_ID} changes no setting.`,
          repaired === undefined ? ["Not now", ONCE] : [AGAIN, ONCE, "Not now"],
        ]);
        assert.equal(run.notices.at(-1), "The compactor settings no longer block a retry. Nothing was compacted. Type /compact to try again.");
        assert.deepEqual(run.note(), [`${settingsNow}.`, ...NOTE.slice(1)]);
        assert.equal(harness.provider.state.callCount + harness.summarizerProvider.state.callCount, 0);
        assert.equal(getCompactionEntries(harness).length, 0);
      } finally {
        await run.harness.close();
      }
    }
  });

  test("a stale one-time choice calls the settings invalid only while they still block a retry", async () => {
    for (const [bypassed, headline] of [[false, "are invalid"], [true, "no longer block a retry"]] as const) {
      let answer = (_choice: string) => {};
      const late = new Promise<string>((resolve) => { answer = resolve; });
      const run = await start({ settings: "{ broken", answers: [late] });
      try {
        const { harness } = run;
        fill(harness, "first topic");
        await assert.rejects(harness.session.compact());

        if (bypassed) await harness.session.prompt("/compact-profile native");
        await harness.session.setModel(harness.summarizerModel);
        answer(ONCE);
        await until("box 2", () => run.boxes.length === 2);

        assert.equal(run.boxes[1]?.[0].split("\n")[0], `Not compacted: the compactor settings ${headline}`);
        assert.equal(harness.provider.state.callCount + harness.summarizerProvider.state.callCount, 0);
      } finally {
        await run.harness.close();
      }
    }
  });

  test("settings broken again after a retry stopped being blocked are called invalid again", async () => {
    const presses: Array<(choice: string) => void> = [];
    const press = () => new Promise<string>((resolve) => { presses.push(resolve); });
    const run = await start({ settings: "{ broken", answers: [press(), press()] });
    try {
      const { harness } = run;
      const chatModel = harness.session.model!;
      fill(harness, "first topic");
      await assert.rejects(harness.session.compact());

      await harness.session.prompt("/compact-profile native");
      await harness.session.setModel(harness.summarizerModel);
      presses[0]!(ONCE);
      await until("box 2", () => run.boxes.length === 2);
      await harness.session.prompt("/compact-profile reset");
      await harness.session.setModel(chatModel);
      presses[1]!(`Compact once with ${OFFLINE_SUMMARIZER_MODEL_ID}, this chat's own model`);
      await until("box 3", () => run.boxes.length === 3);

      assert.equal(run.boxes[2]?.[0].split("\n")[0], "Not compacted: the compactor settings are invalid");
      assert.equal(run.note()?.[0], "Not compacted: the compactor settings are invalid.");
      assert.equal(run.notices.at(-1), STALE);
      assert.equal(harness.provider.state.callCount + harness.summarizerProvider.state.callCount, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again after a summary could not be saved asks only the model that had written it", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
      harness.sessionManager.appendCompaction = () => { throw new Error("ENOSPC: no space left on device, write"); };
      await assert.rejects(harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);
      assert.equal(run.boxes[0]?.[1][0], AGAIN);

      await rm(join(harness.cwd, ".pi", "pi-controlled-compactor.json"));
      answer(AGAIN);
      await until("box 2", () => run.boxes.length === 2);

      assert.deepEqual(run.boxes[1], ["Not compacted: the summary could not be saved\nYour chat is unchanged.", ["Not now"]]);
      assert.equal(harness.provider.state.callCount, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("closing a typed failure's box does not use up the one automatic warning", async () => {
    const run = await start({ chatContextWindow: 1_000 });
    try {
      const { harness } = run;
      fill(harness, "first topic ".repeat(20));
      harness.summarizerProvider.setResponses(Array.from({ length: 4 }, () => down));
      harness.provider.setResponses([summary("reply ".repeat(600))]);
      await assert.rejects(harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);
      assert.deepEqual(run.notices, []);

      await harness.session.prompt("go on");
      await run.compactions(2);

      assert.deepEqual(run.notices, [ALERT]);
    } finally {
      await run.harness.close();
    }
  });

  test("an overflow compaction that fails opens no box and says the way out", async () => {
    const run = await start();
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.provider.setResponses([
        () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 999999 tokens > 32000 maximum" }),
      ]);
      harness.summarizerProvider.setResponses([down, down]);
      const reasons: string[] = [];
      harness.session.subscribe((event) => {
        if (event.type === "compaction_end") reasons.push(event.reason);
      });

      await harness.session.prompt("go on");
      await run.compactions(1);

      assert.deepEqual(reasons, ["overflow"]);
      assert.deepEqual(run.boxes, []);
      assert.deepEqual(run.notices, [ALERT]);
      assert.deepEqual(run.note(), NOTE);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again keeps what was typed after /compact, when pi's own summary failed too", async () => {
    for (const settings of [listing(SUMMARIZER), JSON.stringify({ version: 2, default: { summarizer: { mode: "native" } } })]) {
      const native = settings.includes("native");
      const run = await start({ settings, answers: [native ? `Try ${OFFLINE_MODEL_ID} again` : AGAIN] });
      try {
        const { harness } = run;
        fill(harness, "first topic");
        const asked: string[] = [];
        const fails = (context: { messages: unknown }) => {
          asked.push(JSON.stringify(context.messages));
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." });
        };
        const model = native ? harness.provider : harness.summarizerProvider;
        model.setResponses([fails, fails]);

        await assert.rejects(harness.session.compact("KEEP_THE_DATES"));
        await run.compactions(2);

        assert.equal(asked.length, 2);
        assert.match(asked[1]!, /KEEP_THE_DATES/);
      } finally {
        await run.harness.close();
      }
    }
  });

  test("a note the host kept across a reload goes at the next success", async () => {
    const run = await start();
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());
      await until("the note", () => run.note() !== undefined);

      await harness.session.reload();
      assert.deepEqual(run.note(), NOTE, "the host still draws it");
      harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
      await harness.session.compact();

      assert.equal(run.note(), undefined);
    } finally {
      await run.harness.close();
    }
  });

  test("in the terminal the note waits until the box has closed", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ mode: "tui", answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.summarizerProvider.setResponses([down, down]);
      await assert.rejects(harness.session.compact());
      await until("box 1", () => run.boxes.length === 1);
      assert.equal(run.note(), undefined);

      answer("Not now");
      await until("the note", () => run.note() !== undefined);

      assert.deepEqual(run.note(), NOTE);
    } finally {
      await run.harness.close();
    }
  });

  test("after the chat's own model failed too, Try again asks the listed model", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      harness.provider.setResponses([down, down]);
      harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);

      await harness.session.prompt("/compact-once");
      await until("box 1", () => run.boxes.length === 1);
      // A person answers after the failed run has ended; an answer in the same tick races its error callback.
      for (let step = 0; step < 20; step++) await turn();
      answer(AGAIN);
      await run.compactions(2);

      assert.equal(writer(harness), SUMMARIZER);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again answered the moment the run fails still asks no model the box did not name", async () => {
    const run = await start({ settings: listing("ghost/other"), answers: ["Try other again"] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      const file = join(harness.cwd, ".pi", "pi-controlled-compactor.json");
      const listAnotherThenFail = async () => { await writeFile(file, listing(SUMMARIZER), "utf8"); return down(); };
      harness.provider.setResponses([listAnotherThenFail, down]);
      harness.summarizerProvider.setResponses([summary("BY_UNNAMED"), summary("BY_UNNAMED_SPLIT")]);

      await harness.session.prompt("/compact-once");
      await until("box 2", () => run.boxes.length === 2);

      assert.deepEqual(run.boxes[1]?.[1], [AGAIN, "Not now"]);
      assert.equal(run.notices.at(-1), STALE);
      assert.equal(harness.summarizerProvider.state.callCount, 0);
      assert.equal(getCompactionEntries(harness).length, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("Try again after the session turns to native says only that the settings no longer block a retry", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ settings: "{ broken", answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      await assert.rejects(harness.session.compact());

      await harness.session.prompt("/compact-profile native");
      answer("Try again");
      await until("box 2", () => run.boxes.length === 2);
      await until("the note", () => run.note() !== undefined);

      assert.equal(run.boxes[1]?.[0].split("\n")[0], "Not compacted: the compactor settings no longer block a retry");
      assert.equal(run.note()?.[0], "Not compacted: the compactor settings no longer block a retry.");
      assert.deepEqual(run.boxes[1]?.[1], ["Not now", ONCE]);
      assert.equal(run.notices.at(-1), "The compactor settings no longer block a retry. Nothing was compacted. Type /compact to try again.");
      assert.equal(harness.provider.state.callCount + harness.summarizerProvider.state.callCount, 0);
    } finally {
      await run.harness.close();
    }
  });

  test("a /compact-once waiting for the reply is dropped when the chat is compacted first, and the person is told", async () => {
    const written = `Compaction summary written by ${SUMMARIZER}. This chat was compacted first, so the waiting one-time compaction was dropped.`;
    for (const mode of ["rpc", "tui"] as const) {
      const run = await start({ chatContextWindow: 1_000, mode });
      try {
        const { harness } = run;
        fill(harness, "first topic ".repeat(20));
        let release = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        harness.provider.setResponses([async () => { await held; return fauxAssistantMessage("reply ".repeat(600)); }]);
        harness.summarizerProvider.setResponses([summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
        let ends = 0;
        harness.session.subscribe((event) => {
          if (event.type === "compaction_end") ends++;
        });

        const reply = harness.session.prompt("go on");
        await until("the reply to start", () => harness.provider.state.callCount === 1);
        await harness.session.prompt("/compact-once");
        release();
        await reply;
        await run.compactions(1);
        for (let step = 0; step < 20; step++) await turn();

        assert.equal(ends, 1);
        assert.equal(writer(harness), SUMMARIZER);
        // Terminal pi redraws the chat after a compaction, which erases a notice: only the writer line stays.
        if (mode === "tui") assert.deepEqual(run.writerLine(), [written]);
        else assert.equal(run.notices.at(-1), written);
      } finally {
        await run.harness.close();
      }
    }
  });

  // "Try again" asks the listed model, as pi's own compaction just did, so nothing the person asked for was dropped.
  test("a Try again waiting for the reply is dropped without being called a one-time compaction", async () => {
    let answer = (_choice: string) => {};
    const late = new Promise<string>((resolve) => { answer = resolve; });
    const run = await start({ chatContextWindow: 1_000, answers: [late] });
    try {
      const { harness } = run;
      fill(harness, "first topic ".repeat(20));
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      harness.provider.setResponses([async () => { await held; return fauxAssistantMessage("reply ".repeat(600)); }]);
      harness.summarizerProvider.setResponses([down, summary("BY_LISTED"), summary("BY_LISTED_SPLIT")]);
      let ends = 0;
      harness.session.subscribe((event) => {
        if (event.type === "compaction_end") ends++;
      });

      await assert.rejects(harness.session.compact());
      await until("the box", () => run.boxes.length === 1);
      const reply = harness.session.prompt("go on");
      await until("the reply to start", () => harness.provider.state.callCount === 1);
      answer(AGAIN);
      for (let step = 0; step < 20; step++) await turn();
      release();
      await reply;
      await run.compactions(2);
      for (let step = 0; step < 20; step++) await turn();

      assert.equal(ends, 2);
      assert.equal(run.notices.at(-1), `Compaction summary written by ${SUMMARIZER}.`);
    } finally {
      await run.harness.close();
    }
  });

  test("/compact-once in a session set to native sends no prompt a lower layer lists", async () => {
    const run = await start({ settings: listing(SUMMARIZER, { prompt: "DISABLED_PROMPT {{conversation}}" }) });
    try {
      const { harness } = run;
      fill(harness, "first topic");
      let asked = "";
      harness.provider.setResponses([(context) => {
        asked = JSON.stringify(context.messages);
        return fauxAssistantMessage("BY_CHAT");
      }, summary("BY_CHAT_SPLIT")]);

      await harness.session.prompt("/compact-profile native");
      await harness.session.prompt("/compact-once");
      await run.compactions(1);

      assert.doesNotMatch(asked, /DISABLED_PROMPT/);
      assert.equal(writer(harness), CHAT);
    } finally {
      await run.harness.close();
    }
  });
}
