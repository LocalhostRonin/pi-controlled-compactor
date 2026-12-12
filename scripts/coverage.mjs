/**
 * Coverage of src/ against the committed floor, measured separately by vitest and by node:test.
 *
 *   node scripts/coverage.mjs                  run both runners; fail if any file has more or fewer uncovered than coverage-floor.json holds
 *   node scripts/coverage.mjs --raise          run both runners, then write coverage-floor.json at what they measured (never higher)
 *   node scripts/coverage.mjs --ratchet <rev>  fail if coverage-floor.json allows more uncovered than it did at <rev>
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  NODE_CASES_FILES, NODE_CONTRACT_FILES, NODE_FLAGS, SOURCE_GLOB, SOURCE_PATTERN, VITEST_SUBCOMMAND,
  check, floorlessBaseFailures, formatFloor, formatProblems, measureV8, parseLcov, raise, ratchet,
} from "./coverage-floor.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const FLOOR_FILE = "coverage-floor.json";
const VITEST_BIN = join(ROOT, "node_modules", "vitest", "vitest.mjs");
const VITEST_REPORTS = "coverage";
const V8_REPORT = /^coverage-\d+-\d{13}-\d+\.json$/;

const fail = (failures) => {
  for (const failure of failures) console.error(`coverage: ${failure}`);
  process.exit(1);
};

const sourceFiles = () => readdirSync(join(ROOT, "src"), { recursive: true })
  .filter((path) => SOURCE_PATTERN.test(path))
  .map((path) => `src/${path.replaceAll("\\", "/")}`)
  .sort();

const parseJson = (text, what) => {
  try {
    return JSON.parse(text);
  } catch (error) {
    return fail([`${what} is not valid JSON: ${error.message}`]);
  }
};

const readFloor = () => {
  let text;
  try {
    text = readFileSync(join(ROOT, FLOOR_FILE), "utf8");
  } catch (error) {
    return fail([error.code === "ENOENT" ? `${FLOOR_FILE} is missing from the working tree` : `${FLOOR_FILE} cannot be read: ${error.message}`]);
  }
  return { text, floors: parseJson(text, FLOOR_FILE) };
};

// NODE_TEST_CONTEXT would make a child test run act as a subtest of the run that spawned this script and skip its reporters.
const childEnv = () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
};

const run = (args, env = {}) => spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit", env: { ...childEnv(), ...env } });

const exitOf = (result) => result.status === null ? `signal ${result.signal}` : `exit ${result.status}`;

const readLcov = (runner, path) => {
  try {
    return { measured: parseLcov(readFileSync(path, "utf8")) };
  } catch (error) {
    return { failure: `the ${runner} lcov cannot be read: ${error.message}` };
  }
};

const readV8 = (dir) => {
  try {
    const reports = readdirSync(dir)
      .filter((name) => V8_REPORT.test(name))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
    return { measured: measureV8(reports, { root: ROOT, readSource: (path) => readFileSync(join(ROOT, path), "utf8") }) };
  } catch (error) {
    return { failure: `the node coverage cannot be measured: ${error.message}` };
  }
};

const measureVitest = () => {
  rmSync(join(ROOT, VITEST_REPORTS), { recursive: true, force: true });
  const result = run([
    VITEST_BIN, VITEST_SUBCOMMAND,
    "--coverage.enabled", "--coverage.provider=v8", "--coverage.reporter=lcov",
    `--coverage.include=${SOURCE_GLOB}`, `--coverage.reportsDirectory=${VITEST_REPORTS}`,
  ]);
  return result.status === 0
    ? readLcov("vitest", join(ROOT, VITEST_REPORTS, "lcov.info"))
    : { failure: `the vitest tests did not pass (${exitOf(result)})` };
};

const measureNode = () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-coverage-"));
  try {
    const result = run([
      ...NODE_FLAGS,
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      "--test", NODE_CASES_FILES, NODE_CONTRACT_FILES,
    ], { NODE_V8_COVERAGE: dir });
    return result.status === 0
      ? readV8(dir)
      : { failure: `the node tests did not pass (${exitOf(result)})` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// fail() exits the process, which skips a finally; so a failure is reported only after measureNode has removed its directory.
const measure = () => {
  const vitest = measureVitest();
  if (vitest.failure !== undefined) return fail([vitest.failure]);
  const node = measureNode();
  if (node.failure !== undefined) return fail([node.failure]);
  return { vitest: vitest.measured, node: node.measured };
};

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const baseManifest = (rev) => {
  try {
    return git("show", `${rev}:package.json`);
  } catch {
    return fail([`${rev} has no readable package.json, so it cannot be told whether it was meant to hold a floor`]);
  }
};

const [mode, rev] = process.argv.slice(2);

if (mode === undefined) {
  const { floors, text } = readFloor();
  const failures = check(floors, measure(), sourceFiles(), process.version);
  if (failures.length === 0) failures.push(...formatProblems(floors, text));
  if (failures.length > 0) fail(failures);
  console.log(`coverage: each runner has exactly the uncovered the floor holds (Node ${process.version})`);
} else if (mode === "--raise") {
  const { floors } = readFloor();
  const outcome = raise(floors, measure(), sourceFiles(), process.version);
  if (outcome.failures.length > 0) fail(outcome.failures);
  writeFileSync(join(ROOT, FLOOR_FILE), formatFloor(outcome.floors));
  console.log(`coverage: wrote ${FLOOR_FILE} (Node ${process.version})`);
} else if (mode === "--ratchet" && rev !== undefined) {
  try {
    git("rev-parse", "--verify", "--quiet", `${rev}^{commit}`);
  } catch {
    fail([`${rev} is not a commit in this repository`]);
  }
  const { floors: next } = readFloor();
  if (git("ls-tree", "--name-only", rev, FLOOR_FILE).trim() === "") {
    const failures = floorlessBaseFailures(baseManifest(rev));
    if (failures.length > 0) fail(failures);
    console.log(`coverage: ${rev} has no ${FLOOR_FILE} and no coverage:ratchet script; nothing to hold the floor against`);
  } else {
    const failures = ratchet(parseJson(git("show", `${rev}:${FLOOR_FILE}`), `${rev}:${FLOOR_FILE}`), next, sourceFiles());
    if (failures.length > 0) fail(failures);
    console.log(`coverage: ${FLOOR_FILE} allows no more uncovered than at ${rev}`);
  }
} else {
  console.error("usage: node scripts/coverage.mjs [--raise | --ratchet <rev>]");
  process.exit(2);
}
