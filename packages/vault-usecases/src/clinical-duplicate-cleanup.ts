import { createHash } from "node:crypto";
import { lstat, readdir, readFile, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  CLINICAL_DOCUMENT_MAX_BYTES,
  CLINICAL_RAW_MANIFEST_MAX_BYTES,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  clinicalBoundedWindowEntries,
  clinicalFhirManifestPathSchema,
  clinicalRawManifestSchema,
  clinicalRawPathSchema,
  clinicalSearchPageComparison,
  indexClinicalSearchEntries,
  type ClinicalDocumentAttachment,
  type ClinicalFhirRetrievalSlice,
  type ClinicalRawManifest,
} from "@murphai/clinical-records";
import { collectEventRawReferencePaths } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import {
  applyCanonicalWriteBatch,
  clinicalChangeRunRef,
  inspectClinicalChangeReceiptShard,
  listClinicalChangeReceiptRunRefs,
  listEventLedgerShardPaths,
  readEventLedgerShardRecords,
  resolveVaultPathOnDisk,
  safeStatAndHashVaultFile,
  validateClinicalRawSnapshot,
  walkVaultFiles,
  withCanonicalResourceLocks,
  withCanonicalWriteLock,
  type ClinicalChangeReceiptShardInspection,
} from "@murphai/core";
import { resolveRuntimePaths } from "@murphai/runtime-state/node";

import {
  CLINICAL_GENERATED_SUMMARY_QUERY_SCOPES,
  clinicalDocumentContentDigest,
  hasClinicalDocumentContentDigest,
} from "./clinical-document-content.ts";

/** Fixed target cutoff: pre-#5685 SMART runs fetched before the repeat-elision runner went live. */
export const CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO = "2026-12-06T03:36:00.000Z";

export const CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME = "duplicate-raw-cleanup.v1.json";
export const CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME = "duplicate-raw-cleanup.dry-run.v1.json";
export const CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME = "duplicate-raw-cleanup.attempt.v1.json";

/** Thrown when classification yields cooperatively before completing. */
export class ClinicalDuplicateCleanupYieldedError extends Error {
  readonly code = "CLINICAL_DUPLICATE_CLEANUP_YIELDED" as const;

  constructor() {
    super("Clinical duplicate cleanup yielded before completion.");
    this.name = "ClinicalDuplicateCleanupYieldedError";
  }
}

export type ClinicalDuplicatePermanentVetoReason =
  | "invalid_run_shape"
  | "missing_or_invalid_receipt"
  | "durable_effects"
  | "event_raw_ref_pinned"
  | "witness_pinned"
  | "locator_pinned"
  | "external_predecessor_pinned"
  | "bounded_window_unverifiable"
  | "slice_not_covered"
  | "attachment_not_covered"
  | "binding_parent_uncovered";

export type ClinicalDuplicateDeferralReason =
  | "unreadable_runtime_state"
  | "active_retrieval_checkpoint"
  | "active_retrieval_prefix"
  | "pending_enrichment_job"
  | "pending_external_work"
  | "not_yet_superseded";

export interface ClinicalDuplicateExternalDeferrals {
  deferAll?: boolean;
  deferredConnectionIds?: ReadonlySet<string>;
  deferredJobIds?: ReadonlySet<string>;
  deferredRunIds?: ReadonlySet<string>;
  deferredRunRefs?: ReadonlySet<string>;
}

export type ReadClinicalDuplicateExternalDeferrals = (
  vaultRoot: string,
) => Promise<ClinicalDuplicateExternalDeferrals>;

export interface EligibleClinicalDuplicateRun {
  connectionId: string;
  runId: string;
  runRef: string;
  generation: number;
  batchDirs: string[];
  expectedSha256ByPath: Record<string, string>;
  receiptRelativePath: string;
  fileCount: number;
  byteCount: number;
}

export interface ClinicalDuplicateVetoedRun {
  connectionId: string;
  runId: string;
  reason: ClinicalDuplicatePermanentVetoReason;
}

export interface ClinicalDuplicateDeferredRun {
  connectionId: string;
  runId: string;
  reason: ClinicalDuplicateDeferralReason;
}

export interface ClinicalDuplicateCleanupClassification {
  cutoffIso: string;
  targetRunCount: number;
  eligibleRuns: EligibleClinicalDuplicateRun[];
  eligibleFileCount: number;
  eligibleByteCount: number;
  permanentVetoes: ClinicalDuplicateVetoedRun[];
  deferredRuns: ClinicalDuplicateDeferredRun[];
  vetoCounts: Partial<Record<ClinicalDuplicatePermanentVetoReason, number>>;
  deferralCounts: Partial<Record<ClinicalDuplicateDeferralReason, number>>;
}

export interface ClinicalDuplicateRunCleanupResult {
  deleted: boolean;
  deletedFileCount: number;
  deletedByteCount: number;
  skippedReason?: ClinicalDuplicatePermanentVetoReason | ClinicalDuplicateDeferralReason;
}

export interface ClinicalRecordsRuntimeSubdirFileCounts {
  root: number;
  enrichmentJobs: number;
  enrichmentExtractionCache: number;
  enrichmentOther: number;
  repeatEvidence: number;
  retrievalResume: number;
  other: number;
}

type ManifestV3 = Extract<ClinicalRawManifest, { schemaVersion: "murph.clinical-raw-manifest.v3" }>;
type SmartSlice = ClinicalFhirRetrievalSlice;

interface RawBatchEntry {
  directory: string;
  manifestPath: string;
  manifestSha256: string | null;
  manifest: ClinicalRawManifest | null;
  rawPreviousManifestPath: string | null;
  files: string[];
  totalBytes: number;
  parsedBatchIndex: number | null;
}

interface RawRunGroup {
  key: string;
  connectionId: string;
  runId: string;
  batches: RawBatchEntry[];
  isAppleHealth: boolean;
  hasInvalidBatch: boolean;
  isTarget: boolean;
  straddlesCutoff: boolean;
}

interface ValidatedBatch {
  directory: string;
  manifestPath: string;
  manifestSha256: string;
  manifest: ManifestV3;
  files: string[];
  totalBytes: number;
}

interface KeeperPage {
  batch: ValidatedBatch;
  slice: SmartSlice;
  resourceFile: ManifestV3["resourceFiles"][number];
  pageRelativePath: string;
  continuesWith: boolean;
}

interface KeeperWholeFamilySlice {
  connectionId: string;
  pages: KeeperPage[];
  pageComparisons?: string[];
  entryIndex?: ReadonlyMap<string, { canonical: string; page: KeeperPage } | null>;
}

/** Pass-local keeper index and lightweight metadata caches; never module-global and retains no raw Buffers. */
interface PermanentKeeperIndex {
  wholeFamilySlicesByConnection: Map<string, KeeperWholeFamilySlice[]>;
  bindingKeysByConnection: Map<string, Set<string>>;
  attestedFileCache: Map<string, boolean>;
  sidecarExistsCache: Map<string, boolean>;
  contentDigestCache: Map<string, string | null>;
}

type InterruptCheck = () => void;

function createInterruptCheck(
  signal?: AbortSignal | null,
  shouldYield?: () => boolean,
): InterruptCheck {
  return () => {
    signal?.throwIfAborted();
    if (shouldYield?.()) throw new ClinicalDuplicateCleanupYieldedError();
  };
}

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const BATCH_DIR_PATTERN = /^(.+)-batch-(0|[1-9]\d*)$/u;
const APPLE_CONNECTION_PATTERN = /^apple-health-[a-f0-9]{64}$/u;

const repeatEvidenceFileSchema = z.object({
  schema: z.literal("murph.clinical-repeat-evidence.v1"),
  pages: z.array(
    z.object({
      manifestPath: clinicalFhirManifestPathSchema,
      sha256: z.string().regex(DIGEST_PATTERN),
      generation: z.number().int().positive(),
    }).strict().nullable(),
  ),
}).strict();

const enrichmentPendingSchema = z.object({
  schema: z.literal("murph.clinical-enrichment-index.v1"),
  pending: z.array(z.string().regex(DIGEST_PATTERN)),
}).strict();

const enrichmentJobSummarySchema = z.object({
  jobId: z.string().regex(DIGEST_PATTERN),
  status: z.enum(["pending", "prepared", "complete", "blocked"]),
  root: z.object({
    manifestPath: clinicalRawPathSchema,
    sha256: z.string().regex(DIGEST_PATTERN),
  }),
  counts: z.object({
    created: z.number().int().nonnegative(),
  }),
});

const retrievalCheckpointIdentitySummarySchema = z.object({
  schema: z.literal("murph.clinical-retrieval-checkpoint.v4"),
  identity: z.object({
    connectionId: z.string().min(1),
    generation: z.number().int().positive(),
    runId: z.string().min(1),
  }),
});

const retrievalOutcomeSummarySchema = z.object({
  schema: z.literal("clinical-retrieval-outcome.v1"),
  outcome: z.object({
    generation: z.number().int().positive(),
    runId: z.string().min(1),
  }),
});

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function clinicalSnapshotDirectory(relativePath: string): string | null {
  const parts = relativePath.split("/");
  if (parts.length < 5) return null;
  const directory = parts.slice(0, 5).join("/");
  return clinicalFhirManifestPathSchema.safeParse(`${directory}/manifest.json`).success ? directory : null;
}

function bumpMax(map: Map<string, number>, key: string, value: number): void {
  const prev = map.get(key);
  if (prev === undefined || value > prev) map.set(key, value);
}

function incrementCount<T extends string>(counts: Partial<Record<T, number>>, reason: T): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

async function readBoundedFile(vaultRoot: string, relativePath: string, maxBytes: number): Promise<Buffer> {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, relativePath);
  const info = await stat(resolved.absolutePath);
  if (!info.isFile() || info.size > maxBytes) {
    throw new Error("Clinical file exceeds byte limit.");
  }
  const bytes = await readFile(resolved.absolutePath);
  if (bytes.length > maxBytes) {
    throw new Error("Clinical file exceeds byte limit.");
  }
  return bytes;
}

