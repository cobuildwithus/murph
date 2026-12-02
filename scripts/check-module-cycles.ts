import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildModuleGraph,
  findHazards,
  listWorkspaceMembers,
  listWorkspaceSourceFiles,
  readSource,
  shortestPath,
  stronglyConnectedComponents,
  WorkspaceResolver,
  type Hazard,
  type ModuleGraph,
} from "./module-cycles/analyze.ts";

// Fails CI when a module can be evaluated before something it reads at top level.
//
// 1. Hazards: a top-level read (or call) of a binding declared in a module of the
//    reader's own import cycle. Some entry order evaluates the reader first and
//    throws "Cannot access 'X' before initialization". Zero tolerance.
// 2. Cycles: every runtime import cycle must already be in the baseline, and no
//    baseline cycle may grow or merge. Fixing one shrinks the baseline, which must
//    then be rewritten, so the list only ever gets shorter.
// 3. Coverage: an import of workspace code that cannot be resolved or a file that
//    cannot be parsed would hide edges, so both fail.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BASELINE_PATH = path.join(repoRoot, "scripts", "module-cycles", "baseline.json");
/** Files written by a build step and ignored by git; they cannot be analyzed before the build. */
const GENERATED_SPECIFIER = /\.generated(?:\.[mc]?[jt]sx?)?$/u;

export interface Baseline {
  cycles: string[][];
}

export interface BaselineComparison {
  /** Current cycles that are not inside any baseline cycle: new, grown or merged. */
  added: string[][];
  /** Baseline cycles that no longer exist exactly: fixed or shrunk. */
  stale: string[][];
}

export function compareWithBaseline(current: string[][], baseline: string[][]): BaselineComparison {
  const key = (cycle: string[]) => [...cycle].sort().join("\n");
  const baselineSets = baseline.map((cycle) => new Set(cycle));
  const currentKeys = new Set(current.map(key));
  return {
    added: current.filter((cycle) => !baselineSets.some((members) => cycle.every((file) => members.has(file)))),
    stale: baseline.filter((cycle) => !currentKeys.has(key(cycle))),
  };
}

export function analyzeWorkspace(root = repoRoot) {
  const members = listWorkspaceMembers(root);
  const files = listWorkspaceSourceFiles(root, members);
  const resolver = new WorkspaceResolver(root);
  const resolve = (specifier: string, from: string) => resolver.resolve(specifier, from);
  const graph = buildModuleGraph({
    files,
    read: readSource,
    resolve,
    isWorkspaceSpecifier: (specifier) => resolver.isWorkspaceSpecifier(specifier),
  });
  const cycles = stronglyConnectedComponents(graph);
  const hazards = findHazards(graph, cycles, resolve);
  const unresolved = graph.unresolved.filter((entry) => !GENERATED_SPECIFIER.test(entry.specifier));
  return { files, graph, cycles, hazards, unresolved };
}

const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

function describeCycle(graph: ModuleGraph, cycle: string[], root: string): string {
  const members = new Set(cycle);
  const start = cycle[0]!;
  const back = (graph.edges.get(start) ?? []).filter((edge) => members.has(edge.to));
  let best: string[] | undefined;
  for (const edge of back) {
    const rest = edge.to === start ? [] : shortestPath(graph, edge.to, start, members);
    if (!rest) continue;
    const steps = [`${relative(root, start)}:${edge.line}`, ...rest.map((step) => `${relative(root, step.from)}:${step.line}`)];
    if (!best || steps.length < best.length) best = steps;
  }
  return best ? `${best.join("\n      → ")}\n      → ${relative(root, start)}` : cycle.map((file) => relative(root, file)).join(", ");
}

