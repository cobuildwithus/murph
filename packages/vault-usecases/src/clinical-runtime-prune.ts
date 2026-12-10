import { createHash } from "node:crypto";
import { lstat, opendir, readdir, readFile, rm, rmdir } from "node:fs/promises";
import path from "node:path";

import {
  CLINICAL_RAW_MANIFEST_MAX_BYTES,
  CLINICAL_RAW_RETIREMENT_FILENAME,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  clinicalFhirManifestPathSchema,
  clinicalRawManifestSchema,
  clinicalRawRetirementSchema,
  hasClinicalEmbeddedMedia,
  indexClinicalFhirResources,
  isClinicalTextMediaType,
  type ClinicalDocumentAttachment,
  type ClinicalRawManifest,
} from "@murphai/clinical-records";
import {
  collectEventRawReferencePaths,
  compareEventRevisionPriority,
  hasInvalidEventLifecycle,
  isDeletedEventLifecycle,
  isWritableIsoDateTime,
  type EventRevisionPriorityFields,
} from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import {
  listEventLedgerShardPaths,
  readEventLedgerShardRecords,
  resolveVaultPathOnDisk,
} from "@murphai/core";
import { readClinicalAttachmentText } from "@murphai/importers/clinical-records";
import { writeJsonFileAtomic } from "@murphai/runtime-state/node";

import { clinicalDocumentContentDigest } from "./clinical-document-content.ts";
import {
  readClinicalStoredDocument,
  readClinicalStoredDocumentSha256,
} from "./clinical-document-storage.ts";
import {
  CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY,
  clinicalDocumentTextWindowCacheShas,
  clinicalExtractionCacheDirectoryKey,
  parseClinicalEnrichmentIndexRecord,
  parseClinicalEnrichmentJobRecord,
  type ClinicalEnrichmentJobRecord,
} from "./clinical-enrichment.ts";
import {
  readClinicalEnrichmentParentEligibility,
  type ClinicalParentPages,
} from "./clinical-enrichment-parent.ts";
import {
  clinicalRepeatEvidenceEntrySchema,
  clinicalRepeatEvidenceFileSchema,
  isBoundedWindowRepeatBatch,
} from "./clinical-repeat-evidence.ts";
import {
  readActiveClinicalSourceRevision,
  readClinicalStructuredSourceFile,
  type ClinicalStructuredPages,
} from "./clinical-structured-enrichment.ts";

export class ClinicalDuplicateCleanupYieldedError extends Error {
  readonly code = "CLINICAL_DUPLICATE_CLEANUP_YIELDED" as const;

  constructor() {
    super("Clinical duplicate raw cleanup yielded to incoming work.");
    this.name = "ClinicalDuplicateCleanupYieldedError";
  }
}

export interface PruneClinicalDuplicateCleanupRuntimeInput {
  vaultRoot: string;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
  /** Job IDs pinned by external runtime state (such as pending hosted mailbox retries). */
  pinnedEnrichmentJobIds?: ReadonlySet<string>;
  /** Epoch ms deadline for bounding runtime prune passes once forward progress has been made. */
  deadlineAt?: number;
  now?: () => number;
  /** True when the caller already committed raw cleanup work in this pass before pruning runtime state. */
  madeProgressBeforePrune?: boolean;
}

export interface ClinicalRuntimePruneResult {
  prunedRepeatEvidenceEntries: number;
  prunedRepeatEvidenceFiles: number;
  prunedEnrichmentJobs: number;
  prunedExtractionCacheDirs: number;
  prunedExtractionCacheFiles: number;
  prunedBytes: number;
  skippedDueToActiveEnrichment: boolean;
  unreadableRuntimeState: boolean;
}

interface PruneControl {
  checkInterrupt: () => void;
  checkDeadline: (madeProgressInPrune: boolean) => void;
  rethrowIfInterrupted: (error: unknown) => void;
}

type DownloadedAttachment = Extract<ClinicalDocumentAttachment, { status: "downloaded" }>;

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const JOB_FILENAME_PATTERN = /^[a-f0-9]{64}\.json$/u;
const TERMINAL_ENRICHMENT_STATUSES = new Set(["complete", "blocked"]);
const MAX_RETIREMENT_RECORD_BYTES = 1024 * 1024;
const MAX_RUNTIME_JSON_BYTES = 16 * 1024 * 1024;
// Matches `WINDOW_CHARACTERS` in `@murphai/clinical-records/document-text-window`:
// decoded prose has at most one character per raw byte, so documents <= 12,000 bytes
// are always single-page and never produce shared text-window keys.
const MULTIPAGE_TEXT_MIN_BYTES = 12_000;

const repeatEvidenceEntrySchema = clinicalRepeatEvidenceEntrySchema;
const repeatEvidenceFileSchema = clinicalRepeatEvidenceFileSchema;

interface LoadedBatch {
  connectionId: string;
  directory: string;
  manifestPath: string;
  manifestSha256: string;
  manifest: ClinicalRawManifest;
  retiredFiles: ReadonlySet<string> | null;
  retiredContentDigests: ReadonlyMap<string, string> | null;
}

interface LiveEventClinicalRefs {
  files: Set<string>;
  documents: Set<string>;
  datesByFile: Map<string, Set<string>>;
  datesByDocument: Map<string, Set<string>>;
}

interface LiveRepeatRefs {
  jobIds: Set<string>;
  manifestPaths: Set<string>;
}

interface LiveTextHolder {
  batch: LoadedBatch;
  attachment: DownloadedAttachment;
  rawRef: string;
}

interface LiveTextHolderIndex {
  bySha: Map<string, LiveTextHolder[]>;
  bySummaryIdentity: Map<string, LiveTextHolder[]>;
}

type RuntimeSubdirResolution =
  | { kind: "ok"; absolutePath: string }
  | { kind: "missing" }
  | { kind: "unreadable" };

const documentKey = (pagePath: string, sourceLabel: string) => JSON.stringify([pagePath, sourceLabel]);
const summaryIdentityKey = (connectionId: string, attachment: DownloadedAttachment) =>
  `${connectionId}\n${attachment.resourceType}/${attachment.resourceId}\n${attachment.mediaType}`;
