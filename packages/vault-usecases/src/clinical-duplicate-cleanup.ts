import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  CLINICAL_DOCUMENT_MAX_BYTES,
  CLINICAL_RAW_MANIFEST_MAX_BYTES,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  CLINICAL_RAW_RETIREMENT_FILENAME,
  clinicalFhirManifestPathSchema,
  clinicalRawManifestSchema,
  clinicalRawPathSchema,
  clinicalRawRetirementSchema,
  indexClinicalResourcesForComparison,
  isEligibleEpicSmokingPeriodEndProgression,
  type ClinicalComparisonOptions,
  type ClinicalRawManifest,
  type ClinicalRawRetirement,
} from "@murphai/clinical-records";
import {
  collectEventRawReferencePaths, compareEventRevisionPriority, hasInvalidEventLifecycle, isDeletedEventLifecycle, type EventRevisionPriorityFields,
} from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import {
  applyCanonicalWriteBatch,
  listClinicalReceiptRawReferences,
  listEventLedgerShardPaths,
  readEventLedgerShardRecords,
  resolveVaultPathOnDisk,
  safeStatAndHashVaultFile,
  withCanonicalResourceLocks,
  withCanonicalWriteLock,
} from "@murphai/core";
import { clinicalDocumentContentDigest, isRerenderedClinicalDocument } from "./clinical-document-content.ts";
import { isBoundedWindowRepeatBatch } from "./clinical-repeat-evidence.ts";
import {
  ClinicalDuplicateCleanupYieldedError,
  pruneClinicalDuplicateCleanupRuntime,
  type ClinicalRuntimePruneResult,
  type PruneClinicalDuplicateCleanupRuntimeInput,
} from "./clinical-runtime-prune.ts";

export {
  ClinicalDuplicateCleanupYieldedError,
  pruneClinicalDuplicateCleanupRuntime,
  type ClinicalRuntimePruneResult,
  type PruneClinicalDuplicateCleanupRuntimeInput,
};

/**
 * Retirement of duplicate clinical raw files, one file at a time.
 *
 * A daily sync that cannot prove a page unchanged stores it again. Each sync also
 * writes a few ledger revisions whose evidence names that day's files, so no whole
 * run can go. Most files in a run are named by nothing, and the same content is kept
 * in a later copy. Those files are retired: deleted, with a `retired.json` beside the
 * batch manifest recording which listed files were removed on purpose. A later
 * pass may retire more of the same batch: it replaces that record, guarded by its
 * exact bytes, with one listing every retired file. Each connection's latest
 * retrieval is kept whole, so the newest copy always stays.
 * A rendered summary or note is held by a kept copy that says the same: its
 * renderer stamps each download, so no two copies share bytes. An Epic summary is
 * also held by a newer kept version of the same document: Epic renders every
 * summary again with the chart as it is now, so only the newest version is kept.
 * A document copy a live record or fact names can also retire once a kept copy
 * holds the same content; for rendered documents, `retired.json` records its
 * content digest so later syncs still prove an unchanged re-render without keeping
 * the older copy. Dated `bounded-window` repeat locators never match a later run,
 * so they do not pin older batches.
 */

// The name predates the standing pass. Runtimes before it skip whenever this file exists.
export const CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAME = "clinical-raw-retirement.v1.json";
export const CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME = "clinical-raw-retirement.dry-run.v1.json";
export const CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_FILENAME = "clinical-raw-retirement.attempt.v1.json";
/** Markers of the earlier whole-run pass (#5700); the new pass removes them. */
export const LEGACY_CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAMES = [
  "duplicate-raw-cleanup.v1.json",
  "duplicate-raw-cleanup.dry-run.v1.json",
  "duplicate-raw-cleanup.attempt.v1.json",
] as const;

/** Files retired per Core commit; keeps each audited write receipt small. */
const MAX_FILES_PER_COMMIT = 400;

/** Why a manifest-listed file in a target batch stays. */
export type ClinicalRawKeepReason =
  | "event_ref"
  | "receipt_ref"
  | "pinned_dir"
  | "sidecar"
  | "unproven_page"
  | "unproven_attachment"
  | "unreadable";

export interface RetirableClinicalFile {
  /** Vault-relative path. */
  relativePath: string;
  sha256: string;
  byteLength: number;
  /** For a document, the pages and resources that list it, so the recheck sees a record that now names one. */
  documents?: string[];
  /** Content digest of a retired rendered document, recorded in `retired.json` for later sync comparisons. */
  contentDigest?: string;
  /** Same-content attachment whose event pin is safe to ignore during the locked recheck. */
  allowEventRef?: boolean;
}

export interface RetirableClinicalBatch {
  directory: string;
  manifestSha256: string;
  files: RetirableClinicalFile[];
  /** The batch's retirement record from an earlier pass, which this commit replaces with one listing both. */
  retirement?: ExistingRetirement;
}

/** A batch's retirement record as read: its exact bytes, which guard its replacement, and its manifest-relative files. */
export interface ExistingRetirement {
  sha256: string;
  byteLength: number;
  files: string[];
  contentDigests?: Record<string, string>;
}

export interface ClinicalRawRetirementClassification {
  /** The batches this classification saw; see `readClinicalRawBatchSetSha256`. */
  batchSetSha256: string;
  /** Pin state could not be read; nothing is retirable. */
  unreadablePins: boolean;
  targetBatchCount: number;
  retirableBatches: RetirableClinicalBatch[];
  retirableFileCount: number;
  retirableByteCount: number;
  keptFileCounts: Partial<Record<ClinicalRawKeepReason, number>>;
}

type InterruptCheck = () => void;

interface Pins {
  eventFiles: Set<string>;
  /** Each live record's evidence page and resource, as `documentKey` writes them. */
  liveDocuments: Set<string>;
  receiptFiles: Set<string>;
  dirs: Set<string>;
  unreadable: boolean;
}

interface ListedFile {
  relativePath: string;
  sha256: string;
  byteLength?: number;
  kind: "page" | "attachment";
  /** The pages and resources that list this document, as `documentKey` writes them. */
  documents?: string[];
  /** A rendered summary or note: another copy of the same document with the same content digest also holds it. */
  rendered?: { resourceId: string; mediaType: string };
  /** Media type used to compute a retired rendered document's content digest; "conflict" if shared across differing types. */
  digestMediaType?: string | "conflict";
  /** A rendered Epic summary's document identity: a newer kept version of it also holds it. */
  summary?: string;
}

interface RetiredAttachment {
  file: ListedFile;
  contentDigest?: string;
}

