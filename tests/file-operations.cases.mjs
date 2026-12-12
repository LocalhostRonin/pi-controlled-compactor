import test from "node:test";
import assert from "node:assert/strict";
import { formatFileOperations } from "../src/summary-adapter.ts";

test("bounds a very long file list quickly", () => {
  const many = Array.from({ length: 20_000 }, (_, index) => `src/generated/file-${index}.ts`);
  const started = Date.now();
  const text = formatFileOperations(many, many.slice(0, 5_000), 8_000);
  assert.ok(Date.now() - started < 2_000, "bounding is not quadratic");
  assert.ok(text.length <= 8_000);
  assert.match(text, /\[\d+ more not shown\]/);
});

test("bounds visible file tags to the character cap and counts the omitted paths", () => {
  const many = Array.from({ length: 400 }, (_, index) => `src/generated/file-${String(index).padStart(3, "0")}.ts`);
  const text = formatFileOperations([], many, 4_000);
  assert.ok(text.length <= 4_000);
  assert.match(text, /<modified-files>\n[\s\S]*\[\d+ more not shown\]\n<\/modified-files>/);
  assert.doesNotMatch(text, /<read-files>/);
});

test("omits read files before any modified file when the tags exceed the cap", () => {
  const read = Array.from({ length: 50 }, (_, index) => `src/read-only/file-${String(index).padStart(2, "0")}.ts`);
  const modified = Array.from({ length: 5 }, (_, index) => `src/modified/file-${index}.ts`);
  const oneReadFileOmitted = [
    "",
    "",
    `<read-files>\n${read.slice(0, 49).join("\n")}\n[1 more not shown]\n</read-files>`,
    "",
    `<modified-files>\n${modified.join("\n")}\n</modified-files>`,
  ].join("\n");
  assert.ok(formatFileOperations(read, modified).length > oneReadFileOmitted.length, "the cap forces an omission");
  assert.equal(formatFileOperations(read, modified, oneReadFileOmitted.length), oneReadFileOmitted);
});
