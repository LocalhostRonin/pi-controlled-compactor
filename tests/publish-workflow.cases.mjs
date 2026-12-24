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
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readWorkflow = (name) => parse(readFileSync(join(root, ".github/workflows", name), "utf8"));
const publishYml = readWorkflow("publish.yml");
const ciYml = readWorkflow("ci.yml");

const findStep = (steps, predicate) => steps.find(predicate);
const guardOf = (steps) => findStep(steps, (step) => step.env && "TAG" in step.env);
const installOf = (steps) => findStep(steps, (step) => typeof step.run === "string" && step.run.startsWith("npm ci"));
const publishStepOf = (steps) => findStep(steps, (step) => step.run === "npm publish --provenance");
const checkoutOf = (steps) => findStep(steps, (step) => step.uses?.startsWith("actions/checkout@"));
const setupOf = (steps) => findStep(steps, (step) => step.uses?.startsWith("actions/setup-node@"));
const allSteps = (doc) => Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []);
const ciStepOf = (doc, run) => findStep(allSteps(doc), (step) => step.run === run);

// Every place a value can be set: the workflow, each job, and each step of each job.
function envScopes(doc) {
  const scopes = [["the workflow", doc.env]];
  for (const [name, job] of Object.entries(doc.jobs ?? {})) {
    scopes.push([`job ${name}`, job.env]);
    (job.steps ?? []).forEach((step, index) => scopes.push([`step ${index + 1} of job ${name}`, step.env]));
  }
  return scopes;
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

function secretProblems(doc) {
  const problems = [];
  for (const [scope, env] of envScopes(doc)) {
    for (const [key, value] of Object.entries(env ?? {})) {
      if (/TOKEN|SECRET|PASSWORD|KEY/i.test(key) || String(value).includes("secrets.")) {
        problems.push(`no secret: ${scope} sets ${key}`);
      }
    }
  }
  if (JSON.stringify(doc).includes("secrets.")) problems.push("no secret: a value reads a repository secret");
  return problems;
}

function publishProblems(doc) {
  const problems = [];
  const expect = (ok, problem) => {
    if (!ok) problems.push(problem);
  };
  expect(isDeepStrictEqual(doc.on, { push: { tags: ["v*"] } }), "trigger: publish.yml must run on a pushed tag v* and on nothing else");
  expect(isDeepStrictEqual(doc.permissions, { contents: "read" }), "permissions: the workflow-wide permissions must be contents: read only");
  expect(isDeepStrictEqual([...Object.keys(doc.jobs ?? {})].sort(), ["checks", "publish"]), "jobs: only checks and publish, so every check runs on the tag and nothing else");
  expect(isDeepStrictEqual(doc.jobs?.checks, { uses: "./.github/workflows/ci.yml" }), "checks: it must call ci.yml and nothing else, so every check runs on the tag");
  const publish = doc.jobs?.publish ?? {};
  expect(publish.needs === "checks", "needs: publish must need checks, so a failed check skips it");
  expect(publish.if === undefined && publish["continue-on-error"] === undefined, "unconditional: publish must carry no if or continue-on-error");
  expect(isDeepStrictEqual(publish.permissions, { "id-token": "write", contents: "read" }), "publish permissions: id-token: write for trusted publishing and contents: read, nothing else");
  const steps = publish.steps ?? [];
  expect(steps.every((step) => step.if === undefined && step["continue-on-error"] === undefined), "unconditional: no release step may carry if or continue-on-error");
  expect(steps.every((step) => Object.keys(step).every((key) => ["name", "uses", "with", "env", "run"].includes(key))), "step keys: a release step may name, use, configure, set env or run, nothing else");
  expect(steps.flatMap((step) => Object.keys(step.env ?? {})).every((key) => key === "TAG"), "step env: TAG is the only environment variable a release step sets");
  problems.push(...secretProblems(doc));
  const uses = steps.flatMap((step) => (step.uses ? [step.uses] : []));
  expect(uses.length >= 2 && uses.every((use) => /@[0-9a-f]{40}$/.test(use)), "pinned: every action is pinned to a full 40-digit commit sha");
  expect(checkoutOf(steps)?.with?.["persist-credentials"] === false, "checkout: must not keep the GitHub credential (persist-credentials: false)");
  const setup = setupOf(steps);
  expect(setup?.with?.["registry-url"] === "https://registry.npmjs.org" && setup.with.cache === undefined,
    "setup-node: names the npm registry and restores no dependency cache");
  const guardAt = steps.indexOf(guardOf(steps));
  const installAt = steps.indexOf(installOf(steps));
  const publishAt = steps.indexOf(publishStepOf(steps));
  const publishes = steps.filter((step) => typeof step.run === "string" && /\bnpm publish\b/.test(step.run));
  expect(guardAt >= 0 && guardOf(steps).env.TAG === "${{ github.ref_name }}", "tag guard: one step must read the tag from github.ref_name");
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
  expect(isDeepStrictEqual([...Object.keys(doc.jobs ?? {})].sort(), ["e2e", "test"]), "jobs: ci.yml runs test and e2e only, with no pi-compat or release-guard job");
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
  const terminal = findStep(doc.jobs?.e2e?.steps ?? [], (step) => step.run === "npm run test:e2e");
  expect(terminal?.env?.PSC_E2E_ENTRY === "dist", "terminal suite: the e2e job must run the terminal suite on the compiled package");
  return problems;
}

const withChange = (doc, change) => {
  const copy = JSON.parse(JSON.stringify(doc));
  change(copy);
  return copy;
};

const expectProblem = (problems, keyword, name) => {
  assert.ok(problems.some((problem) => problem.includes(keyword)), `${name}: expected a problem naming "${keyword}", got ${JSON.stringify(problems)}`);
};

test("publish.yml publishes a v* tag to npm with provenance, after every check, with no stored token and no manual trigger", () => {
  assert.deepEqual(publishProblems(publishYml), []);
});

test("each property of publish.yml fails when broken", () => {
  const mutants = [
    ["manual trigger", (doc) => { doc.on.workflow_dispatch = null; }, "trigger"],
    ["branch push trigger", (doc) => { doc.on.push.branches = ["main"]; }, "trigger"],
    ["publish with no needs", (doc) => { delete doc.jobs.publish.needs; }, "needs"],
    ["publish that runs past a failed check", (doc) => { doc.jobs.publish.if = "always()"; }, "unconditional"],
    ["checks that do not call ci.yml", (doc) => { doc.jobs.checks = { "runs-on": "ubuntu-24.04" }; }, "checks:"],
    ["a stored npm token on a step", (doc) => { publishStepOf(doc.jobs.publish.steps).env = { NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" }; }, "no secret"],
    ["a stored npm token on the publish job", (doc) => { doc.jobs.publish.env = { NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" }; }, "no secret"],
    ["a stored npm token on the workflow", (doc) => { doc.env = { NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" }; }, "no secret"],
    ["a secret read in a step input", (doc) => { setupOf(doc.jobs.publish.steps).with["registry-url"] = "${{ secrets.NPM_REGISTRY }}"; }, "no secret"],
    ["publish without provenance", (doc) => { publishStepOf(doc.jobs.publish.steps).run = "npm publish"; }, "publish command"],
    ["a release install that can fail silently", (doc) => { installOf(doc.jobs.publish.steps)["continue-on-error"] = true; }, "unconditional"],
    ["an unpinned checkout", (doc) => { checkoutOf(doc.jobs.publish.steps).uses = "actions/checkout@v4"; }, "pinned"],
    ["a dependency cache in the release", (doc) => { setupOf(doc.jobs.publish.steps).with.cache = "npm"; }, "restores no dependency cache"],
    ["write permission beyond id-token", (doc) => { doc.jobs.publish.permissions.packages = "write"; }, "publish permissions"],
    ["the guard bound to a fixed tag", (doc) => { guardOf(doc.jobs.publish.steps).env.TAG = "v0.1.1"; }, "github.ref_name"],
    ["the guard skipped", (doc) => { guardOf(doc.jobs.publish.steps).if = "false"; }, "unconditional"],
    ["no tag guard", (doc) => { doc.jobs.publish.steps = doc.jobs.publish.steps.filter((step) => step !== guardOf(doc.jobs.publish.steps)); }, "tag guard"],
    ["the guard after the install", (doc) => {
      const steps = doc.jobs.publish.steps;
      steps.push(steps.splice(steps.indexOf(guardOf(steps)), 1)[0]);
    }, "tag guard"],
  ];
  for (const [name, change, keyword] of mutants) {
    expectProblem(publishProblems(withChange(publishYml, change)), keyword, name);
  }
});

test("the tag guard accepts v plus the package.json version of each release and refuses any other tag", () => {
  const script = guardOf(publishYml.jobs.publish.steps).run;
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
  assert.deepEqual(ciProblems(ciYml), []);
});

test("each property of ci.yml fails when broken", () => {
  const mutants = [
    ["a release tag that ci.yml runs", (doc) => { doc.on.push["tags-ignore"] = ["v0*"]; }, "tags-ignore"],
    ["ci.yml that cannot be called", (doc) => { delete doc.on.workflow_call; }, "workflow_call"],
    ["a forgiven job", (doc) => { doc.jobs.test["continue-on-error"] = true; }, "unconditional"],
    ["a skipped job", (doc) => { doc.jobs.e2e.if = "false"; }, "unconditional"],
    ["a skipped terminal suite", (doc) => { ciStepOf(doc, "npm run test:e2e").if = "false"; }, "unconditional"],
    ["a forgiven lint step", (doc) => { ciStepOf(doc, "npm run lint")["continue-on-error"] = true; }, "unconditional"],
    ["a conditional test step", (doc) => { ciStepOf(doc, "npm test").if = "github.ref_type != 'tag'"; }, "unconditional"],
    ["the pi-compat job back", (doc) => { doc.jobs["pi-compat"] = { "runs-on": "ubuntu-24.04" }; }, "jobs:"],
  ];
  for (const [name, change, keyword] of mutants) {
    expectProblem(ciProblems(withChange(ciYml, change)), keyword, name);
  }
});
