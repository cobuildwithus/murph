import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { HostedCanonicalWriteOutcomeUnknownError, resolveVaultPathOnDisk } from "@murphai/core";
import { emitHostedExecutionStructuredLog } from "@murphai/hosted-execution";
import { resolveRuntimePaths } from "@murphai/runtime-state/node";
import {
  CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
  ClinicalDuplicateCleanupYieldedError,
  LEGACY_CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAMES,
  chunkClinicalRawRetirement,
  classifyClinicalRawRetirement,
  hasClinicalRawEvidence,
  pruneClinicalDuplicateCleanupRuntime,
  readClinicalRawBatchSetSha256,
  recheckClinicalRawRetirementUnderLocks,
  retireClinicalRawBatches,
  withClinicalDuplicateCleanupLocks,
  type ClinicalRawRetirementClassification,
  type ClinicalRuntimePruneResult,
  type RetirableClinicalBatch,
} from "@murphai/vault-usecases/clinical-duplicate-cleanup";

import { readHostedSystemMailboxState } from "./system-mailbox-state.ts";

export type HostedClinicalDuplicateCleanupMode = "off" | "dry-run" | "apply";

/** Retires at the conversation idle checkpoint; "dry-run" logs the aggregate counts only. */
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE: HostedClinicalDuplicateCleanupMode = "apply";

/** Changes when the retirement rules do, so a marker from earlier rules covers nothing and every vault runs once under the new ones. */
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA = "murph.clinical-raw-retirement-pass.v8";
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_SCHEMA = "murph.clinical-raw-retirement-attempt.v1";
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS = 20 * 60 * 60 * 1000;
/** A completed pass covers the batches it saw for a week, so a file whose pin is released since waits at most that long. */
export const HOSTED_CLINICAL_DUPLICATE_CLEANUP_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_CLEANUP_DEADLINE_MS = 15_000;

