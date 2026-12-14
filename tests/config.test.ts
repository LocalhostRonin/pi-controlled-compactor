import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/core/config-parse.ts";
import { EMPTY_CONFIG, hasProfile, resolveIdle, resolveSummarizer } from "../src/core/config-resolve.ts";
import type { LoadedConfig, ModelRef } from "../src/core/config-resolve.ts";
import type { ConfigFile, ResolvedSettings } from "../src/core/config-schema.ts";
import { getSessionProfile, SESSION_PROFILE_ENTRY } from "../src/core/session-profile.ts";
import { loadConfig } from "../src/store/config-files.ts";

const emptyConfig: LoadedConfig = { user: EMPTY_CONFIG, project: EMPTY_CONFIG };

const CHAT: ModelRef = { provider: "chat", modelId: "model" };
const OTHER: ModelRef = { provider: "chat", modelId: "other-model" };

const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify({ version: 2, ...(value as object) }));

const parsed = (value: unknown): ConfigFile => {
  const result = parseConfig(textOf(value), "fixture", "user");
  if (!result.ok) throw new Error(result.errors.map((issue) => issue.message).join("; "));
  return result.value;
};

const refusals = (value: unknown): string[] => {
  const result = parseConfig(textOf(value), "fixture", "user");
  return result.ok ? [] : result.errors.map((issue) => issue.message);
};

const specified = (model: string, rest: object = {}) => ({ summarizer: { mode: "specified", models: [model], ...rest } });
const sameModel = (rest: object) => ({ summarizer: { mode: "same-model", ...rest } });

const policy = (idle: ResolvedSettings["idle"]) => (idle.enabled ? { afterIdleMinutes: idle.afterIdleMinutes, minContextTokens: idle.minContextTokens } : undefined);

