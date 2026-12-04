import { spawnSync } from "node:child_process";
import { access, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build, type Metafile } from "esbuild";
import {
  MURPH_HEALTH_COMMONS_PACKAGE_ROOT_ENV,
} from "@murphai/health-commons/runtime";

import {
  collectLazyRunnerBundleOutputPaths,
  collectStaticRunnerBundleOutputPaths,
  RUNNER_BUNDLE_SHARED_EXTERNALS,
  RUNNER_BUNDLE_SHARED_FORBIDDEN_INPUT_MARKERS,
} from "./bundle-shared.js";

// The unbundled container entrypoint evaluates ~960 module files at boot
// (~900 of them under node_modules). In production those land on lazily
// pulled Cloudflare image layers, which made module loading the dominant
// slice of cold-start nodeStartupMs (~2s measured 2026-06-12; V8 parse alone
// is ~0.3s on warm files — see the NODE_COMPILE_CACHE falsification notes in
// the cold-start exec history). Bundling collapses boot to a couple dozen
// chunk reads. The Dockerfile CMD runs this bundled entry; the unbundled
// `dist/` tree stays in the image for the worker artifact and diagnostics.
// The entrypoint graph never reaches the ink/react UI stack, but the shared
// guard markers keep that true.

// Top-level so chunk import.meta.url resolves two levels below the bundle
// root: engine code that derives a package root from its module location
// (e.g. vault-cli PATH candidates) keeps landing on `<bundle>/node_modules`.
export const RUNNER_ENTRYPOINT_BUNDLE_DIRECTORY_NAME = "dist-bundled";

// The vault-share capture worker is a second entry sharing the runner's
// chunks. vault-share-background.ts loads it as a sibling of its own chunk;
// unbundled it would evaluate hundreds of dist modules on every projection.
export const RUNNER_VAULT_SHARE_CAPTURE_WORKER_BUNDLE_NAME =
  "hosted-vault-share-capture-worker";
const RUNNER_VAULT_SHARE_CAPTURE_WORKER_SPECIFIER =
  "@murphai/assistant-runtime/hosted-vault-share-capture-worker";

