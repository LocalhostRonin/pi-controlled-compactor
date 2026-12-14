import { Value } from "typebox/value";
import {
  ConfigFileSchema,
  ConfigFileShapeSchema,
  NOTICE_PLACEHOLDERS,
  PATTERNS,
  ProjectConfigFileSchema,
  ProjectConfigFileShapeSchema,
  PROMPT_PLACEHOLDERS,
  SummarizerSchema,
} from "./config-schema.ts";
import type { ConfigFile } from "./config-schema.ts";

export type ConfigScope = "user" | "project";

export interface ConfigIssue {
  path: readonly string[];
  message: string;
}

export type ConfigParseResult = { ok: true; value: ConfigFile } | { ok: false; errors: readonly ConfigIssue[] };

type ValidationError = ReturnType<typeof Value.Errors>[number];

export const CONFIG_SHAPE_CHANGED =
  'config version 2 changed the shape of this file and nothing is migrated: add "version": 2 and write the settings as the README shows';

const placeholders = (names: readonly string[]): string => {
  const written = names.map((name) => `{{${name}}}`);
  return `${written.slice(0, -1).join(", ")} or ${written[written.length - 1]}`;
};

const MAP_KEY_PHRASES: Readonly<Record<string, string>> = {
  models: "an exact provider/modelId key",
  providers: "a provider id without a slash or space",
  profiles: "a profile name of letters, digits, dot, underscore and hyphen, other than native or reset",
  sessions: "a pi session id of letters, digits, dot, underscore and hyphen",
};

const PATTERN_PHRASES: Readonly<Record<string, string>> = {
  [PATTERNS.model]: "an exact provider/modelId string",
  [PATTERNS.nonEmpty]: "a non-empty string",
  [PATTERNS.prompt]: `a non-empty string whose placeholders are only ${placeholders(PROMPT_PLACEHOLDERS)}`,
  [PATTERNS.notice]: `a non-empty string whose placeholders are only ${placeholders(NOTICE_PLACEHOLDERS)}`,
};

const MODES = SummarizerSchema.anyOf.map((branch) => branch.properties.mode.const);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const withPath = (source: string, path: readonly string[]): string => [source, ...path].join(".");

function locate(pointer: string, root: unknown): { path: string[]; node: unknown } {
  const path: string[] = [];
  let rest = pointer;
  let node = root;
  while (rest !== "") {
    const children: Array<[string, unknown]> = typeof node === "object" && node !== null ? Object.entries(node) : [];
    const match = children
      .filter(([key]) => rest === `/${key}` || rest.startsWith(`/${key}/`))
      .sort(([a], [b]) => b.length - a.length)
      .at(0);
    const [key, child] = match ?? [rest.slice(1).split("/")[0], undefined];
    path.push(key);
    rest = rest.slice(key.length + 1);
    node = child;
  }
  return { path, node };
}

function unknownKey(path: readonly string[], key: string, source: string): ConfigIssue {
  if (path.length === 1 && Object.hasOwn(MAP_KEY_PHRASES, path[0])) {
    return { path: [...path, key], message: `${withPath(source, [...path, key])} must be ${MAP_KEY_PHRASES[path[0]]}` };
  }
  const hint = path.length === 0 && key === "sessions" ? ": sessions are kept in the user file only" : "";
  return { path, message: `${withPath(source, path)} has unknown field ${JSON.stringify(key)}${hint}` };
}

function describe(error: ValidationError, node: unknown, source: string, base: readonly string[]): ConfigIssue[] {
  const path = [...base, ...locate(error.instancePath, node).path];
  const at = withPath(source, path);
  if (error.keyword === "additionalProperties") return error.params.additionalProperties.map((key) => unknownKey(path, key, source));
  if (error.keyword === "required" && path.length === 0) return [{ path, message: `${source} has no "version" key: ${CONFIG_SHAPE_CHANGED}` }];
  if (error.keyword === "const") return [{ path, message: `${at} must be ${JSON.stringify(error.params.allowedValue)}` }];
  if (error.keyword === "enum") return [{ path, message: `${at} must be one of ${error.params.allowedValues.map((value) => JSON.stringify(value)).join(", ")}` }];
  if (error.keyword === "pattern") return [{ path, message: `${at} must be ${PATTERN_PHRASES[String(error.params.pattern)]}` }];
  return [{ path, message: `${at} ${error.message}` }];
}

const isImpliedByConst = (error: ValidationError, all: readonly ValidationError[]): boolean =>
  error.keyword === "type" && all.some((other) => other.keyword === "const" && other.instancePath === error.instancePath);

export function describeErrors(errors: readonly ValidationError[], node: unknown, source: string, base: readonly string[]): ConfigIssue[] {
  return errors
    .filter((error) => error.keyword !== "boolean" && !isImpliedByConst(error, errors))
    .flatMap((error) => describe(error, node, source, base));
}

function layerPaths(root: unknown): string[][] {
  if (!isRecord(root)) return [];
  const entries = (map: string, tail: string[]): string[][] => {
    const entry = root[map];
    return isRecord(entry) ? Object.keys(entry).map((key) => [map, key, ...tail]) : [];
  };
  return [["default"], ...entries("providers", []), ...entries("models", []), ...entries("profiles", []), ...entries("sessions", ["overrides"])];
}

function summarizerIssues(root: unknown, source: string): ConfigIssue[] {
  return layerPaths(root).flatMap((layer) => {
    const path = [...layer, "summarizer"];
    const node = path.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), root);
    if (node === undefined) return [];
    const branch = SummarizerSchema.anyOf.find((candidate) => isRecord(node) && candidate.properties.mode.const === node.mode);
    if (branch === undefined) {
      const modes = MODES.map((mode) => JSON.stringify(mode)).join(", ");
      return [{ path, message: `${withPath(source, path)} must be an object whose "mode" is one of ${modes}` }];
    }
    return describeErrors(Value.Errors(branch, node), node, source, path);
  });
}

export function checkConfig(value: unknown, source: string, scope: ConfigScope): ConfigParseResult {
  if (Value.Check(scope === "user" ? ConfigFileSchema : ProjectConfigFileSchema, value)) return { ok: true, value };
  const shape = scope === "user" ? ConfigFileShapeSchema : ProjectConfigFileShapeSchema;
  return { ok: false, errors: [...describeErrors(Value.Errors(shape, value), value, source, []), ...summarizerIssues(value, source)] };
}

function jsonErrorLocation(text: string, error: unknown): string {
  const message = String(error);
  const position = /\bposition (\d+)/.exec(message);
  const atEnd = /end of JSON input/i.test(message);
  if (!position && !atEnd) return "";
  const offset = position ? Math.min(Number(position[1]), text.length) : text.length;
  const before = text.slice(0, offset).split("\n");
  return ` (line ${before.length}, column ${before[before.length - 1].length + 1})`;
}

export function parseConfig(text: string, source: string, scope: ConfigScope): ConfigParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [{ path: [], message: `${source} is not valid JSON${jsonErrorLocation(text, error)}` }] };
  }
  return checkConfig(raw, source, scope);
}
