import { Type } from "typebox";
import type { TSchema } from "typebox";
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
import type { ConfigFile, ProjectConfigFile } from "./config-schema.ts";

export type ConfigScope = "user" | "project";

export interface ConfigIssue {
  path: readonly string[];
  message: string;
}

export type ConfigParseResult<File = ConfigFile> = { ok: true; value: File } | { ok: false; errors: readonly ConfigIssue[] };

type ValidationError = ReturnType<typeof Value.Errors>[number];

export const CONFIG_SHAPE_CHANGED =
  'config version 2 changed the shape of this file and nothing is migrated: add "version": 2 and write the settings as the README shows';

const placeholders = (names: readonly string[]): string => {
  const written = names.map((name) => `{{${name}}}`);
  return `${written.slice(0, -1).join(", ")} or ${written[written.length - 1]}`;
};

const SESSION_ID_PHRASE = "a pi session id of letters, digits, dot, underscore and hyphen";

const MAP_KEY_PHRASES: Readonly<Record<string, string>> = {
  models: "an exact provider/modelId key",
  providers: "a provider id without a slash or space",
  profiles: "a profile name of letters, digits, dot, underscore and hyphen, other than native or reset",
  sessions: SESSION_ID_PHRASE,
};

const PATTERN_PHRASES: Readonly<Record<string, string>> = {
  [PATTERNS.model]: "an exact provider/modelId string",
  [PATTERNS.sessionId]: SESSION_ID_PHRASE,
  [PATTERNS.nonEmpty]: "a non-empty string",
  [PATTERNS.prompt]: `a non-empty string whose placeholders are only ${placeholders(PROMPT_PLACEHOLDERS)}`,
  [PATTERNS.notice]: `a non-empty string whose placeholders are only ${placeholders(NOTICE_PLACEHOLDERS)}`,
};

const MODES = SummarizerSchema.anyOf.map((branch) => branch.properties.mode.const);

const CAP_PROBE_SCHEMA = Type.Array(Type.Null());
const CAP_PROBE_VALUE: readonly number[] = Array.from({ length: 64 }, () => 0);

const typeboxErrorCap = (): number => Value.Errors(CAP_PROBE_SCHEMA, CAP_PROBE_VALUE).length;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const withPath = (source: string, path: readonly string[]): string => [source, ...path].join(".");

interface Located {
  pointer: string;
  schemaPath: string;
  path: readonly string[];
}

type Site = { kind: "node"; at: Located } | { kind: "extra"; path: readonly string[]; key: string };

interface Report {
  issues: ConfigIssue[];
  capped: boolean;
}

function childSchema(schema: TSchema, key: string): { schema: TSchema; step: string } | undefined {
  if (Type.IsObject(schema)) return Object.hasOwn(schema.properties, key) ? { schema: schema.properties[key], step: `/properties/${key}` } : undefined;
  if (!Type.IsRecord(schema)) return undefined;
  const pattern = Type.RecordPattern(schema);
  return new RegExp(pattern, "u").test(key) ? { schema: Type.RecordValue(schema), step: `/patternProperties/${pattern}` } : undefined;
}

const isClosed = (schema: TSchema): boolean => "additionalProperties" in schema && schema.additionalProperties === false;

function sitesOf(schema: TSchema, value: unknown, at: Located): Site[] {
  const here: Site = { kind: "node", at };
  if (Type.IsArray(schema) && Array.isArray(value)) {
    const items = value.flatMap((item: unknown, index) =>
      sitesOf(schema.items, item, { pointer: `${at.pointer}/${index}`, schemaPath: `${at.schemaPath}/items`, path: [...at.path, String(index)] }),
    );
    return [here, ...items];
  }
  if (!isRecord(value)) return [here];
  const children = Object.entries(value).flatMap(([key, child]): Site[] => {
    const next = childSchema(schema, key);
    if (next !== undefined) {
      return sitesOf(next.schema, child, { pointer: `${at.pointer}/${key}`, schemaPath: `${at.schemaPath}${next.step}`, path: [...at.path, key] });
    }
    return isClosed(schema) ? [{ kind: "extra", path: at.path, key }] : [];
  });
  return [here, ...children];
}

function unknownKey(path: readonly string[], key: string, source: string): ConfigIssue {
  if (path.length === 1 && Object.hasOwn(MAP_KEY_PHRASES, path[0])) {
    return { path: [...path, key], message: `${withPath(source, [...path, key])} must be ${MAP_KEY_PHRASES[path[0]]}` };
  }
  const hint = path.length === 0 && key === "sessions" ? ": sessions are kept in the user file only" : "";
  return { path, message: `${withPath(source, path)} has unknown field ${JSON.stringify(key)}${hint}` };
}

