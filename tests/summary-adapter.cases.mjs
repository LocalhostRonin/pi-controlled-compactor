/**
 * What the two summary adapters hand the summarizer model and what they refuse to hand back: Pi's own prompt run
 * against another model, and a user's replacement prompt. The model is a fake; each test reads the request it received
 * and the summary or error that came out.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { promptSummaryAdapter, summarizeWithPiPrompt } from "../src/pi/summary-adapter.ts";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { CompactInputBudgetError, REPLACEMENT_SYSTEM_PROMPT, SPLIT_TURN_MARKER } from "../src/core/summary.ts";
import { MAX_SUMMARY_CHARS } from "../src/core/handover.ts";
import { abortedSignal, assistantResponse, compactEvent, fakeModel, preparation, replyStream, usage } from "./compaction-fakes.ts";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REPLACEMENT_REFUSAL = "Compact replacement-prompt summary";
const PI_PROMPT_REFUSAL = "Compact Pi-prompt summary";
const TOOL_CALL = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo no" } };

function summarizer({ completions = [], streams = [], thinking = undefined, onResponse = undefined } = {}) {
  const completed = [];
  const streamed = [];
  return {
    completed,
    streamed,
    thinkingLevel: () => thinking,
    // The plugin's own requests and Pi's carry different system prompts, so each lands in its own record.
    streamSimple: (model, request, options) => {
      const own = request.systemPrompt?.startsWith("You are a compaction summarizer");
      (own ? completed : streamed).push({ model, request, options });
      return replyStream(async () => {
        onResponse?.();
        return (own ? completions : streams).shift() ?? assistantResponse(own ? "offline custom summary" : "offline native-prompt summary");
      });
    },
  };
}

const MODEL = fakeModel("other", "summarizer");

const sameModel = (rest) => ({ mode: "same-model", ...rest });
const specified = (model, rest = {}) => ({ mode: "specified", models: [model], ...rest });

function request(session, { event = compactEvent(), model = MODEL, summarizer = sameModel({ prompt: "summarize {{conversation}}" }) } = {}) {
  return { event, session, model, summarizer, silenceLimitMs: 60_000 };
}

test("a replacement prompt gets its own request, the file tags appended, and a result that keeps pi's boundary", async () => {
  const session = summarizer({ completions: [assistantResponse("  the replacement summary  ")] });
  const event = compactEvent({ customInstructions: "focus on risks" });
  const result = await promptSummaryAdapter.summarize(request(session, { event }));

  assert.equal(result.summary, "the replacement summary\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\n</modified-files>");
  assert.equal(result.firstKeptEntryId, "keep-1");
  assert.equal(result.tokensBefore, 128);
  assert.deepEqual(result.usage, usage());
  assert.deepEqual(result.details, {
    strategy: "replacement-prompt-v1",
    stages: [{ label: "whole-summary", provider: "other", model: "summarizer", usage: usage() }],
    readFiles: ["src/a.ts"],
    modifiedFiles: ["src/b.ts"],
  });

  assert.equal(session.completed.length, 1);
  const [{ model, request: sent, options }] = session.completed;
  assert.equal(model, MODEL);
  assert.equal(sent.systemPrompt, REPLACEMENT_SYSTEM_PROMPT);
  assert.equal(sent.messages.length, 1);
  const prompt = sent.messages[0].content[0].text;
  assert.match(prompt, /^summarize \[User\]: Implement the compact-only extension/);
  assert.match(prompt, /<manual-compact-instructions>\nfocus on risks\n<\/manual-compact-instructions>$/);
  assert.equal("maxTokens" in options, false, "the model's own output limit applies");
  assert.equal(options.cacheRetention, "none");
  assert.match(options.sessionId, UUID_V7);
  assert.equal("reasoning" in options, false, "a model that does not reason is never asked to");
});

// The reply gets room beyond the old share of the reserve.
test("each replacement request gets a fresh session id and no output cap of the plugin's own", async () => {
  const session = summarizer();
  await promptSummaryAdapter.summarize(request(session));
  await promptSummaryAdapter.summarize(request(session));
  assert.deepEqual(session.completed.map(({ options }) => "maxTokens" in options), [false, false]);
  assert.notEqual(session.completed[0].options.sessionId, session.completed[1].options.sessionId);
});

test("a reasoning model is asked to reason at the summarizer's level, else the chat session's, and never when that is off", async () => {
  const reasoning = fakeModel("other", "thinker", { reasoning: true });
  const asked = async (thinking, configured) => {
    const session = summarizer({ thinking });
    await promptSummaryAdapter.summarize(request(session, { model: reasoning, summarizer: sameModel({ prompt: "{{conversation}}", ...configured }) }));
    return session.completed[0].options.reasoning;
  };
  assert.equal(await asked("low", { thinkingLevel: "high" }), "high");
  assert.equal(await asked("low", {}), "low");
  assert.equal(await asked(undefined, {}), undefined);
  assert.equal(await asked("high", { thinkingLevel: "off" }), undefined);
  assert.equal(await asked("off", {}), undefined);
});

test("files from the latest earlier compaction join the tags, and anything that is not a file path is ignored", async () => {
  const session = summarizer();
  const earlier = { type: "compaction", details: { readFiles: ["stale-read.ts"], modifiedFiles: ["stale-write.ts"] } };
  const latest = { type: "compaction", details: { readFiles: ["older-read.ts", 5, null, "z.ts"], modifiedFiles: ["older-write.ts", { path: "x" }] } };
  const event = compactEvent({
    branchEntries: [earlier, latest, { type: "message" }],
    preparation: preparation({ fileOps: { read: new Set(["new-read.ts"]), written: new Set(["z.ts"]), edited: new Set(["a.ts"]) } }),
  });
  const result = await promptSummaryAdapter.summarize(request(session, { event }));
  assert.deepEqual(result.details.readFiles, ["new-read.ts", "older-read.ts"]);
  assert.deepEqual(result.details.modifiedFiles, ["a.ts", "older-write.ts", "z.ts"]);
  assert.match(result.summary, /<read-files>\nnew-read\.ts\nolder-read\.ts\n<\/read-files>\n\n<modified-files>\na\.ts\nolder-write\.ts\nz\.ts\n<\/modified-files>$/);
});

test("earlier compaction details that are missing or malformed add no files", async () => {
  const session = summarizer();
  const withDetails = (details) => compactEvent({ branchEntries: [{ type: "compaction", details }] });
  for (const details of [undefined, "text", { readFiles: "a.ts", modifiedFiles: 7 }, {}]) {
    const result = await promptSummaryAdapter.summarize(request(session, { event: withDetails(details) }));
    assert.deepEqual([result.details.readFiles, result.details.modifiedFiles], [["src/a.ts"], ["src/b.ts"]], JSON.stringify(details));
  }
});

test("a replacement summary that is cut off, empty, or calls a tool is refused with the reason", async () => {
  const refused = async (response, message) => {
    const session = summarizer({ completions: [response] });
    await assert.rejects(promptSummaryAdapter.summarize(request(session)), { message });
  };
  await refused(assistantResponse("partial", "length"), `${REPLACEMENT_REFUSAL} ended with length`);
  await refused(assistantResponse("", "error"), `${REPLACEMENT_REFUSAL} ended with error`);
  await refused(assistantResponse("partial", "aborted"), `${REPLACEMENT_REFUSAL} ended with aborted`);
  await refused(assistantResponse("", "stop", [TOOL_CALL]), `${REPLACEMENT_REFUSAL} attempted to call a tool`);
  await refused(assistantResponse("text", "stop", [{ type: "text", text: "text" }, TOOL_CALL]), `${REPLACEMENT_REFUSAL} attempted to call a tool`);
  await refused(assistantResponse(" \n ", "stop"), `${REPLACEMENT_REFUSAL} was empty`);
  await refused(assistantResponse("", "stop", [{ type: "thinking", thinking: "hidden" }]), `${REPLACEMENT_REFUSAL} was empty`);
});

// A complete summary is never refused for its length. A replacement prompt gets the same treatment as the plugin's own.
test("a replacement prompt's reply over the ceiling is asked for once more, and only the plugin's own prompt has its paths marked", async () => {
  const short = "## Read first\n- `notes/never-mentioned.md` decisions";
  const session = summarizer({ completions: [assistantResponse("a".repeat(MAX_SUMMARY_CHARS + 1)), assistantResponse(short)] });
  const result = await promptSummaryAdapter.summarize(request(session));
  assert.equal(session.completed.length, 2);
  assert.ok(result.summary.startsWith(`${short}\n\n<read-files>`), result.summary);
  assert.equal(result.details.lengthNote, "The summary was shortened from 50,001 to 52 characters.");
});

test("a replacement request that cannot fit the model is refused before the model is called", async () => {
  const session = summarizer();
  const tight = fakeModel("other", "tight", { contextWindow: 1100 });
  const budget = (1100 - 819) * 3 - REPLACEMENT_SYSTEM_PROMPT.length;
  await assert.rejects(promptSummaryAdapter.summarize(request(session, { model: tight, summarizer: sameModel({ prompt: "summarize {{conversation}} " + "pad ".repeat(400) }) })), (error) => {
    assert.ok(error instanceof CompactInputBudgetError);
    const sized = /^Compact replacement request is (\d+) characters; model input budget is (\d+)$/.exec(error.message);
    assert.ok(sized, error.message);
    assert.equal(Number(sized[2]), budget);
    assert.ok(Number(sized[1]) > budget);
    return true;
  });
  const hopeless = fakeModel("other", "hopeless", { contextWindow: 100 });
  await assert.rejects(promptSummaryAdapter.summarize(request(session, { model: hopeless })), { message: /model input budget is 0$/ });
  assert.equal(session.completed.length, 0);
});

test("a model with no usable context window, or a reserve with no room for output, is refused before the model is called", async () => {
  const session = summarizer();
  for (const contextWindow of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      promptSummaryAdapter.summarize(request(session, { model: fakeModel("other", "bad", { contextWindow }) })),
      { name: "CompactInputBudgetError", message: "Compact replacement prompt model has an invalid context window" },
    );
  }
  const noRoom = compactEvent({ preparation: preparation({ settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 100 } }) });
  await assert.rejects(promptSummaryAdapter.summarize(request(session, { event: noRoom })), { name: "CompactInputBudgetError", message: "Compact replacement prompt has no output-token budget" });
  assert.equal(session.completed.length, 0);
});

test("a replacement prompt with a placeholder pi does not fill is refused before the model is called", async () => {
  const session = summarizer();
  await assert.rejects(
    promptSummaryAdapter.summarize(request(session, { summarizer: sameModel({ prompt: "summarize {{history}}" }) })),
    { message: "Unsupported compact prompt placeholder {{history}}" },
  );
  assert.equal(session.completed.length, 0);
});

test("a cancelled compaction stops a replacement prompt before the call and discards an answer that arrives after", async () => {
  const before = summarizer();
  await assert.rejects(promptSummaryAdapter.summarize(request(before, { event: compactEvent({ signal: abortedSignal() }) })), { name: "AbortError" });
  assert.equal(before.completed.length, 0);

  const controller = new AbortController();
  const during = summarizer({ onResponse: () => controller.abort() });
  await assert.rejects(promptSummaryAdapter.summarize(request(during, { event: compactEvent({ signal: controller.signal }) })), { name: "AbortError" });
  assert.equal(during.completed[0].options.signal.aborted, true, "the request itself is stopped");
  assert.equal(during.completed.length, 1);
});

test("pi's own prompt runs against the chosen model and comes back with its file tags and a stage that names that model", async () => {
  const session = summarizer({ streams: [assistantResponse("native summary text")] });
  const result = await summarizeWithPiPrompt(request(session, { summarizer: specified("other/summarizer") }));
  assert.equal(result.summary, "native summary text\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\n</modified-files>");
  assert.equal(result.firstKeptEntryId, "keep-1");
  assert.equal(result.tokensBefore, 128);
  assert.deepEqual(result.usage, usage());
  assert.deepEqual(result.details, {
    readFiles: ["src/a.ts"],
    modifiedFiles: ["src/b.ts"],
    strategy: "pi-prompt-v1",
    stages: [{ label: "pi-prompt", provider: "other", model: "summarizer" }],
  });
  assert.equal(session.streamed.length, 1);
  assert.equal(session.streamed[0].model, MODEL);
  assert.equal(session.completed.length, 0);
});

const MUST_KEEP = [/goals/, /constraints/, /verified facts/, /exact file paths/, /open items/, /context-evidence:<sha256> reference/];

test("both prompts ask the summarizer to keep what a later turn needs, without replacing what /compact was given", async () => {
  const native = summarizer();
  const event = compactEvent({
    customInstructions: "focus on risks",
    preparation: preparation({ isSplitTurn: true, turnPrefixMessages: [{ role: "user", content: "the long turn", timestamp: 2 }] }),
  });
  await summarizeWithPiPrompt(request(native, { event, summarizer: specified("other/summarizer") }));
  assert.equal(native.streamed.length, 2, "history and turn prefix");
  const replacement = summarizer();
  await promptSummaryAdapter.summarize(request(replacement, { event }));
  const [own] = replacement.completed;
  const [history, turnPrefix] = native.streamed.map(({ request: sent }) => sent.messages.at(-1).content[0].text);
  for (const text of [history, `${own.request.systemPrompt}\n${own.request.messages[0].content[0].text}`]) {
    for (const wanted of [...MUST_KEEP, /focus on risks/]) assert.match(text, wanted);
  }
  // Pi 0.87.1 gives the turn prefix request none of /compact's text.
  for (const wanted of [...MUST_KEEP, /focus on risks/]) assert.equal(wanted.test(turnPrefix), VERSION !== "0.87.1", String(wanted));
});

test("pi's prompt carries the earlier compaction's files, and asks a reasoning model to reason at the summarizer's level", async () => {
  const session = summarizer({ thinking: "low" });
  const event = compactEvent({
    branchEntries: [{ type: "compaction", details: { readFiles: ["older-read.ts", 5], modifiedFiles: ["older-write.ts", null] } }],
  });
  const reasoning = fakeModel("other", "thinker", { reasoning: true });
  const result = await summarizeWithPiPrompt(request(session, { event, model: reasoning, summarizer: specified("other/thinker", { thinkingLevel: "high" }) }));
  assert.deepEqual(result.details.readFiles, ["older-read.ts", "src/a.ts"]);
  assert.deepEqual(result.details.modifiedFiles, ["older-write.ts", "src/b.ts"]);
  assert.equal(session.streamed[0].options.reasoning, "high");

  const inherited = summarizer({ thinking: "medium" });
  await summarizeWithPiPrompt(request(inherited, { model: reasoning, summarizer: specified("other/thinker") }));
  assert.equal(inherited.streamed[0].options.reasoning, "medium");
  const off = summarizer({ thinking: "off" });
  await summarizeWithPiPrompt(request(off, { model: reasoning, summarizer: specified("other/thinker") }));
  assert.equal("reasoning" in off.streamed[0].options, false);
});

test("pi's prompt refuses a summary that is cut off, empty, or calls a tool, and says which run it was", async () => {
  const refused = async (response, message) => {
    const session = summarizer({ streams: [response] });
    await assert.rejects(summarizeWithPiPrompt(request(session, { summarizer: specified("other/summarizer") })), { message });
  };
  await refused(assistantResponse("partial", "length"), `${PI_PROMPT_REFUSAL} ended with length`);
  await refused(assistantResponse("", "stop", [TOOL_CALL]), `${PI_PROMPT_REFUSAL} attempted to call a tool`);
  await refused(assistantResponse("   "), `${PI_PROMPT_REFUSAL} was empty`);
});

test("a cancelled compaction stops pi's prompt before the model is called and discards an answer that arrives after", async () => {
  const before = summarizer();
  await assert.rejects(summarizeWithPiPrompt(request(before, { event: compactEvent({ signal: abortedSignal() }) })), { name: "AbortError" });
  assert.equal(before.streamed.length, 0);

  const controller = new AbortController();
  const during = summarizer({ onResponse: () => controller.abort() });
  await assert.rejects(summarizeWithPiPrompt(request(during, { event: compactEvent({ signal: controller.signal }) })), { name: "AbortError" });
  assert.equal(during.streamed[0].options.signal.aborted, true, "the request itself is stopped");
  assert.equal(during.streamed.length, 1);
});

const budgetRefusal = async (event, model, pattern) => {
  const session = summarizer();
  await assert.rejects(summarizeWithPiPrompt(request(session, { event, model })), (error) => {
    assert.ok(error instanceof CompactInputBudgetError, `${error}`);
    assert.match(error.message, pattern);
    return true;
  });
  assert.equal(session.streamed.length, 0, "the model is not called when the input cannot fit");
};

test("pi's prompt refuses a model with no usable context window before calling it", async () => {
  for (const contextWindow of [0, Number.NaN]) {
    await budgetRefusal(compactEvent(), fakeModel("other", "bad", { contextWindow }), /^Pi-prompt summarizer has an invalid context window$/);
  }
});

test("pi's prompt refuses history that cannot fit the model, counting the previous summary and instructions with it", async () => {
  const cramped = fakeModel("other", "cramped", { contextWindow: 1000 });
  await budgetRefusal(compactEvent(), cramped, /^Pi-prompt history estimate is \d+ characters; model input budget is 0\. Chunking is unavailable\.$/);

  const roomy = fakeModel("other", "roomy", { contextWindow: 3000 });
  const budget = (3000 - 819) * 3 - 4096;
  const fitting = compactEvent({ preparation: preparation({ messagesToSummarize: [{ role: "user", content: "x".repeat(budget - 400), timestamp: 1 }] }) });
  const session = summarizer();
  await summarizeWithPiPrompt(request(session, { event: fitting, model: roomy, summarizer: specified("other/roomy") }));
  assert.equal(session.streamed.length, 1, "history alone fits");

  const withExtras = compactEvent({
    preparation: preparation({ messagesToSummarize: fitting.preparation.messagesToSummarize, previousSummary: "p".repeat(300) }),
    customInstructions: "i".repeat(300),
  });
  await budgetRefusal(withExtras, roomy, new RegExp(`^Pi-prompt history estimate is \\d+ characters; model input budget is ${budget}\\.`));
});

test("with a split turn pi's prompt budgets the history and the turn prefix separately and names the one that does not fit", async () => {
  const model = fakeModel("other", "split", { contextWindow: 2400 });
  const turn = (history, prefix) => compactEvent({
    preparation: preparation({
      isSplitTurn: true,
      messagesToSummarize: [{ role: "user", content: history, timestamp: 1 }],
      turnPrefixMessages: [{ role: "user", content: prefix, timestamp: 2 }],
    }),
  });
  await budgetRefusal(turn("h".repeat(2000), "short"), model, /^Pi-prompt history estimate is \d+ characters; model input budget is 647\./);
  await budgetRefusal(turn("short", "p".repeat(2000)), model, /^Pi-prompt turn-prefix estimate is \d+ characters; model input budget is 1568\./);
});

test("a split turn with no history to summarize is budgeted on its prefix alone and still labelled", async () => {
  const session = summarizer({ streams: [assistantResponse("prefix summary")] });
  const event = compactEvent({
    preparation: preparation({
      isSplitTurn: true,
      messagesToSummarize: [],
      turnPrefixMessages: [{ role: "user", content: "the long turn", timestamp: 2 }],
    }),
  });
  const result = await summarizeWithPiPrompt(request(session, { event, summarizer: specified("other/summarizer") }));
  assert.equal(session.streamed.length, 1);
  assert.match(result.summary, /^No prior history\.\n\n> \[HISTORY\] [^\n]*before the split turn[^\n]*\n\n---\n\n\*\*Turn Context \(split turn\):\*\*\n\n> \[TURN_PREFIX\] [^\n]*earlier part of the split turn[^\n]*\n\nprefix summary/);
});

test("a model without an output limit still gets a budget from the reserve", async () => {
  const unlimited = fakeModel("other", "unlimited", { maxTokens: 0, contextWindow: 3000 });
  const session = summarizer();
  await summarizeWithPiPrompt(request(session, { model: unlimited, summarizer: specified("other/unlimited") }));
  assert.equal(session.streamed.length, 1);
  const tooBig = compactEvent({ preparation: preparation({ messagesToSummarize: [{ role: "user", content: "x".repeat(5000), timestamp: 1 }] }) });
  await budgetRefusal(tooBig, unlimited, new RegExp(`model input budget is ${(3000 - 819) * 3 - 4096}\\.`));
});

test("only a summary with exactly one split marker is labelled, so a quoted marker is never mistaken for pi's own", async () => {
  const splitEvent = () => compactEvent({
    preparation: preparation({
      isSplitTurn: true,
      turnPrefixMessages: [{ role: "user", content: "later work", timestamp: 2 }],
    }),
  });
  const run = async (history) => {
    const session = summarizer({ streams: [assistantResponse(history), assistantResponse("newer prefix")] });
    return (await summarizeWithPiPrompt(request(session, { event: splitEvent(), summarizer: specified("other/summarizer") }))).summary;
  };
  const quoted = await run(`History quotes the marker${SPLIT_TURN_MARKER}as a literal example`);
  assert.equal(quoted.split(SPLIT_TURN_MARKER).length, 3, "two markers: the quoted one and pi's own");
  assert.equal(quoted.includes("[HISTORY]"), false);
  assert.equal(quoted.includes("[TURN_PREFIX]"), false);
  const plain = await run("plain history");
  assert.equal(plain.includes("[HISTORY]"), true);
  assert.equal(plain.includes("[TURN_PREFIX]"), true);
  assert.equal(plain.match(/\[HISTORY\]/g).length, 1);
});

test("a reply that is only a recovery section is no summary, from either prompt and from either part of a split turn", async () => {
  const block = assistantResponse("<context-recovery>\nnothing else\n</context-recovery>");
  await assert.rejects(promptSummaryAdapter.summarize(request(summarizer({ completions: [block] }))), { message: `${REPLACEMENT_REFUSAL} was empty` });
  const split = compactEvent({ preparation: preparation({ isSplitTurn: true, turnPrefixMessages: [{ role: "user", content: "the long turn", timestamp: 2 }] }) });
  for (const streams of [[block, assistantResponse("the turn")], [assistantResponse("the history"), block]]) {
    const session = summarizer({ streams: [...streams] });
    await assert.rejects(summarizeWithPiPrompt(request(session, { event: split, summarizer: specified("other/summarizer") })), { message: `${PI_PROMPT_REFUSAL} was empty` });
  }
});

test("a recovery section a reply copied back is removed from both parts of a split turn", async () => {
  const echoed = (body) => assistantResponse(`${body}\n\n<context-recovery>\nan earlier section\n</context-recovery> `);
  const split = compactEvent({ preparation: preparation({ isSplitTurn: true, turnPrefixMessages: [{ role: "user", content: "the long turn", timestamp: 2 }] }) });
  const session = summarizer({ streams: [echoed("the history"), echoed("the turn")] });
  const { summary } = await summarizeWithPiPrompt(request(session, { event: split, summarizer: specified("other/summarizer") }));
  assert.match(summary, /the history[\s\S]*the turn/);
  assert.doesNotMatch(summary, /context-recovery|an earlier section/);
});

// File lists are added by code, so a reply made of nothing else holds no note.
test("a reply that holds only file lists is empty, and a model with no output limit still gets the request", async () => {
  const session = summarizer({ completions: [assistantResponse("<read-files>\nsrc/a.ts\n</read-files>")] });
  await assert.rejects(promptSummaryAdapter.summarize(request(session)), { message: `${REPLACEMENT_REFUSAL} was empty` });
  const unlimited = summarizer();
  await promptSummaryAdapter.summarize(request(unlimited, { model: fakeModel("other", "summarizer", { maxTokens: 0 }) }));
  assert.equal(unlimited.completed.length, 1);
});
