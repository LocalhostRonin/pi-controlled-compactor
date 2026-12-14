/**
 * The checks of the v2 config schema, shared by the vitest suite and the node runner so that both measure the same
 * three modules: what a file is accepted as, what a bad file is reported as, which setting wins when the same one is set
 * in several places, and the properties that must hold for every config.
 */

import assert from "node:assert/strict";
import * as fc from "fast-check";
import { Value } from "typebox/value";
import { checkConfig, CONFIG_SHAPE_CHANGED, parseConfig } from "../src/core/config-parse.ts";
import type { ConfigIssue, ConfigScope } from "../src/core/config-parse.ts";
import { describeIdleSource, EMPTY_CONFIG, hasProfile, layersFor, resolveIdle, resolveSettings, resolveSummarizer } from "../src/core/config-resolve.ts";
import type { LoadedConfig, ModelRef } from "../src/core/config-resolve.ts";
import * as schemaModule from "../src/core/config-schema.ts";
import {
  ConfigFileSchema,
  DEFAULT_SETTINGS,
  ProjectConfigFileSchema,
  ResolvedSettingsSchema,
  THINKING_LEVELS,
} from "../src/core/config-schema.ts";
import type { ConfigFile, ConfigLayer, ProjectConfigFile, ResolvedSettings, Summarizer } from "../src/core/config-schema.ts";
import type { ContextWindow } from "../src/core/context-window.ts";
import { readContextWindow } from "../src/pi/model-window.ts";

export interface Check {
  name: string;
  run(): void;
}

const SOURCE = "agent/pi-controlled-compactor.json";
const MODE_MESSAGE = 'must be an object whose "mode" is one of "native", "same-model", "specified"';
const LEVELS = '"off", "minimal", "low", "medium", "high", "xhigh", "max"';
const PLACEHOLDERS = "{{conversation}}, {{previousSummary}}, {{turnPrefix}} or {{customInstructions}}";
const NOTICE_PLACEHOLDERS = "{{maxTurns}} or {{memoryDir}}";
const MODEL_PHRASE = "an exact provider/modelId string";
const NON_EMPTY = "a non-empty string";

const SESSION_ID = "0194d2a0-7c1e-7b3a-9f10-5d2c8e1a4b60";

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId });

function win(tokens: number): ContextWindow {
  const reading = readContextWindow({ contextWindow: tokens });
  if (reading.kind === "unknown") throw new Error(`${tokens} is not a context window`);
  return reading.window;
}

const FULL_FILE = {
  version: 2,
  memoryDir: ".pi-memory",
  default: {
    summarizer: {
      mode: "specified",
      models: ["acme/summarizer", "backup/summarizer"],
      summaryRetries: 2,
      thinkingLevel: "high",
      prompt: "Summarize {{conversation}} given {{previousSummary}} and {{turnPrefix}}; focus: {{customInstructions}}",
      failurePolicy: "fail",
    },
    limits: { hard: 400_000, softGap: 30_000, endOfTurn: 210_000 },
    due: { maxTurns: 3, notice: "Save to {{memoryDir}} within {{maxTurns}} turns, then call compact_now." },
    compactNow: { minContext: 20_000 },
    idle: { enabled: true, afterIdleMinutes: 55, minContextTokens: 50_000 },
  },
  providers: { acme: { idle: { afterIdleMinutes: 55 } } },
  models: {
    "acme/chat-large": { limits: { hard: 400_000, endOfTurn: 210_000 } },
    "router/vendor/chat-small": { limits: { endOfTurn: 0 } },
  },
  profiles: {
    focused: { summarizer: { mode: "same-model", thinkingLevel: "low" } },
    "v1.2_x-y": { summarizer: { mode: "native" } },
    bare: {},
  },
  sessions: {
    [SESSION_ID]: {
      label: "notes",
      memoryDir: "/work/memory",
      overrides: { limits: { hard: 100_000 } },
      replacedBy: "0194d2a1-0000-7000-8000-000000000000",
    },
  },
} satisfies ConfigFile;

const accepted = (value: unknown, scope: ConfigScope = "user"): ConfigFile => {
  const result = checkConfig(value, SOURCE, scope);
  if (!result.ok) assert.fail(`expected ${JSON.stringify(value)} to be accepted: ${result.errors.map((issue) => issue.message).join("; ")}`);
  return result.value;
};

const issues = (value: unknown, scope: ConfigScope = "user"): readonly ConfigIssue[] => {
  const result = checkConfig(value, SOURCE, scope);
  if (result.ok) assert.fail(`expected ${JSON.stringify(value)} to be rejected`);
  return result.errors;
};

const messages = (value: unknown, scope: ConfigScope = "user"): string[] => issues(value, scope).map((issue) => issue.message).sort();

const withDefault = (layer: unknown) => ({ version: 2, default: layer });

const modelFile = (key: string, layer: unknown) => ({ version: 2, models: { [key]: layer } });

const loaded = (user: Partial<ConfigFile> = {}, project: Partial<ProjectConfigFile> = {}): LoadedConfig => ({
  user: { ...EMPTY_CONFIG, ...user },
  project: { ...EMPTY_CONFIG, ...project },
});

const checkList: Check[] = [];
const check = (name: string, run: () => void): void => {
  checkList.push({ name, run });
};

check("a complete v2 file is accepted unchanged, and so are an empty file and empty entries", () => {
  assert.deepEqual(accepted(FULL_FILE), FULL_FILE);
  assert.deepEqual(accepted({ version: 2 }), { version: 2 });
  assert.deepEqual(accepted({ version: 2, default: {}, providers: {}, models: {}, profiles: {}, sessions: {} }), {
    version: 2,
    default: {},
    providers: {},
    models: {},
    profiles: {},
    sessions: {},
  });
  assert.deepEqual(accepted(withDefault({ idle: {}, limits: {}, due: {}, compactNow: {} })), withDefault({ idle: {}, limits: {}, due: {}, compactNow: {} }));
  for (const level of THINKING_LEVELS) {
    assert.deepEqual(accepted(withDefault({ summarizer: { mode: "same-model", thinkingLevel: level } })), withDefault({ summarizer: { mode: "same-model", thinkingLevel: level } }));
  }
});

check("a project file is accepted without sessions, and parseConfig reads the same shape from text", () => {
  const { sessions: _sessions, ...project } = FULL_FILE;
  assert.deepEqual(accepted(project, "project"), project);
  const parsed = parseConfig(JSON.stringify(FULL_FILE), SOURCE, "user");
  assert.deepEqual(parsed, { ok: true, value: FULL_FILE });
  assert.equal(parseConfig(JSON.stringify(project), SOURCE, "project").ok, true);
});

check("a file that is not JSON is reported with the line and column where the text goes wrong", () => {
  const report = (text: string) => {
    const result = parseConfig(text, SOURCE, "user");
    if (result.ok) assert.fail("expected invalid JSON to be rejected");
    assert.equal(result.errors.length, 1);
    assert.deepEqual(result.errors[0].path, []);
    return result.errors[0].message;
  };
  assert.equal(report("{invalid"), `${SOURCE} is not valid JSON (line 1, column 2)`);
  assert.equal(report('{\n  "version": 2,\n  nope\n}'), `${SOURCE} is not valid JSON (line 3, column 3)`);
  assert.equal(report('{"version":'), `${SOURCE} is not valid JSON (line 1, column 12)`);
  assert.equal(report(""), `${SOURCE} is not valid JSON (line 1, column 1)`);
  assert.equal(report("nope"), `${SOURCE} is not valid JSON`);
  assert.doesNotMatch(report('{\n  "version": oops-SECRET\n}'), /SECRET/);
});

