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
import { describeIdleSource, EMPTY_CONFIG, hasProfile, layersFor, resolveIdle, resolveSummarizer } from "../src/core/config-resolve.ts";
import type { LoadedConfig, ModelRef, ResolvedIdle, Selection } from "../src/core/config-resolve.ts";
import * as schemaModule from "../src/core/config-schema.ts";
import { ConfigFileSchema, ConfigLayerSchema, DEFAULT_SETTINGS, ProjectConfigFileSchema, THINKING_LEVELS } from "../src/core/config-schema.ts";
import type { ConfigFile, ConfigLayer, ProjectConfigFile, Summarizer } from "../src/core/config-schema.ts";

export interface Check {
  name: string;
  run(): void;
}

const SOURCE = "agent/pi-controlled-compactor.json";
const MODE_MESSAGE = 'must be an object whose "mode" is one of "native", "same-model", "specified"';
const LEVELS = '"off", "minimal", "low", "medium", "high", "xhigh", "max"';
const PLACEHOLDERS = "{{conversation}}, {{previousSummary}}, {{turnPrefix}} or {{customInstructions}}";
const MODEL_PHRASE = "an exact provider/modelId string";
const NON_EMPTY = "a non-empty string";

const SESSION_ID = "0194d2a0-7c1e-7b3a-9f10-5d2c8e1a4b60";

const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId });

const FULL_FILE = {
  version: 2,
  default: {
    summarizer: {
      mode: "specified",
      models: ["acme/summarizer", "backup/summarizer"],
      summaryRetries: 2,
      modelSilenceTimeoutSeconds: { "backup/summarizer": 600 },
      thinkingLevel: "high",
      prompt: "Summarize {{conversation}} given {{previousSummary}} and {{turnPrefix}}; focus: {{customInstructions}}",
      failurePolicy: "fail",
    },
    idle: { enabled: true, afterIdleMinutes: 55, minContextTokens: 50_000 },
  },
  providers: { acme: { idle: { afterIdleMinutes: 55 } } },
  models: {
    "acme/chat-large": { idle: { minContextTokens: 400_000 } },
    "router/vendor/chat-small": { idle: { enabled: false } },
  },
  profiles: {
    focused: { summarizer: { mode: "same-model", thinkingLevel: "low" } },
    "v1.2_x-y": { summarizer: { mode: "native" } },
    bare: {},
  },
  sessions: {
    [SESSION_ID]: { overrides: { idle: { afterIdleMinutes: 30 } } },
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
  assert.deepEqual(accepted(withDefault({ idle: {} })), withDefault({ idle: {} }));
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

  const nested = issues(withDefault({ idle: { afterIdleMinutes: 1, bogus: true } }));
  assert.deepEqual(nested.map((issue) => [issue.path, issue.message]), [[["default", "idle"], `${SOURCE}.default.idle has unknown field "bogus"`]]);

  const inEntry = issues({ version: 2, sessions: { abc: { extra: 1 } } });
  assert.deepEqual(inEntry.map((issue) => [issue.path, issue.message]), [[["sessions", "abc"], `${SOURCE}.sessions.abc has unknown field "extra"`]]);
  const inOverrides = issues({ version: 2, sessions: { abc: { overrides: { nope: 1 } } } });
  assert.deepEqual(inOverrides.map((issue) => issue.message), [`${SOURCE}.sessions.abc.overrides has unknown field "nope"`]);

  const inModel = issues(modelFile("router/vendor/chat-small", { bogus: 1, other: 2 }));
  assert.deepEqual(inModel.map((issue) => [issue.path, issue.message]), [
    [["models", "router/vendor/chat-small"], `${SOURCE}.models.router/vendor/chat-small has unknown field "bogus"`],
    [["models", "router/vendor/chat-small"], `${SOURCE}.models.router/vendor/chat-small has unknown field "other"`],
  ]);
  assert.deepEqual(messages(withDefault({ idle: { every: 5 } })), [`${SOURCE}.default.idle has unknown field "every"`]);
});

