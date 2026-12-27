/**
 * The text the summarizer is given and the text that goes back with a summary: the user's prompt filled in, the file
 * tags kept inside their size limit, and the split-turn marker found only when it is unambiguous.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  CompactInputBudgetError,
  SPLIT_TURN_MARKER,
  appendFileTags,
  findSingleSplitBoundary,
  formatFileOperations,
  hasPrompt,
  interceptsCompaction,
  renderPrompt,
  summarizerModels,
} from "../src/core/summary.ts";

const VALUES = { conversation: "CONVERSATION", previousSummary: "PREVIOUS", turnPrefix: "PREFIX", customInstructions: "FOCUS" };
const NO_EXTRAS = { conversation: "CONVERSATION", previousSummary: "", turnPrefix: "", customInstructions: "" };

test("every placeholder a prompt names is filled where it stands, and nothing is added after it", () => {
  const template = "a {{conversation}} b {{previousSummary}} c {{turnPrefix}} d {{customInstructions}} e {{conversation}}";
  assert.equal(renderPrompt(template, VALUES), "a CONVERSATION b PREVIOUS c PREFIX d FOCUS e CONVERSATION");
  assert.equal(renderPrompt("{{conversation}}", { ...NO_EXTRAS, conversation: "costs $& and $1" }), "costs $& and $1", "values are inserted literally");
});

test("what a prompt leaves out is appended under its own tag, but only when there is something to say", () => {
  assert.equal(
    renderPrompt("summarize", VALUES),
    "summarize\n\n<conversation>\nCONVERSATION\n</conversation>"
      + "\n\n<previous-summary>\nPREVIOUS\n</previous-summary>"
      + "\n\n<split-turn-prefix>\nPREFIX\n</split-turn-prefix>"
      + "\n\n<manual-compact-instructions>\nFOCUS\n</manual-compact-instructions>",
  );
  assert.equal(renderPrompt("summarize", NO_EXTRAS), "summarize\n\n<conversation>\nCONVERSATION\n</conversation>");
  assert.equal(renderPrompt("{{conversation}} {{turnPrefix}}", VALUES), "CONVERSATION PREFIX\n\n<previous-summary>\nPREVIOUS\n</previous-summary>\n\n<manual-compact-instructions>\nFOCUS\n</manual-compact-instructions>");
});

test("a placeholder the compactor does not fill is refused by name, not left in the prompt", () => {
  assert.throws(() => renderPrompt("{{conversation}} {{history}}", VALUES), { message: "Unsupported compact prompt placeholder {{history}}" });
});

test("a summarizer has a prompt only when the prompt is not empty", () => {
  assert.equal(hasPrompt({ mode: "same-model", prompt: "x" }), true);
  assert.equal(hasPrompt({ mode: "same-model", prompt: "" }), false);
  assert.equal(hasPrompt({ mode: "specified", models: ["a/b"] }), false);
});

test("a summarizer intercepts compaction when a model is named or a prompt replaces pi's, and its model is the first one named", () => {
  assert.equal(interceptsCompaction({ mode: "native" }), false);
  assert.equal(interceptsCompaction({ mode: "same-model" }), false);
  assert.equal(interceptsCompaction({ mode: "same-model", thinkingLevel: "high", failurePolicy: "native" }), false);
  assert.equal(interceptsCompaction({ mode: "same-model", prompt: "x" }), true);
  assert.equal(interceptsCompaction({ mode: "specified", models: ["a/b"] }), true);
  assert.deepEqual(summarizerModels({ mode: "specified", models: ["a/b", "c/d"] }), ["a/b", "c/d"]);
  assert.deepEqual(summarizerModels({ mode: "same-model", prompt: "x" }), [undefined], "one request, to the chat model");
});

test("the budget error is its own type with its own name, and the file tags follow a trimmed summary", () => {
  const error = new CompactInputBudgetError("too big");
  assert.ok(error instanceof Error);
  assert.equal(error.name, "CompactInputBudgetError");
  assert.equal(error.message, "too big");
  assert.equal(appendFileTags("  summary \n", "\n\n<read-files>\na\n</read-files>"), "summary\n\n<read-files>\na\n</read-files>");
  assert.equal(appendFileTags("summary", ""), "summary");
});

const paths = (prefix, count) => Array.from({ length: count }, (_, index) => `src/${prefix}/file-${String(index).padStart(3, "0")}.ts`);

test("file tags list every file when they fit, and nothing when there are no files", () => {
  assert.equal(formatFileOperations([], []), "");
  assert.equal(formatFileOperations(["a.ts"], []), "\n\n<read-files>\na.ts\n</read-files>");
  assert.equal(formatFileOperations([], ["b.ts"]), "\n\n<modified-files>\nb.ts\n</modified-files>");
  assert.equal(formatFileOperations(["a.ts"], ["b.ts"]), "\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>");
  const many = formatFileOperations(paths("r", 40), paths("m", 2));
  assert.equal(formatFileOperations(paths("r", 40), paths("m", 2), many.length), many, "a limit equal to the full size changes nothing");
});

test("over the limit, file tags drop read files first, keep the earliest, and count what they left out", () => {
  const read = paths("read", 40);
  const modified = paths("modified", 2);
  const text = formatFileOperations(read, modified, 700);
  assert.ok(text.length <= 700);
  const omitted = Number(/\[(\d+) more not shown\]\n<\/read-files>/.exec(text)?.[1]);
  assert.ok(omitted > 0 && omitted < read.length);
  assert.equal(
    text,
    `\n\n<read-files>\n${read.slice(0, read.length - omitted).join("\n")}\n[${omitted} more not shown]\n</read-files>\n\n<modified-files>\n${modified.join("\n")}\n</modified-files>`,
  );
  const roomier = formatFileOperations(read, modified, 740);
  assert.ok(Number(/\[(\d+) more not shown\]\n<\/read-files>/.exec(roomier)?.[1] ?? 0) <= omitted, "a larger limit never omits more");
});

test("when the read files are all gone the modified files are cut next, and a limit nothing fits in gives no tags", () => {
  const read = paths("read", 3);
  const modified = paths("modified", 30);
  const text = formatFileOperations(read, modified, 400);
  assert.ok(text.length <= 400);
  assert.match(text, /<read-files>\n+\[3 more not shown\]\n<\/read-files>/);
  const omitted = Number(/\[(\d+) more not shown\]\n<\/modified-files>/.exec(text)?.[1]);
  assert.ok(omitted > 0);
  assert.ok(text.includes(`<modified-files>\n${modified.slice(0, modified.length - omitted).join("\n")}`));
  assert.equal(formatFileOperations(read, modified, 10), "");
  assert.equal(formatFileOperations(read, modified, 0), "");
});

test("the split marker is found only when it appears exactly once", () => {
  assert.equal(findSingleSplitBoundary("no marker here"), undefined);
  assert.equal(findSingleSplitBoundary(`history${SPLIT_TURN_MARKER}prefix`), "history".length);
  assert.equal(findSingleSplitBoundary(`a${SPLIT_TURN_MARKER}b${SPLIT_TURN_MARKER}c`), undefined);
  assert.equal(findSingleSplitBoundary(SPLIT_TURN_MARKER), 0);
});