check("a value that is not an object, or has the wrong version, is refused at the top", () => {
  for (const value of [[], null, "text", 4]) assert.deepEqual(messages(value), [`${SOURCE} must be object`]);
  assert.deepEqual(messages({ version: 1 }), [`${SOURCE}.version must be 2`]);
  assert.deepEqual(messages({ version: "2" }), [`${SOURCE}.version must be 2`]);
});

check("a config v1 file is refused with a message that says the shape changed", () => {
  const v1 = {
    default: { model: "acme/summarizer", idleCompact: false },
    models: { "acme/chat-large": { mode: "native" } },
    profiles: { fast: { prompt: "p {{conversation}}" } },
  };
  const found = issues(v1);
  assert.deepEqual(found.map((issue) => issue.message).sort(), [
    `${SOURCE} has no "version" key: ${CONFIG_SHAPE_CHANGED}`,
    `${SOURCE} may have more errors than these; fix these first`,
    `${SOURCE}.default has unknown field "idleCompact"`,
    `${SOURCE}.default has unknown field "model"`,
    `${SOURCE}.models.acme/chat-large has unknown field "mode"`,
    `${SOURCE}.profiles.fast has unknown field "prompt"`,
  ].sort());
  assert.match(CONFIG_SHAPE_CHANGED, /changed the shape/);
  assert.deepEqual(messages({}), [`${SOURCE} has no "version" key: ${CONFIG_SHAPE_CHANGED}`]);
  assert.deepEqual(found.find((issue) => issue.message.includes('"model"'))?.path, ["default"]);
});

check("an unknown key at the top level, nested, and inside a sessions entry is an error naming its path", () => {
  const top = issues({ version: 2, extra: 1 });
  assert.deepEqual(top.map((issue) => [issue.path, issue.message]), [[[], `${SOURCE} has unknown field "extra"`]]);

  const nested = issues(withDefault({ limits: { hard: 1, bogus: true } }));
  assert.deepEqual(nested.map((issue) => [issue.path, issue.message]), [[["default", "limits"], `${SOURCE}.default.limits has unknown field "bogus"`]]);

  const entry = { label: "x", memoryDir: "m" };
  const inEntry = issues({ version: 2, sessions: { abc: { ...entry, extra: 1 } } });
  assert.deepEqual(inEntry.map((issue) => [issue.path, issue.message]), [[["sessions", "abc"], `${SOURCE}.sessions.abc has unknown field "extra"`]]);
  const inOverrides = issues({ version: 2, sessions: { abc: { ...entry, overrides: { nope: 1 } } } });
  assert.deepEqual(inOverrides.map((issue) => issue.message), [`${SOURCE}.sessions.abc.overrides has unknown field "nope"`]);

  const inModel = issues(modelFile("router/vendor/chat-small", { bogus: 1, other: 2 }));
  assert.deepEqual(inModel.map((issue) => [issue.path, issue.message]), [
    [["models", "router/vendor/chat-small"], `${SOURCE}.models.router/vendor/chat-small has unknown field "bogus"`],
    [["models", "router/vendor/chat-small"], `${SOURCE}.models.router/vendor/chat-small has unknown field "other"`],
  ]);
  assert.deepEqual(messages(withDefault({ idle: { every: 5 } })), [`${SOURCE}.default.idle has unknown field "every"`]);
});

check("sessions belong to the user file: a project file naming them is refused", () => {
  assert.deepEqual(issues({ version: 2, sessions: {} }, "project").map((issue) => [issue.path, issue.message]), [
    [[], `${SOURCE} has unknown field "sessions": sessions are kept in the user file only`],
  ]);
  assert.deepEqual(messages({ version: 2, other: 1 }, "project"), [`${SOURCE} has unknown field "other"`]);
});

check("a summarizer is a union on its mode: a mode cannot carry fields it does not use", () => {
  const same = { mode: "same-model" };
  assert.deepEqual(messages(withDefault({ summarizer: { ...same, models: ["acme/a"] } })), [`${SOURCE}.default.summarizer has unknown field "models"`]);
  assert.deepEqual(messages(withDefault({ summarizer: { mode: "native", prompt: "p {{conversation}}", thinkingLevel: "low" } })), [
    `${SOURCE}.default.summarizer has unknown field "prompt"`,
    `${SOURCE}.default.summarizer has unknown field "thinkingLevel"`,
  ]);
  assert.deepEqual(messages(withDefault({ summarizer: { mode: "specified" } })), [`${SOURCE}.default.summarizer must have required properties models`]);
  assert.deepEqual(messages(withDefault({ summarizer: { mode: "specified", models: [] } })), [`${SOURCE}.default.summarizer.models must not have fewer than 1 items`]);
  assert.deepEqual(messages(withDefault({ summarizer: { mode: "specified", models: ["acme/a", "acme/a"] } })), [`${SOURCE}.default.summarizer.models must not have duplicate items`]);
  assert.deepEqual(messages(withDefault({ summarizer: { mode: "specified", models: ["nomodel"], bogus: 1 } })), [
    `${SOURCE}.default.summarizer has unknown field "bogus"`,
    `${SOURCE}.default.summarizer.models.0 must be ${MODEL_PHRASE}`,
  ]);
  for (const summarizer of [{ mode: "nope" }, {}, "text", [], null, { mode: 3 }]) {
    assert.deepEqual(messages(withDefault({ summarizer })), [`${SOURCE}.default.summarizer ${MODE_MESSAGE}`]);
  }
  assert.deepEqual(messages(modelFile("a/b", { summarizer: { mode: "nope" } })), [`${SOURCE}.models.a/b.summarizer ${MODE_MESSAGE}`]);
});

check("two bad summarizers in one file are each described by their own mode", () => {
  const file = {
    version: 2,
    default: { summarizer: { mode: "same-model", models: ["a/b"] } },
    models: { "acme/one": { summarizer: { mode: "specified", models: ["bad"] } }, "acme/two": { summarizer: { mode: "nope" } } },
  };
  assert.deepEqual(messages(file), [
    `${SOURCE}.default.summarizer has unknown field "models"`,
    `${SOURCE}.models.acme/one.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.models.acme/two.summarizer ${MODE_MESSAGE}`,
  ]);
});