const sha256Hex = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function createPruneControl(input: PruneClinicalDuplicateCleanupRuntimeInput): PruneControl {
  const now = input.now ?? Date.now;
  const checkInterrupt = () => {
    input.signal?.throwIfAborted();
    if (input.shouldYield?.()) throw new ClinicalDuplicateCleanupYieldedError();
  };
  const checkDeadline = (madeProgressInPrune: boolean) => {
    checkInterrupt();
    if (
      (madeProgressInPrune || input.madeProgressBeforePrune === true)
      && input.deadlineAt !== undefined
      && now() >= input.deadlineAt
    ) {
      throw new ClinicalDuplicateCleanupYieldedError();
    }
  };
  const rethrowIfInterrupted = (error: unknown) => {
    if (error instanceof ClinicalDuplicateCleanupYieldedError) throw error;
    checkInterrupt();
  };
  return { checkInterrupt, checkDeadline, rethrowIfInterrupted };
}

function emptyResult(overrides: Partial<ClinicalRuntimePruneResult> = {}): ClinicalRuntimePruneResult {
  return {
    prunedRepeatEvidenceEntries: 0,
    prunedRepeatEvidenceFiles: 0,
    prunedEnrichmentJobs: 0,
    prunedExtractionCacheDirs: 0,
    prunedExtractionCacheFiles: 0,
    prunedBytes: 0,
    skippedDueToActiveEnrichment: false,
    unreadableRuntimeState: false,
    ...overrides,
  };
}

async function resolveRuntimeSubdir(vaultRoot: string, ...segments: string[]): Promise<RuntimeSubdirResolution> {
  const relativePath = path.posix.join(".runtime/operations/clinical-records", ...segments);
  let resolved;
  try {
    resolved = await resolveVaultPathOnDisk(vaultRoot, relativePath);
  } catch {
    return { kind: "unreadable" };
  }
  try {
    const info = await lstat(resolved.absolutePath);
    if (!info.isDirectory() || info.isSymbolicLink()) return { kind: "unreadable" };
    return { kind: "ok", absolutePath: resolved.absolutePath };
  } catch (error) {
    if (isMissingFileError(error)) return { kind: "missing" };
    return { kind: "unreadable" };
  }
}

async function readBoundedFile(absolutePath: string, maxBytes: number): Promise<Buffer> {
  const info = await lstat(absolutePath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
    throw new Error("Clinical runtime file is missing, symlinked, or exceeds its bound.");
  }
  const bytes = await readFile(absolutePath);
  if (bytes.length > maxBytes) {
    throw new Error("Clinical runtime file exceeds its bound.");
  }
  return bytes;
}

