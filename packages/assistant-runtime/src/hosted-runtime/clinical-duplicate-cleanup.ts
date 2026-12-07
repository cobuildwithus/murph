import { readdir, readFile, rm, stat } from "node:fs/promises";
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
  CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO,
  CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
  ClinicalDuplicateCleanupYieldedError,
  classifyClinicalDuplicateRuns,
  countClinicalRecordsRuntimeSubdirs,
  executeClinicalDuplicateRunCleanup,
  recheckClinicalDuplicateRunsUnderLocks,
  withClinicalDuplicateCleanupLocks,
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
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_SCHEMA = "murph.clinical-duplicate-cleanup-attempt.v1";
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS = 20 * 60 * 60 * 1000;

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

/**
 * Errors that must bypass `workspaceSystemWork.resume()` and force cold restore.
 * Keeping `HostedCanonicalWriteOutcomeUnknownError` here is intentional across both
 * cleanup and normal checkpoint paths because durable write state is unknown.
 */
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
    && !outcome.attemptMarkerWritten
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
  now?: () => number;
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
      reason: "mode_off" | "ineligible_boundary" | "already_completed" | "attempt_backoff" | "no_clinical_raw";
    }
  | { status: "yielded" }
  | {
      status: "failed_non_fatal";
      preCleanupSnapshotPublished: boolean;
      deletedRuns: number;
      errorName: string;
      errorCode: string | null;
    }
  | {
      status: "dry_run";
      classification: ClinicalDuplicateCleanupClassification;
      runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
    }
  | {
      status: "applied";
      completed: boolean;
      attemptMarkerWritten: boolean;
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

function isCheckpointWakeInterruptionError(error: unknown): boolean {
  return error instanceof Error && error.name === "HostedRuntimeCheckpointInterruptedByWakeError";
}

function readSafeErrorNameAndCode(error: unknown): { errorName: string; errorCode: string | null } {
  const errorName = error instanceof Error && error.name ? error.name : typeof error;
  const rawCode = error && typeof error === "object" ? Reflect.get(error, "code") : undefined;
  const errorCode = typeof rawCode === "string" && /^[A-Za-z0-9._-]{1,80}$/u.test(rawCode) ? rawCode : null;
  return { errorName, errorCode };
}

export function resolveClinicalDuplicateCleanupMarkerPath(vaultRoot: string): string {
  return path.join(
    resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot,
    CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
  );
}

/** Dry-run logs once per vault, so later idle checkpoints don't rescan raw evidence. */
function resolveClinicalDuplicateCleanupDryRunMarkerPath(vaultRoot: string): string {
  return path.join(
    resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot,
    CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
  );
}

export function resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot: string): string {
  return path.join(
    resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot,
    CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME,
  );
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

async function isWithinAttemptBackoff(vaultRoot: string, nowMs: number): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot), "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return false;
    const attemptedAt = Reflect.get(parsed, "attemptedAt");
    if (typeof attemptedAt !== "string") return false;
    const attemptedMs = Date.parse(attemptedAt);
    const elapsed = nowMs - attemptedMs;
    return Number.isFinite(attemptedMs) && elapsed >= 0 && elapsed < HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS;
  } catch {
    return false;
  }
}

async function writeAttemptMarkerBestEffort(vaultRoot: string, nowMs: number): Promise<void> {
  try {
    await writeJsonFileAtomic(
      resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot),
      {
        schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_SCHEMA,
        attemptedAt: new Date(nowMs).toISOString(),
      },
      { mode: 0o600 },
    );
  } catch {
    // Best-effort backoff marker must never fail the normal idle checkpoint.
  }
}

async function clearAttemptMarkerBestEffort(vaultRoot: string): Promise<void> {
  await rm(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot), { force: true }).catch(() => undefined);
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
    attemptMarkerWritten: boolean;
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
            clinicalDuplicateCleanupAttemptMarkerWritten: input.applied.attemptMarkerWritten,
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