check("a bad summarizer is found in every kind of layer, and the other errors of the file are still listed", () => {
  const bad = { mode: "specified", models: ["nomodel"] };
  const file = {
    version: 2,
    default: { summarizer: bad },
    providers: { acme: { summarizer: bad } },
    models: { "acme/chat": { summarizer: bad } },
    profiles: { focused: { summarizer: bad } },
    sessions: { s1: { label: "l", memoryDir: "d", overrides: { summarizer: bad } } },
  };
  assert.deepEqual(messages(file), [
    `${SOURCE}.default.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.models.acme/chat.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.profiles.focused.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.providers.acme.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.sessions.s1.overrides.summarizer.models.0 must be ${MODEL_PHRASE}`,
  ]);
  assert.deepEqual(messages({ version: 2, memoryDir: " ", default: { summarizer: { mode: "nope" } } }), [
    `${SOURCE}.default.summarizer ${MODE_MESSAGE}`,
    `${SOURCE}.memoryDir must be ${NON_EMPTY}`,
  ]);
  assert.deepEqual(messages({ version: 2, default: [], providers: 4, sessions: { s1: 4 } }), [
    `${SOURCE}.default must be object`,
    `${SOURCE}.providers must be object`,
    `${SOURCE}.sessions.s1 must be object`,
  ]);
  assert.deepEqual(messages([]), [`${SOURCE} must be object`]);
});

check("each bad field is refused with its path and what it may hold", () => {
  const summarizer = (fields: object) => withDefault({ summarizer: { mode: "same-model", ...fields } });
  const at = `${SOURCE}.default`;
  const cases: Array<[unknown, string]> = [
    [summarizer({ thinkingLevel: "ultra" }), `${at}.summarizer.thinkingLevel must be one of ${LEVELS}`],
    [summarizer({ thinkingLevel: 2 }), `${at}.summarizer.thinkingLevel must be one of ${LEVELS}`],
    [summarizer({ prompt: "keep {{history}}" }), `${at}.summarizer.prompt must be ${NON_EMPTY} whose placeholders are only ${PLACEHOLDERS}`],
    [summarizer({ prompt: "   " }), `${at}.summarizer.prompt must be ${NON_EMPTY} whose placeholders are only ${PLACEHOLDERS}`],
    [summarizer({ prompt: 3 }), `${at}.summarizer.prompt must be string`],
    [summarizer({ summaryRetries: -1 }), `${at}.summarizer.summaryRetries must be >= 0`],
    [summarizer({ summaryRetries: 1.5 }), `${at}.summarizer.summaryRetries must be integer`],
    [summarizer({ failurePolicy: "retry" }), `${at}.summarizer.failurePolicy must be one of "fail", "native"`],
    [withDefault({ idle: false }), `${at}.idle must be object`],
    [withDefault({ idle: { enabled: "yes" } }), `${at}.idle.enabled must be boolean`],
    [withDefault({ idle: { afterIdleMinutes: 0 } }), `${at}.idle.afterIdleMinutes must be >= 1`],
    [withDefault({ idle: { afterIdleMinutes: 1441 } }), `${at}.idle.afterIdleMinutes must be <= 1440`],
    [withDefault({ idle: { afterIdleMinutes: "60" } }), `${at}.idle.afterIdleMinutes must be number`],
    [withDefault({ idle: { minContextTokens: 0 } }), `${at}.idle.minContextTokens must be >= 1`],
    [withDefault({ idle: { minContextTokens: 1.5 } }), `${at}.idle.minContextTokens must be integer`],
    [withDefault({ limits: { hard: 0 } }), `${at}.limits.hard must be >= 1`],
    [withDefault({ limits: { softGap: -5 } }), `${at}.limits.softGap must be >= 1`],
    [withDefault({ limits: { endOfTurn: -1 } }), `${at}.limits.endOfTurn must be >= 0`],
    [withDefault({ due: { maxTurns: 0 } }), `${at}.due.maxTurns must be >= 1`],
    [withDefault({ due: { notice: "see {{conversation}}" } }), `${at}.due.notice must be ${NON_EMPTY} whose placeholders are only ${NOTICE_PLACEHOLDERS}`],
    [withDefault({ due: { notice: " " } }), `${at}.due.notice must be ${NON_EMPTY} whose placeholders are only ${NOTICE_PLACEHOLDERS}`],
    [withDefault({ compactNow: { minContext: 0 } }), `${at}.compactNow.minContext must be >= 1`],
    [{ version: 2, memoryDir: "  " }, `${SOURCE}.memoryDir must be ${NON_EMPTY}`],
    [{ version: 2, memoryDir: 4 }, `${SOURCE}.memoryDir must be string`],
    [withDefault([]), `${at} must be object`],
  ];
  for (const [value, message] of cases) assert.deepEqual(messages(value), [message], message);
});

check("a session entry needs a label and a memory directory", () => {
  const sessions = (entry: unknown) => ({ version: 2, sessions: { abc: entry } });
  assert.deepEqual(messages(sessions({})), [`${SOURCE}.sessions.abc must have required properties label, memoryDir`]);
  assert.deepEqual(messages(sessions({ label: " ", memoryDir: "m" })), [`${SOURCE}.sessions.abc.label must be ${NON_EMPTY}`]);
  assert.deepEqual(messages(sessions({ label: "x", memoryDir: "" })), [`${SOURCE}.sessions.abc.memoryDir must be ${NON_EMPTY}`]);
  assert.deepEqual(messages(sessions({ label: "x", memoryDir: "m", replacedBy: 4 })), [`${SOURCE}.sessions.abc.replacedBy must be string`]);
  assert.deepEqual(messages(sessions({ label: "x", memoryDir: "m", overrides: { limits: { hard: 0 } } })), [`${SOURCE}.sessions.abc.overrides.limits.hard must be >= 1`]);
});

check("a session that replaced another names it by a session id, and the id has the shape of a session id", () => {
  const sessions = (replacedBy: unknown) => ({ version: 2, sessions: { abc: { label: "x", memoryDir: "m", replacedBy } } });
  const phrase = "a pi session id of letters, digits, dot, underscore and hyphen";
  for (const bad of ["", " ", "a b", "a/b", "-x", ".x"]) assert.deepEqual(messages(sessions(bad)), [`${SOURCE}.sessions.abc.replacedBy must be ${phrase}`], JSON.stringify(bad));
  for (const good of [SESSION_ID, "s2", "a.b_c-d"]) assert.deepEqual(accepted(sessions(good)), sessions(good), good);
});

check("a session's memory directory has one source: no layer, profile or override may set it", () => {
  const entry = { label: "x", memoryDir: "m" };
  assert.deepEqual(issues({ version: 2, sessions: { abc: { ...entry, overrides: { memoryDir: "o" } } } }).map((issue) => [issue.path, issue.message]), [
    [["sessions", "abc", "overrides"], `${SOURCE}.sessions.abc.overrides has unknown field "memoryDir"`],
  ]);
  const layers = [withDefault, (layer: unknown) => ({ version: 2, providers: { acme: layer } }), (layer: unknown) => modelFile("acme/chat", layer), (layer: unknown) => ({ version: 2, profiles: { focused: layer } })];
  const where = [".default", ".providers.acme", ".models.acme/chat", ".profiles.focused"];
  layers.forEach((build, index) => {
    assert.deepEqual(messages(build({ memoryDir: "o" })), [`${SOURCE}${where[index]} has unknown field "memoryDir"`]);
  });
  assert.deepEqual(accepted({ version: 2, memoryDir: "shared/notes" }), { version: 2, memoryDir: "shared/notes" });
  assert.deepEqual(accepted({ version: 2, memoryDir: "shared/notes" }, "project"), { version: 2, memoryDir: "shared/notes" });
});

