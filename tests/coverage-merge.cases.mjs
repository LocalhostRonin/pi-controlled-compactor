/**
 * The node runner's coverage, measured from the raw V8 report of each test process: one result whatever order
 * the processes finish in, and a line, branch or function counts as run when any one process ran it.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { measureV8, measurement } from "../scripts/coverage-floor.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const at = (lines, branches, functions) => ({
  lines: { uncovered: lines },
  branches: { uncovered: branches },
  functions: { uncovered: functions },
});

// Ten lines of ten characters, the newline included: line n (from 0) spans offsets 10n to 10n + 9.
const TEN_LINES = "xxxxxxxxx\n".repeat(10);

const urlOf = (path) => pathToFileURL(join(ROOT, path)).href;

const range = ([startOffset, endOffset, count]) => ({ startOffset, endOffset, count });

const fn = (functionName, isBlockCoverage, ...ranges) => ({ functionName, isBlockCoverage, ranges: ranges.map(range) });

const reportAt = (url, ...functions) => ({ result: [{ scriptId: "1", url, functions }] });

const report = (path, ...functions) => reportAt(urlOf(path), ...functions);

const measure = (reports, sources = { "src/a.ts": TEN_LINES }) => measureV8(reports, {
  root: ROOT,
  readSource: (path) => {
    assert.ok(path in sources, `${path} was read but is not a source of the test`);
    return sources[path];
  },
});

// V8 leaves out a block that ran as often as its parent, so processes report different blocks for one function.
const scriptOf = (...ranges) => report("src/a.ts", fn("", true, ...ranges));

const orders = (items) => items.length <= 1
  ? [items]
  : items.flatMap((item, index) => orders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));

const DISAGREEING = [
  scriptOf([0, 100, 3], [30, 70, 0], [80, 90, 0]),
  scriptOf([0, 100, 1], [20, 60, 0]),
  scriptOf([0, 100, 1], [0, 30, 0], [50, 60, 0], [70, 100, 0]),
];

test("the same per-process reports give one measurement in every order, though they disagree on block structure", () => {
  const measured = orders(DISAGREEING).map((order) => measure(order));
  assert.equal(measured.length, 6);
  for (const outcome of measured) assert.deepEqual(outcome, measured[0]);
  assert.deepEqual(measured[0], { overall: at(1, 1, 0), files: { "src/a.ts": at(1, 1, 0) } });
});

test("an area no process ran stays uncovered when the processes' unrun blocks only partly overlap", () => {
  const partly = [scriptOf([0, 100, 1], [30, 70, 0]), scriptOf([0, 100, 1], [50, 90, 0])];
  for (const order of orders(partly)) {
    assert.deepEqual(measure(order), { overall: at(2, 1, 0), files: { "src/a.ts": at(2, 1, 0) } });
  }
});

test("a function, branch and line count as run when any one process ran them, and as not run only when none did", () => {
  const ranBySomeProcess = [
    report("src/a.ts",
      fn("", true, [0, 100, 1]),
      fn("ranByFirst", false, [10, 20, 1]),
      fn("ranByNone", false, [20, 30, 0]),
      fn("ranBySecond", false, [30, 40, 0]),
      fn("branches", true, [40, 70, 1], [50, 60, 0], [60, 70, 0])),
    report("src/a.ts",
      fn("", true, [0, 100, 1]),
      fn("ranByFirst", false, [10, 20, 0]),
      fn("ranByNone", false, [20, 30, 0]),
      fn("ranBySecond", false, [30, 40, 1]),
      fn("branches", true, [40, 70, 1], [60, 70, 0])),
  ];
  for (const order of orders(ranBySomeProcess)) {
    assert.deepEqual(measure(order), { overall: at(2, 1, 1), files: { "src/a.ts": at(2, 1, 1) } });
  }
});

// A test that imports a source again under a query or a hash gets a second script of the same file, which Node's own coverage reports as a second record.
test("one source loaded under several urls counts as one file, run where any copy ran it", () => {
  const url = urlOf("src/a.ts");
  const unrunMiddle = fn("", true, [0, 100, 1], [30, 70, 0]);
  const unrunStart = fn("", true, [0, 100, 1], [0, 40, 0]);
  const unrunEnd = fn("", true, [0, 100, 1], [60, 100, 0]);
  const acrossProcesses = [reportAt(url, unrunMiddle), reportAt(`${url}?fresh=1`, unrunStart)];
  for (const order of orders(acrossProcesses)) {
    assert.deepEqual(measure(order), { overall: at(1, 1, 0), files: { "src/a.ts": at(1, 1, 0) } });
  }
  const oneProcess = { result: [
    { scriptId: "1", url, functions: [unrunMiddle] },
    { scriptId: "2", url: `${url}?fresh=1`, functions: [unrunStart] },
    { scriptId: "3", url: `${url}#again`, functions: [unrunEnd] },
  ] };
  assert.deepEqual(measure([oneProcess]), { overall: at(0, 0, 0), files: { "src/a.ts": at(0, 0, 0) } });
});

// What V8 reports for this source when f(false) runs, and what Node itself counts for it: 2 of 7 lines, 1 of 3 branches and 1 of 2 functions uncovered.
const ONE_RUN_SOURCE = "export const f = (x) => {\n  if (x) {\n    return 1;\n  }\n  return 2;\n};\nexport const g = () => 3;\n";

test("one process's report gives the numbers Node's own coverage gives for it", () => {
  const oneRun = report("src/a.ts",
    fn("", true, [0, 96, 1]),
    fn("f", true, [17, 68, 1], [35, 54, 0]),
    fn("g", false, [87, 94, 0]));
  assert.deepEqual(measure([oneRun], { "src/a.ts": ONE_RUN_SOURCE }), { overall: at(2, 1, 1), files: { "src/a.ts": at(2, 1, 1) } });
});

test("only scripts under src with a TypeScript extension are measured, and only those are read", () => {
  const sources = { "src/a.ts": TEN_LINES, "src/deep/c.mts": TEN_LINES };
  const scripts = [
    "node:internal/main/run_main_module", urlOf("tests/a.cases.mjs"), urlOf("node_modules/pkg/src/p.ts"), urlOf("src/b.js"),
    urlOf("src/a.ts"), urlOf("src/deep/c.mts"),
  ].map((url) => ({ scriptId: "1", url, functions: [fn("", true, [0, 100, 1], [0, 50, 0])] }));
  const measured = measure([{ result: scripts }], sources);
  assert.deepEqual(Object.keys(measured.files), ["src/a.ts", "src/deep/c.mts"]);
  assert.deepEqual(measured.overall, at(10, 2, 0));
});

test("merging leaves the reports it is given as they were", () => {
  const before = JSON.parse(JSON.stringify(DISAGREEING));
  measure(DISAGREEING);
  assert.deepEqual(DISAGREEING, before);
});

test("a measurement whose files do not add up to its overall is refused", () => {
  assert.deepEqual(measurement([["src/a.ts", at(1, 0, 0)], ["src/b.ts", at(2, 1, 0)]]), {
    overall: at(3, 1, 0),
    files: { "src/a.ts": at(1, 0, 0), "src/b.ts": at(2, 1, 0) },
  });
  assert.throws(() => measurement([["src/a.ts", at(2, 1, 0)], ["src/a.ts", at(1, 1, 0)]]), /overall lines is 3 uncovered but the files sum to 1: two entries share a path/);
});
