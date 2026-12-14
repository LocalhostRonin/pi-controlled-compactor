/**
 * The two files the compactor reads, the user's and a trusted project's, and the one write it makes: the global idle
 * default. Real files in a temporary directory; each test reads back what a user's next session would find.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE_NAME, loadConfig, updateUserIdleDefault } from "../src/store/config-files.ts";

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "psc-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  return { agentDir, cwd, userFile: join(agentDir, CONFIG_FILE_NAME), projectFile: join(cwd, ".pi", CONFIG_FILE_NAME), settingsFile: join(cwd, ".pi", "settings.json") };
}

const EMPTY = { version: 2 };
const specified = (model) => ({ summarizer: { mode: "specified", models: [model] } });

test("with no files, the configuration is empty for both layers", async (t) => {
  const { agentDir, cwd } = await workspace(t);
  assert.deepEqual(await loadConfig(agentDir, cwd, true), { user: EMPTY, project: EMPTY });
  assert.deepEqual(await loadConfig(join(agentDir, "missing"), join(cwd, "missing"), true), { user: EMPTY, project: EMPTY });
});

test("a project file is read only when the project is trusted and has pi's settings file beside it", async (t) => {
  const { agentDir, cwd, userFile, projectFile, settingsFile } = await workspace(t);
  const user = { version: 2, default: specified("u/model") };
  await writeFile(userFile, JSON.stringify(user));
  await writeFile(projectFile, JSON.stringify({ version: 2, default: specified("p/model") }));
  assert.deepEqual(await loadConfig(agentDir, cwd, true), { user, project: EMPTY }, "no settings file: not a project pi trusts");
  await writeFile(settingsFile, "{}");
  assert.deepEqual(await loadConfig(agentDir, cwd, true), { user, project: { version: 2, default: specified("p/model") } });
  assert.deepEqual(await loadConfig(agentDir, cwd, false), { user, project: EMPTY }, "untrusted: ignored even when present and broken");
  await writeFile(projectFile, "{invalid");
  assert.deepEqual(await loadConfig(agentDir, cwd, false), { user, project: EMPTY });
});

test("a file that cannot be parsed is refused with its own path, and one that cannot be opened with the system's reason", async (t) => {
  const { agentDir, cwd, userFile, projectFile, settingsFile } = await workspace(t);
  await writeFile(settingsFile, "{}");
  await writeFile(projectFile, '{"version": 2, "default": []}');
  await assert.rejects(loadConfig(agentDir, cwd, true), { message: `${projectFile}.default must be object` });

  await writeFile(projectFile, '{"version": 2}');
  await mkdir(userFile);
  await assert.rejects(loadConfig(agentDir, cwd, true), { code: "EISDIR" });
});

test("a project directory that is not a directory is an error for a trusted project and invisible to an untrusted one", async (t) => {
  const { agentDir, cwd } = await workspace(t);
  await rm(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi"), "not a directory");
  await assert.rejects(loadConfig(agentDir, cwd, true), { code: "ENOTDIR" });
  assert.deepEqual(await loadConfig(agentDir, cwd, false), { user: EMPTY, project: EMPTY });
});

test("a trusted project with Pi's settings file and no compactor file of its own adds nothing", async (t) => {
  const { agentDir, cwd, settingsFile } = await workspace(t);
  await writeFile(settingsFile, "{}");
  assert.deepEqual(await loadConfig(agentDir, cwd, true), { user: EMPTY, project: EMPTY });
});

test("a file written for an older release is refused with the way to rewrite it, in the user's file and a trusted project's", async (t) => {
  const { agentDir, cwd, userFile, projectFile, settingsFile } = await workspace(t);
  const changed = "has no \"version\" key: config version 2 changed the shape of this file and nothing is migrated: add \"version\": 2 and write the settings as the README shows";
  await writeFile(userFile, JSON.stringify({ default: { model: "other/summarizer", idleCompact: { afterIdleMinutes: 5 } } }));
  await assert.rejects(loadConfig(agentDir, cwd, true), {
    message: `${userFile} ${changed}; ${userFile}.default has unknown field "model"; ${userFile}.default has unknown field "idleCompact"`,
  });

  await writeFile(userFile, '{"version": 2}');
  await writeFile(settingsFile, "{}");
  await writeFile(projectFile, JSON.stringify({ default: { prompt: "summarize {{conversation}}" } }));
  await assert.rejects(loadConfig(agentDir, cwd, true), { message: `${projectFile} ${changed}; ${projectFile}.default has unknown field "prompt"` });
});

test("a file with many errors is reported by its first five, and says how many more there are", async (t) => {
  const { agentDir, cwd, userFile } = await workspace(t);
  const unknown = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`extra${index}`, index]));
  await writeFile(userFile, JSON.stringify({ version: 2, ...unknown }));
  const expected = Array.from({ length: 5 }, (_, index) => `${userFile} has unknown field "extra${index}"`).join("; ");
  await assert.rejects(loadConfig(agentDir, cwd, true), { message: `${expected} (and 1 more)` });
  await writeFile(userFile, JSON.stringify({ version: 2, ...Object.fromEntries(Object.entries(unknown).slice(0, 5)) }));
  await assert.rejects(loadConfig(agentDir, cwd, true), { message: expected });
});

test("the idle default update is handed what is set now, or nothing, and writes back only the idle default", async (t) => {
  const { agentDir, userFile } = await workspace(t);
  const seen = [];
  const update = (current) => {
    seen.push(current);
    return { enabled: true, afterIdleMinutes: 15 };
  };
  await updateUserIdleDefault(agentDir, update);
  await writeFile(userFile, JSON.stringify({ version: 2, profiles: { fast: specified("a/b") } }));
  await updateUserIdleDefault(agentDir, update);
  await writeFile(userFile, JSON.stringify({ version: 2, profiles: { fast: specified("a/b") }, default: { ...specified("c/d"), idle: { minContextTokens: 3 } } }));
  await updateUserIdleDefault(agentDir, update);
  assert.deepEqual(seen, [undefined, undefined, { minContextTokens: 3 }]);
  assert.deepEqual(JSON.parse(await readFile(userFile, "utf8")), {
    version: 2,
    profiles: { fast: specified("a/b") },
    default: { ...specified("c/d"), idle: { enabled: true, afterIdleMinutes: 15 } },
  });
});

test("the idle default update creates the agent directory and a private file when neither exists", async (t) => {
  const { agentDir } = await workspace(t);
  const fresh = join(agentDir, "nested", "agent");
  await updateUserIdleDefault(fresh, () => ({ enabled: false }));
  const written = join(fresh, CONFIG_FILE_NAME);
  assert.equal(await readFile(written, "utf8"), `${JSON.stringify({ version: 2, default: { idle: { enabled: false } } }, null, 2)}\n`);
  assert.equal((await stat(written)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(fresh), [CONFIG_FILE_NAME]);
});

test("an update that would leave an invalid file, or that meets one, changes nothing and leaves no temporary file", async (t) => {
  const { agentDir, userFile } = await workspace(t);
  const before = JSON.stringify({ version: 2, default: { idle: { enabled: true } } });
  await writeFile(userFile, before);
  await assert.rejects(
    updateUserIdleDefault(agentDir, () => ({ minContextTokens: 0 })),
    { message: `${userFile}.default.idle.minContextTokens must be >= 1` },
  );
  assert.equal(await readFile(userFile, "utf8"), before);

  const older = JSON.stringify({ default: { idleCompact: { enabled: true } } });
  await writeFile(userFile, older);
  await assert.rejects(updateUserIdleDefault(agentDir, () => ({ enabled: false })), { message: /has no "version" key: config version 2 changed the shape/ });
  assert.equal(await readFile(userFile, "utf8"), older);

  await writeFile(userFile, "{invalid");
  await assert.rejects(updateUserIdleDefault(agentDir, () => ({ enabled: true })), { message: `${userFile} is not valid JSON (line 1, column 2)` });
  assert.equal(await readFile(userFile, "utf8"), "{invalid");
  assert.deepEqual(await readdir(agentDir), [CONFIG_FILE_NAME]);

  await rm(userFile);
  await mkdir(userFile);
  await assert.rejects(updateUserIdleDefault(agentDir, () => ({ enabled: true })), { code: "EISDIR" });
});