// Startup budgets over the esbuild metafile make eager import-graph growth fail
// assembly instead of silently regressing cold start. Entry and static-closure
// caps retain their platform-jitter tolerances. Historical total measurements
// below are provenance only: exact-base CI owns total-output growth so ordinary
// local and hosted-local assembly cannot be blocked by a stale fixed ceiling.
//
// Static-closure baseline raised 2026-07-25 on main. The previous baseline left
// the packaged boot closure 735B under its cap, so the next small reviewed
// addition was guaranteed to fail assembly: adding provider-failure diagnosis to
// the voice memo tool measured 7,738,566B in CI. No module entered the boot graph
// for that change, so this is authored-code growth rather than an import
// regression. The baseline leaves roughly 128KB above that measurement so
// ordinary small additions do not re-red the lane. This deliberately widens the
// cold-start guard; keep the forbidden-boot-input markers below as the real
// defense against whole subsystems entering the boot path, and re-baseline down
// if a future prune reclaims the space.
//
// The total budget is expressed as the packaged measurement plus the established
// 32KB allowance for small reviewed additions. An exact measured ceiling was
// tried and reverted: it left zero slack, so an unrelated prompt change on main
// broke assembly. Do not restore the former 250KB operational growth allowance.
//
// Entry baseline raised 2026-07-25 for the hosted message-content retention
// owner. Its mailbox, pending-input, transcript, and inbox cleanup paths are
// intentionally reachable from idle maintenance. The entry measured 1,649,331B
// in CI; full local assembly measured 9,605,653B total and a 7,882,562B static
// closure. No forbidden subsystem entered the boot graph; the markers below
// remain the guard against that regression, while the existing tolerances cover
// ordinary small authored-code growth.
//
// The native iMessage response-card contract, tool, outbox, and transport paths
// measured 9,798,967B total on 2026-07-29. No forbidden subsystem entered the
// boot graph. The later combined measurements below supersede that total while
// retaining the response-card path in the reviewed graph.
//
// Direct/group turn parity, exact-message participant authorization, private
// media, hosted-alert integration, and open-ended experiment outcomes add
// authored code to existing runner chunks without adding a forbidden boot
// input. The combined 2026-07-29 macOS assembly measured an 8,117,894B static
// closure while remaining within the reviewed total budget.
//
// Direct Group subscription handling, Linq group-line recovery, and the
// rich-link retry-integrity guards extend the existing runner chunks without
// adding a forbidden boot input. The combined 2026-07-30 macOS assembly
// measured 9,979,011B. Ratchet the total baseline to that measurement and
// retain the established 32KB allowance.
//
// Daily-nutrition response cards and the durable Linq app-card text fallback
// extend the existing assistant, hosted-runtime, and provider paths without
// adding a forbidden boot input. CI measured 10,020,882B total on 2026-07-31.
//
// Physical notes extend the existing dynamic-tool, hosted-runtime, and Web-port
// paths without adding a forbidden boot input. Linux CI measured 10,012,825B
// total on 2026-07-31.
//
// Deterministic reminder-availability refresh and foreground preemption extend
// the existing hosted-runtime chunk without adding a forbidden boot input.
// Linux CI measured 10,016,296B total on 2026-07-31.
//
// After merging the response-card path with physical notes, deterministic
// reminder refresh, and the checkpoint-first shutdown correction on current
// main, macOS assembly measured a 1,699,250B entry, 8,442,983B static
// closure, and 10,119,605B total on 2026-08-01. No forbidden subsystem
// entered the boot graph. Ratchet each baseline to the merged measurement and
// retain the established allowances.
//
// Source-aware deep- and REM-sleep group projections extend the existing
// vault-share projection path without adding a forbidden boot input. macOS
// assembly measured 10,159,653B total on 2026-08-04; retain the established
// allowance above that measured baseline.
//
// The hosted-local foreground-priority regression adds bounded test-only
// ordering observations to the runner entrypoint. After merging both changes,
// macOS assembly measured 10,186,925B total on 2026-08-05; retain the
// established allowance above that combined measured baseline.
//
// Compact-table response cards extend the existing response-card contract,
// transcript, and Linq delivery paths without adding a forbidden boot input.
// Linux CI measured an 8,540,082B static closure on 2026-08-05; retain the
// established allowance above that reviewed measurement.
//
// Current main combines the reviewed support, usage, provider-routing, and
// response-card additions. Protected Linux predeploy assembly measured
// 10,222,070B total, while two clean macOS packaged assemblies both measured
// 10,273,373B total on 2026-08-05. No forbidden subsystem entered the boot
// graph. Ratchet to the higher cross-platform measurement and retain the
// established reviewed-addition allowance.
//
// Restoring the disabled native-memory provider relay, diagnostics, and usage
// accounting extends those existing runner chunks without adding a forbidden
// boot input. Protected Linux predeploy assembly measured 10,222,098B total
// and macOS measured 10,273,401B total on 2026-08-06. Ratchet to the higher
// cross-platform measurement and retain the same allowance.
//
// Scheduled phone-call authority extends the existing Assistant Engine dynamic
// tool path without adding a forbidden boot input. After merging the native-
// memory relay restoration, macOS measured 10,276,559B total on 2026-08-06;
// retain the established allowance above that combined measurement.
//
// Dynamic-tool request parsing and execution are unnecessary before the first
// Codex tool call. Splitting that runtime from the provider-visible catalog
// reduced the static closure to 8,423,496B while keeping the full output at
// 10,298,233B. Ratchet the static baseline to that measured closure; the
// existing total ceiling already covers the small lazy-chunk boundary cost.
// The bounded @murphai/contracts/zod-runtime surface keeps Zod's required
// English error map while removing the 53-module locale catalog and unrelated
// namespace exports from production workspace imports. A clean macOS assembly
// measured a 1,729,632B entry, 8,182,922B static closure, and 9,862,735B total
// on 2026-08-06. Ratchet the static and total baselines to that implementation
// while retaining the established cross-platform tolerances.
//
// Lazy-loading the rare hosted wake handlers then removes their uncommon
// activation, notification, ask-completion, and Codex-auth
// paths from the static boot closure. After merging the Zod runtime change and
// current main, exact macOS assembly measured a 1,640,840B entry, 8,053,604B
// static closure, and 9,885,077B total on 2026-08-07. Ratchet both startup-path
// baselines while retaining the reviewed Zod total ceiling.
//
// Combining those startup reductions with the dynamic-tool runtime boundary
// measured a 1,641,254B entry, 7,885,509B static closure, and 9,902,746B total
// on 2026-08-07. Against the exact merged-main baseline, the boundary removes
// 168,095B from startup while adding 17,669B of lazy output. Ratchet all three
// measurements while retaining the established cross-platform tolerances.
//
// Replacing the deferred Junction provider's one generated SDK serializer with
// its five-field local predicate leaves entry and static startup bytes unchanged
// while reducing total lazy output to 9,851,385B. Ratchet the total ceiling to
// retain that removal without changing the startup tolerances.
//
// Adding the personalized generated contact card puts its request contract,
// exact-shape parser, direct route resolution, and acknowledgement handling in
// the runner's lazy output. Exact ubuntu assembly measured a 9,887,441B total
// on 2026-08-09; startup entry and static closure are unchanged, so ratchet
// only the total ceiling and keep both startup baselines and all tolerances.
//
// Generated-image delivery continuity adds runtime-owned transcript provenance,
// exact sent-media reply binding, and provider-resume fallback handling to the
// existing assistant chunks without adding a forbidden boot input. Exact macOS
// full hosted-local assembly measured a 8,016,324B static closure and
// 9,994,142B total on 2026-08-09. Ratchet both measurements while retaining
// the established cross-platform tolerances and reviewed-addition allowance.
// Adding the single-message group offer, exact reply ownership, and weekly
// contextualization instructions grows only that lazy assistant output. Exact
// ubuntu assembly measured a 9,933,709B total on 2026-08-10; retain the startup
// baselines and established total tolerance.
//
// Subsequent reviewed biomarker ranges, hosted
// runtime-control compaction, and named-diet guidance moved exact ubuntu total
// output from 9,908,973B to 9,933,847B by 2026-08-10. Entry and static closure
// remain within their existing ceilings and no forbidden subsystem enters the
// boot graph, so ratchet only the total ceiling and keep both startup baselines
// and all tolerances.
//
// Bounded group-tool failure diagnostics plus the strict included-usage read
// contract measured a 9,938,038B total on ubuntu and a 7,983,431B static
// closure on macOS before the mainline additions above were merged. Exact local
// production assembly of the combined graph measured a 9,986,541B total on
// 2026-08-10. Adding the workout response-card contract and canonical command
// reconciliation to that mainline graph measured a 9,994,210B total and
// 8,019,079B static closure on macOS. After adding the timezone and
// deliverable-occurrence projection, exact local production assembly measured
// a 1,674,361B entry, 8,046,334B static closure, and 10,024,188B total. The
// later combined graph measured the same 1,674,361B entry, an 8,044,557B static
// closure, and a 10,022,523B total. Retain the larger reviewed measurements and
// established cross-platform tolerances. The reviewed current-sender private
// completion path previously raised the exact combined macOS total to
// 10,029,806B and the static closure to 8,049,480B without adding a forbidden
// startup input. Adding the recurring-timezone and deliverable-occurrence
// projection to that graph measured a 1,689,761B entry, 8,064,335B static
// closure, and 10,044,661B total. Ratchet the entry and total baselines to the
// exact combined graph while retaining the established cross-platform
// tolerances.
//
// Preserving admitted identity and retry state for Junction blood-pressure
// history extends the deferred provider's lazy output. After merging the later
// mainline runtime boundaries, exact local production assembly of the combined
// graph measured a 1,596,214B entry, 7,718,295B static closure, and 9,637,008B
// total on 2026-08-10. Ratchet the total while retaining the reviewed startup
// baselines and all fixed cross-platform allowances.
//
// Combining that reduced graph with the reviewed current-sender private
// completion path measured a 1,614,630B entry, 7,757,204B static closure, and
// 9,678,656B total on macOS. Both startup measurements remain within the
// retained reviewed baselines, so ratchet only the total ceiling.
//
// Scorer-owned group challenge cards add the normalized score input,
// deterministic scorer, bounded card mapper, and static presentation to that
// combined graph. Exact local production assembly after the latest mainline
// runtime additions measured a 1,619,381B entry, 7,815,801B static closure, and
// 9,770,208B total on 2026-08-10. No forbidden subsystem entered the boot graph,
// so ratchet all three measurements and retain the established narrow
// cross-platform tolerances.
//
// Generated-avatar exact-byte binding plus the subsequent mainline health-
// history and provider additions extend existing lazy outputs without adding a
// forbidden boot input. Exact merged local assembly measured 9,808,583B total
// on 2026-08-11, so ratchet the total only and retain the 32KB allowance.
//
// Bounded Junction sparse-resource policies and current conversation mailbox
// recovery extend existing outputs without adding a forbidden boot input.
// Exact merged production assembly measured a 7,943,465B static closure and
// 9,957,576B total on 2026-08-11; ratchet those two baselines while retaining
// the established cross-platform allowances.
//
// Frequency-aware Junction sparse-history recovery extends the existing
// provider and importer outputs without adding a forbidden boot input. Exact
// current-base Linux CI assembly measured 9,883,360B total on 2026-08-12;
// retain the startup baselines and established 32KB allowance.
//
// The reviewed group-share readiness runtime combined with that current base
// extends existing hosted-runtime chunks without adding a forbidden boot input.
// Linux CI measured a 7,934,975B static closure on 2026-08-12; the matching
// macOS production assembly measured 9,960,217B total. Ratchet both measurements
// and retain the established cross-platform tolerances.
//
// Group-projection delivery ownership and its end-to-end deadline extend the
// same hosted callback graph without adding a forbidden boot input or changing
// runner permissions. Combined macOS assembly with group-share first
// materialization measured a 1,689,721B entry, 7,992,470B static closure, and
// 9,975,121B total. Ratchet each baseline to that integrated measurement and
// retain the established cross-platform tolerances.
//
// The official provider-client migration externalizes the exact-pinned SDKs
// already installed in the runner payload. Its lazy device-sync provider graph
// measured 10,053,341B on macOS; preserve the boot-path ratchets and the
// established 32KB total allowance. Exhaustive Junction activation then
// measured 10,136,931B on macOS, so ratchet the combined integrated baseline.
//
// Source-complete group health sharing extends the existing hosted projection
// and parser outputs without adding a forbidden boot input. Exact merged
// production assembly measured 10,174,998B on Linux and 10,218,245B on macOS
// on 2026-08-13, so ratchet the total to the larger cross-platform measurement
// and retain the established 32KB allowance.
//
// Generation-10 Browser Vault projection adds the replica builder to lazy
// runner output. A dedicated Query server facade keeps that graph off startup;
// exact macOS assembly measured an 8,065,357B static closure and 10,325,065B
// total after the merged AgentMail removal on 2026-08-14. Keep the entry and
// static-closure ratchets below, while giving the previous 10,357,833B total
// cap 10% headroom and retaining the forbidden-startup-input guards.
// The reviewed Junction temporal-fidelity and shared source-authority paths
// extend existing device-sync and hosted-runtime chunks without adding a
// forbidden boot input. Exact merged macOS assembly measured an 8,163,368B
// static closure on 2026-08-14; retain the fixed 96KB platform tolerance.
// The reviewed Telegram phone-call result callback extends the existing hosted
// runtime and Web-control graph without adding a forbidden boot input. Junction
// temporal authority, summary completeness, body composition, and bounded
// workout features extend the same lazy device-sync, importer, and query outputs
// without adding a forbidden boot input. The combined graph measured an
// 8,268,744B static closure on macOS; ratchet that integrated baseline and retain
// the fixed platform tolerance.
// Integrated Junction history extends the existing runner graph without adding
// a forbidden boot input. Exact production assembly measured an 8,367,726B
// static closure on 2026-08-18; ratchet that baseline and retain the fixed
// platform tolerance.
// The merged bounded foreground-state work extends the existing Assistant
// Engine and pending-input paths without adding a forbidden boot input. Exact
// macOS production assembly measured an 8,397,990B static closure on
// 2026-08-19. The resolved combined graph measured an 8,442,444B static closure;
// ratchet that integrated baseline and retain the same tolerance.
// The thin boot kernel measured a 64,257B entry and a 1,950,662B static
// closure across 22 chunks in exact macOS production assembly on 2026-08-27.
// Ratchet bytes and chunk count together so a future eager import cannot hide
// behind code-splitting jitter. Keep a small entry allowance and the
// established cross-platform static-closure allowance.
// Poisoning failed hydration and bounding shutdown while hydration is unsettled
// add 1,186B to the entry/static closure and total while leaving the static
// chunk count unchanged; existing startup tolerances cover that bounded growth.
// Clean exact-preemption handoff adds 586B to total output while remaining
// inside the fixed entry, static-closure, and chunk-count startup budgets.
// Current main's event-ledger and other lazy graph changes combined with the
// thin boot kernel measured 11,552,732B total in exact macOS production
// assembly on 2026-08-28. Ratchet that integrated baseline and retain the fixed
// 32KB total cross-platform allowance; the startup-specific gates stay fixed.
// Recorded device-sync wake revalidation extends the existing lazy runtime
// graph without adding a forbidden boot input. Exact macOS production assembly
// measured 11,592,493B total on 2026-08-30; ratchet only the total baseline and
// retain the fixed cross-platform allowance and all startup-specific gates.
// Progress-fuse projection extends that same lazy graph without adding a boot
// input. Exact macOS production assembly measured 11,678,063B total on
// 2026-08-31; ratchet only the total baseline and retain the fixed
// cross-platform allowance and all startup-specific gates.
// Finite CLI telemetry diagnostics measured a 2,047,343B static closure in
// Node 24.14.1 CI at 379d772f9627, versus 2,044,241B at e771ac134431.
// This 3,102B growth is authored code in the already-imported runtime-state
// timing owner; no new modules, dependencies, or subsystems enter the boot graph.
// Rebaseline only the static closure; retain its fixed 96,000B tolerance.
// PR3753 exact CI measured a 75,840B base entry and a 76,589B candidate.
// The intentional 749B growth is closed completion-receipt diagnostics on
// the existing callback path, with no added I/O or recovery behavior.
// Rebaseline only the entry; retain the fixed tolerances, static-closure and
// chunk-count budgets, and exact-base total-growth guard.
const RUNNER_ENTRYPOINT_BUNDLE_ENTRY_BASELINE_BYTES = 76_589;
const RUNNER_ENTRYPOINT_BUNDLE_STATIC_CLOSURE_BASELINE_BYTES = 2_047_343;
// The recap contracts extracted from the existing game-control schema are now
// shared with the lazy file/preview tools. Esbuild emits that schema as one
// additional static chunk (25 total); no provider implementation enters boot.
// Retain the entry/static byte caps and forbidden-input guards.
// The bundled vault-share capture worker entry shares part of one boot chunk,
// so esbuild splits it in two (26 total). Measured against the same tree with
// only that entry removed: entry +30B, static closure +8,738B, no new boot
// inputs; total +84,565B for the worker's own modules.
const RUNNER_ENTRYPOINT_BUNDLE_STATIC_CHUNK_COUNT_BUDGET = 26;
const RUNNER_ENTRYPOINT_BUNDLE_ENTRY_TOLERANCE_BYTES = 12_000;
const RUNNER_ENTRYPOINT_BUNDLE_STATIC_CLOSURE_TOLERANCE_BYTES = 96_000;
// The @murphai package markers are path suffixes, not node_modules-anchored:
// workspace package inputs appear as `node_modules/@murphai/*/dist/...` in
// the staged production assembly but as `packages/*/dist/...` when bundling
// straight from the repo checkout, and the guard must bite in both shapes.
const RUNNER_ENTRYPOINT_FORBIDDEN_BOOT_INPUT_MARKERS = [
  "node_modules/grammy/",
  "node_modules/node-fetch/",
  "/inboxd/dist/connectors/hosted-conversation.js",
  "/inboxd/dist/connectors/telegram/connector.js",
  "/device-syncd/dist/service.js",
  "/device-syncd/dist/registry.js",
  "/device-syncd/dist/providers/",
  "/importers/dist/",
  "/clinical-records/dist/",
  "node_modules/@junction-api/sdk/",
  "/contracts/dist/examples.js",
  "/assistant-engine/dist/assistant-codex/dynamic-tools.js",
  "/assistant-runtime/dist/hosted-runtime/events/assistant-notification.js",
  "/assistant-runtime/dist/hosted-runtime/events/assistant-ask-completion.js",
  "node_modules/zod/v4/locales/",
] as const;