check("the maps refuse a bad key with the key in the message, and a bad entry by its own path", () => {
  const keyed = (map: string, key: string) => ({ version: 2, [map]: { [key]: {} } });
  assert.deepEqual(messages(keyed("models", "chatmodel")), [`${SOURCE}.models.chatmodel must be an exact provider/modelId key`]);
  assert.deepEqual(messages(keyed("models", "chat/")), [`${SOURCE}.models.chat/ must be an exact provider/modelId key`]);
  assert.deepEqual(messages(keyed("models", " acme/chat")), [`${SOURCE}.models. acme/chat must be an exact provider/modelId key`]);
  assert.deepEqual(messages(keyed("providers", "a/b")), [`${SOURCE}.providers.a/b must be a provider id without a slash or space`]);
  for (const name of ["native", "reset", "has space", "-leading", ".dot", "slash/name", ""]) {
    assert.deepEqual(messages(keyed("profiles", name)), [`${SOURCE}.profiles.${name} must be a profile name of letters, digits, dot, underscore and hyphen, other than native or reset`]);
  }
  assert.deepEqual(messages(keyed("sessions", " x")), [`${SOURCE}.sessions. x must be a pi session id of letters, digits, dot, underscore and hyphen`]);
  assert.deepEqual(issues(keyed("models", "chatmodel")).map((issue) => issue.path), [["models", "chatmodel"]]);
  assert.deepEqual(messages({ version: 2, profiles: { fast: 4 } }), [`${SOURCE}.profiles.fast must be object`]);
  assert.deepEqual(messages({ version: 2, models: [] }), [`${SOURCE}.models must be object`]);
});

check("an error is reported at the node it belongs to, whatever the keys look like", () => {
  const where = (value: unknown) => issues(value).map((issue) => [issue.path, issue.message]);
  assert.deepEqual(where({ version: 2, models: { "p/m": { limits: { bad: 1 } }, "p/m/limits": {} } }), [
    [["models", "p/m", "limits"], `${SOURCE}.models.p/m.limits has unknown field "bad"`],
  ]);
  assert.deepEqual(where({ version: 2, models: { "p/m": { limits: 4 }, "p/m/limits": 4 } }), [
    [["models", "p/m", "limits"], `${SOURCE}.models.p/m.limits must be object`],
    [["models", "p/m/limits"], `${SOURCE}.models.p/m/limits must be object`],
  ]);
  assert.deepEqual(where({ version: 2, models: { "a/b": { limits: { hard: "x" } }, "a/b/limits": { limits: { hard: 0 } }, "a/b/limits/hard": {} } }), [
    [["models", "a/b", "limits", "hard"], `${SOURCE}.models.a/b.limits.hard must be integer`],
    [["models", "a/b/limits", "limits", "hard"], `${SOURCE}.models.a/b/limits.limits.hard must be >= 1`],
  ]);
  assert.deepEqual(where({ version: 2, "a/b": 1, models: { "x/y/z": { "q/r": 1 } } }), [
    [[], `${SOURCE} has unknown field "a/b"`],
    [["models", "x/y/z"], `${SOURCE}.models.x/y/z has unknown field "q/r"`],
  ]);
  assert.deepEqual(where({ version: 2, models: { "p/m": {}, "p": {} } }), [[["models", "p"], `${SOURCE}.models.p must be an exact provider/modelId key`]]);
});

check("every unknown key is named, however many there are, and a refusal never lists nothing", () => {
  const extra = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, index]));
  const named = (count: number) => Array.from({ length: count }, (_, index) => `${SOURCE} has unknown field "k${index}"`);
  const more = `${SOURCE} may have more errors than these; fix these first`;
  assert.deepEqual(messages({ version: 2, ...extra(1) }), named(1));
  assert.deepEqual(messages({ version: 2, ...extra(3) }), named(3));
  for (const count of [7, 8, 9, 12, 40]) {
    const found = messages({ version: 2, ...extra(count) });
    assert.deepEqual(found.filter((message) => message !== more), named(count).sort(), `${count} unknown keys`);
  }
  const withSummarizer = messages({ version: 2, default: { summarizer: { mode: "nope" } }, ...extra(12) });
  assert.deepEqual(withSummarizer.filter((message) => message !== more), [`${SOURCE}.default.summarizer ${MODE_MESSAGE}`, ...named(12)].sort());
  const inModel = messages(modelFile("acme/chat", extra(10)));
  assert.equal(inModel.filter((message) => message.includes("has unknown field")).length, 10);
  const inSummarizer = messages(withDefault({ summarizer: { mode: "native", ...extra(11) } }));
  assert.equal(inSummarizer.filter((message) => message.startsWith(`${SOURCE}.default.summarizer has unknown field`)).length, 11);
  assert.ok(messages({ version: 2, ...extra(8), memoryDir: 1 }).includes(more));
});

check("when typebox stops listing errors, the refusal says there may be more", () => {
  const more = `${SOURCE} may have more errors than these; fix these first`;
  const badModels = (count: number) => ({
    version: 2,
    models: Object.fromEntries(Array.from({ length: count }, (_, index) => [`acme/m${index}`, { limits: { hard: 0 } }])),
  });
  assert.deepEqual(messages(badModels(2)), [`${SOURCE}.models.acme/m0.limits.hard must be >= 1`, `${SOURCE}.models.acme/m1.limits.hard must be >= 1`]);
  const capped = issues(badModels(30));
  assert.equal(capped.at(-1)?.message, more);
  assert.deepEqual(capped.at(-1)?.path, []);
  assert.ok(capped.length >= 2 && capped.length < 30, String(capped.length));
  assert.equal(capped.filter((issue) => issue.message === more).length, 1);
  const summarizers = issues({ version: 2, default: { summarizer: { mode: "specified", models: Array.from({ length: 30 }, () => "bad") } } });
  assert.equal(summarizers.at(-1)?.message, more);
});

check("with nothing configured every setting is the shipped default, scaled to the model's window", () => {
  const resolved = resolveSettings(loaded(), ref("acme", "chat-large"), win(200_000));
  assert.deepEqual(resolved, {
    summarizer: { mode: "native" },
    limits: { hard: 160_000, softGap: 30_000, endOfTurn: 0 },
    due: { maxTurns: 3, notice: DEFAULT_SETTINGS.due.notice },
    compactNow: { minContext: 40_000 },
    idle: { enabled: false, afterIdleMinutes: 60, minContextTokens: 50_000 },
    memoryDir: ".pi-memory",
  });
  assert.equal(Value.Check(ResolvedSettingsSchema, resolved), true);
  const tiny = resolveSettings(loaded(), ref("acme", "chat-large"), win(1));
  assert.deepEqual([tiny.limits.hard, tiny.compactNow.minContext], [1, 1]);
  const small = resolveSettings(loaded(), ref("acme", "chat-large"), win(3));
  assert.deepEqual([small.limits.hard, small.compactNow.minContext], [2, 1]);
  assert.deepEqual(resolveSettings(loaded(), ref("acme", "chat-large"), win(1_000_000)).limits.hard, 800_000);
});

check("a window that readContextWindow did not make is refused when the default limits need it", () => {
  const forged = 200_000 as unknown as ContextWindow;
  assert.throws(() => resolveSettings(loaded(), ref("acme", "chat-large"), forged), TypeError);
});

