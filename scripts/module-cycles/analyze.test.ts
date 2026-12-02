import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { compareWithBaseline } from "../check-module-cycles.ts";
import { buildModuleGraph, findHazards, parseModule, stronglyConnectedComponents } from "./analyze.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Writes a module tree and analyzes it with plain relative resolution. */
function analyze(tree: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), "module-cycles-"));
  roots.push(root);
  for (const [file, source] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), source);
  }
  const files = Object.keys(tree).map((file) => path.join(root, file));
  const resolve = (specifier: string, from: string) => {
    if (!specifier.startsWith(".")) return undefined;
    const base = path.resolve(path.dirname(from), specifier.replace(/\.js$/u, ""));
    return [".ts", ".tsx", "/index.ts"].map((extension) => base + extension).find((candidate) => existsSync(candidate));
  };
  const graph = buildModuleGraph({ files, read: (file) => readFileSync(file, "utf8"), resolve });
  const cycles = stronglyConnectedComponents(graph);
  const hazards = findHazards(graph, cycles, resolve);
  const name = (file: string) => path.relative(root, file);
  return {
    cycles: cycles.map((cycle) => cycle.map(name)),
    hazards: hazards.map((hazard) => ({
      reader: name(hazard.reader),
      line: hazard.line,
      binding: hazard.binding,
      use: hazard.use,
      origin: name(hazard.origin),
      via: hazard.via,
      path: hazard.path.map((step) => name(step.from)),
    })),
    graph,
  };
}