function describeHazard(hazard: Hazard, root: string): string {
  const where = `${relative(root, hazard.reader)}:${hazard.line}`;
  const what = hazard.use === "call" ? `calls ${hazard.binding}()` : `reads ${hazard.binding}`;
  const via = hazard.via.length > 0 ? ` (inside ${hazard.via.join(" → ")}, which top-level code runs)` : "";
  const declared = `${relative(root, hazard.origin)} declares ${hazard.originName} (${hazard.originKind})`;
  const order = hazard.path.length > 0
    ? hazard.path.map((step) => `${relative(root, step.from)}:${step.line}`).join("\n        → ") + `\n        → ${relative(root, hazard.reader)}`
    : relative(root, hazard.reader);
  return [
    `  ${where} ${what} while the module evaluates${via}.`,
    `    ${declared}, and the two are in one import cycle.`,
    "    Loading the declaring module first evaluates the reader before the binding exists:",
    `        ${order}`,
  ].join("\n");
}

function main(argv: string[]) {
  const writeBaseline = argv.includes("--write-baseline");
  const started = Date.now();
  const { graph, cycles, hazards, unresolved } = analyzeWorkspace();
  const relativeCycles = cycles.map((cycle) => cycle.map((file) => relative(repoRoot, file)));
  const problems: string[] = [];

  if (graph.parseFailures.length > 0) {
    problems.push(`Could not parse ${graph.parseFailures.length} file(s), so their imports are unknown:\n`
      + graph.parseFailures.map((failure) => `  ${relative(repoRoot, failure.file)}: ${failure.message}`).join("\n"));
  }
  if (unresolved.length > 0) {
    problems.push(`Could not resolve ${unresolved.length} workspace import(s); unresolved edges can hide a cycle:\n`
      + unresolved.map((entry) => `  ${relative(repoRoot, entry.file)}:${entry.line} imports "${entry.specifier}"`).join("\n"));
  }
  if (hazards.length > 0) {
    problems.push([
      `${hazards.length} top-level read(s) can run before the binding they read is initialized.`,
      "In production this throws \"ReferenceError: Cannot access 'X' before initialization\" for every request",
      "that loads the modules in that order (the 2026-12-02 outage, #5545 → #5558).",
      "",
      ...hazards.map((hazard) => describeHazard(hazard, repoRoot)),
      "",
      "Fix it by breaking the cycle (move what both sides need into a leaf module that imports",
      "neither) or by reading the binding inside a function instead of at module top level.",
    ].join("\n"));
  }

  if (writeBaseline) {
    if (hazards.length > 0) {
      problems.push("Refusing to write a baseline while hazards exist; hazards cannot be baselined.");
    } else {
      writeFileSync(BASELINE_PATH, `${JSON.stringify({ cycles: relativeCycles } satisfies Baseline, null, 2)}\n`);
      console.log(`Wrote ${relativeCycles.length} cycle(s) to ${relative(repoRoot, BASELINE_PATH)}.`);
    }
  } else {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
    const { added, stale } = compareWithBaseline(relativeCycles, baseline.cycles);
    if (added.length > 0) {
      problems.push([
        `${added.length} import cycle(s) are new or larger than the baseline allows.`,
        "A cycle that only reads its peers inside functions works today but turns into an outage",
        "the moment someone adds a top-level read, and its evaluation order depends on which route",
        "loads first. Break it instead of adding to the baseline:",
        ...added.map((cycle) => `  ${cycle.length} modules:\n      ${describeCycle(graph, cycle.map((file) => path.join(repoRoot, file)), repoRoot)}`),
      ].join("\n"));
    }
    if (stale.length > 0) {
      problems.push([
        `${stale.length} baseline cycle(s) shrank or disappeared. Lock in the improvement:`,
        "  pnpm verify:module-cycles --write-baseline",
        ...stale.map((cycle) => `  was: ${cycle.join(", ")}`),
      ].join("\n"));
    }
  }

  const summary = `${graph.modules.size} modules, ${[...graph.edges.values()].reduce((sum, list) => sum + list.length, 0)} evaluation edges, `
    + `${cycles.length} cycle(s), ${hazards.length} hazard(s) in ${((Date.now() - started) / 1000).toFixed(1)}s`;
  if (problems.length > 0) {
    console.error(`Module evaluation-order check failed (${summary}).\n\n${problems.join("\n\n")}`);
    return 1;
  }
  console.log(`Module evaluation-order check passed: ${summary}.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
