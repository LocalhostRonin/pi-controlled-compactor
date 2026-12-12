import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import noStackedDocBlocks from "../lint/no-stacked-doc-blocks.mjs";
import noUnlistedComments from "../lint/no-unlisted-comments.mjs";

// Typed lint has a cold start (the TypeScript program is built on the first file), so each test gets a long timeout.
const LINT_TIMEOUT_MS = 30_000;

const root = resolve(import.meta.dirname, "..");

// One fixture path for every in-memory src snippet: the default project serves at most 8 distinct files.
const PROBE_FILE = "src/probe.ts";

const OTHER_EXTENSION_PROBE_FILES = ["src/probe.mts", "src/probe.cts", "src/probe.tsx"];

// A real file of each layer: typed lint serves an on-disk file from the repo's own project, so these do not count against the default project's 8.
const CORE_FILE = "src/core/config.ts";
const STORE_FILE = "src/store/config-files.ts";
const PI_FILE = "src/pi/summary-adapter.ts";
const ROOT_FILE = "src/index.ts";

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

async function expectClear(code: string, filePath: string): Promise<void> {
  const restricted = (await lint(code, filePath)).filter((message) => message.ruleId === "no-restricted-imports" || message.ruleId === "no-restricted-syntax");
  expect(restricted.map((message) => message.message), `${filePath}: ${code}`).toEqual([]);
}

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
    expect(ruleIds(messages)).toEqual(Array.from({ length: 5 }, () => "no-restricted-syntax"));
    expect(messages.map((message) => message.line)).toEqual([2, 3, 4, 5, 6]);
    for (const message of messages) expect(message.message).toContain("src/pi/idle-compact.ts");
  });

  it("bans the timers modules, dynamic imports of them, AbortSignal.timeout and module loaders in src", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets: Array<[string, string]> = [
      ["no-restricted-imports", 'import { setTimeout as sleep } from "node:timers/promises";\nexport const wait = sleep;\n'],
      ["no-restricted-imports", 'import { setTimeout as sleep } from "timers";\nexport const wait = sleep;\n'],
      ["no-restricted-syntax", 'export const timers = await import("node:timers");\n'],
      ["no-restricted-syntax", "export const signal = AbortSignal.timeout(5);\n"],
      ["no-restricted-syntax", 'export const load = process.getBuiltinModule("node:timers");\n'],
      ["no-restricted-syntax", 'import { createRequire } from "node:module";\nexport const load = createRequire(import.meta.url);\n'],
    ];
    for (const [expectedRule, code] of snippets) {
      expect(ruleIds(await lint(code)), code).toContain(expectedRule);
    }
  });

  it("lets src/pi/idle-compact.ts call setTimeout and nothing else that defers", { timeout: LINT_TIMEOUT_MS }, async () => {
    const allowed = await lint("export function arm(): void {\n  setTimeout(() => undefined, 1);\n}\n", "src/pi/idle-compact.ts");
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
      "src/pi/idle-compact.ts",
    );
    expect(ruleIds(banned)).toEqual(Array.from({ length: 5 }, () => "no-restricted-syntax"));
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

    const besideDiagnostic = await lint(code, "src/pi/extension.ts");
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
    for (const code of snippets) await expectBanned(code, CORE_FILE, "no-restricted-imports", "src/core/ is pure");
  });

  it("keeps src/core from importing src/store, src/pi or the entry file", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const target of ["../store/config-files.ts", "../pi/extension.ts", "../index.ts"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, CORE_FILE, "no-restricted-imports", "src/core/ is pure");
      await expectBanned(`export { x } from "${target}";\n`, CORE_FILE, "no-restricted-imports", "src/core/ is pure");
    }
    await expectClear('import { isObject } from "./config.ts";\nexport const y = isObject;\n', CORE_FILE);
  });

  it("keeps node modules out of src/core, bare or prefixed", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const module of ["node:path", "path", "node:fs", "node:os", "node:url"]) {
      await expectBanned(`import { sep } from "${module}";\nexport const s = sep;\n`, CORE_FILE, "no-restricted-imports", "src/core/ is pure");
    }
  });

  it("lets src/store import src/core, its own files, node:fs, node:fs/promises and node:path, and nothing else", { timeout: LINT_TIMEOUT_MS }, async () => {
    const allowed = [
      'import { isObject } from "../core/config.ts";\nexport const y = isObject;\n',
      'import { constants } from "node:fs";\nexport const y = constants;\n',
      'import { readFile } from "node:fs/promises";\nexport const y = readFile;\n',
      'import { join } from "node:path";\nexport const y = join;\n',
      'import { z } from "./other.ts";\nexport const y = z;\n',
    ];
    for (const code of allowed) await expectClear(code, STORE_FILE);

    const banned = [
      'import { x } from "../pi/extension.ts";\nexport const y = x;\n',
      'import { x } from "../index.ts";\nexport const y = x;\n',
      'import { getAgentDir } from "@earendil-works/pi-coding-agent";\nexport const y = getAgentDir;\n',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport type Api = ExtensionAPI;\n',
      'export * from "@earendil-works/pi-ai";\n',
      'import { tmpdir } from "node:os";\nexport const y = tmpdir;\n',
      'import { cpus } from "os";\nexport const y = cpus;\n',
    ];
    for (const code of banned) await expectBanned(code, STORE_FILE, "no-restricted-imports", "src/store/ imports");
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
    for (const filePath of [PI_FILE, PROBE_FILE]) {
      for (const code of snippets) await expectBanned(code, filePath, "no-restricted-imports", "src/store/");
    }
    await expectBanned(snippets[0], CORE_FILE, "no-restricted-imports", "src/core/ is pure");
    await expectBanned(snippets[0], ROOT_FILE, "no-restricted-imports", "src/index.ts only re-exports");
  });

  it("bans Pi in every src file outside src/pi, re-exports included, and allows it inside", { timeout: LINT_TIMEOUT_MS }, async () => {
    const snippets = [
      'import { getAgentDir } from "@earendil-works/pi-coding-agent";\nexport const dir = getAgentDir;\n',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport type Api = ExtensionAPI;\n',
      'export * from "@earendil-works/pi-coding-agent";\n',
      'export { uuidv7 } from "@earendil-works/pi-ai";\n',
    ];
    for (const code of snippets) {
      await expectBanned(code, PROBE_FILE, "no-restricted-imports", "imported only under src/pi/");
      await expectBanned(code, STORE_FILE, "no-restricted-imports", "src/store/ imports");
      await expectBanned(code, ROOT_FILE, "no-restricted-imports", "src/index.ts only re-exports");
      await expectClear(code, PI_FILE);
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
  });

  it("bans a module name handed to a call, outside the layer that may import it", { timeout: LINT_TIMEOUT_MS }, async () => {
    const fsCalls = ['export const m = load("node:fs/promises");\n', "export const m = load(`fs`);\n", 'export const m = import.meta.resolve("node:fs");\n'];
    const piCalls = ['export const m = load("@earendil-works/pi-ai");\n', 'export const m = import.meta.resolve("@earendil-works/pi-coding-agent");\n'];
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

  it("lets src/index.ts re-export from ./pi and ./core and import nothing else", { timeout: LINT_TIMEOUT_MS }, async () => {
    await expectClear('export { default } from "./pi/extension.ts";\nexport type { CompactProfile } from "./core/config.ts";\n', ROOT_FILE);
    for (const code of [
      'export * from "./other.ts";\n',
      'export * from "../outside.ts";\n',
      'export { readFile } from "node:fs/promises";\n',
      'export * from "@earendil-works/pi-ai";\n',
      'export * from "some-package";\n',
      'import { x } from "./store/config-files.ts";\nexport const y = x;\n',
    ]) await expectBanned(code, ROOT_FILE, "no-restricted-imports", "src/index.ts only re-exports");
  });

  it("bans an import path that steps up in the middle, so a layer cannot be reached around its rule", { timeout: LINT_TIMEOUT_MS }, async () => {
    const cases: Array<[string, string]> = [
      [CORE_FILE, "./../store/config-files.ts"],
      [STORE_FILE, "../core/../pi/extension.ts"],
      [ROOT_FILE, "./pi/../store/config-files.ts"],
      [PI_FILE, "../pi/../index.ts"],
    ];
    for (const [filePath, target] of cases) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, filePath, "no-restricted-imports", "may not step up");
      await expectBanned(`export * from "${target}";\n`, filePath, "no-restricted-imports", "may not step up");
    }
  });

  it("keeps src/pi from importing the entry file and lets it import core, store and Pi", { timeout: LINT_TIMEOUT_MS }, async () => {
    await expectBanned('import { x } from "../index.ts";\nexport const y = x;\n', PI_FILE, "no-restricted-imports", "must not import src/index.ts");
    await expectBanned('export { x } from "../index.ts";\n', PI_FILE, "no-restricted-imports", "must not import src/index.ts");
    await expectClear(
      [
        'import { getAgentDir } from "@earendil-works/pi-coding-agent";',
        'import { isObject } from "../core/config.ts";',
        'import { loadProfileConfig } from "../store/config-files.ts";',
        "export const y = [getAgentDir, isObject, loadProfileConfig];",
        "",
      ].join("\n"),
      PI_FILE,
    );
  });

  it("keeps src/pi from naming the entry file in any spelling, imports only core, store, its own files and Pi, and accepts every import src/pi has", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const target of ["../index.ts", ".././index.ts", "..//index.ts", "..", "../"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, PI_FILE, "no-restricted-imports", "must not import src/index.ts");
      await expectBanned(`export * from "${target}";\n`, PI_FILE, "no-restricted-imports", "must not import src/index.ts");
    }
    for (const target of ["../other.ts", "some-package", "node:path"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, PI_FILE, "no-restricted-imports", "src/pi/ imports");
    }
    for (const name of readdirSync(resolve(root, "src/pi"))) {
      await expectClear(readFileSync(resolve(root, "src/pi", name), "utf8"), `src/pi/${name}`);
    }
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
  rule: "no-unlisted-comments" | "no-stacked-doc-blocks",
  options: unknown[],
  code: string,
  filePath = PROBE_FILE,
): Promise<ESLint.LintResult["messages"]> {
  const isolated = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts", "**/*.mjs"],
        plugins: { local: { rules: { "no-unlisted-comments": noUnlistedComments, "no-stacked-doc-blocks": noStackedDocBlocks } } },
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