const RUNNER_ENTRYPOINT_ALLOWED_BOOT_INPUT_MARKERS = [
  "/clinical-records/dist/retrieval-limits.js",
  "node_modules/zod/v4/locales/en.js",
] as const;

export async function bundleRunnerContainerEntrypoint(
  stagedBundleDir: string,
): Promise<void> {
  // Keep esbuild metadata and native probes on the same root through symlinks.
  const bundleDir = await realpath(stagedBundleDir);
  const entryPath = path.join(bundleDir, "dist", "container-entrypoint.js");
  await access(entryPath);

  const bundleOutDir = path.join(
    bundleDir,
    RUNNER_ENTRYPOINT_BUNDLE_DIRECTORY_NAME,
  );
  await rm(bundleOutDir, { force: true, recursive: true });

  const buildResult = await build({
    // Keep source comments and measured startup bytes independent of staging paths.
    absWorkingDir: bundleDir,
    banner: {
      js: "import { createRequire as __runnerEntrypointCreateRequire } from 'node:module'; const require = __runnerEntrypointCreateRequire(import.meta.url);",
    },
    bundle: true,
    entryPoints: [
      { in: entryPath, out: "container-entrypoint" },
      {
        in: RUNNER_VAULT_SHARE_CAPTURE_WORKER_SPECIFIER,
        out: RUNNER_VAULT_SHARE_CAPTURE_WORKER_BUNDLE_NAME,
      },
    ],
    external: [...RUNNER_BUNDLE_SHARED_EXTERNALS],
    format: "esm",
    logLevel: "error",
    metafile: true,
    minifySyntax: true,
    outdir: bundleOutDir,
    platform: "node",
    splitting: true,
    tsconfigRaw: "{}",
  });
  assertRunnerEntrypointBundleInputsStayExternal(
    Object.keys(buildResult.metafile.inputs),
  );
  const entryOutputPath = findRunnerEntrypointBundleEntryOutputPath(
    buildResult.metafile,
  );
  const bundleBytes = assertRunnerEntrypointBundleWithinBudgets(
    buildResult.metafile,
  );
  console.log(
    `runner entrypoint bundle size: entry ${bundleBytes.entryBytes}B (baseline ${RUNNER_ENTRYPOINT_BUNDLE_ENTRY_BASELINE_BYTES}B + ${RUNNER_ENTRYPOINT_BUNDLE_ENTRY_TOLERANCE_BYTES}B tolerance), static boot closure ${bundleBytes.staticClosureBytes}B (baseline ${RUNNER_ENTRYPOINT_BUNDLE_STATIC_CLOSURE_BASELINE_BYTES}B + ${RUNNER_ENTRYPOINT_BUNDLE_STATIC_CLOSURE_TOLERANCE_BYTES}B tolerance) across ${bundleBytes.staticChunkCount} chunks of ${RUNNER_ENTRYPOINT_BUNDLE_STATIC_CHUNK_COUNT_BUDGET} budget, total ${bundleBytes.totalBytes}B (exact-base CI relative guard)`,
  );
  assertRunnerEntrypointBundleBoots({
    bundleDir,
    bundleOutDir,
    // Evaluating the worker entry on the main thread loads its whole static
    // graph without starting a capture.
    lazyChunkOutputPaths: [
      ...collectLazyRunnerEntrypointOutputPaths(buildResult.metafile, entryOutputPath),
      `${RUNNER_ENTRYPOINT_BUNDLE_DIRECTORY_NAME}/${RUNNER_VAULT_SHARE_CAPTURE_WORKER_BUNDLE_NAME}.js`,
    ],
  });
}