check("the model beats the provider and the provider beats the default, field by field", () => {
  const config = loaded({
    default: { limits: { hard: 100, softGap: 10, endOfTurn: 1 }, compactNow: { minContext: 11 }, due: { maxTurns: 5 } },
    providers: { acme: { limits: { hard: 200, softGap: 20 }, compactNow: { minContext: 22 } } },
    models: { "acme/chat-large": { limits: { hard: 300 } } },
  });
  const resolved = resolveSettings(config, ref("acme", "chat-large"), win(1000));
  assert.deepEqual(resolved.limits, { hard: 300, softGap: 20, endOfTurn: 1 });
  assert.equal(resolved.compactNow.minContext, 22);
  assert.equal(resolved.due.maxTurns, 5);
  const otherModel = resolveSettings(config, ref("acme", "chat-small"), win(1000));
  assert.deepEqual(otherModel.limits, { hard: 200, softGap: 20, endOfTurn: 1 });
  const otherProvider = resolveSettings(config, ref("other", "chat-large"), win(1000));
  assert.deepEqual([otherProvider.limits.hard, otherProvider.compactNow.minContext], [100, 11]);
});

check("the project file beats the user file at the same level, and a model entry beats a default in the other file", () => {
  const config = loaded(
    { default: { due: { notice: "user default" }, limits: { hard: 1, softGap: 2 } }, models: { "a/m": { limits: { hard: 3 } } } },
    { default: { due: { notice: "project default" }, limits: { hard: 4, softGap: 5 } }, models: { "a/m": { limits: { softGap: 6 } } } },
  );
  const resolved = resolveSettings(config, ref("a", "m"), win(100));
  assert.equal(resolved.due.notice, "project default");
  assert.deepEqual(resolved.limits, { hard: 3, softGap: 6, endOfTurn: 0 });
  assert.deepEqual(resolveSettings(config, ref("a", "z"), win(100)).limits, { hard: 4, softGap: 5, endOfTurn: 0 });
});

check("the summarizer is taken whole from the most specific layer that sets it", () => {
  const specified: Summarizer = { mode: "specified", models: ["acme/a", "acme/b"], prompt: "p {{conversation}}", summaryRetries: 4 };
  const config = loaded({ default: { summarizer: specified }, providers: { acme: { summarizer: { mode: "same-model", thinkingLevel: "low" } } } });
  assert.deepEqual(resolveSettings(config, ref("acme", "m"), win(100)).summarizer, { mode: "same-model", thinkingLevel: "low" });
  assert.deepEqual(resolveSettings(config, ref("other", "m"), win(100)).summarizer, specified);
  const native = loaded({ default: { summarizer: specified }, models: { "acme/m": { summarizer: { mode: "native" } } } });
  assert.deepEqual(resolveSettings(native, ref("acme", "m"), win(100)).summarizer, { mode: "native" });
});

check("idle settings merge per field, and idle is on once any layer configures it unless a layer says otherwise", () => {
  const configured = loaded({ providers: { acme: { idle: { afterIdleMinutes: 5 } } } });
  assert.deepEqual(resolveSettings(configured, ref("acme", "m"), win(100)).idle, { enabled: true, afterIdleMinutes: 5, minContextTokens: 50_000 });
  assert.deepEqual(resolveSettings(configured, ref("other", "m"), win(100)).idle, { enabled: false, afterIdleMinutes: 60, minContextTokens: 50_000 });
  const off = loaded({ default: { idle: { enabled: false, minContextTokens: 9 } }, models: { "acme/m": { idle: { afterIdleMinutes: 5 } } } });
  assert.deepEqual(resolveSettings(off, ref("acme", "m"), win(100)).idle, { enabled: false, afterIdleMinutes: 5, minContextTokens: 9 });
  const reenabled = loaded({ default: { idle: { enabled: false } }, models: { "acme/m": { idle: { enabled: true } } } });
  assert.equal(resolveSettings(reenabled, ref("acme", "m"), win(100)).idle.enabled, true);
  assert.equal(resolveSettings(reenabled, ref("acme", "other"), win(100)).idle.enabled, false);
});

check("a session's own overrides sit above the model entries, and a named profile above everything, project over user", () => {
  const config = loaded(
    {
      models: { "a/m": { due: { notice: "model" } } },
      profiles: { focused: { due: { notice: "user profile" }, limits: { hard: 7 } } },
      sessions: { s1: { label: "one", memoryDir: "dir", overrides: { due: { notice: "session" }, limits: { hard: 8 } } } },
    },
    { profiles: { focused: { due: { notice: "project profile" } } } },
  );
  const pick = (selection: { sessionId?: string; profile?: string }) => {
    const resolved = resolveSettings(config, ref("a", "m"), win(100), selection);
    return [resolved.due.notice, resolved.limits.hard];
  };
  assert.deepEqual(pick({}), ["model", 80]);
  assert.deepEqual(pick({ sessionId: "s1" }), ["session", 8]);
  assert.deepEqual(pick({ sessionId: "unknown" }), ["model", 80]);
  assert.deepEqual(pick({ profile: "focused" }), ["project profile", 7]);
  assert.deepEqual(pick({ sessionId: "s1", profile: "focused" }), ["project profile", 7]);
  assert.deepEqual(pick({ profile: "gone" }), ["model", 80]);
});

check("a project file cannot carry sessions: the type refuses it, and a session entry in it would not be read", () => {
  // @ts-expect-error sessions are kept in the user file only, so the project file's type has no sessions
  const projectOnly = loaded({}, { sessions: { s1: { label: "one", memoryDir: "dir", overrides: { due: { notice: "from project" } } } } });
  const resolved = resolveSettings(projectOnly, ref("a", "m"), win(100), { sessionId: "s1" });
  assert.deepEqual([resolved.due.notice, resolved.memoryDir], [DEFAULT_SETTINGS.due.notice, ".pi-memory"]);
});

check("the memory directory is the enrolled session's own, else the project file's, else the user file's, else the shipped default", () => {
  const user = { memoryDir: "user dir", sessions: { s1: { label: "one", memoryDir: "session dir" } } };
  const pick = (config: LoadedConfig, selection: { sessionId?: string; profile?: string } = {}) => resolveSettings(config, ref("a", "m"), win(100), selection).memoryDir;
  assert.equal(pick(loaded(user, { memoryDir: "project dir" }), { sessionId: "s1" }), "session dir");
  assert.equal(pick(loaded(user, { memoryDir: "project dir" }), { sessionId: "unknown" }), "project dir");
  assert.equal(pick(loaded(user, { memoryDir: "project dir" })), "project dir");
  assert.equal(pick(loaded(user), { sessionId: "unknown" }), "user dir");
  assert.equal(pick(loaded(user), { profile: "focused" }), "user dir");
  assert.equal(pick(loaded({ sessions: user.sessions }), { sessionId: "s1" }), "session dir");
  assert.equal(pick(loaded({ sessions: user.sessions }), { sessionId: "other" }), ".pi-memory");
  assert.equal(pick(loaded()), ".pi-memory");
  assert.equal(pick(loaded(user, { memoryDir: "project dir" }), { sessionId: "s1", profile: "focused" }), "session dir");
});

