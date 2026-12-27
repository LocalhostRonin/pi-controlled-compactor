/**
 * The plugin's own handover note: what happens to a reply over the character ceiling, and how the paths it lists
 * are checked. A complete summary is never refused for its length.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { promptSummaryAdapter } from "../src/pi/summary-adapter.ts";
import { abortedSignal, assistantResponse, compactEvent, fakeModel, preparation, replyStream, usage } from "./compaction-fakes.ts";

const OVER = "a".repeat(50_001);
const FILE_LISTS = "\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\n</modified-files>";
const UNSHORTENED = "The summary is 50,001 characters, over the 50,000 character limit. Asking once for a shorter one gave none, so it was saved whole.";

function summarizer(replies, { onRequest = () => undefined } = {}) {
  const requests = [];
  return {
    requests,
    thinkingLevel: () => undefined,
    streamSimple: (model, context) => {
      requests.push(context.messages[0].content[0].text);
      onRequest(requests.length);
      const reply = replies[requests.length - 1];
      return replyStream(async () => { if (reply instanceof Error) throw reply; return reply; });
    },
  };
}

const summarize = (session, event = compactEvent(), silenceLimitMs = 60_000) =>
  promptSummaryAdapter.summarize({ event, session, model: fakeModel("other", "summarizer"), summarizer: { mode: "specified", models: ["other/summarizer"] }, silenceLimitMs });

test("a reply over the ceiling is asked for once more from the reply alone, and the shorter complete note is saved", async () => {
  const session = summarizer([assistantResponse(OVER), assistantResponse("the shorter note")]);
  const result = await summarize(session);

  assert.equal(session.requests.length, 2);
  assert.ok(session.requests[1].startsWith(`<note>\n${OVER}\n</note>\n\n`));
  assert.equal(session.requests[1].includes("Implement the compact-only extension"), false, "the conversation is not sent again");
  assert.equal(result.summary, `the shorter note${FILE_LISTS}`);
  assert.equal(result.details.lengthNote, "The summary was shortened from 50,001 to 16 characters.");
  assert.equal(result.usage.input, 24);
  assert.equal(result.usage.output, 8);
  assert.deepEqual(result.details.stages.map(({ label }) => label), ["whole-summary", "shortening"]);
});

test("a reply at the ceiling is saved as it is, with one request and nothing said", async () => {
  const session = summarizer([assistantResponse("a".repeat(50_000))]);
  const result = await summarize(session);
  assert.equal(session.requests.length, 1);
  assert.equal("lengthNote" in result.details, false);
  assert.deepEqual(result.usage, usage());
});

test("a note still over the ceiling after shortening is saved, said, and not asked for a third time", async () => {
  const session = summarizer([assistantResponse("a".repeat(60_000)), assistantResponse("b".repeat(55_000))]);
  const result = await summarize(session);
  assert.equal(session.requests.length, 2);
  assert.ok(result.summary.startsWith("b".repeat(55_000)));
  assert.equal(result.details.lengthNote, "The summary was shortened from 60,000 to 55,000 characters, still over the 50,000 character limit.");
});

// A hung shortening must not cost the note that is already whole.
test("a shortening request that sends nothing is left after the silence limit, and the first note is saved", { timeout: 5_000 }, async () => {
  const session = summarizer([assistantResponse(OVER)]);
  const whole = session.streamSimple;
  session.streamSimple = (model, context) =>
    (session.requests.length === 0 ? whole(model, context) : replyStream(() => new Promise(() => undefined)));
  const result = await summarize(session, compactEvent(), 50);

  assert.equal(result.summary, `${OVER}${FILE_LISTS}`);
  assert.equal(result.details.lengthNote, UNSHORTENED);
});

test("when shortening fails or does not get shorter, the complete first note is saved and said", async (t) => {
  const attempts = {
    "the request throws": new Error("connect ECONNREFUSED 127.0.0.1:1"),
    "the reply is an error": assistantResponse("", "error"),
    "the reply is cut off": assistantResponse("half a note", "length"),
    "the reply is empty": assistantResponse(""),
    "the reply is longer": assistantResponse("a".repeat(50_002)),
  };
  for (const [name, second] of Object.entries(attempts)) {
    await t.test(name, async () => {
      const result = await summarize(summarizer([assistantResponse(OVER), second]));
      assert.equal(result.summary, `${OVER}${FILE_LISTS}`);
      assert.equal(result.details.lengthNote, UNSHORTENED);
    });
  }
});

test("an incomplete first reply is never saved and never sent for shortening", async () => {
  const session = summarizer([assistantResponse(OVER, "length")]);
  await assert.rejects(summarize(session), { name: "SummaryRejected", message: "Compact handover summary ended with length" });
  assert.equal(session.requests.length, 1);
});

test("Escape during shortening stops the compaction instead of saving the long note", async () => {
  const controller = new AbortController();
  const session = summarizer([assistantResponse(OVER), assistantResponse("shorter")], {
    onRequest: (count) => { if (count === 2) controller.abort(); },
  });
  await assert.rejects(summarize(session, compactEvent({ signal: controller.signal })), { name: "AbortError" });
  assert.equal(session.requests.length, 2);

  const before = summarizer([]);
  await assert.rejects(summarize(before, compactEvent({ signal: abortedSignal() })), { name: "AbortError" });
  assert.equal(before.requests.length, 0);
});

test("a path under Read first that the input never showed is marked, and every listed path is kept", async () => {
  const messagesToSummarize = [{ role: "user", content: "Log progress in notes/plan.md. The docs/memory folder holds log.md.", timestamp: 1 }];
  const reply = [
    "## Read first",
    "- `notes/plan.md` the plan",
    "- `docs/memory/log.md` the log",
    "- `notes/invented.md` decisions",
    "- `notes/old.md` carried over",
    "",
    "## Next steps",
    "- Create `src/new.ts`",
  ].join("\n");
  const previousSummary = "## Read first\n- `notes/old.md` (path not found in the conversation) carried over";
  const event = compactEvent({ preparation: preparation({ messagesToSummarize, previousSummary }) });

  const result = await summarize(summarizer([assistantResponse(reply)]), event);

  assert.equal(result.summary, [
    "## Read first",
    "- `notes/plan.md` the plan",
    "- `docs/memory/log.md` the log",
    "- `notes/invented.md` (path not found in the conversation) decisions",
    "- `notes/old.md` (path not found in the conversation) carried over",
    "",
    "## Next steps",
    `- Create \`src/new.ts\`${FILE_LISTS}`,
  ].join("\n"));
});

test("a listed path whose two parts the input shows apart counts as found, wherever they join", async () => {
  const messagesToSummarize = [{ role: "user", content: "The draft folder is docs/scratch/decides. Edit pages/review/guide.md next.", timestamp: 1 }];
  const reply = "## Read first\n- `docs/scratch/decides/pages/review/guide.md` the guide";

  const result = await summarize(summarizer([assistantResponse(reply)]), compactEvent({ preparation: preparation({ messagesToSummarize }) }));

  assert.equal(result.summary, `${reply}${FILE_LISTS}`);
});

test("a not-found mark copied from the previous note is checked again", async () => {
  const messagesToSummarize = [{ role: "user", content: "I saved it to notes/later.md.", timestamp: 1 }];
  const copied = "## Read first\n- `notes/later.md` (path not found in the conversation) decisions";
  const event = compactEvent({ preparation: preparation({ messagesToSummarize, previousSummary: copied }) });

  const result = await summarize(summarizer([assistantResponse(copied)]), event);

  assert.equal(result.summary, `## Read first\n- \`notes/later.md\` decisions${FILE_LISTS}`);
});

test("a complete shortening reply that is no shorter is not saved, and its tokens and cost are still recorded", async () => {
  const first = assistantResponse(OVER);
  const second = assistantResponse("a".repeat(50_002));
  second.usage = { ...usage(), cost: { input: 0.5, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.75 } };

  const result = await summarize(summarizer([first, second]));

  assert.equal(result.summary, `${OVER}${FILE_LISTS}`);
  assert.equal(result.usage.input, 24);
  assert.equal(result.usage.cost.total, usage().cost.total + 0.75);
  assert.deepEqual(result.details.stages.map(({ label }) => label), ["whole-summary", "shortening"]);
});

test("the file lists of an earlier summary are not sent to the model, and the saved note lists each once", async () => {
  const previousSummary = `Earlier note${FILE_LISTS}`;
  const session = summarizer([assistantResponse(`New note\n\n<read-files>\nsrc/a.ts\n</read-files>`)]);
  const result = await summarize(session, compactEvent({ preparation: preparation({ previousSummary }) }));

  assert.ok(session.requests[0].includes("<previous-summary>\nEarlier note\n</previous-summary>"), session.requests[0]);
  assert.equal(session.requests[0].includes("src/a.ts"), false);
  assert.equal(result.summary, `New note${FILE_LISTS}`);
});

test("a split turn is one request that holds both the older messages and the turn so far", async () => {
  const event = compactEvent({ preparation: preparation({ isSplitTurn: true, turnPrefixMessages: [{ role: "user", content: "the long turn", timestamp: 2 }] }) });
  const session = summarizer([assistantResponse("one note")]);
  await summarize(session, event);
  assert.equal(session.requests.length, 1);
  assert.match(session.requests[0], /Implement the compact-only extension\n\n\[User\]: the long turn\n<\/conversation>/);
});

test("a chat that does not fit the summary model is refused before any request", async () => {
  const session = summarizer([]);
  const messagesToSummarize = [{ role: "user", content: "x".repeat(120_000), timestamp: 1 }];
  await assert.rejects(summarize(session, compactEvent({ preparation: preparation({ messagesToSummarize }) })), { name: "CompactInputBudgetError" });
  assert.equal(session.requests.length, 0);
});