check("a setting the schema does not define is refused by name, at every layer, and a valid setting beside it is still read", () => {
  const unknown: Array<[unknown, string, ConfigScope?]> = [
    [{ version: 2, unknownSetting: "x" }, `${SOURCE} has unknown field "unknownSetting"`],
    [{ version: 2, unknownSetting: "x" }, `${SOURCE} has unknown field "unknownSetting"`, "project"],
    [withDefault({ unknownSetting: { hard: 400_000 } }), `${SOURCE}.default has unknown field "unknownSetting"`],
    [modelFile("acme/chat", { unknownSetting: { endOfTurn: 0 } }), `${SOURCE}.models.acme/chat has unknown field "unknownSetting"`],
    [{ version: 2, providers: { acme: { unknownSetting: { maxTurns: 2 } } } }, `${SOURCE}.providers.acme has unknown field "unknownSetting"`],
    [{ version: 2, profiles: { focused: { unknownSetting: { minContext: 1 } } } }, `${SOURCE}.profiles.focused has unknown field "unknownSetting"`],
    [{ version: 2, sessions: { abc: { unknownSetting: "notes" } } }, `${SOURCE}.sessions.abc has unknown field "unknownSetting"`],
    [{ version: 2, sessions: { abc: { overrides: { unknownSetting: { hard: 100_000 } } } } }, `${SOURCE}.sessions.abc.overrides has unknown field "unknownSetting"`],
  ];
  for (const [value, message, scope] of unknown) assert.deepEqual(messages(value, scope), [message], message);
  assert.deepEqual(messages(withDefault({ idle: { enabled: true, afterIdleMinutes: 30 }, unknownSetting: { hard: 1 } })), [
    `${SOURCE}.default has unknown field "unknownSetting"`,
  ]);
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
    sessions: { s1: { overrides: { summarizer: bad } } },
  };
  assert.deepEqual(messages(file), [
    `${SOURCE}.default.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.models.acme/chat.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.profiles.focused.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.providers.acme.summarizer.models.0 must be ${MODEL_PHRASE}`,
    `${SOURCE}.sessions.s1.overrides.summarizer.models.0 must be ${MODEL_PHRASE}`,
  ]);
  assert.deepEqual(messages({ version: 2, unknownSetting: " ", default: { summarizer: { mode: "nope" } } }), [
    `${SOURCE} has unknown field "unknownSetting"`,
    `${SOURCE}.default.summarizer ${MODE_MESSAGE}`,
  ].sort());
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
    [summarizer({ modelSilenceTimeoutSeconds: { "acme/a": 0 } }), `${at}.summarizer.modelSilenceTimeoutSeconds.acme/a must be >= 1`],
    [summarizer({ modelSilenceTimeoutSeconds: { "a model": 60 } }), `${at}.summarizer.modelSilenceTimeoutSeconds has unknown field "a model"`],
    [summarizer({ failurePolicy: "retry" }), `${at}.summarizer.failurePolicy must be one of "fail", "native"`],
    [withDefault({ idle: false }), `${at}.idle must be object`],
    [withDefault({ idle: { enabled: "yes" } }), `${at}.idle.enabled must be boolean`],
    [withDefault({ idle: { afterIdleMinutes: 0 } }), `${at}.idle.afterIdleMinutes must be >= 1`],
    [withDefault({ idle: { afterIdleMinutes: 1441 } }), `${at}.idle.afterIdleMinutes must be <= 1440`],
    [withDefault({ idle: { afterIdleMinutes: "60" } }), `${at}.idle.afterIdleMinutes must be number`],
    [withDefault({ idle: { minContextTokens: 0 } }), `${at}.idle.minContextTokens must be >= 1`],
    [withDefault({ idle: { minContextTokens: 1.5 } }), `${at}.idle.minContextTokens must be integer`],
    [withDefault([]), `${at} must be object`],
  ];
  for (const [value, message] of cases) assert.deepEqual(messages(value), [message], message);
});

