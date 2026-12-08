import { readFileSync, realpathSync, existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { parseModule, type EdgeKind, type ExportKind, type ParsedModule, type Reexport } from "./parse.ts";

export { parseModule } from "./parse.ts";
export type { EagerRead, EdgeKind, ExportKind, ImportBinding, ModuleImport, ParsedModule } from "./parse.ts";

// Module evaluation-order analysis for the whole workspace.
//
// An ES module that sits in an import cycle can be evaluated before a module it
// imports from has finished evaluating. Any top-level read of such a binding then
// throws "Cannot access 'X' before initialization" (or reads undefined for var),
// and which entry point loads first decides whether it happens. Production hit
// this on 2026-12-02 (#5545, fixed by #5558). This module finds every runtime
// import cycle and every top-level read that can observe an unfinished peer.

// ---------------------------------------------------------------------------
// Workspace discovery and resolution

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIPPED_DIRECTORIES = new Set([
  "node_modules", "dist", "build", "out", ".next", ".turbo", ".vercel", ".wrangler", "coverage", ".deploy",
  "test", "tests", "__tests__", "__mocks__", "fixtures", "e2e", "playwright", "storybook-static", ".git",
]);
const TEST_FILE = /\.(?:test|spec|stories|bench)\.[mc]?[jt]sx?$|\.d\.[mc]?ts$|(?:^|\/)vitest\.[^/]*$|(?:^|\/)playwright\.[^/]*$/u;

export function listWorkspaceSourceFiles(repoRoot: string, roots: string[]): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) walk(path.join(directory, entry.name));
      } else if (entry.isFile() && SOURCE_EXTENSIONS.includes(path.extname(entry.name)) && !TEST_FILE.test(entry.name)) {
        files.push(path.join(directory, entry.name));
      }
    }
  };
  for (const root of roots) {
    const absolute = path.join(repoRoot, root);
    if (existsSync(absolute) && statSync(absolute).isDirectory()) walk(absolute);
  }
  return files.sort();
}

/** Every workspace member directory (apps/*, packages/*) that has a package.json. */
export function listWorkspaceMembers(repoRoot: string): string[] {
  const members: string[] = [];
  for (const group of ["apps", "packages"]) {
    const directory = path.join(repoRoot, group);
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(path.join(directory, entry.name, "package.json"))) members.push(`${group}/${entry.name}`);
    }
  }
  return members.sort();
}

interface TypeScriptApi {
  sys: unknown;
  findConfigFile(searchPath: string, fileExists: (file: string) => boolean, configName?: string): string | undefined;
  getParsedCommandLineOfConfigFile(configFile: string, options: object, host: unknown): { options: object } | undefined;
  resolveModuleName(name: string, containingFile: string, options: object, host: unknown, cache?: unknown): { resolvedModule?: { resolvedFileName: string } };
  createModuleResolutionCache(currentDirectory: string, getCanonicalFileName: (file: string) => string, options?: object): unknown;
}

/**
 * Resolution follows each file's own tsconfig (paths, moduleResolution,
 * conditions) with the TypeScript compiler API that apps/web installs; the root
 * TypeScript 7 package has no JavaScript API.
 */
export class WorkspaceResolver {
  private readonly ts: TypeScriptApi;
  private readonly configs = new Map<string, { options: object; cache: unknown } | null>();
  private readonly configForDirectory = new Map<string, string | undefined>();

  private readonly packages = new Map<string, { directory: string; exports: unknown }>();

  constructor(private readonly repoRoot: string) {
    this.ts = createRequire(path.join(repoRoot, "apps", "web", "package.json"))("typescript") as TypeScriptApi;
    for (const member of listWorkspaceMembers(repoRoot)) {
      const manifest = JSON.parse(readFileSync(path.join(repoRoot, member, "package.json"), "utf8")) as { name?: string; exports?: unknown };
      if (manifest.name) this.packages.set(manifest.name, { directory: path.join(repoRoot, member), exports: manifest.exports });
    }
  }

  /** Bare specifiers naming a workspace package (or a subpath of one), plus the web app's "@/" alias. */
  isWorkspaceSpecifier(specifier: string): boolean {
    return specifier.startsWith("@/") || this.packageOf(specifier) !== undefined;
  }

  private packageOf(specifier: string) {
    for (const [name, entry] of this.packages) {
      if (specifier === name || specifier.startsWith(`${name}/`)) return { name, ...entry, subpath: `.${specifier.slice(name.length)}` };
    }
    return undefined;
  }

