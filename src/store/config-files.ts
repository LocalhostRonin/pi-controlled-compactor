import { access, chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { checkConfig, parseConfig } from "../core/config-parse.ts";
import type { ConfigIssue, ConfigParseResult } from "../core/config-parse.ts";
import { EMPTY_CONFIG } from "../core/config-resolve.ts";
import type { LoadedConfig } from "../core/config-resolve.ts";
import { CONFIG_VERSION } from "../core/config-schema.ts";
import type { ConfigFile, ConfigLayer, ProjectConfigFile } from "../core/config-schema.ts";

export const CONFIG_FILE_NAME = "pi-controlled-compactor.json";

const MAX_SHOWN_ISSUES = 5;

type IdleSettings = NonNullable<ConfigLayer["idle"]>;

const hasErrorCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

function refusal(issues: readonly ConfigIssue[]): Error {
  const shown = issues.slice(0, MAX_SHOWN_ISSUES).map((issue) => issue.message).join("; ");
  const hidden = issues.length - MAX_SHOWN_ISSUES;
  return new Error(hidden > 0 ? `${shown} (and ${hidden} more)` : shown);
}

function accepted<File>(result: ConfigParseResult<File>): File {
  if (!result.ok) throw refusal(result.errors);
  return result.value;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function readUserConfig(path: string): Promise<ConfigFile> {
  const text = await readText(path);
  return text === undefined ? EMPTY_CONFIG : accepted(parseConfig(text, path, "user"));
}

async function readProjectConfig(path: string): Promise<ProjectConfigFile> {
  const text = await readText(path);
  return text === undefined ? EMPTY_CONFIG : accepted(parseConfig(text, path, "project"));
}

async function writeFileAtomically(path: string, text: string, mode: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text, { encoding: "utf8", mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

export async function updateUserIdleDefault(
  agentDir: string,
  update: (current: IdleSettings | undefined) => IdleSettings,
): Promise<void> {
  const path = join(agentDir, CONFIG_FILE_NAME);
  const text = await readText(path);
  const current: ConfigFile = text === undefined ? { version: CONFIG_VERSION } : accepted(parseConfig(text, path, "user"));
  const mode = text === undefined ? 0o600 : (await stat(path)).mode & 0o777;
  const next = accepted(checkConfig({ ...current, default: { ...current.default, idle: update(current.default?.idle) } }, path, "user"));
  await mkdir(agentDir, { recursive: true });
  await writeFileAtomically(path, `${JSON.stringify(next, null, 2)}\n`, mode);
}

async function hasPiTrustCompanion(cwd: string): Promise<boolean> {
  try {
    await access(join(cwd, ".pi", "settings.json"), constants.F_OK);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

export async function loadConfig(agentDir: string, cwd: string, projectTrusted: boolean): Promise<LoadedConfig> {
  const [user, project] = await Promise.all([
    readUserConfig(join(agentDir, CONFIG_FILE_NAME)),
    (async (): Promise<ProjectConfigFile> => (
      projectTrusted && await hasPiTrustCompanion(cwd) ? readProjectConfig(join(cwd, ".pi", CONFIG_FILE_NAME)) : EMPTY_CONFIG
    ))(),
  ]);
  return { user, project };
}
