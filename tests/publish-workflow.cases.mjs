/**
 * Release intent: a version tag publishes this package to npm with provenance, only after every check in ci.yml has passed. The tag
 * must be v plus the version in package.json. A manual run publishes nothing, no npm token is stored, branch pushes run ci.yml and
 * release tags do not. These tests read the committed workflow files offline and check their structure. They do not run GitHub's
 * runner or npm's sign-in, so a tag pushed to GitHub is still what shows a release works.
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

const unquote = (value) => value.replace(/^(["'])(.*)\1$/, "$2");
const flowList = (value) => value.slice(1, -1).split(",").map((item) => unquote(item.trim())).filter((item) => item !== "");

// Reads the block and flow forms these workflows use: mappings, lists of mappings or scalars, `|` blocks and `[a, b]` lists.
function parseYaml(text) {
  const lines = text.split("\n").filter((line) => line.trim() !== "" && !/^\s*#/.test(line));
  const indentOf = (line) => line.match(/^ */)[0].length;
  const isItem = (line) => line.trimStart().startsWith("- ");
  let at = 0;

  function parseNode(indent) {
    return isItem(lines[at]) ? parseList(indent) : parseMap(indent);
  }

  function parseList(indent) {
    const items = [];
    while (at < lines.length && indentOf(lines[at]) === indent && isItem(lines[at])) {
      const rest = lines[at].trimStart().slice(2).trim();
      if (/^[\w.-]+:( |$)/.test(rest)) {
        lines[at] = " ".repeat(indent + 2) + rest;
        items.push(parseMap(indent + 2));
      } else {
        items.push(unquote(rest));
        at++;
      }
    }
    return items;
  }

  function parseMap(indent) {
    const map = {};
    while (at < lines.length && indentOf(lines[at]) === indent && !isItem(lines[at])) {
      const [, key, value] = /^\s*([^:]+):(?: (.*))?$/.exec(lines[at]);
      at++;
      if (value?.trim() === "|") {
        const body = [];
        while (at < lines.length && indentOf(lines[at]) > indent) body.push(lines[at++]);
        const base = Math.min(...body.map(indentOf));
        map[key.trim()] = body.map((line) => line.slice(base)).join("\n");
      } else if (value !== undefined) {
        map[key.trim()] = value.trim().startsWith("[") ? flowList(value.trim()) : unquote(value.trim());
      } else if (at < lines.length && indentOf(lines[at]) > indent) {
        map[key.trim()] = parseNode(indentOf(lines[at]));
      } else {
        map[key.trim()] = null;
      }
    }
    return map;
  }

  return parseMap(0);
}

const allSteps = (doc) => Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []);
const publishSteps = (doc) => doc.jobs.publish.steps;
const guardOf = (doc) => publishSteps(doc).find((step) => step.env && "TAG" in step.env);
const publishStepOf = (doc) => publishSteps(doc).find((step) => step.run === "npm publish --provenance");
const installOf = (doc) => publishSteps(doc).find((step) => typeof step.run === "string" && step.run.startsWith("npm ci"));
const checkoutOf = (doc) => publishSteps(doc).find((step) => step.uses?.startsWith("actions/checkout@"));
const setupOf = (doc) => publishSteps(doc).find((step) => step.uses?.startsWith("actions/setup-node@"));
const ciStepOf = (doc, run) => allSteps(doc).find((step) => step.run === run);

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