  resolve(specifier: string, fromFile: string): string | undefined {
    const config = this.configFor(fromFile);
    const options = config?.options ?? { moduleResolution: 100, allowJs: true, resolveJsonModule: true };
    const result = this.ts.resolveModuleName(specifier, fromFile, { ...options, allowJs: true }, this.ts.sys, config?.cache);
    const resolved = result.resolvedModule?.resolvedFileName ?? this.resolveFromExports(specifier);
    if (!resolved) return undefined;
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      return undefined;
    }
    if (!real.startsWith(this.repoRoot + path.sep) || real.includes(`${path.sep}node_modules${path.sep}`)) return undefined;
    return this.toSource(real);
  }

  /**
   * A package without a tsconfig path for a subpath still names its build output
   * in package.json "exports"; follow that to the source file it is built from.
   */
  private resolveFromExports(specifier: string): string | undefined {
    const target = this.packageOf(specifier);
    if (!target) return undefined;
    const exportsField = target.exports;
    let entry: unknown = typeof exportsField === "string" && target.subpath === "." ? exportsField
      : exportsField && typeof exportsField === "object" ? (exportsField as Record<string, unknown>)[target.subpath] : undefined;
    while (entry && typeof entry === "object") {
      const conditions = entry as Record<string, unknown>;
      entry = conditions["import"] ?? conditions["default"] ?? conditions["node"] ?? conditions["types"];
    }
    const candidates: string[] = [];
    if (typeof entry === "string") candidates.push(path.join(target.directory, entry));
    const subpath = target.subpath === "." ? "index" : target.subpath.slice(2);
    for (const extension of [".ts", ".tsx", "/index.ts", "/index.tsx"]) candidates.push(path.join(target.directory, "src", subpath + extension));
    for (const candidate of candidates) {
      const source = existsSync(candidate) ? candidate : undefined;
      const mapped = this.toSource(candidate);
      if (mapped && existsSync(mapped)) return mapped;
      if (source) return source;
    }
    return undefined;
  }

  /** Map a built artifact of a workspace package back to its source file when one exists. */
  private toSource(file: string): string | undefined {
    const relative = path.relative(this.repoRoot, file);
    const match = /^(apps|packages)\/([^/]+)\/dist\/(.+?)(?:\.d)?\.([mc]?)(?:js|ts)$/u.exec(relative);
    if (match) {
      for (const extension of [`.${match[4]}ts`, ".tsx", ".ts"]) {
        const candidate = path.join(this.repoRoot, match[1], match[2], "src", match[3] + extension);
        if (existsSync(candidate)) return candidate;
      }
      return undefined;
    }
    if (/\.d\.[mc]?ts$/u.test(file)) return undefined;
    if (!SOURCE_EXTENSIONS.includes(path.extname(file))) return undefined;
    return file;
  }

  private configFor(file: string) {
    const directory = path.dirname(file);
    let configPath = this.configForDirectory.get(directory);
    if (!this.configForDirectory.has(directory)) {
      configPath = this.ts.findConfigFile(directory, existsSync, "tsconfig.json");
      if (configPath && !path.resolve(configPath).startsWith(this.repoRoot)) configPath = undefined;
      this.configForDirectory.set(directory, configPath);
    }
    if (!configPath) return null;
    if (!this.configs.has(configPath)) {
      const parsed = this.ts.getParsedCommandLineOfConfigFile(configPath, {}, {
        ...(this.ts.sys as object),
        onUnRecoverableConfigFileDiagnostic: () => undefined,
      });
      const options = parsed?.options ?? {};
      const cache = this.ts.createModuleResolutionCache(path.dirname(configPath), (name) => name, options);
      this.configs.set(configPath, { options, cache });
    }
    return this.configs.get(configPath) ?? null;
  }
}

// ---------------------------------------------------------------------------
// Graph, cycles and hazards

export interface ResolvedEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  line: number;
}

export interface ModuleGraph {
  modules: Map<string, ParsedModule>;
  /** Edges that run during evaluation: static, re-export, side-effect, top-level require. */
  edges: Map<string, ResolvedEdge[]>;
  /** import() and lazy require(): reported, never part of an evaluation cycle. */
  lazyEdges: ResolvedEdge[];
  unresolved: { file: string; specifier: string; line: number }[];
  parseFailures: { file: string; message: string }[];
}

export interface GraphInput {
  files: string[];
  read: (file: string) => string;
  resolve: (specifier: string, fromFile: string) => string | undefined;
  /** Bare specifiers that name a workspace package; failing to resolve one is an error. */
  isWorkspaceSpecifier?: (specifier: string) => boolean;
}

