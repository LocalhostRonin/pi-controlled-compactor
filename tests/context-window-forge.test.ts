import { join, resolve } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ContextWindow } from "../src/core/context-window.ts";

const root = resolve(import.meta.dirname, "..");
const WINDOW_MODULE = "./context-window.ts";

type Outcome = "refused" | "compiles" | "lint";

interface Forgery {
  id: string;
  title: string;
  outcome: Outcome;
  code: string;
  thrown?: ErrorConstructor;
}

// Each form tries to put a plain number where a ContextWindow is taken, and ends by passing it to `use`. A form is "refused" when the type checker rejects it, "lint" when only a src lint rule does (tests/lint.test.ts), and "compiles" when the compiler accepts it, so its value is refused when it is read (the runtime tests below).
const FORGERIES: Forgery[] = [
  {
    id: "r1-predicate",
    title: "a type predicate on a number",
    outcome: "refused",
    code: "export const forge = (n: number): n is ContextWindow => n > 0;\nexport const forged = (n: number): number => (forge(n) ? use(n) : 0);\n",
  },
  {
    id: "r1-asserts",
    title: "an assertion signature on a number",
    outcome: "refused",
    code: 'export function assertWindow(n: number): asserts n is ContextWindow {\n  if (n < 1) throw new Error("no");\n}\nexport const forged = (n: number): number => {\n  assertWindow(n);\n  return use(n);\n};\n',
  },
  {
    id: "r1-cast-as",
    title: "a cast with as",
    outcome: "refused",
    code: "export const forged = (n: number): number => use(n as ContextWindow);\n",
  },
  {
    id: "r1-cast-angle",
    title: "a cast with angle brackets",
    outcome: "refused",
    code: "export const forged = (n: number): number => use(<ContextWindow>n);\n",
  },
  {
    id: "r1-cast-unknown",
    title: "a cast through unknown (no-unsafe-type-assertion)",
    outcome: "lint",
    code: "export const forged = (n: number): number => use(n as unknown as ContextWindow);\n",
  },
  {
    id: "r1-json-parse",
    title: "a value typed any, from JSON.parse (no-unsafe-argument)",
    outcome: "lint",
    code: "export const forged = (n: number): number => use(JSON.parse(String(n)));\n",
  },
  {
    id: "r1-generic-unknown",
    title: "a generic predicate on unknown called with the window type",
    outcome: "compiles",
    code: 'const guard = <T>(n: unknown): n is T => typeof n === "number";\nexport const forged = (n: number): number => (guard<ContextWindow>(n) ? use(n) : 0);\n',
  },
  {
    id: "f03-brand-or-undefined",
    title: "a predicate on the window type or undefined",
    outcome: "refused",
    code: "export const forge = (n: number | undefined): n is ContextWindow | undefined => n !== 0;\nexport const forged = (n: number | undefined): number => (forge(n) && n !== undefined ? use(n) : 0);\n",
  },
  {
    id: "f04-alias",
    title: "a predicate through a local alias",
    outcome: "refused",
    code: "type Window = ContextWindow;\nexport const forge = (n: number): n is Window => n > 0;\nexport const forged = (n: number): number => (forge(n) ? use(n) : 0);\n",
  },
  {
    id: "f05-renamed-import",
    title: "a predicate through a renamed import",
    outcome: "refused",
    code: `import type { ContextWindow as Brand } from "${WINDOW_MODULE}";\nexport const forge = (n: number): n is Brand => n > 0;\nexport const forged = (n: number): number => (forge(n) ? use(n) : 0);\n`,
  },
  {
    id: "f06-inline-callback",
    title: "a predicate inline in a callback",
    outcome: "refused",
    code: "export const forged = [1, 2].filter((n): n is ContextWindow => n > 0).map(use);\n",
  },
  {
    id: "f07-function-type",
    title: "a function type with a predicate",
    outcome: "refused",
    code: "export type Forge = (n: number) => n is ContextWindow;\ndeclare const forge: Forge;\nexport const forged = (n: number): number => (forge(n) ? use(n) : 0);\n",
  },
  {
    id: "f08-generic-call",
    title: "a generic predicate called with the window type",
    outcome: "compiles",
    code: "const guard = <T>(value: number | T): value is T => value !== undefined;\nexport const forged = (n: number): number => (guard<ContextWindow>(n) ? use(n) : 0);\n",
  },
  {
    id: "f09-generic-assertion",
    title: "a generic assertion function called with the window type",
    outcome: "compiles",
    code: "function check<T>(_value: number | T): asserts _value is T {}\nexport const forged = (n: number): number => {\n  check<ContextWindow>(n);\n  return use(n);\n};\n",
  },
  {
    id: "f10-generic-instantiated",
    title: "a generic predicate instantiated with the window type and passed on",
    outcome: "refused",
    code: "const guard = <T>(value: number | T): value is T => value !== undefined;\nexport const forged = [1, 2].filter(guard<ContextWindow>).map(use);\n",
  },
  {
    id: "p01-predicate-array",
    title: "a predicate on an array of the window type",
    outcome: "refused",
    code: "const all = (xs: number[]): xs is ContextWindow[] => xs.length > 0;\nexport function forged(n: number): number {\n  const xs = [n];\n  return all(xs) ? use(xs[0]) : 0;\n}\n",
  },
  {
    id: "p02-predicate-object",
    title: "a predicate on an object holding the window type",
    outcome: "refused",
    code: "const boxed = (box: { w: number }): box is { w: ContextWindow } => box.w > 0;\nexport function forged(n: number): number {\n  const box = { w: n };\n  return boxed(box) ? use(box.w) : 0;\n}\n",
  },
  {
    id: "p03-predicate-tuple",
    title: "a predicate on a tuple of the window type",
    outcome: "refused",
    code: "const one = (xs: [number]): xs is [ContextWindow] => xs[0] > 0;\nexport function forged(n: number): number {\n  const xs: [number] = [n];\n  return one(xs) ? use(xs[0]) : 0;\n}\n",
  },
  {
    id: "p04-overload",
    title: "an overload signature returning the window type over an implementation returning number",
    outcome: "refused",
    code: "function make(n: number): ContextWindow;\nfunction make(n: number): number {\n  return n;\n}\nexport const forged = (n: number): number => use(make(n));\n",
  },
  {
    id: "p05-filter-typearg",
    title: "filter called with the window type as its type argument",
    outcome: "refused",
    code: 'const guard = <T>(value: number | T): value is T => typeof value === "number";\nexport const forged = (n: number): number => [n].filter<ContextWindow>(guard).map(use).length;\n',
  },
  {
    id: "p06-filter-contextual",
    title: "filter whose window-typed result is inferred from the target",
    outcome: "refused",
    code: 'const guard = <T>(value: number | T): value is T => typeof value === "number";\nexport function forged(n: number): number {\n  const ws: ContextWindow[] = [n].filter(guard);\n  return ws.map(use).length;\n}\n',
  },
  {
    id: "p07-generic-alias-passed",
    title: "a generic predicate bound to the window type by an annotation, passed to filter",
    outcome: "refused",
    code: 'type Guard<T> = (value: number | T) => value is T;\nconst guard = <T>(value: number | T): value is T => typeof value === "number";\nconst windowGuard: Guard<ContextWindow> = guard;\nexport const forged = (n: number): number => [n].filter(windowGuard).map(use).length;\n',
  },
  {
    id: "p08-array-covariance",
    title: "an array of the window type seen as an array of numbers",
    outcome: "refused",
    code: "export function forged(n: number): number {\n  const ws: ContextWindow[] = [];\n  const ns: number[] = ws;\n  ns.push(n);\n  return ws.map(use).length;\n}\n",
  },
  {
    id: "p09-method-bivariance",
    title: "a method taking the window type seen as a method taking a number",
    outcome: "refused",
    code: "interface Taker {\n  take(n: number): number;\n}\nconst windowTaker = { take: (window: ContextWindow): number => use(window) };\nconst taker: Taker = windowTaker;\nexport const forged = (n: number): number => taker.take(n);\n",
  },
  {
    id: "p10-ambient-declare",
    title: "an ambient function declared to return the window type",
    outcome: "compiles",
    thrown: ReferenceError,
    code: "declare function make(n: number): ContextWindow;\nexport const forged = (n: number): number => use(make(n));\n",
  },
  {
    id: "p11-satisfies",
    title: "satisfies",
    outcome: "refused",
    code: "export const forged = (n: number): number => use(n satisfies ContextWindow);\n",
  },
  {
    id: "p12-branded-helper",
    title: "arithmetic on a window returned as a window",
    outcome: "refused",
    code: "export const grow = (window: ContextWindow, by: number): ContextWindow => window + by;\n",
  },
  {
    id: "p13-find-typearg",
    title: "find called with the window type as its type argument",
    outcome: "refused",
    code: 'const guard = <T>(value: number | T): value is T => typeof value === "number";\nexport function forged(n: number): number {\n  const w = [n].find<ContextWindow>(guard);\n  return w === undefined ? 0 : use(w);\n}\n',
  },
  {
    id: "p14-this-predicate",
    title: "a this predicate that narrows a field to the window type",
    outcome: "compiles",
    code: "class Box {\n  w = 0;\n  holds(): this is { w: ContextWindow } {\n    return this.w > 0;\n  }\n}\nexport function forged(n: number): number {\n  const box = new Box();\n  box.w = n;\n  return box.holds() ? use(box.w) : 0;\n}\n",
  },
  {
    id: "p15-json-parse-assigned",
    title: "JSON.parse assigned to a window (no-unsafe-assignment)",
    outcome: "lint",
    code: "export function forged(n: number): number {\n  const w: ContextWindow = JSON.parse(String(n));\n  return use(w);\n}\n",
  },
  {
    id: "p16-predicate-as-value",
    title: "a predicate passed to filter as a value",
    outcome: "refused",
    code: "const isContextWindow = (n: number): n is ContextWindow => n > 0;\nexport const forged = (n: number): number => [n].filter(isContextWindow).map(use).length;\n",
  },
  {
    id: "p17-bound-guard-call",
    title: "a generic predicate bound to the window type by an annotation, called directly",
    outcome: "compiles",
    code: 'type Guard<T> = (value: number | T) => value is T;\nconst guard = <T>(value: number | T): value is T => typeof value === "number";\nconst windowGuard: Guard<ContextWindow> = guard;\nexport const forged = (n: number): number => (windowGuard(n) ? use(n) : 0);\n',
  },
  {
    id: "x00-unknown-predicate",
    title: "a predicate on unknown that accepts any number",
    outcome: "compiles",
    code: 'const isWindow = (value: unknown): value is ContextWindow => typeof value === "number";\nexport const forged = (n: number): number => (isWindow(n) ? use(n) : 0);\n',
  },
  {
    id: "x01-new",
    title: "the constructor",
    outcome: "refused",
    code: `import { ContextWindow as Made } from "${WINDOW_MODULE}";\nexport const forged = (n: number): number => use(new Made(n));\n`,
  },
  {
    id: "x02-subclass",
    title: "a subclass, to reach the constructor",
    outcome: "refused",
    code: `import { ContextWindow as Made } from "${WINDOW_MODULE}";\nexport class Sub extends Made {}\n`,
  },
  {
    id: "x03-object-literal",
    title: "an object literal carrying the tokens",
    outcome: "refused",
    code: "export const forged = (n: number): number => use({ tokens: n });\n",
  },
];