async function readVaultFileIfPresent(vaultRoot: string, relativePath: string, maxBytes: number): Promise<Buffer | null> {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, relativePath);
  try {
    return await readBoundedFile(resolved.absolutePath, maxBytes);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function fileExists(vaultRoot: string, relativePath: string): Promise<boolean> {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, relativePath);
  try {
    const info = await lstat(resolved.absolutePath);
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Stage 1: prune dead bounded-window repeat-evidence locator entries.

async function pruneBoundedWindowRepeatEvidence(
  vaultRoot: string,
  control: PruneControl,
  result: ClinicalRuntimePruneResult,
): Promise<LiveRepeatRefs | null> {
  const resolvedDir = await resolveRuntimeSubdir(vaultRoot, "repeat-evidence");
  const live: LiveRepeatRefs = { jobIds: new Set(), manifestPaths: new Set() };
  if (resolvedDir.kind === "missing") return live;
  if (resolvedDir.kind === "unreadable") return null;

  let entries;
  try {
    entries = await readdir(resolvedDir.absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return live;
    return null;
  }
  if (entries.length > 0) control.checkDeadline(false);

  const parsedFiles: Array<{ filePath: string; size: number; pages: Array<z.infer<typeof repeatEvidenceEntrySchema> | null> }> = [];
  for (const entry of entries) {
    control.checkInterrupt();
    if (!entry.name.endsWith(".json")) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) return null;
    const filePath = path.join(resolvedDir.absolutePath, entry.name);
    let bytes: Buffer;
    let parsed: z.infer<typeof repeatEvidenceFileSchema>;
    try {
      bytes = await readBoundedFile(filePath, MAX_RUNTIME_JSON_BYTES);
      parsed = repeatEvidenceFileSchema.parse(JSON.parse(bytes.toString("utf8")));
    } catch (error) {
      control.rethrowIfInterrupted(error);
      return null;
    }
    parsedFiles.push({ filePath, size: bytes.length, pages: parsed.pages });
  }

  for (const file of parsedFiles) {
    control.checkDeadline(result.prunedRepeatEvidenceEntries > 0);
    const keptPages: Array<z.infer<typeof repeatEvidenceEntrySchema> | null> = [];
    let removedInFile = 0;
    let liveInFile = 0;
    for (const page of file.pages) {
      control.checkInterrupt();
      if (!page) {
        keptPages.push(null);
        continue;
      }
      if (await isBoundedWindowRepeatBatch(vaultRoot, page.manifestPath, page.sha256)) {
        keptPages.push(null);
        removedInFile += 1;
        continue;
      }
      keptPages.push(page);
      liveInFile += 1;
      live.jobIds.add(page.sha256);
      live.manifestPaths.add(page.manifestPath);
    }
    if (removedInFile === 0) continue;
    result.prunedRepeatEvidenceEntries += removedInFile;
    if (liveInFile === 0) {
      await rm(file.filePath, { force: true });
      result.prunedRepeatEvidenceFiles += 1;
      result.prunedBytes += file.size;
      continue;
    }
    while (keptPages.length > 0 && keptPages[keptPages.length - 1] === null) keptPages.pop();
    await writeJsonFileAtomic(
      file.filePath,
      { schema: "murph.clinical-repeat-evidence.v1", pages: keptPages },
      { mode: 0o600 },
    );
  }
  return live;
}

// ---------------------------------------------------------------------------
// Batch & retirement inspection (covers ALL clinical connections including Apple Health).

function manifestListedFiles(manifest: ClinicalRawManifest): { all: Set<string>; attachments: Set<string> } {
  const all = new Set<string>(manifest.resourceFiles.map((file) => file.relativePath));
  const attachments = new Set<string>();
  for (const attachment of manifest.documentAttachments ?? []) {
    if (attachment.status === "downloaded") {
      all.add(attachment.relativePath);
      attachments.add(attachment.relativePath);
    }
  }
  return { all, attachments };
}

async function readValidBatchRetirement(
  vaultRoot: string,
  directory: string,
  manifest: ClinicalRawManifest,
  manifestSha256: string,
): Promise<{ files: ReadonlySet<string>; contentDigests: ReadonlyMap<string, string> } | "unreadable" | null> {
  const retirementPath = `${directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`;
  let bytes: Buffer | null;
  try {
    bytes = await readVaultFileIfPresent(vaultRoot, retirementPath, MAX_RETIREMENT_RECORD_BYTES);
  } catch {
    return "unreadable";
  }
  if (!bytes) return null;
  let parsed: ReturnType<typeof clinicalRawRetirementSchema.safeParse>;
  try {
    parsed = clinicalRawRetirementSchema.safeParse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return "unreadable";
  }
  if (!parsed.success || parsed.data.manifestSha256 !== manifestSha256) return "unreadable";
  const listed = manifestListedFiles(manifest);
  const retired = new Set(parsed.data.files.map((file) => `${directory}/${file}`));
  const digestEntries = Object.entries(parsed.data.contentDigests ?? {});
  if (
    retired.size !== parsed.data.files.length
    || !parsed.data.files.every((file) => listed.all.has(file))
    || !digestEntries.every(([file]) => listed.attachments.has(file))
  ) {
    return "unreadable";
  }
  return { files: retired, contentDigests: new Map(digestEntries) };
}

async function loadClinicalBatch(vaultRoot: string, manifestPath: string): Promise<LoadedBatch | null> {
  if (!clinicalFhirManifestPathSchema.safeParse(manifestPath).success) return null;
  const directory = path.posix.dirname(manifestPath);
  let bytes: Buffer | null;
  try {
    bytes = await readVaultFileIfPresent(vaultRoot, manifestPath, CLINICAL_RAW_MANIFEST_MAX_BYTES);
  } catch {
    return null;
  }
  if (!bytes) return null;
  let manifest: ClinicalRawManifest;
  try {
    manifest = clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return null;
  }
  if (`raw/clinical/fhir/${manifest.connectionId}/${manifest.retrievalJobId}` !== directory) return null;
  const manifestSha256 = sha256Hex(bytes);
  const retired = await readValidBatchRetirement(vaultRoot, directory, manifest, manifestSha256);
  if (retired === "unreadable") return null;
  return {
    connectionId: manifest.connectionId,
    directory,
    manifestPath,
    manifestSha256,
    manifest,
    retiredFiles: retired ? retired.files : null,
    retiredContentDigests: retired ? retired.contentDigests : null,
  };
}

async function readDirectoryEntriesChecked(
  absolutePath: string,
): Promise<{ dirs: string[]; unexpected: boolean } | "missing" | "unreadable"> {
  let entries;
  try {
    entries = await readdir(absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return "missing";
    return "unreadable";
  }
  const dirs: string[] = [];
  let unexpected = false;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      dirs.push(entry.name);
    } else {
      unexpected = true;
    }
  }
  dirs.sort();
  return { dirs, unexpected };
}

async function loadAllClinicalBatches(
  vaultRoot: string,
  control: PruneControl,
): Promise<{ batches: Map<string, LoadedBatch>; unreadableManifest: boolean }> {
  const batches = new Map<string, LoadedBatch>();
  let root;
  try {
    root = await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir");
  } catch (error) {
    control.rethrowIfInterrupted(error);
    return { batches, unreadableManifest: true };
  }
  const connections = await readDirectoryEntriesChecked(root.absolutePath);
  if (connections === "missing") return { batches, unreadableManifest: false };
  if (connections === "unreadable") return { batches, unreadableManifest: true };

  let unreadableManifest = connections.unexpected;
  for (const connectionId of connections.dirs) {
    const connPath = path.join(root.absolutePath, connectionId);
    const jobs = await readDirectoryEntriesChecked(connPath);
    if (jobs === "unreadable") {
      unreadableManifest = true;
      continue;
    }
    if (jobs === "missing") continue;
    if (jobs.unexpected) unreadableManifest = true;
    for (const job of jobs.dirs) {
      control.checkInterrupt();
      const manifestPath = `raw/clinical/fhir/${connectionId}/${job}/manifest.json`;
      let hasManifest: boolean;
      try {
        hasManifest = await fileExists(vaultRoot, manifestPath);
      } catch (error) {
        control.rethrowIfInterrupted(error);
        unreadableManifest = true;
        continue;
      }
      if (!hasManifest) {
        const jobEntries = await readdir(path.join(connPath, job)).catch(() => null);
        if (jobEntries === null || jobEntries.length > 0) unreadableManifest = true;
        continue;
      }
      const loaded = await loadClinicalBatch(vaultRoot, manifestPath);
      if (!loaded) {
        unreadableManifest = true;
        continue;
      }
      batches.set(manifestPath, loaded);
    }
  }
  return { batches, unreadableManifest };
}

// ---------------------------------------------------------------------------
// Stage 2: prune dead terminal enrichment job files for retired batches.

async function loadEnrichmentState(
  vaultRoot: string,
  control: PruneControl,
): Promise<{
  enrichmentDir: string;
  pending: Set<string>;
  jobs: Array<{ filePath: string; size: number; job: ClinicalEnrichmentJobRecord }>;
} | "missing" | "unreadable"> {
  const resolvedDir = await resolveRuntimeSubdir(vaultRoot, "enrichment");
  if (resolvedDir.kind === "missing") return "missing";
  if (resolvedDir.kind === "unreadable") return "unreadable";

  let entries;
  try {
    entries = await readdir(resolvedDir.absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return "missing";
    return "unreadable";
  }
  if (entries.length > 0) control.checkDeadline(false);

  let pending = new Set<string>();
  const pendingPath = path.join(resolvedDir.absolutePath, "pending.json");
  try {
    const bytes = await readBoundedFile(pendingPath, MAX_RUNTIME_JSON_BYTES);
    pending = new Set(parseClinicalEnrichmentIndexRecord(JSON.parse(bytes.toString("utf8"))).pending);
  } catch (error) {
    control.rethrowIfInterrupted(error);
    if (!isMissingFileError(error)) return "unreadable";
  }

  const jobs: Array<{ filePath: string; size: number; job: ClinicalEnrichmentJobRecord }> = [];
  for (const entry of entries) {
    control.checkInterrupt();
    if (!JOB_FILENAME_PATTERN.test(entry.name)) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) return "unreadable";
    const filePath = path.join(resolvedDir.absolutePath, entry.name);
    const expectedJobId = entry.name.slice(0, -".json".length);
    try {
      const bytes = await readBoundedFile(filePath, MAX_RUNTIME_JSON_BYTES);
      const job = parseClinicalEnrichmentJobRecord(JSON.parse(bytes.toString("utf8")));
      if (job.jobId !== expectedJobId || job.root.sha256 !== expectedJobId) return "unreadable";
      jobs.push({ filePath, size: bytes.length, job });
    } catch (error) {
      control.rethrowIfInterrupted(error);
      return "unreadable";
    }
  }
  return { enrichmentDir: resolvedDir.absolutePath, pending, jobs };
}

async function pruneRetiredEnrichmentJobs(
  loaded: { pending: Set<string>; jobs: Array<{ filePath: string; size: number; job: ClinicalEnrichmentJobRecord }> },
  liveRepeat: LiveRepeatRefs,
  pinnedEnrichmentJobIds: ReadonlySet<string> | undefined,
  batches: ReadonlyMap<string, LoadedBatch>,
  control: PruneControl,
  result: ClinicalRuntimePruneResult,
): Promise<{ keptJobs: ClinicalEnrichmentJobRecord[] } | "active"> {
  const hasActive = loaded.pending.size > 0
    || loaded.jobs.some(({ job }) => !TERMINAL_ENRICHMENT_STATUSES.has(job.status));
  if (hasActive) return "active";

  const keptJobs: ClinicalEnrichmentJobRecord[] = [];
  for (const entry of loaded.jobs) {
    control.checkDeadline(result.prunedEnrichmentJobs > 0 || result.prunedRepeatEvidenceEntries > 0);
    const { job } = entry;
    const pinned = pinnedEnrichmentJobIds?.has(job.jobId) === true
      || liveRepeat.jobIds.has(job.jobId)
      || liveRepeat.manifestPaths.has(job.root.manifestPath);
    const batch = batches.get(job.root.manifestPath);
    const batchIsRetired = batch !== undefined
      && batch.manifestSha256 === job.root.sha256
      && batch.retiredFiles !== null;
    if (!pinned && batchIsRetired) {
      await rm(entry.filePath, { force: true });
      result.prunedEnrichmentJobs += 1;
      result.prunedBytes += entry.size;
      continue;
    }
    keptJobs.push(job);
  }
  return { keptJobs };
}

// ---------------------------------------------------------------------------
// Stage 3: prune unreachable extraction-v4 cache directories.

type CurrentRevision = EventRevisionPriorityFields & {
  withdrawnFact: boolean;
  rawRefs: string[];
  documents: string[];
  normalizedOccurredAt: string | null;
};

function evidenceDocuments(record: Record<string, unknown>): string[] {
  const evidence = record.evidence;
  return (Array.isArray(evidence) ? evidence : []).flatMap((item: unknown) => {
    const [rawRef, sourceLabel] = [field(item, "rawRef"), field(item, "sourceLabel")];
    return typeof rawRef === "string" && typeof sourceLabel === "string" && sourceLabel.includes("/")
      ? [documentKey(rawRef, sourceLabel)]
      : [];
  });
}

function normalizeOptionalIso(value: unknown): string | null {
  return typeof value === "string" && isWritableIsoDateTime(value) ? new Date(value).toISOString() : null;
}

function toCurrentRevision(record: Record<string, unknown>): CurrentRevision {
  const time = (key: string) => {
    const value = record[key];
    return typeof value === "string" ? value : null;
  };
  const facet = field(record.externalRef, "facet");
  return {
    lifecycle: record.lifecycle,
    occurredAt: time("occurredAt"),
    recordedAt: time("recordedAt"),
    normalizedOccurredAt: normalizeOptionalIso(record.occurredAt),
    withdrawnFact: isDeletedEventLifecycle(record.lifecycle) && typeof facet === "string" && facet.length > 0,
    rawRefs: collectEventRawReferencePaths(record),
    documents: evidenceDocuments(record),
  };
}

function addEventDate(map: Map<string, Set<string>>, key: string, date: string | null): void {
  if (!date) return;
  const set = map.get(key) ?? new Set<string>();
  set.add(date);
  map.set(key, set);
}

async function collectLiveEventClinicalRefs(
  vaultRoot: string,
  control: PruneControl,
): Promise<LiveEventClinicalRefs | null> {
  const refs: LiveEventClinicalRefs = {
    files: new Set(),
    documents: new Set(),
    datesByFile: new Map(),
    datesByDocument: new Map(),
  };
  const current = new Map<string, CurrentRevision>();
  try {
    for (const relativePath of await listEventLedgerShardPaths(vaultRoot)) {
      control.checkInterrupt();
      for (const record of await readEventLedgerShardRecords({ vaultRoot, relativePath })) {
        const id = field(record, "id");
        if (typeof id !== "string" || id.trim().length === 0 || hasInvalidEventLifecycle(field(record, "lifecycle"))) {
          const normalized = normalizeOptionalIso(field(record, "occurredAt"));
          for (const rawRef of collectEventRawReferencePaths(record)) {
            refs.files.add(rawRef);
            addEventDate(refs.datesByFile, rawRef, normalized);
          }
          for (const key of evidenceDocuments(record)) {
            refs.documents.add(key);
            addEventDate(refs.datesByDocument, key, normalized);
          }
          continue;
        }
        const held = current.get(id);
        const revision = toCurrentRevision(record);
        if (!held || compareEventRevisionPriority(held, revision) <= 0) current.set(id, revision);
      }
    }
  } catch (error) {
    control.rethrowIfInterrupted(error);
    return null;
  }
  for (const revision of current.values()) {
    if (revision.withdrawnFact) continue;
    for (const rawRef of revision.rawRefs) {
      refs.files.add(rawRef);
      addEventDate(refs.datesByFile, rawRef, revision.normalizedOccurredAt);
    }
    for (const key of revision.documents) {
      refs.documents.add(key);
      addEventDate(refs.datesByDocument, key, revision.normalizedOccurredAt);
    }
  }
  return refs;
}

function readResourceClinicalDate(resource: Record<string, unknown>): string | undefined {
  const effective = "effectiveDateTime" in resource || "effectivePeriod" in resource;
  const effectivePeriod = field(resource, "effectivePeriod");
  const value = effective
    ? (typeof resource.effectiveDateTime === "string" && resource.effectiveDateTime.trim()
      ? resource.effectiveDateTime
      : undefined)
      ?? (typeof field(effectivePeriod, "start") === "string" ? String(field(effectivePeriod, "start")) : undefined)
    : resource.resourceType === "DocumentReference"
      ? resource.date
      : resource.issued;
  return typeof value === "string" && isWritableIsoDateTime(value) ? new Date(value).toISOString() : undefined;
}

async function indexSurvivingParentDates(
  vaultRoot: string,
  batches: ReadonlyMap<string, LoadedBatch>,
  control: PruneControl,
): Promise<Map<string, Set<string>> | null> {
  const datesByResource = new Map<string, Set<string>>();
  for (const batch of batches.values()) {
    for (const file of batch.manifest.resourceFiles) {
      control.checkInterrupt();
      if (file.resourceType !== "DocumentReference" && file.resourceType !== "DiagnosticReport") continue;
      const pagePath = `${batch.directory}/${file.relativePath}`;
      if (batch.retiredFiles?.has(pagePath)) continue;
      let resources: Map<string, Record<string, unknown> | null>;
      try {
        const bytes = await readVaultFileIfPresent(vaultRoot, pagePath, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES);
        if (!bytes || sha256Hex(bytes) !== file.sha256) return null;
        resources = indexClinicalFhirResources(bytes.toString("utf8"));
      } catch (error) {
        control.rethrowIfInterrupted(error);
        return null;
      }
      for (const [resourceKey, resource] of resources.entries()) {
        if (!resource) continue;
        const dt = readResourceClinicalDate(resource);
        if (!dt) continue;
        const key = `${batch.connectionId}\n${resourceKey}`;
        const set = datesByResource.get(key) ?? new Set<string>();
        set.add(dt);
        datesByResource.set(key, set);
      }
    }
  }
  return datesByResource;
}

async function buildLiveTextHolderIndex(
  vaultRoot: string,
  batches: ReadonlyMap<string, LoadedBatch>,
  control: PruneControl,
): Promise<LiveTextHolderIndex | null> {
  const bySha = new Map<string, LiveTextHolder[]>();
  const bySummaryIdentity = new Map<string, LiveTextHolder[]>();
  const push = (map: Map<string, LiveTextHolder[]>, key: string, holder: LiveTextHolder) => {
    const list = map.get(key) ?? [];
    list.push(holder);
    map.set(key, list);
  };
  for (const batch of batches.values()) {
    for (const attachment of batch.manifest.documentAttachments ?? []) {
      control.checkInterrupt();
      if (attachment.status !== "downloaded" || !isClinicalTextMediaType(attachment.mediaType)) continue;
      const rawRef = `${batch.directory}/${attachment.relativePath}`;
      let onDisk: boolean;
      try {
        onDisk = await fileExists(vaultRoot, rawRef);
      } catch (error) {
        control.rethrowIfInterrupted(error);
        return null;
      }
      if (!onDisk) continue;
      const holder: LiveTextHolder = { batch, attachment, rawRef };
      push(bySha, attachment.sha256, holder);
      let storedSha256: string;
      try {
        storedSha256 = await readClinicalStoredDocumentSha256({
          vaultRoot,
          source: {
            rawRef,
            sha256: attachment.sha256,
            byteLength: attachment.byteLength,
            mediaType: attachment.mediaType,
          },
        });
      } catch (error) {
        control.rethrowIfInterrupted(error);
        return null;
      }
      if (storedSha256 !== attachment.sha256) push(bySha, storedSha256, holder);
      push(bySummaryIdentity, summaryIdentityKey(batch.connectionId, attachment), holder);
    }
  }
  return { bySha, bySummaryIdentity };
}

function addCacheKeysForShas(
  liveDirs: Set<string>,
  shas: Iterable<string>,
  mediaType: string,
  dates: Iterable<string | undefined>,
): void {
  for (const sha of shas) {
    for (const dt of dates) {
      liveDirs.add(clinicalExtractionCacheDirectoryKey(sha, mediaType, dt));
    }
  }
}

function appendTextWindowShas(shas: Set<string>, bytes: Uint8Array, mediaType: string): void {
  const extractedText = readClinicalAttachmentText(bytes, mediaType);
  const embeddedMedia = hasClinicalEmbeddedMedia(bytes);
  for (const winSha of clinicalDocumentTextWindowCacheShas({ mediaType, extractedText, embeddedMedia })) {
    shas.add(winSha);
  }
}

async function resolveRetiredTextWindowShas(params: {
  vaultRoot: string;
  batch: LoadedBatch;
  attachment: DownloadedAttachment;
  candidateShas: ReadonlySet<string>;
  getLiveTextHolders: () => Promise<LiveTextHolderIndex | null>;
  control: PruneControl;
  shas: Set<string>;
}): Promise<boolean> {
  const { vaultRoot, batch, attachment, candidateShas, getLiveTextHolders, control, shas } = params;
  const holders = await getLiveTextHolders();
  if (!holders) return false;

  for (const candidateSha of candidateShas) {
    for (const holder of holders.bySha.get(candidateSha) ?? []) {
      control.checkInterrupt();
      try {
        const stored = await readClinicalStoredDocument({
          vaultRoot,
          source: {
            rawRef: holder.rawRef,
            sha256: holder.attachment.sha256,
            byteLength: holder.attachment.byteLength,
            mediaType: holder.attachment.mediaType,
          },
        });
        // A minimized holder's transformation is proven only for its own media type.
        if (stored.receipt && holder.attachment.mediaType !== attachment.mediaType) continue;
        appendTextWindowShas(shas, stored.bytes, attachment.mediaType);
        return true;
      } catch (error) {
        control.rethrowIfInterrupted(error);
        return false;
      }
    }
  }

  const contentDigest = batch.retiredContentDigests?.get(attachment.relativePath);
  if (contentDigest) {
    for (const holder of holders.bySummaryIdentity.get(summaryIdentityKey(batch.connectionId, attachment)) ?? []) {
      control.checkInterrupt();
      try {
        const stored = await readClinicalStoredDocument({
          vaultRoot,
          source: {
            rawRef: holder.rawRef,
            sha256: holder.attachment.sha256,
            byteLength: holder.attachment.byteLength,
            mediaType: holder.attachment.mediaType,
          },
        });
        if (clinicalDocumentContentDigest(stored.bytes, holder.attachment.mediaType) === contentDigest) {
          appendTextWindowShas(shas, stored.bytes, attachment.mediaType);
          return true;
        }
      } catch (error) {
        control.rethrowIfInterrupted(error);
        return false;
      }
    }
  }

  return attachment.byteLength <= MULTIPAGE_TEXT_MIN_BYTES;
}

async function resolveAttachmentParentDates(params: {
  vaultRoot: string;
  batch: LoadedBatch;
  attachment: DownloadedAttachment;
  parentPages: ClinicalParentPages;
  eventDates: ReadonlySet<string> | undefined;
  getSurvivingParentDates: () => Promise<ReadonlyMap<string, Set<string>> | null>;
}): Promise<Array<string | undefined> | null> {
  const { vaultRoot, batch, attachment, parentPages, eventDates, getSurvivingParentDates } = params;
  const parentFile = batch.manifest.resourceFiles.find(
    (file) => file.sha256 === attachment.parentPageSha256 && file.resourceType === attachment.resourceType,
  );
  const parentPagePath = parentFile ? `${batch.directory}/${parentFile.relativePath}` : null;
  if (parentPagePath && !batch.retiredFiles?.has(parentPagePath)) {
    const parent = await readClinicalEnrichmentParentEligibility({
      vaultRoot,
      manifestPath: batch.manifestPath,
      manifest: batch.manifest,
      attachment,
      parentPages,
    });
    return [parent.clinicalOccurredAt];
  }
  if (parentPagePath && batch.retiredFiles?.has(parentPagePath)) {
    const survivingParentDates = await getSurvivingParentDates();
    if (!survivingParentDates) return null;
    const dates = new Set<string | undefined>([undefined]);
    for (const dt of eventDates ?? []) dates.add(dt);
    for (const dt of survivingParentDates.get(`${batch.connectionId}\n${attachment.resourceType}/${attachment.resourceId}`) ?? []) {
      dates.add(dt);
    }
    return [...dates];
  }
  return null;
}

interface AttachmentPinContext {
  vaultRoot: string;
  liveEvents: LiveEventClinicalRefs;
  getSurvivingParentDates: () => Promise<ReadonlyMap<string, Set<string>> | null>;
  getLiveTextHolders: () => Promise<LiveTextHolderIndex | null>;
  seenAttachments: Set<string>;
  liveDirs: Set<string>;
  control: PruneControl;
}

async function pinAttachmentCacheDirs(params: {
  ctx: AttachmentPinContext;
  batch: LoadedBatch;
  attachment: DownloadedAttachment;
  extraShas: readonly string[];
  parentPages: ClinicalParentPages;
  onDisk: boolean;
}): Promise<boolean> {
  const { ctx, batch, attachment, extraShas, parentPages, onDisk } = params;
  const sortedExtra = extraShas.length > 1 ? [...extraShas].sort() : extraShas;
  const dedupeKey = `${batch.manifestPath}\n${attachment.parentPageSha256}\n${attachment.resourceType}\n${attachment.resourceId}\n${attachment.attachmentIndex}\n${onDisk ? "1" : "0"}\n${sortedExtra.join(",")}`;
  if (ctx.seenAttachments.has(dedupeKey)) return true;
  ctx.seenAttachments.add(dedupeKey);

  const rawRef = `${batch.directory}/${attachment.relativePath}`;
  const parentFile = batch.manifest.resourceFiles.find(
    (file) => file.sha256 === attachment.parentPageSha256 && file.resourceType === attachment.resourceType,
  );
  const docKey = parentFile
    ? documentKey(`${batch.directory}/${parentFile.relativePath}`, `${attachment.resourceType}/${attachment.resourceId}`)
    : null;
  const eventDates = new Set<string>([
    ...(ctx.liveEvents.datesByFile.get(rawRef) ?? []),
    ...(docKey ? (ctx.liveEvents.datesByDocument.get(docKey) ?? []) : []),
  ]);

  let dates: Array<string | undefined> | null;
  try {
    dates = await resolveAttachmentParentDates({
      vaultRoot: ctx.vaultRoot,
      batch,
      attachment,
      parentPages,
      eventDates,
      getSurvivingParentDates: ctx.getSurvivingParentDates,
    });
  } catch (error) {
    ctx.control.rethrowIfInterrupted(error);
    return false;
  }
  if (!dates) return false;

  const shas = new Set<string>([attachment.sha256, ...sortedExtra]);
  const source = {
    rawRef,
    sha256: attachment.sha256,
    byteLength: attachment.byteLength,
    mediaType: attachment.mediaType,
  };
  const isText = isClinicalTextMediaType(attachment.mediaType);
  if (onDisk && isText) {
    try {
      const stored = await readClinicalStoredDocument({ vaultRoot: ctx.vaultRoot, source });
      shas.add(stored.sha256);
      appendTextWindowShas(shas, stored.bytes, attachment.mediaType);
    } catch (error) {
      ctx.control.rethrowIfInterrupted(error);
      return false;
    }
  } else {
    let storedSha256: string;
    try {
      storedSha256 = await readClinicalStoredDocumentSha256({ vaultRoot: ctx.vaultRoot, source });
    } catch (error) {
      ctx.control.rethrowIfInterrupted(error);
      return false;
    }
    shas.add(storedSha256);
    if (!onDisk && isText) {
      const candidateShas = new Set<string>([attachment.sha256, storedSha256, ...sortedExtra]);
      const windowsOk = await resolveRetiredTextWindowShas({
        vaultRoot: ctx.vaultRoot,
        batch,
        attachment,
        candidateShas,
        getLiveTextHolders: ctx.getLiveTextHolders,
        control: ctx.control,
        shas,
      });
      if (!windowsOk) return false;
    }
  }

  addCacheKeysForShas(ctx.liveDirs, shas, attachment.mediaType, dates);
  return true;
}

async function pinOneKeptJobCacheDirs(
  ctx: AttachmentPinContext,
  batch: LoadedBatch,
  job: ClinicalEnrichmentJobRecord,
  parentPages: ClinicalParentPages,
  structuredPages: ClinicalStructuredPages,
): Promise<boolean> {
  if (batch.manifestSha256 !== job.root.sha256) return false;
  const keptByIndex = new Map<number, Set<string>>();
  for (const kept of job.keptAttachments ?? []) {
    if (!kept.sha256) continue;
    const set = keptByIndex.get(kept.attachmentIndex) ?? new Set<string>();
    set.add(kept.sha256);
    keptByIndex.set(kept.attachmentIndex, set);
  }
  const attachments = batch.manifest.documentAttachments ?? [];
  for (const [index, attachment] of attachments.entries()) {
    ctx.control.checkInterrupt();
    if (attachment.status !== "downloaded") continue;
    const rawRef = `${batch.directory}/${attachment.relativePath}`;
    let onDisk: boolean;
    try {
      onDisk = await fileExists(ctx.vaultRoot, rawRef);
    } catch (error) {
      ctx.control.rethrowIfInterrupted(error);
      return false;
    }
    const extraShas = [...(keptByIndex.get(index) ?? [])];
    const ok = await pinAttachmentCacheDirs({ ctx, batch, attachment, extraShas, parentPages, onDisk });
    if (!ok) return false;
  }
  for (const source of job.structuredSources ?? []) {
    if (!await pinStructuredSourceCacheDir(ctx, batch, source, structuredPages)) return false;
  }
  return true;
}

async function pinStructuredSourceCacheDir(
  ctx: AttachmentPinContext,
  batch: LoadedBatch,
  source: NonNullable<ClinicalEnrichmentJobRecord["structuredSources"]>[number],
  structuredPages: ClinicalStructuredPages,
): Promise<boolean> {
  ctx.control.checkInterrupt();
  let file;
  try {
    file = await readClinicalStructuredSourceFile({
      vaultRoot: ctx.vaultRoot,
      manifestPath: batch.manifestPath,
      manifest: batch.manifest,
      source,
      pages: structuredPages,
    });
  } catch (error) {
    ctx.control.rethrowIfInterrupted(error);
    return false;
  }
  ctx.liveDirs.add(clinicalExtractionCacheDirectoryKey(source.sha256, file.mediaType, file.clinicalOccurredAt));
  // Only an attested retrieval-dated Epic smoking-status observation can bind to an earlier parent's cache key.
  if (file.retrievalDated && file.comparison?.epicSmokingPeriodEnd) {
    ctx.control.checkDeadline(false);
    try {
      const active = await readActiveClinicalSourceRevision({
        vaultRoot: ctx.vaultRoot,
        manifest: batch.manifest,
        source,
        ref: file.ref,
        comparison: file.comparison,
        retrievalDated: file.retrievalDated,
      });
      if (active?.canonicalSourceSha256) {
        ctx.liveDirs.add(clinicalExtractionCacheDirectoryKey(active.canonicalSourceSha256, file.mediaType, file.clinicalOccurredAt));
      }
    } catch (error) {
      ctx.control.rethrowIfInterrupted(error);
      return false;
    }
  }
  return true;
}

async function pinKeptJobsCacheDirs(
  ctx: AttachmentPinContext,
  keptJobs: readonly ClinicalEnrichmentJobRecord[],
  batches: ReadonlyMap<string, LoadedBatch>,
): Promise<boolean> {
  const jobsByManifest = new Map<string, ClinicalEnrichmentJobRecord[]>();
  for (const job of keptJobs) {
    const list = jobsByManifest.get(job.root.manifestPath) ?? [];
    list.push(job);
    jobsByManifest.set(job.root.manifestPath, list);
  }
  for (const [manifestPath, jobs] of jobsByManifest.entries()) {
    ctx.control.checkInterrupt();
    const batch = batches.get(manifestPath) ?? await loadClinicalBatch(ctx.vaultRoot, manifestPath);
    if (!batch) return false;
    // Scope parsed page caches per batch so memory stays bounded across large vaults.
    const parentPages: ClinicalParentPages = new Map();
    const structuredPages: ClinicalStructuredPages = new Map();
    for (const job of jobs) {
      ctx.control.checkInterrupt();
      if (!await pinOneKeptJobCacheDirs(ctx, batch, job, parentPages, structuredPages)) return false;
    }
  }
  return true;
}

async function pinLiveAndEventCitedAttachments(
  ctx: AttachmentPinContext,
  batches: ReadonlyMap<string, LoadedBatch>,
): Promise<boolean> {
  for (const batch of batches.values()) {
    const parentPages: ClinicalParentPages = new Map();
    for (const attachment of batch.manifest.documentAttachments ?? []) {
      ctx.control.checkInterrupt();
      if (attachment.status !== "downloaded") continue;
      const rawRef = `${batch.directory}/${attachment.relativePath}`;
      let onDisk: boolean;
      try {
        onDisk = await fileExists(ctx.vaultRoot, rawRef);
      } catch (error) {
        ctx.control.rethrowIfInterrupted(error);
        return false;
      }
      if (!onDisk && !batch.retiredFiles?.has(rawRef)) return false;
      const parentFile = batch.manifest.resourceFiles.find(
        (file) => file.sha256 === attachment.parentPageSha256 && file.resourceType === attachment.resourceType,
      );
      const docKey = parentFile
        ? documentKey(`${batch.directory}/${parentFile.relativePath}`, `${attachment.resourceType}/${attachment.resourceId}`)
        : null;
      const citedByLiveEvent = ctx.liveEvents.files.has(rawRef) || (docKey !== null && ctx.liveEvents.documents.has(docKey));
      if (!onDisk && !citedByLiveEvent) continue;
      const ok = await pinAttachmentCacheDirs({ ctx, batch, attachment, extraShas: [], parentPages, onDisk });
      if (!ok) return false;
    }
  }
  return true;
}

async function removeCacheDirectorySafely(
  directoryPath: string,
  control: PruneControl,
): Promise<{ files: number; bytes: number }> {
  const dirInfo = await lstat(directoryPath);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new Error("Refusing to remove non-directory or symlinked clinical cache path.");
  }
  let files = 0;
  let bytes = 0;
  for await (const entry of await opendir(directoryPath)) {
    control.checkInterrupt();
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const nested = await removeCacheDirectorySafely(entryPath, control);
      files += nested.files;
      bytes += nested.bytes;
    } else {
      const info = await lstat(entryPath);
      await rm(entryPath, { force: true });
      files += 1;
      bytes += info.size;
    }
  }
  control.checkInterrupt();
  await rmdir(directoryPath);
  return { files, bytes };
}