export function buildModuleGraph(input: GraphInput): ModuleGraph {
  const modules = new Map<string, ParsedModule>();
  const edges = new Map<string, ResolvedEdge[]>();
  const lazyEdges: ResolvedEdge[] = [];
  const unresolved: ModuleGraph["unresolved"] = [];
  const parseFailures: ModuleGraph["parseFailures"] = [];
  const queued = new Set(input.files);
  const queue = [...input.files];
  const parse = (file: string) => {
    try {
      modules.set(file, parseModule(file, input.read(file)));
    } catch (error) {
      parseFailures.push({ file, message: error instanceof Error ? error.message : String(error) });
    }
  };

  // Files outside the listed set (a fixtures/ or test/ directory, say) join the
  // graph as soon as listed code imports them, so no edge is ever dropped.
  while (queue.length > 0) {
    const file = queue.shift()!;
    parse(file);
    const module = modules.get(file);
    if (!module) continue;
    const out: ResolvedEdge[] = [];
    for (const entry of module.imports) {
      const relative = entry.specifier.startsWith(".") || entry.specifier.startsWith("/");
      if (!relative && !(input.isWorkspaceSpecifier?.(entry.specifier) ?? entry.specifier.startsWith("@/"))) continue;
      const target = input.resolve(entry.specifier, file);
      if (!target) {
        if (/\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|txt|md|html|wasm|json)(?:\?.*)?$/u.test(entry.specifier)) continue;
        unresolved.push({ file, specifier: entry.specifier, line: entry.line });
        continue;
      }
      if (!queued.has(target)) {
        queued.add(target);
        queue.push(target);
      }
      const edge = { from: file, to: target, kind: entry.kind, line: entry.line };
      if (entry.kind === "dynamic") lazyEdges.push(edge);
      else out.push(edge);
    }
    edges.set(file, out);
  }
  return { modules, edges, lazyEdges, unresolved, parseFailures };
}

/** Tarjan's strongly connected components over evaluation edges, iterative to survive deep graphs. */
export function stronglyConnectedComponents(graph: ModuleGraph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  for (const root of graph.modules.keys()) {
    if (index.has(root)) continue;
    const work: { node: string; edge: number }[] = [{ node: root, edge: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const out = graph.edges.get(frame.node) ?? [];
      if (frame.edge < out.length) {
        const next = out[frame.edge]!.to;
        frame.edge += 1;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter);
          counter += 1;
          stack.push(next);
          onStack.add(next);
          work.push({ node: next, edge: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.node);
        const selfLoop = component.length === 1 && (graph.edges.get(component[0]!) ?? []).some((edge) => edge.to === component[0]);
        if (component.length > 1 || selfLoop) components.push(component.sort());
      }
    }
  }
  return components.sort((left, right) => left[0]!.localeCompare(right[0]!));
}

/** Shortest evaluation path from one module to another inside a component. */
export function shortestPath(graph: ModuleGraph, from: string, to: string, within: Set<string>): ResolvedEdge[] | undefined {
  const previous = new Map<string, ResolvedEdge>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length > 0) {
    const node = queue.shift()!;
    for (const edge of graph.edges.get(node) ?? []) {
      if (!within.has(edge.to) || seen.has(edge.to)) continue;
      seen.add(edge.to);
      previous.set(edge.to, edge);
      if (edge.to === to) {
        const path: ResolvedEdge[] = [];
        let cursor = to;
        while (cursor !== from) {
          const step = previous.get(cursor)!;
          path.unshift(step);
          cursor = step.from;
        }
        return path;
      }
      queue.push(edge.to);
    }
  }
  return undefined;
}

export interface BindingOrigin {
  file: string;
  name: string;
  kind: ExportKind;
}

type Resolve = (specifier: string, from: string) => string | undefined;

interface OriginSearch {
  graph: ModuleGraph;
  resolve: Resolve;
  seen: Set<string>;
}

/** Follow re-exports to the module that declares a binding. */
export function originOf(graph: ModuleGraph, file: string, name: string, resolve: Resolve): BindingOrigin | undefined {
  return findOrigin({ graph, resolve, seen: new Set() }, file, name);
}

function findOrigin(search: OriginSearch, file: string, name: string): BindingOrigin | undefined {
  const key = `${file}#${name}`;
  const module = search.graph.modules.get(file);
  if (search.seen.has(key) || !module) return undefined;
  search.seen.add(key);
  if (name === "*") return { file, name, kind: "unknown" };
  const exported = module.exports.get(name);
  if (exported && exported.kind !== "reexport") return { file, name, kind: exported.kind };
  return originThroughReexports(search, module, name)
    ?? originThroughImportedLocal(search, module, exported?.kind === "reexport" ? exported.local : undefined)
    ?? (exported ? { file, name, kind: "unknown" } : undefined);
}

