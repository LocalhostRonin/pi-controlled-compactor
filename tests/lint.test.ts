import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import bannedMembers from "../lint/banned-members.mjs";
import layerImports from "../lint/layer-imports.mjs";
import noStackedDocBlocks from "../lint/no-stacked-doc-blocks.mjs";
import noUnlistedComments from "../lint/no-unlisted-comments.mjs";
import { PI_ALLOWED_IMPORTS, PI_REGISTRARS } from "../lint/pi-surface.mjs";

// Typed lint has a cold start (the TypeScript program is built on the first file), so each test gets a long timeout.
const LINT_TIMEOUT_MS = 30_000;

const root = resolve(import.meta.dirname, "..");

// One fixture path for every in-memory src snippet: the default project serves at most 8 distinct files.
const PROBE_FILE = "src/probe.ts";

const OTHER_EXTENSION_PROBE_FILES = ["src/probe.mts", "src/probe.cts", "src/probe.tsx"];

// A real file of each layer: typed lint serves an on-disk file from the repo's own project, so these do not count against the default project's 8.
const CORE_FILE = "src/core/config-resolve.ts";
const STORE_FILE = "src/store/config-files.ts";
const PI_FILE = "src/pi/summary-adapter.ts";
const ROOT_FILE = "src/index.ts";

// The one file allowed to call setTimeout, and the adapter: the one file that registers with pi, names its raw contexts and calls its compact member. On-disk files, so they do not count against the default project's 8 either.
const TIMER_OWNER_FILE = "src/pi/idle-compact.ts";
const ADAPTER_FILE = "src/pi/extension.ts";
const DIAGNOSTIC_FILE = "src/pi/diagnostic.ts";
const LAYER_FILES = [CORE_FILE, STORE_FILE, PI_FILE, DIAGNOSTIC_FILE, TIMER_OWNER_FILE, ADAPTER_FILE, ROOT_FILE, PROBE_FILE];

const LAYER_RULE = "local/layer-imports";
const MEMBERS_RULE = "local/banned-members";
const PI_IMPORTS_RULE = "local/pi-imports";
const GLOBALS_RULE = "no-restricted-globals";
const SYNTAX_RULE = "no-restricted-syntax";

// The repo config, with type information for the in-memory fixtures served by the tsconfig's default project.
const eslint = new ESLint({
  cwd: root,
  overrideConfig: [
    {
      files: ["src/**/*.{ts,tsx,mts,cts}"],
      languageOptions: {
        parserOptions: {
          projectService: { allowDefaultProject: [PROBE_FILE, ...OTHER_EXTENSION_PROBE_FILES], defaultProject: "tsconfig.json" },
        },
      },
    },
  ],
});

async function lint(code: string, filePath = PROBE_FILE): Promise<ESLint.LintResult["messages"]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages;
}

function ruleIds(messages: ESLint.LintResult["messages"]): Array<string | null> {
  return messages.map((message) => message.ruleId);
}

async function expectBanned(code: string, filePath: string, ruleId: string, messageText: string): Promise<void> {
  const messages = await lint(code, filePath);
  expect(
    messages.some((message) => message.ruleId === ruleId && message.message.includes(messageText)),
    `${filePath}: ${code}${JSON.stringify(messages.map((message) => [message.ruleId, message.message]))}`,
  ).toBe(true);
}

const BAN_RULES = new Set(["no-restricted-imports", SYNTAX_RULE, GLOBALS_RULE, MEMBERS_RULE, LAYER_RULE, PI_IMPORTS_RULE]);

async function expectClear(code: string, filePath: string): Promise<void> {
  const restricted = (await lint(code, filePath)).filter((message) => message.ruleId !== null && BAN_RULES.has(message.ruleId));
  expect(restricted.map((message) => message.message), `${filePath}: ${code}`).toEqual([]);
}

interface BanCase {
  code: string;
  ruleId: string;
  message: string;
}

// One statement per line, so a report's line names the statement that earned it.
async function messagesByLine(lines: string[], filePath: string, header: string[] = []): Promise<ESLint.LintResult["messages"][]> {
  const messages = await lint([...header, ...lines, ""].join("\n"), filePath);
  expect(messages.filter((message) => message.fatal), `${filePath}: parse errors`).toEqual([]);
  expect(
    messages.filter((message) => message.ruleId === MEMBERS_RULE && message.line <= header.length),
    `${filePath}: a member ban fired in the header`,
  ).toEqual([]);
  return lines.map((_line, index) => messages.filter((message) => message.line === header.length + index + 1));
}

async function banCaseFailures(cases: BanCase[], filePath: string, header: string[] = []): Promise<string[]> {
  const perLine = await messagesByLine(cases.map((banCase) => banCase.code), filePath, header);
  return cases.flatMap((banCase, index) => {
    const reports = perLine[index].filter((message) => message.ruleId === banCase.ruleId);
    if (reports.length === 1 && reports[0].message.includes(banCase.message)) return [];
    return [`${filePath}: ${banCase.code}  ->  ${JSON.stringify(perLine[index].map((message) => [message.ruleId, message.message]))}`];
  });
}

function listTree(directory: string): string[] {
  const names: string[] = [];
  const visit = (relativeDirectory: string): void => {
    for (const entry of readdirSync(resolve(directory, relativeDirectory), { withFileTypes: true })) {
      const name = posix.join(relativeDirectory, entry.name);
      names.push(name);
      if (entry.isDirectory()) visit(name);
    }
  };
  visit("");
  return names;
}

function importForms(specifier: string, tag: string): string[] {
  const quoted = JSON.stringify(specifier);
  const forms: Array<(id: string) => string> = [
    (id) => `import { ${id} } from ${quoted};\n`,
    (id) => `import ${id} from ${quoted};\n`,
    (id) => `import * as ${id} from ${quoted};\n`,
    () => `import ${quoted};\n`,
    (id) => `import type { ${id} } from ${quoted};\n`,
    (id) => `import { type ${id} } from ${quoted};\n`,
    () => `export * from ${quoted};\n`,
    (id) => `export * as ${id} from ${quoted};\n`,
    (id) => `export { ${id} } from ${quoted};\n`,
    (id) => `export type { ${id} } from ${quoted};\n`,
    (id) => `import ${id} = require(${quoted});\n`,
    (id) => `export import ${id} = require(${quoted});\n`,
  ];
  return forms.map((form, index) => form(`${tag}${index}`));
}

const COMPACTION_MESSAGE = "Only src/pi/extension.ts, the adapter, calls pi's compact member.";
const REGISTRAR_MESSAGE = "Only src/pi/extension.ts, the adapter, registers with pi";
const PI_IMPORT_MESSAGE = "Outside src/pi/extension.ts, import from @earendil-works/* only the names listed in lint/pi-surface.mjs";
const PROCESS_MESSAGE = "process is read only under src/store/";
const ADAPTER_IMPORT_MESSAGE = "it is the adapter, the one file that registers with pi";
const REDECLARED_MESSAGE = "Do not re-declare pi's compaction trigger";
const TIMER_MESSAGE = "Timers live only in the idle scheduler, src/pi/idle-compact.ts.";
const LOADER_MESSAGE = "Imports are static: loading a module by name";
const FILE_MESSAGE = "Files are read and written only under src/store/.";
const MAPPED_MESSAGE = "A mapped type with an as clause renames members";
const WINDOW_RULE = "local/window-brand";
const WINDOW_MESSAGE = "The ContextWindow brand is made only by src/pi/model-window.ts";
const WINDOW_PRODUCER_FILE = "src/pi/model-window.ts";

// The import line of a src fixture, written relative to the fixture's own directory.
function windowImport(filePath: string, alias?: string): string {
  const specifier = posix.relative(posix.dirname(filePath), "src/core/config-resolve.ts");
  const named = alias === undefined ? "ContextWindow" : `ContextWindow as ${alias}`;
  return `import type { ${named} } from ${JSON.stringify(specifier.startsWith(".") ? specifier : `./${specifier}`)};\n`;
}

interface WindowForgery {
  title: string;
  code: string;
  alias?: string;
}

// Every way found to make a ContextWindow out of a plain number without a cast: the type checker trusts a predicate or an assertion signature. The generic forms take number | T, since no-unnecessary-type-parameters already refuses a T used once.
const WINDOW_FORGERIES: WindowForgery[] = [
  { title: "a type predicate", code: "export const forge = (tokens: number): tokens is ContextWindow => tokens > 0;\n" },
  {
    title: "an assertion signature",
    code: 'export function forge(tokens: number): asserts tokens is ContextWindow {\n  if (tokens < 1) throw new Error("no");\n}\n',
  },
  {
    title: "a predicate on the brand or undefined",
    code: "export const forge = (tokens: number | undefined): tokens is ContextWindow | undefined => tokens !== 0;\n",
  },
  {
    title: "a predicate through a local alias",
    code: "type Window = ContextWindow;\nexport const forge = (tokens: number): tokens is Window => tokens > 0;\n",
  },
  {
    title: "a predicate through a renamed import",
    alias: "Brand",
    code: "export const forge = (tokens: number): tokens is Brand => tokens > 0;\n",
  },
  {
    title: "a predicate inline in a callback",
    code: "export const forged = [1, 2].filter((tokens): tokens is ContextWindow => tokens > 0);\n",
  },
  { title: "a function type with a predicate", code: "export type Forge = (tokens: number) => tokens is ContextWindow;\n" },
  {
    title: "a generic predicate called with the brand",
    code: [
      "const guard = <T>(value: number | T): value is T => value !== undefined;",
      "export const forged = (tokens: number): ContextWindow | undefined => (guard<ContextWindow>(tokens) ? tokens : undefined);",
      "",
    ].join("\n"),
  },
  {
    title: "a generic assertion function called with the brand",
    code: [
      "function check<T>(_value: number | T): asserts _value is T {}",
      "export const forged = (tokens: number): ContextWindow => {",
      "  check<ContextWindow>(tokens);",
      "  return tokens;",
      "};",
      "",
    ].join("\n"),
  },
  {
    title: "a generic predicate instantiated with the brand and passed on",
    code: [
      "const guard = <T>(value: number | T): value is T => value !== undefined;",
      "export const forged = [1, 2].filter(guard<ContextWindow>);",
      "",
    ].join("\n"),
  },
];