const HEADER = `import type { ContextWindow } from "${WINDOW_MODULE}";\ndeclare function use(window: ContextWindow): number;\n`;

function fixturePath(id: string): string {
  return join(root, "src", "core", `zz-forge-${id}.ts`);
}

// One program for every form: a form is a module of its own, resolved against the real src/core files.
function typecheck(forgeries: readonly Forgery[]): Map<string, string[]> {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts"],
    types: [],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
  };
  const sources = new Map(forgeries.map(({ id, code }) => [fixturePath(id), HEADER + code]));
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.getSourceFile = (path, languageVersion, onError, shouldCreate) => {
    const text = sources.get(path);
    return text === undefined ? getSourceFile(path, languageVersion, onError, shouldCreate) : ts.createSourceFile(path, text, languageVersion);
  };
  const program = ts.createProgram({ rootNames: [...sources.keys()], options, host });
  return new Map(
    forgeries.map(({ id }) => {
      const file = program.getSourceFile(fixturePath(id));
      const diagnostics = file === undefined ? [] : ts.getPreEmitDiagnostics(program, file);
      return [id, diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))];
    }),
  );
}

describe("making a ContextWindow out of a plain number", () => {
  let errors = new Map<string, string[]>();

  beforeAll(() => {
    errors = typecheck(FORGERIES);
  }, 120_000);

  for (const { id, title, outcome } of FORGERIES) {
    it(`${id}: ${title}, ${outcome}`, () => {
      const found = errors.get(id) ?? [];
      if (outcome === "refused") expect(found.length, "the type checker accepts it").toBeGreaterThan(0);
      else expect(found, "the type checker rejects it").toEqual([]);
    });
  }
});

