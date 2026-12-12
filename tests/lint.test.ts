import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// Typed lint has a cold start (the TypeScript program is built on the first file), so each test gets a long timeout.
const LINT_TIMEOUT_MS = 30_000;

const root = resolve(import.meta.dirname, "..");

// One fixture path for every in-memory src snippet: the default project serves at most 8 distinct files.
const PROBE_FILE = "src/probe.ts";

// The repo config, with type information for the in-memory fixture served by the tsconfig's default project.
const eslint = new ESLint({
  cwd: root,
  overrideConfig: [
    {
      files: ["src/**/*.ts"],
      languageOptions: {
        parserOptions: { projectService: { allowDefaultProject: [PROBE_FILE], defaultProject: "tsconfig.json" } },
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
    for (const message of messages) expect(message.message).toContain("src/idle-compact.ts");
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

  it("lets src/idle-compact.ts call setTimeout and nothing else that defers", { timeout: LINT_TIMEOUT_MS }, async () => {
    const allowed = await lint("export function arm(): void {\n  setTimeout(() => undefined, 1);\n}\n", "src/idle-compact.ts");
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
      "src/idle-compact.ts",
    );
    expect(ruleIds(banned)).toEqual(Array.from({ length: 5 }, () => "no-restricted-syntax"));
  });

  it("bans console in src, with console.error allowed only in src/diagnostic.ts", { timeout: LINT_TIMEOUT_MS }, async () => {
    const code = 'export function report(): void {\n  console.error("x");\n  console.log("y");\n}\n';
    const inSrc = await lint(code);
    expect(inSrc.map((message) => [message.ruleId, message.line])).toEqual([
      ["no-console", 2],
      ["no-console", 3],
    ]);

    const inDiagnostic = await lint(code, "src/diagnostic.ts");
    expect(inDiagnostic.map((message) => [message.ruleId, message.line])).toEqual([["no-console", 3]]);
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

  it("makes the lint script fail on warnings, so a stray directive cannot pass", () => {
    const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts.lint).toMatch(/--max-warnings 0\b/);
    expect(manifest.scripts.prepublishOnly).toMatch(/^npm run lint && /);
  });
});