check("layers are listed lowest first: defaults, providers, models, the session, then the named profile", () => {
  const note = (notice: string): ConfigLayer => ({ due: { notice } });
  const config = loaded(
    { default: note("ud"), providers: { a: note("up") }, models: { "a/m": note("um") }, profiles: { f: note("uf") }, sessions: { s: { label: "l", memoryDir: "d", overrides: note("us") } } },
    { default: note("pd"), providers: { a: note("pp") }, models: { "a/m": note("pm") }, profiles: { f: note("pf") } },
  );
  assert.deepEqual(layersFor(config, ref("a", "m"), { sessionId: "s", profile: "f" }).map((layer) => layer.due?.notice), ["ud", "pd", "up", "pp", "um", "pm", "us", "uf", "pf"]);
  assert.deepEqual(layersFor(config, ref("a", "m")).map((layer) => layer.due?.notice), ["ud", "pd", "up", "pp", "um", "pm"]);
  assert.deepEqual(layersFor(loaded(), ref("a", "m")), []);
});

check("the summarizer and the idle settings resolve without a window, and for no model only the default layers apply", () => {
  const specified: Summarizer = { mode: "specified", models: ["acme/a"] };
  const config = loaded(
    {
      default: { summarizer: specified, idle: { afterIdleMinutes: 5 } },
      models: { "a/m": { summarizer: { mode: "native" }, idle: { minContextTokens: 9 } } },
      profiles: { focused: { idle: { enabled: false } } },
      sessions: { s1: { label: "one", memoryDir: "dir", overrides: { summarizer: { mode: "same-model", thinkingLevel: "low" } } } },
    },
    { default: { idle: { minContextTokens: 7 } } },
  );
  const settings = resolveSettings(config, ref("a", "m"), win(100), { sessionId: "s1", profile: "focused" });
  assert.deepEqual(resolveSummarizer(config, ref("a", "m"), { sessionId: "s1", profile: "focused" }), settings.summarizer);
  assert.deepEqual(resolveIdle(config, ref("a", "m"), { sessionId: "s1", profile: "focused" }), settings.idle);
  assert.deepEqual(resolveSummarizer(config, ref("a", "m")), { mode: "native" });
  assert.deepEqual(resolveSummarizer(config, undefined), specified);
  assert.deepEqual(resolveSummarizer(config, undefined, { sessionId: "s1" }), { mode: "same-model", thinkingLevel: "low" });
  assert.deepEqual(resolveIdle(config, undefined), { enabled: true, afterIdleMinutes: 5, minContextTokens: 7 });
  assert.deepEqual(resolveIdle(config, undefined, { profile: "focused" }), { enabled: false, afterIdleMinutes: 5, minContextTokens: 7 });
  assert.deepEqual(resolveSummarizer(loaded(), undefined), { mode: "native" });
  assert.deepEqual(layersFor(config, undefined).length, 2);
});

check("a profile exists when either file names it, and the name of an Object member is not a profile", () => {
  const config = loaded({ profiles: { user: {} } }, { profiles: { project: {} } });
  assert.deepEqual(["user", "project", "gone", "native", "constructor", "__proto__"].map((name) => hasProfile(config, name)), [true, true, false, false, false, false]);
});

check("the source of an idle setting is the highest layer that sets it, and the user default and a summarizer never name one", () => {
  const on: ConfigLayer = { idle: { enabled: true } };
  const user = { default: on, providers: { a: on }, models: { "a/m": on }, profiles: { f: on }, sessions: { s: { label: "l", memoryDir: "d", overrides: on } } };
  const project = { default: on, providers: { a: on }, models: { "a/m": on }, profiles: { f: on } };
  const source = (config: LoadedConfig, model: ModelRef | undefined, selection = {}) => describeIdleSource(config, model, selection);
  const full = loaded(user, project);
  assert.equal(source(full, ref("a", "m"), { sessionId: "s", profile: "f" }), "session profile f");
  assert.equal(source(full, ref("a", "m"), { sessionId: "s" }), "session overrides");
  assert.equal(source(full, ref("a", "m")), "project models.a/m");
  assert.equal(source(loaded({ default: on }, { providers: { a: on } }), ref("a", "m")), "project providers.a");
  assert.equal(source(loaded(user, { default: on }), ref("a", "m")), "models.a/m");
  assert.equal(source(loaded({ default: on, providers: { a: on } }, { default: on }), ref("a", "m")), "providers.a");
  assert.equal(source(loaded({ default: on }, { default: on }), ref("a", "m")), "project default");
  assert.equal(source(loaded({ default: on }), ref("a", "m")), undefined);
  assert.equal(source(full, undefined), "project default");
  assert.equal(source(loaded({ default: { summarizer: { mode: "native" } } }), ref("a", "m")), undefined);
  assert.equal(source(loaded(), undefined), undefined);
});

check("a provider or model named like an Object member is not mistaken for an entry", () => {
  const config = loaded({ default: { due: { notice: "d" } } });
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(layersFor(config, ref(name, name), { sessionId: name, profile: name }).map((layer) => layer.due?.notice), ["d"]);
    assert.equal(resolveSettings(config, ref(name, name), win(100), { sessionId: name, profile: name }).memoryDir, ".pi-memory");
  }
  const parsed = parseConfig('{"version":2,"providers":{"__proto__":{"due":{"notice":"own"}}}}', SOURCE, "user");
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(layersFor({ user: parsed.value, project: EMPTY_CONFIG }, ref("__proto__", "m")).map((layer) => layer.due?.notice), ["own"]);
});

const word = fc.stringMatching(/^[a-z]{2,6}[0-9]$/);
const modelId = fc.array(word, { minLength: 1, maxLength: 2 }).map((parts) => parts.join("/"));
const tokens = fc.integer({ min: 1, max: 4_000_000 });
const windowSize = fc.integer({ min: 1, max: 10_000_000 });
const promptText = fc.constantFrom("Summarize {{conversation}}", "{{previousSummary}} then {{turnPrefix}} and {{customInstructions}}", "plain");
const noticeText = fc.constantFrom("Save to {{memoryDir}}", "{{maxTurns}} turns left", "plain notice");
const plain = { noNullPrototype: true };
const optional = { ...plain, requiredKeys: [] as never[] };
const summarizerOptions = {
  thinkingLevel: fc.constantFrom(...THINKING_LEVELS),
  prompt: promptText,
  summaryRetries: fc.nat(5),
  failurePolicy: fc.constantFrom("fail" as const, "native" as const),
};
const summarizerArb: fc.Arbitrary<Summarizer> = fc.oneof(
  fc.constant<Summarizer>({ mode: "native" }),
  fc.record({ mode: fc.constant("same-model" as const), ...summarizerOptions }, { ...plain, requiredKeys: ["mode"] }),
  fc.record(
    { mode: fc.constant("specified" as const), models: fc.uniqueArray(fc.tuple(word, modelId).map(([provider, id]) => `${provider}/${id}`), { minLength: 1, maxLength: 3 }), ...summarizerOptions },
    { ...plain, requiredKeys: ["mode", "models"] },
  ),
);
const layerArb: fc.Arbitrary<ConfigLayer> = fc.record(
  {
    summarizer: summarizerArb,
    limits: fc.record({ hard: tokens, softGap: tokens, endOfTurn: fc.nat(1_000_000) }, optional),
    due: fc.record({ maxTurns: fc.integer({ min: 1, max: 9 }), notice: noticeText }, optional),
    compactNow: fc.record({ minContext: tokens }, optional),
    idle: fc.record({ enabled: fc.boolean(), afterIdleMinutes: fc.integer({ min: 1, max: 1440 }), minContextTokens: tokens }, optional),
  },
  optional,
);
const maybeLayer = fc.option(layerArb, { nil: undefined });

