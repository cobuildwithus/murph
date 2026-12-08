import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { PHASE_PRODUCTION_BUILD } from "next/constants";

import { resolveHostedWebDistDir } from "../next-artifacts";

/**
 * Post-build proof that every emitted server entry evaluates.
 *
 * On 2026-12-02 an import cycle (#5545) let one module read a constant from
 * another before that module had finished evaluating. Every request whose
 * route loaded the cycle from the wrong end threw "ReferenceError: Cannot
 * access 'S' before initialization" while the module loaded, so the route
 * returned 500 before any handler ran. Unit tests passed because Vitest
 * imports modules in a different order from the compiled bundle, and the
 * browser smoke only visited routes that happened to load the cycle from the
 * safe end.
 *
 * This check loads the build the way cold production instances do:
 *
 * 1. Every route, page, middleware and instrumentation entry first, alone, in
 *    a fresh Node process, because a cold instance can receive any route as
 *    its first request. For pages it also runs every layout, page, template,
 *    error and not-found loader in the segment tree, which is what the first
 *    render evaluates.
 * 2. All entries in one process in several fixed orders, because a warm
 *    instance keeps whatever an earlier route left in the module cache.
 *
 * Any exception while evaluating an entry fails the build.
 */

const webRootArgument = process.argv.indexOf("--web-root");
/** `--web-root <dir>` checks another checkout's build, e.g. to prove the check fails on a known-bad commit. */
const webRoot = webRootArgument > 0 && process.argv[webRootArgument + 1]
  ? path.resolve(process.argv[webRootArgument + 1]!)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_TIMEOUT_MS = 120_000;
/** Entries per process in the first-load phase; the process is replaced after each batch to bound memory. */
const FRESH_BATCH_SIZE = 30;
/** Peak resident memory budgeted per worker when sizing the pool. */
const WORKER_MEMORY_BYTES = 1.5 * 1024 ** 3;
const ORDERED_TIMEOUT_MS = 15 * 60_000;
/** Seeds for the shuffled orders; fixed so a failure reproduces locally. */
const SHUFFLE_SEEDS = [5545, 5558];

// Runs inside each child with plain Node (no tsx hooks), so the emitted CommonJS
// loads exactly as the deployed function loads it. Reports on fd 3 so module
// logging on stdout cannot corrupt the result.
const CHILD_SOURCE = String.raw`
const { realpathSync, writeSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const { entries, distDirectory, fresh } = JSON.parse(process.argv[1]);
const distPrefixes = [...new Set([distDirectory, realpathSync(distDirectory)])].map((directory) => directory + path.sep);
// "fresh" drops every module of the build from the require cache before each
// entry, so the entry evaluates its whole graph from scratch exactly as the
// first route of a new process does. Next's own runtime in node_modules stays
// loaded, as it does for every route an instance serves.
const forgetBuild = () => {
  for (const key of Object.keys(require.cache)) {
    if (distPrefixes.some((prefix) => key.startsWith(prefix))) delete require.cache[key];
  }
};
// next start, the standalone server and Vercel's launcher all set these up
// before the first route loads (AsyncLocalStorage on globalThis, React aliases).
const nextRequire = createRequire(path.join(process.cwd(), "package.json"));
nextRequire("next/dist/server/node-environment");
nextRequire("next/dist/server/require-hook");
const describe = (error) => ({
  name: error && error.name ? String(error.name) : typeof error,
  message: String(error && error.message !== undefined ? error.message : error).slice(0, 4000),
  stack: String((error && error.stack) || "").split("\n").slice(0, 16).join("\n"),
});
let current = null;
const late = [];
process.on("unhandledRejection", (reason) => { late.push({ entry: current, error: describe(reason) }); });
process.on("uncaughtException", (error) => { late.push({ entry: current, error: describe(error) }); });

// The segment tree is [segment, parallelRoutes, modules]. A module slot
// (layout, page, template, error, not-found, ...) is [loader, path], and its
// loader only evaluates the module. Metadata slots are skipped: they need
// request params, and the image modules they load are emitted as their own
// route.js entries, which this check loads anyway.
async function runLoaders(tree, seen) {
  if (!Array.isArray(tree) || seen.has(tree)) return 0;
  seen.add(tree);
  let count = 0;
  const [, parallelRoutes, modules] = tree;
  for (const [slot, value] of Object.entries(modules || {})) {
    if (slot !== "metadata" && Array.isArray(value) && typeof value[0] === "function") {
      await value[0]();
      count += 1;
    }
  }
  for (const child of Object.values(parallelRoutes || {})) count += await runLoaders(child, seen);
  return count;
}

(async () => {
  const results = [];
  for (const entry of entries) {
    current = entry;
    const started = Date.now();
    if (fresh) forgetBuild();
    try {
      const loaded = require(entry);
      const routeModule = loaded && (loaded.routeModule || (loaded.default && loaded.default.routeModule));
      // Route handlers load their module lazily; the server awaits this before the first request.
      if (routeModule && typeof routeModule.ensureUserland === "function") await routeModule.ensureUserland();
      const tree = routeModule && routeModule.userland && routeModule.userland.loaderTree;
      const loaders = tree ? await runLoaders(tree, new Set()) : 0;
      results.push({ entry, ok: true, loaders, ms: Date.now() - started });
    } catch (error) {
      results.push({ entry, ok: false, ms: Date.now() - started, error: describe(error) });
    }
  }
  current = null;
  await new Promise((resolve) => setTimeout(resolve, 100));
  writeSync(3, JSON.stringify({ results, late, maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024) }));
  process.exit(0);
})().catch((error) => {
  writeSync(3, JSON.stringify({ results: [], late: [{ entry: current, error: describe(error) }] }));
  process.exit(0);
});
`;