async function hasStorageSidecar(vaultRoot: string, rawRef: string): Promise<boolean> {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, `${rawRef}.storage.json`);
  try {
    await lstat(resolved.absolutePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

async function readAttestedRawFile(
  vaultRoot: string,
  relativePath: string,
  expectedSha256: string,
  maxBytes: number,
  expectedByteLength?: number,
): Promise<Buffer | null> {
  try {
    const bytes = await readBoundedFile(vaultRoot, relativePath, maxBytes);
    if (expectedByteLength !== undefined && bytes.length !== expectedByteLength) return null;
    if (sha256Hex(bytes) !== expectedSha256) return null;
    return bytes;
  } catch {
    return null;
  }
}

async function collectRawRunGroups(
  vaultRoot: string,
  cutoffMs: number,
  checkInterrupt: InterruptCheck,
): Promise<{
  runs: RawRunGroup[];
  externalPredecessorPinnedDirs: Set<string>;
  knownConnections: Set<string>;
}> {
  checkInterrupt();
  const rawFiles = await walkVaultFiles(vaultRoot, "raw/clinical/fhir");
  const filesByDir = new Map<string, string[]>();
  for (const relativePath of rawFiles) {
    checkInterrupt();
    const dir = clinicalSnapshotDirectory(relativePath);
    if (!dir) continue;
    const list = filesByDir.get(dir) ?? [];
    list.push(relativePath);
    filesByDir.set(dir, list);
  }

  const runsByKey = new Map<string, RawRunGroup>();
  const predecessorRefs: Array<{ ownerKey: string; targetDir: string }> = [];
  const knownConnections = new Set<string>();

  for (const [directory, files] of [...filesByDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    checkInterrupt();
    const parts = directory.split("/");
    const dirConnectionId = parts[3]!;
    const dirName = parts[4]!;
    knownConnections.add(dirConnectionId);
    const batch = await readRawBatchEntry(vaultRoot, directory, files);
    const { runId, parsedBatchIndex } = resolveBatchRunIdentity(dirName, batch.manifest);
    batch.parsedBatchIndex = parsedBatchIndex;
    const connectionId = batch.manifest?.connectionId ?? dirConnectionId;
    knownConnections.add(connectionId);
    const key = `${connectionId}\0${runId}`;
    const group = getOrCreateRunGroup(runsByKey, key, connectionId, runId);
    group.batches.push(batch);
    updateRunGroupFlags(group, batch, dirConnectionId, cutoffMs);

    const previousManifestPath =
      batch.manifest?.schemaVersion === "murph.clinical-raw-manifest.v3"
        ? batch.manifest.batch?.previous?.manifestPath ?? null
        : batch.rawPreviousManifestPath;
    if (previousManifestPath) {
      const targetDir = clinicalSnapshotDirectory(previousManifestPath);
      if (targetDir) predecessorRefs.push({ ownerKey: key, targetDir });
    }
  }

  const dirToRunKey = new Map<string, string>();
  for (const group of runsByKey.values()) {
    for (const batch of group.batches) dirToRunKey.set(batch.directory, group.key);
  }
  const externalPredecessorPinnedDirs = new Set<string>();
  for (const ref of predecessorRefs) {
    if (dirToRunKey.get(ref.targetDir) !== ref.ownerKey) {
      externalPredecessorPinnedDirs.add(ref.targetDir);
    }
  }

  return {
    runs: [...runsByKey.values()].sort((a, b) => a.key.localeCompare(b.key)),
    externalPredecessorPinnedDirs,
    knownConnections,
  };
}

async function readRawBatchEntry(
  vaultRoot: string,
  directory: string,
  files: string[],
): Promise<RawBatchEntry> {
  const manifestPath = `${directory}/manifest.json`;
  let totalBytes = 0;
  for (const file of files) {
    const resolved = await resolveVaultPathOnDisk(vaultRoot, file);
    const info = await lstat(resolved.absolutePath);
    if (info.isFile()) totalBytes += info.size;
  }
  let manifest: ClinicalRawManifest | null = null;
  let manifestSha256: string | null = null;
  let rawPreviousManifestPath: string | null = null;
  try {
    const bytes = await readBoundedFile(vaultRoot, manifestPath, CLINICAL_RAW_MANIFEST_MAX_BYTES);
    manifestSha256 = sha256Hex(bytes);
    const json: unknown = JSON.parse(bytes.toString("utf8"));
    rawPreviousManifestPath = extractRawPreviousManifestPath(json);
    const parsed = clinicalRawManifestSchema.safeParse(json);
    if (parsed.success) manifest = parsed.data;
  } catch {
    manifest = null;
  }
  return {
    directory,
    manifestPath,
    manifestSha256,
    manifest,
    rawPreviousManifestPath,
    files: [...files].sort(),
    totalBytes,
    parsedBatchIndex: null,
  };
}

function extractRawPreviousManifestPath(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const batch: unknown = Reflect.get(json, "batch");
  if (!batch || typeof batch !== "object") return null;
  const previous: unknown = Reflect.get(batch, "previous");
  if (!previous || typeof previous !== "object") return null;
  const manifestPath: unknown = Reflect.get(previous, "manifestPath");
  return typeof manifestPath === "string" ? manifestPath : null;
}

function resolveBatchRunIdentity(
  dirName: string,
  manifest: ClinicalRawManifest | null,
): { runId: string; parsedBatchIndex: number | null } {
  if (manifest?.schemaVersion === "murph.clinical-raw-manifest.v3" && manifest.batch) {
    return { runId: manifest.batch.runId, parsedBatchIndex: manifest.batch.index };
  }
  const match = BATCH_DIR_PATTERN.exec(dirName);
  if (match) {
    return { runId: match[1]!, parsedBatchIndex: Number.parseInt(match[2]!, 10) };
  }
  return { runId: dirName, parsedBatchIndex: null };
}

function getOrCreateRunGroup(
  runsByKey: Map<string, RawRunGroup>,
  key: string,
  connectionId: string,
  runId: string,
): RawRunGroup {
  let group = runsByKey.get(key);
  if (!group) {
    group = {
      key,
      connectionId,
      runId,
      batches: [],
      isAppleHealth: APPLE_CONNECTION_PATTERN.test(connectionId),
      hasInvalidBatch: false,
      isTarget: false,
      straddlesCutoff: false,
    };
    runsByKey.set(key, group);
  }
  return group;
}

function updateRunGroupFlags(
  group: RawRunGroup,
  batch: RawBatchEntry,
  dirConnectionId: string,
  cutoffMs: number,
): void {
  if (!batch.manifest) {
    group.hasInvalidBatch = true;
    if (!APPLE_CONNECTION_PATTERN.test(dirConnectionId)) group.isTarget = true;
    return;
  }
  if (batch.manifest.sourceSystem === "apple-health-fhir") {
    group.isAppleHealth = true;
    return;
  }
  const fetchedMs = Date.parse(batch.manifest.fetchedAt);
  if (!Number.isFinite(fetchedMs)) {
    group.hasInvalidBatch = true;
    group.isTarget = true;
    return;
  }
  const beforeCutoff = fetchedMs < cutoffMs;
  if (beforeCutoff) group.isTarget = true;
  if (group.batches.length > 1) {
    const firstValid = group.batches.find((b) => b.manifest && b.manifest.sourceSystem !== "apple-health-fhir");
    if (firstValid?.manifest && (Date.parse(firstValid.manifest.fetchedAt) < cutoffMs) !== beforeCutoff) {
      group.straddlesCutoff = true;
    }
  }
}

async function collectEventPinnedDirs(
  vaultRoot: string,
  checkInterrupt: InterruptCheck,
): Promise<{ pinnedDirs: Set<string>; unreadable: boolean }> {
  const pinnedDirs = new Set<string>();
  checkInterrupt();
  let shardPaths: string[];
  try {
    shardPaths = await listEventLedgerShardPaths(vaultRoot);
  } catch {
    return { pinnedDirs, unreadable: true };
  }
  for (const relativePath of shardPaths) {
    checkInterrupt();
    let records;
    try {
      records = await readEventLedgerShardRecords({ vaultRoot, relativePath });
    } catch {
      return { pinnedDirs, unreadable: true };
    }
    for (const record of records) {
      for (const referencedPath of collectEventRawReferencePaths(record)) {
        const dir = clinicalSnapshotDirectory(referencedPath);
        if (dir) pinnedDirs.add(dir);
      }
    }
  }
  return { pinnedDirs, unreadable: false };
}

async function collectReceiptShards(
  vaultRoot: string,
  checkInterrupt: InterruptCheck,
): Promise<{
  shardsByRunRef: Map<string, ClinicalChangeReceiptShardInspection>;
  witnessPinnedDirs: Set<string>;
  maxGenerationByConnection: Map<string, number>;
  unreadable: boolean;
}> {
  const shardsByRunRef = new Map<string, ClinicalChangeReceiptShardInspection>();
  const witnessPinnedDirs = new Set<string>();
  const maxGenerationByConnection = new Map<string, number>();
  checkInterrupt();
  let runRefs: string[];
  try {
    runRefs = await listClinicalChangeReceiptRunRefs(vaultRoot);
  } catch {
    return { shardsByRunRef, witnessPinnedDirs, maxGenerationByConnection, unreadable: true };
  }
  for (const runRef of runRefs) {
    checkInterrupt();
    const inspection = await inspectClinicalChangeReceiptShard(vaultRoot, runRef);
    shardsByRunRef.set(runRef, inspection);
    if (!inspection.valid) {
      return { shardsByRunRef, witnessPinnedDirs, maxGenerationByConnection, unreadable: true };
    }
    for (const witnessPath of inspection.witnessPaths) {
      const dir = clinicalSnapshotDirectory(witnessPath);
      if (dir) witnessPinnedDirs.add(dir);
    }
    if (inspection.connectionId && inspection.generation !== null) {
      bumpMax(maxGenerationByConnection, inspection.connectionId, inspection.generation);
    }
  }
  return { shardsByRunRef, witnessPinnedDirs, maxGenerationByConnection, unreadable: false };
}

async function collectRepeatEvidence(
  vaultRoot: string,
  maxGenerationByConnection: Map<string, number>,
  checkInterrupt: InterruptCheck,
): Promise<{ locatorPinnedDirs: Set<string>; unreadable: boolean }> {
  const locatorPinnedDirs = new Set<string>();
  const directory = path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "repeat-evidence");
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return { locatorPinnedDirs, unreadable: false };
    return { locatorPinnedDirs, unreadable: true };
  }
  for (const entry of entries) {
    checkInterrupt();
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = repeatEvidenceFileSchema.parse(JSON.parse(await readFile(path.join(directory, entry.name), "utf8")));
      for (const page of parsed.pages) {
        if (!page) continue;
        const dir = clinicalSnapshotDirectory(page.manifestPath);
        if (dir) {
          locatorPinnedDirs.add(dir);
          bumpMax(maxGenerationByConnection, dir.split("/")[3]!, page.generation);
        }
      }
    } catch {
      return { locatorPinnedDirs, unreadable: true };
    }
  }
  return { locatorPinnedDirs, unreadable: false };
}