interface RawBatch {
  directory: string;
  manifestSha256: string;
  sourceSystem: ClinicalRawManifest["sourceSystem"];
  fetchedAt: string;
  fetchedAtMs: number;
  /** Null before any retirement; "unreadable" for a record that does not match this manifest. */
  retirement: ExistingRetirement | "unreadable" | null;
  /** The listed files still present by the batch's retirement record. */
  files: ListedFile[];
  /** Already-retired attachments of this batch, so live pins on them still protect a surviving copy. */
  retiredAttachments: RetiredAttachment[];
}

interface LiveRetiredContent {
  sha256s: Set<string>;
  renderedKeys: Set<string>;
  /** Summary identities whose live-cited retired copy has no recorded content digest (fail closed). */
  unreadableSummaries: Set<string>;
}

interface PageResourceComparison {
  exactDigest: string;
  epicSmoking?: {
    templateDigest: string;
    endMs: number;
    fetchedAtMs: number;
  };
}

interface HolderIndex {
  resourceDigests: Set<string>;
  epicSmokingTemplates: Map<string, Array<{ endMs: number; fetchedAtMs: number }>>;
  attachmentPaths: Map<string, string[]>;
  renderedKeys: Set<string>;
  /** Each summary document's newest kept, readable version, by its batch's fetch time. */
  newestSummaries: Map<string, number>;
}

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const APPLE_CONNECTION_PATTERN = /^apple-health-[a-f0-9]{64}$/u;
const ACTIVE_ENRICHMENT_STATUSES = new Set(["pending", "prepared"]);

const repeatEvidenceFileSchema = z.object({
  pages: z.array(z.object({
    manifestPath: clinicalFhirManifestPathSchema,
    sha256: z.string().regex(DIGEST_PATTERN).optional(),
  }).passthrough().nullable()),
}).passthrough();

const enrichmentPendingSchema = z.object({
  pending: z.array(z.string().regex(DIGEST_PATTERN)),
}).passthrough();

const enrichmentJobSummarySchema = z.object({
  jobId: z.string().regex(DIGEST_PATTERN),
  status: z.string(),
  root: z.object({ manifestPath: clinicalRawPathSchema }).passthrough(),
}).passthrough();

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function createInterruptCheck(signal?: AbortSignal | null, shouldYield?: () => boolean): InterruptCheck {
  return () => {
    signal?.throwIfAborted();
    if (shouldYield?.()) throw new ClinicalDuplicateCleanupYieldedError();
  };
}

function batchDirectoryOf(relativePath: string): string | null {
  const directory = relativePath.split("/").slice(0, 5).join("/");
  return clinicalFhirManifestPathSchema.safeParse(`${directory}/manifest.json`).success ? directory : null;
}

/** A page and the resource it lists a document for, as a record's evidence names them. */
const documentKey = (pagePath: string, sourceLabel: string) => JSON.stringify([pagePath, sourceLabel]);

function increment(counts: Partial<Record<ClinicalRawKeepReason, number>>, reason: ClinicalRawKeepReason): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

async function readBoundedVaultFile(vaultRoot: string, relativePath: string, maxBytes: number): Promise<Buffer | null> {
  try {
    const resolved = await resolveVaultPathOnDisk(vaultRoot, relativePath);
    const info = await lstat(resolved.absolutePath);
    if (!info.isFile() || info.size > maxBytes) return null;
    const bytes = await readFile(resolved.absolutePath);
    return bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
}

async function vaultFileExists(vaultRoot: string, relativePath: string): Promise<boolean> {
  try {
    await lstat((await resolveVaultPathOnDisk(vaultRoot, relativePath)).absolutePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Pins: anything that names a raw file keeps it.

/**
 * Each record's current revision names the raw files its readers use. That
 * includes a deleted source record: the import's keep proof and its historical
 * parser holds read the page it cites. An earlier revision, or a withdrawn fact
 * (a deleted record with a facet), names files no reader opens again; Core
 * accepts such a file as absent once its batch's retirement record lists it. A
 * record whose id or lifecycle cannot be read keeps every file its lines name.
 */
async function collectEventPins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  const current = new Map<string, CurrentRevision>();
  for (const relativePath of await listEventLedgerShardPaths(vaultRoot)) {
    checkInterrupt();
    for (const record of await readEventLedgerShardRecords({ vaultRoot, relativePath })) {
      const id = field(record, "id");
      if (typeof id !== "string" || hasInvalidEventLifecycle(field(record, "lifecycle"))) {
        for (const referencedPath of collectEventRawReferencePaths(record)) pins.eventFiles.add(referencedPath);
        continue;
      }
      const held = current.get(id);
      const revision = currentRevision(record);
      if (!held || compareEventRevisionPriority(held, revision) <= 0) current.set(id, revision);
    }
  }
  for (const revision of current.values()) {
    if (revision.withdrawnFact) continue;
    for (const referencedPath of revision.rawRefs) pins.eventFiles.add(referencedPath);
    for (const key of revision.documents) pins.liveDocuments.add(key);
  }
}

/** What a revision's priority and pins need, so the scan holds no whole records. */
type CurrentRevision = EventRevisionPriorityFields & { withdrawnFact: boolean; rawRefs: string[]; documents: string[] };

function currentRevision(record: Record<string, unknown>): CurrentRevision {
  const time = (key: string) => {
    const value = record[key];
    return typeof value === "string" ? value : null;
  };
  const facet = field(record.externalRef, "facet");
  return {
    lifecycle: record.lifecycle, occurredAt: time("occurredAt"), recordedAt: time("recordedAt"),
    withdrawnFact: isDeletedEventLifecycle(record.lifecycle) && typeof facet === "string" && facet.length > 0,
    rawRefs: collectEventRawReferencePaths(record), documents: evidenceDocuments(record),
  };
}

const field = (value: unknown, key: string): unknown => typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/** The page and resource each evidence item names, as `documentKey` writes them. */
function evidenceDocuments(record: Record<string, unknown>): string[] {
  const evidence = record.evidence;
  return (Array.isArray(evidence) ? evidence : []).flatMap((item: unknown) => {
    const [rawRef, sourceLabel] = [field(item, "rawRef"), field(item, "sourceLabel")];
    return typeof rawRef === "string" && typeof sourceLabel === "string" && sourceLabel.includes("/") ? [documentKey(rawRef, sourceLabel)] : [];
  });
}

async function collectReceiptPins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  checkInterrupt();
  for (const receiptPath of await listClinicalReceiptRawReferences(vaultRoot)) pins.receiptFiles.add(receiptPath);
}

async function readRuntimeJsonFiles(
  vaultRoot: string,
  subdir: "repeat-evidence" | "enrichment",
  checkInterrupt: InterruptCheck,
): Promise<Map<string, unknown>> {
  const files = new Map<string, unknown>();
  const vaultRootReal = await realpath(vaultRoot);
  const resolved = await resolveVaultPathOnDisk(
    vaultRoot,
    path.posix.join(".runtime/operations/clinical-records", subdir),
  );
  let dirHandle;
  try {
    dirHandle = await open(resolved.absolutePath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissingFileError(error)) return files;
    throw error;
  }
  try {
    const dirInfo = await dirHandle.stat();
    if (!dirInfo.isDirectory()) {
      throw new Error(`Clinical runtime ${subdir} path is not a directory.`);
    }
    const dirReal = await realpath(resolved.absolutePath);
    if (!dirReal.startsWith(`${vaultRootReal}${path.sep}`)) {
      throw new Error(`Clinical runtime ${subdir} escapes vault root.`);
    }
    const entries = await readdir(dirReal, { withFileTypes: true });
    for (const entry of entries) {
      checkInterrupt();
      if (!entry.name.endsWith(".json")) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error(`Clinical runtime ${subdir} entry is not a regular file.`);
      }
      const currentDir = await lstat(dirReal);
      if (currentDir.dev !== dirInfo.dev || currentDir.ino !== dirInfo.ino) {
        throw new Error(`Clinical runtime ${subdir} directory changed during pin scan.`);
      }
      const filePath = path.join(dirReal, entry.name);
      const fileHandle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await fileHandle.stat();
        if (!info.isFile()) {
          throw new Error(`Clinical runtime ${subdir} entry is not a regular file.`);
        }
        files.set(entry.name, JSON.parse(await fileHandle.readFile("utf8")));
      } finally {
        await fileHandle.close();
      }
    }
  } finally {
    await dirHandle.close();
  }
  return files;
}