describe("compaction configuration", () => {
  it("leaves an absent configuration native and takes the summarizer whole from the highest layer", () => {
    expect(resolveSummarizer(emptyConfig, CHAT)).toEqual({ mode: "native" });

    const config: LoadedConfig = {
      user: parsed({
        default: specified("user/default", { prompt: "user prompt", failurePolicy: "fail" }),
        models: { "chat/model": specified("user/model", { prompt: "user model prompt" }) },
      }),
      project: parsed({
        default: specified("project/default", { prompt: "project prompt" }),
        models: { "chat/model": sameModel({ prompt: "project model prompt" }) },
      }),
    };
    expect(resolveSummarizer(config, CHAT)).toEqual({ mode: "same-model", prompt: "project model prompt" });
  });

  it("lets a higher-priority model summarizer override a lower-priority native default", () => {
    const config: LoadedConfig = {
      user: parsed({ default: { summarizer: { mode: "native" } } }),
      project: parsed({ models: { "chat/model": sameModel({ prompt: "project replacement" }) } }),
    };
    expect(resolveSummarizer(config, CHAT)).toEqual({ mode: "same-model", prompt: "project replacement" });
  });

  it("gives a named session profile priority over every other layer, the project's over the user's", () => {
    const config: LoadedConfig = {
      user: parsed({ default: specified("user/default", { prompt: "base" }), profiles: { fast: specified("user/fast") } }),
      project: parsed({ profiles: { fast: sameModel({ prompt: "fast prompt" }) } }),
    };
    expect(resolveSummarizer(config, CHAT, { profile: "fast" })).toEqual({ mode: "same-model", prompt: "fast prompt" });
    expect(hasProfile(config, "fast")).toBe(true);
    expect(hasProfile(config, "native")).toBe(false);
  });

  it("rejects the removed pipeline key as an unknown field in default, model and profile entries", () => {
    expect(refusals('{"version":2,"default":{"pipeline":{}}}')).toContain('fixture.default has unknown field "pipeline"');
    expect(refusals('{"version":2,"models":{"p/m":{"pipeline":{}}}}')).toContain('fixture.models.p/m has unknown field "pipeline"');
    expect(refusals('{"version":2,"profiles":{"typed":{"pipeline":{"routes":{}}}}}')).toContain('fixture.profiles.typed has unknown field "pipeline"');
  });

  it("restores inheritance after a branch-local reset entry", () => {
    const entries = [
      { type: "custom" as const, customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: "fast" } },
      { type: "custom" as const, customType: SESSION_PROFILE_ENTRY, data: { version: 1, profile: null } },
    ];
    expect(getSessionProfile(entries)).toBeUndefined();
    expect(getSessionProfile(entries.slice(0, 1))).toBe("fast");
  });

  it("refuses a malformed session profile entry instead of falling back to another profile, and skips entries that are not its own", () => {
    const entry = (data: unknown) => ({ type: "custom" as const, customType: SESSION_PROFILE_ENTRY, data });
    const older = entry({ version: 1, profile: "fast" });
    const unreadable = `Invalid ${SESSION_PROFILE_ENTRY} session entry`;
    const badName = `Invalid ${SESSION_PROFILE_ENTRY} profile name`;
    expect(() => getSessionProfile([older, entry(undefined)])).toThrow(unreadable);
    expect(() => getSessionProfile([older, entry({ version: 2, profile: "fast" })])).toThrow(unreadable);
    expect(() => getSessionProfile([older, entry({ version: 1, profile: 9 })])).toThrow(badName);
    expect(() => getSessionProfile([older, entry({ version: 1, profile: "  " })])).toThrow(badName);
    expect(getSessionProfile([older, { type: "message" }, { type: "custom", customType: "someone-else", data: 1 }])).toBe("fast");
    expect(getSessionProfile([])).toBeUndefined();
  });

  it("rejects malformed, unknown, and unsupported fields instead of silently using Pi defaults", () => {
    expect(refusals("{bad json")).toEqual(["fixture is not valid JSON (line 1, column 2)"]);
    expect(refusals('{"version":2,"future":true}')).toEqual(['fixture has unknown field "future"']);
    expect(refusals({ default: sameModel({ prompt: "Sum {{history}}" }) })).toEqual([
      "fixture.default.summarizer.prompt must be a non-empty string whose placeholders are only {{conversation}}, {{previousSummary}}, {{turnPrefix}} or {{customInstructions}}",
    ]);
    expect(parsed({ default: sameModel({ prompt: "Sum {{conversation}} {{turnPrefix}}" }) }).default?.summarizer).toEqual({
      mode: "same-model",
      prompt: "Sum {{conversation}} {{turnPrefix}}",
    });
    expect(refusals({ default: specified("missing-slash") })).toEqual(["fixture.default.summarizer.models.0 must be an exact provider/modelId string"]);
    expect(refusals({ default: { summarizer: { mode: "custom" } } })).toEqual([
      'fixture.default.summarizer must be an object whose "mode" is one of "native", "same-model", "specified"',
    ]);
    expect(refusals({ models: { "provider/": {} } })).toEqual(["fixture.models.provider/ must be an exact provider/modelId key"]);
    expect(refusals({ profiles: { native: {} } })).toEqual([
      "fixture.profiles.native must be a profile name of letters, digits, dot, underscore and hyphen, other than native or reset",
    ]);
  });

  it("reports only the line and column of invalid JSON, never text quoted from the file", () => {
    expect(refusals('{\n  "default": oops-SECRET\n}')).toEqual([expect.stringMatching(/^fixture is not valid JSON( \(line 2, column \d+\))?$/)]);
    expect(refusals('{\n  "default": {')).toEqual(["fixture is not valid JSON (line 2, column 15)"]);
  });

  it("accepts every Pi thinking level, and a summarizer carries its own thinking level rather than inheriting one", () => {
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      expect(parsed({ default: specified("p/m", { thinkingLevel: level }) }).default?.summarizer).toEqual({ mode: "specified", models: ["p/m"], thinkingLevel: level });
    }

    const config: LoadedConfig = {
      user: parsed({
        default: sameModel({ thinkingLevel: "low" }),
        models: { "chat/model": sameModel({ thinkingLevel: "high" }) },
      }),
      project: parsed({
        default: specified("project/default"),
        models: { "chat/model": {} },
      }),
    };
    expect(resolveSummarizer(config, CHAT)).toEqual({ mode: "same-model", thinkingLevel: "high" });
    expect(resolveSummarizer(config, OTHER)).toEqual({ mode: "specified", models: ["project/default"] });
  });

  it("rejects invalid, unknown, and mistyped thinking levels instead of ignoring them", () => {
    const levels = 'thinkingLevel must be one of "off", "minimal", "low", "medium", "high", "xhigh", "max"';
    for (const thinkingLevel of ["ultra", "HIGH", 2]) {
      expect(refusals({ default: sameModel({ thinkingLevel }) })).toEqual([`fixture.default.summarizer.${levels}`]);
    }
  });

  it("rejects a broken user file without an unhandled rejection while the project trust check runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "psc-config-"));
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      await mkdir(agentDir, { recursive: true });
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(join(agentDir, "pi-controlled-compactor.json"), "{ broken", "utf8");
      await writeFile(join(cwd, ".pi", "settings.json"), "{}", "utf8");
      for (let attempt = 0; attempt < 25; attempt++) {
        await expect(loadConfig(agentDir, cwd, true)).rejects.toThrow("is not valid JSON");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports what the system said when a file or the project's trust companion cannot be read, and the first five problems of a bad one", async () => {
    const root = await mkdtemp(join(tmpdir(), "psc-config-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      await mkdir(join(agentDir, "pi-controlled-compactor.json"), { recursive: true });
      await mkdir(cwd, { recursive: true });
      await expect(loadConfig(agentDir, cwd, false)).rejects.toThrow("EISDIR");

      await rm(join(agentDir, "pi-controlled-compactor.json"), { recursive: true });
      await writeFile(join(cwd, ".pi"), "not a directory", "utf8");
      await expect(loadConfig(agentDir, cwd, true)).rejects.toThrow("ENOTDIR");

      const unknown = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`extra${index}`, index]));
      await writeFile(join(agentDir, "pi-controlled-compactor.json"), JSON.stringify({ version: 2, ...unknown }), "utf8");
      await expect(loadConfig(agentDir, cwd, false)).rejects.toThrow(/has unknown field "extra4" \(and 1 more\)$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves idle compaction per field across session, model and default layers", () => {
    const user = parsed({
      default: { idle: { afterIdleMinutes: 45 } },
      models: {
        "openai-codex/gpt-6-astra": { ...specified("google/gemini-3.8-flash"), idle: { minContextTokens: 200000 } },
        "openai-codex/gpt-6-sol": { idle: { enabled: false } },
      },
      profiles: { quiet: { idle: { enabled: false } }, eager: { idle: { enabled: true, afterIdleMinutes: 5 } } },
    });
    const project = parsed({ models: { "openai-codex/gpt-6-astra": { idle: { afterIdleMinutes: 20 } } } });
    const config: LoadedConfig = { user, project };
    const astra: ModelRef = { provider: "openai-codex", modelId: "gpt-6-astra" };
    const sol: ModelRef = { provider: "openai-codex", modelId: "gpt-6-sol" };
    // project model > user model > user default, one field at a time.
    expect(policy(resolveIdle(config, astra))).toEqual({ afterIdleMinutes: 20, minContextTokens: 200000 });
    expect(policy(resolveIdle(config, { provider: "other", modelId: "model" }))).toEqual({ afterIdleMinutes: 45, minContextTokens: 50000 });
    // enabled:false wins over the default below it.
    expect(policy(resolveIdle(config, sol))).toBeUndefined();
    // Session profiles sit on top: off for this session, or re-enabled over a model's false.
    expect(policy(resolveIdle(config, astra, { profile: "quiet" }))).toBeUndefined();
    expect(policy(resolveIdle(config, sol, { profile: "eager" }))).toEqual({ afterIdleMinutes: 5, minContextTokens: 50000 });
  });

  it("keeps compaction native for a layer that only configures idle compaction", () => {
    const user = parsed({
      default: { idle: { afterIdleMinutes: 45 } },
      models: { "chat/model": { ...specified("google/summarizer"), idle: { minContextTokens: 200000 } } },
    });
    const config: LoadedConfig = { user, project: EMPTY_CONFIG };
    expect(resolveSummarizer(config, { provider: "other", modelId: "model" })).toEqual({ mode: "native" });
    expect(resolveSummarizer(config, CHAT)).toEqual({ mode: "specified", models: ["google/summarizer"] });
  });

  it("treats idle compaction as off until configured, defaults its fields, and ignores the summarizer mode", () => {
    expect(policy(resolveIdle(emptyConfig, { provider: "a", modelId: "b" }))).toBeUndefined();
    const user = parsed({
      default: { idle: {} },
      models: {
        "a/native": { summarizer: { mode: "native" } },
        "a/native-idle": { summarizer: { mode: "native" }, idle: { afterIdleMinutes: 30 } },
      },
      profiles: { on: { idle: { minContextTokens: 1000 } } },
    });
    const config: LoadedConfig = { user, project: EMPTY_CONFIG };
    expect(policy(resolveIdle(config, { provider: "a", modelId: "b" }))).toEqual({ afterIdleMinutes: 60, minContextTokens: 50000 });
    // A native summarizer layer is not a reason to stop idle compaction from a lower layer...
    expect(policy(resolveIdle(config, { provider: "a", modelId: "native" }))).toEqual({ afterIdleMinutes: 60, minContextTokens: 50000 });
    // ...and a layer that sets idle fields next to it still applies them.
    expect(policy(resolveIdle(config, { provider: "a", modelId: "native-idle" }))).toEqual({ afterIdleMinutes: 30, minContextTokens: 50000 });
    expect(policy(resolveIdle(config, { provider: "a", modelId: "native" }, { profile: "on" }))).toEqual({ afterIdleMinutes: 60, minContextTokens: 1000 });
  });

  it("rejects invalid idle compaction settings", () => {
    for (const idle of [true, null, { enabled: "yes" }, { afterIdleMinutes: 0 }, { afterIdleMinutes: 2000 }, { afterIdleMinutes: "5" }, { afterIdleMinutes: 5, minContextTokens: 0 }, { afterIdleMinutes: 5, extra: 1 }]) {
      const messages = refusals({ default: { idle } });
      expect(messages.length, JSON.stringify(idle)).toBeGreaterThan(0);
      expect(messages.every((message) => message.startsWith("fixture.default.idle")), JSON.stringify(idle)).toBe(true);
    }
  });
});
