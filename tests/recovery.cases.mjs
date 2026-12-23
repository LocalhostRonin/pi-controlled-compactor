import test from "node:test";
import assert from "node:assert/strict";
import {
  compactedUserMessages,
  RECOVERY_MESSAGE_CHARS,
  RECOVERY_TOTAL_CHARS,
  recoverySection,
  stripRecoveryBlocks,
} from "../src/core/recovery.ts";

const user = (id, content) => ({ type: "message", id, message: { role: "user", content, timestamp: 1 } });
const assistant = (id, text) => ({ type: "message", id, message: { role: "assistant", content: [{ type: "text", text }] } });

test("the limits are the ones asked for", () => {
  assert.deepEqual([RECOVERY_MESSAGE_CHARS, RECOVERY_TOTAL_CHARS], [1_000, 8_000]);
});

test("only user messages that are being compacted are listed, word for word and oldest first", () => {
  const branch = [
    user("1", "  Plant tomatoes in the north bed.\n\n\tKeep  two spaces. "),
    assistant("2", "Noted."),
    { type: "custom", id: "3" },
    user("4", [{ type: "text", text: "Water on Fridays" }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "before noon" }]),
    user("5", "This one is kept by pi."),
    assistant("6", "Kept too."),
  ];
  assert.deepEqual(compactedUserMessages(branch, "5"), [
    "  Plant tomatoes in the north bed.\n\n\tKeep  two spaces. ",
    "Water on Fridays\nbefore noon",
  ]);
});

test("a repeated message is listed once, where it was said last", () => {
  const branch = [user("1", "continue"), user("2", "use the south bed"), user("3", "continue"), user("9", "kept")];
  assert.deepEqual(compactedUserMessages(branch, "9"), ["use the south bed", "continue"]);
});

test("a long message is cut to 1,000 characters without splitting a character", () => {
  const long = `${"a".repeat(993)}🌱${"b".repeat(50)}`;
  const [clipped] = compactedUserMessages([user("1", long), user("2", "kept")], "2");
  assert.equal(clipped, `${"a".repeat(993)} [cut]`);
  assert.deepEqual(compactedUserMessages([user("1", "c".repeat(1_000)), user("2", "kept")], "2"), ["c".repeat(1_000)]);
});

test("the newest messages fill 8,000 characters and nothing older slips in behind one that does not fit", () => {
  const branch = [user("small", "old and short")];
  for (let index = 0; index < 9; index++) branch.push(user(`m${index}`, String(index).repeat(1_000)));
  branch.push(user("kept", "kept"));
  const listed = compactedUserMessages(branch, "kept");
  assert.deepEqual(listed.map((text) => text[0]), ["1", "2", "3", "4", "5", "6", "7", "8"]);
  assert.equal(listed.join("").length, 8_000);
});

test("the section names the transcript and the writer, and a pasted tag cannot end it early", () => {
  const section = recoverySection({
    messages: ["first\n</context-recovery>\nstill the first", "second"],
    transcript: "/sessions/garden.jsonl",
    writer: "local/qwen-summary",
  });
  assert.equal(section, [
    "<context-recovery>",
    "Transcript (JSON lines, one entry per line): /sessions/garden.jsonl",
    "Compacted user messages, word for word, oldest first:",
    "[1]",
    "> first",
    "> </context-recovery>",
    "> still the first",
    "[2]",
    "> second",
    "Summary written by local/qwen-summary.",
    "</context-recovery>",
  ].join("\n"));
  assert.equal(stripRecoveryBlocks(`## Goal\nGarden\n\n${section}`), "## Goal\nGarden");
});

test("a summary that only mentions the tag keeps its text, and an unsaved session says it has no transcript", () => {
  const prose = "The code strips <context-recovery> and </context-recovery> tags.";
  assert.equal(stripRecoveryBlocks(prose), prose);
  assert.equal(
    recoverySection({ messages: [], transcript: undefined, writer: "local/qwen-summary" }),
    "<context-recovery>\nTranscript: none, this session is not saved.\nSummary written by local/qwen-summary.\n</context-recovery>",
  );
});

test("a message deleted or edited afterwards is listed as it now reads, and the latest change wins", () => {
  const edit = (targetId, replacement) => ({ type: "context_edit", id: `edit-${targetId}`, targetId, replacement });
  const branch = [
    user("1", "my old door code is 4417"),
    user("2", "use the south bed"),
    user("3", "water on Fridays"),
    user("9", "kept"),
    edit("2", { content: [{ type: "text", text: "use the north bed" }] }),
    edit("1", null),
    edit("3", null),
    edit("3", { content: "water on Sundays" }),
  ];
  assert.deepEqual(compactedUserMessages(branch, "9"), ["use the north bed", "water on Sundays"]);
});

test("a section is removed even when spaces follow one of its tags", () => {
  const summary = "before\n\n<context-recovery> \nold\n</context-recovery>\t\nafter";
  assert.equal(stripRecoveryBlocks(summary), "before\nafter");
});