/**
 * Thrown whenever an error occurs after a destructive retirement commit has started.
 * The caller must NOT resume background workers, publish a snapshot, or write a
 * clean-checkpoint marker.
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

export interface RunHostedClinicalDuplicateCleanupInput {
  vaultRoot: string;
  userId: string;
  mode?: HostedClinicalDuplicateCleanupMode;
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
  executeRetirement?: typeof retireClinicalRawBatches;
  executeRuntimePrune?: typeof pruneClinicalDuplicateCleanupRuntime;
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
      retiredCommits: number;
      errorName: string;
      errorCode: string | null;
    }
  | {
      status: "dry_run";
      classification: ClinicalRawRetirementClassification;
    }
  | {
      status: "applied";
      completed: boolean;
      attemptMarkerWritten: boolean;
      preCleanupSnapshotPublished: boolean;
      stoppedEarly: boolean;
      retiredCommits: number;
      retiredFiles: number;
      retiredBytes: number;
      recheckDroppedFiles: number;
      runtimePrune?: ClinicalRuntimePruneResult;
      classification: ClinicalRawRetirementClassification;
    };

type AppliedCounts = Pick<
  Extract<HostedClinicalDuplicateCleanupOutcome, { status: "applied" }>,
  "completed" | "attemptMarkerWritten" | "stoppedEarly" | "retiredCommits" | "retiredFiles" | "retiredBytes" | "recheckDroppedFiles" | "runtimePrune"
>;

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

function clinicalRuntimePath(vaultRoot: string, filename: string): string {
  return path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, filename);
}

export function resolveClinicalDuplicateCleanupMarkerPath(vaultRoot: string): string {
  return clinicalRuntimePath(vaultRoot, CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME);
}

export function resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot: string): string {
  return clinicalRuntimePath(vaultRoot, CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME);
}

const CLINICAL_RUNTIME_DIR_SEGMENTS = [".runtime", "operations", "clinical-records"] as const;

async function withVerifiedClinicalRuntimeDir<T>(
  vaultRoot: string,
  createIfMissing: boolean,
  run: (verified: { vaultRootReal: string; dirReal: string; assertSameDir: () => Promise<void> }) => Promise<T>,
): Promise<T | null> {
  const vaultRootReal = await realpath(vaultRoot);
  let relativeDir = "";
  let lastHandle: Awaited<ReturnType<typeof open>> | undefined;
  let lastInfo: Awaited<ReturnType<Awaited<ReturnType<typeof open>>["stat"]>> | undefined;
  try {
    for (const segment of CLINICAL_RUNTIME_DIR_SEGMENTS) {
      relativeDir = relativeDir ? `${relativeDir}/${segment}` : segment;
      const resolved = await resolveVaultPathOnDisk(vaultRoot, relativeDir);
      if (createIfMissing) {
        try {
          await mkdir(resolved.absolutePath, { mode: 0o700 });
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
      }
      let handle;
      try {
        handle = await open(resolved.absolutePath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      } catch (error) {
        if (!createIfMissing && isMissingFileError(error)) return null;
        throw error;
      }
      const info = await handle.stat();
      if (!info.isDirectory()) {
        await handle.close();
        throw new Error("Clinical duplicate cleanup runtime path is not a directory.");
      }
      if (lastHandle) await lastHandle.close();
      lastHandle = handle;
      lastInfo = info;
    }
    const resolvedRoot = await resolveVaultPathOnDisk(vaultRoot, CLINICAL_RUNTIME_DIR_SEGMENTS.join("/"));
    const dirReal = await realpath(resolvedRoot.absolutePath);
    if (!dirReal.startsWith(`${vaultRootReal}${path.sep}`)) {
      throw new Error("Clinical duplicate cleanup runtime directory escapes vault root.");
    }
    const expectedDev = lastInfo!.dev;
    const expectedIno = lastInfo!.ino;
    const assertSameDir = async () => {
      const current = await lstat(dirReal);
      const currentReal = await realpath(dirReal);
      if (current.dev !== expectedDev || current.ino !== expectedIno
        || currentReal !== dirReal || !currentReal.startsWith(`${vaultRootReal}${path.sep}`)) {
        throw new Error("Clinical duplicate cleanup runtime directory changed.");
      }
    };
    await assertSameDir();
    return await run({ vaultRootReal, dirReal, assertSameDir });
  } finally {
    await lastHandle?.close().catch(() => undefined);
  }
}

async function openMarkerForRead(vaultRoot: string, filename: string) {
  return await withVerifiedClinicalRuntimeDir(vaultRoot, false, async ({ dirReal, assertSameDir }) => {
    await assertSameDir();
    const targetPath = path.join(dirReal, filename);
    let handle;
    try {
      handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new Error("Clinical duplicate cleanup marker path is not a regular file.");
      }
      return handle;
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  });
}

async function markerFileExists(vaultRoot: string, filename: string): Promise<boolean> {
  const handle = await openMarkerForRead(vaultRoot, filename);
  if (!handle) return false;
  await handle.close();
  return true;
}

/** A marker's fields, or null when it is missing or not a JSON object. */
async function readMarker(vaultRoot: string, filename: string): Promise<object | null> {
  const handle = await openMarkerForRead(vaultRoot, filename);
  if (!handle) return null;
  let raw: string;
  try {
    raw = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Atomically writes a JSON marker inside a verified, symlink-free runtime directory inside the vault. */
async function writeMarkerJsonAtomic(vaultRoot: string, filename: string, value: unknown): Promise<void> {
  await withVerifiedClinicalRuntimeDir(vaultRoot, true, async ({ dirReal, assertSameDir }) => {
    const targetPath = path.join(dirReal, filename);
    try {
      const existing = await lstat(targetPath);
      if (!existing.isFile() || existing.isSymbolicLink()) {
        throw new Error("Clinical duplicate cleanup marker path is not a regular file.");
      }
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
    const tempPath = path.join(dirReal, `.${filename}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
    const payload = `${JSON.stringify(value, null, 2)}\n`;
    let handle;
    try {
      await assertSameDir();
      handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await assertSameDir();
      await rename(tempPath, targetPath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  });
}

async function removeMarkerIfExists(vaultRoot: string, filename: string): Promise<void> {
  await withVerifiedClinicalRuntimeDir(vaultRoot, false, async ({ dirReal, assertSameDir }) => {
    const targetPath = path.join(dirReal, filename);
    let info;
    try {
      info = await lstat(targetPath);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error("Clinical duplicate cleanup marker path is not a regular file.");
    }
    await assertSameDir();
    await unlink(targetPath);
  });
}

function isWithin(marker: object | null, field: string, nowMs: number, windowMs: number): boolean {
  const at = marker ? Reflect.get(marker, field) : undefined;
  const elapsed = nowMs - (typeof at === "string" ? Date.parse(at) : Number.NaN);
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < windowMs;
}

async function isWithinAttemptBackoff(vaultRoot: string, nowMs: number): Promise<boolean> {
  const marker = await readMarker(vaultRoot, CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME);
  return isWithin(marker, "attemptedAt", nowMs, HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS);
}

/** A pass completed within the week covers the same batches; any sync that stored something reopens it. */
async function isCoveredByCompletedPass(vaultRoot: string, nowMs: number): Promise<boolean> {
  const marker = await readMarker(vaultRoot, CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME);
  return marker !== null && Reflect.get(marker, "schema") === HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA
    && isWithin(marker, "completedAt", nowMs, HOSTED_CLINICAL_DUPLICATE_CLEANUP_REFRESH_MS)
    && Reflect.get(marker, "batchSetSha256") === await readClinicalRawBatchSetSha256(vaultRoot);
}

async function writeAttemptMarker(vaultRoot: string, nowMs: number): Promise<void> {
  await writeMarkerJsonAtomic(
    vaultRoot,
    CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME,
    {
      schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_SCHEMA,
      attemptedAt: new Date(nowMs).toISOString(),
    },
  );
}

async function writeAttemptMarkerBestEffort(vaultRoot: string, nowMs: number): Promise<boolean> {
  // Best-effort backoff marker must never fail the normal idle checkpoint.
  try {
    await writeAttemptMarker(vaultRoot, nowMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Publishes the pre-cleanup snapshot with an attempt marker in it, then removes the
 * local copy. Retirement commits only append receipts, so a crash during one cold-restores
 * this snapshot and backs off for 20 h instead of retrying at every idle checkpoint. The
 * idle checkpoint publishes a final snapshot after every pass, which drops the marker.
 */
async function publishPreCleanupSnapshotWithAttemptMarker(
  input: RunHostedClinicalDuplicateCleanupInput,
  nowMs: number,
  progress: CleanupPassProgress,
): Promise<void> {
  await writeAttemptMarker(input.vaultRoot, nowMs);
  progress.publishingPreCleanupSnapshot = true;
  try {
    await input.publishPreCleanupSnapshot();
  } finally {
    await removeMarkerIfExists(input.vaultRoot, CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME)
      .catch(() => undefined);
  }
  progress.publishingPreCleanupSnapshot = false;
  progress.preCleanupSnapshotPublished = true;
}

/** Once complete, removes this pass's dry-run and attempt markers and the earlier whole-run pass's markers. */
async function clearStaleMarkersBestEffort(vaultRoot: string): Promise<void> {
  for (const filename of [
    CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
    CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME,
    ...LEGACY_CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAMES,
  ]) {
    await removeMarkerIfExists(vaultRoot, filename).catch(() => undefined);
  }
}

function emitCleanupSummaryLog(input: {
  userId: string;
  mode: "dry-run" | "apply";
  classification: ClinicalRawRetirementClassification;
  applied?: AppliedCounts;
}): void {
  const { classification: c, applied } = input;
  emitHostedExecutionStructuredLog({
    component: "runtime",
    level: "info",
    phase: "checkpoint",
    userId: input.userId,
    message:
      input.mode === "dry-run"
        ? "Hosted clinical raw retirement dry-run completed."
        : "Hosted clinical raw retirement apply pass completed.",
    details: {
      clinicalDuplicateCleanupMode: input.mode,
      clinicalDuplicateCleanupUnreadablePins: c.unreadablePins,
      clinicalDuplicateCleanupTargetBatches: c.targetBatchCount,
      clinicalDuplicateCleanupRetirableBatches: c.retirableBatches.length,
      clinicalDuplicateCleanupRetirableFiles: c.retirableFileCount,
      clinicalDuplicateCleanupRetirableBytes: c.retirableByteCount,
      clinicalDuplicateCleanupKeptFileCounts: { ...c.keptFileCounts },
      ...(applied
        ? {
            clinicalDuplicateCleanupCompleted: applied.completed,
            clinicalDuplicateCleanupAttemptMarkerWritten: applied.attemptMarkerWritten,
            clinicalDuplicateCleanupStoppedEarly: applied.stoppedEarly,
            clinicalDuplicateCleanupRetiredCommits: applied.retiredCommits,
            clinicalDuplicateCleanupRetiredFiles: applied.retiredFiles,
            clinicalDuplicateCleanupRetiredBytes: applied.retiredBytes,
            clinicalDuplicateCleanupRecheckDroppedFiles: applied.recheckDroppedFiles,
            ...(applied.runtimePrune
              ? {
                  clinicalDuplicateCleanupPrunedRepeatEvidenceEntries: applied.runtimePrune.prunedRepeatEvidenceEntries,
                  clinicalDuplicateCleanupPrunedRepeatEvidenceFiles: applied.runtimePrune.prunedRepeatEvidenceFiles,
                  clinicalDuplicateCleanupPrunedEnrichmentJobs: applied.runtimePrune.prunedEnrichmentJobs,
                  clinicalDuplicateCleanupPrunedExtractionCacheDirs: applied.runtimePrune.prunedExtractionCacheDirs,
                  clinicalDuplicateCleanupPrunedExtractionCacheFiles: applied.runtimePrune.prunedExtractionCacheFiles,
                  clinicalDuplicateCleanupPrunedRuntimeBytes: applied.runtimePrune.prunedBytes,
                  clinicalDuplicateCleanupRuntimeSkippedActiveEnrichment: applied.runtimePrune.skippedDueToActiveEnrichment,
                  clinicalDuplicateCleanupRuntimeUnreadableState: applied.runtimePrune.unreadableRuntimeState,
                }
              : {}),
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
  retiredCommits: number;
}): void {
  emitHostedExecutionStructuredLog({
    component: "runtime",
    level: "warn",
    phase: "checkpoint",
    userId: input.userId,
    message: "Hosted clinical raw retirement failed before commit; backing off.",
    details: {
      clinicalDuplicateCleanupMode: input.mode,
      clinicalDuplicateCleanupErrorName: input.errorName,
      clinicalDuplicateCleanupErrorCode: input.errorCode,
      clinicalDuplicateCleanupRetiredCommits: input.retiredCommits,
    },
  });
}

async function writeCompletionMarker(vaultRoot: string, batchSetSha256: string, nowMs: number): Promise<void> {
  await writeMarkerJsonAtomic(
    vaultRoot,
    CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
    { schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA, batchSetSha256, completedAt: new Date(nowMs).toISOString() },
  );
  await clearStaleMarkersBestEffort(vaultRoot);
}

interface CleanupPassProgress {
  publishingPreCleanupSnapshot: boolean;
  /** Set from a commit's start until it returns; any error meanwhile leaves its outcome unknown. */
  destructiveCommitInFlight: boolean;
  preCleanupSnapshotPublished: boolean;
  retiredCommits: number;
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
  // Check attempt backoff before completion marker so a persistently unreadable or symlinked
  // completion marker respects the 20 h backoff window instead of failing at every checkpoint.
  if (await isWithinAttemptBackoff(input.vaultRoot, nowMs)) {
    return { status: "skipped", reason: "attempt_backoff" };
  }
  if (
    mode === "dry-run"
      ? await markerFileExists(input.vaultRoot, CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME)
      : await isCoveredByCompletedPass(input.vaultRoot, nowMs)
  ) {
    return { status: "skipped", reason: "already_completed" };
  }
  if (!(await hasClinicalRawEvidence(input.vaultRoot))) {
    return { status: "skipped", reason: "no_clinical_raw" };
  }
  return null;
}

/**
 * Quiescent idle-checkpoint pass that retires duplicate clinical raw files nothing
 * names and whose content a kept copy holds. It runs again after any sync that
 * stores a batch, and at least weekly.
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
    retiredCommits: 0,
  };

  try {
    const skipped = await checkCleanupFastSkips(input, mode, now());
    if (skipped) return skipped;
    input.signal?.throwIfAborted();
    if (input.shouldYield?.()) return { status: "yielded" };

    const pinnedEnrichmentJobIds = await readPinnedClinicalEnrichmentWakeJobIds(input.vaultRoot);
    const rawClassification = await classifyClinicalRawRetirement({
      vaultRoot: input.vaultRoot,
      pinnedEnrichmentJobIds: pinnedEnrichmentJobIds ?? undefined,
      signal: input.signal,
      shouldYield: input.shouldYield,
    });
    const classification = pinnedEnrichmentJobIds === null
      ? {
          ...rawClassification,
          unreadablePins: true,
          retirableBatches: [],
          retirableFileCount: 0,
          retirableByteCount: 0,
        }
      : rawClassification;

    if (mode === "dry-run") {
      emitCleanupSummaryLog({ userId: input.userId, mode: "dry-run", classification });
      await writeMarkerJsonAtomic(
        input.vaultRoot,
        CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
        { schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA, batchSetSha256: classification.batchSetSha256 },
      );
      return { status: "dry_run", classification };
    }

    if (classification.retirableBatches.length === 0) {
      let runtimePrune: ClinicalRuntimePruneResult | undefined;
      let stoppedEarly = false;
      if (pinnedEnrichmentJobIds === null) {
        runtimePrune = unreadableRuntimePruneResult();
      } else if (!classification.unreadablePins) {
        const deadlineAt = now() + (input.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
        runtimePrune = await withClinicalDuplicateCleanupLocks(input.vaultRoot, () =>
          executeHostedRuntimePrune({ input, deadlineAt, now, madeProgressBeforePrune: false }),
        );
        if (runtimePrune.skippedDueToActiveEnrichment) stoppedEarly = true;
      }
      return await finishApplyPass({
        input, nowMs: now(), classification, preCleanupSnapshotPublished: false,
        counts: {
          completed: false, attemptMarkerWritten: false, stoppedEarly,
          retiredCommits: 0, retiredFiles: 0, retiredBytes: 0, recheckDroppedFiles: 0,
          ...(runtimePrune ? { runtimePrune } : {}),
        },
      });
    }

    return await applyClinicalRawRetirement({ input, now, classification, progress });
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
      "Hosted clinical raw retirement failed after a destructive commit started.",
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
    emitNonFatalCleanupErrorLog({ userId: input.userId, mode, errorName, errorCode, retiredCommits: progress.retiredCommits });
    await writeAttemptMarkerBestEffort(input.vaultRoot, now());
  }
  return {
    status: "failed_non_fatal",
    preCleanupSnapshotPublished: progress.preCleanupSnapshotPublished,
    retiredCommits: progress.retiredCommits,
    errorName,
    errorCode,
  };
}

/**
 * Completes when nothing stopped the pass early and the pins were readable; an
 * unreadable pass backs off for 20 h, and a pass stopped by its deadline or a
 * yield simply runs again at the next idle checkpoint.
 */
async function finishApplyPass(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  nowMs: number;
  classification: ClinicalRawRetirementClassification;
  preCleanupSnapshotPublished: boolean;
  counts: AppliedCounts;
  runtimePruneFailed?: boolean;
}): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "applied" }>> {
  const { input, nowMs, classification, counts } = params;
  const unreadable = classification.unreadablePins
    || counts.runtimePrune?.unreadableRuntimeState === true
    || params.runtimePruneFailed === true;
  const completed = !counts.stoppedEarly && !unreadable;
  let attemptMarkerWritten = false;
  if (completed) {
    await writeCompletionMarker(input.vaultRoot, classification.batchSetSha256, nowMs);
  } else if (!counts.stoppedEarly) {
    attemptMarkerWritten = await writeAttemptMarkerBestEffort(input.vaultRoot, nowMs);
  }
  const applied = { ...counts, completed, attemptMarkerWritten };
  emitCleanupSummaryLog({ userId: input.userId, mode: "apply", classification, applied });
  return {
    status: "applied",
    ...applied,
    preCleanupSnapshotPublished: params.preCleanupSnapshotPublished,
    classification,
  };
}

async function commitOneChunk(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  executor: typeof retireClinicalRawBatches;
  batches: readonly RetirableClinicalBatch[];
  retiredAt: string;
  progress: CleanupPassProgress;
}): Promise<{ retiredFileCount: number; retiredByteCount: number }> {
  const { input, executor, batches, retiredAt, progress } = params;
  const retired = await input.persistCanonicalCleanupRun(() =>
    executor({
      vaultRoot: input.vaultRoot,
      batches,
      retiredAt,
      onCommitStart: () => {
        progress.destructiveCommitInFlight = true;
      },
    }),
  );
  progress.destructiveCommitInFlight = false;
  return retired;
}

async function readPinnedClinicalEnrichmentWakeJobIds(vaultRoot: string): Promise<Set<string> | null> {
  try {
    // Validate ancestors and open leaf with O_NOFOLLOW | O_NONBLOCK so symlinks and FIFOs fail closed.
    const resolved = await resolveVaultPathOnDisk(vaultRoot, ".runtime/operations/assistant/hosted-system-mailbox.json");
    let handle;
    try {
      handle = await open(resolved.absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (isMissingFileError(error)) return new Set<string>();
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) return null;
    } finally {
      await handle.close();
    }
    const state = await readHostedSystemMailboxState(vaultRoot);
    const jobIds = new Set<string>();
    for (const item of state.pending) {
      if (item.wake.kind === "clinical-records.enrichment-requested") {
        jobIds.add(item.wake.jobId);
      }
    }
    return jobIds;
  } catch {
    return null;
  }
}

function unreadableRuntimePruneResult(): ClinicalRuntimePruneResult {
  return {
    prunedRepeatEvidenceEntries: 0,
    prunedRepeatEvidenceFiles: 0,
    prunedEnrichmentJobs: 0,
    prunedExtractionCacheDirs: 0,
    prunedExtractionCacheFiles: 0,
    prunedBytes: 0,
    skippedDueToActiveEnrichment: false,
    unreadableRuntimeState: true,
  };
}

async function executeHostedRuntimePrune(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  deadlineAt: number;
  now: () => number;
  madeProgressBeforePrune: boolean;
  pinnedEnrichmentJobIds?: ReadonlySet<string>;
}): Promise<ClinicalRuntimePruneResult> {
  const { input, deadlineAt, now, madeProgressBeforePrune } = params;
  const pinnedEnrichmentJobIds = params.pinnedEnrichmentJobIds
    ?? await readPinnedClinicalEnrichmentWakeJobIds(input.vaultRoot);
  if (!pinnedEnrichmentJobIds) return unreadableRuntimePruneResult();
  const prune = input.executeRuntimePrune ?? pruneClinicalDuplicateCleanupRuntime;
  return await prune({
    vaultRoot: input.vaultRoot,
    signal: input.signal,
    shouldYield: input.shouldYield,
    pinnedEnrichmentJobIds,
    deadlineAt,
    now,
    madeProgressBeforePrune,
  });
}

async function runRuntimePruneAfterRawCommits(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  progress: CleanupPassProgress;
  deadlineAt: number;
  now: () => number;
}): Promise<{ result?: ClinicalRuntimePruneResult; stoppedEarly: boolean; failed: boolean }> {
  const { input, progress, deadlineAt, now } = params;
  try {
    const result = await executeHostedRuntimePrune({
      input,
      deadlineAt,
      now,
      madeProgressBeforePrune: progress.retiredCommits > 0,
    });
    return { result, stoppedEarly: result.skippedDueToActiveEnrichment, failed: false };
  } catch (error) {
    if (error instanceof ClinicalDuplicateCleanupYieldedError) {
      return { stoppedEarly: true, failed: false };
    }
    if (isCheckpointWakeInterruptionError(error) || input.signal?.aborted === true) {
      throw error;
    }
    const { errorName, errorCode } = readSafeErrorNameAndCode(error);
    emitNonFatalCleanupErrorLog({
      userId: input.userId,
      mode: "apply",
      errorName,
      errorCode,
      retiredCommits: progress.retiredCommits,
    });
    return { stoppedEarly: false, failed: true };
  }
}

async function applyClinicalRawRetirement(params: {
  input: RunHostedClinicalDuplicateCleanupInput;
  now: () => number;
  classification: ClinicalRawRetirementClassification;
  progress: CleanupPassProgress;
}): Promise<Extract<HostedClinicalDuplicateCleanupOutcome, { status: "applied" | "yielded" }>> {
  const { input, now, classification, progress } = params;
  input.signal?.throwIfAborted();
  if (input.shouldYield?.()) return { status: "yielded" };

  // Publish and acknowledge the pre-cleanup snapshot before any delete, so a cold
  // restore still has every file. Its failures keep normal checkpoint semantics.
  await publishPreCleanupSnapshotWithAttemptMarker(input, now(), progress);

  const executor = input.executeRetirement ?? retireClinicalRawBatches;
  const deadlineAt = now() + (input.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
  const retiredAt = new Date(now()).toISOString();
  const counts = { retiredFiles: 0, retiredBytes: 0, recheckDroppedFiles: 0, stoppedEarly: false };
  let runtimePrune: ClinicalRuntimePruneResult | undefined;
  let runtimePruneFailed = false;

  // One lock hold covers the recheck and every commit, so the recheck stays true for the whole loop.
  await withClinicalDuplicateCleanupLocks(input.vaultRoot, async () => {
    const lockedPinnedJobIds = await readPinnedClinicalEnrichmentWakeJobIds(input.vaultRoot);
    if (!lockedPinnedJobIds) {
      throw new Error("Clinical enrichment mailbox state could not be read under cleanup locks.");
    }
    const rechecked = await recheckClinicalRawRetirementUnderLocks({
      vaultRoot: input.vaultRoot,
      classification,
      pinnedEnrichmentJobIds: lockedPinnedJobIds,
      signal: input.signal,
      shouldYield: input.shouldYield,
    });
    counts.recheckDroppedFiles = classification.retirableFileCount
      - rechecked.reduce((sum, batch) => sum + batch.files.length, 0);
    for (const batches of chunkClinicalRawRetirement(rechecked)) {
      // The deadline applies from the second commit, so every pass that reaches here makes progress.
      const pastDeadline = progress.retiredCommits > 0 && now() >= deadlineAt;
      if (pastDeadline || input.signal?.aborted || input.shouldYield?.()) {
        counts.stoppedEarly = true;
        break;
      }
      const retired = await commitOneChunk({ input, executor, batches, retiredAt, progress });
      progress.retiredCommits += 1;
      counts.retiredFiles += retired.retiredFileCount;
      counts.retiredBytes += retired.retiredByteCount;
    }
    if (!counts.stoppedEarly && !classification.unreadablePins) {
      if (input.signal?.aborted || input.shouldYield?.()) {
        counts.stoppedEarly = true;
      } else {
        const pruned = await runRuntimePruneAfterRawCommits({ input, progress, deadlineAt, now });
        runtimePrune = pruned.result;
        runtimePruneFailed = pruned.failed;
        if (pruned.stoppedEarly) counts.stoppedEarly = true;
      }
    }
  });

  return await finishApplyPass({
    input, nowMs: now(), classification, preCleanupSnapshotPublished: true, runtimePruneFailed,
    counts: {
      ...counts, completed: false, attemptMarkerWritten: false, retiredCommits: progress.retiredCommits,
      ...(runtimePrune ? { runtimePrune } : {}),
    },
  });
}
