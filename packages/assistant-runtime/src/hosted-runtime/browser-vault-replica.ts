import {
  createHash,
} from "node:crypto";
import {
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  memoryDisplayNameSchema,
  experimentFrontmatterSchema,
  experimentOutcomeSchema,
  VAULT_LAYOUT,
  type ExperimentOutcome,
  type ExperimentFrontmatter,
  type MemoryDemographics,
} from "@murphai/contracts";

import { isVaultError, readMemoryDemographics } from "@murphai/core";
import { readProjectableProfileName } from "./vault-share-projection.ts";

async function readReplicaDisplayName(vaultRoot: string): Promise<string | undefined> {
  try {
    const records = await readProjectableProfileName(vaultRoot);
    const data = records[0]?.data;
    return data && "displayName" in data ? memoryDisplayNameSchema.safeParse(data.displayName).data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Memory that can't be read projects as unknown (no field), so one bad memory
 * file never stops the numbers, meals and labs the replica also carries.
 */
async function readReplicaDemographics(vaultRoot: string): Promise<MemoryDemographics | null> {
  try {
    return await readMemoryDemographics(vaultRoot);
  } catch {
    return null;
  }
}

import type {
  CanonicalEntity,
  CanonicalQuerySourceHash,
  QuerySourceManifestEntry,
} from "@murphai/query";
import type { BrowserVaultReplica } from "@murphai/query/browser";
import type { BrowserVaultReplicaSourceStep } from "@murphai/query/browser-replica-server";
import {
  assessBrowserVaultReplicaFreshness,
  HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES,
  type BrowserVaultReplicaFreshnessAssessment,
} from "@murphai/hosted-execution";
import type {
  HostedBrowserVaultReplicaRef,
} from "@murphai/hosted-execution/contracts";
import type {
  HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";

import {
  clearHostedBrowserVaultReplicaOversize,
  readHostedBrowserVaultReplicaOversize,
  writeHostedBrowserVaultReplicaOversize,
} from "./browser-vault-replica-oversize.ts";
import type {
  HostedRuntimePlatform,
} from "./platform.ts";
import type {
  RuntimeWakeSignal,
} from "./runtime-wake.ts";
import {
  restoreHostedWorkspaceRuntimeJobWorkspace,
  type HostedWorkspaceRuntimeRestoreMode,
} from "./workspace-restore.ts";

const HOSTED_BROWSER_VAULT_WARM_SOURCE_STATE_SCHEMA =
  "murph.hosted-browser-vault-warm-source-state.v1";
const HOSTED_BROWSER_VAULT_WARM_SOURCE_STATE_PATH = path.join(
  ".runtime",
  "cache",
  "hosted-browser-vault-source-state.json",
);

interface HostedBrowserVaultWarmSourceState {
  schema: typeof HOSTED_BROWSER_VAULT_WARM_SOURCE_STATE_SCHEMA;
  sourceStateHash: string;
}

export interface HostedBrowserVaultReplicaContentSummary {
  entities: number;
  hasPrivateContent: boolean;
  labResultRows: number;
  metricGoalProgressRows: number;
  metricRows: number;
  metricSelectionRows: number;
  searchRows: number;
  sourceHealthRows: number;
  timelineRows: number;
  weeklySampleSummaries: number;
}

export interface HostedBrowserVaultReplicaSourceSummary {
  fileCount: number;
  totalBytes: number;
}

export interface HostedBrowserVaultReplicaRestoreSummary {
  mode: HostedWorkspaceRuntimeRestoreMode;
  restoreWasCold: boolean;
}

export type HostedBrowserVaultReplicaRefreshStage =
  | "initial_source_hash"
  | "replica_construction"
  | "replica_serialization"
  | "second_source_hash"
  | "replica_write"
  | "ref_publication";

export type HostedBrowserVaultReplicaRefreshAttempt = "initial" | "retry";

export type HostedBrowserVaultReplicaRefreshStep =
  | "initial_source_hash"
  | "replica_construction_initialization"
  | "replica_construction_source_read"
  | "replica_construction_experiment_outcome_read"
  | "replica_construction_projection"
  | "replica_serialization"
  | "second_source_hash"
  | "replica_write"
  | "ref_publication";

type HostedBrowserVaultReplicaConstructionStep = Extract<
  HostedBrowserVaultReplicaRefreshStep,
  | "replica_construction_source_read"
  | "replica_construction_experiment_outcome_read"
  | "replica_construction_projection"
>;

export interface HostedBrowserVaultReplicaRefreshPreparation {
  content: HostedBrowserVaultReplicaContentSummary;
  replica: BrowserVaultReplica;
  restore: HostedBrowserVaultReplicaRestoreSummary;
  source: HostedBrowserVaultReplicaSourceSummary;
}

interface HostedBrowserVaultReplicaSourceReadTiming {
  step: BrowserVaultReplicaSourceStep;
  elapsedMs: number;
}

export type HostedBrowserVaultReplicaRefreshResult =
  | {
      byteLength: number;
      content: HostedBrowserVaultReplicaContentSummary;
      freshness: BrowserVaultReplicaFreshnessAssessment;
      replicaRef: HostedBrowserVaultReplicaRef;
      source: HostedBrowserVaultReplicaSourceSummary;
      status: "published";
    }
  | {
      freshness: BrowserVaultReplicaFreshnessAssessment;
      source: HostedBrowserVaultReplicaSourceSummary;
      status: "skipped_current";
    }
  | {
      byteLength: number;
      maxBytes: number;
      source: HostedBrowserVaultReplicaSourceSummary;
      status: "refresh_failed_too_large";
    }
  | {
      attempt: HostedBrowserVaultReplicaRefreshAttempt;
      configuredTimeoutMs: number;
      currentStepElapsedMs: number;
      refreshElapsedMs: number;
      refreshStage: HostedBrowserVaultReplicaRefreshStage;
      refreshStep: HostedBrowserVaultReplicaRefreshStep;
      source: HostedBrowserVaultReplicaSourceSummary;
      sourceReadAtDeadline?: HostedBrowserVaultReplicaSourceReadTiming;
      status: "deferred_timeout";
    }
  | {
      source: HostedBrowserVaultReplicaSourceSummary;
      status: "deferred_runtime_wake" | "deferred_aborted";
    }
  | {
      source: HostedBrowserVaultReplicaSourceSummary;
      status: "deferred_source_changed";
    }
  | {
      status: "refresh_failed";
      ledgerFamily: string;
      lineNumber: number;
    }
  | {
      status: "publish_conflict" | "skipped_no_port" | "workspace_missing" | "refresh_failed";
    };

function ledgerParseDiagnostic(error: unknown) {
  if (!isVaultError(error) || error.code !== "VAULT_INVALID_JSONL") return undefined;
  const { relativePath, lineNumber } = error.details;
  const ledgerFamily = typeof relativePath === "string" && /^ledger\/(events|samples)\//u.exec(relativePath)?.[1];
  if (!ledgerFamily || typeof lineNumber !== "number" || !Number.isSafeInteger(lineNumber) || lineNumber < 1) return undefined;
  return { ledgerFamily, lineNumber };
}

const DEFAULT_HOSTED_BROWSER_VAULT_REFRESH_TIMEOUT_MS = 60_000;

export async function createHostedBrowserVaultReplicaForSourceState(input: {
  generatedAt?: string;
  onRefreshStep?: (step: HostedBrowserVaultReplicaConstructionStep) => void;
  onSourceStep?: (step: BrowserVaultReplicaSourceStep | null) => void;
  signal?: AbortSignal;
  sourceStateHash: string;
  vaultRoot: string;
}): Promise<BrowserVaultReplica> {
  const {
    createBrowserVaultReplica,
    readBrowserVaultReplicaSource,
  } = await import("@murphai/query/browser-replica-server");
  input.onRefreshStep?.("replica_construction_source_read");
  input.signal?.throwIfAborted();
  const { metricPoints, vault } =
    await readBrowserVaultReplicaSource(input.vaultRoot, {
      onSourceStep: input.onSourceStep,
      signal: input.signal,
    });
  input.onRefreshStep?.("replica_construction_experiment_outcome_read");
  input.signal?.throwIfAborted();
  const outcomeProjection = await readHostedBrowserVaultExperimentOutcomes(
    input.vaultRoot,
    vault.experiments,
    input.signal,
  );
  input.signal?.throwIfAborted();

  input.onRefreshStep?.("replica_construction_projection");
  return await createBrowserVaultReplica({
    demographics: (await readReplicaDemographics(input.vaultRoot)) ?? undefined,
    displayName: await readReplicaDisplayName(input.vaultRoot),
    experimentOutcomes: outcomeProjection.outcomes,
    generatedAt: input.generatedAt,
    metricPoints,
    signal: input.signal,
    sourceBundleHash: input.sourceStateHash,
    vault,
  });
}

export async function createHostedBrowserVaultReplicaRefreshFromWorkspace(input: {
  generatedAt: string;
  platform: HostedRuntimePlatform;
  vaultRoot: string;
  workspace: HostedWorkspaceState | null;
}): Promise<HostedBrowserVaultReplicaRefreshPreparation> {
  const restored = input.workspace
    ? await restoreHostedWorkspaceRuntimeJobWorkspace({
        platform: input.platform,
        vaultRoot: input.vaultRoot,
        workspace: input.workspace,
      })
    : {
        mode: "null-bootstrap" as const,
        restoreWasCold: false,
        vaultRoot: path.resolve(input.vaultRoot),
      };
  const sourceHash = await hashHostedBrowserVaultReplicaSources(restored.vaultRoot);
  const replica = await createHostedBrowserVaultReplicaForSourceState({
    generatedAt: input.generatedAt,
    sourceStateHash: sourceHash.hash,
    vaultRoot: restored.vaultRoot,
  });

  return {
    content: summarizeHostedBrowserVaultReplicaContent(replica),
    replica,
    restore: {
      mode: restored.mode,
      restoreWasCold: restored.restoreWasCold,
    },
    source: summarizeHostedBrowserVaultReplicaSource(sourceHash),
  };
}

export async function refreshHostedBrowserVaultReplicaFromRuntime(input: {
  attempt?: HostedBrowserVaultReplicaRefreshAttempt;
  deadlineMs?: number | null;
  generatedAt?: string | null;
  force?: boolean | null;
  maxAgeMs?: number | null;
  platform: HostedRuntimePlatform;
  runtimeWakeSignal?: RuntimeWakeSignal | null;
  signal?: AbortSignal | null;
  timeoutMs?: number | null;
  vaultRoot: string;
  workspace: HostedWorkspaceState | null;
}): Promise<HostedBrowserVaultReplicaRefreshResult> {
  const port = input.platform.browserVaultReplicaPort ?? null;
  if (!port?.write || !port.publishRef) {
    return { status: "skipped_no_port" };
  }
  const publishRef = port.publishRef;
  if (!input.workspace) {
    return { status: "workspace_missing" };
  }

  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const attempt = input.attempt ?? "initial";
  const configuredTimeoutMs =
    input.timeoutMs ?? DEFAULT_HOSTED_BROWSER_VAULT_REFRESH_TIMEOUT_MS;
  const timeoutMs = input.deadlineMs === null || input.deadlineMs === undefined
    ? configuredTimeoutMs
    : Math.min(
        configuredTimeoutMs,
        Math.max(0, input.deadlineMs - Date.now()),
      );
  const cancellation = createBrowserVaultRefreshCancellation({
    attempt,
    configuredTimeoutMs,
    runtimeWakeSignal: input.runtimeWakeSignal ?? null,
    signal: input.signal ?? null,
    timeoutMs,
  });

  try {
    const sourceBefore = await cancellation.runOwned(
      "initial_source_hash",
      (signal) => readHostedBrowserVaultReplicaSourceState(input.vaultRoot, signal),
    );
    const source = summarizeHostedBrowserVaultReplicaSource(sourceBefore);
    cancellation.recordSource(source);
    const freshness = assessBrowserVaultReplicaFreshness({
      currentSourceHash: sourceBefore.hash,
      maxAgeMs: input.maxAgeMs,
      now: generatedAt,
      replicaRef: input.workspace.browserVaultReplicaRef ?? null,
    });

    if (shouldSkipBrowserVaultReplicaRefresh(freshness, input.force)) {
      return {
        freshness,
        source,
        status: "skipped_current",
      };
    }
    const tooLarge = (byteLength: number) => ({
      byteLength,
      maxBytes: HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES,
      source,
      status: "refresh_failed_too_large" as const,
    });
    const knownOversize = input.force === true
      ? null
      : await readHostedBrowserVaultReplicaOversize({
          sourceStateHash: sourceBefore.hash,
          vaultRoot: input.vaultRoot,
        });
    if (knownOversize !== null) {
      return tooLarge(knownOversize);
    }

    const replica = await cancellation.runOwned(
      "replica_construction",
      (signal) => createHostedBrowserVaultReplicaForSourceState({
        generatedAt,
        onRefreshStep: cancellation.recordConstructionStep,
        onSourceStep: cancellation.recordSourceReadStep,
        signal,
        sourceStateHash: sourceBefore.hash,
        vaultRoot: input.vaultRoot,
      }),
    );
    cancellation.throwIfCancelled();
    const content = summarizeHostedBrowserVaultReplicaContent(replica);
    const serialized = await cancellation.runOwned(
      "replica_serialization",
      (signal) => serializeHostedBrowserVaultReplica(replica, signal),
    );
    cancellation.throwIfCancelled();
    // Stat-level check: a change since the initial hash means the replica may
    // not match `sourceBefore.hash`, so neither publish nor remember its size.
    const sourceChanged = async () =>
      await cancellation.runOwned(
        "second_source_hash",
        (signal) => fingerprintHostedBrowserVaultReplicaSources(input.vaultRoot, signal),
      ) !== sourceBefore.fingerprint;
    if (await sourceChanged()) {
      return {
        source,
        status: "deferred_source_changed",
      };
    }
    if (serialized.byteLength > HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES) {
      await writeHostedBrowserVaultReplicaOversize({
        byteLength: serialized.byteLength,
        sourceStateHash: sourceBefore.hash,
        vaultRoot: input.vaultRoot,
      });
      return tooLarge(serialized.byteLength);
    }
    await clearHostedBrowserVaultReplicaOversize(input.vaultRoot);

    cancellation.throwIfCancelled();
    const replacedReplicaRef = input.workspace.browserVaultReplicaRef ?? null;
    const replicaRef = await cancellation.race(
      "replica_write",
      () => port.write({
        replica,
        replacedReplicaRef,
        serializedReplicaJson: serialized.json,
        signal: cancellation.signal,
      }),
    );
    assertHostedBrowserVaultReplicaWriteMatchesRefresh({
      byteLength: serialized.byteLength,
      replicaRef,
      sourceHash: sourceBefore.hash,
    });

    if (await sourceChanged()) {
      return {
        source,
        status: "deferred_source_changed",
      };
    }

    cancellation.throwIfCancelled();
    const publish = await cancellation.race(
      "ref_publication",
      () => publishRef.call(port, {
        replicaRef,
        signal: cancellation.signal,
      }),
    );
    if (!publish.published) {
      return {
        status: "publish_conflict",
      };
    }

    return {
      byteLength: replicaRef.byteLength,
      content,
      freshness,
      replicaRef,
      source,
      status: "published",
    };
  } catch (error) {
    return toHostedBrowserVaultReplicaRefreshFailure(error);
  } finally {
    cancellation.cleanup();
  }
}

function toHostedBrowserVaultReplicaRefreshFailure(
  error: unknown,
): HostedBrowserVaultReplicaRefreshResult {
  if (!(error instanceof HostedBrowserVaultRefreshDeferredError)) {
    return {
      status: "refresh_failed",
      ...ledgerParseDiagnostic(error),
    };
  }
  if (error.status !== "deferred_timeout") {
    return {
      source: {
        fileCount: 0,
        totalBytes: 0,
      },
      status: error.status,
    };
  }
  return {
    attempt: error.attempt,
    configuredTimeoutMs: error.configuredTimeoutMs,
    currentStepElapsedMs: error.currentStepElapsedMs,
    refreshElapsedMs: error.refreshElapsedMs,
    refreshStage: error.refreshStage,
    refreshStep: error.refreshStep,
    source: error.source ?? {
      fileCount: 0,
      totalBytes: 0,
    },
    sourceReadAtDeadline: error.sourceReadAtDeadline,
    status: error.status,
  };
}

function shouldSkipBrowserVaultReplicaRefresh(
  freshness: BrowserVaultReplicaFreshnessAssessment,
  force: boolean | null | undefined,
): boolean {
  return !freshness.shouldRefresh && force !== true;
}

export function summarizeHostedBrowserVaultReplicaContent(
  replica: BrowserVaultReplica,
): HostedBrowserVaultReplicaContentSummary {
  const contentCounts = {
    entities: replica.entities.length,
    labResultRows: replica.labResultRows.length,
    metricGoalProgressRows: replica.metricGoalProgressRows.length,
    metricRows: replica.metricRows.length,
    searchRows: replica.searchRows.length,
    sourceHealthRows: replica.sourceHealthRows.length,
    timelineRows: replica.timelineRows.length,
    weeklySampleSummaries: replica.weeklySampleSummaries.length,
  };

  return {
    ...contentCounts,
    hasPrivateContent: Object.values(contentCounts).some((count) => count > 0),
    metricSelectionRows: replica.metricSelectionRows.length,
  };
}

export async function readHostedBrowserVaultWarmSourceStateHash(input: {
  vaultRoot: string;
}): Promise<string | null> {
  try {
    const contents = await readFile(
      resolveHostedBrowserVaultWarmSourceStatePath(input.vaultRoot),
      "utf8",
    );
    const parsed: unknown = JSON.parse(contents);
    if (
      !parsed
      || typeof parsed !== "object"
      || Array.isArray(parsed)
      || (parsed as Partial<HostedBrowserVaultWarmSourceState>).schema
        !== HOSTED_BROWSER_VAULT_WARM_SOURCE_STATE_SCHEMA
    ) {
      return null;
    }
    const sourceStateHash =
      (parsed as Partial<HostedBrowserVaultWarmSourceState>).sourceStateHash;
    return typeof sourceStateHash === "string" && sourceStateHash.length > 0
      ? sourceStateHash
      : null;
  } catch {
    return null;
  }
}

export async function writeHostedBrowserVaultWarmSourceStateHashBestEffort(input: {
  sourceStateHash: string | null;
  vaultRoot: string;
}): Promise<void> {
  try {
    if (!input.sourceStateHash) {
      await clearHostedBrowserVaultWarmSourceStateHash(input);
      return;
    }

    const markerPath = resolveHostedBrowserVaultWarmSourceStatePath(input.vaultRoot);
    await mkdir(path.dirname(markerPath), {
      mode: 0o700,
      recursive: true,
    });
    await writeFile(
      markerPath,
      JSON.stringify({
        schema: HOSTED_BROWSER_VAULT_WARM_SOURCE_STATE_SCHEMA,
        sourceStateHash: input.sourceStateHash,
      } satisfies HostedBrowserVaultWarmSourceState) + "\n",
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );
  } catch {
    // The marker only helps the detached live refresh name the current source.
    // Failing to write it should not block workspace progress.
  }
}

export async function clearHostedBrowserVaultWarmSourceStateHash(input: {
  vaultRoot: string;
}): Promise<void> {
  await rm(resolveHostedBrowserVaultWarmSourceStatePath(input.vaultRoot), { force: true });
}

function resolveHostedBrowserVaultWarmSourceStatePath(vaultRoot: string): string {
  return path.join(path.resolve(vaultRoot), HOSTED_BROWSER_VAULT_WARM_SOURCE_STATE_PATH);
}

function summarizeHostedBrowserVaultReplicaSource(
  source: CanonicalQuerySourceHash,
): HostedBrowserVaultReplicaSourceSummary {
  return {
    fileCount: source.fileCount,
    totalBytes: source.totalBytes,
  };
}

interface HostedBrowserVaultOutcomeSource {
  byteLength: number;
  hash: string;
  relativePath: string;
}

interface HostedBrowserVaultOutcomeProjection {
  outcomes: ExperimentOutcome[];
  sources: HostedBrowserVaultOutcomeSource[];
}

interface HostedBrowserVaultReplicaSourceState extends CanonicalQuerySourceHash {
  /**
   * Stat-level identity of the same sources (canonical path, size and mtime
   * plus the small non-canonical inputs), observed no later than `hash`. It
   * detects a change during refresh without re-reading every canonical file.
   */
  fingerprint: string;
}

interface HostedBrowserVaultReplicaNonCanonicalSources {
  demographics: MemoryDemographics | null;
  displayName: string | undefined;
  outcomeSources: readonly HostedBrowserVaultOutcomeSource[];
}

export async function hashHostedBrowserVaultReplicaSources(
  vaultRoot: string,
  signal?: AbortSignal,
): Promise<CanonicalQuerySourceHash> {
  const { fileCount, hash, totalBytes } =
    await readHostedBrowserVaultReplicaSourceState(vaultRoot, signal);
  return { fileCount, hash, totalBytes };
}

async function readHostedBrowserVaultReplicaSourceState(
  vaultRoot: string,
  signal?: AbortSignal,
): Promise<HostedBrowserVaultReplicaSourceState> {
  const {
    hashCanonicalQuerySources,
    listCanonicalSourceManifest,
  } = await import("@murphai/query/browser-replica-server");
  signal?.throwIfAborted();
  // Stat before reading, so the fingerprint never postdates the content hash.
  const manifest = await listCanonicalSourceManifest(vaultRoot, { signal });
  const [canonical, sources] = await readHostedBrowserVaultReplicaSources(
    vaultRoot,
    () => hashCanonicalQuerySources(vaultRoot, { manifest, signal }),
    signal,
  );

  return {
    fileCount: canonical.fileCount + sources.outcomeSources.length,
    fingerprint: digestHostedBrowserVaultReplicaSources(
      digestCanonicalSourceManifest(manifest),
      sources,
    ),
    hash: digestHostedBrowserVaultReplicaSources(canonical.hash, sources),
    totalBytes: sources.outcomeSources.reduce(
      (total, source) => total + source.byteLength,
      canonical.totalBytes,
    ),
  };
}

async function fingerprintHostedBrowserVaultReplicaSources(
  vaultRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  const { listCanonicalSourceManifest } = await import(
    "@murphai/query/browser-replica-server"
  );
  signal?.throwIfAborted();
  const [manifest, sources] = await readHostedBrowserVaultReplicaSources(
    vaultRoot,
    () => listCanonicalSourceManifest(vaultRoot, { signal }),
    signal,
  );
  return digestHostedBrowserVaultReplicaSources(
    digestCanonicalSourceManifest(manifest),
    sources,
  );
}

async function readHostedBrowserVaultReplicaSources<T>(
  vaultRoot: string,
  readCanonical: () => Promise<T>,
  signal?: AbortSignal,
): Promise<[T, HostedBrowserVaultReplicaNonCanonicalSources]> {
  const { readBrowserVaultReplicaExperiments } = await import(
    "@murphai/query/browser-replica-server"
  );
  const [canonicalResult, experimentsResult] =
    await Promise.allSettled([
      readCanonical(),
      readBrowserVaultReplicaExperiments(vaultRoot, { signal }),
    ]);
  if (canonicalResult.status === "rejected") {
    throw canonicalResult.reason;
  }
  if (experimentsResult.status === "rejected") {
    throw experimentsResult.reason;
  }
  signal?.throwIfAborted();
  const outcomeProjection = await readHostedBrowserVaultExperimentOutcomes(
    vaultRoot,
    experimentsResult.value,
    signal,
  );
  signal?.throwIfAborted();

  return [canonicalResult.value, {
    demographics: await readReplicaDemographics(vaultRoot),
    displayName: await readReplicaDisplayName(vaultRoot),
    outcomeSources: outcomeProjection.sources,
  }];
}

function digestHostedBrowserVaultReplicaSources(
  canonicalIdentity: string,
  sources: HostedBrowserVaultReplicaNonCanonicalSources,
): string {
  const digest = createHash("sha256");
  digest.update("murph.hosted-browser-vault-source.v1\0");
  digest.update(canonicalIdentity);
  digest.update("\0displayName\0");
  digest.update(JSON.stringify(sources.displayName ?? null));
  digest.update("\0demographics\0");
  digest.update(JSON.stringify(sources.demographics));
  digest.update("\0");

  for (const source of sources.outcomeSources) {
    digest.update(source.relativePath);
    digest.update("\0");
    digest.update(String(source.byteLength));
    digest.update("\0");
    digest.update(source.hash);
    digest.update("\0");
  }

  return digest.digest("hex");
}

function digestCanonicalSourceManifest(
  manifest: readonly QuerySourceManifestEntry[],
): string {
  const digest = createHash("sha256");
  for (const entry of manifest) {
    digest.update(`${entry.relativePath}\0${entry.sizeBytes}\0${entry.mtimeMs}\0`);
  }
  return digest.digest("hex");
}

async function readHostedBrowserVaultExperimentOutcomes(
  vaultRoot: string,
  experiments: readonly CanonicalEntity[],
  signal?: AbortSignal,
): Promise<HostedBrowserVaultOutcomeProjection> {
  const outcomes: ExperimentOutcome[] = [];
  const sources: HostedBrowserVaultOutcomeSource[] = [];

  for (const entity of experiments) {
    signal?.throwIfAborted();

    const parsedFrontmatter = experimentFrontmatterSchema.safeParse(
      entity.frontmatter ?? entity.attributes,
    );
    if (!parsedFrontmatter.success || !parsedFrontmatter.data.outcomeRef) {
      continue;
    }

    const relativePath = resolveBrowserVaultOutcomeRelativePath(
      parsedFrontmatter.data.outcomeRef.relativePath,
    );
    if (!relativePath) {
      continue;
    }

    const contents = await readOptionalBrowserVaultOutcomeFile(
      path.join(vaultRoot, relativePath),
      signal,
    );
    if (contents === null) {
      continue;
    }

    sources.push({
      byteLength: Buffer.byteLength(contents, "utf8"),
      hash: createHash("sha256").update(contents).digest("hex"),
      relativePath,
    });

    const outcome = parseBrowserVaultOutcome(contents);
    if (
      outcome &&
      browserVaultOutcomeMatchesExperiment(
        outcome,
        parsedFrontmatter.data,
      )
    ) {
      outcomes.push(outcome);
    }
  }

  return {
    outcomes,
    sources: sources.sort((left, right) =>
      left.relativePath.localeCompare(right.relativePath)
    ),
  };
}

function resolveBrowserVaultOutcomeRelativePath(
  value: string | undefined,
): string | null {
  if (!value || value.includes("\\") || path.posix.isAbsolute(value)) {
    return null;
  }

  const normalized = path.posix.normalize(value);
  if (
    normalized !== value ||
    path.posix.dirname(normalized) !== VAULT_LAYOUT.experimentOutcomesDirectory ||
    path.posix.extname(normalized) !== ".json"
  ) {
    return null;
  }

  return normalized;
}

async function readOptionalBrowserVaultOutcomeFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return await readFile(filePath, { encoding: "utf8", signal });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}

function parseBrowserVaultOutcome(contents: string): ExperimentOutcome | null {
  try {
    return experimentOutcomeSchema.parse(JSON.parse(contents));
  } catch {
    return null;
  }
}

function browserVaultOutcomeMatchesExperiment(
  outcome: ExperimentOutcome,
  frontmatter: ExperimentFrontmatter,
): boolean {
  const outcomeRef = frontmatter.outcomeRef;
  if (!outcomeRef) {
    return false;
  }

  return outcome.outcomeId === outcomeRef.outcomeId &&
    (outcomeRef.generatedAt === undefined ||
      outcome.generatedAt === outcomeRef.generatedAt) &&
    outcome.experiment.id === frontmatter.experimentId &&
    outcome.experiment.slug === frontmatter.slug;
}

/** Serialized once: the same JSON is measured and then written. */
async function serializeHostedBrowserVaultReplica(
  replica: unknown,
  signal?: AbortSignal,
): Promise<{ byteLength: number; json: string }> {
  const { stringifyJsonCooperatively } = await import(
    "@murphai/query/browser-replica-server"
  );
  signal?.throwIfAborted();
  const json = await stringifyJsonCooperatively(replica, { signal });
  signal?.throwIfAborted();
  return { byteLength: Buffer.byteLength(json, "utf8"), json };
}

function assertHostedBrowserVaultReplicaWriteMatchesRefresh(input: {
  byteLength: number;
  replicaRef: HostedBrowserVaultReplicaRef;
  sourceHash: string;
}): void {
  if (input.replicaRef.sourceBundleHash !== input.sourceHash) {
    throw new Error("Hosted browser-vault refresh wrote a mismatched source hash.");
  }
  if (
    input.replicaRef.byteLength !== input.byteLength
    || input.replicaRef.byteLength > HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES
  ) {
    throw new Error("Hosted browser-vault refresh wrote invalid byte metadata.");
  }
}

class HostedBrowserVaultRefreshDeferredError extends Error {
  readonly attempt: HostedBrowserVaultReplicaRefreshAttempt;
  readonly configuredTimeoutMs: number;
  readonly currentStepElapsedMs: number;
  readonly refreshElapsedMs: number;
  readonly refreshStage: HostedBrowserVaultReplicaRefreshStage;
  readonly refreshStep: HostedBrowserVaultReplicaRefreshStep;
  readonly source: HostedBrowserVaultReplicaSourceSummary | null;
  readonly sourceReadAtDeadline?: HostedBrowserVaultReplicaSourceReadTiming;
  readonly status: Extract<
    HostedBrowserVaultReplicaRefreshResult["status"],
    "deferred_aborted" | "deferred_runtime_wake" | "deferred_timeout"
  >;

  constructor(input: {
    attempt: HostedBrowserVaultReplicaRefreshAttempt;
    configuredTimeoutMs: number;
    currentStepElapsedMs: number;
    refreshElapsedMs: number;
    refreshStage: HostedBrowserVaultReplicaRefreshStage;
    refreshStep: HostedBrowserVaultReplicaRefreshStep;
    source?: HostedBrowserVaultReplicaSourceSummary | null;
    sourceReadAtDeadline?: HostedBrowserVaultReplicaSourceReadTiming;
    status: HostedBrowserVaultRefreshDeferredError["status"];
  }) {
    super(`Hosted browser-vault refresh ${input.status}.`);
    this.name = "HostedBrowserVaultRefreshDeferredError";
    this.attempt = input.attempt;
    this.configuredTimeoutMs = input.configuredTimeoutMs;
    this.currentStepElapsedMs = input.currentStepElapsedMs;
    this.refreshElapsedMs = input.refreshElapsedMs;
    this.refreshStage = input.refreshStage;
    this.refreshStep = input.refreshStep;
    this.source = input.source ?? null;
    this.sourceReadAtDeadline = input.sourceReadAtDeadline;
    this.status = input.status;
  }
}

function createBrowserVaultRefreshCancellation(input: {
  attempt: HostedBrowserVaultReplicaRefreshAttempt;
  configuredTimeoutMs: number;
  runtimeWakeSignal: RuntimeWakeSignal | null;
  signal: AbortSignal | null;
  timeoutMs: number;
}): {
  cleanup(): void;
  race<T>(
    refreshStage: HostedBrowserVaultReplicaRefreshStage,
    operation: () => Promise<T>,
  ): Promise<T>;
  recordConstructionStep(
    refreshStep: HostedBrowserVaultReplicaConstructionStep,
  ): void;
  recordSource(source: HostedBrowserVaultReplicaSourceSummary): void;
  recordSourceReadStep(step: BrowserVaultReplicaSourceStep | null): void;
  runOwned<T>(
    refreshStage: HostedBrowserVaultReplicaRefreshStage,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  signal: AbortSignal;
  throwIfCancelled(): void;
} {
  let deferred: HostedBrowserVaultRefreshDeferredError | null = null;
  let refreshStage: HostedBrowserVaultReplicaRefreshStage = "initial_source_hash";
  let refreshStep: HostedBrowserVaultReplicaRefreshStep = "initial_source_hash";
  let source: HostedBrowserVaultReplicaSourceSummary | null = null;
  let rejectDeferred: (error: HostedBrowserVaultRefreshDeferredError) => void = () => {};
  const refreshStartedAtMs = Date.now();
  let currentStepStartedAtMs = refreshStartedAtMs;
  const deadlineAtMs = refreshStartedAtMs + Math.max(0, input.timeoutMs);
  let sourceRead: { step: BrowserVaultReplicaSourceStep; startedAtMs: number } | null = null;
  let sourceReadAtDeadline: HostedBrowserVaultReplicaSourceReadTiming | undefined;
  const recordSourceReadStep = (step: BrowserVaultReplicaSourceStep | null) => {
    if (deferred) {
      return;
    }
    const observedAtMs = Date.now();
    // A synchronous operation can cross the deadline before the timer runs.
    // Retain that operation, not a later fast operation or cancellation yield.
    if (
      !sourceReadAtDeadline
      && sourceRead
      && sourceRead.startedAtMs < deadlineAtMs
      && observedAtMs >= deadlineAtMs
    ) {
      sourceReadAtDeadline = {
        step: sourceRead.step,
        elapsedMs: toBoundedHostedBrowserVaultTimingMs(
          observedAtMs - sourceRead.startedAtMs,
        ),
      };
    }
    sourceRead = step === null ? null : { step, startedAtMs: observedAtMs };
  };
  const waiterAbortController = new AbortController();
  const deferredPromise = new Promise<never>((_resolve, reject) => {
    rejectDeferred = reject;
  });
  void deferredPromise.catch(() => undefined);
  const defer = (status: HostedBrowserVaultRefreshDeferredError["status"]) => {
    if (deferred) {
      return;
    }
    recordSourceReadStep(null);
    const deferredAtMs = Date.now();
    const refreshElapsedMs = toBoundedHostedBrowserVaultTimingMs(
      deferredAtMs - refreshStartedAtMs,
    );
    deferred = new HostedBrowserVaultRefreshDeferredError({
      attempt: input.attempt,
      configuredTimeoutMs: toBoundedHostedBrowserVaultTimingMs(
        input.configuredTimeoutMs,
      ),
      currentStepElapsedMs: Math.min(
        refreshElapsedMs,
        toBoundedHostedBrowserVaultTimingMs(
          deferredAtMs - currentStepStartedAtMs,
        ),
      ),
      refreshElapsedMs,
      refreshStage,
      refreshStep,
      source,
      sourceReadAtDeadline,
      status,
    });
    if (!waiterAbortController.signal.aborted) {
      waiterAbortController.abort(deferred);
    }
    rejectDeferred(deferred);
  };
  const externalAbort = () => defer("deferred_aborted");
  const timeout = setTimeout(() => defer("deferred_timeout"), Math.max(0, input.timeoutMs));

  input.signal?.addEventListener("abort", externalAbort, { once: true });
  if (input.signal?.aborted) {
    externalAbort();
  }
  input.runtimeWakeSignal?.wait(waiterAbortController.signal).then(
    () => defer("deferred_runtime_wake"),
    () => undefined,
  );

  return {
    cleanup() {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", externalAbort);
      if (!waiterAbortController.signal.aborted) {
        waiterAbortController.abort(
          new DOMException("Hosted browser-vault refresh finished.", "AbortError"),
        );
      }
    },
    async race<T>(
      nextRefreshStage: HostedBrowserVaultReplicaRefreshStage,
      operation: () => Promise<T>,
    ): Promise<T> {
      refreshStage = nextRefreshStage;
      refreshStep = resolveHostedBrowserVaultRefreshStep(nextRefreshStage);
      currentStepStartedAtMs = Date.now();
      const promise = operation();
      if (deferred) {
        throw deferred;
      }
      return await Promise.race([promise, deferredPromise]);
    },
    recordConstructionStep(nextRefreshStep) {
      refreshStep = nextRefreshStep;
      currentStepStartedAtMs = Date.now();
    },
    recordSource(nextSource: HostedBrowserVaultReplicaSourceSummary) {
      source = nextSource;
    },
    recordSourceReadStep,
    async runOwned<T>(
      nextRefreshStage: HostedBrowserVaultReplicaRefreshStage,
      operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
      refreshStage = nextRefreshStage;
      refreshStep = resolveHostedBrowserVaultRefreshStep(nextRefreshStage);
      currentStepStartedAtMs = Date.now();
      if (deferred) {
        throw deferred;
      }
      try {
        const result = await operation(waiterAbortController.signal);
        if (deferred) {
          throw deferred;
        }
        return result;
      } catch (error) {
        if (deferred) {
          throw deferred;
        }
        throw error;
      }
    },
    signal: waiterAbortController.signal,
    throwIfCancelled() {
      if (deferred) {
        throw deferred;
      }
    },
  };
}

function resolveHostedBrowserVaultRefreshStep(
  refreshStage: HostedBrowserVaultReplicaRefreshStage,
): HostedBrowserVaultReplicaRefreshStep {
  return refreshStage === "replica_construction"
    ? "replica_construction_initialization"
    : refreshStage;
}

function toBoundedHostedBrowserVaultTimingMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}
