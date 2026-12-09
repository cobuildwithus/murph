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

import { clinicalDocumentContentDigest, isRerenderedClinicalDocument } from "./clinical-document-content.ts";

/**
 * Retirement of duplicate clinical raw files, one file at a time.
 *
 * A daily sync that cannot prove a page unchanged stores it again. Each sync also
 * writes a few ledger revisions whose evidence names that day's files, so no whole
 * run can go. Most files in a run are named by nothing, and the same content is kept
 * in a later copy. Those files are retired: deleted, with a `retired.json` beside the
 * batch manifest recording which listed files were removed on purpose. Each
 * connection's latest retrieval is kept whole, so the newest copy always stays.
 * A rendered summary or note is held by a kept copy that says the same: its
 * renderer stamps each download, so no two copies share bytes. The documents a
 * live record's page lists for it stay, since each sync compares a fresh
 * download with them.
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
  /** For a document, the pages and resources that list it, so the recheck sees a record that now names one. */
  documents?: string[];
}

export interface RetirableClinicalBatch {
  directory: string;
  manifestSha256: string;
  files: RetirableClinicalFile[];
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
}

interface RawBatch {
  directory: string;
  manifestSha256: string;
  fetchedAtMs: number;
  retired: boolean;
  files: ListedFile[];
}

interface HolderIndex {
  resourceDigests: Set<string>;
  attachmentPaths: Map<string, string[]>;
  renderedKeys: Set<string>;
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

async function collectEventPins(vaultRoot: string, pins: Pins, checkInterrupt: InterruptCheck): Promise<void> {
  const latest = new Map<string, LedgerDocuments>();
  for (const relativePath of await listEventLedgerShardPaths(vaultRoot)) {
    checkInterrupt();
    for (const record of await readEventLedgerShardRecords({ vaultRoot, relativePath })) {
      for (const referencedPath of collectEventRawReferencePaths(record)) pins.eventFiles.add(referencedPath);
      const revision = ledgerDocuments(record);
      if (!revision || (revision.documents.length === 0 && !latest.has(revision.id))) continue;
      if ((latest.get(revision.id)?.revision ?? -1) <= revision.revision) latest.set(revision.id, revision);
    }
  }
  for (const { live, documents } of latest.values()) {
    if (live) for (const key of documents) pins.liveDocuments.add(key);
  }
}

type LedgerDocuments = { id: string; revision: number; live: boolean; documents: string[] };

const field = (value: unknown, key: string): unknown => typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/** A ledger revision's record id, whether it is live, and the documents its evidence names. */
function ledgerDocuments(record: unknown): LedgerDocuments | null {
  const id = field(record, "id");
  if (typeof id !== "string") return null;
  const lifecycle = field(record, "lifecycle");
  const evidence = field(record, "evidence");
  const documents = (Array.isArray(evidence) ? evidence : []).flatMap((item: unknown) => {
    const [rawRef, sourceLabel] = [field(item, "rawRef"), field(item, "sourceLabel")];
    return typeof rawRef === "string" && typeof sourceLabel === "string" && sourceLabel.includes("/") ? [documentKey(rawRef, sourceLabel)] : [];
  });
  return { id, revision: Number(field(lifecycle, "revision") ?? 0), live: field(lifecycle, "state") !== "deleted", documents };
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
  const pins: Pins = { eventFiles: new Set(), liveDocuments: new Set(), receiptFiles: new Set(), dirs: new Set(), unreadable: false };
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
    if (existing) {
      existing.documents = [...existing.documents ?? [], ...file.documents ?? []];
      // A file two documents share is rendered only when both are the same document.
      if (existing.rendered?.resourceId !== file.rendered?.resourceId) delete existing.rendered;
    }
    byPath.set(file.relativePath, existing ?? file);
  }
  return [...byPath.values()];
}

type DownloadedRawAttachment = Extract<NonNullable<ClinicalRawManifest["documentAttachments"]>[number], { status: "downloaded" }>;