const CLEANUP_ROOT_MARKER_FILENAMES: ReadonlySet<string> = new Set([
  CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
  CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME,
]);

async function collectRetrievalActiveState(
  vaultRoot: string,
  knownConnections: ReadonlySet<string>,
  maxGenerationByConnection: Map<string, number>,
  checkInterrupt: InterruptCheck,
): Promise<{
  checkpointConnections: Set<string>;
  prefixConnections: Set<string>;
  deferAllCheckpoint: boolean;
  deferAllPrefix: boolean;
}> {
  const checkpointConnections = new Set<string>();
  const prefixConnections = new Set<string>();
  let deferAllCheckpoint = false;
  let deferAllPrefix = false;

  const runtimeRoot = resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot;
  const connByHash = new Map([...knownConnections].map((connId) => [sha256Hex(connId), connId]));

  try {
    const rootEntries = await readdir(runtimeRoot, { withFileTypes: true });
    for (const entry of rootEntries) {
      checkInterrupt();
      if (!entry.isFile() || !entry.name.endsWith(".json") || CLEANUP_ROOT_MARKER_FILENAMES.has(entry.name)) {
        continue;
      }
      try {
        const parsed = retrievalCheckpointIdentitySummarySchema.parse(
          JSON.parse(await readFile(path.join(runtimeRoot, entry.name), "utf8")),
        );
        checkpointConnections.add(parsed.identity.connectionId);
        bumpMax(maxGenerationByConnection, parsed.identity.connectionId, parsed.identity.generation);
      } catch {
        deferAllCheckpoint = true;
      }
    }
  } catch (error) {
    if (!isMissingFileError(error)) deferAllCheckpoint = true;
  }

  const resumeRoot = path.join(runtimeRoot, "retrieval-resume");
  try {
    const resumeEntries = await readdir(resumeRoot, { withFileTypes: true });
    for (const entry of resumeEntries) {
      if (!entry.isDirectory()) continue;
      const connId = DIGEST_PATTERN.test(entry.name) ? connByHash.get(entry.name) : undefined;
      const prefixDir = path.join(resumeRoot, entry.name, "prefix");
      const hasPrefix = await hasDirectoryEntries(prefixDir);
      if (hasPrefix === "error") deferAllPrefix = true;
      else if (hasPrefix === "present") {
        if (connId) prefixConnections.add(connId);
        else deferAllPrefix = true;
      }
      await readOutcomeGeneration(path.join(resumeRoot, entry.name, "outcome.json"), connId, maxGenerationByConnection);
    }
  } catch (error) {
    if (!isMissingFileError(error)) deferAllPrefix = true;
  }

  return { checkpointConnections, prefixConnections, deferAllCheckpoint, deferAllPrefix };
}

async function hasDirectoryEntries(dirPath: string): Promise<"absent" | "present" | "error"> {
  try {
    const entries = await readdir(dirPath);
    return entries.length > 0 ? "present" : "absent";
  } catch (error) {
    return isMissingFileError(error) ? "absent" : "error";
  }
}

async function readOutcomeGeneration(
  outcomePath: string,
  connId: string | undefined,
  maxGenerationByConnection: Map<string, number>,
): Promise<void> {
  if (!connId) return;
  try {
    const parsed = retrievalOutcomeSummarySchema.parse(JSON.parse(await readFile(outcomePath, "utf8")));
    bumpMax(maxGenerationByConnection, connId, parsed.outcome.generation);
  } catch {
    // Outcome file is optional / best-effort generation hint.
  }
}

async function collectEnrichmentState(
  vaultRoot: string,
  checkInterrupt: InterruptCheck,
): Promise<{
  pendingJobDirs: Set<string>;
  createdEffectDirs: Set<string>;
  jobIdsByDir: Map<string, Set<string>>;
  deferAll: boolean;
}> {
  const pendingJobDirs = new Set<string>();
  const createdEffectDirs = new Set<string>();
  const jobIdsByDir = new Map<string, Set<string>>();
  let deferAll = false;

  const enrichmentRoot = path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "enrichment");
  let entries;
  try {
    entries = await readdir(enrichmentRoot, { withFileTypes: true });
  } catch (error) {
    return { pendingJobDirs, createdEffectDirs, jobIdsByDir, deferAll: !isMissingFileError(error) };
  }

  const pendingIndexIds = new Set<string>();
  const pendingFile = path.join(enrichmentRoot, "pending.json");
  try {
    const parsed = enrichmentPendingSchema.parse(JSON.parse(await readFile(pendingFile, "utf8")));
    for (const id of parsed.pending) pendingIndexIds.add(id);
  } catch (error) {
    if (!isMissingFileError(error)) deferAll = true;
  }

  const seenJobIds = new Set<string>();
  for (const entry of entries) {
    checkInterrupt();
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "pending.json") continue;
    const stem = entry.name.slice(0, -5);
    if (!DIGEST_PATTERN.test(stem)) {
      deferAll = true;
      continue;
    }
    try {
      const job = enrichmentJobSummarySchema.parse(JSON.parse(await readFile(path.join(enrichmentRoot, entry.name), "utf8")));
      if (job.jobId !== stem) {
        deferAll = true;
        continue;
      }
      seenJobIds.add(job.jobId);
      const dir = clinicalSnapshotDirectory(job.root.manifestPath);
      if (!dir) {
        deferAll = true;
        continue;
      }
      const dirJobs = jobIdsByDir.get(dir) ?? new Set<string>();
      dirJobs.add(job.jobId);
      jobIdsByDir.set(dir, dirJobs);
      if (job.counts.created > 0) createdEffectDirs.add(dir);
      if (job.status === "pending" || job.status === "prepared" || pendingIndexIds.has(job.jobId)) {
        pendingJobDirs.add(dir);
      }
    } catch {
      deferAll = true;
    }
  }
  for (const pendingId of pendingIndexIds) {
    if (!seenJobIds.has(pendingId)) deferAll = true;
  }
  return { pendingJobDirs, createdEffectDirs, jobIdsByDir, deferAll };
}

function extractValidBatchedV3Manifest(
  run: RawRunGroup,
  entry: RawBatchEntry,
  index: number,
): ManifestV3 | null {
  if (!entry.manifest || !entry.manifestSha256 || entry.manifest.schemaVersion !== "murph.clinical-raw-manifest.v3") {
    return null;
  }
  const manifest = entry.manifest;
  const batch = manifest.batch;
  if (!batch || batch.runId !== run.runId || batch.index !== index) return null;
  if (entry.directory !== `raw/clinical/fhir/${run.connectionId}/${run.runId}-batch-${index}`) return null;
  if (manifest.connectionId !== run.connectionId) return null;
  if (manifest.resourceFiles.length !== 1 || manifest.retrievalSlices.length !== 1) return null;
  const file = manifest.resourceFiles[0]!;
  const slice = manifest.retrievalSlices[0]!;
  if (slice.coverage === "healthkit-anchor") return null;
  if (file.queryScopeId !== slice.queryScopeId || file.sliceId !== slice.sliceId || file.resourceType !== slice.resourceType) {
    return null;
  }
  return manifest;
}

function matchesBatchChainAndIdentity(
  manifest: ManifestV3,
  prev: ValidatedBatch | undefined,
  expectedIdentity: { sourceSystem: string; fhirBaseUrlHash: string; patientIdHash: string } | null,
): boolean {
  if (!prev) return manifest.batch?.previous === undefined;
  const previous = manifest.batch?.previous;
  if (previous?.manifestPath !== prev.manifestPath || previous?.sha256 !== prev.manifestSha256) return false;
  return (
    expectedIdentity !== null
    && manifest.sourceSystem === expectedIdentity.sourceSystem
    && manifest.fhirBaseUrlHash === expectedIdentity.fhirBaseUrlHash
    && manifest.patientIdHash === expectedIdentity.patientIdHash
  );
}

async function validateBatchedSmartRunStructure(
  vaultRoot: string,
  run: RawRunGroup,
  checkInterrupt: InterruptCheck,
): Promise<ValidatedBatch[] | null> {
  if (run.hasInvalidBatch || run.straddlesCutoff || run.isAppleHealth || run.batches.length === 0) return null;
  const sorted = [...run.batches].sort((a, b) => (a.parsedBatchIndex ?? -1) - (b.parsedBatchIndex ?? -1));
  const validated: ValidatedBatch[] = [];
  let expectedIdentity: { sourceSystem: string; fhirBaseUrlHash: string; patientIdHash: string } | null = null;

  for (let index = 0; index < sorted.length; index += 1) {
    checkInterrupt();
    const entry = sorted[index]!;
    const manifest = extractValidBatchedV3Manifest(run, entry, index);
    if (!manifest || !entry.manifestSha256) return null;
    if (!matchesBatchChainAndIdentity(manifest, validated[index - 1], expectedIdentity)) return null;
    if (index === 0) {
      expectedIdentity = {
        sourceSystem: manifest.sourceSystem,
        fhirBaseUrlHash: manifest.fhirBaseUrlHash,
        patientIdHash: manifest.patientIdHash,
      };
    }
    const issues = await validateClinicalRawSnapshot(vaultRoot, entry.manifestPath, entry.files);
    if (issues.length > 0) return null;
    validated.push({
      directory: entry.directory,
      manifestPath: entry.manifestPath,
      manifestSha256: entry.manifestSha256,
      manifest,
      files: entry.files,
      totalBytes: entry.totalBytes,
    });
  }
  return validated;
}

function validateCandidateReceipt(
  run: Pick<RawRunGroup, "connectionId" | "runId">,
  batches: readonly { manifestPath: string; manifestSha256: string }[],
  shard: ClinicalChangeReceiptShardInspection | undefined,
): shard is ClinicalChangeReceiptShardInspection & { generation: number } {
  if (!shard || !shard.exists || !shard.valid) return false;
  if (shard.hasInconsistentIdentity || shard.duplicateRetrievalBatch) return false;
  if (shard.connectionId !== run.connectionId || shard.runId !== run.runId || shard.generation === null) return false;
  if (shard.retrievalBatches.length !== batches.length) return false;
  const byBatch = new Map(shard.retrievalBatches.map((item) => [item.batch, item]));
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]!;
    const row = byBatch.get(index);
    if (!row) return false;
    if (row.manifestPath !== batch.manifestPath || row.manifestSha256 !== batch.manifestSha256) return false;
    const expectedDigest = sha256Hex(JSON.stringify([batch.manifestSha256, []]));
    if (row.inputDigest !== expectedDigest) return false;
  }
  return true;
}