// Single source of truth for the production startup budgets: both boot-path
// caps use their measured baseline plus emit-jitter tolerance.
// Exported so a unit test can lock these values (the assembly path calls
// assertRunnerEntrypointBundleWithinBudgets with this as the default).
export function resolveRunnerEntrypointBundleBudgets(): {
  entryBytes: number;
  staticClosureBytes: number;
  staticChunkCount: number;
} {
  return {
    entryBytes:
      RUNNER_ENTRYPOINT_BUNDLE_ENTRY_BASELINE_BYTES
      + RUNNER_ENTRYPOINT_BUNDLE_ENTRY_TOLERANCE_BYTES,
    staticClosureBytes:
      RUNNER_ENTRYPOINT_BUNDLE_STATIC_CLOSURE_BASELINE_BYTES
      + RUNNER_ENTRYPOINT_BUNDLE_STATIC_CLOSURE_TOLERANCE_BYTES,
    staticChunkCount: RUNNER_ENTRYPOINT_BUNDLE_STATIC_CHUNK_COUNT_BUDGET,
  };
}

function assertRunnerEntrypointBundleInputsStayExternal(
  inputPaths: string[],
): void {
  for (const inputPath of inputPaths) {
    for (const marker of RUNNER_BUNDLE_SHARED_FORBIDDEN_INPUT_MARKERS) {
      if (inputPath.includes(`node_modules${marker}`)) {
        throw new Error(
          `runner entrypoint bundle inlined ${inputPath}; keep ${marker.slice(1, -1)} external so the runtime resolves the installed copy.`,
        );
      }
    }
  }
}