/** A downloaded document, the document key of the page that lists it, and whether that page's query renders it again. */
function listedAttachment(directory: string, manifest: ClinicalRawManifest, attachment: DownloadedRawAttachment): ListedFile {
  const page = manifest.resourceFiles.find((file) => file.sha256 === attachment.parentPageSha256 && file.resourceType === attachment.resourceType);
  const rendered = page !== undefined && "queryScopeId" in page && isRerenderedClinicalDocument(page.queryScopeId, attachment.mediaType);
  return {
    relativePath: `${directory}/${attachment.relativePath}`,
    sha256: attachment.sha256,
    byteLength: attachment.byteLength,
    kind: "attachment",
    documents: page ? [documentKey(`${directory}/${page.relativePath}`, `${attachment.resourceType}/${attachment.resourceId}`)] : [],
    ...(rendered ? { rendered: { resourceId: attachment.resourceId, mediaType: attachment.mediaType } } : {}),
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
  return {
    directory,
    manifestSha256: sha256Hex(bytes),
    fetchedAtMs: Date.parse(manifest.fetchedAt),
    retired: await vaultFileExists(vaultRoot, `${directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`),
    files,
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

/** A rendered document and the content digest of its verified bytes; null for any other file. */
function renderedKey(file: ListedFile, bytes: Buffer): string | null {
  const digest = file.rendered ? clinicalDocumentContentDigest(bytes, file.rendered.mediaType) : null;
  return digest === null ? null : JSON.stringify([file.rendered!.resourceId, digest]);
}

async function addHolder(vaultRoot: string, index: HolderIndex, file: ListedFile): Promise<void> {
  if (file.kind === "attachment") {
    if (await vaultFileExists(vaultRoot, `${file.relativePath}.storage.json`)) return;
    const paths = index.attachmentPaths.get(file.sha256) ?? [];
    paths.push(file.relativePath);
    index.attachmentPaths.set(file.sha256, paths);
    // Rendered documents are read now: their digest needs the bytes.
    if (!file.rendered) return;
    const bytes = await readVerifiedListedFile(vaultRoot, file);
    const key = bytes ? renderedKey(file, bytes) : null;
    if (key) index.renderedKeys.add(key);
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
  counts: Partial<Record<ClinicalRawKeepReason, number>>;
  checkInterrupt: InterruptCheck;
}

/** A batch from an earlier retrieval, not yet retired; the latest retrieval and retired batches are only ever holders. */
function isTarget(batch: RawBatch, latestFetchedAtMs: number): boolean {
  return !batch.retired && batch.fetchedAtMs < latestFetchedAtMs;
}

function pinReason(file: Pick<ListedFile, "relativePath" | "documents">, directory: string, pins: Pins): ClinicalRawKeepReason | null {
  if (pins.dirs.has(directory)) return "pinned_dir";
  if (pins.eventFiles.has(file.relativePath) || file.documents?.some((key) => pins.liveDocuments.has(key))) return "event_ref";
  if (pins.receiptFiles.has(file.relativePath)) return "receipt_ref";
  return null;
}

/** Splits every batch's files into kept holders and target candidates, counting why target files stay. */
async function splitConnectionFiles(batches: Array<RawBatch | null>, context: ConnectionContext) {
  const holders: HolderIndex = { resourceDigests: new Set(), attachmentPaths: new Map(), renderedKeys: new Set() };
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
      const reason = target ? pinReason(file, batch.directory, context.pins) : null;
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
  const retirable = { relativePath: file.relativePath, sha256: file.sha256, byteLength: bytes.length, ...(file.documents?.length ? { documents: file.documents } : {}) };
  if (file.kind === "attachment") {
    const key = renderedKey(file, bytes);
    return (key !== null && holders.renderedKeys.has(key))
      || await hasVerifiedAttachmentHolder(context.vaultRoot, holders, verifiedAttachments, file.sha256)
      ? retirable : "unproven_attachment";
  }
  // A page with no resources (an empty search window) holds no clinical content, so it
  // needs no holder. Bundle envelopes (paging links, totals) are not kept; the kept
  // manifest still records each page's query and digest.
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
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<ClinicalRawRetirementClassification> {
  const checkInterrupt = createInterruptCheck(input.signal, input.shouldYield);
  const pins = await collectPins(input.vaultRoot, checkInterrupt);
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
  signal?: AbortSignal | null;
  shouldYield?: () => boolean;
}): Promise<RetirableClinicalBatch[]> {
  return withClinicalDuplicateCleanupLocks(input.vaultRoot, async () => {
    const pins = await collectPins(input.vaultRoot, createInterruptCheck(input.signal, input.shouldYield));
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

export async function hasClinicalRawEvidence(vaultRoot: string): Promise<boolean> {
  try {
    return (await stat((await resolveVaultPathOnDisk(vaultRoot, "raw/clinical/fhir")).absolutePath)).isDirectory();
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}