function publishProblems(doc) {
  const problems = [];
  const expect = (ok, problem) => {
    if (!ok) problems.push(problem);
  };
  expect(JSON.stringify(doc.on) === '{"push":{"tags":["v*"]}}', "trigger: publish.yml must run on a pushed tag v* and on nothing else");
  expect(JSON.stringify(doc.permissions) === '{"contents":"read"}', "permissions: the workflow-wide permissions must be contents: read only");
  expect(JSON.stringify(Object.keys(doc.jobs ?? {})) === '["checks","publish"]', "jobs: only checks and publish, so every check runs on the tag and nothing else");
  expect(JSON.stringify(doc.jobs?.checks) === '{"uses":"./.github/workflows/ci.yml"}', "checks: it must call ci.yml and nothing else, so every check runs on the tag");
  const publish = doc.jobs?.publish ?? {};
  expect(publish.needs === "checks", "needs: publish must need checks, so a failed check skips it");
  expect(publish.if === undefined && publish["continue-on-error"] === undefined, "unconditional: publish must carry no if or continue-on-error");
  expect(JSON.stringify(Object.entries(publish.permissions ?? {}).sort()) === '[["contents","read"],["id-token","write"]]',
    "publish permissions: id-token: write for trusted publishing and contents: read, nothing else");
  const steps = publish.steps ?? [];
  expect(steps.every((step) => step.if === undefined && step["continue-on-error"] === undefined), "unconditional: no release step may carry if or continue-on-error");
  expect(steps.every((step) => Object.keys(step).every((key) => ["name", "uses", "with", "env", "run"].includes(key))), "step keys: a release step may name, use, configure, set env or run, nothing else");
  expect(steps.flatMap((step) => Object.keys(step.env ?? {})).every((key) => key === "TAG") && !JSON.stringify(steps).includes("secrets."),
    "no secret: the release holds no token, and TAG is the only environment variable it sets");
  const uses = steps.flatMap((step) => (step.uses ? [step.uses] : []));
  expect(uses.length >= 2 && uses.every((use) => /@[0-9a-f]{40}$/.test(use)), "pinned: every action is pinned to a full 40-digit commit sha");
  expect(checkoutOf({ jobs: { publish } })?.with?.["persist-credentials"] === "false", "checkout: must not keep the GitHub credential (persist-credentials: false)");
  const setup = setupOf({ jobs: { publish } });
  expect(setup?.with?.["registry-url"] === "https://registry.npmjs.org" && setup.with.cache === undefined,
    "setup-node: names the npm registry and restores no dependency cache");
  const guardAt = steps.findIndex((step) => step.env && "TAG" in step.env);
  const guard = steps[guardAt];
  expect(guardAt >= 0 && guard.env.TAG === "${{ github.ref_name }}", "tag guard: one step must read the tag from github.ref_name");
  const installAt = steps.findIndex((step) => typeof step.run === "string" && step.run.startsWith("npm ci"));
  const publishAt = steps.findIndex((step) => step.run === "npm publish --provenance");
  const publishes = steps.filter((step) => typeof step.run === "string" && /\bnpm publish\b/.test(step.run));
  expect(publishes.length === 1 && publishAt >= 0, "publish command: npm publish --provenance must be the only publish, so nothing goes up without provenance");
  expect(guardAt >= 0 && guardAt < installAt && installAt < publishAt, "tag guard: the tag check must run before npm ci and npm publish, so a wrong tag installs and uploads nothing");
  return problems;
}

function ciProblems(doc) {
  const problems = [];
  const expect = (ok, problem) => {
    if (!ok) problems.push(problem);
  };
  const on = doc.on ?? {};
  expect(on.push?.branches?.includes("**"), "on: ci.yml must run on pushes to branches");
  expect(on.push?.["tags-ignore"]?.includes("v*"), "tags-ignore: ci.yml must ignore release tags v*, which publish.yml owns");
  expect("workflow_call" in on, "workflow_call: ci.yml must be callable, or publish.yml cannot run it");
  expect("pull_request" in on, "pull_request: ci.yml must still run on pull requests");
  expect(JSON.stringify(Object.keys(doc.jobs ?? {})) === '["test","e2e"]', "jobs: ci.yml runs test and e2e only, with no pi-compat or release-guard job");
  const jobs = Object.values(doc.jobs ?? {});
  expect(jobs.every((job) => job.if === undefined && job["continue-on-error"] === undefined), "unconditional: no job in ci.yml may be skipped or forgiven");
  const steps = allSteps(doc);
  expect(steps.every((step) => step["continue-on-error"] === undefined), "unconditional: no step in ci.yml may be forgiven");
  expect(steps.every((step) => step.if === undefined || (step.uses?.startsWith("actions/upload-artifact@") && step.if === "failure()")),
    "unconditional: a step may be conditional only to keep failure captures");
  const testRuns = new Set((doc.jobs?.test?.steps ?? []).map((step) => step.run));
  for (const run of ["npm run lint", "npm run typecheck", "npm test", "npm run test:cases", "npm run test:contract", "npm run build", "npm run test:package"]) {
    expect(testRuns.has(run), `checks: the test job must run "${run}" on every change`);
  }
  const terminal = (doc.jobs?.e2e?.steps ?? []).find((step) => step.run === "npm run test:e2e");
  expect(terminal?.env?.PSC_E2E_ENTRY === "dist", "terminal suite: the e2e job must run the terminal suite on the compiled package");
  return problems;
}

const withChange = (text, change) => {
  const doc = parseYaml(text);
  change(doc);
  return doc;
};

const expectProblem = (problems, keyword, name) => {
  assert.ok(problems.some((problem) => problem.includes(keyword)), `${name}: expected a problem naming "${keyword}", got ${JSON.stringify(problems)}`);
};

test("publish.yml publishes a v* tag to npm with provenance, after every check, with no stored token and no manual trigger", () => {
  assert.deepEqual(publishProblems(parseYaml(publishYml)), []);
});