function matchesSharedAuthority(
  cManifest: ManifestV3,
  cSlice: SmartSlice,
  kManifest: ManifestV3,
  kSlice: SmartSlice,
): boolean {
  return (
    cManifest.sourceSystem === kManifest.sourceSystem
    && cManifest.connectionId === kManifest.connectionId
    && cManifest.fhirBaseUrlHash === kManifest.fhirBaseUrlHash
    && cManifest.patientIdHash === kManifest.patientIdHash
    && cManifest.providerDirectoryEntryId === kManifest.providerDirectoryEntryId
    && cManifest.retrievalProtocol === kManifest.retrievalProtocol
    && isDeepStrictEqual(cManifest.requestedScopes, kManifest.requestedScopes)
    && isDeepStrictEqual(cManifest.grantedScopes, kManifest.grantedScopes)
    && isDeepStrictEqual(cManifest.errors ?? [], kManifest.errors ?? [])
    && cSlice.queryScopeId === kSlice.queryScopeId
    && cSlice.resourceType === kSlice.resourceType
    && cSlice.queryFingerprint === kSlice.queryFingerprint
  );
}

async function getCachedSidecarExists(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  rawRef: string,
): Promise<boolean> {
  const cached = index.sidecarExistsCache.get(rawRef);
  if (cached !== undefined) return cached;
  const exists = await hasStorageSidecar(vaultRoot, rawRef);
  index.sidecarExistsCache.set(rawRef, exists);
  return exists;
}

async function isAttestedFileValid(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  rawRef: string,
  expectedSha256: string,
  maxBytes: number,
  expectedByteLength?: number,
): Promise<boolean> {
  const cacheKey = `${rawRef}\0${expectedSha256}\0${expectedByteLength ?? ""}`;
  const cached = index.attestedFileCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const bytes = await readAttestedRawFile(vaultRoot, rawRef, expectedSha256, maxBytes, expectedByteLength);
  const valid = bytes !== null;
  index.attestedFileCache.set(cacheKey, valid);
  return valid;
}

async function getCachedSummaryDigest(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  rawRef: string,
  sha256: string,
  byteLength: number,
  mediaType: string,
): Promise<string | null> {
  const cacheKey = `${rawRef}\0${sha256}\0${mediaType}`;
  if (index.contentDigestCache.has(cacheKey)) {
    return index.contentDigestCache.get(cacheKey) ?? null;
  }
  const bytes = await readAttestedRawFile(vaultRoot, rawRef, sha256, CLINICAL_DOCUMENT_MAX_BYTES, byteLength);
  const digest = bytes ? clinicalDocumentContentDigest(bytes, mediaType) : null;
  index.contentDigestCache.set(cacheKey, digest);
  return digest;
}

function attachmentIdentityMatches(
  cBatch: { pageSha256: string },
  kBatch: { pageSha256: string },
  cAtt: ClinicalDocumentAttachment,
  kAtt: ClinicalDocumentAttachment,
): boolean {
  return (
    cAtt.parentPageSha256 === cBatch.pageSha256
    && kAtt.parentPageSha256 === kBatch.pageSha256
    && cAtt.resourceType === kAtt.resourceType
    && cAtt.resourceId === kAtt.resourceId
    && cAtt.attachmentIndex === kAtt.attachmentIndex
    && cAtt.status === kAtt.status
  );
}

async function summaryDocumentsEquivalent(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  cBatch: { queryScopeId: string },
  kBatch: { queryScopeId: string },
  cRawRef: string,
  kRawRef: string,
  cAtt: Extract<ClinicalDocumentAttachment, { status: "downloaded" }>,
  kAtt: Extract<ClinicalDocumentAttachment, { status: "downloaded" }>,
): Promise<boolean> {
  if (
    !CLINICAL_GENERATED_SUMMARY_QUERY_SCOPES.has(cBatch.queryScopeId)
    || !CLINICAL_GENERATED_SUMMARY_QUERY_SCOPES.has(kBatch.queryScopeId)
    || !hasClinicalDocumentContentDigest(cAtt.mediaType)
    || !hasClinicalDocumentContentDigest(kAtt.mediaType)
  ) {
    return false;
  }
  const cDigest = await getCachedSummaryDigest(vaultRoot, index, cRawRef, cAtt.sha256, cAtt.byteLength, cAtt.mediaType);
  const kDigest = await getCachedSummaryDigest(vaultRoot, index, kRawRef, kAtt.sha256, kAtt.byteLength, kAtt.mediaType);
  return cDigest !== null && cDigest === kDigest;
}

async function attachmentsMatch(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  cBatch: { directory: string; pageSha256: string; queryScopeId: string },
  kBatch: { directory: string; pageSha256: string; queryScopeId: string },
  cAtt: ClinicalDocumentAttachment,
  kAtt: ClinicalDocumentAttachment,
): Promise<boolean> {
  if (!attachmentIdentityMatches(cBatch, kBatch, cAtt, kAtt)) return false;
  if (cAtt.status === "unavailable") {
    return kAtt.status === "unavailable" && cAtt.errorCode === kAtt.errorCode;
  }
  if (kAtt.status !== "downloaded" || cAtt.mediaType !== kAtt.mediaType) return false;

  const cRawRef = `${cBatch.directory}/${cAtt.relativePath}`;
  const kRawRef = `${kBatch.directory}/${kAtt.relativePath}`;
  if (await getCachedSidecarExists(vaultRoot, index, cRawRef)) return false;
  if (await getCachedSidecarExists(vaultRoot, index, kRawRef)) return false;

  const kValid = await isAttestedFileValid(
    vaultRoot,
    index,
    kRawRef,
    kAtt.sha256,
    CLINICAL_DOCUMENT_MAX_BYTES,
    kAtt.byteLength,
  );
  if (!kValid) return false;
  if (cAtt.sha256 === kAtt.sha256 && cAtt.byteLength === kAtt.byteLength) return true;
  return summaryDocumentsEquivalent(vaultRoot, index, cBatch, kBatch, cRawRef, kRawRef, cAtt, kAtt);
}

async function buildPermanentKeeperIndex(
  vaultRoot: string,
  survivors: readonly RawRunGroup[],
  shardsByRunRef: ReadonlyMap<string, ClinicalChangeReceiptShardInspection>,
  checkInterrupt: InterruptCheck,
): Promise<PermanentKeeperIndex> {
  const index: PermanentKeeperIndex = {
    wholeFamilySlicesByConnection: new Map(),
    bindingKeysByConnection: new Map(),
    attestedFileCache: new Map(),
    sidecarExistsCache: new Map(),
    contentDigestCache: new Map(),
  };

  for (const survivor of survivors) {
    checkInterrupt();
    if (survivor.isAppleHealth || survivor.hasInvalidBatch) continue;
    const { validBatches, slices } = await collectSurvivorSlices(vaultRoot, survivor, checkInterrupt);
    if (validBatches.length === 0) continue;

    if (slices.length > 0) {
      const bucket = index.wholeFamilySlicesByConnection.get(survivor.connectionId) ?? [];
      bucket.push(...slices);
      index.wholeFamilySlicesByConnection.set(survivor.connectionId, bucket);
    }

    const validManifestPaths = new Set(validBatches.map((batch) => batch.manifestPath));
    const shard = shardsByRunRef.get(clinicalChangeRunRef(survivor.runId));
    if (shard && shard.valid && shard.connectionId === survivor.connectionId) {
      const keys = index.bindingKeysByConnection.get(survivor.connectionId) ?? new Set<string>();
      for (const parent of shard.bindingParents) {
        if (validManifestPaths.has(parent.manifestPath)) {
          keys.add(`${parent.matchKey}\0${parent.system}`);
        }
      }
      index.bindingKeysByConnection.set(survivor.connectionId, keys);
    }
  }
  return index;
}

async function collectSurvivorSlices(
  vaultRoot: string,
  survivor: RawRunGroup,
  checkInterrupt: InterruptCheck,
): Promise<{ validBatches: ValidatedBatch[]; slices: KeeperWholeFamilySlice[] }> {
  const sorted = [...survivor.batches].sort((a, b) => (a.parsedBatchIndex ?? 0) - (b.parsedBatchIndex ?? 0));
  const items: Array<{ entry: RawBatchEntry; validated: ValidatedBatch | null }> = [];
  const validBatches: ValidatedBatch[] = [];
  for (const entry of sorted) {
    checkInterrupt();
    let validated: ValidatedBatch | null = null;
    if (
      entry.manifest
      && entry.manifestSha256
      && entry.manifest.schemaVersion === "murph.clinical-raw-manifest.v3"
      && entry.manifest.connectionId === survivor.connectionId
    ) {
      const issues = await validateClinicalRawSnapshot(vaultRoot, entry.manifestPath, entry.files);
      if (issues.length === 0) {
        validated = {
          directory: entry.directory,
          manifestPath: entry.manifestPath,
          manifestSha256: entry.manifestSha256,
          manifest: entry.manifest,
          files: entry.files,
          totalBytes: entry.totalBytes,
        };
        validBatches.push(validated);
      }
    }
    items.push({ entry, validated });
  }
  const hasBatched = items.some(
    (item) => item.entry.manifest?.schemaVersion === "murph.clinical-raw-manifest.v3" && item.entry.manifest.batch !== undefined,
  );
  const slices = hasBatched
    ? extractBatchedWholeFamilySlices(survivor.connectionId, items)
    : extractUnbatchedWholeFamilySlices(survivor.connectionId, validBatches);
  return { validBatches, slices };
}

