import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  CLINICAL_DOCUMENT_MAX_BYTES,
  CLINICAL_RAW_MANIFEST_MAX_BYTES,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  CLINICAL_RAW_RETIREMENT_FILENAME,
  clinicalFhirManifestPathSchema,
  clinicalRawManifestSchema,
  clinicalRawPathSchema,
  indexOriginalClinicalResources,
  type ClinicalRawManifest,
  type ClinicalRawRetirement,
} from "@murphai/clinical-records";
import { collectEventRawReferencePaths } from "@murphai/contracts";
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
import { resolveRuntimePaths } from "@murphai/runtime-state/node";

/**
 * One-time retirement of duplicate pre-#5685 clinical raw files, one file at a time.
 *
 * Before #5685 every daily sync stored a full copy of the member's history. Each sync
 * also wrote a few ledger revisions whose evidence names that day's files, so no whole
 * run can go. Most files in a run are named by nothing, and the same content is kept
 * in a later copy. Those files are retired: deleted, with a `retired.json` beside the
 * batch manifest recording which listed files were removed on purpose.
 */

/** Batches fetched before the repeat-elision runner went live are targets; later ones are never touched. */
export const CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO = "2026-12-06T03:36:00.000Z";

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

export class ClinicalDuplicateCleanupYieldedError extends Error {
  readonly code = "CLINICAL_DUPLICATE_CLEANUP_YIELDED" as const;

  constructor() {
    super("Clinical duplicate raw cleanup yielded to incoming work.");
    this.name = "ClinicalDuplicateCleanupYieldedError";
  }
}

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
}

export interface RetirableClinicalBatch {
  directory: string;
  manifestSha256: string;
  files: RetirableClinicalFile[];
}

export interface ClinicalRawRetirementClassification {
  cutoffIso: string;
  /** Pin state could not be read; nothing is retirable. */
  unreadablePins: boolean;
  targetBatchCount: number;
  retirableBatches: RetirableClinicalBatch[];
  retirableFileCount: number;
  retirableByteCount: number;
  keptFileCounts: Partial<Record<ClinicalRawKeepReason, number>>;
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

type InterruptCheck = () => void;

interface Pins {
  eventFiles: Set<string>;
  receiptFiles: Set<string>;
  dirs: Set<string>;
  unreadable: boolean;
}

interface ListedFile {
  relativePath: string;
  sha256: string;
  byteLength?: number;
  kind: "page" | "attachment";
}

interface RawBatch {
  connectionId: string;
  directory: string;
  manifestSha256: string;
  fetchedAtMs: number;
  retired: boolean;
  files: ListedFile[];
}

interface HolderIndex {
  resourceDigests: Set<string>;
  attachmentPaths: Map<string, string[]>;
}

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const APPLE_CONNECTION_PATTERN = /^apple-health-[a-f0-9]{64}$/u;
const ACTIVE_ENRICHMENT_STATUSES = new Set(["pending", "prepared"]);

const repeatEvidenceFileSchema = z.object({
  pages: z.array(z.object({ manifestPath: clinicalFhirManifestPathSchema }).passthrough().nullable()),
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

async function collectEventPins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  for (const relativePath of await listEventLedgerShardPaths(vaultRoot)) {
    checkInterrupt();
    for (const record of await readEventLedgerShardRecords({ vaultRoot, relativePath })) {
      for (const referencedPath of collectEventRawReferencePaths(record)) pins.eventFiles.add(referencedPath);
    }
  }
}

async function collectReceiptPins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  checkInterrupt();
  for (const receiptPath of await listClinicalReceiptRawReferences(vaultRoot)) pins.receiptFiles.add(receiptPath);
}

async function readRuntimeJsonFiles(directory: string, checkInterrupt: InterruptCheck): Promise<Map<string, unknown>> {
  const files = new Map<string, unknown>();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFileError(error)) return files;
    throw error;
  }
  for (const entry of entries) {
    checkInterrupt();
    if (entry.isFile() && entry.name.endsWith(".json")) {
      files.set(entry.name, JSON.parse(await readFile(path.join(directory, entry.name), "utf8")));
    }
  }
  return files;
}

