/**
 * The two files the compactor reads, the user's and a trusted project's, and the one write it makes: the global idle
 * default. Real files in a temporary directory; each test reads back what a user's next session would find.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE_NAME, loadProfileConfig, updateUserIdleDefault } from "../src/store/config-files.ts";

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "psc-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  return { agentDir, cwd, userFile: join(agentDir, CONFIG_FILE_NAME), projectFile: join(cwd, ".pi", CONFIG_FILE_NAME), settingsFile: join(cwd, ".pi", "settings.json") };
}

test("with no files, the configuration is empty for both layers", async (t) => {
  const { agentDir, cwd } = await workspace(t);
  assert.deepEqual(await loadProfileConfig(agentDir, cwd, true), { user: {}, project: {} });
  assert.deepEqual(await loadProfileConfig(join(agentDir, "missing"), join(cwd, "missing"), true), { user: {}, project: {} });
});

test("a project file is read only when the project is trusted and has pi's settings file beside it", async (t) => {
  const { agentDir, cwd, userFile, projectFile, settingsFile } = await workspace(t);
  await writeFile(userFile, JSON.stringify({ default: { model: "u/model" } }));
  await writeFile(projectFile, JSON.stringify({ default: { model: "p/model" } }));
  const user = { default: { model: "u/model" } };
  assert.deepEqual(await loadProfileConfig(agentDir, cwd, true), { user, project: {} }, "no settings file: not a project pi trusts");
  await writeFile(settingsFile, "{}");
  assert.deepEqual(await loadProfileConfig(agentDir, cwd, true), { user, project: { default: { model: "p/model" } } });
  assert.deepEqual(await loadProfileConfig(agentDir, cwd, false), { user, project: {} }, "untrusted: ignored even when present and broken");
  await writeFile(projectFile, "{invalid");
  assert.deepEqual(await loadProfileConfig(agentDir, cwd, false), { user, project: {} });
});

test("a file that cannot be parsed is refused with its own path, and one that cannot be opened with the system's reason", async (t) => {
  const { agentDir, cwd, userFile, projectFile, settingsFile } = await workspace(t);
  await writeFile(settingsFile, "{}");
  await writeFile(projectFile, '{"default": []}');
  await assert.rejects(loadProfileConfig(agentDir, cwd, true), { message: `${projectFile}.default must be an object` });

  await writeFile(projectFile, "{}");
  await mkdir(userFile);
  await assert.rejects(loadProfileConfig(agentDir, cwd, true), { code: "EISDIR" });
});

test("a project directory that is not a directory is an error for a trusted project and invisible to an untrusted one", async (t) => {
  const { agentDir, cwd } = await workspace(t);
  await rm(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi"), "not a directory");
  await assert.rejects(loadProfileConfig(agentDir, cwd, true), { code: "ENOTDIR" });
  assert.deepEqual(await loadProfileConfig(agentDir, cwd, false), { user: {}, project: {} });
});

test("the idle default update is handed what is set now, or nothing, and writes back only the idle default", async (t) => {
  const { agentDir, userFile } = await workspace(t);
  const seen = [];
  const update = (current) => {
    seen.push(current);
    return { enabled: true, afterIdleMinutes: 15 };
  };
  await updateUserIdleDefault(agentDir, update);
  await writeFile(userFile, JSON.stringify({ profiles: { fast: { model: "a/b" } } }));
  await updateUserIdleDefault(agentDir, update);
  await writeFile(userFile, JSON.stringify({ profiles: { fast: { model: "a/b" } }, default: { model: "c/d", idleCompact: { minContextTokens: 3 } } }));
  await updateUserIdleDefault(agentDir, update);
  assert.deepEqual(seen, [undefined, undefined, { minContextTokens: 3 }]);
  assert.deepEqual(JSON.parse(await readFile(userFile, "utf8")), {
    profiles: { fast: { model: "a/b" } },
    default: { model: "c/d", idleCompact: { enabled: true, afterIdleMinutes: 15 } },
  });
});

test("the idle default update creates the agent directory and a private file when neither exists", async (t) => {
  const { agentDir } = await workspace(t);
  const fresh = join(agentDir, "nested", "agent");
  await updateUserIdleDefault(fresh, () => ({ enabled: false }));
  const written = join(fresh, CONFIG_FILE_NAME);
  assert.equal(await readFile(written, "utf8"), `${JSON.stringify({ default: { idleCompact: { enabled: false } } }, null, 2)}\n`);
  assert.equal((await stat(written)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(fresh), [CONFIG_FILE_NAME]);
});

test("an update that would leave an invalid file, or that meets one, changes nothing and leaves no temporary file", async (t) => {
  const { agentDir, userFile } = await workspace(t);
  const before = JSON.stringify({ default: { idleCompact: { enabled: true } } });
  await writeFile(userFile, before);
  await assert.rejects(
    updateUserIdleDefault(agentDir, () => ({ minContextTokens: 0 })),
    { message: `${userFile}.default.idleCompact.minContextTokens must be a positive integer` },
  );
  assert.equal(await readFile(userFile, "utf8"), before);

  await writeFile(userFile, "{invalid");
  await assert.rejects(updateUserIdleDefault(agentDir, () => ({ enabled: true })), { message: `${userFile} is not valid JSON (line 1, column 2)` });
  assert.equal(await readFile(userFile, "utf8"), "{invalid");
  assert.deepEqual(await readdir(agentDir), [CONFIG_FILE_NAME]);

  await rm(userFile);
  await mkdir(userFile);
  await assert.rejects(updateUserIdleDefault(agentDir, () => ({ enabled: true })), { code: "EISDIR" });
});