interface ErrorSummary {
  name: string;
  message: string;
  stack: string;
}

interface EntryResult {
  entry: string;
  ok: boolean;
  ms: number;
  loaders?: number;
  error?: ErrorSummary;
}

interface ChildReport {
  maxRssMb?: number;
  results: EntryResult[];
  late: { entry: string | null; error: ErrorSummary }[];
  exit?: string;
}

export function listServerEntries(distDirectory: string): string[] {
  const server = path.join(distDirectory, "server");
  const entries: string[] = [];
  const walk = (directory: string) => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.name === "route.js" || item.name === "page.js") entries.push(full);
    }
  };
  if (existsSync(path.join(server, "app"))) walk(path.join(server, "app"));
  for (const name of ["middleware.js", "proxy.js", "instrumentation.js"]) {
    const file = path.join(server, name);
    if (existsSync(file)) entries.push(file);
  }
  return entries.sort();
}

/** Deterministic Fisher-Yates shuffle (mulberry32). */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap]!, copy[index]!];
  }
  return copy;
}

function runChild(entries: string[], distDirectory: string, fresh: boolean, timeoutMs: number): Promise<ChildReport> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--max-old-space-size=3072", "-e", CHILD_SOURCE, JSON.stringify({ entries, distDirectory, fresh })], {
      cwd: webRoot,
      env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "", NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "ignore", "pipe", "pipe"],
    });
    let report = "";
    let stderr = "";
    child.stdio[3]!.on("data", (chunk: Buffer) => {
      report += chunk.toString("utf8");
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(report) as ChildReport);
      } catch {
        const reason = signal === "SIGKILL" ? `timed out after ${timeoutMs / 1000}s` : `exited ${code ?? signal} without a report`;
        resolve({ results: [], late: [], exit: `${reason}${stderr ? `\n${stderr.trim().split("\n").slice(-12).join("\n")}` : ""}` });
      }
    });
  });
}