/** The #5685 repeat locator reads whole batches it names; keep them whole. */
async function collectRepeatEvidencePins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  const directory = path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "repeat-evidence");
  for (const value of (await readRuntimeJsonFiles(directory, checkInterrupt)).values()) {
    for (const page of repeatEvidenceFileSchema.parse(value).pages) {
      const directoryOfPage = page ? batchDirectoryOf(page.manifestPath) : null;
      if (directoryOfPage) pins.dirs.add(directoryOfPage);
    }
  }
}

/**
 * Pending and prepared enrichment jobs still read their root batch's pages and
 * attachments by index; keep those batches whole. Terminal jobs read only their
 * own job file, except `terminalClinicalEnrichmentCovers`, which runs for
 * repeat-evidence batches (pinned above) and treats any read failure as "publish".
 */
async function collectEnrichmentPins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  const directory = path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "enrichment");
  const files = await readRuntimeJsonFiles(directory, checkInterrupt);
  const pending = new Set(files.has("pending.json") ? enrichmentPendingSchema.parse(files.get("pending.json")).pending : []);
  for (const [name, value] of files) {
    if (name === "pending.json") continue;
    const job = enrichmentJobSummarySchema.parse(value);
    if (!ACTIVE_ENRICHMENT_STATUSES.has(job.status) && !pending.has(job.jobId)) continue;
    const root = batchDirectoryOf(job.root.manifestPath);
    if (!root) throw new Error("Clinical enrichment job root is not a clinical raw batch.");
    pins.dirs.add(root);
    pending.delete(job.jobId);
  }
  // An index entry without its job file leaves the root unknown.
  if (pending.size > 0) pins.unreadable = true;
}

