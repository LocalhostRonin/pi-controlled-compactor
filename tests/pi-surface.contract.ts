/**
 * What the lint config assumes about pi, held against the pi that is installed: which ExtensionAPI members hand
 * pi's raw context to a callback, where pi declares them, and that no name the lint lets a file import outside the
 * adapter carries that context or hands it out. A pi upgrade that adds a registrar or a context-carrying export
 * fails here, before the lint config silently stops covering it.
 */

import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { PI_ALLOWED_IMPORTS, PI_PACKAGE_DECLARED_UNDER, PI_REGISTRARS, PI_REGISTRARS_DECLARED_UNDER } from "../lint/pi-surface.mjs";

const AGENT_PACKAGE = "@earendil-works/pi-coding-agent";
const MAX_REACH_DEPTH = 4;
const ENTRY_NAME = "zz-pi-surface-entry.ts";

interface PiSurface {
  checker: ts.TypeChecker;
  entry: ts.SourceFile;
  exports: Map<string, ts.Symbol[]>;
  api: ts.Type;
}

function loadSurface(): PiSurface {
  const root = resolve(import.meta.dirname, "..");
  const entryPath = resolve(root, ENTRY_NAME);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: ["node"],
    allowImportingTsExtensions: true,
  };
  const source = [`import type * as Agent from "${AGENT_PACKAGE}";`, 'import type * as Ai from "@earendil-works/pi-ai";', "export type { Agent, Ai };", ""].join("\n");
  const host = ts.createCompilerHost(options);
  const readFile = host.getSourceFile.bind(host);
  host.getSourceFile = (file, languageVersion, ...rest) => file === entryPath ? ts.createSourceFile(file, source, languageVersion) : readFile(file, languageVersion, ...rest);
  const exists = host.fileExists.bind(host);
  host.fileExists = (file) => file === entryPath || exists(file);
  const program = ts.createProgram([entryPath], options, host);
  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(entryPath);
  assert.ok(entry, "the probe entry file is part of the program");

  const exports = new Map<string, ts.Symbol[]>();
  for (const statement of entry.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const module = checker.getSymbolAtLocation(statement.moduleSpecifier);
    assert.ok(module, "the pi module resolves");
    exports.set((statement.moduleSpecifier as ts.StringLiteral).text, checker.getExportsOfModule(module));
  }
  const apiSymbol = exports.get(AGENT_PACKAGE)?.find((symbol) => symbol.name === "ExtensionAPI");
  assert.ok(apiSymbol, "pi exports ExtensionAPI");
  const api = checker.getDeclaredTypeOfSymbol(resolveAlias(checker, apiSymbol));
  return { checker, entry, exports, api };
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function carriesCompact(surface: PiSurface, type: ts.Type): boolean {
  const member = surface.checker.getPropertyOfType(surface.checker.getApparentType(type), "compact");
  return member !== undefined && (member.declarations ?? []).some((declaration) => declaration.getSourceFile().fileName.includes(PI_PACKAGE_DECLARED_UNDER));
}

function reach(surface: PiSurface, type: ts.Type, depth: number, shallowest: Map<number, number>): "carrier" | "api" | undefined {
  const { checker, entry, api } = surface;
  const id = (type as { id?: number }).id ?? -1;
  const visitedAt = shallowest.get(id);
  if (depth > MAX_REACH_DEPTH || (visitedAt !== undefined && visitedAt <= depth)) return undefined;
  shallowest.set(id, depth);
  if (carriesCompact(surface, type)) return "carrier";
  if (type === api) return "api";
  const nested: ts.Type[] = [
    ...(type.isUnionOrIntersection() ? type.types : []),
    ...(type.aliasTypeArguments ?? []),
    ...((type.flags & ts.TypeFlags.Object) !== 0 && (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type as ts.TypeReference) : []),
    ...type.getCallSignatures().flatMap((signature) => [
      ...signature.getParameters().map((parameter) => checker.getTypeOfSymbolAtLocation(parameter, entry)),
      checker.getReturnTypeOfSignature(signature),
    ]),
    ...((type.flags & ts.TypeFlags.Object) !== 0 ? checker.getPropertiesOfType(type).map((property) => checker.getTypeOfSymbolAtLocation(property, entry)) : []),
  ];
  for (const inner of nested) {
    const found = reach(surface, inner, depth + 1, shallowest);
    if (found !== undefined) return found;
  }
  return undefined;
}

function reachOfExport(surface: PiSurface, module: string, name: string): "carrier" | "api" | undefined {
  const symbol = surface.exports.get(module)?.find((candidate) => candidate.name === name);
  assert.ok(symbol, `${module} exports ${name}`);
  const resolved = resolveAlias(surface.checker, symbol);
  const types: ts.Type[] = [];
  if (resolved.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class | ts.SymbolFlags.TypeAlias)) types.push(surface.checker.getDeclaredTypeOfSymbol(resolved));
  if (resolved.flags & ts.SymbolFlags.Value) types.push(surface.checker.getTypeOfSymbolAtLocation(resolved, surface.entry));
  for (const type of types) {
    const found = reach(surface, type, 0, new Map());
    if (found !== undefined) return found;
  }
  return undefined;
}

function registrarsOf(surface: PiSurface): string[] {
  return surface.checker
    .getPropertiesOfType(surface.api)
    .filter((member) => reach(surface, surface.checker.getTypeOfSymbolAtLocation(member, surface.entry), 1, new Map()) === "carrier")
    .map((member) => member.name)
    .sort();
}

const surface = loadSurface();

test("the registrars the lint bans are exactly the ExtensionAPI members that hand pi's raw context to a callback", () => {
  assert.deepEqual(registrarsOf(surface), [...PI_REGISTRARS].sort());
});

test("pi declares every banned registrar in the file the ban looks in", () => {
  for (const name of PI_REGISTRARS) {
    const member = surface.checker.getPropertyOfType(surface.api, name);
    assert.ok(member, `ExtensionAPI.${name} exists`);
    assert.ok((member.declarations ?? []).some((declaration) => declaration.getSourceFile().fileName.includes(PI_REGISTRARS_DECLARED_UNDER)), `ExtensionAPI.${name} is declared under ${PI_REGISTRARS_DECLARED_UNDER}`);
  }
});

test("every name the lint lets a file import outside the adapter exists, and none carries or hands out pi's raw context", () => {
  for (const [module, names] of Object.entries(PI_ALLOWED_IMPORTS)) {
    for (const name of names) assert.equal(reachOfExport(surface, module, name), undefined, `${module} ${name} reaches a raw context or ExtensionAPI`);
  }
});

test("the reach check flags what it is meant to flag: contexts, the API, and callbacks that receive them", () => {
  for (const name of ["ExtensionContext", "ExtensionCommandContext", "AgentSession"]) assert.equal(reachOfExport(surface, AGENT_PACKAGE, name), "carrier", name);
  for (const name of ["ExtensionHandler", "RegisteredCommand", "defineTool", "createAgentSession"]) assert.equal(reachOfExport(surface, AGENT_PACKAGE, name), "carrier", name);
  assert.equal(reachOfExport(surface, AGENT_PACKAGE, "ExtensionAPI"), "api");
  assert.equal(reachOfExport(surface, AGENT_PACKAGE, "ExtensionFactory"), "api");
});