interface Leaf {
  name: string;
  set(layer: ConfigLayer): unknown;
  resolved(settings: ResolvedSettings): unknown;
  fallback(window: number): unknown;
}

const LEAVES: readonly Leaf[] = [
  { name: "summarizer", set: (l) => l.summarizer, resolved: (r) => r.summarizer, fallback: () => ({ mode: "native" }) },
  { name: "limits.hard", set: (l) => l.limits?.hard, resolved: (r) => r.limits.hard, fallback: (w) => Math.max(1, Math.floor(0.8 * w)) },
  { name: "limits.softGap", set: (l) => l.limits?.softGap, resolved: (r) => r.limits.softGap, fallback: () => 30_000 },
  { name: "limits.endOfTurn", set: (l) => l.limits?.endOfTurn, resolved: (r) => r.limits.endOfTurn, fallback: () => 0 },
  { name: "due.maxTurns", set: (l) => l.due?.maxTurns, resolved: (r) => r.due.maxTurns, fallback: () => 3 },
  { name: "due.notice", set: (l) => l.due?.notice, resolved: (r) => r.due.notice, fallback: () => DEFAULT_SETTINGS.due.notice },
  { name: "compactNow.minContext", set: (l) => l.compactNow?.minContext, resolved: (r) => r.compactNow.minContext, fallback: (w) => Math.max(1, Math.floor(0.2 * w)) },
  { name: "idle.afterIdleMinutes", set: (l) => l.idle?.afterIdleMinutes, resolved: (r) => r.idle.afterIdleMinutes, fallback: () => 60 },
  { name: "idle.minContextTokens", set: (l) => l.idle?.minContextTokens, resolved: (r) => r.idle.minContextTokens, fallback: () => 50_000 },
];

const firstSet = (leaf: Leaf, highestFirst: ReadonlyArray<ConfigLayer | undefined>): unknown => highestFirst.map((layer) => layer && leaf.set(layer)).find((value) => value !== undefined);

const fileOf = (provider: string, model: string, default_: ConfigLayer | undefined, providerLayer: ConfigLayer | undefined, modelLayer: ConfigLayer | undefined): ProjectConfigFile => ({
  version: 2,
  ...(default_ ? { default: default_ } : {}),
  ...(providerLayer ? { providers: { [provider]: providerLayer } } : {}),
  ...(modelLayer ? { models: { [`${provider}/${model}`]: modelLayer } } : {}),
});

check("property: for every field, the model beats the provider beats the default, and a field nobody sets is the shipped default", () => {
  fc.assert(fc.property(word, modelId, windowSize, maybeLayer, maybeLayer, maybeLayer, (provider, model, window, d, p, m) => {
    const resolved = resolveSettings({ user: fileOf(provider, model, d, p, m), project: EMPTY_CONFIG }, ref(provider, model), win(window));
    for (const leaf of LEAVES) {
      const expected = firstSet(leaf, [m, p, d]) ?? leaf.fallback(window);
      assert.deepEqual(leaf.resolved(resolved), expected, leaf.name);
    }
  }));
});

check("property: with a project file as well, the order is user default, project default, then provider, then model, project over user", () => {
  fc.assert(fc.property(word, modelId, windowSize, fc.tuple(maybeLayer, maybeLayer, maybeLayer), fc.tuple(maybeLayer, maybeLayer, maybeLayer), (provider, model, window, user, project) => {
    const resolved = resolveSettings({ user: fileOf(provider, model, ...user), project: fileOf(provider, model, ...project) }, ref(provider, model), win(window));
    const [ud, up, um] = user;
    const [pd, pp, pm] = project;
    for (const leaf of LEAVES) {
      const expected = firstSet(leaf, [pm, um, pp, up, pd, ud]) ?? leaf.fallback(window);
      assert.deepEqual(leaf.resolved(resolved), expected, leaf.name);
    }
  }));
});

check("property: idle is on exactly when some layer sets idle and none above it says enabled false", () => {
  fc.assert(fc.property(word, modelId, maybeLayer, maybeLayer, maybeLayer, (provider, model, d, p, m) => {
    const resolved = resolveSettings({ user: fileOf(provider, model, d, p, m), project: EMPTY_CONFIG }, ref(provider, model), win(1000));
    const layers = [m, p, d];
    const explicit = layers.map((layer) => layer?.idle?.enabled).find((value) => value !== undefined);
    const configured = layers.some((layer) => layer?.idle !== undefined);
    assert.equal(resolved.idle.enabled, explicit ?? configured);
  }));
});

const sessionArb = fc.record({ label: word, memoryDir: word, overrides: layerArb }, { ...plain, requiredKeys: ["label", "memoryDir"] });
const maybeDir = fc.option(fc.constantFrom("a", "mem/x", ".pi-memory"), { nil: undefined });
const projectFileArb = fc.tuple(word, modelId, maybeLayer, maybeLayer, maybeLayer, maybeLayer, maybeDir).map(([provider, model, d, p, m, profile, dir]) => ({
  ...fileOf(provider, model, d, p, m),
  ...(profile ? { profiles: { focused: profile } } : {}),
  ...(dir ? { memoryDir: dir } : {}),
}));
const userFileArb = fc.tuple(projectFileArb, fc.option(sessionArb, { nil: undefined })).map(([file, session]) => ({
  ...file,
  ...(session ? { sessions: { s1: session } } : {}),
}));

check("property: the memory directory comes from the enrolled session, else the project file, else the user file, else the default, whatever else is selected", () => {
  const selection = fc.constantFrom({}, { sessionId: "s1" }, { sessionId: "other" }, { profile: "focused" }, { sessionId: "s1", profile: "focused" });
  fc.assert(fc.property(maybeDir, maybeDir, fc.option(word, { nil: undefined }), selection, userFileArb, projectFileArb, word, modelId, (userDir, projectDir, sessionDir, picked, userBase, projectBase, provider, model) => {
    const { memoryDir: _user, sessions: _sessions, ...user } = userBase;
    const { memoryDir: _project, ...project } = projectBase;
    const config: LoadedConfig = {
      user: { ...user, ...(userDir ? { memoryDir: userDir } : {}), ...(sessionDir ? { sessions: { s1: { label: "l", memoryDir: sessionDir } } } : {}) },
      project: { ...project, ...(projectDir ? { memoryDir: projectDir } : {}) },
    };
    const enrolled = picked.sessionId === "s1" ? sessionDir : undefined;
    assert.equal(resolveSettings(config, ref(provider, model), win(1000), picked).memoryDir, enrolled ?? projectDir ?? userDir ?? ".pi-memory");
  }));
});