/** The #5685 repeat locator reads whole batches it names; keep non-windowed ones whole. */
async function collectRepeatEvidencePins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  for (const value of (await readRuntimeJsonFiles(vaultRoot, "repeat-evidence", checkInterrupt)).values()) {
    for (const page of repeatEvidenceFileSchema.parse(value).pages) {
      if (!page) continue;
      const directoryOfPage = batchDirectoryOf(page.manifestPath);
      if (!directoryOfPage || await isBoundedWindowRepeatBatch(vaultRoot, page.manifestPath, page.sha256)) continue;
      pins.dirs.add(directoryOfPage);
    }
  }
}

/**
 * Pending, prepared, and mailbox-pinned enrichment jobs still read their root
 * batch's pages and attachments by index; keep those batches whole. Terminal
 * jobs read only their own job file, except `terminalClinicalEnrichmentCovers`,
 * which runs for repeat-evidence batches (pinned above) and treats any read
 * failure as "publish".
 */
async function collectEnrichmentPins(
  vaultRoot: string,
  pins: Pins,
  checkInterrupt: InterruptCheck,
  pinnedEnrichmentJobIds?: ReadonlySet<string>,
): Promise<void> {
  const files = await readRuntimeJsonFiles(vaultRoot, "enrichment", checkInterrupt);
  const pending = new Set(files.has("pending.json") ? enrichmentPendingSchema.parse(files.get("pending.json")).pending : []);
  const unresolvedPinned = new Set(pinnedEnrichmentJobIds ?? []);
  for (const [name, value] of files) {
    if (name === "pending.json") continue;
    const job = enrichmentJobSummarySchema.parse(value);
    if (!ACTIVE_ENRICHMENT_STATUSES.has(job.status)
      && !pending.has(job.jobId)
      && !unresolvedPinned.has(job.jobId)) continue;
    const root = batchDirectoryOf(job.root.manifestPath);
    if (!root) throw new Error("Clinical enrichment job root is not a clinical raw batch.");
    pins.dirs.add(root);
    pending.delete(job.jobId);
    unresolvedPinned.delete(job.jobId);
  }
  // An index or mailbox entry without its job file leaves the root unknown.
  if (pending.size > 0 || unresolvedPinned.size > 0) pins.unreadable = true;
}

async function collectPins(
  vaultRoot: string,
  checkInterrupt: InterruptCheck,
  pinnedEnrichmentJobIds?: ReadonlySet<string>,
): Promise<Pins> {
  const pins: Pins = { eventFiles: new Set(), liveDocuments: new Set(), receiptFiles: new Set(), dirs: new Set(), unreadable: false };
  try {
    await collectEventPins(vaultRoot, pins, checkInterrupt);
    await collectReceiptPins(vaultRoot, pins, checkInterrupt);
    await collectRepeatEvidencePins(vaultRoot, pins, checkInterrupt);
    await collectEnrichmentPins(vaultRoot, pins, checkInterrupt, pinnedEnrichmentJobIds);
  } catch (error) {
    if (error instanceof ClinicalDuplicateCleanupYieldedError) throw error;
    // A runtime abort propagates; any other read failure fails closed.
    checkInterrupt();
    pins.unreadable = true;
  }
  return pins;
}

// ---------------------------------------------------------------------------
// Raw batches.

/**
 * Each manifest-listed file once. Documents with identical bytes share one
 * attachment path; a path listed with two digests makes the batch untouchable.
 */
function listedFiles(directory: string, manifest: ClinicalRawManifest): ListedFile[] | null {
  const listed: ListedFile[] = manifest.resourceFiles.map((file) => ({
    relativePath: `${directory}/${file.relativePath}`,
    sha256: file.sha256,
    kind: "page",
  }));
  for (const attachment of manifest.documentAttachments ?? []) {
    if (attachment.status === "downloaded") listed.push(listedAttachment(directory, manifest, attachment));
  }
  const byPath = new Map<string, ListedFile>();
  for (const file of listed) {
    const existing = byPath.get(file.relativePath);
    if (existing && existing.sha256 !== file.sha256) return null;
    if (existing) mergeListing(existing, file);
    byPath.set(file.relativePath, existing ?? file);
  }
  return [...byPath.values()];
}

/** A file two documents share is rendered, or a summary version, only when both are the same document. */
function mergeListing(existing: ListedFile, file: ListedFile): void {
  existing.documents = [...existing.documents ?? [], ...file.documents ?? []];
  if (existing.rendered?.resourceId !== file.rendered?.resourceId) delete existing.rendered;
  if (existing.digestMediaType !== file.digestMediaType) existing.digestMediaType = "conflict";
  if (existing.summary !== file.summary) delete existing.summary;
}

type DownloadedRawAttachment = Extract<NonNullable<ClinicalRawManifest["documentAttachments"]>[number], { status: "downloaded" }>;