async function pruneDeadExtractionCacheDirs(
  vaultRoot: string,
  keptJobs: readonly ClinicalEnrichmentJobRecord[],
  batches: ReadonlyMap<string, LoadedBatch>,
  unreadableManifest: boolean,
  control: PruneControl,
  result: ClinicalRuntimePruneResult,
): Promise<boolean> {
  const resolvedCache = await resolveRuntimeSubdir(vaultRoot, "enrichment", CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY);
  if (resolvedCache.kind === "unreadable") return false;
  if (unreadableManifest) return false;
  if (resolvedCache.kind === "missing") return true;

  const candidateNames: string[] = [];
  for await (const entry of await opendir(resolvedCache.absolutePath)) {
    control.checkInterrupt();
    if (!DIGEST_PATTERN.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    candidateNames.push(entry.name);
  }
  if (candidateNames.length === 0) return true;
  control.checkDeadline(result.prunedEnrichmentJobs > 0 || result.prunedRepeatEvidenceEntries > 0);

  const liveEvents = await collectLiveEventClinicalRefs(vaultRoot, control);
  if (!liveEvents) return false;

  const liveDirs = new Set<string>();
  const seenAttachments = new Set<string>();
  let survivingParentDatesCache: ReadonlyMap<string, Set<string>> | null | undefined;
  const getSurvivingParentDates = async (): Promise<ReadonlyMap<string, Set<string>> | null> => {
    if (survivingParentDatesCache === undefined) {
      survivingParentDatesCache = await indexSurvivingParentDates(vaultRoot, batches, control);
    }
    return survivingParentDatesCache;
  };
  let liveTextHoldersCache: LiveTextHolderIndex | null | undefined;
  const getLiveTextHolders = async (): Promise<LiveTextHolderIndex | null> => {
    if (liveTextHoldersCache === undefined) {
      liveTextHoldersCache = await buildLiveTextHolderIndex(vaultRoot, batches, control);
    }
    return liveTextHoldersCache;
  };

  const ctx: AttachmentPinContext = {
    vaultRoot,
    liveEvents,
    getSurvivingParentDates,
    getLiveTextHolders,
    seenAttachments,
    liveDirs,
    control,
  };

  if (!await pinKeptJobsCacheDirs(ctx, keptJobs, batches)) return false;
  if (!await pinLiveAndEventCitedAttachments(ctx, batches)) return false;

  for (const name of candidateNames) {
    control.checkDeadline(
      result.prunedExtractionCacheDirs > 0
      || result.prunedEnrichmentJobs > 0
      || result.prunedRepeatEvidenceEntries > 0,
    );
    if (liveDirs.has(name)) continue;
    const removed = await removeCacheDirectorySafely(path.join(resolvedCache.absolutePath, name), control);
    result.prunedExtractionCacheDirs += 1;
    result.prunedExtractionCacheFiles += removed.files;
    result.prunedBytes += removed.bytes;
  }
  return true;
}

/**
 * Prunes dead clinical runtime artifacts under `.runtime/operations/clinical-records/`:
 * 1. Dead dated `bounded-window` entries in `repeat-evidence/`.
 * 2. Terminal enrichment job files whose root batch has a valid `retired.json` and is
 *    referenced by neither `pending.json`, pending mailbox wakes, nor surviving `repeat-evidence/`.
 * 3. Unreachable `extraction-v4` cache subdirectories once enrichment is quiescent.
 *
 * Caller must hold `withClinicalDuplicateCleanupLocks`. Fails closed on any unreadable
 * runtime file, symlink, manifest, or event ledger so live proof and extraction caches stay intact.
 */
export async function pruneClinicalDuplicateCleanupRuntime(
  input: PruneClinicalDuplicateCleanupRuntimeInput,
): Promise<ClinicalRuntimePruneResult> {
  const control = createPruneControl(input);
  control.checkInterrupt();
  const result = emptyResult();

  const liveRepeat = await pruneBoundedWindowRepeatEvidence(input.vaultRoot, control, result);
  if (!liveRepeat) {
    result.unreadableRuntimeState = true;
    return result;
  }

  const loadedEnrichment = await loadEnrichmentState(input.vaultRoot, control);
  if (loadedEnrichment === "missing") return result;
  if (loadedEnrichment === "unreadable") {
    result.unreadableRuntimeState = true;
    return result;
  }

  const { batches, unreadableManifest } = await loadAllClinicalBatches(input.vaultRoot, control);
  const jobPrune = await pruneRetiredEnrichmentJobs(
    loadedEnrichment,
    liveRepeat,
    input.pinnedEnrichmentJobIds,
    batches,
    control,
    result,
  );
  if (jobPrune === "active") {
    result.skippedDueToActiveEnrichment = true;
    return result;
  }

  const cacheOk = await pruneDeadExtractionCacheDirs(
    input.vaultRoot,
    jobPrune.keptJobs,
    batches,
    unreadableManifest,
    control,
    result,
  );
  if (!cacheOk) result.unreadableRuntimeState = true;
  return result;
}
