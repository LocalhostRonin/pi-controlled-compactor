import { access, chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { isObject, parseConfigFile } from "../core/config.ts";
import type { IdleCompactConfig, LoadedProfileConfig, ProfileConfigFile } from "../core/config.ts";

export const CONFIG_FILE_NAME = "pi-controlled-compactor.json";

async function readConfig(path: string): Promise<ProfileConfigFile> {
  try {
    return parseConfigFile(await readFile(path, "utf8"), path);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return {};
    throw error;
  }
}

function serializeValidatedConfig(raw: Record<string, unknown>, path: string): string {
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  parseConfigFile(text, path);
  return text;
}

async function writeFileAtomically(path: string, text: string, mode: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text, { encoding: "utf8", mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

export async function updateUserIdleDefault(
  agentDir: string,
  update: (current: IdleCompactConfig | undefined) => IdleCompactConfig,
): Promise<void> {
  const path = join(agentDir, CONFIG_FILE_NAME);
  let raw: Record<string, unknown>;
  let mode = 0o600;
  try {
    const text = await readFile(path, "utf8");
    const parsed = parseConfigFile(text, path);
    raw = JSON.parse(text) as Record<string, unknown>;
    mode = (await stat(path)).mode & 0o777;
    const next = update(parsed.default?.idleCompact);
    raw.default = { ...(isObject(raw.default) ? raw.default : {}), idleCompact: next };
  } catch (error) {
    if (!(isObject(error) && error.code === "ENOENT")) throw error;
    raw = { default: { idleCompact: update(undefined) } };
  }
  const text = serializeValidatedConfig(raw, path);
  await mkdir(agentDir, { recursive: true });
  await writeFileAtomically(path, text, mode);
}

async function hasPiTrustCompanion(cwd: string): Promise<boolean> {
  try {
    await access(join(cwd, ".pi", "settings.json"), constants.F_OK);
    return true;
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

export async function loadProfileConfig(agentDir: string, cwd: string, projectTrusted: boolean): Promise<LoadedProfileConfig> {
  const [user, project] = await Promise.all([
    readConfig(join(agentDir, CONFIG_FILE_NAME)),
    (async (): Promise<ProfileConfigFile> => (
      projectTrusted && await hasPiTrustCompanion(cwd) ? readConfig(join(cwd, ".pi", CONFIG_FILE_NAME)) : {}
    ))(),
  ]);
  return { user, project };
}