/** A downloaded document, the document key of the page that lists it, and whether that page's query renders it again. */
function listedAttachment(directory: string, manifest: ClinicalRawManifest, attachment: DownloadedRawAttachment): ListedFile {
  const page = manifest.resourceFiles.find((file) => file.sha256 === attachment.parentPageSha256 && file.resourceType === attachment.resourceType);
  const scope = page !== undefined && "queryScopeId" in page ? page.queryScopeId : undefined;
  const rendered = isRerenderedClinicalDocument(scope, attachment.mediaType);
  const { resourceType, resourceId, attachmentIndex, mediaType } = attachment;
  return {
    relativePath: `${directory}/${attachment.relativePath}`,
    sha256: attachment.sha256,
    byteLength: attachment.byteLength,
    kind: "attachment",
    documents: page ? [documentKey(`${directory}/${page.relativePath}`, `${resourceType}/${resourceId}`)] : [],
    ...(rendered ? { rendered: { resourceId, mediaType }, digestMediaType: mediaType } : {}),
    ...(rendered && scope === "document-references-summaries"
      ? { summary: JSON.stringify([resourceType, resourceId, attachmentIndex, mediaType]) } : {}),
  };
}

async function readRawBatch(vaultRoot: string, directory: string): Promise<RawBatch | null> {
  const bytes = await readBoundedVaultFile(vaultRoot, `${directory}/manifest.json`, CLINICAL_RAW_MANIFEST_MAX_BYTES);
  if (!bytes) return null;
  let manifest: ClinicalRawManifest;
  try {
    manifest = clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return null;
  }
  if (`raw/clinical/fhir/${manifest.connectionId}/${manifest.retrievalJobId}` !== directory) return null;
  const files = listedFiles(directory, manifest);
  if (!files) return null;
  const manifestSha256 = sha256Hex(bytes);
  const retirement = await readExistingRetirement(vaultRoot, directory, manifestSha256, files);
  const retired = new Set(retirement && retirement !== "unreadable" ? retirement.files.map((file) => `${directory}/${file}`) : []);
  const retiredDigests = retirement && retirement !== "unreadable" ? retirement.contentDigests : undefined;
  const retiredAttachments = files.flatMap((file) => {
    if (file.kind !== "attachment" || !retired.has(file.relativePath)) return [];
    const manifestRel = file.relativePath.slice(directory.length + 1);
    const contentDigest = retiredDigests && Object.hasOwn(retiredDigests, manifestRel) ? retiredDigests[manifestRel] : undefined;
    return [{ file, ...(contentDigest ? { contentDigest } : {}) }];
  });
  return {
    directory,
    manifestSha256,
    sourceSystem: manifest.sourceSystem,
    fetchedAt: manifest.fetchedAt,
    fetchedAtMs: Date.parse(manifest.fetchedAt),
    retirement,
    files: files.filter((file) => !retired.has(file.relativePath)),
    retiredAttachments,
  };
}

const RETIREMENT_RECORD_MAX_BYTES = 1024 * 1024;

/** The batch's retirement record, read as Core validates it: bound to this manifest and listing only its files. */
async function readExistingRetirement(vaultRoot: string, directory: string, manifestSha256: string, files: readonly ListedFile[]) {
  const relativePath = `${directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`;
  if (!await vaultFileExists(vaultRoot, relativePath)) return null;
  const bytes = await readBoundedVaultFile(vaultRoot, relativePath, RETIREMENT_RECORD_MAX_BYTES);
  let record: ClinicalRawRetirement;
  try {
    record = clinicalRawRetirementSchema.parse(JSON.parse(bytes?.toString("utf8") ?? ""));
  } catch {
    return "unreadable";
  }
  const listed = new Set(files.map((file) => file.relativePath));
  const attachments = new Set(files.filter((file) => file.kind === "attachment").map((file) => file.relativePath));
  const digestKeys = Object.keys(record.contentDigests ?? {});
  return record.manifestSha256 === manifestSha256 && new Set(record.files).size === record.files.length
    && record.files.every((file) => listed.has(`${directory}/${file}`))
    && digestKeys.every((file) => attachments.has(`${directory}/${file}`))
    ? { sha256: sha256Hex(bytes!), byteLength: bytes!.length, files: record.files,
      ...(record.contentDigests ? { contentDigests: record.contentDigests } : {}) }
    : "unreadable";
}