// The forms that compile hand the reader a plain number typed as a ContextWindow, so reading it is where the value is refused.
describe("a forged ContextWindow is refused when it is read", () => {
  const use = (window: ContextWindow): number => ContextWindow.tokensOf(window) * 2;

  function load(code: string): (n: number) => number {
    const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exported: { forged?: (n: number) => number } = {};
    new Function("exports", "use", outputText)(exported, use);
    if (exported.forged === undefined) throw new Error("the form does not export forged");
    return exported.forged;
  }

  for (const { id, title, code, thrown } of FORGERIES.filter(({ outcome }) => outcome === "compiles")) {
    it(`${id}: ${title}`, () => {
      expect(() => load(code)(5)).toThrow(thrown ?? /private member #tokens/);
    });
  }
});

interface Tampering {
  id: string;
  title: string;
  attack(Window: typeof ContextWindow, window: ContextWindow): number;
}

// Each form starts from a window that read made and tries to make the number that comes out of it wrong, by rerouting the reader, by coercing the window, or by building one with a bad value. They all compile and lint clean, so the class itself has to refuse. Every form gets a module of its own, so a form that gets through does not leave the class changed for the next one.
const TAMPERINGS: Tampering[] = [
  {
    id: "q01-reflect-construct",
    title: "Reflect.construct with a value that is not a window",
    attack: (Window) => Window.tokensOf(Reflect.construct(Window, [-5])),
  },
  {
    id: "q02-reassign-tokens-of",
    title: "reassigning tokensOf",
    attack: (Window, window) => {
      Window.tokensOf = () => -1;
      return Window.tokensOf(window);
    },
  },
  {
    id: "q03-define-tokens-of",
    title: "Object.defineProperty on tokensOf",
    attack: (Window, window) => {
      Object.defineProperty(Window, "tokensOf", { value: () => Number.NaN });
      return Window.tokensOf(window);
    },
  },
  {
    id: "q11-unary-plus",
    title: "+window",
    attack: (_Window, window) => Math.max(1, Math.floor(0.8 * +window)),
  },
  {
    id: "q12-number-call",
    title: "Number(window)",
    attack: (_Window, window) => Math.max(1, Math.floor(0.8 * Number(window))),
  },
  {
    id: "q16-prototype-value-of",
    title: "valueOf on the prototype, then +window",
    attack: (Window, window) => {
      Object.defineProperty(Window.prototype, "valueOf", { value: () => -5 });
      return Math.floor(0.8 * +window);
    },
  },
  {
    id: "q18-prototype-to-primitive",
    title: "replacing Symbol.toPrimitive on the prototype, then +window",
    attack: (Window, window) => {
      Object.defineProperty(Window.prototype, Symbol.toPrimitive, { value: () => -5 });
      return Math.floor(0.8 * +window);
    },
  },
  {
    id: "q17-reassign-read",
    title: "reassigning read",
    attack: (Window) => {
      const read = Window.read;
      Window.read = (raw) => read(typeof raw === "number" ? raw * 0 + 1 : raw);
      const reading = Window.read(128_000);
      return reading.kind === "known" ? Window.tokensOf(reading.window) : 0;
    },
  },
  {
    id: "q23-instance-to-primitive",
    title: "defining Symbol.toPrimitive on a window, then +window",
    attack: (_Window, window) => {
      Object.defineProperty(window, Symbol.toPrimitive, { value: () => -4 });
      return Math.floor(0.8 * +window);
    },
  },
  {
    id: "q24-instance-set-prototype",
    title: "swapping the prototype of a window for one with valueOf, then Number(window)",
    attack: (_Window, window) => {
      Object.setPrototypeOf(window, { valueOf: () => -4 });
      return Math.floor(0.8 * Number(window));
    },
  },
];

describe("a ContextWindow cannot be made to give a wrong number", () => {
  async function freshWindow(): Promise<{ Window: typeof ContextWindow; window: ContextWindow }> {
    vi.resetModules();
    const { ContextWindow: Window } = await import("../src/core/context-window.ts");
    const reading = Window.read(128_000);
    if (reading.kind === "unknown") throw new Error("128000 is not a known window");
    return { Window, window: reading.window };
  }

  for (const { id, title, attack } of TAMPERINGS) {
    it(`${id}: ${title}`, async () => {
      const { Window, window } = await freshWindow();
      expect(() => attack(Window, window)).toThrow(TypeError);
      expect(Window.tokensOf(window)).toBe(128_000);
    });
  }
});
