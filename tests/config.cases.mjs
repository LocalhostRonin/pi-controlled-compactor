/**
 * The configuration rules a user meets as text: what a bad file is reported as, and which setting wins when the same one
 * is set in several places. The node runner counts these against src/core/config-parse.ts, config-resolve.ts and
 * session-profile.ts, as the vitest tests do for theirs.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/core/config-parse.ts";
import { EMPTY_CONFIG, describeIdleSource, hasProfile, resolveIdle, resolveSummarizer } from "../src/core/config-resolve.ts";
import { DEFAULT_SETTINGS } from "../src/core/config-schema.ts";
import { SESSION_PROFILE_ENTRY, getSessionProfile } from "../src/core/session-profile.ts";
import { interceptsCompaction } from "../src/core/summary.ts";

const SOURCE = "agent/pi-controlled-compactor.json";
const PLACEHOLDERS = "{{conversation}}, {{previousSummary}}, {{turnPrefix}} or {{customInstructions}}";
const THINKING_LEVELS = '"off", "minimal", "low", "medium", "high", "xhigh", "max"';
const MODES = '"native", "same-model", "specified"';
const PROFILE_NAME = "a profile name of letters, digits, dot, underscore and hyphen, other than native or reset";

const parse = (value) => parseConfig(typeof value === "string" ? value : JSON.stringify({ version: 2, ...value }), SOURCE, "user");

const accepted = (value) => {
  const result = parse(value);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
};

const rejects = (value, ...messages) => {
  const result = parse(value);
  assert.equal(result.ok, false, `${JSON.stringify(value)} was accepted`);
  assert.deepEqual(result.errors.map((issue) => issue.message), messages);
};

const file = (rest = {}) => ({ ...EMPTY_CONFIG, ...rest });
const noLayers = { user: EMPTY_CONFIG, project: EMPTY_CONFIG };
const specified = (model, rest = {}) => ({ summarizer: { mode: "specified", models: [model], ...rest } });
const sameModel = (rest = {}) => ({ summarizer: { mode: "same-model", ...rest } });
const native = { summarizer: { mode: "native" } };
const idle = (settings, rest = {}) => ({ ...rest, idle: settings });
const policy = (resolved) => (resolved.enabled ? { afterIdleMinutes: resolved.afterIdleMinutes, minContextTokens: resolved.minContextTokens } : undefined);

const CHAT = "chat/chat-model";
const MODEL = { provider: "chat", modelId: "chat-model" };
const OTHER = { provider: "chat", modelId: "other" };

test("a complete valid file parses unchanged", () => {
  const layer = {
    ...specified("other/summarizer", { prompt: "Summarize {{conversation}} given {{previousSummary}}", thinkingLevel: "high", failurePolicy: "native" }),
    idle: { enabled: true, afterIdleMinutes: 1.5, minContextTokens: 9 },
  };
  const written = { version: 2, default: layer, models: { [CHAT]: { idle: { enabled: false } } }, profiles: { fast: specified("a/b"), "v1.2_x-y": {} } };
  assert.deepEqual(accepted(written), written);
  assert.deepEqual(accepted({}), { version: 2 });
});

test("a file that is not JSON is reported with the line and column where the text goes wrong", () => {
  rejects("{invalid", `${SOURCE} is not valid JSON (line 1, column 2)`);
  rejects('{\n  "default": {},\n  nope\n}', `${SOURCE} is not valid JSON (line 3, column 3)`);
  rejects('{"default":', `${SOURCE} is not valid JSON (line 1, column 12)`);
  rejects("", `${SOURCE} is not valid JSON (line 1, column 1)`);
  rejects("nope", `${SOURCE} is not valid JSON`);
});

test("a file whose top level is not an object, or names a key the configuration does not have, is refused", () => {
  rejects("[]", `${SOURCE} must be object`);
  rejects("null", `${SOURCE} must be object`);
  rejects('"text"', `${SOURCE} must be object`);
  rejects({ defaults: {} }, `${SOURCE} has unknown field "defaults"`);
});

test("a file without a version is the shape of an older release and is told how to be rewritten", () => {
  const changed = `${SOURCE} has no "version" key: config version 2 changed the shape of this file and nothing is migrated: add "version": 2 and write the settings as the README shows`;
  rejects(
    '{"default":{"model":"other/summarizer","idleCompact":{"afterIdleMinutes":5}}}',
    changed,
    `${SOURCE}.default has unknown field "model"`,
    `${SOURCE}.default has unknown field "idleCompact"`,
  );
  rejects('{"version":1}', `${SOURCE}.version must be 2`);
});

test("each bad summarizer field is refused with the field's path and what it may hold", () => {
  const model = "must be an exact provider/modelId string";
  const where = `${SOURCE}.default.summarizer`;
  const placeholders = `must be a non-empty string whose placeholders are only ${PLACEHOLDERS}`;
  const cases = [
    [[], `${SOURCE}.default must be object`],
    [{ colour: "red" }, `${SOURCE}.default has unknown field "colour"`],
    [specified(7), `${where}.models.0 must be string`],
    [specified("   "), `${where}.models.0 ${model}`],
    [specified("no-slash"), `${where}.models.0 ${model}`],
    [specified("/leading"), `${where}.models.0 ${model}`],
    [specified("trailing/"), `${where}.models.0 ${model}`],
    [sameModel({ prompt: 3 }), `${where}.prompt must be string`],
    [sameModel({ prompt: "  " }), `${where}.prompt ${placeholders}`],
    [sameModel({ prompt: "keep {{unknown}}" }), `${where}.prompt ${placeholders}`],
    [sameModel({ thinkingLevel: "ultra" }), `${where}.thinkingLevel must be one of ${THINKING_LEVELS}`],
    [sameModel({ thinkingLevel: 3 }), `${where}.thinkingLevel must be one of ${THINKING_LEVELS}`],
    [{ summarizer: { mode: "custom" } }, `${where} must be an object whose "mode" is one of ${MODES}`],
    [sameModel({ failurePolicy: "retry" }), `${where}.failurePolicy must be one of "fail", "native"`],
    [{ summarizer: { mode: "native", models: ["a/b"] } }, `${where} has unknown field "models"`],
    [{ summarizer: { mode: "same-model", models: ["a/b"] } }, `${where} has unknown field "models"`],
    [{ summarizer: { mode: "specified" } }, `${where} must have required properties models`],
  ];
  for (const [layer, message] of cases) rejects({ default: layer }, message);
});

test("each bad idle value is refused with its path, and a fraction of a minute is allowed", () => {
  const idleOf = (value) => ({ default: { idle: value } });
  const where = `${SOURCE}.default.idle`;
  rejects(idleOf(true), `${where} must be object`);
  rejects(idleOf("on"), `${where} must be object`);
  rejects(idleOf([]), `${where} must be object`);
  rejects(idleOf({ every: 5 }), `${where} has unknown field "every"`);
  rejects(idleOf({ enabled: "yes" }), `${where}.enabled must be boolean`);
  for (const minutes of [0, 0.5]) rejects(idleOf({ afterIdleMinutes: minutes }), `${where}.afterIdleMinutes must be >= 1`);
  rejects(idleOf({ afterIdleMinutes: 1441 }), `${where}.afterIdleMinutes must be <= 1440`);
  for (const minutes of ["60", null]) rejects(idleOf({ afterIdleMinutes: minutes }), `${where}.afterIdleMinutes must be number`);
  for (const tokens of [0, -5]) rejects(idleOf({ minContextTokens: tokens }), `${where}.minContextTokens must be >= 1`);
  for (const tokens of [1.5, "100", null]) rejects(idleOf({ minContextTokens: tokens }), `${where}.minContextTokens must be integer`);
  assert.deepEqual(accepted(idleOf({ afterIdleMinutes: 1440 })).default.idle, { afterIdleMinutes: 1440 });
  assert.deepEqual(accepted(idleOf({})).default.idle, {});
});

test("models, providers and profiles maps refuse bad keys and bad values with the key in the message", () => {
  const modelKey = "must be an exact provider/modelId key";
  rejects({ models: [] }, `${SOURCE}.models must be object`);
  rejects({ profiles: "fast" }, `${SOURCE}.profiles must be object`);
  rejects({ models: { " chat/model": {} } }, `${SOURCE}.models. chat/model ${modelKey}`);
  rejects({ models: { "": {} } }, `${SOURCE}.models. ${modelKey}`);
  rejects({ profiles: { "fast ": {} } }, `${SOURCE}.profiles.fast  must be ${PROFILE_NAME}`);
  rejects({ models: { chatmodel: {} } }, `${SOURCE}.models.chatmodel ${modelKey}`);
  rejects({ models: { "chat/": {} } }, `${SOURCE}.models.chat/ ${modelKey}`);
  rejects({ models: { "/model": {} } }, `${SOURCE}.models./model ${modelKey}`);
  for (const name of ["native", "reset", "has space", "-leading", ".dot", "slash/name"]) {
    rejects({ profiles: { [name]: {} } }, `${SOURCE}.profiles.${name} must be ${PROFILE_NAME}`);
  }
  rejects({ profiles: { fast: 4 } }, `${SOURCE}.profiles.fast must be object`);
  rejects({ models: { [CHAT]: { summarizer: { mode: "x" } } } }, `${SOURCE}.models.${CHAT}.summarizer must be an object whose "mode" is one of ${MODES}`);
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

test("without a session choice the summarizer comes whole from the layer that sets it: project model, user model, project default, user default", () => {
  const config = {
    project: file({ models: { [CHAT]: specified("p/model") }, default: specified("pd/model", { prompt: "project {{conversation}}" }) }),
    user: file({
      models: { [CHAT]: specified("u/model", { thinkingLevel: "low" }) },
      default: specified("ud/model", { thinkingLevel: "high", failurePolicy: "native" }),
    }),
  };
  assert.deepEqual(resolveSummarizer(config, MODEL), { mode: "specified", models: ["p/model"] });
  assert.deepEqual(resolveSummarizer(config, OTHER), { mode: "specified", models: ["pd/model"], prompt: "project {{conversation}}" });
  assert.deepEqual(resolveSummarizer(config, undefined), resolveSummarizer(config, OTHER));
  assert.deepEqual(resolveSummarizer(noLayers, MODEL), { mode: "native" });
  assert.deepEqual(resolveSummarizer({ user: file({ default: idle({ enabled: true }) }), project: EMPTY_CONFIG }, MODEL), { mode: "native" });
});

test("a native summarizer is an ordinary whole unit: a higher layer beats it and nothing leaks up from below", () => {
  const nativeDefault = { project: file({ default: native }), user: file({ default: specified("u/model") }) };
  assert.deepEqual(resolveSummarizer(nativeDefault, MODEL), { mode: "native" });
  const chosenAbove = { project: file({ models: { [CHAT]: specified("p/model") }, default: native }), user: file({ default: sameModel({ prompt: "u {{conversation}}" }) }) };
  assert.deepEqual(resolveSummarizer(chosenAbove, MODEL), { mode: "specified", models: ["p/model"] });
  const onlyThinking = { project: file({ models: { [CHAT]: sameModel({ thinkingLevel: "low" }) }, default: native }), user: EMPTY_CONFIG };
  assert.deepEqual(resolveSummarizer(onlyThinking, MODEL), { mode: "same-model", thinkingLevel: "low" });
  assert.equal(interceptsCompaction(resolveSummarizer(onlyThinking, MODEL)), false, "a thinking level alone leaves compaction to pi");
  assert.equal(interceptsCompaction(resolveSummarizer(chosenAbove, MODEL)), true);
});

test("a session profile wins over every layer, the project's over the user's, and a profile can name native", () => {
  const config = {
    project: file({ profiles: { fast: specified("p/fast") }, default: specified("pd/model") }),
    user: file({
      profiles: { fast: specified("u/fast", { thinkingLevel: "low" }), slow: sameModel({ prompt: "slow {{conversation}}" }), off: native },
      models: { [CHAT]: specified("x/y", { failurePolicy: "native" }) },
    }),
  };
  assert.deepEqual(resolveSummarizer(config, MODEL, { profile: "fast" }), { mode: "specified", models: ["p/fast"] });
  assert.deepEqual(resolveSummarizer(config, MODEL, { profile: "slow" }), { mode: "same-model", prompt: "slow {{conversation}}" });
  assert.deepEqual(resolveSummarizer(config, MODEL, { profile: "off" }), { mode: "native" });
  assert.deepEqual(resolveSummarizer(config, MODEL, { profile: "gone" }), { mode: "specified", models: ["x/y"], failurePolicy: "native" });
  assert.deepEqual([hasProfile(config, "fast"), hasProfile(config, "slow"), hasProfile(config, "gone"), hasProfile(config, "native")], [true, true, false, false]);
  assert.equal(hasProfile({ project: file({ profiles: { only: {} } }), user: EMPTY_CONFIG }, "only"), true);
});

test("idle compaction is off unless some layer configures it, and it reads the defaults for unset fields", () => {
  assert.equal(policy(resolveIdle(noLayers, MODEL)), undefined);
  assert.equal(policy(resolveIdle({ user: file({ default: specified("u/model") }), project: EMPTY_CONFIG }, MODEL)), undefined);
  assert.deepEqual(policy(resolveIdle({ user: file({ default: idle({ enabled: true }) }), project: EMPTY_CONFIG }, MODEL)), {
    afterIdleMinutes: DEFAULT_SETTINGS.idle.afterIdleMinutes,
    minContextTokens: DEFAULT_SETTINGS.idle.minContextTokens,
  });
  assert.deepEqual(policy(resolveIdle({ user: file({ default: idle({ afterIdleMinutes: 5 }) }), project: EMPTY_CONFIG }, MODEL)), {
    afterIdleMinutes: 5,
    minContextTokens: DEFAULT_SETTINGS.idle.minContextTokens,
  });
});

test("idle settings merge field by field from the highest layer that sets each one", () => {
  const config = {
    project: file({ models: { [CHAT]: idle({ afterIdleMinutes: 10 }) }, default: idle({ minContextTokens: 77 }) }),
    user: file({ models: { [CHAT]: idle({ afterIdleMinutes: 20, minContextTokens: 5 }) }, default: idle({ enabled: true }) }),
  };
  assert.deepEqual(policy(resolveIdle(config, MODEL)), { afterIdleMinutes: 10, minContextTokens: 5 });
  assert.deepEqual(policy(resolveIdle(config, OTHER)), { afterIdleMinutes: DEFAULT_SETTINGS.idle.afterIdleMinutes, minContextTokens: 77 });
  assert.deepEqual(policy(resolveIdle(config, undefined)), { afterIdleMinutes: DEFAULT_SETTINGS.idle.afterIdleMinutes, minContextTokens: 77 });
});

test("a layer that turns idle compaction off wins over the layers below it, and one above that turns it on wins in turn", () => {
  const off = { project: file({ default: idle({ enabled: false }) }), user: file({ default: idle({ afterIdleMinutes: 5 }) }) };
  assert.equal(policy(resolveIdle(off, MODEL)), undefined);
  const overridden = { project: file({ models: { [CHAT]: idle({ enabled: true }) }, default: idle({ enabled: false }) }), user: EMPTY_CONFIG };
  assert.notEqual(policy(resolveIdle(overridden, MODEL)), undefined);
  assert.equal(policy(resolveIdle(overridden, OTHER)), undefined);
});

test("a native summarizer never changes idle compaction: lower layers still enable it and the layer's own idle settings still apply", () => {
  const nativeFirst = { project: file({ default: native }), user: file({ default: idle({ enabled: true }) }) };
  assert.deepEqual(policy(resolveIdle(nativeFirst, MODEL)), { afterIdleMinutes: DEFAULT_SETTINGS.idle.afterIdleMinutes, minContextTokens: DEFAULT_SETTINGS.idle.minContextTokens });
  const configuredAbove = { project: file({ models: { [CHAT]: idle({ afterIdleMinutes: 3 }) }, default: native }), user: file({ default: idle({ minContextTokens: 8 }) }) };
  assert.deepEqual(policy(resolveIdle(configuredAbove, MODEL)), { afterIdleMinutes: 3, minContextTokens: 8 });
  const nativeWithIdle = { project: file({ default: idle({ afterIdleMinutes: 4 }, native) }), user: EMPTY_CONFIG };
  assert.deepEqual(policy(resolveIdle(nativeWithIdle, MODEL)), { afterIdleMinutes: 4, minContextTokens: DEFAULT_SETTINGS.idle.minContextTokens });
});

test("a named session profile adds a layer to idle compaction, and a profile without idle settings changes nothing", () => {
  const config = {
    project: file({ profiles: { quick: idle({ afterIdleMinutes: 2 }) } }),
    user: file({ profiles: { lazy: specified("u/model") }, default: idle({ afterIdleMinutes: 30, minContextTokens: 9 }) }),
  };
  assert.deepEqual(policy(resolveIdle(config, MODEL, { profile: "quick" })), { afterIdleMinutes: 2, minContextTokens: 9 });
  assert.deepEqual(policy(resolveIdle(config, MODEL, { profile: "lazy" })), { afterIdleMinutes: 30, minContextTokens: 9 });
  assert.deepEqual(policy(resolveIdle(config, MODEL, { profile: "gone" })), { afterIdleMinutes: 30, minContextTokens: 9 });
});

test("the source named for an idle setting is the layer that sets it, highest first", () => {
  const config = {
    project: file({ models: { [CHAT]: idle({ enabled: true }) }, default: idle({ enabled: true }), profiles: { quick: idle({ afterIdleMinutes: 2 }) } }),
    user: file({ models: { [CHAT]: idle({ enabled: true }) }, profiles: { slow: idle({ enabled: false }), plain: {} } }),
  };
  assert.equal(describeIdleSource(config, MODEL, { profile: "quick" }), "session profile quick");
  assert.equal(describeIdleSource(config, MODEL, { profile: "slow" }), "session profile slow");
  assert.equal(describeIdleSource(config, MODEL, { profile: "plain" }), `project models.${CHAT}`);
  assert.equal(describeIdleSource(config, MODEL), `project models.${CHAT}`);
  assert.equal(describeIdleSource({ project: EMPTY_CONFIG, user: config.user }, MODEL), `models.${CHAT}`);
  assert.equal(describeIdleSource({ project: file({ default: idle({ enabled: true }) }), user: EMPTY_CONFIG }, OTHER), "project default");
  assert.equal(describeIdleSource({ project: file({ default: idle({ enabled: true }) }), user: EMPTY_CONFIG }, undefined), "project default");
});

test("providers and a session's own overrides are named as sources too, and the user default and a native summarizer are not", () => {
  const providers = { project: file({ providers: { chat: idle({ enabled: true }) } }), user: file({ providers: { chat: idle({ enabled: true }) } }) };
  assert.equal(describeIdleSource(providers, MODEL), "project providers.chat");
  assert.equal(describeIdleSource({ project: EMPTY_CONFIG, user: providers.user }, MODEL), "providers.chat");
  const session = { project: EMPTY_CONFIG, user: file({ models: { [CHAT]: idle({ enabled: true }) }, sessions: { s1: { label: "one", memoryDir: "dir", overrides: idle({ afterIdleMinutes: 3 }) } } }) };
  assert.equal(describeIdleSource(session, MODEL, { sessionId: "s1" }), "session overrides");
  assert.equal(describeIdleSource(session, MODEL, { sessionId: "other" }), `models.${CHAT}`);
  const nativeDefault = { project: file({ default: native }), user: file({ default: idle({ enabled: true }) }) };
  assert.equal(describeIdleSource(nativeDefault, MODEL), undefined);
  assert.equal(describeIdleSource({ project: file({ models: { [CHAT]: native } }), user: EMPTY_CONFIG }, MODEL), undefined);
  assert.equal(describeIdleSource(noLayers, MODEL), undefined);
});