function emitNonFatalCleanupErrorLog(input: {
  userId: string;
  mode: "dry-run" | "apply";
  errorName: string;
  errorCode: string | null;
  deletedRuns: number;
}): void {
  emitHostedExecutionStructuredLog({
    component: "runtime",
    level: "warn",
    phase: "checkpoint",
    userId: input.userId,
    message: "Hosted clinical duplicate raw cleanup failed before commit; backing off.",
    details: {
      clinicalDuplicateCleanupMode: input.mode,
      clinicalDuplicateCleanupErrorName: input.errorName,
      clinicalDuplicateCleanupErrorCode: input.errorCode,
      clinicalDuplicateCleanupDeletedRuns: input.deletedRuns,
    },
  });
}

async function writeCompletionMarker(vaultRoot: string, cutoffIso: string): Promise<void> {
  await writeJsonFileAtomic(
    resolveClinicalDuplicateCleanupMarkerPath(vaultRoot),
    { schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA, cutoffIso },
    { mode: 0o600 },
  );
  await clearAttemptMarkerBestEffort(vaultRoot);
}

interface CleanupPassProgress {
  publishingPreCleanupSnapshot: boolean;
  /** Set from a delete's commit start until it returns; any error meanwhile leaves its outcome unknown. */
  destructiveCommitInFlight: boolean;
  preCleanupSnapshotPublished: boolean;
  deletedRuns: number;
}

async function checkCleanupFastSkips(
  input: RunHostedClinicalDuplicateCleanupInput,
  mode: HostedClinicalDuplicateCleanupMode,
  nowMs: number,
): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "skipped" }> | null> {
  if (mode === "off") return { status: "skipped", reason: "mode_off" };
  if (
    input.idleCheckpointTrigger === "shutdown_signal"
    || input.runtimeOwnerHandoffRequested
    || input.canonicalWriteReceiptRecoveryFailed
  ) {
    return { status: "skipped", reason: "ineligible_boundary" };
  }
  if (
    await pathExists(resolveClinicalDuplicateCleanupMarkerPath(input.vaultRoot))
    || (mode === "dry-run" && await pathExists(resolveClinicalDuplicateCleanupDryRunMarkerPath(input.vaultRoot)))
  ) {
    return { status: "skipped", reason: "already_completed" };
  }
  if (await isWithinAttemptBackoff(input.vaultRoot, nowMs)) {
    return { status: "skipped", reason: "attempt_backoff" };
  }
  if (!(await pathExists(path.join(input.vaultRoot, "raw/clinical/fhir")))) {
    return { status: "skipped", reason: "no_clinical_raw" };
  }
  return null;
}

/**
 * One-shot quiescent idle-checkpoint pass for retiring superseded zero-effect
 * pre-#5685 SMART clinical raw copies and their zero-effect receipt shards.
 */
export async function runHostedClinicalDuplicateCleanupAtQuiescentBoundary(
  input: RunHostedClinicalDuplicateCleanupInput,
): Promise<HostedClinicalDuplicateCleanupOutcome> {
  const mode = input.mode ?? HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE;
  const now = input.now ?? Date.now;
  const progress: CleanupPassProgress = {
    publishingPreCleanupSnapshot: false,
    destructiveCommitInFlight: false,
    preCleanupSnapshotPublished: false,
    deletedRuns: 0,
  };

  try {
    const skipped = await checkCleanupFastSkips(input, mode, now());
    if (skipped) return skipped;
    input.signal?.throwIfAborted();
    if (input.shouldYield?.()) return { status: "yielded" };

    const cutoffIso = input.cutoffIso ?? CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO;
    const classification = await classifyClinicalDuplicateRuns({
      vaultRoot: input.vaultRoot,
      cutoffIso,
      readExternalDeferrals: readHostedClinicalDuplicateExternalDeferrals,
      signal: input.signal,
      shouldYield: input.shouldYield,
    });
    const runtimeOtherSubdirFileCounts = await countClinicalRecordsRuntimeSubdirs(input.vaultRoot);

    if (mode === "dry-run") {
      emitCleanupSummaryLog({
        userId: input.userId,
        mode: "dry-run",
        classification,
        runtimeOtherSubdirFileCounts,
      });
      await writeJsonFileAtomic(
        resolveClinicalDuplicateCleanupDryRunMarkerPath(input.vaultRoot),
        { schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA, cutoffIso },
        { mode: 0o600 },
      );
      return { status: "dry_run", classification, runtimeOtherSubdirFileCounts };
    }

    if (classification.eligibleRuns.length === 0) {
      return await finishZeroEligibleApplyPass({
        input,
        cutoffIso,
        nowMs: now(),
        classification,
        runtimeOtherSubdirFileCounts,
      });
    }

    return await applyEligibleClinicalDuplicateRuns({
      input,
      cutoffIso,
      now,
      classification,
      runtimeOtherSubdirFileCounts,
      progress,
    });
  } catch (error) {
    return await settleCleanupPassError({ error, input, mode, now, progress });
  }
}