async function pool<T, R>(items: readonly T[], concurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatError(error: ErrorSummary): string {
  const stack = error.stack.split("\n").slice(1, 8).map((line) => `      ${line.trim()}`);
  return [`${error.name}: ${error.message}`, ...stack].join("\n");
}

async function main() {
  const distDirectory = path.join(webRoot, resolveHostedWebDistDir(PHASE_PRODUCTION_BUILD, process.env));
  const entries = listServerEntries(distDirectory);
  if (entries.length === 0) {
    console.error(`Route module load check found no server entries under ${path.relative(webRoot, distDirectory)}/server. Run the production build first.`);
    return 1;
  }
  const relative = (file: string) => path.relative(distDirectory, file);
  // Vercel's standard build machine has 8 GB; size the pool by free memory as well as cores.
  const concurrency = Math.max(1, Number(process.env.MURPH_ROUTE_LOAD_CONCURRENCY)
    || Math.min(8, availableParallelism() - 1, Math.floor(freemem() / WORKER_MEMORY_BYTES)));
  const started = Date.now();
  /** Failures grouped by error, so one broken module reads as one problem with the entries it breaks. */
  const groups = new Map<string, { error: ErrorSummary; where: string[] }>();
  const fail = (where: string, error: ErrorSummary) => {
    const key = `${error.name}: ${error.message}`;
    const group = groups.get(key) ?? { error, where: [] };
    group.where.push(where);
    groups.set(key, group);
  };

  // Each batch shares one process but forgets the build between entries, so
  // every entry still evaluates its graph first. --fresh-process spends one
  // process per entry instead, to cross-check that the two agree.
  const batchSize = process.argv.includes("--fresh-process") ? 1 : FRESH_BATCH_SIZE;
  const batches: string[][] = [];
  for (let index = 0; index < entries.length; index += batchSize) batches.push(entries.slice(index, index + batchSize));
  const isolated = await pool(batches, concurrency, (batch) => runChild(batch, distDirectory, true, ENTRY_TIMEOUT_MS * batch.length));
  let loaders = 0;
  for (const [index, report] of isolated.entries()) {
    const batch = batches[index]!;
    if (report.exit) fail(`first load of one of: ${batch.map(relative).join(", ")}`, { name: "Exit", message: report.exit, stack: "" });
    for (const result of report.results) {
      loaders += result.loaders ?? 0;
      if (!result.ok && result.error) fail(`first load of ${relative(result.entry)}`, result.error);
    }
    for (const late of report.late) fail(`after first load of ${late.entry ? relative(late.entry) : batch.map(relative).join(", ")}`, late.error);
  }
  const isolatedSeconds = (Date.now() - started) / 1000;

  const orders: [string, string[]][] = [
    ["sorted", entries],
    ["reverse", [...entries].reverse()],
    ...SHUFFLE_SEEDS.map((seed): [string, string[]] => [`shuffle seed ${seed}`, shuffled(entries, seed)]),
  ];
  const ordered = await pool(orders, concurrency, ([name, order]) => runChild(order, distDirectory, false, ORDERED_TIMEOUT_MS).then((report) => ({ name, report })));
  for (const { name, report } of ordered) {
    if (report.exit) fail(`all entries in ${name} order`, { name: "Exit", message: report.exit, stack: "" });
    // Later failures in the same process usually cascade from the first, so report only that one.
    const first = report.results.findIndex((result) => !result.ok);
    if (first >= 0) {
      const result = report.results[first]!;
      const after = report.results.slice(first + 1).filter((other) => !other.ok).length;
      fail(`all entries in ${name} order, at entry ${first + 1} (${relative(result.entry)})${after > 0 ? `, then ${after} more` : ""}`, result.error!);
    }
    const late = report.late[0];
    if (late) fail(`all entries in ${name} order, after ${late.entry ? relative(late.entry) : "loading"}`, late.error);
  }

  const peakMb = Math.max(0, ...[...isolated, ...ordered.map(({ report }) => report)].map((report) => report.maxRssMb ?? 0));
  const summary = `${entries.length} entries and ${loaders} segment loaders, each loaded first (${isolatedSeconds.toFixed(0)}s), `
    + `then all together in ${orders.length} orders; ${((Date.now() - started) / 1000).toFixed(0)}s total, `
    + `${concurrency} workers, peak worker memory ${peakMb} MB`;
  if (groups.size > 0) {
    const sections = [...groups.values()].map(({ error, where }) => [
      `  ${formatError(error)}`,
      `    in ${where.length} load(s):`,
      ...where.slice(0, 25).map((item) => `      ${item}`),
      ...(where.length > 25 ? [`      ... and ${where.length - 25} more`] : []),
    ].join("\n"));
    console.error([
      `Route module load check failed: ${groups.size} distinct error(s) across ${summary}.`,
      "A route that throws while its modules evaluate returns 500 to every request a cold instance",
      "serves first. \"Cannot access 'X' before initialization\" means an import cycle; run",
      "`pnpm verify:module-cycles` to see which top-level read runs too early.",
      "",
      ...sections,
    ].join("\n"));
    return 1;
  }
  console.log(`Route module load check passed: ${summary}.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