async function collectPins(vaultRoot: string, checkInterrupt: InterruptCheck): Promise<Pins> {
  const pins: Pins = { eventFiles: new Set(), receiptFiles: new Set(), dirs: new Set(), unreadable: false };
  try {
    await collectEventPins(vaultRoot, pins, checkInterrupt);
    await collectReceiptPins(vaultRoot, pins, checkInterrupt);
    await collectRepeatEvidencePins(vaultRoot, pins, checkInterrupt);
    await collectEnrichmentPins(vaultRoot, pins, checkInterrupt);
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

function listedFiles(directory: string, manifest: ClinicalRawManifest): ListedFile[] {
  const files: ListedFile[] = manifest.resourceFiles.map((file) => ({
    relativePath: `${directory}/${file.relativePath}`,
    sha256: file.sha256,
    kind: "page",
  }));
  for (const attachment of manifest.documentAttachments ?? []) {
    if (attachment.status !== "downloaded") continue;
    files.push({
      relativePath: `${directory}/${attachment.relativePath}`,
      sha256: attachment.sha256,
      byteLength: attachment.byteLength,
      kind: "attachment",
    });
  }
  return files;
}

async function readRawBatch(vaultRoot: string, connectionId: string, directory: string): Promise<RawBatch | null> {
  const bytes = await readBoundedVaultFile(vaultRoot, `${directory}/manifest.json`, CLINICAL_RAW_MANIFEST_MAX_BYTES);
  if (!bytes) return null;
  let manifest: ClinicalRawManifest;
  try {
    manifest = clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return null;
  }
  if (`raw/clinical/fhir/${manifest.connectionId}/${manifest.retrievalJobId}` !== directory) return null;
  return {
    connectionId,
    directory,
    manifestSha256: sha256Hex(bytes),
    fetchedAtMs: Date.parse(manifest.fetchedAt),
    retired: await vaultFileExists(vaultRoot, `${directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`),
    files: listedFiles(directory, manifest),
  };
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

/** Non-Apple clinical batches by connection; a batch whose manifest cannot be read is `null` (never touched). */
async function collectRawBatches(
  vaultRoot: string,
  checkInterrupt: InterruptCheck,
): Promise<Map<string, Array<RawBatch | null>>> {
  const root = await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir");
  const byConnection = new Map<string, Array<RawBatch | null>>();
  for (const connectionId of await listSubdirectories(root.absolutePath)) {
    if (APPLE_CONNECTION_PATTERN.test(connectionId)) continue;
    const batches: Array<RawBatch | null> = [];
    for (const job of await listSubdirectories(path.join(root.absolutePath, connectionId))) {
      checkInterrupt();
      batches.push(await readRawBatch(vaultRoot, connectionId, `raw/clinical/fhir/${connectionId}/${job}`));
    }
    byConnection.set(connectionId, batches);
  }
  return byConnection;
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

/**
 * Digests of every resource a page holds, by canonical original JSON (every
 * numeric lexeme and array position kept). Search diagnostics (`OperationOutcome`)
 * are not clinical content. Null when the page cannot be read completely.
 */
export function clinicalPageResourceDigests(text: string): string[] | null {
  let resources: unknown[] | null;
  try {
    resources = pageResources(JSON.parse(text));
  } catch {
    return null;
  }
  if (!resources) return null;
  const index = indexOriginalClinicalResources(text);
  const digests: string[] = [];
  for (const resource of resources) {
    const type = Reflect.get(resource as object, "resourceType");
    if (type === "OperationOutcome") continue;
    const id = Reflect.get(resource as object, "id");
    if (typeof type !== "string" || typeof id !== "string") return null;
    const canonical = index.get(`${type}/${id}`);
    if (typeof canonical !== "string") return null;
    digests.push(sha256Hex(`${type}/${id}\n${canonical}`));
  }
  return digests;
}

/** Reads a listed file and returns it only when its bytes match the manifest. */
async function readVerifiedListedFile(vaultRoot: string, file: ListedFile): Promise<Buffer | null> {
  const maxBytes = file.kind === "page" ? CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES : CLINICAL_DOCUMENT_MAX_BYTES;
  const bytes = await readBoundedVaultFile(vaultRoot, file.relativePath, maxBytes);
  if (!bytes || sha256Hex(bytes) !== file.sha256) return null;
  if (file.byteLength !== undefined && bytes.length !== file.byteLength) return null;
  return bytes;
}

async function addHolder(vaultRoot: string, index: HolderIndex, file: ListedFile): Promise<void> {
  if (file.kind === "attachment") {
    if (await vaultFileExists(vaultRoot, `${file.relativePath}.storage.json`)) return;
    const paths = index.attachmentPaths.get(file.sha256) ?? [];
    paths.push(file.relativePath);
    index.attachmentPaths.set(file.sha256, paths);
    return;
  }
  const bytes = await readVerifiedListedFile(vaultRoot, file);
  const digests = bytes ? clinicalPageResourceDigests(bytes.toString("utf8")) : null;
  for (const digest of digests ?? []) index.resourceDigests.add(digest);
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
  cutoffMs: number;
  counts: Partial<Record<ClinicalRawKeepReason, number>>;
  checkInterrupt: InterruptCheck;
}

/** A pre-cutoff batch not yet retired; later batches and retired ones are only ever holders. */
function isTarget(batch: RawBatch, context: ConnectionContext): boolean {
  return !batch.retired && batch.fetchedAtMs < context.cutoffMs;
}

function pinReason(relativePath: string, directory: string, pins: Pins): ClinicalRawKeepReason | null {
  if (pins.dirs.has(directory)) return "pinned_dir";
  if (pins.eventFiles.has(relativePath)) return "event_ref";
  if (pins.receiptFiles.has(relativePath)) return "receipt_ref";
  return null;
}

/** Splits every batch's files into kept holders and target candidates, counting why target files stay. */
async function splitConnectionFiles(batches: Array<RawBatch | null>, context: ConnectionContext) {
  const holders: HolderIndex = { resourceDigests: new Set(), attachmentPaths: new Map() };
  const candidates: Array<{ batch: RawBatch; file: ListedFile }> = [];
  let targetBatchCount = 0;
  for (const batch of batches) {
    context.checkInterrupt();
    if (batch === null) continue;
    const target = isTarget(batch, context);
    if (target) targetBatchCount += 1;
    for (const file of batch.files) {
      const reason = target ? pinReason(file.relativePath, batch.directory, context.pins) : null;
      if (target && reason === null) {
        candidates.push({ batch, file });
        continue;
      }
      if (reason) increment(context.counts, reason);
      await addHolder(context.vaultRoot, holders, file);
    }
  }
  return { holders, candidates, targetBatchCount };
}

async function proveCandidate(
  context: ConnectionContext,
  holders: HolderIndex,
  verifiedAttachments: Map<string, boolean>,
  file: ListedFile,
): Promise<RetirableClinicalFile | ClinicalRawKeepReason> {
  if (await vaultFileExists(context.vaultRoot, `${file.relativePath}.storage.json`)) return "sidecar";
  const bytes = await readVerifiedListedFile(context.vaultRoot, file);
  if (!bytes) return "unreadable";
  const retirable = { relativePath: file.relativePath, sha256: file.sha256, byteLength: bytes.length };
  if (file.kind === "attachment") {
    return await hasVerifiedAttachmentHolder(context.vaultRoot, holders, verifiedAttachments, file.sha256)
      ? retirable : "unproven_attachment";
  }
  const digests = clinicalPageResourceDigests(bytes.toString("utf8"));
  return digests !== null && digests.every((digest) => holders.resourceDigests.has(digest))
    ? retirable : "unproven_page";
}

async function classifyConnection(batches: Array<RawBatch | null>, context: ConnectionContext) {
  const { holders, candidates, targetBatchCount } = await splitConnectionFiles(batches, context);
  const verifiedAttachments = new Map<string, boolean>();
  const retirable = new Map<RawBatch, RetirableClinicalFile[]>();
  for (const { batch, file } of candidates) {
    context.checkInterrupt();
    const outcome = await proveCandidate(context, holders, verifiedAttachments, file);
    if (typeof outcome === "string") {
      increment(context.counts, outcome);
      continue;
    }
    retirable.set(batch, [...(retirable.get(batch) ?? []), outcome]);
  }
  const retirableBatches = [...retirable].map(([batch, files]) => ({
    directory: batch.directory,
    manifestSha256: batch.manifestSha256,
    files,
  }));
  return { targetBatchCount, retirableBatches };
}

export async function classifyClinicalRawRetirement(input: {
  vaultRoot: string;
  cutoffIso?: string;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<ClinicalRawRetirementClassification> {
  const cutoffIso = input.cutoffIso ?? CLINICAL_DUPLICATE_CLEANUP_CUTOFF_ISO;
  const cutoffMs = Date.parse(cutoffIso);
  if (!Number.isFinite(cutoffMs)) throw new Error("Invalid clinical raw retirement cutoff timestamp.");
  const checkInterrupt = createInterruptCheck(input.signal, input.shouldYield);
  const pins = await collectPins(input.vaultRoot, checkInterrupt);
  const result: ClinicalRawRetirementClassification = {
    cutoffIso,
    unreadablePins: pins.unreadable,
    targetBatchCount: 0,
    retirableBatches: [],
    retirableFileCount: 0,
    retirableByteCount: 0,
    keptFileCounts: {},
  };
  if (pins.unreadable) return result;
  const context = { vaultRoot: input.vaultRoot, pins, cutoffMs, counts: result.keptFileCounts, checkInterrupt };
  for (const batches of (await collectRawBatches(input.vaultRoot, checkInterrupt)).values()) {
    const classified = await classifyConnection(batches, context);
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

/**
 * Rereads the pins under the cleanup locks and drops every file that something
 * now names. Content proof is not redone: raw is immutable and holders are never
 * retired. Returns nothing when the pins cannot be read.
 */
export async function recheckClinicalRawRetirementUnderLocks(input: {
  vaultRoot: string;
  classification: Pick<ClinicalRawRetirementClassification, "retirableBatches">;
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<RetirableClinicalBatch[]> {
  return withClinicalDuplicateCleanupLocks(input.vaultRoot, async () => {
    const pins = await collectPins(input.vaultRoot, createInterruptCheck(input.signal, input.shouldYield));
    if (pins.unreadable) return [];
    return input.classification.retirableBatches.flatMap((batch) => {
      const files = batch.files.filter((file) => pinReason(file.relativePath, batch.directory, pins) === null);
      return files.length > 0 ? [{ ...batch, files }] : [];
    });
  });
}

/** Groups rechecked batches into commits of at most MAX_FILES_PER_COMMIT files. */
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
  if (manifest.kind !== "ok" || manifest.integrity.sha256 !== batch.manifestSha256
    || await vaultFileExists(vaultRoot, `${batch.directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`)) {
    throw new Error("Clinical raw batch changed before retirement commit.");
  }
  for (const file of batch.files) {
    const hashed = await safeStatAndHashVaultFile(vaultRoot, file.relativePath);
    if (hashed.kind !== "ok" || hashed.integrity.sha256 !== file.sha256 || hashed.integrity.byteSize !== file.byteLength) {
      throw new Error("Clinical raw preimage changed before retirement commit.");
    }
  }
}

function retirementRecord(batch: RetirableClinicalBatch, retiredAt: string): ClinicalRawRetirement {
  return {
    schemaVersion: "murph.clinical-raw-retirement.v1",
    manifestSha256: batch.manifestSha256,
    retiredAt,
    files: batch.files.map((file) => file.relativePath.slice(batch.directory.length + 1)).sort(),
  };
}

/**
 * Retires one chunk of rechecked batches in one guarded, audited Core write: each
 * file is deleted only if its bytes still match, and each batch gains its
 * `retired.json`.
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
      rawContents: input.batches.map((batch) => ({
        targetRelativePath: `${batch.directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`,
        content: `${JSON.stringify(retirementRecord(batch, input.retiredAt), null, 2)}\n`,
        originalFileName: CLINICAL_RAW_RETIREMENT_FILENAME,
        mediaType: "application/json",
      })),
    });
    return { retiredFileCount: files.length, retiredByteCount };
  });
}

// ---------------------------------------------------------------------------
// Runtime-other attribution for the dry-run log.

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

async function countEnrichmentSubdir(enrichmentRoot: string, counts: ClinicalRecordsRuntimeSubdirFileCounts): Promise<void> {
  for (const entry of await readdir(enrichmentRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) counts.enrichmentJobs += 1;
    else if (entry.isDirectory()) {
      const subPath = path.join(enrichmentRoot, entry.name);
      if (entry.name.startsWith("extraction-")) counts.enrichmentExtractionCache += await countFilesRecursive(subPath);
      else counts.enrichmentOther += await countFilesRecursive(subPath);
    }
  }
}

/** Aggregate file counts by fixed subdirectory buckets under `.runtime/operations/clinical-records`. */
export async function countClinicalRecordsRuntimeSubdirs(vaultRoot: string): Promise<ClinicalRecordsRuntimeSubdirFileCounts> {
  const counts: ClinicalRecordsRuntimeSubdirFileCounts = {
    root: 0, enrichmentJobs: 0, enrichmentExtractionCache: 0, enrichmentOther: 0, repeatEvidence: 0, retrievalResume: 0, other: 0,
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

export async function hasClinicalRawEvidence(vaultRoot: string): Promise<boolean> {
  try {
    return (await stat((await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir")).absolutePath)).isDirectory();
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}
