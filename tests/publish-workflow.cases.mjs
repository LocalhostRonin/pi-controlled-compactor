/**
 * Intent: the captain's ask in PICC-26, part 1 (release-ready). A version tag publishes this package to npm with provenance and
 * no stored token, only after every check in ci.yml passed; the tag must name the version in package.json; nothing publishes on a
 * manual run; branch pushes run ci.yml and release tags do not. This file holds the two workflows to those words, offline, on the
 * committed files. It cannot show that GitHub runs them this way or that npm accepts the sign-in: release-011 shows that on a real tag.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (path) => readFileSync(join(root, path), "utf8");
const publishYml = readRepo(".github/workflows/publish.yml");
const ciYml = readRepo(".github/workflows/ci.yml");
const { version } = JSON.parse(readRepo("package.json"));

const withoutComments = (text) => text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

// The lines of a top-level key, from its line up to the next line that starts at column 0.
function topLevel(text, key) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start < 0) return "";
  let end = start + 1;
  while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]))) end++;
  return lines.slice(start, end).join("\n").trimEnd();
}

// Each job of a jobs block, by the two-space line that names it.
function jobsOf(text) {
  const jobs = new Map();
  let name;
  for (const line of topLevel(text, "jobs").split("\n").slice(1)) {
    const named = /^ {2}([\w-]+):$/.exec(line);
    if (named) {
      name = named[1];
      jobs.set(name, []);
    } else if (name !== undefined && line !== "") jobs.get(name).push(line);
  }
  return new Map([...jobs].map(([job, lines]) => [job, lines.join("\n")]));
}

// The script of the step named "The tag is v...": the lines of its `run: |` block, indented past ten spaces.
function guardScript(text) {
  const lines = text.split("\n");
  const named = lines.findIndex((line) => line.includes("- name: The tag is v"));
  const run = lines.findIndex((line, index) => index > named && line.trim() === "run: |");
  const body = [];
  for (let index = run + 1; index < lines.length && /^ {10}/.test(lines[index]); index++) body.push(lines[index].slice(10));
  return body.join("\n");
}

// Runs the guard the way the runner does, in a directory whose package.json names the version, and reports whether it let the tag through.
function guardAccepts(script, tag, packageVersion) {
  const directory = mkdtempSync(join(tmpdir(), "psc-publish-guard-"));
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ version: packageVersion }));
    return spawnSync("bash", ["-e", "-c", script], { cwd: directory, env: { PATH: process.env.PATH, TAG: tag }, encoding: "utf8" }).status === 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// What publish.yml must be; each problem names the property it breaks.
function publishProblems(text) {
  const code = withoutComments(text);
  const problems = [];
  const expect = (ok, problem) => {
    if (!ok) problems.push(problem);
  };
  expect(topLevel(code, "on") === 'on:\n  push:\n    tags:\n      - "v*"', "on: it must run on a pushed tag v* and nothing else, so no manual or branch trigger");
  expect(topLevel(code, "permissions") === "permissions:\n  contents: read", "permissions: the workflow-wide permissions must be contents: read only");
  const jobs = jobsOf(code);
  expect(JSON.stringify([...jobs.keys()]) === '["checks","publish"]', "jobs: there must be a checks job and a publish job, and nothing else");
  expect(jobs.get("checks") === "    uses: ./.github/workflows/ci.yml", "checks: it must call ci.yml whole, so every check runs on the tag");
  const publish = jobs.get("publish") ?? "";
  expect(publish.includes("    needs: checks"), "publish: it must need checks, so a failed check skips it");
  expect(!/^ {4}if:/m.test(publish) && !publish.includes("continue-on-error"), "publish: no if or continue-on-error may let it run past a failed check");
  expect(publish.includes("      id-token: write") && publish.includes("      contents: read") && (publish.match(/: write/g) ?? []).length === 1,
    "publish permissions: id-token: write for trusted publishing, contents: read, and no other write");
  expect(!/secrets\.|NODE_AUTH_TOKEN|_authToken|NPM_TOKEN|--otp/.test(code), "no secret: publish.yml must hold no npm token or stored credential");
  expect(!/workflow_dispatch/.test(code), "no manual trigger: publish.yml must not start from the Actions page");
  const publishes = code.split("\n").filter((line) => /npm publish/.test(line)).map((line) => line.trim());
  expect(JSON.stringify(publishes) === '["- run: npm publish --provenance"]', "publish command: npm publish --provenance must be the only publish, so nothing goes up without provenance");
  const pins = [...code.matchAll(/uses: [\w.-]+\/[\w.-]+@(\S+)/g)].map((match) => match[1]);
  expect(pins.length > 0 && pins.every((pin) => /^[0-9a-f]{40}$/.test(pin)), "pinned: every action must be pinned to a full commit sha");
  const at = (needle) => code.indexOf(needle);
  expect(at("- name: The tag is v") > 0 && at("- name: The tag is v") < at("npm ci") && at("npm ci") < at("npm publish --provenance"),
    "tag guard: the tag check must run before npm ci and npm publish, so a wrong tag installs and uploads nothing");
  expect(/\$TAG" != "v\$version"/.test(code), "tag guard: it must refuse any tag that is not v plus the package.json version");
  return problems;
}

// What ci.yml must be for the release to call it and for branches to run it, with no job or step that can be skipped or forgiven.
function ciProblems(text) {
  const code = withoutComments(text);
  const problems = [];
  const expect = (ok, problem) => {
    if (!ok) problems.push(problem);
  };
  const on = topLevel(code, "on");
  expect(on.includes('  push:\n    branches: ["**"]\n    tags-ignore:\n      - "v*"'), "on: ci.yml must run on pushes to every branch, and its tags-ignore must list v*, which publish.yml owns");
  expect(on.includes("  workflow_call:"), "on: ci.yml must be callable (workflow_call), or publish.yml cannot run it");
  expect(on.includes("  pull_request:"), "on: ci.yml must still run on pull requests");
  expect(JSON.stringify([...jobsOf(code).keys()]) === '["test","e2e"]', "jobs: ci.yml must hold test and e2e only; pi-compat and release-guard are dropped");
  expect(!/continue-on-error/.test(code), "continue-on-error: ci.yml must not let a failed check count as passed");
  expect(!/^ {4}if:/m.test(code), "if: a job in ci.yml must not be skipped, since a skipped job would not stop the release");
  return problems;
}

const expectProblem = (problems, keyword, name) => {
  assert.ok(problems.some((problem) => problem.includes(keyword)), `${name}: expected a problem naming "${keyword}", got ${JSON.stringify(problems)}`);
};

const replaceOnce = (text, from, to) => {
  assert.equal(text.split(from).length, 2, `${JSON.stringify(from)} must occur exactly once`);
  return text.replace(from, () => to);
};

test("publish.yml meets the captain's ask: a v* tag, after every check, with provenance, no stored token and no manual trigger", () => {
  assert.deepEqual(publishProblems(publishYml), []);
});

test("each property of publish.yml fails on a workflow that breaks it", () => {
  const mutants = [
    ["manual trigger", replaceOnce(publishYml, "      - \"v*\"\n", "      - \"v*\"\n  workflow_dispatch:\n"), "no manual trigger"],
    ["branch push trigger", replaceOnce(publishYml, "    tags:\n", "    branches: [main]\n    tags:\n"), "on:"],
    ["publish that does not wait for checks", replaceOnce(publishYml, "    needs: checks\n", ""), "must need checks"],
    ["publish that can run anyway", replaceOnce(publishYml, "    needs: checks\n", "    needs: checks\n    if: always()\n"), "no if or continue-on-error"],
    ["stored npm token", replaceOnce(publishYml, "          package-manager-cache: false\n", "          package-manager-cache: false\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n"), "no secret"],
    ["publish without provenance", replaceOnce(publishYml, "npm publish --provenance", "npm publish"), "publish command"],
    ["unpinned action", replaceOnce(publishYml, "actions/checkout@11d5960a326750d5838078e36cf38b85af677262", "actions/checkout@v4"), "pinned"],
    ["write permission beyond id-token", replaceOnce(publishYml, "      contents: read\n    steps:", "      contents: read\n      packages: write\n    steps:"), "publish permissions"],
    ["no tag guard", publishYml.replace(/ {6}- name: The tag is v[\s\S]*?(?= {6}- run: npm ci)/, ""), "tag guard"],
    ["checks that do not call ci.yml", replaceOnce(publishYml, "    uses: ./.github/workflows/ci.yml", "    runs-on: ubuntu-24.04"), "checks"],
  ];
  for (const [name, mutant, keyword] of mutants) expectProblem(publishProblems(mutant), keyword, name);
});

test("the tag guard lets through v plus the package.json version and nothing else", () => {
  const script = guardScript(publishYml);
  assert.equal(guardAccepts(script, `v${version}`, version), true);
  for (const tag of [version, `v${version}.1`, `v${version}-rc.1`, ""]) {
    assert.equal(guardAccepts(script, tag, version), false, `tag "${tag}"`);
  }
});

test("ci.yml runs on branch pushes, ignores release tags, is callable, and has no skipped or forgiven check", () => {
  assert.deepEqual(ciProblems(ciYml), []);
  expectProblem(ciProblems(replaceOnce(ciYml, '      - "v*"\n', '      - "v0*"\n')), "tags-ignore", "ci tag filter");
  expectProblem(ciProblems(replaceOnce(ciYml, "  workflow_call:\n", "")), "workflow_call", "ci not callable");
  expectProblem(ciProblems(replaceOnce(ciYml, "    runs-on: ${{ matrix.os }}\n", "    continue-on-error: true\n    runs-on: ${{ matrix.os }}\n")), "continue-on-error", "ci forgiven job");
  expectProblem(ciProblems(ciYml.replace("  e2e:\n", "  pi-compat:\n    runs-on: ubuntu-24.04\n\n  e2e:\n")), "pi-compat", "ci with a dropped job back");
});
