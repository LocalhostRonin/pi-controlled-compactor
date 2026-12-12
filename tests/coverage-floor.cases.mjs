/**
 * The coverage floor module and its commands: lcov parsing, the check against a floor, raising it, and the
 * ratchet that stops it loosening between two commits. The committed floor is checked by `npm run coverage`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  NODE_CASES_FILES, NODE_CONTRACT_FILES, NODE_FLAGS, RUNNERS, VITEST_SUBCOMMAND,
  check, floorlessBaseFailures, formatFloor, formatProblems, parseLcov, raise, ratchet,
} from "../scripts/coverage-floor.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const NODE_VERSION = "v25.5.0";
const CLI_TIMEOUT_MS = 30_000;

const at = (lines, branches, functions) => ({
  lines: { uncovered: lines },
  branches: { uncovered: branches },
  functions: { uncovered: functions },
});

const clone = (value) => JSON.parse(JSON.stringify(value));

const LCOV = `TN:
SF:src/a.ts
FN:1,one
FNF:6
FNH:6
BRDA:1,0,0,1
BRF:30
BRH:30
LF:60
LH:60
end_of_record
SF:src/b.ts
FNF:4
FNH:3
BRF:20
BRH:10
LF:40
LH:30
end_of_record
`;

const lcovOf = (lines, branches, functions) => `SF:src/a.ts
FNF:${functions[1]}
FNH:${functions[0]}
BRF:${branches[1]}
BRH:${branches[0]}
LF:${lines[1]}
LH:${lines[0]}
end_of_record
`;

const SOURCES = ["src/a.ts", "src/b.ts", "src/c.ts"];

const vitestFloor = () => ({
  overall: at(12, 11, 1),
  files: { "src/a.ts": at(0, 0, 0), "src/b.ts": at(10, 10, 1), "src/c.ts": at(2, 1, 0) },
  unmeasured: [],
});

const nodeFloor = () => ({
  overall: at(33, 10, 3),
  files: { "src/a.ts": at(3, 0, 1), "src/b.ts": at(30, 10, 2) },
  unmeasured: ["src/c.ts"],
});

const floors = () => ({ vitest: vitestFloor(), node: nodeFloor() });

const measuredOf = (floor) => ({ overall: floor.overall, files: floor.files });

const measuredAtFloor = () => ({ vitest: measuredOf(vitestFloor()), node: measuredOf(nodeFloor()) });

const above = (where, metric, now, was) => `${where} ${metric}: ${now} uncovered is above the floor of ${was} (measured on Node ${NODE_VERSION})`;

const below = (where, metric, now, was) => `${where} ${metric}: ${now} uncovered is below the floor of ${was} (measured on Node ${NODE_VERSION}); run npm run coverage:raise`;

test("lcov is read into per-file uncovered counts and their sum", () => {
  assert.deepEqual(parseLcov(LCOV), { overall: at(10, 10, 1), files: { "src/a.ts": at(0, 0, 0), "src/b.ts": at(10, 10, 1) } });
});

test("an lcov with two records for one file, a record missing a count, or one covering more than it has, is refused", () => {
  assert.throws(() => parseLcov(`${LCOV}SF:src/a.ts\nend_of_record\n`), /two records for src\/a\.ts/);
  assert.throws(() => parseLcov(LCOV.replace("BRH:30\n", "")), /src\/a\.ts lacks a branches count/);
  assert.throws(() => parseLcov(LCOV.replace("LH:60", "LH:61")), /src\/a\.ts covers more lines than it has/);
});

test("a measurement equal to the floor passes, in both runners", () => {
  assert.deepEqual(check(floors(), measuredAtFloor(), SOURCES, NODE_VERSION), []);
});

test("a runner with more uncovered than its floor fails, naming the runner, file, metric, counts and Node version", () => {
  const worse = measuredAtFloor();
  worse.vitest.files["src/b.ts"].branches = { uncovered: 11 };
  worse.vitest.overall.branches = { uncovered: 12 };
  assert.deepEqual(check(floors(), worse, SOURCES, NODE_VERSION), [
    above("vitest overall", "branches", 12, 11),
    above("vitest src/b.ts", "branches", 11, 10),
  ]);
});

test("a runner with fewer uncovered than its floor fails as stale, naming the counts, the Node version and the raise command", () => {
  const better = measuredAtFloor();
  better.node.files["src/a.ts"].functions = { uncovered: 0 };
  better.node.overall.functions = { uncovered: 2 };
  assert.deepEqual(check(floors(), better, SOURCES, NODE_VERSION), [
    below("node overall", "functions", 2, 3),
    below("node src/a.ts", "functions", 0, 1),
  ]);
});

test("the runners are never summed: fewer uncovered in one does not excuse more in the other", () => {
  const swapped = measuredAtFloor();
  swapped.vitest.files["src/b.ts"].lines = { uncovered: 8 };
  swapped.vitest.overall.lines = { uncovered: 10 };
  swapped.node.files["src/b.ts"].lines = { uncovered: 32 };
  swapped.node.overall.lines = { uncovered: 35 };
  assert.deepEqual(check(floors(), swapped, SOURCES, NODE_VERSION), [
    below("vitest overall", "lines", 10, 12),
    below("vitest src/b.ts", "lines", 8, 10),
    above("node overall", "lines", 35, 33),
    above("node src/b.ts", "lines", 32, 30),
  ]);
});

const MEASURED_AGAINST_FLOOR = [
  {
    name: "the branch ranges V8 reports shift by one and the same 3 stay uncovered (489/492 to 488/491)",
    lcov: lcovOf([998, 998], [488, 491], [103, 103]),
    failures: [],
  },
  {
    name: "covered branches are deleted and the same 3 stay uncovered (3 of 224 to 3 of 222)",
    lcov: lcovOf([998, 998], [219, 222], [103, 103]),
    failures: [],
  },
  {
    name: "uncovered falls as the total grows (489/492 to 491/493)",
    lcov: lcovOf([998, 998], [491, 493], [103, 103]),
    failures: ["vitest overall", "vitest src/a.ts"].map((where) => below(where, "branches", 2, 3)),
  },
  {
    name: "a branch goes untested and the total holds (489/492 to 488/492)",
    lcov: lcovOf([998, 998], [488, 492], [103, 103]),
    failures: ["vitest overall", "vitest src/a.ts"].map((where) => above(where, "branches", 4, 3)),
  },
  {
    name: "a branch goes untested as the total grows (489/492 to 489/493)",
    lcov: lcovOf([998, 998], [489, 493], [103, 103]),
    failures: ["vitest overall", "vitest src/a.ts"].map((where) => above(where, "branches", 4, 3)),
  },
  {
    name: "a line goes untested as the total grows (998/998 to 998/999)",
    lcov: lcovOf([998, 999], [489, 492], [103, 103]),
    failures: ["vitest overall", "vitest src/a.ts"].map((where) => above(where, "lines", 1, 0)),
  },
];

test("the floor holds uncovered counts: totals moving with the uncovered count the same pass, the count moving either way fails", () => {
  const held = { overall: at(0, 3, 0), files: { "src/a.ts": at(0, 3, 0) }, unmeasured: [] };
  const clean = { overall: at(0, 0, 0), files: { "src/a.ts": at(0, 0, 0) }, unmeasured: [] };
  for (const row of MEASURED_AGAINST_FLOOR) {
    const outcome = check({ vitest: held, node: clean }, { vitest: parseLcov(row.lcov), node: measuredOf(clean) }, ["src/a.ts"], NODE_VERSION);
    assert.deepEqual(outcome, row.failures, row.name);
  }
});

test("a source file no test loads fails unless the runner's floor lists it as unmeasured", () => {
  const skipped = measuredAtFloor();
  delete skipped.vitest.files["src/b.ts"];
  assert.deepEqual(check(floors(), skipped, SOURCES, NODE_VERSION), ["vitest src/b.ts is loaded by no test and is not listed as unmeasured"]);
  const listed = floors();
  listed.vitest.unmeasured.push("src/b.ts");
  delete listed.vitest.files["src/b.ts"];
  assert.deepEqual(check(listed, skipped, SOURCES, NODE_VERSION), []);
});

test("a file measured without a floor entry, or listed unmeasured while measured, fails", () => {
  const noEntry = floors();
  delete noEntry.node.files["src/b.ts"];
  assert.deepEqual(check(noEntry, measuredAtFloor(), SOURCES, NODE_VERSION), ["node src/b.ts is measured but has no floor entry; run npm run coverage:raise"]);
  const stale = floors();
  stale.node.unmeasured.push("src/b.ts");
  assert.deepEqual(check(stale, measuredAtFloor(), SOURCES, NODE_VERSION), ["node src/b.ts is listed as unmeasured but is measured now; run npm run coverage:raise"]);
});

test("floor entries for files that are not sources fail", () => {
  const gone = floors();
  gone.vitest.files["src/gone.ts"] = at(0, 0, 0);
  gone.node.unmeasured.push("src/also-gone.ts");
  assert.deepEqual(check(gone, measuredAtFloor(), SOURCES, NODE_VERSION), [
    "vitest src/gone.ts has a floor entry but is not a source file; run npm run coverage:raise",
    "node src/also-gone.ts is listed as unmeasured but is not a source file; edit coverage-floor.json",
  ]);
});

test("raising lowers the uncovered counts to the measurement, per runner and metric", () => {
  const measured = measuredAtFloor();
  measured.vitest.files["src/b.ts"].branches = { uncovered: 5 };
  measured.vitest.files["src/b.ts"].functions = { uncovered: 0 };
  measured.vitest.overall.branches = { uncovered: 6 };
  measured.vitest.overall.functions = { uncovered: 0 };
  measured.node.files["src/a.ts"].lines = { uncovered: 1 };
  measured.node.overall.lines = { uncovered: 31 };
  const outcome = raise(floors(), measured, SOURCES, NODE_VERSION);
  assert.deepEqual(outcome.failures, []);
  assert.deepEqual(outcome.floors.vitest.files["src/b.ts"], at(10, 5, 0));
  assert.deepEqual(outcome.floors.vitest.overall, at(12, 6, 0));
  assert.deepEqual(outcome.floors.vitest.files["src/a.ts"], vitestFloor().files["src/a.ts"]);
  assert.deepEqual(outcome.floors.node.files["src/a.ts"], at(1, 0, 1));
  assert.deepEqual(outcome.floors.node.overall, at(31, 10, 3));
  assert.deepEqual(outcome.floors.node.unmeasured, ["src/c.ts"]);
});

test("raising leaves the floor as it was when only the totals move", () => {
  const held = { overall: at(10, 10, 1), files: { "src/a.ts": at(0, 0, 0), "src/b.ts": at(10, 10, 1) }, unmeasured: [] };
  const moved = parseLcov(LCOV.replace("LF:40\nLH:30", "LF:50\nLH:40").replace("BRF:30\nBRH:30", "BRF:31\nBRH:31"));
  assert.deepEqual(moved, measuredOf(held));
  const outcome = raise({ vitest: held, node: clone(held) }, { vitest: moved, node: moved }, ["src/a.ts", "src/b.ts"], NODE_VERSION);
  assert.deepEqual(outcome.failures, []);
  assert.equal(formatFloor(outcome.floors), formatFloor({ vitest: held, node: held }));
});

test("raising refuses a measurement with more uncovered than the floor, and writes nothing", () => {
  const worse = measuredAtFloor();
  worse.node.files["src/b.ts"].lines = { uncovered: 31 };
  const outcome = raise(floors(), worse, SOURCES, NODE_VERSION);
  assert.deepEqual(outcome.failures, [above("node src/b.ts", "lines", 31, 30)]);
  assert.equal(outcome.floors, undefined);
});

test("raising adds a new file, drops a deleted one and a file now measured, and refuses a new unmeasured one", () => {
  const measured = measuredAtFloor();
  measured.node.files["src/c.ts"] = at(5, 1, 0);
  const added = raise(floors(), measured, SOURCES, NODE_VERSION);
  assert.deepEqual(added.failures, []);
  assert.deepEqual(added.floors.node.files["src/c.ts"], at(5, 1, 0));
  assert.deepEqual(added.floors.node.unmeasured, []);

  const deleted = floors();
  deleted.vitest.files["src/gone.ts"] = at(0, 0, 0);
  assert.deepEqual(Object.keys(raise(deleted, measuredAtFloor(), SOURCES, NODE_VERSION).floors.vitest.files), ["src/a.ts", "src/b.ts", "src/c.ts"]);

  const refused = raise(floors(), measuredAtFloor(), [...SOURCES, "src/d.ts"], NODE_VERSION);
  assert.deepEqual(refused.failures, [
    "vitest src/d.ts is loaded by no test; test it instead of listing it as unmeasured",
    "node src/d.ts is loaded by no test; test it instead of listing it as unmeasured",
  ]);
  assert.equal(refused.floors, undefined);
});

test("a floor with no more uncovered than the base passes the ratchet, and one with fewer passes", () => {
  assert.deepEqual(ratchet(floors(), floors(), SOURCES), []);
  const lower = floors();
  lower.vitest.files["src/b.ts"].lines = { uncovered: 0 };
  lower.vitest.overall.lines = { uncovered: 0 };
  lower.node.files["src/a.ts"].branches = { uncovered: 0 };
  assert.deepEqual(ratchet(floors(), lower, SOURCES), []);
});

test("a floor with more uncovered overall or for one file fails the ratchet, naming the runner and metric", () => {
  const higher = floors();
  higher.node.overall.lines = { uncovered: 34 };
  higher.vitest.files["src/a.ts"].functions = { uncovered: 1 };
  assert.deepEqual(ratchet(floors(), higher, SOURCES), [
    "vitest src/a.ts functions: 1 uncovered is above the base floor of 0",
    "node overall lines: 34 uncovered is above the base floor of 33",
  ]);
});

test("a floor that does not hold exactly the vitest and node runners is refused by check, raise and both sides of the ratchet", () => {
  const rows = [
    ["one runner's shape, as a flat floor", vitestFloor(), "overall, files, unmeasured"],
    ["a missing runner", { vitest: vitestFloor() }, "vitest"],
    ["an extra runner", { ...floors(), jest: vitestFloor() }, "vitest, node, jest"],
    ["no runners", {}, "no keys"],
  ];
  for (const [name, bad, got] of rows) {
    const want = `coverage-floor.json: expected exactly ${RUNNERS.join(", ")}, got ${got}`;
    assert.deepEqual(check(bad, measuredAtFloor(), SOURCES, NODE_VERSION), [want], `check, ${name}`);
    const raised = raise(bad, measuredAtFloor(), SOURCES, NODE_VERSION);
    assert.equal(raised.floors, undefined, `raise, ${name}`);
    assert.deepEqual(raised.failures, [want], `raise, ${name}`);
    assert.deepEqual(ratchet(floors(), bad, SOURCES), [want], `ratchet next, ${name}`);
    assert.deepEqual(ratchet(bad, floors(), SOURCES), [`base ${want}`], `ratchet base, ${name}`);
  }
  assert.deepEqual(check([], measuredAtFloor(), SOURCES, NODE_VERSION), ["coverage-floor.json: expected an object, got []"]);
  assert.deepEqual(ratchet(null, floors(), SOURCES), ["base coverage-floor.json: expected an object, got null"]);
  assert.deepEqual(check({ vitest: 3, node: nodeFloor() }, measuredAtFloor(), SOURCES, NODE_VERSION), ["coverage-floor.json vitest: expected an object, got 3"]);
});

test("an entry still in { covered, total } is refused in either floor by check, raise and ratchet", () => {
  const head = floors();
  head.vitest.overall.lines = { covered: 90, total: 100 };
  const want = /^coverage-floor\.json vitest overall lines: expected \{ uncovered \} as a non-negative integer, got \{"covered":90,"total":100\}$/;
  const failures = check(head, measuredAtFloor(), SOURCES, NODE_VERSION);
  assert.equal(failures.length, 1, failures.join("\n"));
  assert.match(failures[0], want);
  const raised = raise(head, measuredAtFloor(), SOURCES, NODE_VERSION);
  assert.equal(raised.floors, undefined);
  assert.equal(raised.failures.length, 1, raised.failures.join("\n"));
  assert.match(raised.failures[0], want);
  const asNext = ratchet(floors(), head, SOURCES);
  assert.equal(asNext.length, 1, asNext.join("\n"));
  assert.match(asNext[0], want);
  const asBase = ratchet(head, floors(), SOURCES);
  assert.equal(asBase.length, 1, asBase.join("\n"));
  assert.match(asBase[0], /^base coverage-floor\.json vitest overall lines: expected /);
});

const MALFORMED_COUNTS = {
  "an empty entry": {},
  "a null count": { uncovered: null },
  "a negative count": { uncovered: -1 },
  "a fraction": { uncovered: 0.5 },
  "a string count": { uncovered: "1" },
  "a count past the safe integers": { uncovered: 1e308 },
  "an extra key": { uncovered: 1, spare: 1 },
  "a half-migrated entry": { uncovered: 2, covered: 98, total: 100 },
  "a bare number": 90,
  "a legacy covered/total entry": { covered: 90, total: 100 },
  "a legacy entry missing its total": { covered: 90 },
};

test("a floor entry that is not a non-negative integer uncovered count is refused by check, raise and both sides of the ratchet", () => {
  for (const runner of RUNNERS) {
    for (const [name, entry] of Object.entries(MALFORMED_COUNTS)) {
      const overall = floors();
      overall[runner].overall.lines = entry;
      const perFile = floors();
      perFile[runner].files["src/b.ts"].functions = entry;
      const want = (where, label = "coverage-floor.json") => new RegExp(`^${label.replaceAll(".", "\\.")} ${runner} ${where}: expected \\{ uncovered \\} as a non-negative integer, got `);

      for (const [bad, where] of [[overall, "overall lines"], [perFile, "src/b\\.ts functions"]]) {
        const failures = check(bad, measuredAtFloor(), SOURCES, NODE_VERSION);
        assert.equal(failures.length, 1, `check, ${runner}, ${name}: ${failures}`);
        assert.match(failures[0], want(where), `check, ${runner}, ${name}`);
        const raised = raise(bad, measuredAtFloor(), SOURCES, NODE_VERSION);
        assert.equal(raised.floors, undefined, `raise, ${runner}, ${name}`);
        assert.equal(raised.failures.length, 1, `raise, ${runner}, ${name}: ${raised.failures}`);
        assert.match(raised.failures[0], want(where), `raise, ${runner}, ${name}`);
        const asNext = ratchet(floors(), bad, SOURCES);
        assert.equal(asNext.length, 1, `ratchet next, ${runner}, ${name}: ${asNext}`);
        assert.match(asNext[0], want(where), `ratchet next, ${runner}, ${name}`);
        const asBase = ratchet(bad, floors(), SOURCES);
        assert.equal(asBase.length, 1, `ratchet base, ${runner}, ${name}: ${asBase}`);
        assert.match(asBase[0], want(where, "base coverage-floor.json"), `ratchet base, ${runner}, ${name}`);
      }
    }
  }
});

test("a floor with every entry emptied cannot hold a rise, so a measurement above the old floor is no longer excused", () => {
  const emptied = floors();
  for (const metric of ["lines", "branches", "functions"]) {
    emptied.vitest.overall[metric] = {};
    emptied.vitest.files["src/b.ts"][metric] = {};
  }
  const worse = measuredAtFloor();
  worse.vitest.files["src/b.ts"].lines = { uncovered: 20 };
  worse.vitest.overall.lines = { uncovered: 22 };
  const failures = check(emptied, worse, SOURCES, NODE_VERSION);
  assert.equal(failures.length, 6);
  assert.ok(failures.every((failure) => /^coverage-floor\.json vitest (overall|src\/b\.ts) (lines|branches|functions): expected /.test(failure)), failures.join("\n"));
  assert.equal(ratchet(floors(), emptied, SOURCES).length, 6);
});

test("a floor missing a metric, an entry, or its lists, or with an unknown metric, is refused and named", () => {
  const noMetric = floors();
  delete noMetric.node.files["src/a.ts"].branches;
  assert.deepEqual(check(noMetric, measuredAtFloor(), SOURCES, NODE_VERSION), [
    'coverage-floor.json node src/a.ts: expected exactly lines, branches, functions, got {"lines":{"uncovered":3},"functions":{"uncovered":1}}',
  ]);
  const extraMetric = floors();
  extraMetric.vitest.overall.statements = { uncovered: 1 };
  assert.match(check(extraMetric, measuredAtFloor(), SOURCES, NODE_VERSION)[0], /^coverage-floor\.json vitest overall: expected exactly lines, branches, functions, got /);
  const noOverall = floors();
  delete noOverall.vitest.overall;
  assert.deepEqual(check(noOverall, measuredAtFloor(), SOURCES, NODE_VERSION), ["coverage-floor.json vitest overall: expected exactly lines, branches, functions, got nothing"]);
  const noFiles = floors();
  noFiles.node.files = null;
  assert.deepEqual(check(noFiles, measuredAtFloor(), SOURCES, NODE_VERSION), ["coverage-floor.json node files: expected an object keyed by path, got null"]);
  const badList = floors();
  badList.vitest.unmeasured = ["src/c.ts", 3];
  assert.deepEqual(check(badList, measuredAtFloor(), SOURCES, NODE_VERSION), ['coverage-floor.json vitest unmeasured: expected an array of paths, got ["src/c.ts",3]']);
});

test("a lost floor entry fails the ratchet only while the file still exists", () => {
  const lost = floors();
  delete lost.vitest.files["src/b.ts"];
  assert.deepEqual(ratchet(floors(), lost, SOURCES), ["vitest src/b.ts lost its floor entry"]);
  assert.deepEqual(ratchet(floors(), lost, ["src/a.ts", "src/c.ts"]), []);
});

test("a file added to a runner's unmeasured fails the ratchet", () => {
  const grown = floors();
  grown.node.unmeasured.push("src/b.ts");
  assert.deepEqual(ratchet(floors(), grown, SOURCES), ["node src/b.ts became unmeasured"]);
});

test("a base without a floor passes the ratchet only if its package.json has no coverage:ratchet script", () => {
  assert.deepEqual(floorlessBaseFailures(JSON.stringify({ scripts: { test: "vitest run" } })), []);
  assert.deepEqual(floorlessBaseFailures("{}"), []);
  assert.deepEqual(floorlessBaseFailures(JSON.stringify({ scripts: { "coverage:ratchet": "node scripts/coverage.mjs --ratchet" } })), [
    "base has a coverage:ratchet script but no coverage-floor.json; the floor it held was deleted",
  ]);
  assert.match(floorlessBaseFailures("{")[0], /^base package\.json is not valid JSON/);
});

test("a floor is in the form raising writes only if it matches formatFloor exactly", () => {
  const text = formatFloor(floors());
  assert.deepEqual(formatProblems(floors(), text), []);
  assert.deepEqual(formatProblems(floors(), `${text}\n`), ["coverage-floor.json is not in the form npm run coverage:raise writes; run it, or format the file the same way"]);
  assert.equal(formatProblems(floors(), JSON.stringify(floors(), null, 2)).length, 1);
  const reordered = floors();
  reordered.vitest.files = { "src/b.ts": at(10, 10, 1), "src/a.ts": at(0, 0, 0), "src/c.ts": at(2, 1, 0) };
  assert.equal(formatFloor(reordered), text, "formatFloor sorts the files, so a hand-ordered floor is rewritten the same");
});

test("the test scripts run the same files and flags as the coverage run, and the coverage scripts keep their names", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(scripts.test, `vitest ${VITEST_SUBCOMMAND}`);
  assert.equal(scripts["test:cases"], `node ${NODE_FLAGS.join(" ")} --test ${NODE_CASES_FILES}`);
  assert.equal(scripts["test:contract"], `node ${NODE_FLAGS.join(" ")} --test ${NODE_CONTRACT_FILES}`);
  assert.equal(scripts.coverage, "node scripts/coverage.mjs");
  assert.equal(scripts["coverage:raise"], "node scripts/coverage.mjs --raise");
  assert.equal(scripts["coverage:ratchet"], "node scripts/coverage.mjs --ratchet");
});

const GIT_FLAGS = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];

const PER_RUNNER_FLOOR = () => ({ overall: at(0, 0, 0), files: { "src/a.ts": at(0, 0, 0) }, unmeasured: [] });

const committedFloor = () => ({ vitest: PER_RUNNER_FLOOR(), node: PER_RUNNER_FLOOR() });

// NODE_TEST_CONTEXT would make the command's own test runs act as subtests of this one; NODE_V8_COVERAGE and GIT_* belong to the run that is measuring or hosting this test.
const commandEnv = () => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => key !== "NODE_TEST_CONTEXT" && key !== "NODE_V8_COVERAGE" && !key.startsWith("GIT_")));

// The scripts import their dependencies and run vitest from node_modules, so the temp repo borrows this one's; tmp is the temp dir the commands see.
const inTempRepo = (body) => {
  const dir = mkdtempSync(join(tmpdir(), "psc-coverage-cli-"));
  try {
    mkdirSync(join(dir, "scripts"));
    for (const name of ["coverage.mjs", "coverage-floor.mjs"]) cpSync(join(ROOT, "scripts", name), join(dir, "scripts", name));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "");
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    mkdirSync(join(dir, "tmp"));
    writeFileSync(join(dir, ".gitignore"), "node_modules\ntmp\n");
    const env = () => ({ ...commandEnv(), TMPDIR: join(dir, "tmp") });
    const git = (...args) => execFileSync("git", [...GIT_FLAGS, ...args], { cwd: dir, stdio: "pipe", env: commandEnv() });
    const cli = (...args) => spawnSync(process.execPath, ["scripts/coverage.mjs", ...args], { cwd: dir, encoding: "utf8", env: env() });
    const write = (name, text) => {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    };
    git("init", "--quiet");
    body({ git, cli, write, tmp: join(dir, "tmp") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const commitAll = (git, message) => {
  git("add", "--all");
  git("commit", "--quiet", "--message", message);
};

test("the ratchet command accepts the committed floor, refuses a floor with more uncovered, a malformed floor, a base in another shape and an unknown revision", { timeout: CLI_TIMEOUT_MS }, () => {
  inTempRepo(({ git, cli, write }) => {
    write("package.json", "{}");
    write("coverage-floor.json", JSON.stringify(committedFloor().vitest));
    commitAll(git, "floor in one runner's shape");
    write("coverage-floor.json", formatFloor(committedFloor()));
    commitAll(git, "floor per runner");

    const same = cli("--ratchet", "HEAD");
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /coverage: coverage-floor\.json allows no more uncovered than at HEAD/);

    const fromFlat = cli("--ratchet", "HEAD~1");
    assert.equal(fromFlat.status, 1);
    assert.match(fromFlat.stderr, /coverage: base coverage-floor\.json: expected exactly vitest, node, got overall, files, unmeasured/);

    const raised = committedFloor();
    raised.node.files["src/a.ts"].branches = { uncovered: 1 };
    write("coverage-floor.json", formatFloor(raised));
    const refused = cli("--ratchet", "HEAD");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /coverage: node src\/a\.ts branches: 1 uncovered is above the base floor of 0/);

    write("coverage-floor.json", formatFloor(committedFloor()).replace('"lines": { "uncovered": 0 }', '"lines": {}'));
    const malformed = cli("--ratchet", "HEAD");
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /coverage: coverage-floor\.json vitest overall lines: expected \{ uncovered \} as a non-negative integer, got \{\}/);

    write("coverage-floor.json", "not json");
    const unreadable = cli("--ratchet", "HEAD");
    assert.equal(unreadable.status, 1);
    assert.match(unreadable.stderr, /coverage: coverage-floor\.json is not valid JSON/);

    const unknown = cli("--ratchet", "no-such-rev");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /no-such-rev is not a commit/);
  });
});

const FLOORLESS_BASES = [
  { name: "a package.json with no coverage:ratchet script", manifest: JSON.stringify({ scripts: { test: "vitest run" } }), status: 0, output: /coverage: HEAD has no coverage-floor\.json and no coverage:ratchet script/ },
  { name: "a package.json with the coverage:ratchet script", manifest: JSON.stringify({ scripts: { "coverage:ratchet": "node scripts/coverage.mjs --ratchet" } }), status: 1, output: /coverage: base has a coverage:ratchet script but no coverage-floor\.json/ },
  { name: "a package.json that is not JSON", manifest: "{", status: 1, output: /coverage: base package\.json is not valid JSON/ },
  { name: "no package.json", manifest: undefined, status: 1, output: /coverage: HEAD has no readable package\.json/ },
];

test("the ratchet command passes a base with no floor only when that base had no coverage:ratchet script", { timeout: CLI_TIMEOUT_MS }, () => {
  for (const row of FLOORLESS_BASES) {
    inTempRepo(({ git, cli, write }) => {
      if (row.manifest !== undefined) write("package.json", row.manifest);
      commitAll(git, "base without a floor");
      // Only the base's manifest is under test: the scripts cannot import their dependency past a malformed one in the working tree.
      write("package.json", "{}");
      write("coverage-floor.json", formatFloor(committedFloor()));
      const outcome = cli("--ratchet", "HEAD");
      assert.equal(outcome.status, row.status, `${row.name}: ${outcome.stderr}`);
      assert.match(row.status === 0 ? outcome.stdout : outcome.stderr, row.output, row.name);
    });
  }
});

test("every command names a floor missing from the working tree instead of failing on it, before running any test", { timeout: CLI_TIMEOUT_MS }, () => {
  inTempRepo(({ git, cli, write }) => {
    write("package.json", "{}");
    commitAll(git, "base without a floor");
    for (const args of [[], ["--raise"], ["--ratchet", "HEAD"]]) {
      const outcome = cli(...args);
      assert.equal(outcome.status, 1, `${args.join(" ")}: ${outcome.stderr}`);
      assert.match(outcome.stderr, /coverage: coverage-floor\.json is missing from the working tree/, args.join(" "));
      assert.doesNotMatch(outcome.stderr, /ENOENT/, args.join(" "));
    }
  });
});

test("a failing node test run leaves no coverage directory behind", { timeout: 2 * CLI_TIMEOUT_MS }, () => {
  inTempRepo(({ cli, write, tmp }) => {
    write("coverage-floor.json", formatFloor(committedFloor()));
    // Keeps vitest's cache out of the shared node_modules.
    write("vitest.config.mjs", 'export default { cacheDir: "tmp/vite" };\n');
    write("tests/passes.test.ts", 'import { test } from "vitest";\ntest("passes", () => {});\n');
    write("tests/fails.cases.mjs", 'import test from "node:test";\ntest("fails", () => { throw new Error("on purpose"); });\n');
    const outcome = cli();
    assert.equal(outcome.status, 1, outcome.stderr);
    assert.match(outcome.stderr, /coverage: the node tests did not pass \(exit 1\)/);
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith("psc-coverage-")), []);
  });
});

test("an unknown mode, or the ratchet without a revision, prints the usage and exits 2", { timeout: CLI_TIMEOUT_MS }, () => {
  inTempRepo(({ cli }) => {
    for (const args of [["--bogus"], ["--ratchet"]]) {
      const outcome = cli(...args);
      assert.equal(outcome.status, 2, args.join(" "));
      assert.match(outcome.stderr, /usage: node scripts\/coverage\.mjs \[--raise \| --ratchet <rev>\]/, args.join(" "));
    }
  });
});
