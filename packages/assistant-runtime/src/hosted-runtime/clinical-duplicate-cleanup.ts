import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { HostedCanonicalWriteOutcomeUnknownError } from "@murphai/core";
import { emitHostedExecutionStructuredLog } from "@murphai/hosted-execution";
import {
  CLINICAL_REPLY_DEFERRED,
  parseClinicalDeliveryKey,
} from "@murphai/hosted-execution/clinical-records-boundary";
import { resolveRuntimePaths, writeJsonFileAtomic } from "@murphai/runtime-state/node";
import { resolveAssistantStatePaths } from "@murphai/runtime-state/node/assistant-state-fs";
import {
  CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO,
  CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
  classifyClinicalDuplicateRuns,
  countClinicalRecordsRuntimeSubdirs,
  executeClinicalDuplicateRunCleanup,
  pruneEmptyClinicalDuplicateBatchDirectories,
  type ClinicalDuplicateCleanupClassification,
  type ClinicalDuplicateExternalDeferrals,
  type ClinicalRecordsRuntimeSubdirFileCounts,
} from "@murphai/vault-usecases/clinical-duplicate-cleanup";

import { readHostedSystemMailboxState } from "./system-mailbox-state.ts";

export type HostedClinicalDuplicateCleanupMode = "off" | "dry-run" | "apply";

/** PR A deploys dry-run (aggregate logging only); PR B flips this to "apply". */
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE: HostedClinicalDuplicateCleanupMode = "dry-run";

export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA = "murph.clinical-duplicate-cleanup.v1";

const DEFAULT_CLEANUP_DEADLINE_MS = 15_000;

/**
 * Thrown whenever an error occurs after a destructive clinical duplicate raw
 * cleanup commit has started. The caller must NOT resume background workers,
 * publish a snapshot, or write a clean-checkpoint marker.
 */
export class HostedClinicalDuplicateCleanupFatalError extends Error {
  readonly code = "HOSTED_CLINICAL_DUPLICATE_CLEANUP_FATAL" as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HostedClinicalDuplicateCleanupFatalError";
  }
}

export function isFatalClinicalCleanupError(error: unknown): boolean {
  return (
    error instanceof HostedClinicalDuplicateCleanupFatalError
    || error instanceof HostedCanonicalWriteOutcomeUnknownError
  );
}

export function createClinicalDuplicateCleanupSignal(
  runtimeAbortSignal: AbortSignal,
  checkpointInterruptionSignal: AbortSignal | null,
): AbortSignal {
  return checkpointInterruptionSignal
    ? AbortSignal.any([runtimeAbortSignal, checkpointInterruptionSignal])
    : runtimeAbortSignal;
}

export async function finalizeClinicalDuplicateCleanupSnapshot<TCheckpoint>(
  outcome: HostedClinicalDuplicateCleanupOutcome,
  preCleanupCheckpoint: TCheckpoint | null,
  publishFinalSnapshot: () => Promise<TCheckpoint>,
): Promise<TCheckpoint> {
  if (
    outcome.status === "applied"
    && outcome.preCleanupSnapshotPublished
    && outcome.deletedRuns === 0
    && !outcome.completed
    && preCleanupCheckpoint !== null
  ) {
    return preCleanupCheckpoint;
  }
  return await publishFinalSnapshot();
}

export interface RunHostedClinicalDuplicateCleanupInput {
  vaultRoot: string;
  userId: string;
  mode?: HostedClinicalDuplicateCleanupMode;
  cutoffIso?: string;
  deadlineMs?: number;
  idleCheckpointTrigger: string;
  runtimeOwnerHandoffRequested: boolean;
  canonicalWriteReceiptRecoveryFailed: boolean;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
  publishPreCleanupSnapshot: () => Promise<void>;
  persistCanonicalCleanupRun: <T>(write: () => Promise<T>) => Promise<T>;
  onFatalBeforeThrow?: () => Promise<void>;
  executeRunCleanup?: typeof executeClinicalDuplicateRunCleanup;
}