// Exported for direct unit testing with synthetic metafiles; the production
// call site always uses the default budgets above.
export function assertRunnerEntrypointBundleWithinBudgets(
  metafile: Metafile,
  budgets: {
    entryBytes: number;
    staticClosureBytes: number;
    staticChunkCount: number;
  }
    = resolveRunnerEntrypointBundleBudgets(),
): {
  entryBytes: number;
  staticClosureBytes: number;
  staticChunkCount: number;
  totalBytes: number;
} {
  const outputs = Object.entries(metafile.outputs);
  const totalBytes = outputs.reduce((sum, [, output]) => sum + output.bytes, 0);

  const entryPath = findRunnerEntrypointBundleEntryOutputPath(metafile);
  const entryBytes = metafile.outputs[entryPath]?.bytes;
  if (entryBytes === undefined) {
    throw new Error(
      `runner entrypoint bundle metafile is missing output ${entryPath}; cannot enforce the entry-chunk byte budget.`,
    );
  }
  const staticBootOutputPaths = collectStaticRunnerBundleOutputPaths(
    metafile,
    entryPath,
  );
  const staticClosureBytes = [...staticBootOutputPaths].reduce(
    (sum, outputPath) => sum + (metafile.outputs[outputPath]?.bytes ?? 0),
    0,
  );
  const staticChunkCount = staticBootOutputPaths.size;
  assertRunnerEntrypointBundleBootInputsAllowed(
    metafile,
    staticBootOutputPaths,
  );

  const violations: string[] = [];
  if (entryBytes > budgets.entryBytes) {
    violations.push(
      `entry chunk ${entryPath} ${entryBytes}B exceeds budget ${budgets.entryBytes}B`,
    );
  }
  if (staticClosureBytes > budgets.staticClosureBytes) {
    violations.push(
      `static boot closure ${staticClosureBytes}B exceeds budget ${budgets.staticClosureBytes}B`,
    );
  }
  if (staticChunkCount > budgets.staticChunkCount) {
    violations.push(
      `static boot closure chunk count ${staticChunkCount} exceeds budget ${budgets.staticChunkCount}`,
    );
  }
  if (violations.length === 0) {
    return { entryBytes, staticClosureBytes, staticChunkCount, totalBytes };
  }

  const largestInputs = Object.entries(metafile.inputs)
    .sort(([, left], [, right]) => right.bytes - left.bytes)
    .slice(0, 10)
    .map(([inputPath, input]) => `  ${input.bytes}B ${inputPath}`);

  throw new Error(
    [
      `runner entrypoint bundle exceeded its byte budget: ${violations.join("; ")}.`,
      "Investigate the largest metafile inputs below. If the growth is intended, update the matching baseline/budget constant to the measured value in the same change (see the baseline comment on the budget constants):",
      ...largestInputs,
    ].join("\n"),
  );
}

