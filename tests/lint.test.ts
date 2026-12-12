import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { posix, resolve, sep } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import layerImports from "../lint/layer-imports.mjs";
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

const LAYER_RULE = "local/layer-imports";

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
  const restricted = (await lint(code, filePath)).filter(
    (message) => message.ruleId === "no-restricted-imports" || message.ruleId === "no-restricted-syntax" || message.ruleId === LAYER_RULE,
  );
  expect(restricted.map((message) => message.message), `${filePath}: ${code}`).toEqual([]);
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
    for (const code of snippets) await expectBanned(code, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
  });

  it("keeps src/core from importing src/store, src/pi or the entry file", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const target of ["../store/config-files.ts", "../pi/extension.ts", "../index.ts"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
      await expectBanned(`export { x } from "${target}";\n`, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
    }
    await expectClear('import { isObject } from "./config.ts";\nexport const y = isObject;\n', CORE_FILE);
  });

  it("keeps node modules out of src/core, bare or prefixed", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const module of ["node:path", "path", "node:fs", "node:os", "node:url"]) {
      await expectBanned(`import { sep } from "${module}";\nexport const s = sep;\n`, CORE_FILE, LAYER_RULE, "src/core/ may import only src/core/");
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

  it("bans Pi in every src file outside src/pi, re-exports included, and allows it inside", { timeout: LINT_TIMEOUT_MS }, async () => {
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
    ]) await expectBanned(code, ROOT_FILE, LAYER_RULE, "src/index.ts may import only src/core/ and src/pi/");
  });

  it("keeps src/pi from importing the entry file and lets it import core, store and Pi", { timeout: LINT_TIMEOUT_MS }, async () => {
    for (const target of ["../index.ts", "../index.js", "../index"]) {
      await expectBanned(`import { x } from "${target}";\nexport const y = x;\n`, PI_FILE, LAYER_RULE, "src/pi/ may import only");
      await expectBanned(`export { x } from "${target}";\n`, PI_FILE, LAYER_RULE, "src/pi/ may import only");
    }
    await expectClear(
      [
        'import { getAgentDir } from "@earendil-works/pi-coding-agent";',
        'import { isObject } from "../core/config.ts";',
        'import { loadProfileConfig } from "../store/config-files.ts";',
        'import { x } from "./other.ts";',
        "export const y = [getAgentDir, isObject, loadProfileConfig, x];",
        "",
      ].join("\n"),
      PI_FILE,
    );
  });

  it("accepts every import the real src files have", { timeout: LINT_TIMEOUT_MS }, async () => {
    const files = readdirSync(resolve(root, "src"), { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      await expectClear(readFileSync(resolve(root, "src", name), "utf8"), `src/${name}`);
    }
  });

  it("keeps src to src/index.ts and flat .ts files in the layer directories, so an import resolves to the file the layer rule judged", { timeout: LINT_TIMEOUT_MS }, async () => {
    const placed = async (filePath: string): Promise<boolean> =>
      !(await lintWithRule("layer-imports", [], 'import "./x.ts";\n', filePath)).some((message) => message.messageId === "unplaced");

    const srcDirectory = resolve(root, "src");
    const names = readdirSync(srcDirectory, { recursive: true, encoding: "utf8" }).map((name) => name.split(sep).join("/"));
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
    const layers = ["root", "core", "store", "pi"] as const;
    type Layer = (typeof layers)[number];
    const files: Record<Layer, string> = { root: ROOT_FILE, core: CORE_FILE, store: STORE_FILE, pi: PI_FILE };
    const targets: Record<Layer, string> = { root: "src/index.ts", core: "src/core/status-labels.ts", store: "src/store/config-files.ts", pi: "src/pi/extension.ts" };
    const allowedLayers: Record<Layer, Layer[]> = { root: ["core", "pi"], core: ["core"], store: ["core", "store"], pi: ["core", "store", "pi"] };
    const packages = ["node:fs", "node:fs/promises", "node:path", "node:os", "node:timers", "fs", "path", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "some-package"];
    const allowedPackages: Record<Layer, string[]> = {
      root: [],
      core: [],
      store: ["node:fs", "node:fs/promises", "node:path"],
      pi: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
    };

    let pairs = 0;
    for (const from of layers) {
      const entries = [
        ...layers.map((to) => {
          const relativePath = posix.relative(posix.dirname(files[from]), targets[to]);
          return { specifier: relativePath.startsWith(".") ? relativePath : `./${relativePath}`, allowed: allowedLayers[from].includes(to) };
        }),
        ...packages.map((specifier) => ({ specifier, allowed: allowedPackages[from].includes(specifier) })),
      ];
      const code = entries.map((entry) => `import ${JSON.stringify(entry.specifier)};\n`).join("");
      const reported = new Map(
        (await lint(code, files[from])).filter((message) => message.ruleId === LAYER_RULE).map((message) => [message.line, message.messageId]),
      );
      expect(
        entries.map((entry, index) => [entry.specifier, reported.get(index + 1) ?? "clear"]),
        `${files[from]} importing each layer and package`,
      ).toEqual(entries.map((entry) => [entry.specifier, entry.allowed ? "clear" : "forbidden"]));
      pairs += entries.length;
    }
    expect(pairs).toBe(56);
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
    expect(await reports('import "../core";\n', "src/pi/extension.ts")).toEqual(["forbidden"]);
    expect(await reports('import "./a";\nimport "./b.d.ts";\nimport "./y.ts";\n', "src/core/x.ts")).toEqual([]);

    const noLayerTargets = ["../index.helper.ts", "../index.mts", "../index.d.ts", "../index.mjs", "../helper.ts"];
    for (const filePath of ["src/pi/extension.ts", "src/core/x.ts"]) {
      for (const target of noLayerTargets) {
        const [report] = await lintWithRule("layer-imports", [], `import "${target}";\n`, filePath);
        expect(report.message, `${filePath} importing ${target}`).toMatch(/points at a file in no layer\.$/);
      }
    }

    const [entry] = await lintWithRule("layer-imports", [], 'import "../index";\n', "src/pi/extension.ts");
    expect(entry.message).toBe('src/pi/ may import only src/core/, src/store/, src/pi/ and @earendil-works/*, but "../index" points at src/index.ts.');
    const [entryJs] = await lintWithRule("layer-imports", [], 'import "../index.js";\n', "src/core/x.ts");
    expect(entryJs.message).toBe('src/core/ may import only src/core/, but "../index.js" points at src/index.ts.');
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
  rule: "no-unlisted-comments" | "no-stacked-doc-blocks" | "layer-imports",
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
        plugins: { local: { rules: { "layer-imports": layerImports, "no-unlisted-comments": noUnlistedComments, "no-stacked-doc-blocks": noStackedDocBlocks } } },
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