/**
 * The one place a pass's error is classified: fatal while a destructive commit is in flight,
 * rethrown for runtime aborts, wake interruptions and pre-cleanup snapshot failures, a quiet
 * skip for a yield, and otherwise logged and backed off without failing the checkpoint.
 */
async function settleCleanupPassError(params: {
  error: unknown;
  input: RunHostedClinicalDuplicateCleanupInput;
  mode: HostedClinicalDuplicateCleanupMode;
  now: () => number;
  progress: CleanupPassProgress;
}): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "yielded" | "failed_non_fatal" }>> {
  const { error, input, mode, now, progress } = params;
  // Decided here, outside the lock scope, so a lock-release error cannot hide an in-flight commit.
  if (progress.destructiveCommitInFlight) {
    await input.onFatalBeforeThrow?.();
    if (error instanceof HostedCanonicalWriteOutcomeUnknownError) throw error;
    throw new HostedClinicalDuplicateCleanupFatalError(
      "Hosted clinical duplicate raw cleanup failed after destructive commit started.",
      { cause: error },
    );
  }
  if (
    isFatalClinicalCleanupError(error)
    || isCheckpointWakeInterruptionError(error)
    || input.signal?.aborted === true
    || progress.publishingPreCleanupSnapshot
  ) {
    throw error;
  }
  if (error instanceof ClinicalDuplicateCleanupYieldedError) {
    return { status: "yielded" };
  }
  const { errorName, errorCode } = readSafeErrorNameAndCode(error);
  if (mode !== "off") {
    emitNonFatalCleanupErrorLog({
      userId: input.userId,
      mode,
      errorName,
      errorCode,
      deletedRuns: progress.deletedRuns,
    });
    await writeAttemptMarkerBestEffort(input.vaultRoot, now());
  }
  return {
    status: "failed_non_fatal",
    preCleanupSnapshotPublished: progress.preCleanupSnapshotPublished,
    deletedRuns: progress.deletedRuns,
    errorName,
    errorCode,
  };
}