function findRunnerEntrypointBundleEntryOutputPath(metafile: Metafile): string {
  // With code splitting, esbuild stamps `entryPoint` on dynamic-import
  // chunks too; the real entry output keeps the entry file's plain name
  // while shared and dynamic chunks carry content-hash suffixes.
  const entryOutput = Object.entries(metafile.outputs).find(
    ([outputPath, output]) =>
      output.entryPoint !== undefined
      && path.basename(outputPath) === "container-entrypoint.js",
  );
  if (!entryOutput) {
    throw new Error(
      "runner entrypoint bundle metafile has no container-entrypoint.js entry-point output; cannot enforce the entry-chunk byte budget.",
    );
  }
  return entryOutput[0];
}

function assertRunnerEntrypointBundleBootInputsAllowed(
  metafile: Metafile,
  bootOutputPaths: Set<string>,
): void {
  const forbiddenInputs = new Set<string>();

  for (const outputPath of bootOutputPaths) {
    const output = metafile.outputs[outputPath];
    if (!output) {
      continue;
    }
    for (const inputPath of Object.keys(output.inputs)) {
      const normalizedInputPath = normalizeMetafilePath(inputPath);
      if (
        RUNNER_ENTRYPOINT_FORBIDDEN_BOOT_INPUT_MARKERS.some((marker) =>
          normalizedInputPath.includes(marker)
        )
        && !RUNNER_ENTRYPOINT_ALLOWED_BOOT_INPUT_MARKERS.some((marker) =>
          normalizedInputPath.includes(marker)
        )
      ) {
        forbiddenInputs.add(inputPath);
      }
    }
  }

  if (forbiddenInputs.size > 0) {
    throw new Error(
      [
        "runner entrypoint bundle includes forbidden inputs in the static boot closure.",
        "Move these imports behind a per-turn dynamic import or a narrow package subpath:",
        ...[...forbiddenInputs].sort().map((inputPath) => `  ${inputPath}`),
      ].join("\n"),
    );
  }
}