describe("module evaluation-order hazards", () => {
  it("catches the #5545 cycle: a top-level read of a consent constant through runtime-owner", () => {
    const result = analyze({
      "legal/consent.ts": [
        'import { retire } from "../clinical/apple-revocation";',
        'export const HEALTH_SCOPE = "launch.health-data";',
        "export function withdraw() { return retire(); }",
      ].join("\n"),
      "clinical/apple-revocation.ts": 'import { lockOwner } from "../runtime/runtime-owner";\nexport function retire() { return lockOwner(); }',
      "runtime/runtime-owner.ts": 'import { accessWhere } from "../onboarding/member-access";\nexport function lockOwner() { return accessWhere; }',
      "onboarding/member-access.ts": [
        'import { HEALTH_SCOPE } from "../legal/consent";',
        "export const accessWhere = { consents: { some: { scope: HEALTH_SCOPE } } };",
      ].join("\n"),
    });
    expect(result.cycles).toEqual([[
      "clinical/apple-revocation.ts", "legal/consent.ts", "onboarding/member-access.ts", "runtime/runtime-owner.ts",
    ]]);
    expect(result.hazards).toEqual([{
      reader: "onboarding/member-access.ts",
      line: 2,
      binding: "HEALTH_SCOPE",
      use: "read",
      origin: "legal/consent.ts",
      via: [],
      path: ["legal/consent.ts", "clinical/apple-revocation.ts", "runtime/runtime-owner.ts"],
    }]);
  });

  it("reports the cycle but no hazard when peers are only read inside functions", () => {
    const result = analyze({
      "a.ts": 'import { b } from "./b";\nexport const a = 1;\nexport function useB() { return b + 1; }',
      "b.ts": 'import { a } from "./a";\nexport const b = 2;\nexport const readA = () => a;\nexport class Reader { value = a; read() { return a; } }',
    });
    expect(result.cycles).toEqual([["a.ts", "b.ts"]]);
    expect(result.hazards).toEqual([]);
  });

  it("ignores type-only imports, which never load the module", () => {
    const result = analyze({
      "a.ts": 'import type { B } from "./b";\nexport const a: B | null = null;',
      "b.ts": 'import { a } from "./a";\nexport type B = { a: typeof a };\nexport const b = a;',
      "c.ts": 'import { type D } from "./d";\nexport const c = 1;\nexport type C = D;',
      "d.ts": 'import { c } from "./c";\nexport type D = number;\nexport const d = c;',
    });
    // `import { type D }` still loads d.ts under verbatimModuleSyntax, so c ↔ d is a real cycle;
    // `import type` does not, so a ↔ b is not.
    expect(result.cycles).toEqual([["c.ts", "d.ts"]]);
    expect(result.hazards).toEqual([{ reader: "d.ts", line: 3, binding: "c", use: "read", origin: "c.ts", via: [], path: ["c.ts"] }]);
  });

  it("does not count import() as an evaluation edge", () => {
    const result = analyze({
      "a.ts": 'export const a = 1;\nexport async function loadB() { return (await import("./b")).b; }',
      "b.ts": 'import { a } from "./a";\nexport const b = a + 1;',
    });
    expect(result.cycles).toEqual([]);
    expect(result.graph.lazyEdges.map((edge) => path.basename(edge.to))).toEqual(["b.ts"]);
  });

  it("follows top-level calls into local functions, and through them into peers", () => {
    const result = analyze({
      "schema.ts": [
        'import { LIMIT } from "./limits";',
        "function build() { return { max: LIMIT }; }",
        "const twice = () => build();",
        "export const schema = twice();",
      ].join("\n"),
      "limits.ts": 'import { schema } from "./schema";\nexport const LIMIT = 3;\nexport function check() { return schema; }',
    });
    expect(result.hazards).toEqual([
      { reader: "schema.ts", line: 2, binding: "LIMIT", use: "read", origin: "limits.ts", via: ["twice", "build"], path: ["limits.ts"] },
    ]);
  });

  it("runs callbacks handed to collection methods at top level, but not ones stored for later", () => {
    const result = analyze({
      "labels.ts": [
        'import { NAMES } from "./names";',
        'import { register } from "./registry";',
        'export const rows = ["a", "b"].map((key) => ({ key, name: NAMES[key] }));',
        "function label(key: string) { return NAMES[key]; }",
        'export const sorted = ["b", "a"].filter(label);',
        "export const handler = register(() => NAMES.a);",
      ].join("\n"),
      "names.ts": 'import { rows } from "./labels";\nexport const NAMES: Record<string, string> = { a: "A" };\nexport const count = () => rows.length;',
      "registry.ts": "export function register(callback: () => string) { return callback; }",
    });
    expect(result.hazards.map((hazard) => `${hazard.line} ${hazard.binding} ${hazard.via.join(">")}`)).toEqual([
      "3 NAMES .map()",
      "4 NAMES .filter(label)",
    ]);
  });

  it("reads destructuring defaults and tagged templates at top level, but not bound names or JSX attribute names", () => {
    const result = analyze({
      "page.tsx": [
        'import { FALLBACK, sql, title } from "./peer";',
        "const { limit = FALLBACK } = {} as { limit?: number };",
        "export const query = sql`select ${limit}`;",
        "export const node = <div title={String(limit)} />;",
      ].join("\n"),
      "peer.ts": [
        'import { query } from "./page";',
        "export const FALLBACK = 10;",
        "export const sql = (parts: TemplateStringsArray, ...values: unknown[]) => parts.join(String(values));",
        'export const title = "t";',
        "export const show = () => query;",
      ].join("\n"),
    });
    expect(result.hazards.map((hazard) => `${hazard.line} ${hazard.binding} ${hazard.use}`)).toEqual([
      "2 FALLBACK read",
      "3 sql call",
    ]);
  });

  it("treats a hoisted function as safe to reference but not to call", () => {
    const referenced = analyze({
      "a.ts": 'import { helper } from "./b";\nexport const handlers = [helper];',
      "b.ts": 'import { handlers } from "./a";\nexport function helper() { return handlers.length; }',
    });
    expect(referenced.hazards).toEqual([]);
    const called = analyze({
      "a.ts": 'import { helper } from "./b";\nexport const value = helper();',
      "b.ts": 'import { value } from "./a";\nconst base = 2;\nexport function helper() { return base + (value ?? 0); }',
    });
    expect(called.hazards.map((hazard) => [hazard.reader, hazard.binding, hazard.use])).toEqual([["a.ts", "helper", "call"]]);
  });

  it("flags class heritage, static fields, decorators-free static blocks and constructions", () => {
    const result = analyze({
      "base.ts": 'import { Child } from "./child";\nexport class Base { static kids: unknown[] = [Child]; }',
      "child.ts": [
        'import { Base } from "./base";',
        'import { TABLE } from "./table";',
        "export class Child extends Base {",
        "  static size = TABLE.length;",
        "  static { void TABLE; }",
        "  row = TABLE[0];",
        "}",
        "export const sample = new Child();",
      ].join("\n"),
      "table.ts": 'import { sample } from "./child";\nexport const TABLE = [1];\nexport const peek = () => sample;',
    });
    const found = result.hazards.map((hazard) => `${hazard.reader}:${hazard.line} ${hazard.binding} ${hazard.via.join(">")}`);
    expect(found).toEqual([
      "base.ts:2 Child ",
      "child.ts:3 Base ",
      "child.ts:4 TABLE ",
      "child.ts:5 TABLE ",
      "child.ts:6 TABLE new Child",
    ]);
  });

  it("reads through namespaces, re-exporting barrels, default exports and JSX", () => {
    const result = analyze({
      "barrel.ts": 'export { SCOPE } from "./origin";\nexport * from "./more";',
      "origin.ts": 'import { view } from "./view";\nexport const SCOPE = "s";\nexport const show = () => view;',
      "more.ts": "export const OUTSIDE = 1;",
      "view.tsx": [
        'import * as consent from "./origin";',
        'import { SCOPE, OUTSIDE } from "./barrel";',
        'import { Badge } from "./badge";',
        "const label = consent.SCOPE + SCOPE + OUTSIDE;",
        "export const view = <Badge text={label} />;",
        "export default SCOPE;",
      ].join("\n"),
      "badge.tsx": 'import { view } from "./view";\nexport const Badge = (props: { text: string }) => <b>{props.text}{String(Boolean(view))}</b>;',
    });
    const found = result.hazards.map((hazard) => `${hazard.reader}:${hazard.line} ${hazard.binding}<-${hazard.origin}`);
    // OUTSIDE comes from more.ts, which is not in the cycle; Badge is read at top level from a peer.
    expect(found).toEqual([
      "view.tsx:4 consent.SCOPE<-origin.ts",
      "view.tsx:4 SCOPE<-origin.ts",
      "view.tsx:5 Badge<-badge.tsx",
      "view.tsx:6 SCOPE<-origin.ts",
    ]);
  });

  it("follows `export * as ns` to the whole module it names", () => {
    const result = analyze({
      "index.ts": 'export * as tables from "./tables";',
      "tables.ts": 'import { summary } from "./summary";\nexport const ROWS = [1, 2];\nexport const describe = () => summary;',
      "summary.ts": 'import { tables } from "./index";\nexport const summary = tables.ROWS.length;',
    });
    expect(result.hazards.map((hazard) => `${hazard.reader}:${hazard.line} ${hazard.binding}<-${hazard.origin}`)).toEqual([
      "summary.ts:2 tables<-tables.ts",
    ]);
  });

  it("finds a module that imports itself and separates independent cycles", () => {
    const result = analyze({
      "self.ts": 'import * as me from "./self";\nexport const x = 1;\nexport const read = () => me.x;',
      "p.ts": 'import "./q";\nexport const p = 1;',
      "q.ts": 'import "./p";\nexport const q = 1;',
      "leaf.ts": 'import { p } from "./p";\nexport const leaf = p;',
    });
    expect(result.cycles).toEqual([["p.ts", "q.ts"], ["self.ts"]]);
    expect(result.hazards).toEqual([]);
  });

  it("parses TypeScript-only syntax without inventing edges", () => {
    const module = parseModule("x.ts", [
      'import type { A } from "./a";',
      'export type { B } from "./b";',
      'export type * from "./c";',
      'import { type D, e } from "./d";',
      'import fs = require("./legacy");',
      "enum Mode { One = e }",
      "export const value = <const>{ mode: Mode.One } satisfies object;",
      'const lazy = () => require("./later");',
    ].join("\n"));
    expect(module.imports.map((entry) => `${entry.kind}:${entry.specifier}`)).toEqual([
      "static:./d", "require:./legacy", "dynamic:./later",
    ]);
    expect(module.eagerReads.map((read) => read.local)).toEqual(["e"]);
  });
});

describe("baseline ratchet", () => {
  it("passes an unchanged set, fails new, grown or merged cycles, and asks to lock in shrinkage", () => {
    const baseline = [["a.ts", "b.ts", "c.ts"], ["x.ts", "y.ts"]];
    expect(compareWithBaseline([["a.ts", "b.ts", "c.ts"], ["x.ts", "y.ts"]], baseline)).toEqual({ added: [], stale: [] });
    expect(compareWithBaseline([["a.ts", "b.ts", "c.ts", "d.ts"], ["x.ts", "y.ts"]], baseline).added).toEqual([["a.ts", "b.ts", "c.ts", "d.ts"]]);
    expect(compareWithBaseline([["a.ts", "b.ts", "c.ts", "x.ts", "y.ts"]], baseline).added).toHaveLength(1);
    expect(compareWithBaseline([["m.ts", "n.ts"], ["a.ts", "b.ts", "c.ts"], ["x.ts", "y.ts"]], baseline).added).toEqual([["m.ts", "n.ts"]]);
    expect(compareWithBaseline([["a.ts", "b.ts"], ["x.ts", "y.ts"]], baseline)).toEqual({ added: [], stale: [["a.ts", "b.ts", "c.ts"]] });
  });
});