async function finishZeroEligibleApplyPass(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  cutoffIso: string;
  nowMs: number;
  classification: ClinicalDuplicateCleanupClassification;
  runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
}): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "applied" }>> {
  const { input, cutoffIso, nowMs, classification, runtimeOtherSubdirFileCounts } = params;
  await pruneEmptyClinicalDuplicateBatchDirectories(input.vaultRoot);
  const completed = classification.deferredRuns.length === 0;
  let attemptMarkerWritten = false;
  if (completed) {
    await writeCompletionMarker(input.vaultRoot, cutoffIso);
  } else {
    await writeAttemptMarkerBestEffort(input.vaultRoot, nowMs);
    attemptMarkerWritten = true;
  }
  emitCleanupSummaryLog({
    userId: input.userId,
    mode: "apply",
    classification,
    runtimeOtherSubdirFileCounts,
    applied: {
      completed,
      attemptMarkerWritten,
      stoppedEarly: false,
      deletedRuns: 0,
      deletedFiles: 0,
      deletedBytes: 0,
      recheckSkipped: 0,
    },
  });
  return {
    status: "applied",
    completed,
    attemptMarkerWritten,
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

async function executeOneEligibleRun(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  runExecutor: typeof executeClinicalDuplicateRunCleanup;
  run: ClinicalDuplicateCleanupClassification["eligibleRuns"][number];
  progress: CleanupPassProgress;
}): Promise<{ deletedFileCount: number; deletedByteCount: number }> {
  const { input, runExecutor, run, progress } = params;
  const deleted = await input.persistCanonicalCleanupRun(() =>
    runExecutor({
      vaultRoot: input.vaultRoot,
      run,
      onCommitStart: () => {
        progress.destructiveCommitInFlight = true;
      },
    }),
  );
  progress.destructiveCommitInFlight = false;
  return deleted;
}

async function applyEligibleClinicalDuplicateRuns(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  cutoffIso: string;
  now: () => number;
  classification: ClinicalDuplicateCleanupClassification;
  runtimeOtherSubdirFileCounts: ClinicalRecordsRuntimeSubdirFileCounts;
  progress: CleanupPassProgress;
}): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "applied" | "yielded" }>> {
  const { input, cutoffIso, now, classification, runtimeOtherSubdirFileCounts, progress } = params;
  input.signal?.throwIfAborted();
  if (input.shouldYield?.()) return { status: "yielded" };

  // Disposition 1: publish and acknowledge the pre-cleanup snapshot before any
  // destructive delete so terminal enrichment/index state survives cold restore.
  // Its failures keep normal checkpoint semantics (see the pass's catch).
  progress.publishingPreCleanupSnapshot = true;
  await input.publishPreCleanupSnapshot();
  progress.publishingPreCleanupSnapshot = false;
  progress.preCleanupSnapshotPublished = true;

  const runExecutor = input.executeRunCleanup ?? executeClinicalDuplicateRunCleanup;
  const deadlineAt = now() + (input.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
  let deletedFiles = 0;
  let deletedBytes = 0;
  let recheckSkipped = 0;
  let stoppedEarly = false;

  // One lock hold covers the recheck and every delete, so the recheck stays true for the whole loop.
  await withClinicalDuplicateCleanupLocks(input.vaultRoot, async () => {
    const skipped = await recheckClinicalDuplicateRunsUnderLocks({
      vaultRoot: input.vaultRoot,
      classification,
      readExternalDeferrals: readHostedClinicalDuplicateExternalDeferrals,
      signal: input.signal,
      shouldYield: input.shouldYield,
    });
    recheckSkipped = skipped.size;
    for (const run of classification.eligibleRuns) {
      if (skipped.has(run.runRef)) continue;
      // The deadline applies from the second delete, so every pass that reaches here makes progress.
      const pastDeadline = progress.deletedRuns > 0 && now() >= deadlineAt;
      if (pastDeadline || input.signal?.aborted || input.shouldYield?.()) {
        stoppedEarly = true;
        break;
      }
      const deleted = await executeOneEligibleRun({ input, runExecutor, run, progress });
      progress.deletedRuns += 1;
      deletedFiles += deleted.deletedFileCount;
      deletedBytes += deleted.deletedByteCount;
    }
  });

  await pruneEmptyClinicalDuplicateBatchDirectories(input.vaultRoot);
  const completed = !stoppedEarly && classification.deferredRuns.length === 0 && recheckSkipped === 0;
  let attemptMarkerWritten = false;
  if (completed) {
    await writeCompletionMarker(input.vaultRoot, cutoffIso);
  } else if (!stoppedEarly) {
    await writeAttemptMarkerBestEffort(input.vaultRoot, now());
    attemptMarkerWritten = true;
  }

  emitCleanupSummaryLog({
    userId: input.userId,
    mode: "apply",
    classification,
    runtimeOtherSubdirFileCounts,
    applied: {
      completed,
      attemptMarkerWritten,
      stoppedEarly,
      deletedRuns: progress.deletedRuns,
      deletedFiles,
      deletedBytes,
      recheckSkipped,
    },
  });

  return {
    status: "applied",
    completed,
    attemptMarkerWritten,
    preCleanupSnapshotPublished: true,
    stoppedEarly,
    deletedRuns: progress.deletedRuns,
    deletedFiles,
    deletedBytes,
    recheckSkipped,
    classification,
    runtimeOtherSubdirFileCounts,
  };
}