const WINDOW_CASTS: Array<[string, string]> = [
  ["@typescript-eslint/no-unsafe-type-assertion", "export const forge = (tokens: number): ContextWindow => tokens as ContextWindow;\n"],
  ["@typescript-eslint/no-unsafe-type-assertion", "export const forge = (tokens: number): ContextWindow => tokens as unknown as ContextWindow;\n"],
  ["@typescript-eslint/no-unsafe-type-assertion", "export const forge = (tokens: number): ContextWindow => <ContextWindow>tokens;\n"],
  ["@typescript-eslint/no-unsafe-return", 'export const forge = (tokens: number): ContextWindow => JSON.parse(String(tokens));\n'],
];

// What the brand is for: take it as a parameter, count it, narrow a value that already has it, and keep using predicates for other types.
const WINDOW_LEGITIMATE_USES = [
  "export const double = (window: ContextWindow): number => window * 2;\n",
  "export const count = (windows: readonly ContextWindow[]): number => windows.length;\n",
  'export const isText = (value: unknown): value is string => typeof value === "string";\n',
  [
    "const present = <T>(value: T | undefined): value is T => value !== undefined;",
    "export const defined = (values: Array<number | undefined>): number[] => values.filter(present);",
    "",
  ].join("\n"),
  [
    "const present = <T>(value: T | undefined): value is T => value !== undefined;",
    "export const keep = (window: ContextWindow | undefined): ContextWindow | undefined => (present(window) ? window : undefined);",
    "",
  ].join("\n"),
  [
    "const present = <T>(value: T | undefined): value is T => value !== undefined;",
    "export const keepOne = (window: ContextWindow | undefined): ContextWindow | undefined => (present<ContextWindow>(window) ? window : undefined);",
    "",
  ].join("\n"),
];

const COMPACTION_HEADER = [
  'import * as pi from "@earendil-works/pi-coding-agent";',
  'import { compact, type AgentSession, type ExtensionCommandContext, type ExtensionContext, type ExtensionContextActions, type ExtensionToolContext, type RpcClient } from "@earendil-works/pi-coding-agent";',
  "interface Sub extends ExtensionContext { extra: number }",
  'type Triggerable = Pick<ExtensionContext, "compact">;',
  'type Trigger = ExtensionContext["compact"];',
  "type ContextKey = keyof ExtensionContext;",
  "declare const ctx: ExtensionContext;",
  "declare const maybe: ExtensionContext | undefined;",
  "declare const command: ExtensionCommandContext;",
  "declare const toolContext: ExtensionToolContext;",
  "declare const actions: ExtensionContextActions;",
  "declare const session: AgentSession;",
  "declare const client: RpcClient;",
  "declare const sub: Sub;",
  "declare const picked: Triggerable;",
  "declare const wrapper: { inner: ExtensionContext };",
  "declare const wrappers: ExtensionContext[];",
  'declare const key: "compact";',
  'declare const unionKey: "compact" | "cwd";',
  "declare const anyKey: ContextKey;",
  'declare const mapped: { [K in "compact"]: () => void };',
  'declare const recorded: Record<"compact", () => void>;',
];

// Every way to reach the member that pi declares as compact: the type checker resolves each to that declaration.
const COMPACTION_REACHED = [
  "ctx.compact();",
  "maybe?.compact();",
  "ctx.compact?.();",
  'ctx["compact"]();',
  "ctx[`compact`]();",
  "ctx[key]();",
  "void ctx[unionKey];",
  "void ctx[anyKey];",
  "ctx.compact.call(ctx);",
  "const bound = ctx.compact.bind(ctx); void bound;",
  "const handler = ctx.compact; void handler;",
  "void [ctx.compact];",
  "const { compact: renamed } = ctx; void renamed;",
  "const { compact } = ctx; void compact;",
  "const { [key]: computed } = ctx; void computed;",
  'const { "compact": quoted } = ctx; void quoted;',
  "const { compact = () => undefined } = ctx; void compact;",
  "const fromParameter = ({ compact: c }: ExtensionContext): void => void c; void fromParameter;",
  "const { inner: { compact: nested } } = wrapper; void nested;",
  "let target: unknown; ({ compact: target } = ctx); void target;",
  "let compact: unknown; ({ compact } = ctx); void compact;",
  'let target: unknown; ({ "compact": target } = ctx); void target;',
  "let target: unknown; ({ [key]: target } = ctx); void target;",
  "let target: unknown; ({ inner: { compact: target } } = wrapper); void target;",
  'let target: unknown; ({ inner: { "compact": target } } = wrapper); void target;',
  "let target: unknown; for ({ compact: target } of wrappers) void target;",
  'let target: unknown; for ({ "compact": target } of wrappers) void target;',
  "picked.compact();",
  "({ ...ctx }).compact();",
  "const { cwd, ...rest } = ctx; void cwd; rest.compact();",
  "sub.compact();",
  "const through = <T extends ExtensionContext>(value: T): void => value.compact(); void through;",
  "command.compact();",
  "toolContext.compact();",
  "actions.compact();",
  "void session.compact();",
  "void client.compact();",
  "wrappers.forEach((c) => c.compact());",
  'maybe?.["compact"]?.();',
  "const through = <K extends ContextKey>(name: K): unknown => ctx[name]; void through;",
];

// A member named compact that src declares, or that a mapped type made, is a second way to compact, past the symbol check.
const COMPACTION_REDECLARED = [
  "mapped.compact();",
  "recorded.compact();",
  "const { compact } = recorded; void compact;",
  "interface Declared { compact(): void }",
  "type Declared = { compact: () => void };",
  "class Declared { compact(): void { return; } }",
  "class Declared { compact = (): void => undefined; }",
  "class Declared { constructor(readonly compact: () => void) {} }",
  "class Declared { get compact(): number { return 1; } }",
  "class Declared { accessor compact = 1; }",
  "abstract class Declared { abstract compact(): void; }",
  "const declared = { compact() { return 1; } }; void declared;",
  "const declared = { compact: () => undefined }; void declared;",
  'const declared = { "compact": () => undefined }; void declared;',
  "const declared = { [key]: () => undefined }; void declared;",
  "const declared = { [`compact`]: () => undefined }; void declared;",
  "const declared = { get compact() { return 1; } }; void declared;",
  "const declared = { compact }; void declared;",
  "const takes = (value: { compact(): void }): void => value.compact(); void takes;",
  "const takes = (value: { readonly compact: number }): number => value.compact; void takes;",
];

const COMPACTION_UNTOUCHED = [
  "void compact;",
  "void pi.compact;",
  'void pi["compact"];',
  "void compact.name;",
  "const summarize: typeof compact = compact; void summarize;",
  "const bound = pi.compact.bind(undefined); void bound;",
  'let trigger: ExtensionContext["compact"] | undefined; void trigger;',
  'let triggerable: Pick<ExtensionContext, "compact"> | undefined; void triggerable;',
  'let name: keyof ExtensionContext = "cwd"; void name;',
  "void ctx.cwd;",
];

const block = (code: string): string => `{ ${code} }`;

const withoutProcessGlobal = (messages: ESLint.LintResult["messages"]): ESLint.LintResult["messages"] =>
  messages.filter((message) => !(message.ruleId === GLOBALS_RULE && message.message.includes(PROCESS_MESSAGE)));

const HATCH_HEADER = ["export {};"];

