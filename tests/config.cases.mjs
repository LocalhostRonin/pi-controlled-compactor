/**
 * The configuration rules a user meets as text: what a bad file is reported as, and which setting wins when the same one
 * is set in several places. The node runner counts these against src/core/config.ts, as the vitest tests do for theirs.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_IDLE_AFTER_MINUTES,
  DEFAULT_IDLE_MIN_CONTEXT_TOKENS,
  SESSION_PROFILE_ENTRY,
  describeIdleSource,
  getSessionProfile,
  parseConfigFile,
  resolveIdleCompact,
  resolveProfile,
} from "../src/core/config.ts";

const SOURCE = "agent/pi-controlled-compactor.json";
const PLACEHOLDERS = "{{conversation}}, {{previousSummary}}, {{turnPrefix}}, {{customInstructions}}";
const THINKING_LEVELS = '"off", "minimal", "low", "medium", "high", "xhigh", "max"';

const parse = (value) => parseConfigFile(typeof value === "string" ? value : JSON.stringify(value), SOURCE);

const rejects = (value, message) => assert.throws(() => parse(value), (error) => error instanceof Error && error.message === message);

const noLayers = { user: {}, project: {} };

test("a complete valid file parses to the same settings, with idleCompact false meaning off", () => {
  const profile = {
    model: "  other/summarizer  ",
    prompt: "Summarize {{conversation}} given {{previousSummary}}",
    thinkingLevel: "high",
    mode: "native",
    failurePolicy: "native",
    idleCompact: { enabled: true, afterIdleMinutes: 1.5, minContextTokens: 9 },
  };
  const parsed = parse({ default: profile, models: { "chat/chat-model": { idleCompact: false } }, profiles: { fast: { model: "a/b" }, "v1.2_x-y": {} } });
  assert.deepEqual(parsed, {
    default: { ...profile, model: "other/summarizer" },
    models: { "chat/chat-model": { idleCompact: { enabled: false } } },
    profiles: { fast: { model: "a/b" }, "v1.2_x-y": {} },
  });
  assert.deepEqual(parse({}), {});
});

test("a file that is not JSON is reported with the line and column where the text goes wrong", () => {
  rejects("{invalid", `${SOURCE} is not valid JSON (line 1, column 2)`);
  rejects('{\n  "default": {},\n  nope\n}', `${SOURCE} is not valid JSON (line 3, column 3)`);
  rejects('{"default":', `${SOURCE} is not valid JSON (line 1, column 12)`);
  rejects("", `${SOURCE} is not valid JSON (line 1, column 1)`);
  rejects("nope", `${SOURCE} is not valid JSON`);
});

test("a file whose top level is not an object with only default, models and profiles is refused", () => {
  rejects("[]", `${SOURCE} must contain a JSON object`);
  rejects("null", `${SOURCE} must contain a JSON object`);
  rejects('"text"', `${SOURCE} must contain a JSON object`);
  rejects({ defaults: {} }, `${SOURCE} has unknown field "defaults"`);
});

test("each bad profile field is refused with the field's path and what it may hold", () => {
  const model = "must be an exact provider/modelId string";
  const cases = [
    [{ default: [] }, `${SOURCE}.default must be an object`],
    [{ default: { colour: "red" } }, `${SOURCE}.default has unknown field "colour"`],
    [{ default: { model: 7 } }, `${SOURCE}.default.model ${model}`],
    [{ default: { model: "   " } }, `${SOURCE}.default.model ${model}`],
    [{ default: { model: "no-slash" } }, `${SOURCE}.default.model ${model}`],
    [{ default: { model: "/leading" } }, `${SOURCE}.default.model ${model}`],
    [{ default: { model: "trailing/" } }, `${SOURCE}.default.model ${model}`],
    [{ default: { prompt: 3 } }, `${SOURCE}.default.prompt must be a non-empty string`],
    [{ default: { prompt: "  " } }, `${SOURCE}.default.prompt must be a non-empty string`],
    [{ default: { prompt: "keep {{unknown}}" } }, `${SOURCE}.default.prompt has unsupported placeholder {{unknown}}; use ${PLACEHOLDERS}`],
    [{ default: { thinkingLevel: "ultra" } }, `${SOURCE}.default.thinkingLevel must be one of ${THINKING_LEVELS}`],
    [{ default: { thinkingLevel: 3 } }, `${SOURCE}.default.thinkingLevel must be one of ${THINKING_LEVELS}`],
    [{ default: { mode: "custom" } }, `${SOURCE}.default.mode must be "native" when present`],
    [{ default: { failurePolicy: "retry" } }, `${SOURCE}.default.failurePolicy must be "fail" or "native"`],
  ];
  for (const [value, message] of cases) rejects(value, message);
});

test("each bad idleCompact value is refused with its path, and a fraction of a minute is allowed", () => {
  const idle = (value) => ({ default: { idleCompact: value } });
  const where = `${SOURCE}.default.idleCompact`;
  rejects(idle(true), `${where} must be an object or false`);
  rejects(idle("on"), `${where} must be an object or false`);
  rejects(idle([]), `${where} must be an object or false`);
  rejects(idle({ every: 5 }), `${where} has unknown field "every"`);
  rejects(idle({ enabled: "yes" }), `${where}.enabled must be true or false`);
  for (const minutes of [0, 0.5, 1441, "60", null]) {
    rejects(idle({ afterIdleMinutes: minutes }), `${where}.afterIdleMinutes must be a number of minutes from 1 to 1440`);
  }
  for (const tokens of [0, -5, 1.5, "100", null]) {
    rejects(idle({ minContextTokens: tokens }), `${where}.minContextTokens must be a positive integer`);
  }
  assert.deepEqual(parse(idle({ afterIdleMinutes: 1440 })).default.idleCompact, { afterIdleMinutes: 1440 });
  assert.deepEqual(parse(idle({})).default.idleCompact, {});
});

test("models and profiles maps refuse bad keys and bad values with the key in the message", () => {
  rejects({ models: [] }, `${SOURCE}.models must be an object`);
  rejects({ profiles: "fast" }, `${SOURCE}.profiles must be an object`);
  rejects({ models: { " chat/model": {} } }, `${SOURCE}.models contains an invalid key`);
  rejects({ models: { "": {} } }, `${SOURCE}.models contains an invalid key`);
  rejects({ profiles: { "fast ": {} } }, `${SOURCE}.profiles contains an invalid key`);
  rejects({ models: { chatmodel: {} } }, `${SOURCE}.models.chatmodel must be an exact provider/modelId key`);
  rejects({ models: { "chat/": {} } }, `${SOURCE}.models.chat/ must be an exact provider/modelId key`);
  rejects({ models: { "/model": {} } }, `${SOURCE}.models./model must be an exact provider/modelId key`);
  for (const name of ["native", "reset", "has space", "-leading", ".dot", "slash/name"]) {
    rejects({ profiles: { [name]: {} } }, `${SOURCE}.profiles.${name} is not a selectable profile name`);
  }
  rejects({ profiles: { fast: 4 } }, `${SOURCE}.profiles.fast must be an object`);
  rejects({ models: { "chat/model": { mode: "x" } } }, `${SOURCE}.models.chat/model.mode must be "native" when present`);
});

const entry = (data, overrides = {}) => ({ type: "custom", customType: SESSION_PROFILE_ENTRY, data, ...overrides });

test("the session profile is the newest profile entry on the branch, and a null profile clears it", () => {
  assert.equal(getSessionProfile([]), undefined);
  assert.equal(getSessionProfile([{ type: "message" }, { type: "custom", customType: "someone-else", data: "x" }]), undefined);
  assert.equal(getSessionProfile([entry({ version: 1, profile: "fast" })]), "fast");
  assert.equal(
    getSessionProfile([entry({ version: 1, profile: "fast" }), { type: "message" }, entry({ version: 1, profile: "native" })]),
    "native",
  );
  assert.equal(getSessionProfile([entry({ version: 1, profile: "fast" }), entry({ version: 1, profile: null })]), undefined);
});

test("a malformed session profile entry is an error, not a silent fallback to another profile", () => {
  const unreadable = `Invalid ${SESSION_PROFILE_ENTRY} session entry`;
  const badName = `Invalid ${SESSION_PROFILE_ENTRY} profile name`;
  const read = (...entries) => () => getSessionProfile(entries);
  const older = entry({ version: 1, profile: "fast" });
  assert.throws(read(older, entry(undefined)), { message: unreadable });
  assert.throws(read(older, entry("fast")), { message: unreadable });
  assert.throws(read(older, entry({ version: 2, profile: "fast" })), { message: unreadable });
  assert.throws(read(older, entry([])), { message: unreadable });
  assert.throws(read(older, entry({ version: 1, profile: 9 })), { message: badName });
  assert.throws(read(older, entry({ version: 1, profile: "  " })), { message: badName });
  assert.throws(read(older, entry({ version: 1 })), { message: badName });
});

const CHAT = "chat/chat-model";

test("without a session choice the layers apply in order: project model, user model, project default, user default", () => {
  const config = {
    project: { models: { [CHAT]: { model: "p/model" } }, default: { model: "pd/model", prompt: "project {{conversation}}" } },
    user: { models: { [CHAT]: { model: "u/model", thinkingLevel: "low" } }, default: { model: "ud/model", thinkingLevel: "high", failurePolicy: "native" } },
  };
  assert.deepEqual(resolveProfile(config, CHAT, undefined), {
    model: "p/model",
    prompt: "project {{conversation}}",
    thinkingLevel: "low",
    failurePolicy: "native",
  });
  assert.deepEqual(resolveProfile(config, "chat/other", undefined), {
    model: "pd/model",
    prompt: "project {{conversation}}",
    thinkingLevel: "high",
    failurePolicy: "native",
  });
  assert.deepEqual(resolveProfile(config, undefined, undefined), resolveProfile(config, "chat/other", undefined));
  assert.equal(resolveProfile(noLayers, CHAT, undefined), undefined);
  assert.equal(resolveProfile({ user: { default: { idleCompact: { enabled: true } } }, project: {} }, CHAT, undefined), undefined);
});

test("a native layer ends the search unless a higher layer already chose a model or prompt", () => {
  const nativeDefault = { project: { default: { mode: "native" } }, user: { default: { model: "u/model" } } };
  assert.deepEqual(resolveProfile(nativeDefault, CHAT, undefined), { mode: "native" });
  const chosenAbove = { project: { models: { [CHAT]: { model: "p/model" } }, default: { mode: "native" } }, user: { default: { prompt: "u {{conversation}}" } } };
  assert.deepEqual(resolveProfile(chosenAbove, CHAT, undefined), { model: "p/model", prompt: "u {{conversation}}" });
  const onlyThinking = { project: { models: { [CHAT]: { thinkingLevel: "low" } }, default: { mode: "native" } }, user: {} };
  assert.deepEqual(resolveProfile(onlyThinking, CHAT, undefined), { mode: "native" });
});

test("a session profile wins over every layer, native needs no configured profile, and a missing one is named", () => {
  const config = {
    project: { profiles: { fast: { model: "p/fast" } }, default: { model: "pd/model" } },
    user: { profiles: { fast: { model: "u/fast", thinkingLevel: "low" }, slow: { prompt: "slow {{conversation}}" } }, models: { [CHAT]: { failurePolicy: "native" } } },
  };
  assert.deepEqual(resolveProfile(config, CHAT, "fast"), { model: "p/fast", thinkingLevel: "low", failurePolicy: "native" });
  assert.deepEqual(resolveProfile(config, CHAT, "slow"), { prompt: "slow {{conversation}}", model: "pd/model", failurePolicy: "native" });
  assert.deepEqual(resolveProfile(noLayers, CHAT, "native"), { mode: "native" });
  assert.deepEqual(resolveProfile({ project: {}, user: { profiles: { off: { mode: "native" } }, default: { model: "u/model" } } }, CHAT, "off"), { mode: "native" });
  assert.throws(
    () => resolveProfile(config, CHAT, "gone"),
    { message: 'This session selected compaction profile "gone", which is no longer configured. Run /compact-profile reset or choose another profile' },
  );
});

const idle = (idleCompact, rest = {}) => ({ ...rest, idleCompact });

test("idle compaction is off unless some layer configures it, and it reads the defaults for unset fields", () => {
  assert.equal(resolveIdleCompact(noLayers, CHAT, undefined), undefined);
  assert.equal(resolveIdleCompact({ user: { default: { model: "u/model" } }, project: {} }, CHAT, undefined), undefined);
  assert.deepEqual(resolveIdleCompact({ user: { default: idle({ enabled: true }) }, project: {} }, CHAT, undefined), {
    afterIdleMinutes: DEFAULT_IDLE_AFTER_MINUTES,
    minContextTokens: DEFAULT_IDLE_MIN_CONTEXT_TOKENS,
  });
  assert.deepEqual(resolveIdleCompact({ user: { default: idle({ afterIdleMinutes: 5 }) }, project: {} }, CHAT, undefined), {
    afterIdleMinutes: 5,
    minContextTokens: DEFAULT_IDLE_MIN_CONTEXT_TOKENS,
  });
});

test("idle settings merge field by field from the highest layer that sets each one", () => {
  const config = {
    project: { models: { [CHAT]: idle({ afterIdleMinutes: 10 }) }, default: idle({ minContextTokens: 77 }) },
    user: { models: { [CHAT]: idle({ afterIdleMinutes: 20, minContextTokens: 5 }) }, default: idle({ enabled: true }) },
  };
  assert.deepEqual(resolveIdleCompact(config, CHAT, undefined), { afterIdleMinutes: 10, minContextTokens: 5 });
  assert.deepEqual(resolveIdleCompact(config, "chat/other", undefined), { afterIdleMinutes: DEFAULT_IDLE_AFTER_MINUTES, minContextTokens: 77 });
  assert.deepEqual(resolveIdleCompact(config, undefined, undefined), { afterIdleMinutes: DEFAULT_IDLE_AFTER_MINUTES, minContextTokens: 77 });
});

test("a layer that turns idle compaction off wins over the layers below it, and one above that turns it on wins in turn", () => {
  const off = { project: { default: idle({ enabled: false }) }, user: { default: idle({ afterIdleMinutes: 5 }) } };
  assert.equal(resolveIdleCompact(off, CHAT, undefined), undefined);
  const overridden = { project: { models: { [CHAT]: idle({ enabled: true }) }, default: idle({ enabled: false }) }, user: {} };
  assert.notEqual(resolveIdleCompact(overridden, CHAT, undefined), undefined);
  assert.equal(resolveIdleCompact(overridden, "chat/other", undefined), undefined);
});

test("a native layer stops idle compaction only while nothing above it configured it", () => {
  const nativeFirst = { project: { default: { mode: "native" } }, user: { default: idle({ enabled: true }) } };
  assert.equal(resolveIdleCompact(nativeFirst, CHAT, undefined), undefined);
  const configuredAbove = { project: { models: { [CHAT]: idle({ afterIdleMinutes: 3 }) }, default: { mode: "native" } }, user: { default: idle({ minContextTokens: 8 }) } };
  assert.deepEqual(resolveIdleCompact(configuredAbove, CHAT, undefined), { afterIdleMinutes: 3, minContextTokens: 8 });
  const nativeWithIdle = { project: { default: idle({ afterIdleMinutes: 4 }, { mode: "native" }) }, user: {} };
  assert.deepEqual(resolveIdleCompact(nativeWithIdle, CHAT, undefined), { afterIdleMinutes: 4, minContextTokens: DEFAULT_IDLE_MIN_CONTEXT_TOKENS });
});

test("a session profile steers idle compaction: native turns it off, a named profile adds a layer, a missing one is named", () => {
  const config = {
    project: { profiles: { quick: idle({ afterIdleMinutes: 2 }) } },
    user: { profiles: { lazy: { model: "u/model" } }, default: idle({ afterIdleMinutes: 30, minContextTokens: 9 }) },
  };
  assert.equal(resolveIdleCompact(config, CHAT, "native"), undefined);
  assert.deepEqual(resolveIdleCompact(config, CHAT, "quick"), { afterIdleMinutes: 2, minContextTokens: 9 });
  assert.deepEqual(resolveIdleCompact(config, CHAT, "lazy"), { afterIdleMinutes: 30, minContextTokens: 9 });
  assert.throws(() => resolveIdleCompact(config, CHAT, "gone"), { message: 'Unknown compaction profile "gone"' });
});

test("the source named for an idle setting is the layer that sets it, highest first", () => {
  const config = {
    project: { models: { [CHAT]: idle({ enabled: true }) }, default: idle({ enabled: true }), profiles: { quick: idle({ afterIdleMinutes: 2 }) } },
    user: { models: { [CHAT]: idle({ enabled: true }) }, profiles: { slow: idle({ enabled: false }), plain: {} } },
  };
  assert.equal(describeIdleSource(config, CHAT, "native"), "session profile native");
  assert.equal(describeIdleSource(config, CHAT, "quick"), "session profile quick");
  assert.equal(describeIdleSource(config, CHAT, "slow"), "session profile slow");
  assert.equal(describeIdleSource(config, CHAT, "plain"), `project models.${CHAT}`);
  assert.equal(describeIdleSource(config, CHAT, undefined), `project models.${CHAT}`);
  assert.equal(describeIdleSource({ project: {}, user: config.user }, CHAT, undefined), `models.${CHAT}`);
  assert.equal(describeIdleSource({ project: { default: idle({ enabled: true }) }, user: {} }, "chat/other", undefined), "project default");
  assert.equal(describeIdleSource({ project: { default: idle({ enabled: true }) }, user: {} }, undefined, undefined), "project default");
});

test("a native layer is named as the source when it ends the search, and no source is named for the user default", () => {
  const nativeDefault = { project: { default: { mode: "native" } }, user: { default: idle({ enabled: true }) } };
  assert.equal(describeIdleSource(nativeDefault, CHAT, undefined), "project default (mode native)");
  const nativeModel = { project: { models: { [CHAT]: { mode: "native" } } }, user: {} };
  assert.equal(describeIdleSource(nativeModel, CHAT, undefined), `project models.${CHAT} (mode native)`);
  assert.equal(describeIdleSource({ project: {}, user: { default: idle({ enabled: true }) } }, CHAT, undefined), undefined);
  assert.equal(describeIdleSource(noLayers, CHAT, undefined), undefined);
});