export type HostedClinicalDuplicateCleanupOutcome =
  | {
      status: "skipped";
      reason: "mode_off" | "ineligible_boundary" | "already_completed" | "no_clinical_raw";
    }
  | { status: "yielded" }
  | {
      status: "dry_run";
      classification: ClinicalDuplicateCleanupClassification;
      runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
    }
  | {
      status: "applied";
      completed: boolean;
      preCleanupSnapshotPublished: boolean;
      stoppedEarly: boolean;
      deletedRuns: number;
      deletedFiles: number;
      deletedBytes: number;
      recheckSkipped: number;
      classification: ClinicalDuplicateCleanupClassification;
      runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
    };

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function resolveClinicalDuplicateCleanupMarkerPath(vaultRoot: string): string {
  return path.join(
    resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot,
    CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
  );
}

/** Dry-run logs once per vault, so later idle checkpoints don't rescan raw evidence. */
function resolveClinicalDuplicateCleanupDryRunMarkerPath(vaultRoot: string): string {
  return path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

async function collectMailboxDeferrals(
  vaultRoot: string,
  deferredRunIds: Set<string>,
  deferredJobIds: Set<string>,
): Promise<boolean> {
  try {
    const state = await readHostedSystemMailboxState(vaultRoot);
    for (const item of state.pending) {
      if (item.wake.kind === "clinical-records.sync-requested") {
        if (item.postCheckpointRecord === null) return true;
        deferredRunIds.add(item.wake.runId);
      } else if (item.wake.kind === "clinical-records.apple-batch") {
        if (item.postCheckpointRecord === null) return true;
      } else if (item.wake.kind === "clinical-records.change-recorded") {
        deferredRunIds.add(item.wake.runId);
      } else if (item.wake.kind === "clinical-records.enrichment-requested") {
        deferredJobIds.add(item.wake.jobId);
        if (item.wake.changeRun) deferredRunIds.add(item.wake.changeRun.runId);
      }
      if (item.postCheckpointRecord?.kind === "clinical-records.outcome-recorded") {
        deferredRunIds.add(item.postCheckpointRecord.request.runId);
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function collectCronDeferrals(
  cronJobsPath: string,
  deferredRunIds: Set<string>,
  deferredRunRefs: Set<string>,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(cronJobsPath, "utf8");
  } catch (error) {
    return !isMissingFileError(error);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(Reflect.get(parsed, "jobs"))) {
      return true;
    }
    for (const job of Reflect.get(parsed, "jobs") as unknown[]) {
      if (!job || typeof job !== "object") continue;
      const jobId = Reflect.get(job, "jobId");
      if (typeof jobId === "string" && jobId.startsWith("cron_clinical_change_")) {
        deferredRunRefs.add(jobId.slice("cron_clinical_change_".length));
      }
      const clinicalChange = Reflect.get(job, "clinicalChange");
      if (clinicalChange && typeof clinicalChange === "object") {
        const runId = Reflect.get(clinicalChange, "runId");
        const receiptRef = Reflect.get(clinicalChange, "receiptRef");
        if (typeof runId === "string" && runId) deferredRunIds.add(runId);
        if (typeof receiptRef === "string" && receiptRef) deferredRunRefs.add(receiptRef);
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function collectOutboxDeferrals(
  outboxDirectory: string,
  deferredRunIds: Set<string>,
): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(outboxDirectory, { withFileTypes: true });
  } catch (error) {
    return !isMissingFileError(error);
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(path.join(outboxDirectory, entry.name), "utf8"));
      if (!parsed || typeof parsed !== "object") return true;
      const deliveryKey = Reflect.get(parsed, "deliveryIdempotencyKey");
      const clinical = typeof deliveryKey === "string" ? parseClinicalDeliveryKey(deliveryKey) : null;
      if (!clinical) continue;
      const status = Reflect.get(parsed, "status");
      const lastError = Reflect.get(parsed, "lastError");
      const lastErrorCode = lastError && typeof lastError === "object" ? Reflect.get(lastError, "code") : null;
      const isTerminal =
        status === "sent"
        || status === "abandoned"
        || (status === "failed" && lastErrorCode !== CLINICAL_REPLY_DEFERRED);
      if (!isTerminal) deferredRunIds.add(clinical.runId);
    } catch {
      return true;
    }
  }
  return false;
}

/** Reads hosted mailbox, cron, and outbox state to defer any active clinical work; fails closed on parse errors. */
export async function readHostedClinicalDuplicateExternalDeferrals(
  vaultRoot: string,
): Promise<ClinicalDuplicateExternalDeferrals> {
  const deferredRunIds = new Set<string>();
  const deferredRunRefs = new Set<string>();
  const deferredJobIds = new Set<string>();
  const assistantPaths = resolveAssistantStatePaths(vaultRoot);

  const mailboxDeferAll = await collectMailboxDeferrals(vaultRoot, deferredRunIds, deferredJobIds);
  const cronDeferAll = await collectCronDeferrals(assistantPaths.cronJobsPath, deferredRunIds, deferredRunRefs);
  const outboxDeferAll = await collectOutboxDeferrals(assistantPaths.outboxDirectory, deferredRunIds);

  return {
    deferAll: mailboxDeferAll || cronDeferAll || outboxDeferAll,
    deferredRunIds,
    deferredRunRefs,
    deferredJobIds,
  };
}

function emitCleanupSummaryLog(input: {
  userId: string;
  mode: "dry-run" | "apply";
  classification: ClinicalDuplicateCleanupClassification;
  runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
  applied?: {
    completed: boolean;
    stoppedEarly: boolean;
    deletedRuns: number;
    deletedFiles: number;
    deletedBytes: number;
    recheckSkipped: number;
  };
}): void {
  emitHostedExecutionStructuredLog({
    component: "runtime",
    level: "info",
    phase: "checkpoint",
    userId: input.userId,
    message:
      input.mode === "dry-run"
        ? "Hosted clinical duplicate raw cleanup dry-run completed."
        : "Hosted clinical duplicate raw cleanup apply pass completed.",
    details: {
      clinicalDuplicateCleanupMode: input.mode,
      clinicalDuplicateCleanupCutoffIso: input.classification.cutoffIso,
      clinicalDuplicateCleanupTargetRuns: input.classification.targetRunCount,
      clinicalDuplicateCleanupEligibleRuns: input.classification.eligibleRuns.length,
      clinicalDuplicateCleanupEligibleFiles: input.classification.eligibleFileCount,
      clinicalDuplicateCleanupEligibleBytes: input.classification.eligibleByteCount,
      clinicalDuplicateCleanupPermanentVetoRuns: input.classification.permanentVetoes.length,
      clinicalDuplicateCleanupDeferredRuns: input.classification.deferredRuns.length,
      clinicalDuplicateCleanupVetoCounts: { ...input.classification.vetoCounts },
      clinicalDuplicateCleanupDeferralCounts: { ...input.classification.deferralCounts },
      clinicalDuplicateCleanupRuntimeOtherSubdirFileCounts: { ...input.runtimeOtherSubdirFileCounts },
      ...(input.applied
        ? {
            clinicalDuplicateCleanupCompleted: input.applied.completed,
            clinicalDuplicateCleanupStoppedEarly: input.applied.stoppedEarly,
            clinicalDuplicateCleanupDeletedRuns: input.applied.deletedRuns,
            clinicalDuplicateCleanupDeletedFiles: input.applied.deletedFiles,
            clinicalDuplicateCleanupDeletedBytes: input.applied.deletedBytes,
            clinicalDuplicateCleanupRecheckSkipped: input.applied.recheckSkipped,
          }
        : {}),
    },
  });
}

async function writeCompletionMarker(vaultRoot: string, cutoffIso: string): Promise<void> {
  await writeJsonFileAtomic(
    resolveClinicalDuplicateCleanupMarkerPath(vaultRoot),
    { schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA, cutoffIso },
    { mode: 0o600 },
  );
}

/**
 * One-shot quiescent idle-checkpoint pass for retiring superseded zero-effect
 * pre-#5685 SMART clinical raw copies and their zero-effect receipt shards.
 */
export async function runHostedClinicalDuplicateCleanupAtQuiescentBoundary(
  input: RunHostedClinicalDuplicateCleanupInput,
): Promise<HostedClinicalDuplicateCleanupOutcome> {
  const mode = input.mode ?? HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE;
  if (mode === "off") return { status: "skipped", reason: "mode_off" };
  if (
    input.idleCheckpointTrigger === "shutdown_signal"
    || input.runtimeOwnerHandoffRequested
    || input.canonicalWriteReceiptRecoveryFailed
  ) {
    return { status: "skipped", reason: "ineligible_boundary" };
  }
  if (await pathExists(resolveClinicalDuplicateCleanupMarkerPath(input.vaultRoot))
    || (mode === "dry-run" && await pathExists(resolveClinicalDuplicateCleanupDryRunMarkerPath(input.vaultRoot)))) {
    return { status: "skipped", reason: "already_completed" };
  }
  if (!(await pathExists(path.join(input.vaultRoot, "raw/clinical/fhir")))) {
    return { status: "skipped", reason: "no_clinical_raw" };
  }
  input.signal?.throwIfAborted();
  if (input.shouldYield?.()) return { status: "yielded" };

  const cutoffIso = input.cutoffIso ?? CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO;
  const classification = await classifyClinicalDuplicateRuns({
    vaultRoot: input.vaultRoot,
    cutoffIso,
    readExternalDeferrals: readHostedClinicalDuplicateExternalDeferrals,
    signal: input.signal,
  });
  const runtimeOtherSubdirFileCounts = await countClinicalRecordsRuntimeSubdirs(input.vaultRoot);

  if (mode === "dry-run") {
    emitCleanupSummaryLog({
      userId: input.userId,
      mode: "dry-run",
      classification,
      runtimeOtherSubdirFileCounts,
    });
    await writeJsonFileAtomic(resolveClinicalDuplicateCleanupDryRunMarkerPath(input.vaultRoot),
      { schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA, cutoffIso }, { mode: 0o600 });
    return { status: "dry_run", classification, runtimeOtherSubdirFileCounts };
  }

  if (classification.eligibleRuns.length === 0) {
    await pruneEmptyClinicalDuplicateBatchDirectories(input.vaultRoot);
    const completed = classification.deferredRuns.length === 0;
    if (completed) await writeCompletionMarker(input.vaultRoot, cutoffIso);
    emitCleanupSummaryLog({
      userId: input.userId,
      mode: "apply",
      classification,
      runtimeOtherSubdirFileCounts,
      applied: { completed, stoppedEarly: false, deletedRuns: 0, deletedFiles: 0, deletedBytes: 0, recheckSkipped: 0 },
    });
    return {
      status: "applied",
      completed,
      preCleanupSnapshotPublished: false,
      stoppedEarly: false,
      deletedRuns: 0,
      deletedFiles: 0,
      deletedBytes: 0,
      recheckSkipped: 0,
      classification,
      runtimeOtherSubdirFileCounts,
    };
  }

  return await applyEligibleClinicalDuplicateRuns({
    input,
    cutoffIso,
    classification,
    runtimeOtherSubdirFileCounts,
  });
}

async function executeOneEligibleRun(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  runExecutor: typeof executeClinicalDuplicateRunCleanup;
  cutoffIso: string;
  run: ClinicalDuplicateCleanupClassification["eligibleRuns"][number];
  deletedRunsSoFar: number;
}): Promise<
  | { kind: "deleted"; fileCount: number; byteCount: number }
  | { kind: "recheck_skipped" }
  | { kind: "aborted_after_progress" }
> {
  const { input, runExecutor, cutoffIso, run, deletedRunsSoFar } = params;
  let commitStarted = false;
  try {
    const result = await input.persistCanonicalCleanupRun(() =>
      runExecutor({
        vaultRoot: input.vaultRoot,
        connectionId: run.connectionId,
        runId: run.runId,
        cutoffIso,
        readExternalDeferrals: readHostedClinicalDuplicateExternalDeferrals,
        onCommitStart: () => {
          commitStarted = true;
        },
        signal: input.signal,
      }),
    );
    return result.deleted
      ? { kind: "deleted", fileCount: result.deletedFileCount, byteCount: result.deletedByteCount }
      : { kind: "recheck_skipped" };
  } catch (error) {
    if (commitStarted) {
      await input.onFatalBeforeThrow?.();
      if (error instanceof HostedCanonicalWriteOutcomeUnknownError) throw error;
      throw new HostedClinicalDuplicateCleanupFatalError(
        "Hosted clinical duplicate raw cleanup failed after destructive commit started.",
        { cause: error },
      );
    }
    if (input.signal?.aborted && deletedRunsSoFar > 0) {
      return { kind: "aborted_after_progress" };
    }
    throw error;
  }
}

async function applyEligibleClinicalDuplicateRuns(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  cutoffIso: string;
  classification: ClinicalDuplicateCleanupClassification;
  runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
}): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "applied" }>> {
  const { input, cutoffIso, classification, runtimeOtherSubdirFileCounts } = params;
  input.signal?.throwIfAborted();
  if (input.shouldYield?.()) {
    return {
      status: "applied",
      completed: false,
      preCleanupSnapshotPublished: false,
      stoppedEarly: true,
      deletedRuns: 0,
      deletedFiles: 0,
      deletedBytes: 0,
      recheckSkipped: 0,
      classification,
      runtimeOtherSubdirFileCounts,
    };
  }

  // Disposition 1: publish and acknowledge the pre-cleanup snapshot before any
  // destructive delete so terminal enrichment/index state survives cold restore.
  await input.publishPreCleanupSnapshot();

  const runExecutor = input.executeRunCleanup ?? executeClinicalDuplicateRunCleanup;
  const deadlineAt = Date.now() + (input.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
  let deletedRuns = 0;
  let deletedFiles = 0;
  let deletedBytes = 0;
  let recheckSkipped = 0;
  let stoppedEarly = false;

  for (const run of classification.eligibleRuns) {
    if (Date.now() >= deadlineAt || input.signal?.aborted || input.shouldYield?.()) {
      stoppedEarly = true;
      break;
    }
    const step = await executeOneEligibleRun({
      input,
      runExecutor,
      cutoffIso,
      run,
      deletedRunsSoFar: deletedRuns,
    });
    if (step.kind === "deleted") {
      deletedRuns += 1;
      deletedFiles += step.fileCount;
      deletedBytes += step.byteCount;
    } else if (step.kind === "recheck_skipped") {
      recheckSkipped += 1;
    } else {
      stoppedEarly = true;
      break;
    }
  }

  await pruneEmptyClinicalDuplicateBatchDirectories(input.vaultRoot);
  const completed = !stoppedEarly && classification.deferredRuns.length === 0 && recheckSkipped === 0;
  if (completed) await writeCompletionMarker(input.vaultRoot, cutoffIso);

  emitCleanupSummaryLog({
    userId: input.userId,
    mode: "apply",
    classification,
    runtimeOtherSubdirFileCounts,
    applied: { completed, stoppedEarly, deletedRuns, deletedFiles, deletedBytes, recheckSkipped },
  });

  return {
    status: "applied",
    completed,
    preCleanupSnapshotPublished: true,
    stoppedEarly,
    deletedRuns,
    deletedFiles,
    deletedBytes,
    recheckSkipped,
    classification,
    runtimeOtherSubdirFileCounts,
  };
}