test("each property of publish.yml fails when broken", () => {
  const mutants = [
    ["manual trigger", (doc) => { doc.on.workflow_dispatch = null; }, "trigger"],
    ["branch push trigger", (doc) => { doc.on.push.branches = ["main"]; }, "trigger"],
    ["publish with no needs", (doc) => { delete doc.jobs.publish.needs; }, "needs"],
    ["publish that runs past a failed check", (doc) => { doc.jobs.publish.if = "always()"; }, "unconditional"],
    ["checks that do not call ci.yml", (doc) => { doc.jobs.checks = { "runs-on": "ubuntu-24.04" }; }, "checks:"],
    ["a stored npm token", (doc) => { publishStepOf(doc).env = { NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" }; }, "no secret"],
    ["publish without provenance", (doc) => { publishStepOf(doc).run = "npm publish"; }, "publish command"],
    ["a release install that can fail silently", (doc) => { installOf(doc)["continue-on-error"] = "true"; }, "unconditional"],
    ["an unpinned checkout", (doc) => { checkoutOf(doc).uses = "actions/checkout@v4"; }, "pinned"],
    ["a dependency cache in the release", (doc) => { setupOf(doc).with.cache = "npm"; }, "restores no dependency cache"],
    ["write permission beyond id-token", (doc) => { doc.jobs.publish.permissions.packages = "write"; }, "publish permissions"],
    ["the guard bound to a fixed tag", (doc) => { guardOf(doc).env.TAG = "v0.1.1"; }, "github.ref_name"],
    ["the guard skipped", (doc) => { guardOf(doc).if = "false"; }, "unconditional"],
    ["no tag guard", (doc) => { doc.jobs.publish.steps = publishSteps(doc).filter((step) => step !== guardOf(doc)); }, "tag guard"],
    ["the guard after the install", (doc) => {
      const steps = publishSteps(doc);
      steps.push(steps.splice(steps.indexOf(guardOf(doc)), 1)[0]);
    }, "tag guard"],
  ];
  for (const [name, change, keyword] of mutants) {
    expectProblem(publishProblems(withChange(publishYml, change)), keyword, name);
  }
});

test("the tag guard accepts v plus the package.json version of each release and refuses any other tag", () => {
  const script = guardOf(parseYaml(publishYml)).run;
  const cases = [
    ["0.1.1", "v0.1.1", true],
    ["0.1.1", "v0.1.2", false],
    ["0.1.1", "0.1.1", false],
    ["0.1.1", "v0.1.1.1", false],
    ["0.1.1", "v0.1.1-rc.1", false],
    ["0.1.1", "", false],
    ["0.1.2", "v0.1.2", true],
    ["0.1.2", "v0.1.1", false],
    ["1.10.3", "v1.10.3", true],
    ["1.10.3", "v1.10.30", false],
    ["1.10.3", "1.10.3", false],
  ];
  for (const [packageVersion, tag, accepted] of cases) {
    assert.equal(guardAccepts(script, tag, packageVersion), accepted, `tag "${tag}" for package version ${packageVersion}`);
  }
});

test("ci.yml runs on branch pushes, ignores release tags, is callable, and runs every check unconditionally", () => {
  assert.deepEqual(ciProblems(parseYaml(ciYml)), []);
});

test("each property of ci.yml fails when broken", () => {
  const mutants = [
    ["a release tag that ci.yml runs", (doc) => { doc.on.push["tags-ignore"] = ["v0*"]; }, "tags-ignore"],
    ["ci.yml that cannot be called", (doc) => { delete doc.on.workflow_call; }, "workflow_call"],
    ["a forgiven job", (doc) => { doc.jobs.test["continue-on-error"] = "true"; }, "unconditional"],
    ["a skipped job", (doc) => { doc.jobs.e2e.if = "false"; }, "unconditional"],
    ["a skipped terminal suite", (doc) => { ciStepOf(doc, "npm run test:e2e").if = "false"; }, "unconditional"],
    ["a forgiven lint step", (doc) => { ciStepOf(doc, "npm run lint")["continue-on-error"] = "true"; }, "unconditional"],
    ["a conditional test step", (doc) => { ciStepOf(doc, "npm test").if = "github.ref_type != 'tag'"; }, "unconditional"],
    ["the pi-compat job back", (doc) => { doc.jobs["pi-compat"] = { "runs-on": "ubuntu-24.04" }; }, "jobs:"],
  ];
  for (const [name, change, keyword] of mutants) {
    expectProblem(ciProblems(withChange(ciYml, change)), keyword, name);
  }
});