async function listSubdirectories(absolutePath: string): Promise<string[]> {
  try {
    return (await readdir(absolutePath, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
}

/**
 * Every non-Apple clinical batch directory that has a manifest, vault-relative and
 * grouped by connection, in order. A directory whose manifest has not landed is
 * left out, so its manifest landing changes the set.
 */
async function listClinicalRawBatchDirectories(vaultRoot: string, checkInterrupt: InterruptCheck): Promise<Map<string, string[]>> {
  const root = await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir");
  const byConnection = new Map<string, string[]>();
  for (const connectionId of await listSubdirectories(root.absolutePath)) {
    if (APPLE_CONNECTION_PATTERN.test(connectionId)) continue;
    const directories: string[] = [];
    for (const job of await listSubdirectories(path.join(root.absolutePath, connectionId))) {
      checkInterrupt();
      const directory = `raw/clinical/fhir/${connectionId}/${job}`;
      if (await vaultFileExists(vaultRoot, `${directory}/manifest.json`)) directories.push(directory);
    }
    byConnection.set(connectionId, directories);
  }
  return byConnection;
}

const batchSetSha256 = (byConnection: Map<string, string[]>) => sha256Hex(JSON.stringify([...byConnection.values()].flat()));

/**
 * Names the set of clinical raw batches by their directories alone. A sync that
 * stores anything adds a batch; retiring files never changes it.
 */
export async function readClinicalRawBatchSetSha256(vaultRoot: string): Promise<string> {
  return batchSetSha256(await listClinicalRawBatchDirectories(vaultRoot, () => {}));
}

/** Each connection's batches; a batch whose manifest cannot be read is `null` (never touched). */
async function readRawBatches(vaultRoot: string, directories: readonly string[], checkInterrupt: InterruptCheck) {
  const batches: Array<RawBatch | null> = [];
  for (const directory of directories) {
    checkInterrupt();
    batches.push(await readRawBatch(vaultRoot, directory));
  }
  return batches;
}

// ---------------------------------------------------------------------------
// Content proof: a retired file's content must be held by a kept file.

function resourceOf(entry: unknown): unknown {
  return entry && typeof entry === "object" && !Array.isArray(entry) ? Reflect.get(entry, "resource") : undefined;
}

function pageResources(root: unknown): unknown[] | null {
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== "object") return null;
  if (Reflect.get(root, "resourceType") !== "Bundle") return [root];
  const entries = Reflect.get(root, "entry") ?? [];
  if (!Array.isArray(entries)) return null;
  const resources = entries.map(resourceOf);
  return resources.every((resource) => resource && typeof resource === "object") ? resources : null;
}

function clinicalPageResourceComparisons(
  text: string,
  options?: ClinicalComparisonOptions,
): PageResourceComparison[] | null {
  let resources: unknown[] | null;
  try {
    resources = pageResources(JSON.parse(text));
  } catch {
    return null;
  }
  if (!resources) return null;
  const index = indexClinicalResourcesForComparison(text, options);
  const comparisons: PageResourceComparison[] = [];
  for (const resource of resources) {
    const type = Reflect.get(resource as object, "resourceType");
    if (type === "OperationOutcome") continue;
    const id = Reflect.get(resource as object, "id");
    if (typeof type !== "string" || typeof id !== "string") return null;
    const entry = index.get(`${type}/${id}`);
    if (!entry) return null;
    comparisons.push({
      exactDigest: sha256Hex(`${type}/${id}\n${entry.exact}`),
      ...(entry.epicSmokingPeriodEnd ? {
        epicSmoking: {
          templateDigest: sha256Hex(`${type}/${id}\n${entry.epicSmokingPeriodEnd.template}`),
          endMs: entry.epicSmokingPeriodEnd.endMs,
          fetchedAtMs: entry.epicSmokingPeriodEnd.fetchedAtMs,
        },
      } : {}),
    });
  }
  return comparisons;
}

/**
 * Exact digests of every resource a page holds, by canonical original JSON (every
 * numeric lexeme and array position kept). Search diagnostics (`OperationOutcome`)
 * are not clinical content. Null when the page cannot be read completely.
 */
export function clinicalPageResourceDigests(text: string): string[] | null {
  const comparisons = clinicalPageResourceComparisons(text);
  return comparisons ? comparisons.map((entry) => entry.exactDigest) : null;
}

function pageResourceHeldByKeepers(holders: HolderIndex, resource: PageResourceComparison): boolean {
  if (holders.resourceDigests.has(resource.exactDigest)) return true;
  const smoking = resource.epicSmoking;
  if (!smoking) return false;
  return holders.epicSmokingTemplates.get(smoking.templateDigest)
    ?.some((keeper) => isEligibleEpicSmokingPeriodEndProgression(smoking, keeper)) ?? false;
}

/** Reads a listed file and returns it only when its bytes match the manifest. */
async function readVerifiedListedFile(vaultRoot: string, file: ListedFile): Promise<Buffer | null> {
  const maxBytes = file.kind === "page" ? CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES : CLINICAL_DOCUMENT_MAX_BYTES;
  const bytes = await readBoundedVaultFile(vaultRoot, file.relativePath, maxBytes);
  if (!bytes || sha256Hex(bytes) !== file.sha256) return null;
  if (file.byteLength !== undefined && bytes.length !== file.byteLength) return null;
  return bytes;
}

/** Content digest of an unambiguously rendered attachment's verified bytes; null for any other file. */
function documentContentDigest(file: ListedFile, bytes: Buffer): string | null {
  return typeof file.digestMediaType === "string" && file.digestMediaType !== "conflict"
    ? clinicalDocumentContentDigest(bytes, file.digestMediaType) : null;
}

/** A rendered document and the content digest of its verified bytes; null for any other file. */
function renderedKey(file: ListedFile, bytes: Buffer, precomputed?: string | null): string | null {
  if (!file.rendered) return null;
  const digest = precomputed !== undefined ? precomputed : clinicalDocumentContentDigest(bytes, file.rendered.mediaType);
  return digest === null ? null : JSON.stringify([file.rendered.resourceId, digest]);
}

async function addHolder(
  vaultRoot: string,
  index: HolderIndex,
  file: ListedFile,
  batch: Pick<RawBatch, "sourceSystem" | "fetchedAt" | "fetchedAtMs">,
): Promise<void> {
  if (file.kind === "attachment") {
    if (await vaultFileExists(vaultRoot, `${file.relativePath}.storage.json`)) return;
    const paths = index.attachmentPaths.get(file.sha256) ?? [];
    paths.push(file.relativePath);
    index.attachmentPaths.set(file.sha256, paths);
    // Rendered documents are read now: their digest needs the bytes.
    if (!file.rendered) return;
    const bytes = await readVerifiedListedFile(vaultRoot, file);
    const key = bytes ? renderedKey(file, bytes) : null;
    if (!key) return;
    index.renderedKeys.add(key);
    // Only a version whose content can be read holds the earlier ones.
    if (file.summary) index.newestSummaries.set(file.summary, Math.max(index.newestSummaries.get(file.summary) ?? batch.fetchedAtMs, batch.fetchedAtMs));
    return;
  }
  const bytes = await readVerifiedListedFile(vaultRoot, file);
  const comparisons = bytes
    ? clinicalPageResourceComparisons(bytes.toString("utf8"), { fetchedAt: batch.fetchedAt, sourceSystem: batch.sourceSystem })
    : null;
  for (const entry of comparisons ?? []) {
    index.resourceDigests.add(entry.exactDigest);
    if (entry.epicSmoking) {
      const list = index.epicSmokingTemplates.get(entry.epicSmoking.templateDigest) ?? [];
      list.push({ endMs: entry.epicSmoking.endMs, fetchedAtMs: entry.epicSmoking.fetchedAtMs });
      index.epicSmokingTemplates.set(entry.epicSmoking.templateDigest, list);
    }
  }
}

/** Attachment holders are verified lazily: only digests a candidate needs are hashed. */
async function hasVerifiedAttachmentHolder(
  vaultRoot: string,
  index: HolderIndex,
  verified: Map<string, boolean>,
  sha256: string,
): Promise<boolean> {
  const cached = verified.get(sha256);
  if (cached !== undefined) return cached;
  let found = false;
  for (const relativePath of index.attachmentPaths.get(sha256) ?? []) {
    const hashed = await safeStatAndHashVaultFile(vaultRoot, relativePath);
    if (hashed.kind === "ok" && hashed.integrity.sha256 === sha256) {
      found = true;
      break;
    }
  }
  verified.set(sha256, found);
  return found;
}

// ---------------------------------------------------------------------------
// Classification.

interface ConnectionContext {
  vaultRoot: string;
  pins: Pins;
  counts: Partial<Record<ClinicalRawKeepReason, number>>;
  checkInterrupt: InterruptCheck;
}

/**
 * A batch from an earlier retrieval, including one an earlier pass retired from.
 * The latest retrieval, and a batch whose retirement record cannot be read, are
 * only ever holders.
 */
function isTarget(batch: RawBatch, latestFetchedAtMs: number): boolean {
  return batch.retirement !== "unreadable" && batch.fetchedAtMs < latestFetchedAtMs;
}

function isEventPinned(file: Pick<ListedFile, "relativePath" | "documents">, pins: Pins): boolean {
  return pins.eventFiles.has(file.relativePath) || Boolean(file.documents?.some((key) => pins.liveDocuments.has(key)));
}

function hardPinReason(file: Pick<ListedFile, "relativePath">, directory: string, pins: Pins): ClinicalRawKeepReason | null {
  if (pins.dirs.has(directory)) return "pinned_dir";
  if (pins.receiptFiles.has(file.relativePath)) return "receipt_ref";
  return null;
}

function pinReason(file: Pick<RetirableClinicalFile, "relativePath" | "documents" | "allowEventRef">, directory: string, pins: Pins): ClinicalRawKeepReason | null {
  const hard = hardPinReason(file, directory, pins);
  if (hard) return hard;
  return !file.allowEventRef && isEventPinned(file, pins) ? "event_ref" : null;
}

/** Splits every batch's files into kept holders, event-pinned attachment checks, and target candidates. */
async function splitConnectionFiles(batches: Array<RawBatch | null>, context: ConnectionContext) {
  const holders: HolderIndex = {
    resourceDigests: new Set(),
    epicSmokingTemplates: new Map(),
    attachmentPaths: new Map(),
    renderedKeys: new Set(),
    newestSummaries: new Map(),
  };
  const eventAttachments: Array<{ batch: RawBatch; file: ListedFile }> = [];
  const candidates: Array<{ batch: RawBatch; file: ListedFile }> = [];
  let targetBatchCount = 0;
  // Batches of one retrieval share its fetch time. A batch with an unreadable time is never a target.
  let latestFetchedAtMs = Number.NEGATIVE_INFINITY;
  for (const batch of batches) {
    if (batch && Number.isFinite(batch.fetchedAtMs)) latestFetchedAtMs = Math.max(latestFetchedAtMs, batch.fetchedAtMs);
  }
  for (const batch of batches) {
    context.checkInterrupt();
    if (batch === null) continue;
    const target = isTarget(batch, latestFetchedAtMs);
    if (target) targetBatchCount += 1;
    for (const file of batch.files) {
      await routeBatchFile({ batch, file, target, holders, eventAttachments, candidates }, context);
    }
  }
  return { holders, eventAttachments, candidates, targetBatchCount };
}

async function routeBatchFile(
  input: {
    batch: RawBatch;
    file: ListedFile;
    target: boolean;
    holders: HolderIndex;
    eventAttachments: Array<{ batch: RawBatch; file: ListedFile }>;
    candidates: Array<{ batch: RawBatch; file: ListedFile }>;
  },
  context: ConnectionContext,
): Promise<void> {
  const { batch, file, target } = input;
  if (!target) {
    await addHolder(context.vaultRoot, input.holders, file, batch);
    return;
  }
  const hard = hardPinReason(file, batch.directory, context.pins);
  if (hard) {
    increment(context.counts, hard);
    await addHolder(context.vaultRoot, input.holders, file, batch);
    return;
  }
  if (!isEventPinned(file, context.pins)) {
    input.candidates.push({ batch, file });
    return;
  }
  if (file.kind === "attachment" && file.digestMediaType !== "conflict") {
    input.eventAttachments.push({ batch, file });
    return;
  }
  increment(context.counts, "event_ref");
  await addHolder(context.vaultRoot, input.holders, file, batch);
}

/** Collects content identities of already-retired attachments that a live record or fact still cites. */
function collectLiveRetiredContent(batches: ReadonlyArray<RawBatch | null>, pins: Pins): LiveRetiredContent {
  const result: LiveRetiredContent = { sha256s: new Set(), renderedKeys: new Set(), unreadableSummaries: new Set() };
  for (const batch of batches) {
    if (!batch) continue;
    for (const { file, contentDigest } of batch.retiredAttachments) {
      if (!isEventPinned(file, pins)) continue;
      result.sha256s.add(file.sha256);
      if (file.rendered && contentDigest) {
        result.renderedKeys.add(JSON.stringify([file.rendered.resourceId, contentDigest]));
      } else if (file.summary) {
        result.unreadableSummaries.add(file.summary);
      }
    }
  }
  return result;
}

/** Whether a candidate attachment holds the content of an already-retired attachment a live record still cites. */
function preservesLiveRetiredContent(liveRetired: LiveRetiredContent, file: ListedFile, key: string | null): boolean {
  return liveRetired.sha256s.has(file.sha256)
    || (key !== null && liveRetired.renderedKeys.has(key))
    || (file.summary !== undefined && liveRetired.unreadableSummaries.has(file.summary));
}

/** An Epic summary a newer kept version of the same document holds. */
function heldByNewerSummary(holders: HolderIndex, batch: RawBatch, file: ListedFile): boolean {
  return file.summary !== undefined && (holders.newestSummaries.get(file.summary) ?? -Infinity) > batch.fetchedAtMs;
}

function retirableFile(file: ListedFile, byteLength: number, contentDigest: string | null, allowEventRef: boolean): RetirableClinicalFile {
  return {
    relativePath: file.relativePath,
    sha256: file.sha256,
    byteLength,
    ...(file.documents?.length ? { documents: file.documents } : {}),
    ...(contentDigest ? { contentDigest } : {}),
    ...(allowEventRef ? { allowEventRef: true } : {}),
  };
}

async function isHeldBySameContent(
  vaultRoot: string,
  holders: HolderIndex,
  verifiedAttachments: Map<string, boolean>,
  file: ListedFile,
  key: string | null,
): Promise<boolean> {
  return (key !== null && holders.renderedKeys.has(key))
    || await hasVerifiedAttachmentHolder(vaultRoot, holders, verifiedAttachments, file.sha256);
}

/** An event-pinned attachment retires only when a kept copy holds the same content and any rendered digest is recorded. */
async function proveEventAttachment(
  context: ConnectionContext,
  holders: HolderIndex,
  verifiedAttachments: Map<string, boolean>,
  { file }: { batch: RawBatch; file: ListedFile },
): Promise<RetirableClinicalFile | null> {
  if (await vaultFileExists(context.vaultRoot, `${file.relativePath}.storage.json`)) return null;
  const bytes = await readVerifiedListedFile(context.vaultRoot, file);
  if (!bytes) return null;
  const contentDigest = documentContentDigest(file, bytes);
  if (file.digestMediaType !== undefined && contentDigest === null) return null;
  const key = renderedKey(file, bytes, contentDigest);
  if (!await isHeldBySameContent(context.vaultRoot, holders, verifiedAttachments, file, key)) return null;
  return retirableFile(file, bytes.length, contentDigest, true);
}

/** An attachment no kept file holds, with the content key its other copies share. */
type UnheldAttachment = { unheld: string; retirable: RetirableClinicalFile };

async function proveCandidate(
  context: ConnectionContext,
  holders: HolderIndex,
  liveRetired: LiveRetiredContent,
  verifiedAttachments: Map<string, boolean>,
  { batch, file }: { batch: RawBatch; file: ListedFile },
): Promise<RetirableClinicalFile | UnheldAttachment | ClinicalRawKeepReason> {
  if (await vaultFileExists(context.vaultRoot, `${file.relativePath}.storage.json`)) return "sidecar";
  const bytes = await readVerifiedListedFile(context.vaultRoot, file);
  if (!bytes) return "unreadable";
  if (file.kind === "attachment") {
    const contentDigest = documentContentDigest(file, bytes);
    const key = renderedKey(file, bytes, contentDigest);
    const sameContent = await isHeldBySameContent(context.vaultRoot, holders, verifiedAttachments, file, key);
    const allowEventRef = sameContent && (file.digestMediaType === undefined || (file.digestMediaType !== "conflict" && contentDigest !== null));
    const retirable = retirableFile(file, bytes.length, contentDigest, allowEventRef);
    const canRetireDifferentSummary = !preservesLiveRetiredContent(liveRetired, file, key) && heldByNewerSummary(holders, batch, file);
    return sameContent || canRetireDifferentSummary
      ? retirable : { unheld: key ?? JSON.stringify(["sha256", file.sha256]), retirable };
  }
  // A page with no resources (an empty search window) holds no clinical content, so it
  // needs no holder. Bundle envelopes (paging links, totals) are not kept; the kept
  // manifest still records each page's query and digest.
  const comparisons = clinicalPageResourceComparisons(bytes.toString("utf8"), {
    fetchedAt: batch.fetchedAt,
    sourceSystem: batch.sourceSystem,
  });
  return comparisons !== null && comparisons.every((entry) => pageResourceHeldByKeepers(holders, entry))
    ? retirableFile(file, bytes.length, null, false) : "unproven_page";
}

async function classifyConnection(batches: Array<RawBatch | null>, context: ConnectionContext) {
  const { holders, eventAttachments, candidates, targetBatchCount } = await splitConnectionFiles(batches, context);
  const liveRetired = collectLiveRetiredContent(batches, context.pins);
  const verifiedAttachments = new Map<string, boolean>();
  const retirable = new Map<RawBatch, RetirableClinicalFile[]>();
  const unheld = new Map<string, Array<{ batch: RawBatch; retirable: RetirableClinicalFile }>>();
  for (const entry of eventAttachments) {
    context.checkInterrupt();
    const proven = await proveEventAttachment(context, holders, verifiedAttachments, entry);
    if (proven) {
      retirable.set(entry.batch, [...(retirable.get(entry.batch) ?? []), proven]);
    } else {
      increment(context.counts, "event_ref");
      await addHolder(context.vaultRoot, holders, entry.file, entry.batch);
    }
  }
  for (const candidate of candidates) {
    const { batch } = candidate;
    context.checkInterrupt();
    const outcome = await proveCandidate(context, holders, liveRetired, verifiedAttachments, candidate);
    if (typeof outcome === "string") {
      increment(context.counts, outcome);
    } else if ("unheld" in outcome) {
      unheld.set(outcome.unheld, [...(unheld.get(outcome.unheld) ?? []), { batch, retirable: outcome.retirable }]);
    } else {
      retirable.set(batch, [...(retirable.get(batch) ?? []), outcome]);
    }
  }
  // When no kept file holds an attachment, its newest verified copy stays and holds the others.
  for (const copies of unheld.values()) {
    copies.sort((left, right) => right.batch.fetchedAtMs - left.batch.fetchedAtMs);
    increment(context.counts, "unproven_attachment");
    for (const { batch, retirable: file } of copies.slice(1)) retirable.set(batch, [...(retirable.get(batch) ?? []), file]);
  }
  const retirableBatches = [...retirable].map(([batch, files]) => ({
    directory: batch.directory,
    manifestSha256: batch.manifestSha256,
    files,
    ...(batch.retirement && batch.retirement !== "unreadable" ? { retirement: batch.retirement } : {}),
  }));
  return { targetBatchCount, retirableBatches };
}

export async function classifyClinicalRawRetirement(input: {
  vaultRoot: string;
  pinnedEnrichmentJobIds?: ReadonlySet<string>;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<ClinicalRawRetirementClassification> {
  const checkInterrupt = createInterruptCheck(input.signal, input.shouldYield);
  const pins = await collectPins(input.vaultRoot, checkInterrupt, input.pinnedEnrichmentJobIds);
  const directories = await listClinicalRawBatchDirectories(input.vaultRoot, checkInterrupt);
  const result: ClinicalRawRetirementClassification = {
    batchSetSha256: batchSetSha256(directories),
    unreadablePins: pins.unreadable,
    targetBatchCount: 0,
    retirableBatches: [],
    retirableFileCount: 0,
    retirableByteCount: 0,
    keptFileCounts: {},
  };
  if (pins.unreadable) return result;
  const context = { vaultRoot: input.vaultRoot, pins, counts: result.keptFileCounts, checkInterrupt };
  for (const connectionDirectories of directories.values()) {
    const classified = await classifyConnection(await readRawBatches(input.vaultRoot, connectionDirectories, checkInterrupt), context);
    result.targetBatchCount += classified.targetBatchCount;
    result.retirableBatches.push(...classified.retirableBatches);
  }
  const files = result.retirableBatches.flatMap((batch) => batch.files);
  result.retirableFileCount = files.length;
  result.retirableByteCount = files.reduce((sum, file) => sum + file.byteLength, 0);
  return result;
}

// ---------------------------------------------------------------------------
// Apply.

const CLINICAL_DUPLICATE_CLEANUP_LOCK_RESOURCE = { key: "clinical-enrichment", label: "Clinical document enrichment" };

/**
 * Holds the clinical-enrichment resource lock and the canonical write lock. Both are
 * re-entrant, so the hosted apply loop holds them once around its recheck and every commit.
 */
export async function withClinicalDuplicateCleanupLocks<T>(vaultRoot: string, run: () => Promise<T>): Promise<T> {
  return withCanonicalResourceLocks({
    vaultRoot,
    resources: [CLINICAL_DUPLICATE_CLEANUP_LOCK_RESOURCE],
    run: () => withCanonicalWriteLock(vaultRoot, run),
  });
}

class ClinicalRawRetirementPinsUnreadableError extends Error {
  constructor() {
    super("Clinical raw retirement pin state could not be read under the cleanup locks.");
    this.name = "ClinicalRawRetirementPinsUnreadableError";
  }
}

/**
 * Rereads the pins under the cleanup locks and drops every file that something
 * now names. Content proof is not redone: raw is immutable and holders are never
 * retired. Throws when the pins cannot be read, so the pass backs off instead of
 * finishing with nothing retired.
 */
export async function recheckClinicalRawRetirementUnderLocks(input: {
  vaultRoot: string;
  classification: Pick<ClinicalRawRetirementClassification, "retirableBatches">;
  pinnedEnrichmentJobIds?: ReadonlySet<string>;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<RetirableClinicalBatch[]> {
  return withClinicalDuplicateCleanupLocks(input.vaultRoot, async () => {
    const pins = await collectPins(input.vaultRoot, createInterruptCheck(input.signal, input.shouldYield), input.pinnedEnrichmentJobIds);
    if (pins.unreadable) throw new ClinicalRawRetirementPinsUnreadableError();
    return input.classification.retirableBatches.flatMap((batch) => {
      const files = batch.files.filter((file) => pinReason(file, batch.directory, pins) === null);
      return files.length > 0 ? [{ ...batch, files }] : [];
    });
  });
}

/**
 * Groups rechecked batches into commits of about MAX_FILES_PER_COMMIT files. A batch
 * is never split, so one larger batch is a commit of its own.
 */
export function chunkClinicalRawRetirement(batches: readonly RetirableClinicalBatch[]): RetirableClinicalBatch[][] {
  const chunks: RetirableClinicalBatch[][] = [];
  let current: RetirableClinicalBatch[] = [];
  let fileCount = 0;
  for (const batch of batches) {
    if (current.length > 0 && fileCount + batch.files.length > MAX_FILES_PER_COMMIT) {
      chunks.push(current);
      current = [];
      fileCount = 0;
    }
    current.push(batch);
    fileCount += batch.files.length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function assertRetirementPreimages(vaultRoot: string, batch: RetirableClinicalBatch): Promise<void> {
  const manifest = await safeStatAndHashVaultFile(vaultRoot, `${batch.directory}/manifest.json`);
  const record = await safeStatAndHashVaultFile(vaultRoot, `${batch.directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`);
  // The retirement record must be as classified: absent, or the exact bytes this commit replaces.
  const recordAsClassified = batch.retirement
    ? record.kind === "ok" && record.integrity.sha256 === batch.retirement.sha256 && record.integrity.byteSize === batch.retirement.byteLength
    : record.kind === "missing";
  if (manifest.kind !== "ok" || manifest.integrity.sha256 !== batch.manifestSha256 || !recordAsClassified) {
    throw new Error("Clinical raw batch changed before retirement commit.");
  }
  for (const file of batch.files) {
    const hashed = await safeStatAndHashVaultFile(vaultRoot, file.relativePath);
    if (hashed.kind !== "ok" || hashed.integrity.sha256 !== file.sha256 || hashed.integrity.byteSize !== file.byteLength) {
      throw new Error("Clinical raw preimage changed before retirement commit.");
    }
  }
}

/** The batch's retirement record after this commit: every file it has retired, this time and before. */
function retirementRecord(batch: RetirableClinicalBatch, retiredAt: string): string {
  const files = new Set([...batch.retirement?.files ?? [], ...batch.files.map((file) => file.relativePath.slice(batch.directory.length + 1))]);
  const digests = new Map<string, string>(Object.entries(batch.retirement?.contentDigests ?? {}));
  for (const file of batch.files) {
    if (file.contentDigest) digests.set(file.relativePath.slice(batch.directory.length + 1), file.contentDigest);
  }
  const contentDigests = digests.size > 0
    ? Object.fromEntries([...digests.entries()].sort(([left], [right]) => left.localeCompare(right)))
    : undefined;
  const record: ClinicalRawRetirement = {
    schemaVersion: "murph.clinical-raw-retirement.v1",
    manifestSha256: batch.manifestSha256,
    retiredAt,
    files: [...files].sort(),
    ...(contentDigests ? { contentDigests } : {}),
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}

/**
 * Retires one chunk of rechecked batches in one guarded, audited Core write: each
 * file is deleted only if its bytes still match, and each batch gains its
 * `retired.json`, or has the one an earlier pass wrote replaced only if its bytes
 * still match.
 */
export async function retireClinicalRawBatches(input: {
  vaultRoot: string;
  batches: readonly RetirableClinicalBatch[];
  retiredAt: string;
  /** Fires after staging and validation, immediately before the first durable commit write. */
  onCommitStart?: () => void;
}): Promise<{ retiredFileCount: number; retiredByteCount: number }> {
  return withClinicalDuplicateCleanupLocks(input.vaultRoot, async () => {
    for (const batch of input.batches) await assertRetirementPreimages(input.vaultRoot, batch);
    const files = input.batches.flatMap((batch) => batch.files);
    const retiredByteCount = files.reduce((sum, file) => sum + file.byteLength, 0);
    await applyCanonicalWriteBatch({
      vaultRoot: input.vaultRoot,
      operationType: "clinical_raw_retirement",
      summary: "Retire duplicate clinical raw copies",
      audit: {
        action: "vault_repair",
        commandName: "vault-usecases.retireClinicalRawBatches",
        summary: `Retired duplicate clinical raw copies (batches=${input.batches.length}, files=${files.length}, bytes=${retiredByteCount}).`,
      },
      onBeforeCommit: input.onCommitStart ?? null,
      deletes: files.map((file) => ({
        relativePath: file.relativePath,
        allowRaw: true,
        expectedTargetReceipt: { sha256: file.sha256, byteLength: file.byteLength },
      })),
      rawContents: input.batches.filter((batch) => !batch.retirement).map((batch) => ({
        targetRelativePath: `${batch.directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`,
        content: retirementRecord(batch, input.retiredAt),
        originalFileName: CLINICAL_RAW_RETIREMENT_FILENAME,
        mediaType: "application/json",
      })),
      textWrites: input.batches.flatMap((batch) => batch.retirement ? [{
        relativePath: `${batch.directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`,
        content: retirementRecord(batch, input.retiredAt),
        overwrite: true,
        rawReplacement: { sha256: batch.retirement.sha256, byteLength: batch.retirement.byteLength },
      }] : []),
    });
    return { retiredFileCount: files.length, retiredByteCount };
  });
}

export async function hasClinicalRawEvidence(vaultRoot: string): Promise<boolean> {
  try {
    return (await stat((await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir")).absolutePath)).isDirectory();
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}