function originThroughReexports(search: OriginSearch, module: ParsedModule, name: string): BindingOrigin | undefined {
  for (const entry of module.imports) {
    if (entry.kind !== "reexport") continue;
    for (const reexport of entry.reexports) {
      const origin = originThroughReexport(search, module.file, entry.specifier, reexport, name);
      if (origin) return origin;
    }
  }
  return undefined;
}

function originThroughReexport(search: OriginSearch, file: string, specifier: string, reexport: Reexport, name: string): BindingOrigin | undefined {
  const named = reexport.exported === name;
  if (!named && !(reexport.exported === "*" && name !== "default")) return undefined;
  const target = search.resolve(specifier, file);
  if (!target) return undefined;
  // `export * as ns from "x"`: reading ns reads the whole of x.
  if (named && reexport.imported === "*") return { file: target, name: "*", kind: "unknown" };
  const targetModule = search.graph.modules.get(target);
  if (!named && !targetModule?.exports.has(name) && !targetModule?.starReexports.length) return undefined;
  return findOrigin(search, target, named ? reexport.imported : name);
}

/** `import { a } from "x"; export { a }` */
function originThroughImportedLocal(search: OriginSearch, module: ParsedModule, local: string | undefined): BindingOrigin | undefined {
  if (!local) return undefined;
  for (const entry of module.imports) {
    const binding = entry.bindings.find((candidate) => candidate.local === local);
    if (!binding) continue;
    const target = search.resolve(entry.specifier, module.file);
    return target ? findOrigin(search, target, binding.imported) : undefined;
  }
  return undefined;
}

export interface Hazard {
  /** Module whose top-level code reads the binding. */
  reader: string;
  line: number;
  binding: string;
  use: "read" | "call";
  via: string[];
  /** Module that declares the binding; it is in the same cycle as the reader. */
  origin: string;
  originName: string;
  originKind: ExportKind;
  /** Evaluation path origin → … → reader: loading the origin first evaluates the reader before the binding exists. */
  path: ResolvedEdge[];
}

/**
 * A top-level read of a binding whose origin is in the reader's own cycle.
 * Hoisted function declarations are initialized before any module in the cycle
 * runs, so merely referencing one is safe; calling it is not, because its body
 * can reach the unfinished module's other bindings.
 */
export function findHazards(graph: ModuleGraph, components: string[][], resolve: Resolve): Hazard[] {
  const componentOf = new Map<string, Set<string>>();
  for (const component of components) {
    const members = new Set(component);
    for (const member of component) componentOf.set(member, members);
  }
  const hazards: Hazard[] = [];
  for (const [file, module] of graph.modules) {
    const members = componentOf.get(file);
    if (members) hazards.push(...moduleHazards(graph, module, members, resolve));
  }
  return hazards.sort((left, right) => left.reader.localeCompare(right.reader) || left.line - right.line);
}

function moduleHazards(graph: ModuleGraph, module: ParsedModule, members: Set<string>, resolve: Resolve): Hazard[] {
  const sources = new Map<string, { specifier: string; imported: string }>();
  for (const entry of module.imports) {
    for (const binding of entry.bindings) sources.set(binding.local, { specifier: entry.specifier, imported: binding.imported });
  }
  const hazards = new Map<string, Hazard>();
  for (const read of module.eagerReads) {
    const source = sources.get(read.local);
    const target = source && resolve(source.specifier, module.file);
    if (!source || !target || !members.has(target)) continue;
    const name = source.imported === "*" ? (read.member ?? "*") : source.imported;
    const origin = (name === "*" ? undefined : originOf(graph, target, name, resolve)) ?? { file: target, name, kind: "unknown" as ExportKind };
    if (!members.has(origin.file) || (origin.kind === "function" && read.use === "read")) continue;
    const key = `${read.line}:${read.local}:${read.member ?? ""}:${read.use}:${origin.file}`;
    if (hazards.has(key)) continue;
    hazards.set(key, {
      reader: module.file,
      line: read.line,
      binding: read.member ? `${read.local}.${read.member}` : read.local,
      use: read.use,
      via: read.via,
      origin: origin.file,
      originName: origin.name,
      originKind: origin.kind,
      path: origin.file === module.file ? [] : shortestPath(graph, origin.file, module.file, members) ?? [],
    });
  }
  return [...hazards.values()];
}

export function readSource(file: string): string {
  return readFileSync(file, "utf8");
}