const HATCHES: BanCase[] = [
  { code: "void globalThis;", ruleId: GLOBALS_RULE, message: "globalThis and global reach any global by name" },
  { code: "void global;", ruleId: GLOBALS_RULE, message: "globalThis and global reach any global by name" },
  { code: "void Reflect.ownKeys({});", ruleId: GLOBALS_RULE, message: "Reflect reaches members by computed name" },
  { code: 'void eval("1");', ruleId: GLOBALS_RULE, message: "eval runs code built from a string" },
  { code: 'void new Function("return 1");', ruleId: GLOBALS_RULE, message: "Function and new Function build code from a string" },
  { code: 'void require("x");', ruleId: GLOBALS_RULE, message: "require and module load modules by name" },
  { code: "void module.exports;", ruleId: GLOBALS_RULE, message: "require and module load modules by name" },
  { code: "void import.meta.url;", ruleId: SYNTAX_RULE, message: "import.meta reaches files and modules by name" },
  { code: 'declare module "x" { export const z: number }', ruleId: SYNTAX_RULE, message: "An ambient declaration" },
  { code: "declare global { var leak: number }", ruleId: SYNTAX_RULE, message: "An ambient declaration" },
  { code: 'void createRequire("x");', ruleId: SYNTAX_RULE, message: LOADER_MESSAGE },
  { code: 'void process.getBuiltinModule("node:vm");', ruleId: MEMBERS_RULE, message: LOADER_MESSAGE },
  { code: "void process.mainModule;", ruleId: MEMBERS_RULE, message: LOADER_MESSAGE },
  { code: "void process.dlopen;", ruleId: MEMBERS_RULE, message: "process.dlopen loads a native addon" },
  { code: "void AbortSignal.timeout(5);", ruleId: GLOBALS_RULE, message: "AbortSignal.timeout is a timer" },
  { code: "void process.nextTick;", ruleId: MEMBERS_RULE, message: TIMER_MESSAGE },
  { code: "type Renamed<T> = { [K in keyof T as K]: T[K] };", ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
];

const memberCase = (code: string, message: string): BanCase => ({ code: block(code), ruleId: MEMBERS_RULE, message });
const globalCase = (code: string, message: string): BanCase => ({ code: block(code), ruleId: GLOBALS_RULE, message });

// The same bans reached without writing the banned name where a spelling check would look for it.
const EVASIONS: BanCase[] = [
  memberCase('const key = "nextTick"; process[key](() => undefined);', TIMER_MESSAGE),
  memberCase('const { ["nextTick"]: tick } = process; void tick;', TIMER_MESSAGE),
  memberCase('const { "nextTick": tick } = process; void tick;', TIMER_MESSAGE),
  memberCase("const { nextTick } = process; void nextTick;", TIMER_MESSAGE),
  memberCase("const alias = process; alias.nextTick(() => undefined);", TIMER_MESSAGE),
  memberCase("let tick: unknown; ({ nextTick: tick } = process); void tick;", TIMER_MESSAGE),
  memberCase('const key = "getBuiltinModule"; void process[key]("node:vm");', LOADER_MESSAGE),
  memberCase('const { "getBuiltinModule": load } = process; void load;', LOADER_MESSAGE),
  memberCase("const { getBuiltinModule } = process; void getBuiltinModule;", LOADER_MESSAGE),
  memberCase("const { mainModule } = process; void mainModule;", LOADER_MESSAGE),
  memberCase("const { dlopen } = process; void dlopen;", "process.dlopen loads a native addon"),
  globalCase("const Signal = AbortSignal; void Signal.timeout(5);", "AbortSignal.timeout is a timer"),
  globalCase("const { timeout } = AbortSignal; void timeout;", "AbortSignal.timeout is a timer"),
  globalCase('const key = "timeout"; void AbortSignal[key](5);', "AbortSignal.timeout is a timer"),
];

// The process members that read or write a file by name: fs outside src/store/, past the fs-module bans.
const FILE_MEMBERS: BanCase[] = [
  memberCase("process.loadEnvFile();", FILE_MESSAGE),
  memberCase('process.loadEnvFile(".env");', FILE_MESSAGE),
  memberCase('process["loadEnvFile"]();', FILE_MESSAGE),
  memberCase('const key = "loadEnvFile"; process[key]();', FILE_MESSAGE),
  memberCase("const load = process.loadEnvFile; void load;", FILE_MESSAGE),
  memberCase("const { loadEnvFile } = process; void loadEnvFile;", FILE_MESSAGE),
  memberCase('const { "loadEnvFile": load } = process; void load;', FILE_MESSAGE),
  memberCase("let load: unknown; ({ loadEnvFile: load } = process); void load;", FILE_MESSAGE),
  memberCase("process.report.writeReport();", FILE_MESSAGE),
  memberCase('process.report["writeReport"]();', FILE_MESSAGE),
  memberCase('const key = "writeReport"; process.report[key]();', FILE_MESSAGE),
  memberCase("const { report } = process; report.writeReport();", FILE_MESSAGE),
  memberCase("const { writeReport } = process.report; void writeReport;", FILE_MESSAGE),
  memberCase("const { report: { writeReport } } = process; void writeReport;", FILE_MESSAGE),
  memberCase('process.report.directory = "reports";', FILE_MESSAGE),
  memberCase('process.report.filename = "out.json";', FILE_MESSAGE),
  memberCase("process.report.reportOnSignal = true;", FILE_MESSAGE),
  memberCase("process.report.reportOnFatalError = true;", FILE_MESSAGE),
  memberCase("process.report.reportOnUncaughtException = true;", FILE_MESSAGE),
  memberCase("process.kill(process.pid, process.report.signal);", FILE_MESSAGE),
  memberCase('const key = "directory"; process.report[key] = "reports";', FILE_MESSAGE),
  memberCase("const { directory } = process.report; void directory;", FILE_MESSAGE),
  memberCase("const settings = process.report; void settings;", FILE_MESSAGE),
  memberCase('const { report } = process; report.filename = "out.json";', FILE_MESSAGE),
];

const MAPPED_RENAMES: BanCase[] = [
  { code: "type Renamed<T> = { [K in keyof T as K]: T[K] };", ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  { code: 'type Renamed = { [K in "a" as "b"]: number };', ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  { code: 'type Renamed<T> = { [K in keyof T as Exclude<K, "x">]: T[K] };', ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  { code: "type Renamed<T> = { [K in keyof T as `x${string & K}`]: T[K] };", ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  { code: "type Renamed<T> = { -readonly [K in keyof T as K]-?: T[K] };", ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  { code: "export type Nested<T> = { outer: { [K in keyof T as K]: T[K] } };", ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  { code: "const takes = <T>(value: { [K in keyof T as K]: T[K] }): void => void value; void takes;", ruleId: SYNTAX_RULE, message: MAPPED_MESSAGE },
  {
    code: 'type Run = { [K in keyof ExtensionContext as K extends "compact" ? "run" : K]: ExtensionContext[K] }; declare const renamed: Run; void renamed.run;',
    ruleId: SYNTAX_RULE,
    message: MAPPED_MESSAGE,
  },
];

const REGISTRAR_HEADER = [
  'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
  "declare const pi: ExtensionAPI;",
];

const REGISTRARS: BanCase[] = PI_REGISTRARS.flatMap((name) => [
  { code: `void pi.${name};`, ruleId: MEMBERS_RULE, message: REGISTRAR_MESSAGE },
  { code: `void pi["${name}"];`, ruleId: MEMBERS_RULE, message: REGISTRAR_MESSAGE },
  { code: `const { ${name} } = pi; void ${name};`, ruleId: MEMBERS_RULE, message: REGISTRAR_MESSAGE },
  { code: `const { "${name}": renamed } = pi; void renamed;`, ruleId: MEMBERS_RULE, message: REGISTRAR_MESSAGE },
  { code: `const register = pi.${name}; void register;`, ruleId: MEMBERS_RULE, message: REGISTRAR_MESSAGE },
].map((banCase) => ({ ...banCase, code: block(banCase.code) })));

const PROCESS_VALUES: BanCase[] = [
  "const read = (q: { report: NodeJS.ProcessReport }) => q.report; void read(process);",
  "void process;",
  "void process.pid;",
  "const alias = process; void alias;",
  "const { pid } = process; void pid;",
  "void [process];",
  "void { holder: process };",
  "void { ...process };",
  "const call = (value: unknown): void => void value; call(process);",
].map((code) => ({ code: block(code), ruleId: GLOBALS_RULE, message: PROCESS_MESSAGE }));

const PROCESS_TYPES = [
  "export type Running = typeof process;",
  "export const pid = (proc: NodeJS.Process): number => proc.pid;",
  "export const own = { process: 1 };",
  "export const local = (process: number): number => process;",
];

// The laundering repros of the earlier gate rounds, each handing pi's raw context to code that reads its compact member by a name the member bans cannot see.
const LAUNDERING_REPROS: Array<[string, string]> = [
  ["r1 esc01: spread into a Record", 'export function esc01(ctx: ExtensionContext) {\n  const r: Record<string, unknown> = { ...ctx };\n  const f = r["compact"];\n  if (typeof f === "function") f.call(ctx);\n}'],
  ["r1 esc03: Readonly assigned to a Record", "export function esc03(ctx: Readonly<ExtensionContext>) {\n  const r: Record<string, unknown> = ctx;\n  const f = r.compact;\n  if (typeof f === \"function\") f.call(ctx);\n}"],
  ["r1 esc06: entries of a spread Record", 'export function esc06(ctx: ExtensionContext) {\n  const r: Record<string, unknown> = { ...ctx };\n  Object.entries(r).forEach(([name, member]) => { if (name === "compact" && typeof member === "function") member.call(ctx); });\n}'],
  ["r2 x01: for-in over an intersection", 'export function x01(ctx: ExtensionContext) {\n  const r: Record<string, unknown> & ExtensionContext = { ...ctx };\n  for (const key in r) {\n    const f = r[key];\n    if (key === "compact" && typeof f === "function") f.call(undefined);\n  }\n}'],
  ["r2 x02: a generic that widens a union", 'function reachThroughUnion<T>(value: T | undefined): T | undefined {\n  if (value === undefined || value === null) return value;\n  for (const [name, member] of Object.entries(value)) {\n    const found: unknown = member;\n    if (name === "compact" && typeof found === "function") found.call(undefined);\n  }\n  return value;\n}\nexport function x02(ctx: ExtensionContext) {\n  return reachThroughUnion(ctx);\n}'],
  ["r2 x04: a computed key", 'export function x04(ctx: ExtensionContext) {\n  const r: Record<string, unknown> & ExtensionContext = { ...ctx };\n  const key: string = ["com", "pact"].join("");\n  const f = r[key];\n  if (typeof f === "function") f.call(undefined);\n}'],
  ["r2 q03: orUndefined", "declare function orUndefined<T>(value: T | undefined): T | undefined;\nexport function q03(ctx: ExtensionContext) { return orUndefined(ctx); }"],
  ["r2 q04: orNull", "declare function orNull<T>(value: T | null): T | null;\nexport function q04(ctx: ExtensionContext) { return orNull(ctx); }"],
  ["r2 q05: nonNullable", "declare function nonNullable<T>(value: NonNullable<T>): T;\nexport function q05(ctx: ExtensionContext) { return nonNullable(ctx); }"],
  ["r2 q06: andObject", "declare function andObject<T>(value: T & object): T;\nexport function q06(ctx: ExtensionContext) { return andObject(ctx); }"],
];

const SAME_NAMES_ELSEWHERE = [
  "const holder = { nextTick() { return 1; } }; holder.nextTick(); holder[\"nextTick\"](); const { nextTick } = holder; void nextTick;",
  "class Loader { getBuiltinModule(): number { return 1; } dlopen = 2; } void new Loader().getBuiltinModule();",
  "void [proc.pid, proc.env, proc.exit];",
  "const holder = { loadEnvFile() { return 1; }, report: { writeReport() { return 2; } } }; holder.loadEnvFile(); holder.report.writeReport(); const { loadEnvFile } = holder; void loadEnvFile;",
  "void options.compact;",
  "void tracker.report();",
  'emitter.on("x", () => undefined);',
  "const holder = { on() { return 1; }, registerTool() { return 2; }, registerCommand: 3 }; holder.on(); holder.registerTool(); void holder.registerCommand; const { on } = holder; void on;",
];

const SAME_NAMES_HEADER = [
  'import type { InspectOptions } from "node:util";',
  'import type { CallTracker } from "node:assert";',
  'import type { EventEmitter } from "node:events";',
  "declare const options: InspectOptions;",
  "declare const tracker: CallTracker;",
  "declare const emitter: EventEmitter;",
  "declare const proc: NodeJS.Process;",
];

describe("repo lint rules", () => {
  it("bans every timer and deferral name in src", { timeout: LINT_TIMEOUT_MS }, async () => {
    const messages = await lint(
      [
        "export function defer(): void {",
        "  setTimeout(() => undefined, 1);",
        "  setInterval(() => undefined, 1);",
        "  setImmediate(() => undefined);",
        "  queueMicrotask(() => undefined);",
        "  process.nextTick(() => undefined);",
        "}",
        "",
      ].join("\n"),
    );
    const timers = withoutProcessGlobal(messages);
    expect(ruleIds(timers)).toEqual([SYNTAX_RULE, SYNTAX_RULE, SYNTAX_RULE, SYNTAX_RULE, MEMBERS_RULE]);
    expect(timers.map((message) => message.line)).toEqual([2, 3, 4, 5, 6]);
    for (const message of timers) expect(message.message).toContain("src/pi/idle-compact.ts");
  });

  it("bans the timers modules, dynamic imports of them, AbortSignal.timeout and module loaders in src", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets: Array<[string, string]> = [
      ["no-restricted-imports", 'import { setTimeout as sleep } from "node:timers/promises";\nexport const wait = sleep;\n'],
      ["no-restricted-imports", 'import { setTimeout as sleep } from "timers";\nexport const wait = sleep;\n'],
      ["no-restricted-syntax", 'export const timers = await import("node:timers");\n'],
      [GLOBALS_RULE, "export const signal = AbortSignal.timeout(5);\n"],
      [MEMBERS_RULE, 'export const load = process.getBuiltinModule("node:timers");\n'],
      ["no-restricted-syntax", 'import { createRequire } from "node:module";\nexport const load = createRequire("x");\n'],
    ];
    for (const [expectedRule, code] of snippets) {
      expect(ruleIds(await lint(code)), code).toContain(expectedRule);
    }
  });

  it("lets src/pi/idle-compact.ts call setTimeout and nothing else that defers", { timeout: LINT_TIMEOUT_MS }, async () => {
    const allowed = await lint("export function arm(): void {\n  setTimeout(() => undefined, 1);\n}\n", TIMER_OWNER_FILE);
    expect(ruleIds(allowed)).toEqual([]);

    const banned = await lint(
      [
        "export function arm(): void {",
        "  setInterval(() => undefined, 1);",
        "  setImmediate(() => undefined);",
        "  queueMicrotask(() => undefined);",
        "  process.nextTick(() => undefined);",
        "  void AbortSignal.timeout(5);",
        "}",
        "",
      ].join("\n"),
      TIMER_OWNER_FILE,
    );
    expect(ruleIds(withoutProcessGlobal(banned))).toEqual([SYNTAX_RULE, SYNTAX_RULE, SYNTAX_RULE, MEMBERS_RULE, GLOBALS_RULE]);
  });

  it("bans console in src, with console.error allowed only in src/pi/diagnostic.ts", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = 'export function report(): void {\n  console.error("x");\n  console.log("y");\n}\n';
    const inSrc = await lint(code);
    expect(inSrc.map((message) => [message.ruleId, message.line])).toEqual([
      ["no-console", 2],
      ["no-console", 3],
    ]);

    const inDiagnostic = await lint(code, "src/pi/diagnostic.ts");
    expect(inDiagnostic.map((message) => [message.ruleId, message.line])).toEqual([["no-console", 3]]);

    const besideDiagnostic = await lint(code, ADAPTER_FILE);
    expect(besideDiagnostic.map((message) => [message.ruleId, message.line])).toEqual([
      ["no-console", 2],
      ["no-console", 3],
    ]);
  });

  it("does not honor an inline eslint-disable and reports the directive", { timeout: LINT_TIMEOUT_MS }, async () => {
    const violation = await lint(
      '// eslint-disable-next-line no-console\nexport function log(): void {\n  console.log("x");\n}\n',
    );
    expect(ruleIds(violation)).toContain("no-console");
    expect(violation.some((message) => message.ruleId === null && /noInlineConfig/.test(message.message))).toBe(true);

    const stray = await lint("// eslint-disable-next-line no-console\nexport const a = 1;\n");
    expect(stray.some((message) => message.ruleId === null && /noInlineConfig/.test(message.message))).toBe(true);
  });

  it("requires switches over a union to be exhaustive", { timeout: LINT_TIMEOUT_MS }, async () => {
    const header = 'type Phase = "a" | "b";\n';
    const missing = await lint(
      `${header}export function f(phase: Phase): number {\n  switch (phase) {\n    case "a":\n      return 1;\n  }\n  return 0;\n}\n`,
    );
    expect(ruleIds(missing)).toEqual(["@typescript-eslint/switch-exhaustiveness-check"]);

    const complete = await lint(
      `${header}export function f(phase: Phase): number {\n  switch (phase) {\n    case "a":\n      return 1;\n    case "b":\n      return 2;\n  }\n}\n`,
    );
    expect(ruleIds(complete)).toEqual([]);
  });

  it("requires strict equality in src and tests", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = "export const same = (a: number, b: number): boolean => a == b;\n";
    expect(ruleIds(await lint(code))).toEqual(["eqeqeq"]);
    expect(ruleIds(await lint(code, "tests/probe.test.ts"))).toEqual(["eqeqeq"]);
  });

  it("applies the strict type-checked rules to src and not to tests", { timeout: LINT_TIMEOUT_MS }, async () => {
    const nonNull = "export function first(items: string[]): string {\n  return items[0]!;\n}\n";
    expect(ruleIds(await lint(nonNull))).toContain("@typescript-eslint/no-non-null-assertion");
    expect(ruleIds(await lint(nonNull, "tests/probe.test.ts"))).toEqual([]);

    const template = (type: string): string =>
      [`export function show(value: ${type}): string {`, "  return `value ${value}`;", "}", ""].join("\n");
    expect(ruleIds(await lint(template("string | undefined")))).toEqual([
      "@typescript-eslint/restrict-template-expressions",
    ]);
    expect(ruleIds(await lint(template("number")))).toEqual([]);
  });

  it("refuses an assertion that claims more than the compiler knows, in src and not in tests", { timeout: LINT_TIMEOUT_MS }, async () => {
    const rule = "@typescript-eslint/no-unsafe-type-assertion";
    const header = 'import type { ContextWindow } from "./core/config-resolve.ts";\n';
    const unsafe = [
      'export const fromAny = JSON.parse("1") as number;\n',
      "export const brand = (tokens: number): ContextWindow => tokens as ContextWindow;\n",
      "export const narrow = (value: string | number): string => value as string;\n",
      "export const record = (value: object): Record<string, string> => value as Record<string, string>;\n",
    ];
    for (const code of unsafe) expect(ruleIds(await lint(header + code)), code).toContain(rule);
    for (const code of unsafe) expect(ruleIds(await lint(header + code, "tests/probe.test.ts")), code).not.toContain(rule);

    const safe = [
      'export const frozen = ["a", "b"] as const;\n',
      "export const widened = (value: string): string | undefined => value as string | undefined;\n",
      "export const opaque = (value: string): unknown => value as unknown;\n",
    ];
    for (const code of safe) expect(ruleIds(await lint(header + code)), code).not.toContain(rule);
  });

  it("refuses every way to forge a ContextWindow outside src/pi/model-window.ts", { timeout: 4 * LINT_TIMEOUT_MS }, async () => {
    const failures: string[] = [];
    for (const filePath of [PROBE_FILE, PI_FILE, STORE_FILE]) {
      for (const { title, code, alias } of WINDOW_FORGERIES) {
        const messages = await lint(windowImport(filePath, alias) + code, filePath);
        if (!messages.some((message) => message.ruleId === WINDOW_RULE && message.message.includes(WINDOW_MESSAGE))) {
          failures.push(`${filePath}: ${title}  ->  ${JSON.stringify(messages.map((message) => [message.ruleId, message.message]))}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps the casts to a ContextWindow refused", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const [rule, code] of WINDOW_CASTS) {
      expect(ruleIds(await lint(windowImport(PROBE_FILE) + code)), code).toContain(rule);
    }
  });

  it("lets src/pi/model-window.ts make the ContextWindow brand", { timeout: 2 * LINT_TIMEOUT_MS }, async () => {
    const source = readFileSync(resolve(root, WINDOW_PRODUCER_FILE), "utf8");
    expect(ruleIds(await lint(source, WINDOW_PRODUCER_FILE))).toEqual([]);
    for (const { title, code, alias } of WINDOW_FORGERIES) {
      const messages = await lint(windowImport(WINDOW_PRODUCER_FILE, alias) + code, WINDOW_PRODUCER_FILE);
      expect(messages.filter((message) => message.ruleId === WINDOW_RULE), title).toEqual([]);
    }
  });

  it("leaves the legitimate uses of a ContextWindow alone", { timeout: 2 * LINT_TIMEOUT_MS }, async () => {
    for (const code of WINDOW_LEGITIMATE_USES) {
      const messages = await lint(windowImport(PROBE_FILE) + code);
      expect(messages.filter((message) => message.ruleId === WINDOW_RULE), code).toEqual([]);
    }
  });

  it("applies the src rules to every TypeScript extension under src", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = "// note\nexport function arm(): void {\n  setTimeout(() => undefined, 1);\n}\n";
    for (const filePath of OTHER_EXTENSION_PROBE_FILES) {
      const messages = await lint(code, filePath);
      expect(messages.map((message) => [message.ruleId, message.line]), filePath).toEqual([
        ["local/no-unlisted-comments", 1],
        ["no-restricted-syntax", 3],
      ]);
    }
  });

  it("makes the lint script fail on warnings, so a stray directive cannot pass", () => {
    const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts.lint).toMatch(/--max-warnings 0\b/);
    expect(manifest.scripts.prepublishOnly).toMatch(/^npm run lint && /);
  });

  it("bans a comment in src unless the allowlist names it, and leaves tests and scripts to the stacked-doc rule", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = "// note\nexport const a = 1;\n";
    expect(ruleIds(await lint(code))).toEqual(["local/no-unlisted-comments"]);
    expect(ruleIds(await lint(code, "tests/probe.test.ts"))).toEqual([]);
    expect(ruleIds(await lint(code, "scripts/probe.mjs"))).toEqual([]);
    expect(ruleIds(await lint(code, "lint/probe.mjs"))).toEqual([]);
  });

  it("bans stacked doc blocks in tests, scripts and lint rules", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = "/** one */\n/** two */\nexport const a = 1;\n";
    for (const filePath of ["tests/probe.test.ts", "scripts/probe.mjs", "lint/probe.mjs"]) {
      const messages = await lint(code, filePath);
      expect(messages.map((message) => [message.ruleId, message.line]), filePath).toEqual([["local/no-stacked-doc-blocks", 2]]);
    }
  });

  it("does not call doc blocks stacked when code or a comment sits between them, or when they are plain blocks", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets = [
      "/** one */\nexport const a = 1;\n/** two */\nexport const b = 2;\n",
      "/** one */\n// between\n/** two */\nexport const a = 1;\n",
      "/* one */\n/* two */\nexport const a = 1;\n",
    ];
    for (const code of snippets) expect(ruleIds(await lint(code, "tests/probe.test.ts")), code).toEqual([]);
  });

  it("keeps Pi out of src/core, in every import and export form", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets = [
      'import { getAgentDir } from "@earendil-works/pi-coding-agent";\nexport const dir = getAgentDir;\n',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport type Api = ExtensionAPI;\n',
      'import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport type Api = ExtensionAPI;\n',
      'export type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\n',
      'export { uuidv7 } from "@earendil-works/pi-ai";\n',
      'export * from "@earendil-works/pi-ai";\n',
    ];
    for (const code of snippets) await expectBanned(code, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
  });

  it("keeps src/core from importing src/store, src/pi or the entry file", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const target of ["../store/config-files.ts", "../pi/diagnostic.ts", "../index.ts"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
      await expectBanned(`export { x } from "${target}";\n`, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
    }
    await expectClear('import { isRecord } from "./config-parse.ts";\nexport const y = isRecord;\n', CORE_FILE);
  });

  it("keeps node modules out of src/core, bare or prefixed", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const module of ["node:path", "path", "node:fs", "node:os", "node:url"]) {
      await expectBanned(`import { sep } from "${module}";\nexport const s = sep;\n`, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
    }
  });

  it("lets src/store import src/core, its own files, node:fs, node:fs/promises and node:path, and nothing else", { timeout: LINT_TIMEOUT_MS }, async () => {
    const allowed = [
      'import { isRecord } from "../core/config-parse.ts";\nexport const y = isRecord;\n',
      'import { constants } from "node:fs";\nexport const y = constants;\n',
      'import { readFile } from "node:fs/promises";\nexport const y = readFile;\n',
      'import { join } from "node:path";\nexport const y = join;\n',
      'import { z } from "./other.ts";\nexport const y = z;\n',
    ];
    for (const code of allowed) await expectClear(code, STORE_FILE);

    const banned = [
      'import { x } from "../pi/diagnostic.ts";\nexport const y = x;\n',
      'import { x } from "../index.ts";\nexport const y = x;\n',
      'import { getAgentDir } from "@earendil-works/pi-coding-agent";\nexport const y = getAgentDir;\n',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport type Api = ExtensionAPI;\n',
      'export * from "@earendil-works/pi-ai";\n',
      'import { tmpdir } from "node:os";\nexport const y = tmpdir;\n',
      'import { cpus } from "os";\nexport const y = cpus;\n',
    ];
    for (const code of banned) await expectBanned(code, STORE_FILE, LAYER_RULE, "src/store/ may import only");
  });

  it("bans the fs modules in every src file outside src/store, type and re-export forms included", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets = [
      'import { readFile } from "node:fs/promises";\nexport const read = readFile;\n',
      'import { readFile } from "fs/promises";\nexport const read = readFile;\n',
      'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n',
      'import { readFileSync } from "fs";\nexport const read = readFileSync;\n',
      'import type { Stats } from "node:fs";\nexport type S = Stats;\n',
      'export { readFile } from "node:fs/promises";\n',
      'export * from "node:fs";\n',
    ];
    for (const filePath of [CORE_FILE, PI_FILE, ROOT_FILE, PROBE_FILE]) {
      for (const code of snippets) await expectBanned(code, filePath, "no-restricted-imports", "src/store/");
    }
    await expectBanned(snippets[0], CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
    await expectBanned(snippets[0], ROOT_FILE, LAYER_RULE, "src/index.ts may import only src/core/ and src/pi/");
  });

  it("bans Pi in every src file outside src/pi, re-exports included, and allows it in the adapter", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets = [
      'import { getAgentDir } from "@earendil-works/pi-coding-agent";\nexport const dir = getAgentDir;\n',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport type Api = ExtensionAPI;\n',
      'export * from "@earendil-works/pi-coding-agent";\n',
      'export { uuidv7 } from "@earendil-works/pi-ai";\n',
    ];
    for (const code of snippets) {
      await expectBanned(code, CORE_FILE, LAYER_RULE, "src/core/ may import only");
      await expectBanned(code, STORE_FILE, LAYER_RULE, "src/store/ may import only");
      await expectBanned(code, ROOT_FILE, LAYER_RULE, "src/index.ts may import only");
      await expectBanned(code, PROBE_FILE, LAYER_RULE, "is in no layer");
      await expectClear(code, ADAPTER_FILE);
    }
  });

  it("bans import() and typeof import() in src, whatever they name", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets = [
      'export const load = async () => import("@earendil-works/pi-ai");\n',
      'export const load = async () => import("./other.ts");\n',
      'export const load = async (name: string) => import(name);\n',
      'export type Ai = typeof import("@earendil-works/pi-ai");\n',
      'export type Uuid = import("@earendil-works/pi-ai").ThinkingLevel;\n',
    ];
    for (const filePath of [CORE_FILE, STORE_FILE, PI_FILE, ROOT_FILE, PROBE_FILE]) {
      for (const code of snippets) await expectBanned(code, filePath, "no-restricted-syntax", "Imports are static");
    }
    await expectBanned(snippets[0], PROBE_FILE, "no-restricted-syntax", "Write a static import from the layer that may have it.");
  });

  it("bans a module name handed to a call, outside the layer that may import it", { timeout: LINT_TIMEOUT_MS }, async () => {
    const fsCalls = ['export const m = load("node:fs/promises");\n', "export const m = load(`fs`);\n"];
    const piCalls = ['export const m = load("@earendil-works/pi-ai");\n', 'export const m = load("@earendil-works/pi-coding-agent");\n'];
    for (const code of fsCalls) {
      await expectBanned(code, PI_FILE, "no-restricted-syntax", "src/store/");
      await expectBanned(code, CORE_FILE, "no-restricted-syntax", "src/store/");
      expect(ruleIds(await lint(code, STORE_FILE)), code).not.toContain("no-restricted-syntax");
    }
    for (const code of piCalls) {
      await expectBanned(code, STORE_FILE, "no-restricted-syntax", "src/pi/");
      await expectBanned(code, CORE_FILE, "no-restricted-syntax", "src/pi/");
      expect(ruleIds(await lint(code, PI_FILE)), code).not.toContain("no-restricted-syntax");
    }
  });

  it("keeps the timer ban in every layer, whatever the layer allows", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const filePath of [CORE_FILE, STORE_FILE, PI_FILE, "src/pi/diagnostic.ts", ROOT_FILE, PROBE_FILE]) {
      await expectBanned("export function arm(): void {\n  setTimeout(() => undefined, 1);\n}\n", filePath, "no-restricted-syntax", "src/pi/idle-compact.ts");
      await expectBanned("export function arm(): void {\n  setInterval(() => undefined, 1);\n}\n", filePath, "no-restricted-syntax", "src/pi/idle-compact.ts");
      await expectBanned('import { setTimeout as sleep } from "node:timers/promises";\nexport const wait = sleep;\n', filePath, "no-restricted-imports", "src/pi/idle-compact.ts");
      await expectBanned('export const timers = load("node:timers");\n', filePath, "no-restricted-syntax", "src/pi/idle-compact.ts");
    }
  });

  it("bans pi's compact member outside the adapter, whatever the spelling, because of what it resolves to", { timeout: LINT_TIMEOUT_MS }, async () => {
    const lines = COMPACTION_REACHED.map(block);

    const outside = await messagesByLine(lines, PI_FILE, COMPACTION_HEADER);
    const missed = lines.filter((_line, index) => !outside[index].some((message) => message.ruleId === MEMBERS_RULE && message.message.startsWith(COMPACTION_MESSAGE)));
    expect(missed, "snippets the compaction ban let through").toEqual([]);

    const inside = await messagesByLine(lines, ADAPTER_FILE, COMPACTION_HEADER);
    expect(inside.flat().filter((message) => message.ruleId === MEMBERS_RULE)).toEqual([]);
  });

  it("keeps the compaction ban in every src file but the adapter, the idle scheduler included", { timeout: LINT_TIMEOUT_MS }, async () => {
    const call: BanCase = { code: "ctx.compact();", ruleId: MEMBERS_RULE, message: COMPACTION_MESSAGE };
    for (const filePath of LAYER_FILES.filter((name) => name !== ADAPTER_FILE)) {
      expect(await banCaseFailures([call], filePath, COMPACTION_HEADER)).toEqual([]);
    }
    const [inAdapter] = await messagesByLine([call.code], ADAPTER_FILE, COMPACTION_HEADER);
    expect(inAdapter.filter((message) => message.ruleId === MEMBERS_RULE)).toEqual([]);
  });

  it("leaves the compact() summarizer, other compact names and type-only mentions of the member alone", { timeout: LINT_TIMEOUT_MS }, async () => {
    const control = "ctx.compact();";
    const perLine = await messagesByLine([...COMPACTION_UNTOUCHED, control], PI_FILE, COMPACTION_HEADER);
    const flagged = COMPACTION_UNTOUCHED.filter((_line, index) => perLine[index].some((message) => message.ruleId === MEMBERS_RULE));
    expect(flagged).toEqual([]);
    expect(perLine[COMPACTION_UNTOUCHED.length].filter((message) => message.ruleId === MEMBERS_RULE)).toHaveLength(1);
  });

  it("bans a second way to compact outside the adapter: a declared compact member, or one a mapped type made", { timeout: LINT_TIMEOUT_MS }, async () => {
    const lines = COMPACTION_REDECLARED.map(block);

    const outside = await messagesByLine(lines, PI_FILE, COMPACTION_HEADER);
    const missed = lines.filter((_line, index) => {
      const reports = outside[index].filter((message) => message.ruleId === MEMBERS_RULE);
      return reports.length !== 1 || !reports[0].message.startsWith(REDECLARED_MESSAGE);
    });
    expect(missed, "declarations the compaction ban let through").toEqual([]);

    const inside = await messagesByLine(lines, ADAPTER_FILE, COMPACTION_HEADER);
    expect(inside.flat().filter((message) => message.ruleId === MEMBERS_RULE)).toEqual([]);
  });

  it("bans every escape hatch around the bans in every src file, each with its own message", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const filePath of LAYER_FILES) {
      expect(await banCaseFailures(HATCHES, filePath, HATCH_HEADER), filePath).toEqual([]);
    }

    const [loader] = await messagesByLine(["void createRequire(\"x\");"], PROBE_FILE, HATCH_HEADER);
    expect(loader.find((message) => message.ruleId === SYNTAX_RULE)?.message).not.toMatch(/timer/i);
  });

  it("bans the process members that read or write a file outside src/store/, in every spelling, and lets src/store/ use them", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const filePath of LAYER_FILES.filter((name) => name !== STORE_FILE)) {
      expect(await banCaseFailures(FILE_MEMBERS, filePath, HATCH_HEADER), filePath).toEqual([]);
    }
    const inStore = await messagesByLine(FILE_MEMBERS.map((banCase) => banCase.code), STORE_FILE, HATCH_HEADER);
    expect(inStore.flat().filter((message) => message.ruleId === MEMBERS_RULE)).toEqual([]);
  });

  it("bans a mapped type that renames its keys in every src file, so a banned member cannot come back under another name", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const filePath of LAYER_FILES) {
      expect(await banCaseFailures(MAPPED_RENAMES, filePath, COMPACTION_HEADER), filePath).toEqual([]);
    }
  });

  it("lets a local name shadow a hatch, and leaves type uses, namespaces and the rest of the Process type alone", { timeout: LINT_TIMEOUT_MS }, async () => {
    const clear = [
      "export const sum = (require: number, module: number, Reflect: number, global: number, Function: number): number => require + module + Reflect + global + Function;",
      "export type Everything = typeof globalThis;",
      "export type Callback = Function;",
      "export const aborted = (signal: AbortSignal): boolean => signal.aborted;",
      "export const controller = new AbortController();",
      "declare namespace Local { const a: 1 }",
      "declare module Other { const a: 1 }",
      "export const own = { global: 1, eval: 2, Reflect: 3, nextTick: 4, dlopen: 5 };",
      "export const pid = (proc: NodeJS.Process): number => proc.pid;",
      "export type Running = typeof process;",
      "export type Same<T> = { [K in keyof T]: T[K] };",
      "export type Fixed = { -readonly [K in \"a\" | \"b\"]-?: number };",
    ];
    for (const filePath of LAYER_FILES) {
      const perLine = await messagesByLine(clear, filePath, HATCH_HEADER);
      const flagged = clear.filter((_line, index) => perLine[index].some((message) => message.ruleId !== null && BAN_RULES.has(message.ruleId) && message.ruleId !== LAYER_RULE));
      expect(flagged, filePath).toEqual([]);
    }
  });

  it("judges a banned member by what it resolves to: aliases, computed keys and destructuring of the same bans are refused, the same name elsewhere is not", { timeout: LINT_TIMEOUT_MS }, async () => {
    expect(await banCaseFailures(EVASIONS, PI_FILE)).toEqual([]);

    const perLine = await messagesByLine(SAME_NAMES_ELSEWHERE.map(block), PI_FILE, SAME_NAMES_HEADER);
    expect(perLine.flat().filter((message) => message.ruleId === MEMBERS_RULE || message.ruleId === GLOBALS_RULE)).toEqual([]);
  });

  it("bans every ExtensionAPI member that registers a context-receiving callback outside the adapter, in every spelling", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const filePath of LAYER_FILES.filter((name) => name !== ADAPTER_FILE)) {
      expect(await banCaseFailures(REGISTRARS, filePath, REGISTRAR_HEADER), filePath).toEqual([]);
    }
    const inAdapter = await messagesByLine(REGISTRARS.map((banCase) => banCase.code), ADAPTER_FILE, REGISTRAR_HEADER);
    expect(inAdapter.flat().filter((message) => message.ruleId === MEMBERS_RULE)).toEqual([]);
  });

  it("reports a callback whose context is only inferred from a registration, at the import, the registration and the compact member", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = [
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
      "export function wire(pi: ExtensionAPI): void {",
      '  pi.on("agent_end", (_event, ctx) => { const r: Record<string, unknown> = { ...ctx }; void r; });',
      '  pi.registerCommand("x", { handler: async (_args, ctx) => { ctx.compact(); } });',
      "}",
      "",
    ].join("\n");
    const messages = (await lint(code, PI_FILE)).filter((message) => BAN_RULES.has(message.ruleId ?? ""));
    expect(messages.map((message) => [message.line, message.ruleId])).toEqual([
      [1, PI_IMPORTS_RULE],
      [3, MEMBERS_RULE],
      [4, MEMBERS_RULE],
      [4, MEMBERS_RULE],
    ]);
    expect(messages.map((message) => message.message.slice(0, 30))).toEqual([
      PI_IMPORT_MESSAGE.slice(0, 30),
      REGISTRAR_MESSAGE.slice(0, 30),
      REGISTRAR_MESSAGE.slice(0, 30),
      COMPACTION_MESSAGE.slice(0, 30),
    ]);
  });

  it("allows only the listed Pi names outside the adapter, in every import and export form, and anything in the adapter", { timeout: LINT_TIMEOUT_MS }, async () => {
    const forms = [
      ...importForms("@earendil-works/pi-coding-agent", "p"),
      ...importForms("@earendil-works/pi-ai", "a"),
      ...importForms("@earendil-works/pi-coding-agent/dist/core/extensions/types.js", "d"),
    ];
    for (const filePath of [PI_FILE, DIAGNOSTIC_FILE, TIMER_OWNER_FILE]) {
      const reported = new Set((await lint(forms.join(""), filePath)).filter((message) => message.ruleId === PI_IMPORTS_RULE).map((message) => message.line));
      expect(forms.filter((_statement, index) => !reported.has(index + 1)), `${filePath}: statements the Pi import allowlist let through`).toEqual([]);
    }
    expect((await lint(forms.join(""), ADAPTER_FILE)).filter((message) => message.ruleId === PI_IMPORTS_RULE)).toEqual([]);
  });

  it("lets every listed Pi name through outside the adapter, however it is spelled, and refuses the same name from another package", { timeout: LINT_TIMEOUT_MS }, async () => {
    const listed = Object.entries(PI_ALLOWED_IMPORTS).flatMap(([source, names]) => [
      `import type { ${names.join(", ")} } from "${source}";`,
      `import { ${names.map((name) => `type ${name} as ${name}Alias`).join(", ")} } from "${source}";`,
      `export type { ${names.join(", ")} } from "${source}";`,
    ]);
    for (const code of listed) await expectClear(`${code}\n`, PI_FILE);
    await expectBanned('import type { Model } from "@earendil-works/pi-coding-agent";\n', PI_FILE, PI_IMPORTS_RULE, PI_IMPORT_MESSAGE);
    await expectBanned('import type { ModelRegistry } from "@earendil-works/pi-ai";\n', PI_FILE, PI_IMPORTS_RULE, PI_IMPORT_MESSAGE);
    await expectBanned('import type { ExtensionContext as Model } from "@earendil-works/pi-coding-agent";\n', PI_FILE, PI_IMPORTS_RULE, PI_IMPORT_MESSAGE);
  });

  it("refuses every laundering repro outside the adapter, because the repro has to import pi's context to name it", { timeout: LINT_TIMEOUT_MS }, async () => {
    const header = 'import type { ExtensionContext } from "@earendil-works/pi-coding-agent";\n';
    for (const filePath of [PI_FILE, DIAGNOSTIC_FILE, TIMER_OWNER_FILE]) {
      const missed: string[] = [];
      for (const [name, body] of LAUNDERING_REPROS) {
        const messages = await lint(`${header}${body}\n`, filePath);
        const reported = messages.some((message) => message.ruleId === PI_IMPORTS_RULE && message.line === 1 && message.message.startsWith(PI_IMPORT_MESSAGE));
        if (!reported) missed.push(name);
      }
      expect(missed, `${filePath}: repros the lint let through`).toEqual([]);
    }
  });

  it("bans the process global as a value outside src/store, so the object cannot be handed around to launder its members", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const filePath of LAYER_FILES.filter((name) => name !== STORE_FILE)) {
      expect(await banCaseFailures(PROCESS_VALUES, filePath, HATCH_HEADER), filePath).toEqual([]);
      const perLine = await messagesByLine(PROCESS_TYPES, filePath, HATCH_HEADER);
      expect(perLine.flat().filter((message) => message.ruleId === GLOBALS_RULE), `${filePath}: type uses and own names`).toEqual([]);
    }
    const inStore = await messagesByLine(PROCESS_VALUES.map((banCase) => banCase.code), STORE_FILE, HATCH_HEADER);
    expect(inStore.flat().filter((message) => message.ruleId === GLOBALS_RULE)).toEqual([]);
  });

  it("refuses a member ban that gives no message, and a lint run without type information", async () => {
    const withoutMessage = { bans: [{ name: "x", declaredUnder: "/node_modules/x/" }] };
    await expect(lintWithRule("banned-members", [withoutMessage], "export const a = 1;\n")).rejects.toThrow(/message/);
    const untyped = { bans: [{ name: "x", declaredUnder: "/node_modules/x/", message: "no" }] };
    await expect(lintWithRule("banned-members", [untyped], "export const a = 1;\n")).rejects.toThrow(/type information/);
  });

  it("walks a tree without following links, so a symlink loop is listed once and the walk ends", () => {
    const directory = mkdtempSync(join(tmpdir(), "psc-walk-"));
    try {
      mkdirSync(join(directory, "core"));
      writeFileSync(join(directory, "core", "config.ts"), "");
      symlinkSync("..", join(directory, "core", "loop"));
      symlinkSync("core/config.ts", join(directory, "alias.ts"));
      expect(listTree(directory).sort()).toEqual(["alias.ts", "core", "core/config.ts", "core/loop"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets src/index.ts re-export from the adapter and ./core and import nothing else", { timeout: LINT_TIMEOUT_MS }, async () => {
    await expectClear('export { default } from "./pi/extension.ts";\nexport type { ConfigFile } from "./core/config-schema.ts";\n', ROOT_FILE);
    for (const code of [
      'export * from "./pi/diagnostic.ts";\n',
      'export * from "./other.ts";\n',
      'export * from "../outside.ts";\n',
      'export { readFile } from "node:fs/promises";\n',
      'export * from "@earendil-works/pi-ai";\n',
      'export * from "some-package";\n',
      'import { x } from "./store/config-files.ts";\nexport const y = x;\n',
    ]) await expectBanned(code, ROOT_FILE, LAYER_RULE, "src/index.ts may import only src/core/ and src/pi/extension.ts");
  });

  it("lets only src/index.ts import the adapter, in every form and from every other layer", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const [filePath, specifier] of [
      [CORE_FILE, "../pi/extension.ts"],
      [STORE_FILE, "../pi/extension.ts"],
      [PI_FILE, "./extension.ts"],
      [DIAGNOSTIC_FILE, "./extension.ts"],
      [TIMER_OWNER_FILE, "./extension.ts"],
      [ADAPTER_FILE, "./extension.ts"],
    ] as const) {
      const forbidden = importForms(specifier, "f");
      const reports = (await lint(forbidden.join(""), filePath)).filter((message) => message.ruleId === LAYER_RULE);
      expect(reports.map((message) => [message.line, message.message.includes(ADAPTER_IMPORT_MESSAGE)]), filePath).toEqual(forbidden.map((_statement, index) => [index + 1, true]));
    }
    const allowed = importForms("./pi/extension.ts", "a");
    expect((await lint(allowed.join(""), ROOT_FILE)).filter((message) => message.ruleId === LAYER_RULE)).toEqual([]);
  });

  it("lets the adapter import core, store, the other src/pi files and Pi, and nothing from the entry file", { timeout: LINT_TIMEOUT_MS }, async () => {
    await expectClear(
      [
        'import { getAgentDir } from "@earendil-works/pi-coding-agent";',
        'import { isRecord } from "../core/config-parse.ts";',
        'import { loadConfig } from "../store/config-files.ts";',
        'import { reportConfiguredFailure } from "./diagnostic.ts";',
        "export const y = [getAgentDir, isRecord, loadConfig, reportConfiguredFailure];",
        "",
      ].join("\n"),
      ADAPTER_FILE,
    );
    await expectBanned('import { x } from "../index.ts";\nexport const y = x;\n', ADAPTER_FILE, LAYER_RULE, "src/pi/extension.ts may import only");
  });

  it("keeps src/pi from importing the entry file and lets it import core, store and the allowed Pi names", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const target of ["../index.ts", "../index.js", "../index"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, PI_FILE, LAYER_RULE, "src/pi/ may import only");
      await expectBanned(`export { x } from "${target}";\n`, PI_FILE, LAYER_RULE, "src/pi/ may import only");
    }
    await expectClear(
      [
        'import { uuidv7 } from "@earendil-works/pi-ai";',
        'import { isRecord } from "../core/config-parse.ts";',
        'import { loadConfig } from "../store/config-files.ts";',
        'import { x } from "./other.ts";',
        "export const y = [uuidv7, isRecord, loadConfig, x];",
        "",
      ].join("\n"),
      PI_FILE,
    );
  });

  it("accepts every import the real src files have", { timeout: LINT_TIMEOUT_MS }, async () => {
    const files = listTree(resolve(root, "src")).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    const sources = files.map((name) => [`src/${name}`, readFileSync(resolve(root, "src", name), "utf8")] as const);
    // Typed lint keeps the last text it was given for a path, and a file's types come from the files it imports: open each one with its real text first.
    for (const [filePath, code] of sources) await lint(code, filePath);
    for (const [filePath, code] of sources) await expectClear(code, filePath);
  });

  it("keeps src to src/index.ts and flat .ts files in the layer directories, so an import resolves to the file the layer rule judged", { timeout: LINT_TIMEOUT_MS }, async () => {
    const placed = async (filePath: string): Promise<boolean> =>
      !(await lintWithRule("layer-imports", [], 'import "./x.ts";\n', filePath)).some((message) => message.messageId === "unplaced");

    const srcDirectory = resolve(root, "src");
    const names = listTree(srcDirectory);
    expect(names.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const name of names.sort()) {
      const filePath = `src/${name}`;
      const kind = lstatSync(resolve(root, filePath));
      if (kind.isDirectory()) {
        if (!(await placed(`${filePath}/x.ts`))) violations.push(`${filePath}: a directory that is not a layer`);
      } else if (!kind.isFile()) {
        violations.push(`${filePath}: neither a regular file nor a directory`);
      } else if (!filePath.endsWith(".ts") || filePath.endsWith(".d.ts") || !(await placed(filePath))) {
        violations.push(`${filePath}: not src/index.ts or a .ts file directly in a layer directory`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("lets each layer import what the layer table allows and nothing else, on a real file of each layer", { timeout: LINT_TIMEOUT_MS }, async () => {
    const layers = ["root", "core", "store", "pi", "host"] as const;
    type Layer = (typeof layers)[number];
    const files: Record<Layer, string> = { root: ROOT_FILE, core: CORE_FILE, store: STORE_FILE, pi: PI_FILE, host: ADAPTER_FILE };
    const targets: Record<Layer, string> = { root: "src/index.ts", core: "src/core/status-labels.ts", store: "src/store/config-files.ts", pi: "src/pi/diagnostic.ts", host: "src/pi/extension.ts" };
    const allowedLayers: Record<Layer, Layer[]> = { root: ["core", "host"], core: ["core"], store: ["core", "store"], pi: ["core", "store", "pi"], host: ["core", "store", "pi"] };
    const packages = ["node:fs", "node:fs/promises", "node:path", "node:os", "node:timers", "fs", "path", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox", "typebox/value", "typebox/compile", "some-package"];
    const allowedPackages: Record<Layer, string[]> = {
      root: [],
      core: ["typebox", "typebox/value"],
      store: ["node:fs", "node:fs/promises", "node:path"],
      pi: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
      host: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
    };

    let pairs = 0;
    for (const from of layers) {
      const entries = [
        ...layers.map((to) => {
          const relativePath = posix.relative(posix.dirname(files[from]), targets[to]);
          return { specifier: relativePath.startsWith(".") ? relativePath : `./${relativePath}`, allowed: allowedLayers[from].includes(to), refusal: to === "host" ? "adapter" : "forbidden" };
        }),
        ...packages.map((specifier) => ({ specifier, allowed: allowedPackages[from].includes(specifier), refusal: "forbidden" })),
      ];
      const code = entries.map((entry) => `import ${JSON.stringify(entry.specifier)};\n`).join("");
      const reported = new Map(
        (await lint(code, files[from])).filter((message) => message.ruleId === LAYER_RULE).map((message) => [message.line, message.messageId]),
      );
      expect(
        entries.map((entry, index) => [entry.specifier, reported.get(index + 1) ?? "clear"]),
        `${files[from]} importing each layer and package`,
      ).toEqual(entries.map((entry) => [entry.specifier, entry.allowed ? "clear" : entry.refusal]));
      pairs += entries.length;
    }
    expect(pairs).toBe(90);
  });

  it("judges the import and export forms alike, type-only, inline type, side-effect and import-equals included", { timeout: LINT_TIMEOUT_MS }, async () => {
    const forbidden = importForms("../store/config-files.ts", "f");
    const forbiddenReports = (await lint(forbidden.join(""), CORE_FILE)).filter((message) => message.ruleId === LAYER_RULE);
    expect(forbiddenReports.map((message) => [message.line, message.messageId])).toEqual(forbidden.map((_statement, index) => [index + 1, "forbidden"]));

    const allowed = importForms("./config.ts", "a");
    expect((await lint(allowed.join(""), CORE_FILE)).filter((message) => message.ruleId === LAYER_RULE)).toEqual([]);
  });

  it("judges where an import points, not how it is spelled: every evasion is refused from every layer, in every form", { timeout: LINT_TIMEOUT_MS }, async () => {
    const evasions = [
      "./..\\index.ts",
      "../core/..\\index.ts",
      "./%2e%2e/index.ts",
      "./%2E%2E/index.ts",
      "./.%2e/index.ts",
      "./.\t./index.ts",
      "./.\n./index.ts",
      "./a\u0000.ts",
      ".././index.ts",
      "..",
      "../",
      "..//index.ts",
      "./..\\store/config-files.ts",
      "./core/..\\store/x.ts",
      "./../store/config-files.ts",
      "../core/../pi/extension.ts",
      "./pi/../store/config-files.ts",
      "../pi/../index.ts",
      "./../index.ts",
      "./..",
      "./../",
      "././../index.ts",
      "../core/..",
      "../core/",
      "./",
      ".",
      "./a b.ts",
      "./a?x.ts",
      "./a#x.ts",
      "./.hidden.ts",
      "./a..b.ts",
      "./a//b.ts",
      "/work/repo/src/index.ts",
      "file:///work/repo/src/index.ts",
      "#entry",
      "@earendil-works/..",
      "@earendil-works",
      "@earendil-works/pi-coding-agent/../../../src/index.ts",
      "@earendil-works/../../src/index.ts",
      "node:fs/../path",
      "node:",
    ];
    for (const filePath of [CORE_FILE, STORE_FILE, PI_FILE, ROOT_FILE]) {
      const statements = evasions.flatMap((specifier, index) => importForms(specifier, `e${index}_`));
      const reported = new Set(
        (await lint(statements.join(""), filePath))
          .filter((message) => message.ruleId === LAYER_RULE && message.messageId === "spelling")
          .map((message) => message.line),
      );
      expect(
        statements.filter((_statement, index) => !reported.has(index + 1)),
        `${filePath}: statements the layer check let through`,
      ).toEqual([]);
    }
  });

  it("reports an import from a file in no layer, and one that reaches a file in no layer", async () => {
    const reports = async (code: string, filePath: string): Promise<Array<string | undefined>> =>
      (await lintWithRule("layer-imports", [], code, filePath)).map((message) => message.messageId);

    const noLayerFiles = [
      "src/probe.ts",
      "src/helpers/deep.ts",
      "src/core/deep/x.ts",
      "src/index.helper.ts",
      "src/index.mts",
      "src/index.d.ts",
      "src/helper.ts",
      "tests/probe.test.ts",
    ];
    for (const filePath of noLayerFiles) {
      expect(await reports('import "./other.ts";\n', filePath), filePath).toEqual(["unplaced"]);
    }
    expect(await reports('import "../store/x.ts";\n', "src/core/x.ts")).toEqual(["forbidden"]);
    expect(await reports('import "../x.ts";\n', "src/core/z.ts")).toEqual(["forbidden"]);
    expect(await reports('import "./deep/x.ts";\n', "src/core/z.ts")).toEqual(["forbidden"]);
    expect(await reports('import "../../outside.ts";\n', "src/core/x.ts")).toEqual(["forbidden"]);
    expect(await reports('import "../core";\n', ADAPTER_FILE)).toEqual(["forbidden"]);
    expect(await reports('import "./a";\nimport "./b.d.ts";\nimport "./y.ts";\n', "src/core/x.ts")).toEqual([]);

    const noLayerTargets = ["../index.helper.ts", "../index.mts", "../index.d.ts", "../index.mjs", "../helper.ts"];
    for (const filePath of [DIAGNOSTIC_FILE, ADAPTER_FILE, "src/core/x.ts"]) {
      for (const target of noLayerTargets) {
        const [report] = await lintWithRule("layer-imports", [], `import "${target}";\n`, filePath);
        expect(report.message, `${filePath} importing ${target}`).toMatch(/points at a file in no layer\.$/);
      }
    }

    const [entry] = await lintWithRule("layer-imports", [], 'import "../index";\n', DIAGNOSTIC_FILE);
    expect(entry.message).toBe('src/pi/ may import only src/core/, src/store/, src/pi/ and @earendil-works/*, but "../index" points at src/index.ts.');
    const [hostEntry] = await lintWithRule("layer-imports", [], 'import "../index";\n', ADAPTER_FILE);
    expect(hostEntry.message).toBe('src/pi/extension.ts may import only src/core/, src/store/, src/pi/ and @earendil-works/*, but "../index" points at src/index.ts.');
    for (const specifier of ["./extension", "./extension.js", "./extension.ts"]) {
      const [adapterEntry] = await lintWithRule("layer-imports", [], `import "${specifier}";\n`, DIAGNOSTIC_FILE);
      expect(adapterEntry.message, specifier).toBe("src/pi/ may not import src/pi/extension.ts: it is the adapter, the one file that registers with pi and names pi's raw contexts, and only src/index.ts imports it.");
    }
    const [entryJs] = await lintWithRule("layer-imports", [], 'import "../index.js";\n', "src/core/x.ts");
    expect(entryJs.message).toBe('src/core/ may import only src/core/, typebox and typebox/value, but "../index.js" points at src/index.ts.');
    const [builtin] = await lintWithRule("layer-imports", [], 'import "node:os";\n', "src/store/x.ts");
    expect(builtin.message).toBe('src/store/ may import only src/core/, src/store/, node:fs, node:fs/promises and node:path, but "node:os" points at a package.');
  });
});

interface AllowlistEntry {
  file: string;
  text: string;
  reason: string;
}

const allowedEntry = (overrides: Partial<AllowlistEntry> = {}): AllowlistEntry => ({
  file: "src/probe.ts",
  text: "Allowed.",
  reason: "Exported API doc.",
  ...overrides,
});

async function lintWithRule(
  rule: "no-unlisted-comments" | "no-stacked-doc-blocks" | "layer-imports" | "banned-members",
  options: unknown[],
  code: string,
  filePath = PROBE_FILE,
): Promise<ESLint.LintResult["messages"]> {
  const isolated = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts", "**/*.mts", "**/*.mjs"],
        plugins: { local: { rules: { "banned-members": bannedMembers, "layer-imports": layerImports, "no-unlisted-comments": noUnlistedComments, "no-stacked-doc-blocks": noStackedDocBlocks } } },
        rules: { [`local/${rule}`]: ["error", ...options] },
      },
    ],
  });
  const [result] = await isolated.lintText(code, { filePath });
  return result.messages;
}

const lintComments = (allowlist: AllowlistEntry[], code: string): Promise<ESLint.LintResult["messages"]> =>
  lintWithRule("no-unlisted-comments", [{ allowlist }], code);

describe("comment lint rules", () => {
  it("reports every line, block and doc comment that the allowlist does not name", async () => {
    const messages = await lintComments([], "// one\n/* two */\n/** three */\nexport const a = 1;\n");
    expect(messages.map((message) => [message.messageId, message.line])).toEqual([
      ["unlisted", 1],
      ["unlisted", 2],
      ["unlisted", 3],
    ]);
  });

  it("matches an allowlisted comment whatever its comment markers and spacing", async () => {
    const allowlist = [allowedEntry({ text: "Allowed doc text." }), allowedEntry({ text: "Second note." })];
    const messages = await lintComments(allowlist, "/**\n * Allowed   doc\n * text.\n */\n//   Second note.\nexport const a = 1;\n");
    expect(messages).toEqual([]);
  });

  it("lets one entry cover one comment of its own file only", async () => {
    const twice = await lintComments([allowedEntry({ text: "Same." })], "// Same.\n// Same.\nexport const a = 1;\n");
    expect(twice.map((message) => [message.messageId, message.line])).toEqual([["unlisted", 2]]);

    const otherFile = await lintComments([allowedEntry({ file: "src/other.ts", text: "Same." })], "// Same.\n");
    expect(otherFile.map((message) => message.messageId)).toEqual(["unlisted"]);
  });

  it("reports an allowlist entry whose comment is no longer in the file", async () => {
    const messages = await lintComments([allowedEntry()], "export const a = 1;\n");
    expect(messages.map((message) => message.messageId)).toEqual(["stale"]);
    expect(messages[0].message).toContain("Allowed.");
  });

  it("reports an allowlist longer than 4 entries and accepts one of exactly 4", async () => {
    const entries = (count: number): AllowlistEntry[] =>
      Array.from({ length: count }, (_unused, index) => allowedEntry({ file: "src/other.ts", text: `Doc ${index}.` }));
    const tooMany = await lintComments(entries(5), "export const a = 1;\n");
    expect(tooMany.map((message) => message.messageId)).toEqual(["overCap"]);
    expect(tooMany[0].message).toContain("5 comments");
    expect(tooMany[0].message).toContain("cap is 4");
    expect(await lintComments(entries(4), "export const a = 1;\n")).toEqual([]);
  });

  it("refuses an allowlist entry that gives no reason", async () => {
    const { reason: _reason, ...withoutReason } = allowedEntry();
    await expect(lintComments([withoutReason as AllowlistEntry], "// Allowed.\n")).rejects.toThrow(/reason/);
  });

  it("ships an allowlist of at most 4 entries, each with a reason and a file that exists", () => {
    const allowlist = JSON.parse(readFileSync(resolve(root, "lint/comment-allowlist.json"), "utf8")) as AllowlistEntry[];
    expect(allowlist.length).toBeLessThanOrEqual(4);
    for (const entry of allowlist) {
      expect(entry.reason.trim(), entry.text).not.toBe("");
      expect(existsSync(resolve(root, entry.file)), entry.file).toBe(true);
    }
  });

  it("reports a doc block that directly follows another doc block", async () => {
    const messages = await lintWithRule("no-stacked-doc-blocks", [], "/** one */\n/** two */\n/** three */\nexport const a = 1;\n");
    expect(messages.map((message) => [message.messageId, message.line])).toEqual([
      ["stacked", 2],
      ["stacked", 3],
    ]);
  });
});