function describe(error: ValidationError, path: readonly string[], source: string): ConfigIssue {
  const at = withPath(source, path);
  if (error.keyword === "required" && path.length === 0) return { path, message: `${source} has no "version" key: ${CONFIG_SHAPE_CHANGED}` };
  if (error.keyword === "const") return { path, message: `${at} must be ${JSON.stringify(error.params.allowedValue)}` };
  if (error.keyword === "enum") return { path, message: `${at} must be one of ${error.params.allowedValues.map((value) => JSON.stringify(value)).join(", ")}` };
  if (error.keyword === "pattern") return { path, message: `${at} must be ${PATTERN_PHRASES[String(error.params.pattern)]}` };
  return { path, message: `${at} ${error.message}` };
}

const isImpliedByConst = (error: ValidationError, all: readonly ValidationError[]): boolean =>
  error.keyword === "type" && all.some((other) => other.keyword === "const" && other.instancePath === error.instancePath);

const isDescribed = (error: ValidationError, all: readonly ValidationError[]): boolean =>
  error.keyword !== "boolean" && error.keyword !== "additionalProperties" && !isImpliedByConst(error, all);

function reportOf(schema: TSchema, value: unknown, source: string, base: readonly string[]): Report {
  const errors = Value.Errors(schema, value);
  const issues = sitesOf(schema, value, { pointer: "", schemaPath: "#", path: base }).flatMap((site): ConfigIssue[] => {
    if (site.kind === "extra") return [unknownKey(site.path, site.key, source)];
    const { at } = site;
    return errors
      .filter((error) => error.instancePath === at.pointer && error.schemaPath === at.schemaPath && isDescribed(error, errors))
      .map((error) => describe(error, at.path, source));
  });
  return { issues, capped: errors.length >= typeboxErrorCap() };
}

function layerPaths(root: unknown): string[][] {
  if (!isRecord(root)) return [];
  const entries = (map: string, tail: string[]): string[][] => {
    const entry = root[map];
    return isRecord(entry) ? Object.keys(entry).map((key) => [map, key, ...tail]) : [];
  };
  return [["default"], ...entries("providers", []), ...entries("models", []), ...entries("profiles", []), ...entries("sessions", ["overrides"])];
}

function summarizerReports(root: unknown, source: string): Report[] {
  return layerPaths(root).flatMap((layer): Report[] => {
    const path = [...layer, "summarizer"];
    const node = path.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), root);
    if (node === undefined) return [];
    const branch = SummarizerSchema.anyOf.find((candidate) => isRecord(node) && candidate.properties.mode.const === node.mode);
    if (branch === undefined) {
      const modes = MODES.map((mode) => JSON.stringify(mode)).join(", ");
      return [{ issues: [{ path, message: `${withPath(source, path)} must be an object whose "mode" is one of ${modes}` }], capped: false }];
    }
    return [reportOf(branch, node, source, path)];
  });
}

export function checkConfig(value: unknown, source: string, scope: "project"): ConfigParseResult<ProjectConfigFile>;
export function checkConfig(value: unknown, source: string, scope: ConfigScope): ConfigParseResult;
export function checkConfig(value: unknown, source: string, scope: ConfigScope): ConfigParseResult {
  if (scope === "user" && Value.Check(ConfigFileSchema, value)) return { ok: true, value };
  if (scope === "project" && Value.Check(ProjectConfigFileSchema, value)) return { ok: true, value };
  const shape = scope === "user" ? ConfigFileShapeSchema : ProjectConfigFileShapeSchema;
  const reports = [reportOf(shape, value, source, []), ...summarizerReports(value, source)];
  const issues = reports.flatMap((report) => report.issues);
  const more: ConfigIssue = { path: [], message: `${source} may have more errors than these; fix these first` };
  return { ok: false, errors: reports.some((report) => report.capped) ? [...issues, more] : issues };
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

export function parseConfig(text: string, source: string, scope: "project"): ConfigParseResult<ProjectConfigFile>;
export function parseConfig(text: string, source: string, scope: ConfigScope): ConfigParseResult;
export function parseConfig(text: string, source: string, scope: ConfigScope): ConfigParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [{ path: [], message: `${source} is not valid JSON${jsonErrorLocation(text, error)}` }] };
  }
  return checkConfig(raw, source, scope);
}