check("a session entry holds only overrides, and an empty entry is accepted", () => {
  assert.deepEqual(accepted({ version: 2, sessions: { abc: {} } }), { version: 2, sessions: { abc: {} } });
  assert.deepEqual(messages({ version: 2, sessions: { abc: { overrides: { idle: { afterIdleMinutes: 0 } } } } }), [`${SOURCE}.sessions.abc.overrides.idle.afterIdleMinutes must be >= 1`]);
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
  assert.deepEqual(where({ version: 2, models: { "p/m": { idle: { bad: 1 } }, "p/m/idle": {} } }), [
    [["models", "p/m", "idle"], `${SOURCE}.models.p/m.idle has unknown field "bad"`],
  ]);
  assert.deepEqual(where({ version: 2, models: { "p/m": { idle: 4 }, "p/m/idle": 4 } }), [
    [["models", "p/m", "idle"], `${SOURCE}.models.p/m.idle must be object`],
    [["models", "p/m/idle"], `${SOURCE}.models.p/m/idle must be object`],
  ]);
  assert.deepEqual(where({ version: 2, models: { "a/b": { idle: { afterIdleMinutes: "x" } }, "a/b/idle": { idle: { afterIdleMinutes: 0 } }, "a/b/idle/afterIdleMinutes": {} } }), [
    [["models", "a/b", "idle", "afterIdleMinutes"], `${SOURCE}.models.a/b.idle.afterIdleMinutes must be number`],
    [["models", "a/b/idle", "idle", "afterIdleMinutes"], `${SOURCE}.models.a/b/idle.idle.afterIdleMinutes must be >= 1`],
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
  assert.ok(messages({ version: 2, ...extra(8), default: 4 }).includes(more));
});

check("when typebox stops listing errors, the refusal says there may be more", () => {
  const more = `${SOURCE} may have more errors than these; fix these first`;
  const badModels = (count: number) => ({
    version: 2,
    models: Object.fromEntries(Array.from({ length: count }, (_, index) => [`acme/m${index}`, { idle: { afterIdleMinutes: 0 } }])),
  });
  assert.deepEqual(messages(badModels(2)), [`${SOURCE}.models.acme/m0.idle.afterIdleMinutes must be >= 1`, `${SOURCE}.models.acme/m1.idle.afterIdleMinutes must be >= 1`]);
  const capped = issues(badModels(30));
  assert.equal(capped.at(-1)?.message, more);
  assert.deepEqual(capped.at(-1)?.path, []);
  assert.ok(capped.length >= 2 && capped.length < 30, String(capped.length));
  assert.equal(capped.filter((issue) => issue.message === more).length, 1);
  const summarizers = issues({ version: 2, default: { summarizer: { mode: "specified", models: Array.from({ length: 30 }, () => "bad") } } });
  assert.equal(summarizers.at(-1)?.message, more);
});

check("with nothing configured the summarizer is native and idle is off, at the shipped defaults", () => {
  assert.deepEqual(resolveSummarizer(loaded(), ref("acme", "chat-large")), { mode: "native" });
  const idleOff: ResolvedIdle = { enabled: false, afterIdleMinutes: 60, minContextTokens: 50_000 };
  assert.deepEqual(resolveIdle(loaded(), ref("acme", "chat-large")), idleOff);
  assert.deepEqual(resolveIdle(loaded(), undefined), idleOff);
  assert.deepEqual(DEFAULT_SETTINGS.idle, { enabled: false, enabledOnceConfigured: true, afterIdleMinutes: 60, minContextTokens: 50_000 });
});

check("the model beats the provider and the provider beats the default, field by field", () => {
  const config = loaded({
    default: { idle: { afterIdleMinutes: 10, minContextTokens: 11 } },
    providers: { acme: { idle: { afterIdleMinutes: 20 } } },
    models: { "acme/chat-large": { idle: { afterIdleMinutes: 30 } } },
  });
  assert.deepEqual(resolveIdle(config, ref("acme", "chat-large")), { enabled: true, afterIdleMinutes: 30, minContextTokens: 11 });
  assert.deepEqual(resolveIdle(config, ref("acme", "chat-small")), { enabled: true, afterIdleMinutes: 20, minContextTokens: 11 });
  assert.deepEqual(resolveIdle(config, ref("other", "chat-large")), { enabled: true, afterIdleMinutes: 10, minContextTokens: 11 });
});

check("the project file beats the user file at the same level, and a model entry beats a default in the other file", () => {
  const config = loaded(
    { default: { idle: { afterIdleMinutes: 1, minContextTokens: 2 } }, models: { "a/m": { idle: { afterIdleMinutes: 3 } } } },
    { default: { idle: { afterIdleMinutes: 4, minContextTokens: 5 } }, models: { "a/m": { idle: { minContextTokens: 6 } } } },
  );
  assert.deepEqual(resolveIdle(config, ref("a", "m")), { enabled: true, afterIdleMinutes: 3, minContextTokens: 6 });
  assert.deepEqual(resolveIdle(config, ref("a", "z")), { enabled: true, afterIdleMinutes: 4, minContextTokens: 5 });
});

check("the summarizer is taken whole from the most specific layer that sets it", () => {
  const specified: Summarizer = { mode: "specified", models: ["acme/a", "acme/b"], prompt: "p {{conversation}}", summaryRetries: 4 };
  const config = loaded({ default: { summarizer: specified }, providers: { acme: { summarizer: { mode: "same-model", thinkingLevel: "low" } } } });
  assert.deepEqual(resolveSummarizer(config, ref("acme", "m")), { mode: "same-model", thinkingLevel: "low" });
  assert.deepEqual(resolveSummarizer(config, ref("other", "m")), specified);
  const native = loaded({ default: { summarizer: specified }, models: { "acme/m": { summarizer: { mode: "native" } } } });
  assert.deepEqual(resolveSummarizer(native, ref("acme", "m")), { mode: "native" });
});

check("idle settings merge per field, and idle is on once any layer configures it unless a layer says otherwise", () => {
  const configured = loaded({ providers: { acme: { idle: { afterIdleMinutes: 5 } } } });
  assert.deepEqual(resolveIdle(configured, ref("acme", "m")), { enabled: true, afterIdleMinutes: 5, minContextTokens: 50_000 });
  assert.deepEqual(resolveIdle(configured, ref("other", "m")), { enabled: false, afterIdleMinutes: 60, minContextTokens: 50_000 });
  const off = loaded({ default: { idle: { enabled: false, minContextTokens: 9 } }, models: { "acme/m": { idle: { afterIdleMinutes: 5 } } } });
  assert.deepEqual(resolveIdle(off, ref("acme", "m")), { enabled: false, afterIdleMinutes: 5, minContextTokens: 9 });
  const reenabled = loaded({ default: { idle: { enabled: false } }, models: { "acme/m": { idle: { enabled: true } } } });
  assert.equal(resolveIdle(reenabled, ref("acme", "m")).enabled, true);
  assert.equal(resolveIdle(reenabled, ref("acme", "other")).enabled, false);
});

check("a session's own overrides sit above the model entries, and a named profile above everything, project over user", () => {
  const config = loaded(
    {
      models: { "a/m": { idle: { afterIdleMinutes: 1 } } },
      profiles: { focused: { idle: { afterIdleMinutes: 7, minContextTokens: 3 } } },
      sessions: { s1: { overrides: { idle: { afterIdleMinutes: 8 } } } },
    },
    { profiles: { focused: { idle: { minContextTokens: 9 } } } },
  );
  const pick = (selection: Selection) => {
    const idle = resolveIdle(config, ref("a", "m"), selection);
    return [idle.afterIdleMinutes, idle.minContextTokens];
  };
  assert.deepEqual(pick({}), [1, 50_000]);
  assert.deepEqual(pick({ sessionId: "s1" }), [8, 50_000]);
  assert.deepEqual(pick({ sessionId: "unknown" }), [1, 50_000]);
  assert.deepEqual(pick({ profile: "focused" }), [7, 9]);
  assert.deepEqual(pick({ sessionId: "s1", profile: "focused" }), [7, 9]);
  assert.deepEqual(pick({ profile: "gone" }), [1, 50_000]);
});

check("a project file cannot carry sessions: the type refuses it, and a session entry in it would not be read", () => {
  // @ts-expect-error sessions are kept in the user file only, so the project file's type has no sessions
  const projectOnly = loaded({}, { sessions: { s1: { overrides: { idle: { afterIdleMinutes: 3 } } } } });
  assert.equal(resolveIdle(projectOnly, ref("a", "m"), { sessionId: "s1" }).afterIdleMinutes, DEFAULT_SETTINGS.idle.afterIdleMinutes);
});

check("layers are listed lowest first: defaults, providers, models, the session, then the named profile", () => {
  const note = (afterIdleMinutes: number): ConfigLayer => ({ idle: { afterIdleMinutes } });
  const config = loaded(
    { default: note(1), providers: { a: note(3) }, models: { "a/m": note(5) }, profiles: { f: note(8) }, sessions: { s: { overrides: note(7) } } },
    { default: note(2), providers: { a: note(4) }, models: { "a/m": note(6) }, profiles: { f: note(9) } },
  );
  assert.deepEqual(layersFor(config, ref("a", "m"), { sessionId: "s", profile: "f" }).map((layer) => layer.idle?.afterIdleMinutes), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(layersFor(config, ref("a", "m")).map((layer) => layer.idle?.afterIdleMinutes), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(layersFor(loaded(), ref("a", "m")), []);
});

check("the summarizer and the idle settings resolve per session and profile, and for no model only the default layers apply", () => {
  const specified: Summarizer = { mode: "specified", models: ["acme/a"] };
  const config = loaded(
    {
      default: { summarizer: specified, idle: { afterIdleMinutes: 5 } },
      models: { "a/m": { summarizer: { mode: "native" }, idle: { minContextTokens: 9 } } },
      profiles: { focused: { idle: { enabled: false } } },
      sessions: { s1: { overrides: { summarizer: { mode: "same-model", thinkingLevel: "low" } } } },
    },
    { default: { idle: { minContextTokens: 7 } } },
  );
  assert.deepEqual(resolveSummarizer(config, ref("a", "m"), { sessionId: "s1", profile: "focused" }), { mode: "same-model", thinkingLevel: "low" });
  assert.deepEqual(resolveIdle(config, ref("a", "m"), { sessionId: "s1", profile: "focused" }), { enabled: false, afterIdleMinutes: 5, minContextTokens: 9 });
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
  const user = { default: on, providers: { a: on }, models: { "a/m": on }, profiles: { f: on }, sessions: { s: { overrides: on } } };
  const project = { default: on, providers: { a: on }, models: { "a/m": on }, profiles: { f: on } };
  const source = (config: LoadedConfig, model: ModelRef | undefined, selection: Selection = {}) => describeIdleSource(config, model, selection);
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
  const config = loaded({ default: { idle: { afterIdleMinutes: 9 } } });
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(layersFor(config, ref(name, name), { sessionId: name, profile: name }).map((layer) => layer.idle?.afterIdleMinutes), [9]);
    assert.equal(resolveIdle(config, ref(name, name), { sessionId: name, profile: name }).afterIdleMinutes, 9);
  }
  const parsed = parseConfig('{"version":2,"providers":{"__proto__":{"idle":{"afterIdleMinutes":7}}}}', SOURCE, "user");
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(layersFor({ user: parsed.value, project: EMPTY_CONFIG }, ref("__proto__", "m")).map((layer) => layer.idle?.afterIdleMinutes), [7]);
});

const word = fc.stringMatching(/^[a-z]{2,6}[0-9]$/);
const modelId = fc.array(word, { minLength: 1, maxLength: 2 }).map((parts) => parts.join("/"));
const tokens = fc.integer({ min: 1, max: 4_000_000 });
const promptText = fc.constantFrom("Summarize {{conversation}}", "{{previousSummary}} then {{turnPrefix}} and {{customInstructions}}", "plain");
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
    idle: fc.record({ enabled: fc.boolean(), afterIdleMinutes: fc.integer({ min: 1, max: 1440 }), minContextTokens: tokens }, optional),
  },
  optional,
);
const maybeLayer = fc.option(layerArb, { nil: undefined });

interface Resolved {
  summarizer: Summarizer;
  idle: ResolvedIdle;
}

const resolveAll = (config: LoadedConfig, model: ModelRef, selection: Selection = {}): Resolved => ({
  summarizer: resolveSummarizer(config, model, selection),
  idle: resolveIdle(config, model, selection),
});

interface Leaf {
  name: string;
  set(layer: ConfigLayer): unknown;
  resolved(settings: Resolved): unknown;
  fallback: unknown;
}

const LEAVES: readonly Leaf[] = [
  { name: "summarizer", set: (l) => l.summarizer, resolved: (r) => r.summarizer, fallback: { mode: "native" } },
  { name: "idle.afterIdleMinutes", set: (l) => l.idle?.afterIdleMinutes, resolved: (r) => r.idle.afterIdleMinutes, fallback: DEFAULT_SETTINGS.idle.afterIdleMinutes },
  { name: "idle.minContextTokens", set: (l) => l.idle?.minContextTokens, resolved: (r) => r.idle.minContextTokens, fallback: DEFAULT_SETTINGS.idle.minContextTokens },
];

const firstSet = (leaf: Leaf, highestFirst: ReadonlyArray<ConfigLayer | undefined>): unknown => highestFirst.map((layer) => layer && leaf.set(layer)).find((value) => value !== undefined);

const fileOf = (provider: string, model: string, default_: ConfigLayer | undefined, providerLayer: ConfigLayer | undefined, modelLayer: ConfigLayer | undefined): ProjectConfigFile => ({
  version: 2,
  ...(default_ ? { default: default_ } : {}),
  ...(providerLayer ? { providers: { [provider]: providerLayer } } : {}),
  ...(modelLayer ? { models: { [`${provider}/${model}`]: modelLayer } } : {}),
});

check("property: for every field, the model beats the provider beats the default, and a field nobody sets is the shipped default", () => {
  fc.assert(fc.property(word, modelId, maybeLayer, maybeLayer, maybeLayer, (provider, model, d, p, m) => {
    const resolved = resolveAll({ user: fileOf(provider, model, d, p, m), project: EMPTY_CONFIG }, ref(provider, model));
    for (const leaf of LEAVES) {
      const expected = firstSet(leaf, [m, p, d]) ?? leaf.fallback;
      assert.deepEqual(leaf.resolved(resolved), expected, leaf.name);
    }
  }));
});

check("property: with a project file as well, the order is user default, project default, then provider, then model, project over user", () => {
  fc.assert(fc.property(word, modelId, fc.tuple(maybeLayer, maybeLayer, maybeLayer), fc.tuple(maybeLayer, maybeLayer, maybeLayer), (provider, model, user, project) => {
    const resolved = resolveAll({ user: fileOf(provider, model, ...user), project: fileOf(provider, model, ...project) }, ref(provider, model));
    const [ud, up, um] = user;
    const [pd, pp, pm] = project;
    for (const leaf of LEAVES) {
      const expected = firstSet(leaf, [pm, um, pp, up, pd, ud]) ?? leaf.fallback;
      assert.deepEqual(leaf.resolved(resolved), expected, leaf.name);
    }
  }));
});

check("property: idle is on exactly when some layer sets idle and none above it says enabled false", () => {
  fc.assert(fc.property(word, modelId, maybeLayer, maybeLayer, maybeLayer, (provider, model, d, p, m) => {
    const resolved = resolveIdle({ user: fileOf(provider, model, d, p, m), project: EMPTY_CONFIG }, ref(provider, model));
    const layers = [m, p, d];
    const explicit = layers.map((layer) => layer?.idle?.enabled).find((value) => value !== undefined);
    const configured = layers.some((layer) => layer?.idle !== undefined);
    assert.equal(resolved.enabled, explicit ?? configured);
  }));
});

const sessionArb = fc.record({ overrides: layerArb }, optional);
const projectFileArb = fc.tuple(word, modelId, maybeLayer, maybeLayer, maybeLayer, maybeLayer).map(([provider, model, d, p, m, profile]) => ({
  ...fileOf(provider, model, d, p, m),
  ...(profile ? { profiles: { focused: profile } } : {}),
}));
const userFileArb = fc.tuple(projectFileArb, fc.option(sessionArb, { nil: undefined })).map(([file, session]) => ({
  ...file,
  ...(session ? { sessions: { s1: session } } : {}),
}));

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

check("property: the resolved settings of any config pass the layer schema, whatever model, session or profile is asked for", () => {
  fc.assert(fc.property(
    userFileArb,
    projectFileArb,
    word,
    modelId,
    fc.constantFrom({}, { sessionId: "s1" }, { profile: "focused" }, { sessionId: "s1", profile: "focused" }, { sessionId: "none", profile: "none" }),
    (user, project, provider, model, selection) => {
      const resolved = resolveAll({ user, project }, ref(provider, model), selection);
      assert.equal(Value.Check(ConfigLayerSchema, resolved), true);
    },
  ));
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
  for (const name of ["ConfigFileSchema", "ProjectConfigFileSchema", "ConfigLayerSchema", "SessionEntrySchema", "SummarizerSchema"]) {
    assert.ok(exported.some(([exportedName]) => exportedName === name), name);
  }
  assert.deepEqual(exported.flatMap(([name, schema]) => openObjects(schema, name)), []);
  assert.deepEqual(openObjects({ type: "object", properties: { inner: { type: "object", additionalProperties: false } } }, "probe"), ["probe"]);
  const idle = resolveIdle(loaded(), ref("acme", "chat"));
  assert.equal(Value.Check(ConfigLayerSchema, { idle: { ...idle, extra: 1 } }), false);
  assert.equal(Value.Check(ConfigLayerSchema, { idle }), true);
});

export const checks: readonly Check[] = checkList;