function toWholeFamilyBatchPage(validated: ValidatedBatch | null): {
  key: string;
  page: KeeperPage;
  batchInfo: NonNullable<ManifestV3["batch"]>;
  continuesSameSlice: boolean;
} | null {
  const manifest = validated?.manifest;
  const batchInfo = manifest?.batch;
  if (!validated || !manifest || !batchInfo || manifest.resourceFiles.length !== 1 || manifest.retrievalSlices.length !== 1) {
    return null;
  }
  const slice = manifest.retrievalSlices[0]!;
  const file = manifest.resourceFiles[0]!;
  if (
    slice.coverage !== "whole-family"
    || (manifest.errors?.length ?? 0) > 0
    || file.queryScopeId !== slice.queryScopeId
    || file.sliceId !== slice.sliceId
  ) {
    return null;
  }
  const continues = batchInfo.continuesWith;
  return {
    key: `${slice.queryScopeId}\0${slice.sliceId}`,
    batchInfo,
    continuesSameSlice: continues !== undefined
      && continues.queryScopeId === slice.queryScopeId
      && continues.sliceId === slice.sliceId,
    page: {
      batch: validated,
      slice,
      resourceFile: file,
      pageRelativePath: `${validated.directory}/${file.relativePath}`,
      continuesWith: Boolean(continues),
    },
  };
}

function isContiguousWholeFamilyContinuation(
  activeKey: string | null,
  key: string,
  prevBatch: ValidatedBatch | null,
  batchInfo: NonNullable<ManifestV3["batch"]>,
): boolean {
  return (
    activeKey === key
    && prevBatch !== null
    && batchInfo.index === prevBatch.manifest.batch!.index + 1
    && batchInfo.previous?.manifestPath === prevBatch.manifestPath
    && batchInfo.previous?.sha256 === prevBatch.manifestSha256
  );
}

function extractBatchedWholeFamilySlices(
  connectionId: string,
  items: ReadonlyArray<{ entry: RawBatchEntry; validated: ValidatedBatch | null }>,
): KeeperWholeFamilySlice[] {
  const results: KeeperWholeFamilySlice[] = [];
  let activeKey: string | null = null;
  let activePages: KeeperPage[] = [];
  let slicePoisoned = false;
  let prevBatch: ValidatedBatch | null = null;

  for (const { entry, validated } of items) {
    const parsed = toWholeFamilyBatchPage(validated);
    if (!parsed || slicePoisoned) {
      slicePoisoned = entry.manifest?.schemaVersion === "murph.clinical-raw-manifest.v3" && Boolean(entry.manifest.batch?.continuesWith);
      activeKey = null;
      activePages = [];
      prevBatch = null;
      continue;
    }
    if (activeKey !== null && !isContiguousWholeFamilyContinuation(activeKey, parsed.key, prevBatch, parsed.batchInfo)) {
      activeKey = null;
      activePages = [];
    }
    activeKey = parsed.key;
    activePages.push(parsed.page);
    prevBatch = parsed.page.batch;
    if (!parsed.page.continuesWith) {
      results.push({ connectionId, pages: activePages });
      activeKey = null;
      activePages = [];
      prevBatch = null;
    } else if (!parsed.continuesSameSlice) {
      slicePoisoned = true;
      activeKey = null;
      activePages = [];
      prevBatch = null;
    }
  }
  return results;
}

function extractUnbatchedWholeFamilySlices(
  connectionId: string,
  batches: readonly ValidatedBatch[],
): KeeperWholeFamilySlice[] {
  const results: KeeperWholeFamilySlice[] = [];
  for (const batch of batches) {
    if ((batch.manifest.errors?.length ?? 0) > 0) continue;
    const completed = new Set(
      batch.manifest.completedRetrievalSlices.map((ref) => `${ref.queryScopeId}\0${ref.sliceId}`),
    );
    for (const slice of batch.manifest.retrievalSlices) {
      if (slice.coverage !== "whole-family") continue;
      if (!completed.has(`${slice.queryScopeId}\0${slice.sliceId}`)) continue;
      const files = batch.manifest.resourceFiles.filter(
        (file) => file.queryScopeId === slice.queryScopeId && file.sliceId === slice.sliceId,
      );
      if (files.length === 0) continue;
      results.push({
        connectionId,
        pages: files.map((file, idx) => ({
          batch,
          slice,
          resourceFile: file,
          pageRelativePath: `${batch.directory}/${file.relativePath}`,
          continuesWith: idx < files.length - 1,
        })),
      });
    }
  }
  return results;
}

async function getKeeperPageComparisons(
  vaultRoot: string,
  keeper: KeeperWholeFamilySlice,
  checkInterrupt: InterruptCheck,
): Promise<string[] | null> {
  if (keeper.pageComparisons) return keeper.pageComparisons;
  const comparisons: string[] = [];
  for (const page of keeper.pages) {
    checkInterrupt();
    const bytes = await readAttestedRawFile(
      vaultRoot,
      page.pageRelativePath,
      page.resourceFile.sha256,
      CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
    );
    if (!bytes) return null;
    try {
      comparisons.push(clinicalSearchPageComparison(bytes.toString("utf8")));
    } catch {
      return null;
    }
  }
  keeper.pageComparisons = comparisons;
  return comparisons;
}

async function getKeeperEntryIndex(
  vaultRoot: string,
  keeper: KeeperWholeFamilySlice,
  checkInterrupt: InterruptCheck,
): Promise<ReadonlyMap<string, { canonical: string; page: KeeperPage } | null> | null> {
  if (keeper.entryIndex) return keeper.entryIndex;
  const merged = new Map<string, { canonical: string; page: KeeperPage } | null>();
  for (const page of keeper.pages) {
    checkInterrupt();
    const bytes = await readAttestedRawFile(
      vaultRoot,
      page.pageRelativePath,
      page.resourceFile.sha256,
      CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
    );
    if (!bytes) return null;
    const entries = indexClinicalSearchEntries(bytes.toString("utf8"));
    if (!entries) return null;
    for (const [key, canonical] of entries) {
      if (canonical === null || merged.has(key)) merged.set(key, null);
      else merged.set(key, { canonical, page });
    }
  }
  keeper.entryIndex = merged;
  return merged;
}