export function collectLazyRunnerEntrypointOutputPaths(
  metafile: Metafile,
  entryPath: string,
): Set<string> {
  return collectLazyRunnerBundleOutputPaths(metafile, entryPath);
}

function normalizeMetafilePath(inputPath: string): string {
  return inputPath.replaceAll("\\", "/");
}

// Boot probe on the real assembled artifact: importing the bundled entry must
// evaluate the full module graph (resolving every external from the staged
// node_modules) and expose the supervisor entry function. This catches
// unresolved externals and module-scope crashes at assembly time instead of
// at the first production cold start.
function assertRunnerEntrypointBundleBoots(input: {
  bundleDir: string;
  bundleOutDir: string;
  lazyChunkOutputPaths: string[];
}): void {
  const bundledEntryPath = path.join(
    input.bundleOutDir,
    "container-entrypoint.js",
  );
  const lazyChunks = input.lazyChunkOutputPaths.map((outputPath) => {
    const filePath = path.resolve(input.bundleDir, outputPath.split("/").join(path.sep));
    const relativePath = path.relative(input.bundleOutDir, filePath);
    return {
      path: relativePath.startsWith("..") || path.isAbsolute(relativePath)
        ? normalizeMetafilePath(outputPath)
        : normalizeMetafilePath(relativePath),
      url: pathToFileURL(filePath).href,
    };
  });
  // The entry path travels via env, not argv: with it in argv[1] the module's
  // own main-entrypoint guard would match during the probe import and start
  // the container HTTP server on the assembling machine. Lazy chunk paths use
  // the same env channel so the probe still has no bundle target in argv.
  const probeSource = [
    "const entry = await import(process.env.RUNNER_ENTRYPOINT_BUNDLE_PROBE_PATH);",
    "if (typeof entry.startHostedContainerEntrypoint !== 'function') {",
    "  console.error('bundled container entrypoint is missing startHostedContainerEntrypoint');",
    "  process.exit(3);",
    "}",
    "const lazyChunks = JSON.parse(process.env.RUNNER_ENTRYPOINT_BUNDLE_PROBE_LAZY_CHUNKS ?? '[]');",
    "for (const chunk of lazyChunks) {",
    "  try {",
    "    await import(chunk.url);",
    "  } catch (error) {",
    "    console.error(`bundled lazy chunk failed to evaluate: ${chunk.path}`);",
    "    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));",
    "    process.exit(4);",
    "  }",
    "}",
    "process.exit(0);",
  ].join("\n");
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", probeSource],
    {
      cwd: input.bundleDir,
      encoding: "utf8",
      env: {
        ...process.env,
        [MURPH_HEALTH_COMMONS_PACKAGE_ROOT_ENV]: path.join(
          input.bundleDir,
          "node_modules",
          "@murphai",
          "health-commons",
        ),
        RUNNER_ENTRYPOINT_BUNDLE_PROBE_PATH: pathToFileURL(bundledEntryPath).href,
        RUNNER_ENTRYPOINT_BUNDLE_PROBE_LAZY_CHUNKS: JSON.stringify(lazyChunks),
      },
      timeout: 60_000,
    },
  );
  if (result.status !== 0) {
    throw new Error(
      [
        `runner entrypoint bundle boot probe failed with status ${result.status ?? "unknown"}.`,
        `stderr head: ${(result.stderr ?? "").slice(0, 600)}`,
      ].join("\n"),
    );
  }
}