check("property: every generated config passes the schema and survives a round trip through text", () => {
  fc.assert(fc.property(userFileArb, (file) => {
    assert.equal(Value.Check(ConfigFileSchema, file), true);
    assert.deepEqual(parseConfig(JSON.stringify(file), SOURCE, "user"), { ok: true, value: file });
  }));
  fc.assert(fc.property(projectFileArb, (file) => {
    assert.equal(Value.Check(ProjectConfigFileSchema, file), true);
    assert.deepEqual(parseConfig(JSON.stringify(file), SOURCE, "project"), { ok: true, value: file });
  }));
});

check("property: the resolved settings of any config pass the schema, whatever model, window, session or profile is asked for", () => {
  fc.assert(fc.property(
    userFileArb,
    projectFileArb,
    word,
    modelId,
    windowSize,
    fc.constantFrom({}, { sessionId: "s1" }, { profile: "focused" }, { sessionId: "s1", profile: "focused" }, { sessionId: "none", profile: "none" }),
    (user, project, provider, model, window, selection) => {
      const resolved = resolveSettings({ user, project }, ref(provider, model), win(window), selection);
      assert.equal(Value.Check(ResolvedSettingsSchema, resolved), true);
      assert.deepEqual(resolveSummarizer({ user, project }, ref(provider, model), selection), resolved.summarizer);
      assert.deepEqual(resolveIdle({ user, project }, ref(provider, model), selection), resolved.idle);
    },
  ));
  fc.assert(fc.property(word, modelId, windowSize, (provider, model, window) => {
    const resolved = resolveSettings(loaded(), ref(provider, model), win(window));
    assert.equal(Value.Check(ResolvedSettingsSchema, resolved), true);
    assert.deepEqual(resolved.limits.hard, Math.max(1, Math.floor(0.8 * window)));
  }));
});

const objectPaths = (value: unknown, path: string[] = []): string[][] => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return [path, ...Object.entries(value).flatMap(([key, child]) => objectPaths(child, [...path, key]))];
};

const MAPS = ["models", "providers", "profiles", "sessions"];

const strayKey = fc.constantFrom("", "/b", "/b/c", "-x");

const nodeAt = (root: unknown, path: readonly string[]): object => {
  const node = path.reduce<unknown>((current, key) => (current as Record<string, unknown>)[key], root);
  return node as object;
};

check("property: unknown keys added anywhere in a valid file are each named once, at the path they were added at", () => {
  fc.assert(fc.property(userFileArb, fc.array(fc.tuple(fc.nat(), strayKey), { minLength: 1, maxLength: 14 }), (file, picks) => {
    const copy: unknown = JSON.parse(JSON.stringify(file));
    const targets = objectPaths(copy).filter((path) => !(path.length === 1 && MAPS.includes(path[0])));
    const added = picks.map(([pick, tail], index) => ({ path: targets[pick % targets.length], key: `zz${index}${tail}` }));
    for (const { path, key } of added) Object.assign(nodeAt(copy, path), { [key]: 1 });
    const result = parseConfig(JSON.stringify(copy), SOURCE, "user");
    assert.equal(result.ok, false);
    if (result.ok) return;
    for (const { path, key } of added) {
      const wanted = `${[SOURCE, ...path].join(".")} has unknown field ${JSON.stringify(key)}`;
      const named: readonly ConfigIssue[] = result.errors.filter((issue) => issue.message === wanted);
      assert.equal(named.length, 1, key);
      assert.deepEqual(named[0].path, path);
    }
  }));
});

const leafPaths = (value: unknown, path: string[] = []): string[][] => {
  if (typeof value !== "object" || value === null) return [path];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, [...path, key]));
};

check("property: a leaf of a valid file replaced by null is reported at its own path", () => {
  fc.assert(fc.property(userFileArb, fc.nat(), (file, pick) => {
    const copy: unknown = JSON.parse(JSON.stringify(file));
    const targets = leafPaths(copy).filter((path) => path.length > 0 && !path.includes("summarizer"));
    const path = targets[pick % targets.length];
    Object.assign(nodeAt(copy, path.slice(0, -1)), { [path[path.length - 1]]: null });
    const result = parseConfig(JSON.stringify(copy), SOURCE, "user");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.ok(result.errors.some((issue) => issue.path.join("\u0000") === path.join("\u0000")), path.join("."));
  }));
});

const nearConfig = fc.tuple(userFileArb, fc.nat(), fc.uniqueArray(fc.string({ maxLength: 4 }), { maxLength: 16 }), fc.array(fc.tuple(fc.nat(), fc.jsonValue({ maxDepth: 2 })), { maxLength: 3 })).map(([file, where, burst, leaves]) => {
  const copy: unknown = JSON.parse(JSON.stringify(file));
  const targets = objectPaths(copy);
  for (const key of burst) Object.defineProperty(nodeAt(copy, targets[where % targets.length]), key, { value: 1, enumerable: true, writable: true, configurable: true });
  for (const [pick, value] of leaves) {
    const targets = leafPaths(copy).filter((path) => path.length > 0);
    const path = targets[pick % targets.length];
    Object.assign(nodeAt(copy, path.slice(0, -1)), { [path[path.length - 1]]: value });
  }
  return JSON.stringify(copy);
});

check("property: parsing any text returns a result, never throws, and every refusal lists at least one error naming the source", () => {
  const texts = fc.oneof(fc.jsonValue().map((value) => JSON.stringify(value)), fc.string(), nearConfig, nearConfig);
  fc.assert(fc.property(texts, fc.constantFrom<ConfigScope>("user", "project"), (text, scope) => {
    const result = parseConfig(text, SOURCE, scope);
    if (result.ok) {
      assert.equal(Value.Check(scope === "user" ? ConfigFileSchema : ProjectConfigFileSchema, result.value), true);
      return;
    }
    assert.ok(result.errors.length > 0, text);
    for (const issue of result.errors) assert.ok(issue.message.startsWith(SOURCE), issue.message);
  }), { numRuns: 400 });
});

const openObjects = (node: unknown, at: string): string[] => {
  if (Array.isArray(node)) return node.flatMap((child: unknown, index) => openObjects(child, `${at}[${index}]`));
  if (typeof node !== "object" || node === null) return [];
  const here = "type" in node && node.type === "object" && !("additionalProperties" in node && node.additionalProperties === false) ? [at] : [];
  return [...here, ...Object.entries(node).flatMap(([key, child]) => openObjects(child, `${at}.${key}`))];
};

check("every object in every exported schema is closed to unknown keys", () => {
  const exported = Object.entries(schemaModule).filter(([name]) => name.endsWith("Schema"));
  assert.ok(exported.length >= 8, exported.map(([name]) => name).join(", "));
  assert.deepEqual(exported.flatMap(([name, schema]) => openObjects(schema, name)), []);
  assert.deepEqual(openObjects({ type: "object", properties: { inner: { type: "object", additionalProperties: false } } }, "probe"), ["probe"]);
  const resolved = resolveSettings(loaded(), ref("acme", "chat"), win(1000));
  for (const section of ["limits", "due", "compactNow", "idle"] as const) {
    assert.equal(Value.Check(ResolvedSettingsSchema, { ...resolved, [section]: { ...resolved[section], extra: 1 } }), false, section);
  }
  assert.equal(Value.Check(ResolvedSettingsSchema, { ...resolved, extra: 1 }), false);
});

export const checks: readonly Check[] = checkList;