function groupCandidateSlices(batches: readonly ValidatedBatch[]): ValidatedBatch[][] {
  const groups: ValidatedBatch[][] = [];
  let current: ValidatedBatch[] = [];
  for (const batch of batches) {
    const slice = batch.manifest.retrievalSlices[0]!;
    if (current.length > 0) {
      const prev = current[current.length - 1]!;
      const prevSlice = prev.manifest.retrievalSlices[0]!;
      const prevContinues = prev.manifest.batch?.continuesWith;
      const sameContinuation =
        prevContinues !== undefined
        && prevContinues.queryScopeId === slice.queryScopeId
        && prevContinues.sliceId === slice.sliceId
        && prevSlice.queryScopeId === slice.queryScopeId
        && prevSlice.sliceId === slice.sliceId;
      if (!sameContinuation) {
        groups.push(current);
        current = [];
      }
    }
    current.push(batch);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

async function verifyWholeFamilySliceCovered(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  cBatches: readonly ValidatedBatch[],
  keepers: readonly KeeperWholeFamilySlice[],
  checkInterrupt: InterruptCheck,
): Promise<ClinicalDuplicatePermanentVetoReason | null> {
  const cComparisons: string[] = [];
  for (const batch of cBatches) {
    checkInterrupt();
    const file = batch.manifest.resourceFiles[0]!;
    const bytes = await readAttestedRawFile(
      vaultRoot,
      `${batch.directory}/${file.relativePath}`,
      file.sha256,
      CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
    );
    if (!bytes) return "invalid_run_shape";
    try {
      cComparisons.push(clinicalSearchPageComparison(bytes.toString("utf8")));
    } catch {
      return "slice_not_covered";
    }
  }

  let matchedPagesWithoutAttachments = false;
  for (const keeper of keepers) {
    checkInterrupt();
    if (keeper.pages.length !== cBatches.length) continue;
    if (!wholeFamilyMetadataMatches(cBatches, keeper)) continue;
    const kComparisons = await getKeeperPageComparisons(vaultRoot, keeper, checkInterrupt);
    if (!kComparisons || !cComparisons.every((cmp, i) => cmp === kComparisons[i])) continue;
    matchedPagesWithoutAttachments = true;
    if (await wholeFamilyAttachmentsMatch(vaultRoot, index, cBatches, keeper)) {
      return null;
    }
  }
  return matchedPagesWithoutAttachments ? "attachment_not_covered" : "slice_not_covered";
}

function wholeFamilyMetadataMatches(
  cBatches: readonly ValidatedBatch[],
  keeper: KeeperWholeFamilySlice,
): boolean {
  for (let i = 0; i < cBatches.length; i += 1) {
    const cBatch = cBatches[i]!;
    const kPage = keeper.pages[i]!;
    const cSlice = cBatch.manifest.retrievalSlices[0] as SmartSlice;
    const cFile = cBatch.manifest.resourceFiles[0]!;
    if (!matchesSharedAuthority(cBatch.manifest, cSlice, kPage.batch.manifest, kPage.slice)) return false;
    if (cSlice.sliceId !== kPage.slice.sliceId) return false;
    if (Boolean(cBatch.manifest.batch?.continuesWith) !== kPage.continuesWith) return false;
    if (cFile.relativePath !== kPage.resourceFile.relativePath || cFile.count !== kPage.resourceFile.count) {
      return false;
    }
  }
  return true;
}

async function wholeFamilyAttachmentsMatch(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  cBatches: readonly ValidatedBatch[],
  keeper: KeeperWholeFamilySlice,
): Promise<boolean> {
  for (let i = 0; i < cBatches.length; i += 1) {
    const cBatch = cBatches[i]!;
    const kPage = keeper.pages[i]!;
    const cAtts = cBatch.manifest.documentAttachments ?? [];
    const kAtts = kPage.batch.manifest.documentAttachments ?? [];
    if (cAtts.length !== kAtts.length) return false;
    const cMeta = {
      directory: cBatch.directory,
      pageSha256: cBatch.manifest.resourceFiles[0]!.sha256,
      queryScopeId: cBatch.manifest.retrievalSlices[0]!.queryScopeId,
    };
    const kMeta = {
      directory: kPage.batch.directory,
      pageSha256: kPage.resourceFile.sha256,
      queryScopeId: kPage.slice.queryScopeId,
    };
    for (let j = 0; j < cAtts.length; j += 1) {
      if (!(await attachmentsMatch(vaultRoot, index, cMeta, kMeta, cAtts[j]!, kAtts[j]!))) return false;
    }
  }
  return true;
}

async function verifyBoundedWindowBatchCovered(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  cBatch: ValidatedBatch,
  keepers: readonly KeeperWholeFamilySlice[],
  checkInterrupt: InterruptCheck,
): Promise<ClinicalDuplicatePermanentVetoReason | null> {
  checkInterrupt();
  const cSlice = cBatch.manifest.retrievalSlices[0] as SmartSlice;
  const cFile = cBatch.manifest.resourceFiles[0]!;
  const bytes = await readAttestedRawFile(
    vaultRoot,
    `${cBatch.directory}/${cFile.relativePath}`,
    cFile.sha256,
    CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  );
  if (!bytes) return "invalid_run_shape";
  const windowEntries = clinicalBoundedWindowEntries(bytes.toString("utf8"));
  if (!windowEntries) return "bounded_window_unverifiable";

  const matchedKeepers = keepers.filter((keeper) =>
    keeper.pages.every((page) => matchesSharedAuthority(cBatch.manifest, cSlice, page.batch.manifest, page.slice)),
  );
  if (matchedKeepers.length === 0) return "slice_not_covered";

  const cAttachments = cBatch.manifest.documentAttachments ?? [];
  for (const att of cAttachments) {
    if (!windowEntries.has(`${att.resourceType}/${att.resourceId}`)) return "attachment_not_covered";
  }
  if (windowEntries.size === 0) return null;

  const indexedKeepers = [];
  for (const keeper of matchedKeepers) {
    checkInterrupt();
    const entryIndex = await getKeeperEntryIndex(vaultRoot, keeper, checkInterrupt);
    if (entryIndex) indexedKeepers.push(entryIndex);
  }
  if (indexedKeepers.length === 0) return "slice_not_covered";

  for (const [entryKey, entryCanonical] of windowEntries) {
    checkInterrupt();
    const entryAtts = cAttachments.filter((att) => `${att.resourceType}/${att.resourceId}` === entryKey);
    const result = await verifyBoundedWindowEntryCovered(
      vaultRoot,
      index,
      cBatch,
      entryKey,
      entryCanonical,
      entryAtts,
      indexedKeepers,
    );
    if (result !== null) return result;
  }
  return null;
}

async function verifyBoundedWindowEntryCovered(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  cBatch: ValidatedBatch,
  entryKey: string,
  entryCanonical: string,
  entryAtts: readonly ClinicalDocumentAttachment[],
  indexedKeepers: readonly ReadonlyMap<string, { canonical: string; page: KeeperPage } | null>[],
): Promise<ClinicalDuplicatePermanentVetoReason | null> {
  let matchedCanonical = false;
  const cMeta = {
    directory: cBatch.directory,
    pageSha256: cBatch.manifest.resourceFiles[0]!.sha256,
    queryScopeId: cBatch.manifest.retrievalSlices[0]!.queryScopeId,
  };
  for (const entryIndex of indexedKeepers) {
    const candidate = entryIndex.get(entryKey);
    if (!candidate || candidate.canonical !== entryCanonical) continue;
    matchedCanonical = true;
    const kPage = candidate.page;
    const kAtts = kPage.batch.manifest.documentAttachments ?? [];
    const kMeta = {
      directory: kPage.batch.directory,
      pageSha256: kPage.resourceFile.sha256,
      queryScopeId: kPage.slice.queryScopeId,
    };
    let allAttsMatched = true;
    for (const cAtt of entryAtts) {
      const kAtt = kAtts.find(
        (item) =>
          item.resourceType === cAtt.resourceType
          && item.resourceId === cAtt.resourceId
          && item.attachmentIndex === cAtt.attachmentIndex,
      );
      if (!kAtt || !(await attachmentsMatch(vaultRoot, index, cMeta, kMeta, cAtt, kAtt))) {
        allAttsMatched = false;
        break;
      }
    }
    if (allAttsMatched) return null;
  }
  return matchedCanonical ? "attachment_not_covered" : "slice_not_covered";
}

async function verifyCandidateSemanticCoverage(
  vaultRoot: string,
  index: PermanentKeeperIndex,
  connectionId: string,
  batches: readonly ValidatedBatch[],
  shard: ClinicalChangeReceiptShardInspection,
  checkInterrupt: InterruptCheck,
): Promise<ClinicalDuplicatePermanentVetoReason | null> {
  const keepers = index.wholeFamilySlicesByConnection.get(connectionId) ?? [];
  for (const sliceBatches of groupCandidateSlices(batches)) {
    checkInterrupt();
    const lastBatch = sliceBatches[sliceBatches.length - 1]!;
    if (lastBatch.manifest.batch?.continuesWith) return "slice_not_covered";
    const slice = sliceBatches[0]!.manifest.retrievalSlices[0] as SmartSlice;
    if (slice.coverage === "whole-family") {
      const veto = await verifyWholeFamilySliceCovered(vaultRoot, index, sliceBatches, keepers, checkInterrupt);
      if (veto !== null) return veto;
    } else {
      for (const batch of sliceBatches) {
        const veto = await verifyBoundedWindowBatchCovered(vaultRoot, index, batch, keepers, checkInterrupt);
        if (veto !== null) return veto;
      }
    }
  }
  const survivingBindings = index.bindingKeysByConnection.get(connectionId) ?? new Set<string>();
  for (const parent of shard.bindingParents) {
    if (!survivingBindings.has(`${parent.matchKey}\0${parent.system}`)) {
      return "binding_parent_uncovered";
    }
  }
  return null;
}

function hasAnyDirIn(batches: readonly { directory: string }[], pinned: ReadonlySet<string>): boolean {
  return batches.some((batch) => pinned.has(batch.directory));
}

type RunIdentity = Pick<RawRunGroup, "connectionId" | "runId"> & {
  batches: readonly { directory: string }[];
};

function hasExternalDeferral(
  run: RunIdentity,
  runRef: string,
  jobIdsByDir: ReadonlyMap<string, Set<string>>,
  external: ClinicalDuplicateExternalDeferrals,
): boolean {
  if (external.deferAll) return true;
  if (external.deferredConnectionIds?.has(run.connectionId)) return true;
  if (external.deferredRunIds?.has(run.runId)) return true;
  if (external.deferredRunRefs?.has(runRef)) return true;
  if (external.deferredJobIds && external.deferredJobIds.size > 0) {
    for (const batch of run.batches) {
      const jobs = jobIdsByDir.get(batch.directory);
      if (jobs && [...jobs].some((id) => external.deferredJobIds!.has(id))) return true;
    }
  }
  return false;
}

export async function classifyClinicalDuplicateRuns(input: {
  vaultRoot: string;
  cutoffIso?: string;
  readExternalDeferrals?: ReadClinicalDuplicateExternalDeferrals;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<ClinicalDuplicateCleanupClassification> {
  const cutoffIso = input.cutoffIso ?? CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO;
  const cutoffMs = Date.parse(cutoffIso);
  if (!Number.isFinite(cutoffMs)) throw new Error("Invalid clinical duplicate cleanup cutoff timestamp.");

  const checkInterrupt = createInterruptCheck(input.signal, input.shouldYield);
  checkInterrupt();

  const { runs, externalPredecessorPinnedDirs, knownConnections } = await collectRawRunGroups(
    input.vaultRoot,
    cutoffMs,
    checkInterrupt,
  );
  const eventState = await collectEventPinnedDirs(input.vaultRoot, checkInterrupt);
  const receiptState = await collectReceiptShards(input.vaultRoot, checkInterrupt);
  const repeatState = await collectRepeatEvidence(
    input.vaultRoot,
    receiptState.maxGenerationByConnection,
    checkInterrupt,
  );
  const activeRetrieval = await collectRetrievalActiveState(
    input.vaultRoot,
    knownConnections,
    receiptState.maxGenerationByConnection,
    checkInterrupt,
  );
  const enrichmentState = await collectEnrichmentState(input.vaultRoot, checkInterrupt);
  checkInterrupt();
  const externalDeferrals = input.readExternalDeferrals
    ? await input.readExternalDeferrals(input.vaultRoot)
    : {};

  const globalUnreadable = eventState.unreadable || receiptState.unreadable || repeatState.unreadable;
  const permanentVetoes: ClinicalDuplicateVetoedRun[] = [];
  const deferredRuns: ClinicalDuplicateDeferredRun[] = [];
  const vetoCounts: Partial<Record<ClinicalDuplicatePermanentVetoReason, number>> = {};
  const deferralCounts: Partial<Record<ClinicalDuplicateDeferralReason, number>> = {};

  const permanentSurvivors: RawRunGroup[] = [];
  const phase2Candidates: Array<{
    run: RawRunGroup;
    runRef: string;
    batches: ValidatedBatch[];
    shard: ClinicalChangeReceiptShardInspection & { generation: number };
  }> = [];

  const phase1Pins = {
    eventPinnedDirs: eventState.pinnedDirs,
    witnessPinnedDirs: receiptState.witnessPinnedDirs,
    locatorPinnedDirs: repeatState.locatorPinnedDirs,
    externalPredecessorPinnedDirs,
    createdEffectDirs: enrichmentState.createdEffectDirs,
    shardsByRunRef: receiptState.shardsByRunRef,
  };

  for (const run of runs) {
    checkInterrupt();
    if (!run.isTarget) {
      permanentSurvivors.push(run);
      continue;
    }
    if (globalUnreadable) {
      deferredRuns.push({ connectionId: run.connectionId, runId: run.runId, reason: "unreadable_runtime_state" });
      incrementCount(deferralCounts, "unreadable_runtime_state");
      continue;
    }

    const phase1 = await evaluatePhase1Candidate(input.vaultRoot, run, phase1Pins, checkInterrupt);
    if (phase1.kind === "vetoed") {
      permanentVetoes.push({ connectionId: run.connectionId, runId: run.runId, reason: phase1.reason });
      incrementCount(vetoCounts, phase1.reason);
      if (phase1.reason !== "invalid_run_shape" && phase1.reason !== "missing_or_invalid_receipt") {
        permanentSurvivors.push(run);
      }
      continue;
    }

    const deferral = evaluateTemporaryDeferral(
      run,
      phase1.runRef,
      phase1.shard.generation,
      {
        activeRetrieval,
        enrichmentState,
        externalDeferrals,
        maxGenerationByConnection: receiptState.maxGenerationByConnection,
      },
    );
    if (deferral !== null) {
      deferredRuns.push({ connectionId: run.connectionId, runId: run.runId, reason: deferral });
      incrementCount(deferralCounts, deferral);
      continue;
    }
    phase2Candidates.push({ run, runRef: phase1.runRef, batches: phase1.batches, shard: phase1.shard });
  }

  const eligibleRuns = await evaluatePhase2Candidates({
    vaultRoot: input.vaultRoot,
    phase2Candidates,
    permanentSurvivors,
    shardsByRunRef: receiptState.shardsByRunRef,
    permanentVetoes,
    vetoCounts,
    checkInterrupt,
  });

  const targetRunCount = runs.filter((run) => run.isTarget).length;
  return {
    cutoffIso,
    targetRunCount,
    eligibleRuns,
    eligibleFileCount: eligibleRuns.reduce((sum, run) => sum + run.fileCount, 0),
    eligibleByteCount: eligibleRuns.reduce((sum, run) => sum + run.byteCount, 0),
    permanentVetoes,
    deferredRuns,
    vetoCounts,
    deferralCounts,
  };
}

async function evaluatePhase2Candidates(params: {
  vaultRoot: string;
  phase2Candidates: ReadonlyArray<{
    run: RawRunGroup;
    runRef: string;
    batches: ValidatedBatch[];
    shard: ClinicalChangeReceiptShardInspection & { generation: number };
  }>;
  permanentSurvivors: readonly RawRunGroup[];
  shardsByRunRef: ReadonlyMap<string, ClinicalChangeReceiptShardInspection>;
  permanentVetoes: ClinicalDuplicateVetoedRun[];
  vetoCounts: Partial<Record<ClinicalDuplicatePermanentVetoReason, number>>;
  checkInterrupt: InterruptCheck;
}): Promise<EligibleClinicalDuplicateRun[]> {
  const eligibleRuns: EligibleClinicalDuplicateRun[] = [];
  if (params.phase2Candidates.length === 0) return eligibleRuns;
  const keeperIndex = await buildPermanentKeeperIndex(
    params.vaultRoot,
    params.permanentSurvivors,
    params.shardsByRunRef,
    params.checkInterrupt,
  );
  for (const candidate of params.phase2Candidates) {
    params.checkInterrupt();
    const veto = await verifyCandidateSemanticCoverage(
      params.vaultRoot,
      keeperIndex,
      candidate.run.connectionId,
      candidate.batches,
      candidate.shard,
      params.checkInterrupt,
    );
    if (veto !== null) {
      params.permanentVetoes.push({ connectionId: candidate.run.connectionId, runId: candidate.run.runId, reason: veto });
      incrementCount(params.vetoCounts, veto);
      continue;
    }
    const receiptStat = await safeStatAndHashVaultFile(params.vaultRoot, candidate.shard.relativePath);
    if (receiptStat.kind !== "ok") {
      params.permanentVetoes.push({
        connectionId: candidate.run.connectionId,
        runId: candidate.run.runId,
        reason: "missing_or_invalid_receipt",
      });
      incrementCount(params.vetoCounts, "missing_or_invalid_receipt");
      continue;
    }
    const expectedSha256ByPath = collectExpectedSha256ByPath(
      candidate.batches,
      candidate.shard.relativePath,
      receiptStat.integrity.sha256,
    );
    const fileCount = Object.keys(expectedSha256ByPath).length;
    const byteCount = candidate.batches.reduce((sum, batch) => sum + batch.totalBytes, 0) + receiptStat.integrity.byteSize;
    eligibleRuns.push({
      connectionId: candidate.run.connectionId,
      runId: candidate.run.runId,
      runRef: candidate.runRef,
      generation: candidate.shard.generation,
      batchDirs: candidate.batches.map((batch) => batch.directory),
      expectedSha256ByPath,
      receiptRelativePath: candidate.shard.relativePath,
      fileCount,
      byteCount,
    });
  }
  return eligibleRuns;
}

async function evaluatePhase1Candidate(
  vaultRoot: string,
  run: RawRunGroup,
  state: {
    eventPinnedDirs: ReadonlySet<string>;
    witnessPinnedDirs: ReadonlySet<string>;
    locatorPinnedDirs: ReadonlySet<string>;
    externalPredecessorPinnedDirs: ReadonlySet<string>;
    createdEffectDirs: ReadonlySet<string>;
    shardsByRunRef: ReadonlyMap<string, ClinicalChangeReceiptShardInspection>;
  },
  checkInterrupt: InterruptCheck,
): Promise<
  | { kind: "vetoed"; reason: ClinicalDuplicatePermanentVetoReason }
  | {
      kind: "ok";
      runRef: string;
      batches: ValidatedBatch[];
      shard: ClinicalChangeReceiptShardInspection & { generation: number };
    }
> {
  const batches = await validateBatchedSmartRunStructure(vaultRoot, run, checkInterrupt);
  if (!batches) return { kind: "vetoed", reason: "invalid_run_shape" };
  let runRef: string;
  try {
    runRef = clinicalChangeRunRef(run.runId);
  } catch {
    return { kind: "vetoed", reason: "invalid_run_shape" };
  }
  const shard = state.shardsByRunRef.get(runRef);
  if (!validateCandidateReceipt(run, batches, shard)) {
    return { kind: "vetoed", reason: "missing_or_invalid_receipt" };
  }
  if (shard.hasDurableEffects || hasAnyDirIn(batches, state.createdEffectDirs)) {
    return { kind: "vetoed", reason: "durable_effects" };
  }
  if (hasAnyDirIn(batches, state.eventPinnedDirs)) return { kind: "vetoed", reason: "event_raw_ref_pinned" };
  if (hasAnyDirIn(batches, state.witnessPinnedDirs)) return { kind: "vetoed", reason: "witness_pinned" };
  if (hasAnyDirIn(batches, state.locatorPinnedDirs)) return { kind: "vetoed", reason: "locator_pinned" };
  if (hasAnyDirIn(batches, state.externalPredecessorPinnedDirs)) {
    return { kind: "vetoed", reason: "external_predecessor_pinned" };
  }
  return { kind: "ok", runRef, batches, shard };
}

function evaluateTemporaryDeferral(
  run: RunIdentity,
  runRef: string,
  generation: number,
  state: {
    activeRetrieval: {
      checkpointConnections: ReadonlySet<string>;
      prefixConnections: ReadonlySet<string>;
      deferAllCheckpoint: boolean;
      deferAllPrefix: boolean;
    };
    enrichmentState: {
      pendingJobDirs: ReadonlySet<string>;
      jobIdsByDir: ReadonlyMap<string, Set<string>>;
      deferAll: boolean;
    };
    externalDeferrals: ClinicalDuplicateExternalDeferrals;
    maxGenerationByConnection: ReadonlyMap<string, number>;
  },
): ClinicalDuplicateDeferralReason | null {
  if (state.activeRetrieval.deferAllCheckpoint || state.activeRetrieval.checkpointConnections.has(run.connectionId)) {
    return "active_retrieval_checkpoint";
  }
  if (state.activeRetrieval.deferAllPrefix || state.activeRetrieval.prefixConnections.has(run.connectionId)) {
    return "active_retrieval_prefix";
  }
  if (state.enrichmentState.deferAll || hasAnyDirIn(run.batches, state.enrichmentState.pendingJobDirs)) {
    return "pending_enrichment_job";
  }
  if (hasExternalDeferral(run, runRef, state.enrichmentState.jobIdsByDir, state.externalDeferrals)) {
    return "pending_external_work";
  }
  const maxGeneration = state.maxGenerationByConnection.get(run.connectionId) ?? generation;
  if (generation >= maxGeneration) return "not_yet_superseded";
  return null;
}

function collectExpectedSha256ByPath(
  batches: readonly ValidatedBatch[],
  receiptRelativePath: string,
  receiptSha256: string,
): Record<string, string> {
  const map: Record<string, string> = { [receiptRelativePath]: receiptSha256 };
  for (const batch of batches) {
    map[batch.manifestPath] = batch.manifestSha256;
    for (const file of batch.manifest.resourceFiles) {
      map[`${batch.directory}/${file.relativePath}`] = file.sha256;
    }
    for (const attachment of batch.manifest.documentAttachments ?? []) {
      if (attachment.status === "downloaded") {
        map[`${batch.directory}/${attachment.relativePath}`] = attachment.sha256;
      }
    }
  }
  return map;
}

function validateVerifiedRunReceipt(
  verifiedRun: EligibleClinicalDuplicateRun,
  shard: ClinicalChangeReceiptShardInspection | undefined,
): boolean {
  const batches = verifiedRun.batchDirs.map((directory) => {
    const manifestPath = `${directory}/manifest.json`;
    return { manifestPath, manifestSha256: verifiedRun.expectedSha256ByPath[manifestPath] ?? "" };
  });
  return validateCandidateReceipt(verifiedRun, batches, shard)
    && !shard.hasDurableEffects
    && shard.generation === verifiedRun.generation;
}

async function hasExternalPredecessorIntoRun(
  vaultRoot: string,
  verifiedRun: EligibleClinicalDuplicateRun,
  checkInterrupt: InterruptCheck,
): Promise<boolean> {
  const ownDirs = new Set(verifiedRun.batchDirs);
  const base = await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir");
  let connections;
  try {
    connections = await readdir(base.absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  for (const conn of connections) {
    checkInterrupt();
    if (!conn.isDirectory() || conn.isSymbolicLink()) continue;
    const connPath = await resolveVaultPathOnDisk(vaultRoot, `raw/clinical/fhir/${conn.name}`);
    const dirs = await readdir(connPath.absolutePath, { withFileTypes: true });
    for (const dir of dirs) {
      checkInterrupt();
      if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
      const relDir = `raw/clinical/fhir/${conn.name}/${dir.name}`;
      if (ownDirs.has(relDir)) continue;
      try {
        const bytes = await readBoundedFile(vaultRoot, `${relDir}/manifest.json`, CLINICAL_RAW_MANIFEST_MAX_BYTES);
        const prevPath = extractRawPreviousManifestPath(JSON.parse(bytes.toString("utf8")));
        const targetDir = prevPath ? clinicalSnapshotDirectory(prevPath) : null;
        if (targetDir && ownDirs.has(targetDir)) return true;
      } catch {
        // Ignore missing/unreadable unrelated manifests; only explicit predecessor links pin this run.
      }
    }
  }
  return false;
}

/**
 * Cheap per-run locked recheck used after this pass's classification already proved
 * semantic equivalence against immutable keepers. Never opens keeper pages or attachments.
 */
async function recheckVerifiedRunUnderLocks(
  vaultRoot: string,
  verifiedRun: EligibleClinicalDuplicateRun,
  readExternalDeferrals: ReadClinicalDuplicateExternalDeferrals | undefined,
  checkInterrupt: InterruptCheck,
): Promise<ClinicalDuplicatePermanentVetoReason | ClinicalDuplicateDeferralReason | null> {
  const eventState = await collectEventPinnedDirs(vaultRoot, checkInterrupt);
  const receiptState = await collectReceiptShards(vaultRoot, checkInterrupt);
  const repeatState = await collectRepeatEvidence(vaultRoot, receiptState.maxGenerationByConnection, checkInterrupt);
  if (eventState.unreadable || receiptState.unreadable || repeatState.unreadable) {
    return "unreadable_runtime_state";
  }

  const shard = receiptState.shardsByRunRef.get(verifiedRun.runRef);
  if (!validateVerifiedRunReceipt(verifiedRun, shard)) {
    return shard?.hasDurableEffects ? "durable_effects" : "missing_or_invalid_receipt";
  }

  const batchEntries = verifiedRun.batchDirs.map((directory) => ({ directory }));
  if (hasAnyDirIn(batchEntries, eventState.pinnedDirs)) return "event_raw_ref_pinned";
  if (hasAnyDirIn(batchEntries, receiptState.witnessPinnedDirs)) return "witness_pinned";
  if (hasAnyDirIn(batchEntries, repeatState.locatorPinnedDirs)) return "locator_pinned";
  if (await hasExternalPredecessorIntoRun(vaultRoot, verifiedRun, checkInterrupt)) {
    return "external_predecessor_pinned";
  }

  const activeRetrieval = await collectRetrievalActiveState(
    vaultRoot,
    new Set([verifiedRun.connectionId]),
    receiptState.maxGenerationByConnection,
    checkInterrupt,
  );
  const enrichmentState = await collectEnrichmentState(vaultRoot, checkInterrupt);
  if (hasAnyDirIn(batchEntries, enrichmentState.createdEffectDirs)) return "durable_effects";
  checkInterrupt();
  const externalDeferrals = readExternalDeferrals ? await readExternalDeferrals(vaultRoot) : {};

  return evaluateTemporaryDeferral(
    { connectionId: verifiedRun.connectionId, runId: verifiedRun.runId, batches: batchEntries },
    verifiedRun.runRef,
    verifiedRun.generation,
    {
      activeRetrieval,
      enrichmentState,
      externalDeferrals,
      maxGenerationByConnection: receiptState.maxGenerationByConnection,
    },
  );
}

/**
 * Retires one superseded zero-effect pre-#5685 SMART run in one guarded, audited
 * Core batch under the clinical-enrichment resource lock and canonical write lock.
 */
export async function executeClinicalDuplicateRunCleanup(input: {
  vaultRoot: string;
  /** An eligible run from this pass's classification; only cheap mutable state is rechecked under the locks. */
  run: EligibleClinicalDuplicateRun;
  readExternalDeferrals?: ReadClinicalDuplicateExternalDeferrals;
  onCommitStart?: () => void;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<ClinicalDuplicateRunCleanupResult> {
  return withCanonicalResourceLocks({
    vaultRoot: input.vaultRoot,
    resources: [{ key: "clinical-enrichment", label: "Clinical document enrichment" }],
    run: () =>
      withCanonicalWriteLock(input.vaultRoot, async () => {
        const checkInterrupt = createInterruptCheck(input.signal, input.shouldYield);
        checkInterrupt();
        const eligible = input.run;
        const skippedReason = await recheckVerifiedRunUnderLocks(
          input.vaultRoot,
          eligible,
          input.readExternalDeferrals,
          checkInterrupt,
        );
        if (skippedReason !== null) {
          return { deleted: false, deletedFileCount: 0, deletedByteCount: 0, skippedReason };
        }
        const deletes = await buildGuardedDeleteList(input.vaultRoot, eligible);
        const totalBytes = deletes.reduce((sum, entry) => sum + entry.expectedTargetReceipt.byteLength, 0);

        checkInterrupt();
        await applyCanonicalWriteBatch({
          vaultRoot: input.vaultRoot,
          operationType: "clinical_duplicate_raw_cleanup",
          summary: "Retire superseded zero-effect clinical raw run",
          audit: {
            action: "vault_repair",
            commandName: "vault-usecases.executeClinicalDuplicateRunCleanup",
            summary: `Retired superseded zero-effect clinical raw run (files=${deletes.length}, bytes=${totalBytes}).`,
          },
          onBeforeCommit: () => {
            checkInterrupt();
            input.onCommitStart?.();
          },
          deletes,
        });

        for (const batchDir of [...eligible.batchDirs].reverse()) {
          await pruneEmptyDirectoryTree(input.vaultRoot, batchDir);
        }

        return {
          deleted: true,
          deletedFileCount: deletes.length,
          deletedByteCount: totalBytes,
        };
      }),
  });
}

async function buildGuardedDeleteList(
  vaultRoot: string,
  eligible: EligibleClinicalDuplicateRun,
): Promise<Array<{ relativePath: string; allowRaw: boolean; expectedTargetReceipt: { sha256: string; byteLength: number } }>> {
  const deletes: Array<{
    relativePath: string;
    allowRaw: boolean;
    expectedTargetReceipt: { sha256: string; byteLength: number };
  }> = [];

  const shardHash = await safeStatAndHashVaultFile(vaultRoot, eligible.receiptRelativePath);
  const expectedShardSha = eligible.expectedSha256ByPath[eligible.receiptRelativePath];
  if (shardHash.kind !== "ok" || !expectedShardSha || shardHash.integrity.sha256 !== expectedShardSha) {
    throw new Error("Clinical change receipt shard preimage changed before cleanup commit.");
  }
  deletes.push({
    relativePath: eligible.receiptRelativePath,
    allowRaw: false,
    expectedTargetReceipt: {
      sha256: shardHash.integrity.sha256,
      byteLength: shardHash.integrity.byteSize,
    },
  });

  for (const batchDir of [...eligible.batchDirs].reverse()) {
    const files = (await walkVaultFiles(vaultRoot, batchDir)).sort((a, b) => {
      const aManifest = a.endsWith("/manifest.json") ? 0 : 1;
      const bManifest = b.endsWith("/manifest.json") ? 0 : 1;
      return aManifest - bManifest || a.localeCompare(b);
    });
    for (const relativePath of files) {
      const expectedSha = eligible.expectedSha256ByPath[relativePath];
      const hashed = await safeStatAndHashVaultFile(vaultRoot, relativePath);
      if (hashed.kind !== "ok" || !expectedSha || hashed.integrity.sha256 !== expectedSha) {
        throw new Error("Clinical raw preimage changed before cleanup commit.");
      }
      deletes.push({
        relativePath,
        allowRaw: true,
        expectedTargetReceipt: {
          sha256: hashed.integrity.sha256,
          byteLength: hashed.integrity.byteSize,
        },
      });
    }
  }
  if (deletes.length !== Object.keys(eligible.expectedSha256ByPath).length) {
    throw new Error("Clinical raw file inventory changed before cleanup commit.");
  }
  return deletes;
}

async function pruneEmptyDirectoryTree(vaultRoot: string, relativeDir: string): Promise<boolean> {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, relativeDir);
  let entries;
  try {
    const info = await lstat(resolved.absolutePath);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    entries = await readdir(resolved.absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return true;
    throw error;
  }
  let allEmpty = true;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const childEmpty = await pruneEmptyDirectoryTree(vaultRoot, `${relativeDir}/${entry.name}`);
      if (!childEmpty) allEmpty = false;
    } else {
      allEmpty = false;
    }
  }
  if (!allEmpty) return false;
  try {
    await rmdir(resolved.absolutePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return true;
    if (error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "EEXIST")) {
      return false;
    }
    throw error;
  }
}

/** Idempotent sweep of empty clinical `*-batch-*` directories left by a post-commit crash or receipt replay. */
export async function pruneEmptyClinicalDuplicateBatchDirectories(vaultRoot: string): Promise<number> {
  const base = await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir");
  let connections;
  try {
    connections = await readdir(base.absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return 0;
    throw error;
  }
  let removed = 0;
  for (const conn of connections) {
    if (!conn.isDirectory() || conn.isSymbolicLink()) continue;
    const connRel = `raw/clinical/fhir/${conn.name}`;
    const connPath = await resolveVaultPathOnDisk(vaultRoot, connRel);
    const dirs = await readdir(connPath.absolutePath, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory() || dir.isSymbolicLink() || !BATCH_DIR_PATTERN.test(dir.name)) continue;
      if (await pruneEmptyDirectoryTree(vaultRoot, `${connRel}/${dir.name}`)) removed += 1;
    }
  }
  return removed;
}

async function countFilesRecursive(dirPath: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return 0;
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) total += 1;
    else if (entry.isDirectory()) total += await countFilesRecursive(path.join(dirPath, entry.name));
  }
  return total;
}

/** Aggregate file counts by fixed subdirectory buckets under `.runtime/operations/clinical-records`. */
export async function countClinicalRecordsRuntimeSubdirs(
  vaultRoot: string,
): Promise<ClinicalRecordsRuntimeSubdirFileCounts> {
  const counts: ClinicalRecordsRuntimeSubdirFileCounts = {
    root: 0,
    enrichmentJobs: 0,
    enrichmentExtractionCache: 0,
    enrichmentOther: 0,
    repeatEvidence: 0,
    retrievalResume: 0,
    other: 0,
  };
  const runtimeRoot = resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot;
  let entries;
  try {
    entries = await readdir(runtimeRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return counts;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      counts.root += 1;
      continue;
    }
    if (!entry.isDirectory()) continue;
    const subPath = path.join(runtimeRoot, entry.name);
    if (entry.name === "repeat-evidence") counts.repeatEvidence += await countFilesRecursive(subPath);
    else if (entry.name === "retrieval-resume") counts.retrievalResume += await countFilesRecursive(subPath);
    else if (entry.name === "enrichment") await countEnrichmentSubdir(subPath, counts);
    else counts.other += await countFilesRecursive(subPath);
  }
  return counts;
}

async function countEnrichmentSubdir(
  enrichmentRoot: string,
  counts: ClinicalRecordsRuntimeSubdirFileCounts,
): Promise<void> {
  const entries = await readdir(enrichmentRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) counts.enrichmentJobs += 1;
    else if (entry.isDirectory()) {
      const subPath = path.join(enrichmentRoot, entry.name);
      if (entry.name.startsWith("extraction-")) counts.enrichmentExtractionCache += await countFilesRecursive(subPath);
      else counts.enrichmentOther += await countFilesRecursive(subPath);
    }
  }
}
