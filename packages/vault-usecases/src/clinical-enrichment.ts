import { CLINICAL_RECEIPT_PROTOCOL } from "@murphai/clinical-records/retrieval-limits";
import { createHash } from "node:crypto";
import { mkdir, opendir, readFile, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import {
  CLINICAL_DOCUMENT_MAX_ATTACHMENTS,
  CLINICAL_TEXT_DOCUMENT_MAX_BYTES,
  clinicalDocumentAttachmentKey,
  clinicalDocumentTextWindow,
  clinicalExtractionDateIsSupported,
  hasClinicalEmbeddedMedia,
  isClinicalTextMediaType,
  clinicalDocumentExtractionOutputSchemaForFamily,
  clinicalDocumentExtractionOutputSchema,
  CLINICAL_DOCUMENT_EXTRACTION_MAX_RECORDS,
  clinicalRawManifestSchema,
  clinicalRawPathSchema,
  type ClinicalDocumentAttachment,
  type ClinicalDocumentExtractionOutput,
  type ClinicalDocumentExtractionPayload,
} from "@murphai/clinical-records";
import { eventImportDecisionSchema, toLocalDayKey, vaultMetadataSchema, type ExternalRef } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { type ClinicalChangeReceipt, type ClinicalChangeReceiptIdentity, findEventsByExternalRefs, readClinicalChangeReceipt, importEventBatch, isVaultError, resolveVaultPathOnDisk, runCanonicalWrite, withCanonicalResourceLocks, withCanonicalWriteLock } from "@murphai/core";
import { normalizeMetricValue, unitsEquivalent } from "@murphai/health-metrics";
import { listCanonicalEntities, readVaultMetadataSource, type CanonicalEntity } from "@murphai/query";
import { resolveRuntimePaths, writeJsonFileAtomic } from "@murphai/runtime-state/node";

import { readClinicalStoredDocument, readClinicalStoredDocumentSha256 } from "./clinical-document-storage.ts";
import { clinicalEnrichmentLabHoldReason } from "./clinical-enrichment-labs.ts";
import { attestClinicalStructuredSource, clinicalStructuredSourceSchema, readClinicalStructuredSourceFile, type ClinicalStructuredPages, type ClinicalStructuredSource } from "./clinical-structured-enrichment.ts";
import { readClinicalEnrichmentParentEligibility, type ClinicalParentPages } from "./clinical-enrichment-parent.ts";
import type { ClinicalKeptAttachment } from "./clinical-source-resources.ts";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const manifestRefSchema = z.object({ manifestPath: clinicalRawPathSchema, sha256: digestSchema }).strict();
const sourceSchema = z.object({ rawRef: clinicalRawPathSchema, sha256: digestSchema, mediaType: z.string().min(1).max(255), byteLength: z.number().int().positive().max(20 * 1024 * 1024), resource: clinicalStructuredSourceSchema.optional() }).strict();
const outputsSchema = z.object({ labs: clinicalDocumentExtractionOutputSchema, measurements: clinicalDocumentExtractionOutputSchema, history: clinicalDocumentExtractionOutputSchema }).strict();
const maxHoldReasons = 20;
const finishedWithHolds = "Some clinical document records require review.";
const countsSchema = z.object({ created: z.number().int().nonnegative(), existing: z.number().int().nonnegative(), held: z.number().int().nonnegative(), pages: z.number().int().nonnegative(), documents: z.number().int().nonnegative() }).strict();
const jobSchema = z.object({
  retrievalProtocol: z.literal(CLINICAL_RECEIPT_PROTOCOL).optional(),
  schema: z.enum(["murph.clinical-enrichment.v1", "murph.clinical-enrichment.v2", "murph.clinical-enrichment.v3"]),
  jobId: digestSchema,
  root: manifestRefSchema,
  attachmentIndex: z.number().int().nonnegative(),
  structuredSources: z.array(clinicalStructuredSourceSchema).max(1_000).optional(),
  // Documents whose parent the import kept at an earlier revision, by manifest
  // position, with the kept document's identity: its extraction already stands.
  keptAttachments: z.array(z.object({ attachmentIndex: z.number().int().nonnegative(), revision: z.string().min(1).max(64), sha256: digestSchema.optional() }).strict())
    .max(CLINICAL_DOCUMENT_MAX_ATTACHMENTS).optional(),
  resourceIndex: z.number().int().nonnegative().optional(),
  page: z.number().int().positive().max(100_000),
  totalPages: z.number().int().positive().max(100_000).optional(),
  nextAttemptAt: z.isoDateTime().optional(),
  failures: z.number().int().nonnegative().max(3).default(0),
  status: z.enum(["pending", "prepared", "complete", "blocked"]),
  source: sourceSchema.optional(),
  prepared: z.object({ page: z.number().int().positive(), totalPages: z.number().int().positive().max(100_000), outputs: outputsSchema }).strict().optional(),
  counts: countsSchema,
  lastReadback: z.object({ eventIds: z.array(z.string()).max(300), verifiedCount: z.number().int().nonnegative() }).strict().optional(),
  reason: z.string().min(1).max(500).optional(),
  holdReasons: z.array(z.string().min(1).max(500)).max(maxHoldReasons).default([]),
  // Every planned hold by its fact and reason. Jobs created before it was kept have none.
  holdsDigest: digestSchema.optional(),
}).strict();
type Job = z.infer<typeof jobSchema>;
export type ClinicalEnrichmentJobRecord = Job;
export type ClinicalEnrichmentSource = Pick<z.infer<typeof sourceSchema>, "rawRef" | "sha256" | "mediaType" | "resource"> & { clinicalOccurredAt?: string; recordedAt?: string };
export type ClinicalEnrichmentWork =
  | { status: "extract"; jobId: string; source: ClinicalEnrichmentSource; documentPath: string; page: number; timeZone: string; extractedText?: string; failures: number }
  | { status: "deferred"; jobId: string; nextAttemptAt: string }
  | { status: "apply" | "advance"; jobId: string };
const indexSchema = z.object({ schema: z.literal("murph.clinical-enrichment-index.v1"), pending: z.array(digestSchema).max(128) }).strict();
export const CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY = "extraction-v4";
export function parseClinicalEnrichmentIndexRecord(value: unknown): z.infer<typeof indexSchema> {
  return indexSchema.parse(value);
}
export function parseClinicalEnrichmentJobRecord(value: unknown): ClinicalEnrichmentJobRecord {
  return jobSchema.parse(value);
}
const families = ["labs", "measurements", "history"] as const;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const rootPath = (vaultRoot: string) => path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "enrichment");
const jobPath = (vaultRoot: string, jobId: string) => path.join(rootPath(vaultRoot), `${digestSchema.parse(jobId)}.json`);

async function readOptional(file: string): Promise<unknown | null> {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
async function readIndex(vaultRoot: string) {
  return indexSchema.parse(await readOptional(path.join(rootPath(vaultRoot), "pending.json")) ?? { schema: "murph.clinical-enrichment-index.v1", pending: [] });
}
async function saveJob(vaultRoot: string, job: Job) {
  await mkdir(rootPath(vaultRoot), { recursive: true, mode: 0o700 });
  await writeJsonFileAtomic(jobPath(vaultRoot, job.jobId), jobSchema.parse(job), { mode: 0o600 });
}
/**
 * The page's receipt digest binds `job.prepared`, so the accepted job joins the
 * canonical write log before that receipt. Restore then replays both, and a
 * lost snapshot can never re-sample a page whose receipt already exists.
 */
async function commitAcceptedJob(vaultRoot: string, jobId: string) {
  const absolutePath = jobPath(vaultRoot, jobId);
  const relativePath = path.relative(resolveRuntimePaths(vaultRoot).absoluteVaultRoot, absolutePath).split(path.sep).join("/");
  const content = await readFile(absolutePath, "utf8");
  await runCanonicalWrite({
    vaultRoot, operationType: "clinical_enrichment_accept", summary: "Commit accepted clinical enrichment proposals.",
    // The file already holds these bytes; reuse records them in the log without replacing it.
    mutate: async ({ batch }) => { await batch.stageTextWrite(relativePath, content, { overwrite: false, allowExistingMatch: true }); },
  });
}
async function readJob(vaultRoot: string, jobId: string) {
  const job = jobSchema.parse(await readOptional(jobPath(vaultRoot, jobId)));
  if (job.jobId !== jobId || job.root.sha256 !== jobId) throw new Error("Clinical enrichment job identity changed.");
  return job;
}
function locked<T>(vaultRoot: string, run: () => Promise<T>): Promise<T> {
  return withCanonicalResourceLocks({ vaultRoot, resources: [{ key: "clinical-enrichment", label: "Clinical document enrichment" }], run });
}
async function readManifest(vaultRoot: string, ref: z.infer<typeof manifestRefSchema>) {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, clinicalRawPathSchema.parse(ref.manifestPath));
  if ((await stat(resolved.absolutePath)).size > 4 * 1024 * 1024) throw new Error("Clinical enrichment manifest exceeds the byte limit.");
  const bytes = await readFile(resolved.absolutePath);
  if (hash(bytes) !== ref.sha256) throw new Error("Clinical enrichment manifest digest mismatch.");
  return clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
}
async function readJobManifest(vaultRoot: string, job: Job) {
  const manifest = await readManifest(vaultRoot, job.root);
  if (job.retrievalProtocol !== ("retrievalProtocol" in manifest ? manifest.retrievalProtocol : undefined)) {
    throw new Error("Clinical enrichment protocol mismatch.");
  }
  return manifest;
}
/** Reads one planning pass shares across a job's units: its manifest and parsed source pages. */
type ClinicalJobReads = { manifest: z.infer<typeof clinicalRawManifestSchema>; pages: ClinicalStructuredPages; parentPages: ClinicalParentPages };
const readJobSources = async (vaultRoot: string, job: Job): Promise<ClinicalJobReads> =>
  ({ manifest: await readJobManifest(vaultRoot, job), pages: new Map(), parentPages: new Map() });

async function attestSource(vaultRoot: string, job: Job, reads?: ClinicalJobReads) {
  const { manifest, pages, parentPages } = reads ?? await readJobSources(vaultRoot, job);
  if (job.source?.resource) {
    const current = job.structuredSources?.[job.resourceIndex ?? 0];
    if (!current || stable(current) !== stable(job.source.resource)) throw new Error("Clinical resource cursor is stale.");
    const attested = await attestClinicalStructuredSource({ vaultRoot, manifestPath: job.root.manifestPath, manifest, source: current, pages });
    if (stable(attested.source) !== stable(job.source)) throw new Error("Clinical resource source binding changed.");
    return { ...attested, manifest, sourceId: hash(stable(["resource", current])), storedSha256: attested.source.sha256 };
  }
  const attachment = "documentAttachments" in manifest ? manifest.documentAttachments?.[job.attachmentIndex] : undefined;
  if (!job.source || attachment?.status !== "downloaded" || attachment.sha256 !== job.source.sha256 || attachment.byteLength !== job.source.byteLength || attachment.mediaType !== job.source.mediaType || path.posix.join(path.posix.dirname(job.root.manifestPath), attachment.relativePath) !== job.source.rawRef) throw new Error("Clinical enrichment source is no longer attested by its manifest.");
  const parent = keptClinicalParent(job, await readClinicalEnrichmentParentEligibility({ vaultRoot, manifestPath: job.root.manifestPath, manifest, attachment, parentPages }));
  const stored = await readClinicalStoredDocument({ vaultRoot, source: job.source });
  const { readClinicalAttachmentText } = await import("@murphai/importers/clinical-records");
  // The bytes the guarded, integrity-checked read returned, not a second read of the path.
  const { bytes } = stored;
  const extractedText = readClinicalAttachmentText(bytes, job.source.mediaType);
  const embeddedMedia = isClinicalTextMediaType(job.source.mediaType) && hasClinicalEmbeddedMedia(bytes);
  return { manifest, sourceId: hash(stable(["attachment", clinicalDocumentAttachmentKey(attachment)])), documentPath: stored.absolutePath, storedSha256: stored.sha256, parent, extractedText, embeddedMedia };
}

/** Portable clinical operations only; raw evidence and canonical records keep their existing owners. */
export async function enqueueClinicalEnrichment(input: { vaultRoot: string; manifestPath: string; manifestSha256: string; structuredSources?: ClinicalStructuredSource[]; keptAttachments?: ClinicalKeptAttachment[] }): Promise<{ jobId: string }> {
  return locked(input.vaultRoot, async () => {
    const root = manifestRefSchema.parse({ manifestPath: input.manifestPath, sha256: input.manifestSha256 });
    const manifest = await readManifest(input.vaultRoot, root);
    const retrievalProtocol = "retrievalProtocol" in manifest ? manifest.retrievalProtocol : undefined;
    const jobId = root.sha256;
    const existing = await readOptional(jobPath(input.vaultRoot, jobId));
    const job = existing ? jobSchema.parse(existing) : jobSchema.parse({ schema: "murph.clinical-enrichment.v3", jobId, root, retrievalProtocol, attachmentIndex: 0, ...(input.structuredSources?.length ? { structuredSources: input.structuredSources, resourceIndex: 0 } : {}), ...(input.keptAttachments?.length ? { keptAttachments: input.keptAttachments } : {}), page: 1, status: "pending", counts: { created: 0, existing: 0, held: 0, pages: 0, documents: 0 }, holdsDigest: noHolds });
    if (job.retrievalProtocol !== retrievalProtocol) throw new Error("Clinical enrichment protocol mismatch.");
    if (job.status === "complete" || job.status === "blocked") return { jobId };
    const index = await readIndex(input.vaultRoot);
    if (!index.pending.includes(jobId)) index.pending.push(jobId);
    indexSchema.parse(index);
    // Retrieval retains its checkpoint until enqueue returns. A crash between
    // these writes replays enqueue and repairs this job's pending index entry.
    await mkdir(rootPath(input.vaultRoot), { recursive: true, mode: 0o700 });
    if (!existing) await saveJob(input.vaultRoot, job);
    await writeJsonFileAtomic(path.join(rootPath(input.vaultRoot), "pending.json"), index, { mode: 0o600 });
    return { jobId };
  });
}

export async function readNextClinicalEnrichment(input: { vaultRoot: string; now?: Date; jobId?: string }): Promise<ClinicalEnrichmentWork | null> {
  return locked(input.vaultRoot, async () => {
    const index = await readIndex(input.vaultRoot);
    let deferred: Extract<ClinicalEnrichmentWork, { status: "deferred" }> | null = null;
    let indexPosition = 0;
    while (indexPosition < index.pending.length) {
      const jobId = index.pending[indexPosition]!;
      if (input.jobId !== undefined && jobId !== input.jobId) { indexPosition++; continue; }
      const job = await readJob(input.vaultRoot, jobId);
      if (job.status === "complete" || job.status === "blocked") {
        index.pending.splice(indexPosition, 1);
        await writeJsonFileAtomic(path.join(rootPath(input.vaultRoot), "pending.json"), index, { mode: 0o600 });
        continue;
      }
      if (job.nextAttemptAt && Date.parse(job.nextAttemptAt) > (input.now ?? new Date()).getTime()) {
        if (!deferred || job.nextAttemptAt < deferred.nextAttemptAt) deferred = { status: "deferred", jobId, nextAttemptAt: job.nextAttemptAt };
        indexPosition++;
        continue;
      }
      if (job.status === "prepared") return { status: "apply", jobId };
      let manifest;
      try { manifest = await readJobManifest(input.vaultRoot, job); }
      catch {
        job.status = "blocked";
        job.reason = "Clinical source manifest failed integrity validation.";
        await saveJob(input.vaultRoot, job);
        return { status: "advance", jobId };
      }
      const attachments = "documentAttachments" in manifest ? manifest.documentAttachments ?? [] : [];
      while (job.attachmentIndex < attachments.length) {
        const attachment = attachments[job.attachmentIndex]!;
        if (attachment.status !== "downloaded") { job.counts.held++; job.attachmentIndex++; continue; }
        const work = await prepareCurrentClinicalDocument(input.vaultRoot, job, attachment);
        if (work) return work;
      }
      return prepareClinicalResourceOrFinish(input.vaultRoot, job, manifest);
    }
    return deferred;
  });
}

async function prepareClinicalResourceOrFinish(vaultRoot: string, job: Job, manifest: z.infer<typeof clinicalRawManifestSchema>): Promise<ClinicalEnrichmentWork> {
  const resource = job.structuredSources?.[job.resourceIndex ?? 0];
  if (resource) {
    const work = await prepareCurrentClinicalResource(vaultRoot, job, manifest, resource);
    return work ?? { status: "advance", jobId: job.jobId };
  }
  job.status = job.counts.held > 0 ? "blocked" : "complete";
  if (job.status === "blocked") job.reason = finishedWithHolds;
  await saveJob(vaultRoot, job);
  // The next pass compacts the index after this terminal receipt commits.
  return { status: "advance", jobId: job.jobId };
}

async function prepareCurrentClinicalDocument(
  vaultRoot: string,
  job: Job,
  attachment: Extract<ClinicalDocumentAttachment, { status: "downloaded" }>,
): Promise<ClinicalEnrichmentWork | null> {
  job.source = sourceSchema.parse({ rawRef: path.posix.join(path.posix.dirname(job.root.manifestPath), attachment.relativePath), sha256: attachment.sha256, mediaType: attachment.mediaType, byteLength: attachment.byteLength });
  let attested;
  try { attested = await attestSource(vaultRoot, job); }
  catch {
    holdCurrentSource(job, "Clinical document or parent evidence failed integrity validation.");
    await saveJob(vaultRoot, job);
    return null;
  }
  if (!attested.parent.eligible) {
    holdIneligibleSource(job, attested.parent.reason ?? "Clinical document parent is not eligible.");
    await saveJob(vaultRoot, job);
    return null;
  }
  const proposal = await readCachedDocumentProposal(vaultRoot, documentCacheIdentity(job, job.attachmentIndex, job.source, job.page, attested), job.source.mediaType, job.page, attested.parent.clinicalOccurredAt);
  if (proposal) return acceptCachedClinicalProposal(vaultRoot, job, proposal, attested);
  await saveJob(vaultRoot, job);
  const metadata = vaultMetadataSchema.parse(await readVaultMetadataSource(vaultRoot));
  return { status: "extract", jobId: job.jobId, source: { rawRef: job.source.rawRef, sha256: attested.storedSha256, mediaType: job.source.mediaType, clinicalOccurredAt: attested.parent.clinicalOccurredAt, recordedAt: attested.parent.retrievedAt }, documentPath: attested.documentPath, page: job.page, timeZone: metadata.timezone, failures: job.failures };
}

async function prepareCurrentClinicalResource(vaultRoot: string, job: Job, manifest: z.infer<typeof clinicalRawManifestSchema>, resource: ClinicalStructuredSource): Promise<ClinicalEnrichmentWork | null> {
  let attested;
  try { attested = await attestClinicalStructuredSource({ vaultRoot, manifestPath: job.root.manifestPath, manifest, source: resource }); }
  catch {
    holdCurrentSource(job, "Clinical structured source could not be attested.", true);
    await saveJob(vaultRoot, job);
    return null;
  }
  job.source = attested.source;
  if (!attested.parent.eligible) {
    holdIneligibleSource(job, attested.parent.reason ?? "Clinical source is not eligible.");
    await saveJob(vaultRoot, job);
    return null;
  }
  const proposal = await readCachedClinicalProposal(vaultRoot, unitSha256(job, job.source, attested.parent), job.source.mediaType, 1, attested.parent.clinicalOccurredAt);
  if (proposal?.totalPages === 1) return acceptCachedClinicalProposal(vaultRoot, job, proposal, attested);
  await saveJob(vaultRoot, job);
  const metadata = vaultMetadataSchema.parse(await readVaultMetadataSource(vaultRoot));
  return { status: "extract", jobId: job.jobId, source: { ...job.source, clinicalOccurredAt: attested.parent.clinicalOccurredAt, recordedAt: attested.parent.retrievedAt },
    documentPath: attested.documentPath, extractedText: attested.extractedText, page: 1, timeZone: metadata.timezone, failures: job.failures };
}

export async function persistClinicalEnrichmentProposals(input: { vaultRoot: string; jobId: string; sourceSha256: string; page: number; totalPages: number; outputs: Record<(typeof families)[number], ClinicalDocumentExtractionOutput> }): Promise<void> {
  await locked(input.vaultRoot, async () => {
    const job = await readJob(input.vaultRoot, input.jobId);
    if (!job.source || job.page !== input.page) throw new Error("Clinical enrichment proposal cursor is stale.");
    if (job.status === "prepared") return; // First durable proposal wins; never resample accepted content.
    if (job.status !== "pending") throw new Error("Clinical enrichment job is terminal.");
    const attested = await attestSource(input.vaultRoot, job);
    if (!attested.parent.eligible) throw new Error("Clinical document parent is not eligible for proposals.");
    if (input.sourceSha256 !== attested.storedSha256) throw new Error("Clinical enrichment proposal source changed.");
    if (job.totalPages !== undefined && job.totalPages !== input.totalPages) throw new Error("Clinical enrichment document page count changed.");
    const prepared = validateClinicalProposal({ resource: Boolean(job.source.resource), page: input.page, totalPages: input.totalPages, outputs: input.outputs });
    acceptClinicalProposal(job, prepared);
    await saveJob(input.vaultRoot, job);
    const shas = job.source.resource ? [unitSha256(job, job.source, attested.parent)] : documentCacheIdentity(job, job.attachmentIndex, job.source, input.page, attested).shas;
    // This copy's key takes the accepted proposal; a shared window key keeps its first.
    for (const [position, sha256] of shas.entries()) {
      await saveCachedClinicalProposal(extractionCachePath(input.vaultRoot, sha256, job.source.mediaType, input.page, attested.parent.clinicalOccurredAt), job.prepared!, position === 0);
    }
  });
}

type ClinicalPreparedProposal = NonNullable<Job["prepared"]>;

/** One acceptance for fresh and cached proposals: it also clears the retry state. */
function acceptClinicalProposal(job: Job, prepared: ClinicalPreparedProposal) {
  // Older strict readers cannot apply typed clinical notes. Preserve legacy
  // frozen proposals, but mark newly produced checkpoints with their reader floor.
  job.schema = "murph.clinical-enrichment.v3";
  job.totalPages = prepared.totalPages;
  job.failures = 0;
  delete job.nextAttemptAt;
  job.prepared = prepared;
  job.status = "prepared";
}

function validateClinicalProposal(input: { resource: boolean; page: number; totalPages: number; outputs: Record<(typeof families)[number], ClinicalDocumentExtractionOutput> }): ClinicalPreparedProposal {
  const outputs = outputsSchema.parse(Object.fromEntries(families.map((family) => [family, clinicalDocumentExtractionOutputSchemaForFamily(family).parse(input.outputs[family])])));
  for (const output of Object.values(outputs)) {
    if (output.records.length === CLINICAL_DOCUMENT_EXTRACTION_MAX_RECORDS) {
      output.status = "blocked";
      output.reason = "Extraction reached its record limit; additional source facts may remain.";
    }
  }
  if (input.resource && (input.page !== 1 || input.totalPages !== 1)) throw new Error("Clinical resource must be a single extraction unit.");
  if (input.page > input.totalPages || families.some((family) => outputs[family].records.some((record) => record.page !== undefined && record.page !== input.page))) throw new Error("Clinical enrichment proposals reference an unprocessed page.");
  if (Buffer.byteLength(JSON.stringify(outputs), "utf8") > 4 * 1024 * 1024) throw new Error("Clinical enrichment proposals exceed the byte limit.");
  return { page: input.page, totalPages: input.totalPages, outputs };
}

/** One extraction at or ahead of a job's cursor. `key` is its extraction-cache identity. */
export interface ClinicalExtractionUnit {
  key: string;
  jobId: string;
  /** The job's current page when planned; a scheduling hint, rechecked when a failure settles. */
  cursor: boolean;
  cursorRef: string;
  locator: { attachmentIndex: number } | { resourceIndex: number };
  /** The manifest attachment or resource digest that keys the cache. */
  cacheSha256: string;
  page: number;
  failures: number;
  source: ClinicalEnrichmentSource;
  documentPath: string;
  timeZone: string;
  extractedText?: string;
}

// A cursor names its kind: documents come first, then the job's structured resources.
const documentCursorRef = (attachmentIndex: number, page: number) => `document:${attachmentIndex}:${page}`;
const resourceCursorRef = (resourceIndex: number) => `resource:${resourceIndex}`;
const jobCursorRef = (job: Job, attachmentCount: number) => job.attachmentIndex < attachmentCount
  ? documentCursorRef(job.attachmentIndex, job.page) : resourceCursorRef(job.resourceIndex ?? 0);

/**
 * Lists uncached extraction units in queue order, each job's cursor first.
 * Only job descriptions are read under the enrichment lock; attestation and
 * page counting run outside it, and every save attests its unit again.
 */
export async function planClinicalExtractionUnits(input: {
  vaultRoot: string;
  limit: number;
  now?: Date;
  exclude?(unit: ClinicalExtractionUnit): boolean;
  /** Counts the pages of the stored download whose bytes have this SHA-256, refusing any other bytes. */
  countPages(document: { documentPath: string; mediaType: string; sha256: string }): Promise<number>;
}): Promise<ClinicalExtractionUnit[]> {
  const now = (input.now ?? new Date()).getTime();
  const jobs = await locked(input.vaultRoot, async () => {
    const index = await readIndex(input.vaultRoot);
    const pending = await Promise.all(index.pending.map((jobId) => readJob(input.vaultRoot, jobId).catch(() => null)));
    return pending.filter((job): job is Job => job !== null && (job.status === "pending" || job.status === "prepared")
      && !(job.nextAttemptAt && Date.parse(job.nextAttemptAt) > now));
  });
  if (jobs.length === 0) return [];
  const { timezone } = vaultMetadataSchema.parse(await readVaultMetadataSource(input.vaultRoot));
  const units: ClinicalExtractionUnit[] = [];
  for (const job of jobs) {
    for await (const unit of planClinicalJobUnits(input, job, timezone)) {
      if (input.exclude?.(unit)) continue;
      units.push(unit);
      if (units.length >= input.limit) return units;
    }
  }
  return units;
}

async function* planClinicalJobUnits(
  input: Parameters<typeof planClinicalExtractionUnits>[0],
  job: Job,
  timeZone: string,
): AsyncGenerator<ClinicalExtractionUnit> {
  const reads = await readJobSources(input.vaultRoot, job).catch(() => null);
  if (!reads) return;
  const { manifest } = reads;
  const attachmentCount = "documentAttachments" in manifest ? manifest.documentAttachments?.length ?? 0 : 0;
  for (let attachmentIndex = job.attachmentIndex; attachmentIndex < attachmentCount; attachmentIndex++) {
    yield* planClinicalDocumentUnits(input, job, reads, attachmentIndex, timeZone);
  }
  for (let resourceIndex = job.resourceIndex ?? 0; resourceIndex < (job.structuredSources?.length ?? 0); resourceIndex++) {
    const locator = { resourceIndex };
    if (await structuredSourceCached(input.vaultRoot, job, reads, resourceIndex).catch(() => false)) continue;
    const attested = await attestClinicalUnitSource(input.vaultRoot, job, reads, locator).catch(() => null);
    if (!attested?.parent.eligible) continue;
    const cursor = job.attachmentIndex >= attachmentCount && resourceIndex === (job.resourceIndex ?? 0);
    if (cursor && job.status === "prepared") continue;
    const unit = await unplannedClinicalUnit(input.vaultRoot, job, attested, { locator, page: 1, timeZone, cursor });
    if (unit) yield unit;
  }
}

async function* planClinicalDocumentUnits(
  input: Parameters<typeof planClinicalExtractionUnits>[0],
  job: Job,
  reads: ClinicalJobReads,
  attachmentIndex: number,
  timeZone: string,
): AsyncGenerator<ClinicalExtractionUnit> {
  const locator = { attachmentIndex };
  const current = attachmentIndex === job.attachmentIndex;
  if (!current && await documentAttachmentSettled(input, job, reads, attachmentIndex).catch(() => false)) return;
  const attested = await attestClinicalUnitSource(input.vaultRoot, job, reads, locator).catch(() => null);
  if (!attested?.parent.eligible) return;
  // An uncountable document still offers its current page, whose preparation settles it.
  const totalPages = (current ? job.totalPages : undefined)
    ?? await input.countPages({ documentPath: attested.documentPath, mediaType: attested.source.mediaType, sha256: attested.storedSha256 })
      .catch(() => current ? job.page : 0);
  // A prepared cursor page is frozen in the job itself, even when its cache entry was lost.
  const firstPage = current ? job.page + (job.status === "prepared" ? 1 : 0) : 1;
  for (let page = firstPage; page <= totalPages; page++) {
    const unit = await unplannedClinicalUnit(input.vaultRoot, job, attested, { locator, page, timeZone, cursor: current && page === job.page });
    if (unit) yield unit;
  }
}

async function unplannedClinicalUnit(
  vaultRoot: string,
  job: Job,
  attested: Awaited<ReturnType<typeof attestClinicalUnitSource>>,
  unit: { locator: ClinicalExtractionUnit["locator"]; page: number; timeZone: string; cursor: boolean },
): Promise<ClinicalExtractionUnit | null> {
  const [cacheSha256, ...shared] = attested.cacheShas(unit.page);
  const cachePath = extractionCachePath(vaultRoot, cacheSha256!, attested.source.mediaType, unit.page, attested.parent.clinicalOccurredAt);
  for (const sha of [cacheSha256!, ...shared]) {
    const saved = extractionCachePath(vaultRoot, sha, attested.source.mediaType, unit.page, attested.parent.clinicalOccurredAt);
    if (await stat(saved).then(() => true, () => false)) return null;
  }
  const cursorRef = "resourceIndex" in unit.locator
    ? resourceCursorRef(unit.locator.resourceIndex)
    : documentCursorRef(unit.locator.attachmentIndex, unit.page);
  return {
    key: path.relative(rootPath(vaultRoot), cachePath), jobId: job.jobId, cursor: unit.cursor, cursorRef, locator: unit.locator,
    cacheSha256: cacheSha256!, page: unit.page, failures: unit.cursor ? job.failures : 0,
    source: { rawRef: attested.source.rawRef, sha256: attested.storedSha256, mediaType: attested.source.mediaType, ...(attested.source.resource ? { resource: attested.source.resource } : {}),
      clinicalOccurredAt: attested.parent.clinicalOccurredAt, recordedAt: attested.parent.retrievedAt },
    documentPath: attested.documentPath, timeZone: unit.timeZone, ...(attested.resourceText !== undefined ? { extractedText: attested.resourceText } : {}),
  };
}

/**
 * Whether a structured source already has its extraction cached. A cached
 * source needs no unit whatever its parent's state, so this reads only its
 * manifest-bound page, not canonical state. Planning crosses every source of
 * every pending job on each round, and most are cached.
 */
async function structuredSourceCached(vaultRoot: string, job: Job, reads: ClinicalJobReads, resourceIndex: number): Promise<boolean> {
  const source = job.structuredSources?.[resourceIndex];
  if (!source) return false;
  const file = await readClinicalStructuredSourceFile({ vaultRoot, manifestPath: job.root.manifestPath, manifest: reads.manifest, source, pages: reads.pages });
  // An attested Epic smoking-status observation may bind to an earlier parent's canonical cache key;
  // delegate to full unit attestation so the planner and cursor check the exact same cache path.
  if (file.retrievalDated && file.comparison?.epicSmokingPeriodEnd) return false;
  return await pathExists(extractionCachePath(vaultRoot, source.sha256, file.mediaType, 1, file.clinicalOccurredAt));
}

/**
 * Whether an attachment ahead of the cursor needs no unit: its parent is not
 * eligible, or every page is cached under its own bytes. Like a structured
 * source, a cached page needs no unit, so this reads the parent page and the
 * page count, which is taken only from the bytes the manifest or its storage
 * receipt names, but does not attest the stored document. Any missing page, or a failed check, falls back
 * to attesting the attachment, which also finds windows cached under a key
 * shared with another copy.
 */
async function documentAttachmentSettled(input: Parameters<typeof planClinicalExtractionUnits>[0], job: Job, reads: ClinicalJobReads,
  attachmentIndex: number): Promise<boolean> {
  const attachment = "documentAttachments" in reads.manifest ? reads.manifest.documentAttachments?.[attachmentIndex] : undefined;
  if (attachment?.status !== "downloaded") return false;
  const parent = await readClinicalEnrichmentParentEligibility({ vaultRoot: input.vaultRoot, manifestPath: job.root.manifestPath,
    manifest: reads.manifest, attachment, parentPages: reads.parentPages });
  if (!parent.eligible) return true;
  const rawRef = clinicalRawPathSchema.parse(path.posix.join(path.posix.dirname(job.root.manifestPath), attachment.relativePath));
  const stored = await resolveVaultPathOnDisk(input.vaultRoot, rawRef);
  // Retained bytes can differ from the download when its images were omitted; the receipt names them.
  const storedSha256 = await readClinicalStoredDocumentSha256({ vaultRoot: input.vaultRoot,
    source: { rawRef, sha256: attachment.sha256, byteLength: attachment.byteLength, mediaType: attachment.mediaType } });
  const totalPages = await input.countPages({ documentPath: stored.absolutePath, mediaType: attachment.mediaType, sha256: storedSha256 });
  const sha256 = documentContentSha(job, attachmentIndex, attachment.sha256);
  for (let page = 1; page <= totalPages; page++) {
    if (!await pathExists(extractionCachePath(input.vaultRoot, sha256, attachment.mediaType, page, parent.clinicalOccurredAt))) return false;
  }
  return totalPages > 0;
}

const pathExists = (file: string) => stat(file).then(() => true, () => false);

/** Attests one attachment or structured resource of a job, at or ahead of its cursor. */
async function attestClinicalUnitSource(vaultRoot: string, job: Job, reads: ClinicalJobReads, locator: ClinicalExtractionUnit["locator"]) {
  const { manifest } = reads;
  if ("resourceIndex" in locator) {
    const resource = job.structuredSources?.[locator.resourceIndex];
    if (!resource) throw new Error("Clinical resource is not part of this job.");
    const attested = await attestClinicalStructuredSource({ vaultRoot, manifestPath: job.root.manifestPath, manifest, source: resource, pages: reads.pages });
    return { ...attested, cacheShas: () => [unitSha256(job, attested.source, attested.parent)], storedSha256: attested.source.sha256, resourceText: attested.extractedText };
  }
  const attachment = "documentAttachments" in manifest ? manifest.documentAttachments?.[locator.attachmentIndex] : undefined;
  if (attachment?.status !== "downloaded") throw new Error("Clinical document is not downloaded.");
  const source = sourceSchema.parse({ rawRef: path.posix.join(path.posix.dirname(job.root.manifestPath), attachment.relativePath), sha256: attachment.sha256, mediaType: attachment.mediaType, byteLength: attachment.byteLength });
  const attested = await attestSource(vaultRoot, { ...job, attachmentIndex: locator.attachmentIndex, source }, reads);
  return { ...attested, source, cacheShas: (page: number) => documentCacheIdentity(job, locator.attachmentIndex, source, page, attested).shas, resourceText: undefined };
}

/**
 * Saves one validated extraction to the cache, never replacing an existing
 * entry. The job's apply wake promotes it when the cursor reaches it.
 */
export async function saveClinicalExtraction(input: {
  vaultRoot: string;
  unit: ClinicalExtractionUnit;
  totalPages: number;
  outputs: Record<(typeof families)[number], ClinicalDocumentExtractionOutput>;
}): Promise<"saved" | "existing" | "stale"> {
  return locked(input.vaultRoot, async () => {
    const job = await readJob(input.vaultRoot, input.unit.jobId);
    if (job.status !== "pending" && job.status !== "prepared") return "stale";
    const attested = await readJobSources(input.vaultRoot, job)
      .then((reads) => attestClinicalUnitSource(input.vaultRoot, job, reads, input.unit.locator)).catch(() => null);
    if (!attested?.parent.eligible || attested.storedSha256 !== input.unit.source.sha256) return "stale";
    const shas = attested.cacheShas(input.unit.page);
    const cachePath = extractionCachePath(input.vaultRoot, shas[0]!, attested.source.mediaType, input.unit.page, attested.parent.clinicalOccurredAt);
    if (path.relative(rootPath(input.vaultRoot), cachePath) !== input.unit.key) return "stale";
    const current = "attachmentIndex" in input.unit.locator && input.unit.locator.attachmentIndex === job.attachmentIndex;
    if (current && job.totalPages !== undefined && job.totalPages !== input.totalPages) return "stale";
    if (await readOptional(cachePath) !== null) return "existing";
    const prepared = validateClinicalProposal({ resource: Boolean(attested.source.resource), page: input.unit.page, totalPages: input.totalPages, outputs: input.outputs });
    for (const sha256 of shas) await saveCachedClinicalProposal(extractionCachePath(input.vaultRoot, sha256, attested.source.mediaType, input.unit.page, attested.parent.clinicalOccurredAt), prepared);
    return "saved";
  });
}

// Only obsolete cache directories are disposable; pending.json and accepted jobs
// remain recovery evidence. The idle owner supplies its existing deadline/wake signal.
export async function pruneSupersededClinicalExtractionCaches(input: {
  vaultRoot: string;
  signal: AbortSignal;
}): Promise<void> {
  input.signal.throwIfAborted();
  const relativeRoot = ".runtime/operations/clinical-records/enrichment";
  const root = await resolveVaultPathOnDisk(input.vaultRoot, relativeRoot);
  let directory;
  try { directory = await opendir(root.absolutePath); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return; throw error; }
  for await (const entry of directory) {
    input.signal.throwIfAborted();
    if (entry.isDirectory() && entry.name.startsWith("extraction-v") && entry.name !== CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY) {
      await removeCacheDirectory(path.join(root.absolutePath, entry.name));
    }
  }

  async function removeCacheDirectory(absolutePath: string): Promise<void> {
    input.signal.throwIfAborted();
    // Disk entry names are opaque: vault path normalization would reinterpret backslashes.
    for await (const entry of await opendir(absolutePath)) {
      input.signal.throwIfAborted();
      if (entry.isDirectory()) {
        await removeCacheDirectory(path.join(absolutePath, entry.name));
      } else {
        // Unlink symlinks themselves; never traverse them or their targets.
        await rm(path.join(absolutePath, entry.name), { force: true });
      }
    }
    input.signal.throwIfAborted();
    await rmdir(absolutePath);
  }
}

/**
 * The bytes a document's facts and extraction are keyed by: a kept summary
 * whose copy differs only in what its renderer restamps keeps the earlier
 * download's, so its cached extraction and existing facts still match.
 */
function documentContentSha(job: Pick<Job, "keptAttachments">, attachmentIndex: number, sha256: string): string {
  return job.keptAttachments?.find((kept) => kept.attachmentIndex === attachmentIndex)?.sha256 ?? sha256;
}

function clinicalDocumentTextWindowCacheSha(windowText: string, mediaWarning: boolean): string {
  return hash(JSON.stringify(["clinical-text-window", windowText, mediaWarning]));
}

/**
 * Shared text-window cache keys for every window of a multi-page text document.
 * Matches `documentCacheIdentity` so cache pruning keeps live window entries.
 */
export function clinicalDocumentTextWindowCacheShas(input: {
  mediaType: string;
  extractedText?: string;
  embeddedMedia?: boolean;
}): string[] {
  const { extractedText } = input;
  if (extractedText === undefined || !isClinicalTextMediaType(input.mediaType)
    || Buffer.byteLength(extractedText, "utf8") > CLINICAL_TEXT_DOCUMENT_MAX_BYTES) return [];
  const first = clinicalDocumentTextWindow(extractedText, 1);
  if (first.totalPages <= 1) return [];
  const shas: string[] = [];
  for (let page = 1; page <= first.totalPages; page++) {
    const window = page === 1 ? first : clinicalDocumentTextWindow(extractedText, page);
    const mediaWarning = input.embeddedMedia === true && page === window.totalPages;
    shas.push(clinicalDocumentTextWindowCacheSha(window.text, mediaWarning));
  }
  return shas;
}

/**
 * The extraction cache keys of one document page: its own bytes first, then
 * any key it shares with other copies. A text document read in several
 * windows gives the model only the window's text, without its file, so a
 * window with the same text, and the same media warning on the last window,
 * is the same extraction whatever download it came from: a regenerated
 * summary whose text did not change, or the unchanged windows of one that did.
 * Every other page lets the model read the file, so it is keyed by its bytes
 * alone, as is text too long to read.
 */
function documentCacheIdentity(job: Pick<Job, "keptAttachments">, attachmentIndex: number, source: { sha256: string; mediaType: string },
  page: number, text: { extractedText?: string; embeddedMedia?: boolean }): { shas: string[]; totalPages?: number } {
  const bytes = documentContentSha(job, attachmentIndex, source.sha256);
  const { extractedText } = text;
  if (extractedText === undefined || !isClinicalTextMediaType(source.mediaType)
    || Buffer.byteLength(extractedText, "utf8") > CLINICAL_TEXT_DOCUMENT_MAX_BYTES) return { shas: [bytes] };
  const window = clinicalDocumentTextWindow(extractedText, page);
  if (window.totalPages === 1) return { shas: [bytes] };
  const mediaWarning = text.embeddedMedia === true && page === window.totalPages;
  return { shas: [bytes, clinicalDocumentTextWindowCacheSha(window.text, mediaWarning)], totalPages: window.totalPages };
}

/**
 * A page's own proposal comes first, since its facts came from it. A window
 * found by its text may come from a copy with another window count, and is
 * saved under this copy's bytes too, so this copy keeps it.
 */
async function readCachedDocumentProposal(vaultRoot: string, cache: ReturnType<typeof documentCacheIdentity>, mediaType: string, page: number, clinicalOccurredAt?: string) {
  for (const [position, sha256] of cache.shas.entries()) {
    const found = await readCachedClinicalProposal(vaultRoot, sha256, mediaType, page, clinicalOccurredAt);
    if (!found) continue;
    const proposal = cache.totalPages === undefined ? found : { ...found, totalPages: cache.totalPages };
    if (position > 0) await saveCachedClinicalProposal(extractionCachePath(vaultRoot, cache.shas[0]!, mediaType, page, clinicalOccurredAt), proposal);
    return proposal;
  }
  return null;
}

/** Writes a cached proposal; without `replace`, the first one saved stays. */
async function saveCachedClinicalProposal(cachePath: string, proposal: ClinicalPreparedProposal, replace = false): Promise<void> {
  if (!replace && await readOptional(cachePath) !== null) return;
  await mkdir(path.dirname(cachePath), { recursive: true, mode: 0o700 });
  await writeJsonFileAtomic(cachePath, proposal, { mode: 0o600 });
}

/**
 * A later read that kept a document's parent leaves the earlier revision
 * active, so the document's facts bind to that revision: the same facts the
 * earlier read produced, and core invalidates them when the parent changes.
 */
function keptClinicalParent<T extends { parentExternalRef: ExternalRef; parentRevision: string }>(job: Job, parent: T): T {
  const kept = job.keptAttachments?.find((candidate) => candidate.attachmentIndex === job.attachmentIndex);
  return kept ? { ...parent, parentRevision: kept.revision, parentExternalRef: { ...parent.parentExternalRef, version: kept.revision }, boundToEarlierRead: true } : parent;
}

/**
 * A cached page that would write no fact finishes here: applying it would
 * write only an empty receipt. That covers facts already live under this
 * parent revision, facts that only match another source's, and held facts,
 * whose holds the job records as the apply would. The check reads current
 * canonical facts, so a fact removed since the earlier apply, or one whose
 * overlapping source was withdrawn, makes the page apply again.
 */
async function acceptCachedClinicalProposal(vaultRoot: string, job: Job, proposal: ClinicalPreparedProposal,
  attested: { parent: Parameters<typeof planClinicalEnrichmentPage>[4]; extractedText?: string }): Promise<ClinicalEnrichmentWork> {
  const plan = await planClinicalEnrichmentPage(vaultRoot, job, proposal, job.source!, attested.parent, attested.extractedText);
  if (plan.accepted.length === 0) {
    job.counts.existing += plan.existing;
    countPlannedHolds(job, plan.holds);
    recordPlannedReasons(job, plan.holds);
    job.totalPages = proposal.totalPages;
    // Like an accepted proposal, a finished page settles any earlier retry.
    job.failures = 0;
    delete job.nextAttemptAt;
    await finishClinicalEnrichmentPage(vaultRoot, job, plan.verifiedIds, proposal.totalPages);
    // Yield after each page so a long cached document cannot hold the cursor.
    return { status: "advance", jobId: job.jobId };
  }
  acceptClinicalProposal(job, proposal);
  await saveJob(vaultRoot, job);
  return { status: "apply", jobId: job.jobId };
}

async function readCachedClinicalProposal(vaultRoot: string, sha256: string, mediaType: string, page: number, clinicalOccurredAt?: string) {
  const proposal = jobSchema.shape.prepared.safeParse(await readOptional(extractionCachePath(vaultRoot, sha256, mediaType, page, clinicalOccurredAt)));
  return proposal.success && proposal.data?.page === page ? proposal.data : null;
}

// Version the cache when extraction semantics change. It is private, disposable
// runtime state; current parent evidence and canonical authority are still checked.
export function clinicalExtractionCacheDirectoryKey(sha256: string, mediaType: string, clinicalOccurredAt?: string): string {
  return hash(JSON.stringify([digestSchema.parse(sha256), mediaType, clinicalOccurredAt ?? null]));
}

function extractionCachePath(vaultRoot: string, sha256: string, mediaType: string, page: number, clinicalOccurredAt?: string): string {
  return path.join(rootPath(vaultRoot), CURRENT_CLINICAL_EXTRACTION_CACHE_DIRECTORY, clinicalExtractionCacheDirectoryKey(sha256, mediaType, clinicalOccurredAt), `${page}.json`);
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function factKey(payload: ClinicalDocumentExtractionPayload) {
  switch (payload.kind) {
    case "measurement": return stable([payload.kind, payload.occurredAt, payload.measurements.map((entry) => stable([entry.metric, entry.value, entry.unit, entry.qualifiers])).sort()]);
    case "test": return stable([payload.kind, payload.occurredAt, payload.specimenType, payload.results?.map((entry) => stable([entry.biomarkerSlug ?? entry.slug, entry.analyte, entry.value, entry.textValue, entry.unit, entry.comparator])).sort() ?? payload.testName]);
    case "clinical_assertion": return stable([payload.kind, payload.occurredAt, payload.assertion, payload.domain, payload.polarity, payload.subject, payload.bodySite, payload.code, payload.codeSystem, payload.assertedOn]);
    case "note": return payload.clinicalFact ? stable([payload.kind, payload.clinicalFact]) : stable(payload);
  }
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function overlap(payload: ClinicalDocumentExtractionPayload, entities: CanonicalEntity[]): "new" | "existing" | "held" {
  const relevant = entities.filter((entity) => entity.kind === payload.kind && entity.occurredAt !== null && Date.parse(entity.occurredAt) === Date.parse(payload.occurredAt));
  if (payload.kind === "clinical_assertion") {
    const fields = ["assertion", "domain", "polarity", "subject", "bodySite", "code", "codeSystem", "assertedOn"] as const;
    return relevant.some((entity) => fields.every((field) => stable(entity.attributes[field]) === stable(payload[field]))) ? "existing" : "new";
  }
  if (payload.kind === "note") {
    if (payload.clinicalFact) return relevant.some((entity) => stable(entity.attributes.clinicalFact) === stable(payload.clinicalFact)) ? "existing" : "new";
    return relevant.some((entity) => stable([entity.attributes.note, entity.attributes.sections]) === stable([payload.note, payload.sections])) ? "existing" : "new";
  }
  if (payload.kind === "test" && !payload.results) return "new";
  const field = payload.kind === "measurement" ? "measurements" : "results";
  const proposed = payload.kind === "measurement" ? payload.measurements : payload.results ?? [];
  const specimenType = payload.kind === "test" ? payload.specimenType : undefined;
  const prior = clinicalValuesForComparison(relevant, field, specimenType);
  let matched = 0;
  for (const entry of proposed) {
    const result = compareClinicalValue(object(entry), prior, field, specimenType);
    if (result === "held") return "held";
    if (result === "existing") matched++;
  }
  return matched === proposed.length ? "existing" : matched > 0 ? "held" : "new";
}

function clinicalValuesForComparison(
  entities: CanonicalEntity[],
  field: "measurements" | "results",
  specimenType: string | undefined,
): Record<string, unknown>[] {
  return entities
    .filter((entity) => !specimenType || !entity.attributes.specimenType || specimenType === entity.attributes.specimenType)
    .flatMap((entity) => Array.isArray(entity.attributes[field])
      ? (entity.attributes[field] as unknown[]).map((value) => ({ ...object(value), specimenType: entity.attributes.specimenType }))
      : []);
}

function compareClinicalValue(
  candidate: Record<string, unknown>,
  prior: Record<string, unknown>[],
  field: "measurements" | "results",
  specimenType: string | undefined,
): "new" | "existing" | "held" {
  const key = field === "measurements" ? "metric" : "analyte";
  const biomarker = candidate.biomarkerSlug ?? candidate.slug;
  const sameMetric = prior.filter((value) =>
    (field === "results" && biomarker !== undefined && (value.biomarkerSlug ?? value.slug) === biomarker)
    || String(value[key]).trim().toLowerCase() === String(candidate[key]).trim().toLowerCase()
  );
  if (sameMetric.length === 0) return "new";
  if (sameMetric.length > 1) return "held";
  const existing = sameMetric[0]!;
  // Display labels do not establish analyte or specimen identity.
  if (field === "results" && (!biomarker || !specimenType || (existing.biomarkerSlug ?? existing.slug) !== biomarker || existing.specimenType !== specimenType)) return "held";
  const comparable = (value: Record<string, unknown>) => stable([value.value, value.textValue, value.unit, value.comparator, value.qualifiers]);
  return comparable(existing) === comparable(candidate) ? "existing" : "held";
}

async function readClinicalDay(vaultRoot: string, day: string) {
  return listCanonicalEntities(vaultRoot, {
    family: "event", kinds: ["measurement", "test", "note", "clinical_assertion"],
    from: day, to: day, limit: 1001,
  });
}

function findExtractedRecord(rows: CanonicalEntity[], externalRef: ExternalRef) {
  const fields = ["system", "resourceType", "resourceId", "facet", "version"] as const;
  return rows.find((row) => {
    const ref = object(row.attributes.externalRef);
    return fields.every((field) => ref[field] === externalRef[field]);
  });
}

function clinicalProposalPayload(
  record: ClinicalDocumentExtractionOutput["records"][number],
  parent: { clinicalOccurredAt?: string; parentRevision: string },
  timeZone: string,
): ClinicalDocumentExtractionPayload | null {
  const payload = record.payload;
  if (!clinicalExtractionDateIsSupported(record, parent.clinicalOccurredAt, timeZone)) return null;
  if (payload.kind === "note" && payload.clinicalFact) {
    return {
      ...payload,
      note: payload.note.trim() || payload.clinicalFact.statement,
      noteType: "clinical_fact",
      occurredAt: payload.clinicalFact.clinicalDate ?? parent.clinicalOccurredAt ?? parent.parentRevision,
    };
  }
  if (record.dateBasis === "document") return payload;
  if (record.dateBasis === "source") {
    // Resolve against this attested parent, including when identical document
    // bytes reused a cached extraction made for another parent.
    return parent.clinicalOccurredAt ? { ...payload, occurredAt: parent.clinicalOccurredAt } : null;
  }
  return null;
}

function clinicalSourceCodings(resource: Record<string, unknown>): Set<string> {
  const codings = new Set<string>();
  const pending: unknown[] = [resource];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    if ("code" in value && typeof value.code === "string") {
      const system = "system" in value ? value.system : undefined;
      codings.add(JSON.stringify([value.code, system]));
    }
    for (const child of Object.values(value)) pending.push(child);
  }
  return codings;
}

function observationQuantity(resource: Record<string, unknown>) {
  if (resource.resourceType !== "Observation" || resource.component) return null;
  const quantity = object(resource.valueQuantity);
  const unit = quantity.code ?? quantity.unit;
  if (typeof quantity.value === "number" && typeof unit === "string" && !quantity.comparator) {
    return { value: quantity.value, unit };
  }
  if (typeof resource.valueString !== "string") return null;
  // A single labeled quantity, excluding ranges and other multi-value text.
  const match = /^[a-z\s:]*?([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-z%][a-z/%]*)\.?$/iu.exec(resource.valueString.trim());
  return match ? { value: Number(match[1]), unit: match[2]! } : null;
}

function matchesObservationQuantity(
  entry: Extract<ClinicalDocumentExtractionPayload, { kind: "measurement" }>["measurements"][number],
  source: { value: number; unit: string },
): boolean {
  if (unitsEquivalent(entry.unit, source.unit)) return entry.value === source.value;
  const actual = normalizeMetricValue({ metricKey: entry.metric, ...source });
  const proposed = normalizeMetricValue({ metricKey: entry.metric, unit: entry.unit, value: entry.value });
  return actual.canonicalValue !== null && actual.canonicalUnit === proposed.canonicalUnit
    && actual.canonicalValue === proposed.canonicalValue;
}

function clinicalResourceEvidence(source: NonNullable<Job["source"]>, text?: string) {
  if (!source.resource) return null;
  const resource = text ? object(JSON.parse(text)) : {};
  return { codings: clinicalSourceCodings(resource), quantity: observationQuantity(resource) };
}

function clinicalTypedFactEvidenceHold(record: ClinicalDocumentExtractionOutput["records"][number], text: string | undefined): string | null {
  if (record.payload.kind !== "note" || !record.payload.clinicalFact) return null;
  if (!record.excerpt || (text !== undefined && (!text.includes(record.excerpt)
    || (record.dateBasis === "document" && (!record.dateEvidence || !text.includes(record.dateEvidence)))))) {
    return "Clinical source fact lacks literal source evidence.";
  }
  return null;
}

function clinicalProposalTags(record: ClinicalDocumentExtractionOutput["records"][number]): string[] {
  const tags = record.dateBasis ? [`clinical-date-${record.dateBasis}`] : [];
  if (record.payload.kind === "note" && record.payload.clinicalFact) tags.push(`clinical-fact-${record.payload.clinicalFact.category}`);
  return tags;
}

function clinicalPageLocator(mediaType: string, page: number): { page?: number } {
  return ["application/pdf", "image/png", "image/jpeg"].includes(mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "") ? { page } : {};
}

function clinicalEvidenceHoldReason(record: ClinicalDocumentExtractionOutput["records"][number], evidence: ReturnType<typeof clinicalResourceEvidence>, text: string | undefined): string | null {
  const typedHold = clinicalTypedFactEvidenceHold(record, text);
  if (typedHold) return typedHold;
  if (!evidence) return null;
  if ((record.payload.kind === "note" && !record.payload.clinicalFact) || !text || !record.excerpt || !text.includes(record.excerpt)
    || (record.dateBasis === "document" && (!record.dateEvidence || !text.includes(record.dateEvidence)))) {
    return "Clinical resource proposal lacks literal source evidence.";
  }
  return clinicalResourcePayloadHold(record.payload, evidence);
}

function clinicalResourcePayloadHold(payload: ClinicalDocumentExtractionPayload, { codings, quantity }: NonNullable<ReturnType<typeof clinicalResourceEvidence>>): string | null {
  if (quantity && payload.kind === "measurement" && payload.measurements.some(entry => !matchesObservationQuantity(entry, quantity))) {
    return "Clinical measurement disagrees with the source observation.";
  }
  if (payload.kind === "note" && payload.clinicalFact?.codings?.some((coding) => !codings.has(JSON.stringify([coding.code, coding.system])))) {
    return "Clinical source fact coding does not match source coding.";
  }
  if (payload.kind === "clinical_assertion" && (payload.code || payload.codeSystem)
    && !codings.has(JSON.stringify([payload.code, payload.codeSystem]))) {
    return "Clinical resource proposal code and system do not match source coding.";
  }
  return null;
}

type PlannedHold = { reason: string; identity: string };

function recordPlannedReasons(job: Job, holds: PlannedHold[]) {
  for (const hold of holds) recordHoldReason(job, hold.reason);
}

// A hold's identity: the source it read, the page, what it held and why.
const holdIdentity = (sourceSha256: string, page: number, subject: string, reason: string) =>
  hash(JSON.stringify([sourceSha256, page, subject, reason]));
const unitSha256 = (
  job: Job,
  source: NonNullable<Job["source"]>,
  parent?: { parentRevision: string; canonicalSourceSha256?: string },
) => source.resource
  ? (parent?.canonicalSourceSha256 ?? source.resource.sha256)
  : documentContentSha(job, job.attachmentIndex, source.sha256);
// Holds are added as a sum of their identities, so units may count in any order
// and the same fact held twice counts twice.
const noHolds = "0".repeat(64);
function addHolds(digest: string, identities: string[]) {
  let sum = BigInt(`0x${digest}`);
  for (const identity of identities) sum = (sum + BigInt(`0x${identity}`)) % (1n << 256n);
  return sum.toString(16).padStart(64, "0");
}

function countPlannedHolds(job: Job, holds: PlannedHold[]) {
  job.counts.held += holds.length;
  if (job.holdsDigest !== undefined) job.holdsDigest = addHolds(job.holdsDigest, holds.map(hold => hold.identity));
}

/** A source whose parent is not eligible is held whole, by its reason. */
function holdIneligibleSource(job: Job, reason: string) {
  if (job.holdsDigest !== undefined) job.holdsDigest = addHolds(job.holdsDigest, [holdIdentity(unitSha256(job, job.source!), 0, "parent", reason)]);
  holdCurrentSource(job, reason);
}

async function planClinicalEnrichmentPage(
  vaultRoot: string,
  job: Job,
  prepared: NonNullable<Job["prepared"]>,
  source: NonNullable<Job["source"]>,
  parent: { parentExternalRef: ExternalRef; parentRevision: string; clinicalOccurredAt?: string; retrievedAt: string; boundToEarlierRead?: boolean; canonicalSourceSha256?: string },
  sourceText?: string,
) {
  const metadata = vaultMetadataSchema.parse(await readVaultMetadataSource(vaultRoot));
  const unmatched: { day: string; facet: string; externalRef: ExternalRef; payload: ClinicalDocumentExtractionPayload; record: ClinicalDocumentExtractionOutput["records"][number] }[] = [];
  const dayReads = new Map<string, CanonicalEntity[]>();
  const accepted: { day: string; externalRef: ExternalRef; decision: ReturnType<typeof eventImportDecisionSchema.parse> }[] = [];
  let existing = 0;
  // Outcomes decided by another source's canonical facts, which a later slice can change.
  let otherSourceOutcomes = 0;
  const holds: PlannedHold[] = [];
  const identities = new Set<string>();
  const verifiedIds: string[] = [];
  const evidence = clinicalResourceEvidence(source, sourceText);
  const sourceSha256 = unitSha256(job, source, parent);
  // A hold names what it holds, so a recheck can tell which facts are held, not just how many.
  const holdFor = (subject: string, reason: string) => {
    holds.push({ reason, identity: holdIdentity(sourceSha256, prepared.page, subject, reason) });
  };
  for (const family of families) {
    const output = clinicalDocumentExtractionOutputSchemaForFamily(family).parse(prepared.outputs[family]);
    if (output.status === "blocked") holdFor(family, `${family}: ${output.reason}`.slice(0, 500));
    for (const record of output.records) {
      const proposed = record.payload;
      // Identity belongs to the frozen proposal, including across a date-policy upgrade.
      const facet = `document-extraction-${hash(`${sourceSha256}\n${family}\n${factKey(proposed)}`)}`;
      const hold = (reason: string) => holdFor(facet, reason);
      const evidenceHold = clinicalEvidenceHoldReason(record, evidence, sourceText);
      if (evidenceHold) {
        hold(evidenceHold); continue;
      }
      const payload = clinicalProposalPayload(record, parent, metadata.timezone);
      if (!payload) { hold("Clinical fact has no supported event date."); continue; }
      const labHold = clinicalEnrichmentLabHoldReason(payload);
      if (labHold) { hold(labHold); continue; }
      const externalRef = { ...parent.parentExternalRef, facet, version: parent.parentRevision };
      if (identities.has(facet)) { existing++; continue; }
      identities.add(facet);
      const day = toLocalDayKey(payload.occurredAt, metadata.timezone);
      if (!dayReads.has(day) && dayReads.size >= 32) { hold("Page exceeds the 32 distinct clinical-date lookup budget."); continue; }
      if (!dayReads.has(day)) dayReads.set(day, await readClinicalDay(vaultRoot, day));
      const rows = dayReads.get(day)!;
      // Source identity lookup precedes overlap checks so crash replay cannot
      // be reclassified when other canonical data arrived in the meantime.
      const replay = findExtractedRecord(rows, externalRef);
      if (replay) { existing++; verifiedIds.push(replay.entityId); continue; }
      unmatched.push({ day, facet, externalRef, payload, record });
    }
  }
  // Facts derived under an earlier read already exist unless a member removed
  // them, and one a member moved to another day or deleted stays as they left
  // it. One batched ledger lookup finds those; a new revision has none to find.
  const stored = parent.boundToEarlierRead && unmatched.length > 0
    ? await findEventsByExternalRefs({ vaultRoot, refs: unmatched.map(({ externalRef: ref }) => ({ system: ref.system,
      resourceType: ref.resourceType, resourceId: ref.resourceId, version: ref.version, facet: ref.facet, includeDeleted: true })) })
    : [];
  const admit = ({ day, facet, externalRef, payload, record }: (typeof unmatched)[number], earlier: (typeof stored)[number] | undefined) => {
    if (earlier) {
      existing++;
      if (earlier.lifecycle?.state !== "deleted") verifiedIds.push(earlier.id);
      return;
    }
    const rows = dayReads.get(day)!;
    const hold = (reason: string) => holdFor(facet, reason);
    if (rows.length >= 501) { otherSourceOutcomes++; return hold("Clinical date exceeds the bounded canonical overlap lookup."); }
    if (!payload.title.trim() || (payload.kind === "note" && !payload.note.trim())) {
      return hold("Clinical fact lacks required non-empty text.");
    }
    const result = overlap(payload, rows);
    if (result !== "new") otherSourceOutcomes++;
    if (result === "existing") { existing++; return; }
    if (result === "held") return hold("Clinical fact overlaps canonical data without a unique equivalent identity.");
    accepted.push({ day, externalRef, decision: eventImportDecisionSchema.parse({ action: "upsert", sourceParent: parent.parentExternalRef, payload: {
      ...payload, tags: clinicalProposalTags(record), source: "import", rawRefs: [source.rawRef],
      evidence: [{ rawRef: source.rawRef, ...clinicalPageLocator(source.mediaType, prepared.page), ...((record.dateEvidence ?? record.excerpt) ? { excerpt: [record.dateEvidence, record.excerpt].filter(Boolean).join(" · ").slice(0, 500) } : {}) }],
      externalRef,
    } }) });
  };
  unmatched.forEach((entry, index) => admit(entry, stored[index]));
  return { accepted, existing, otherSourceOutcomes, holds, verifiedIds };
}

async function readbackClinicalEnrichmentPage(
  vaultRoot: string,
  accepted: Awaited<ReturnType<typeof planClinicalEnrichmentPage>>["accepted"],
) {
  const verifiedIds: string[] = [];
  for (const day of new Set(accepted.map((entry) => entry.day))) {
    const rows = await readClinicalDay(vaultRoot, day);
    for (const entry of accepted.filter((value) => value.day === day)) {
      const stored = findExtractedRecord(rows, entry.externalRef);
      if (!stored) throw new Error("Clinical enrichment canonical readback did not prove the accepted record.");
      verifiedIds.push(stored.entityId);
    }
  }
  return verifiedIds;
}

function enrichmentReceiptIdentity(job: Job, attested: Awaited<ReturnType<typeof attestSource>>): ClinicalChangeReceiptIdentity {
  const { manifest, sourceId } = attested;
  const batch = "batch" in manifest ? manifest.batch : undefined;
  return {
    connectionId: manifest.connectionId, runId: batch?.runId ?? manifest.retrievalJobId,
    unit: { kind: "enrichment", batch: batch?.index ?? 0, jobId: job.jobId, sourceId, page: job.page },
    inputDigest: hash(stable([sourceId, job.source, job.prepared])),
  };
}

/** Applies only host-attributed, previously frozen proposals; retries replay the same source keys. */
export async function applyClinicalEnrichmentProposals(input: { vaultRoot: string; jobId: string }) {
  return locked(input.vaultRoot, () => withCanonicalWriteLock(input.vaultRoot, async () => {
    const job = await readJob(input.vaultRoot, input.jobId);
    if (job.status !== "prepared" || !job.prepared || !job.source) throw new Error("Clinical enrichment has no accepted proposals to apply.");
    const attested = await attestSource(input.vaultRoot, job);
    const identity = enrichmentReceiptIdentity(job, attested);
    const saved = await readClinicalChangeReceipt(input.vaultRoot, identity);
    let acceptedJobCommitted = saved !== null;
    const ensureAcceptedJobCommitted = async () => {
      if (acceptedJobCommitted) return;
      await commitAcceptedJob(input.vaultRoot, job.jobId);
      acceptedJobCommitted = true;
    };
    const completeHeld = async (reason: string) => {
      await ensureAcceptedJobCommitted();
      const receipt = saved ?? (await importEventBatch({
        vaultRoot: input.vaultRoot, apply: true, decisions: [], receiptIdentity: identity,
      })).receipt;
      return holdPreparedClinicalDocument(input.vaultRoot, job, reason, receipt);
    };
    if (!attested.parent.eligible) {
      return completeHeld(attested.parent.reason ?? "Clinical document parent is not eligible.");
    }
    const { accepted, existing, holds, verifiedIds } = await planClinicalEnrichmentPage(input.vaultRoot, job, job.prepared, job.source, attested.parent, attested.extractedText);
    recordPlannedReasons(job, holds);
    let canonical;
    try {
      await ensureAcceptedJobCommitted();
      canonical = saved ? null : await importEventBatch({
        vaultRoot: input.vaultRoot, apply: true, receiptIdentity: identity, decisions: accepted.map((entry) => entry.decision),
      });
    } catch (error) {
      if (isVaultError(error) && (error.code === "EVENT_SOURCE_PARENT_WITHDRAWN" || error.code === "EVENT_SOURCE_PARENT_STALE")) {
        return completeHeld("Clinical document parent was withdrawn or replaced by a newer revision.");
      }
      throw error;
    }
    if (saved && accepted.length) {
      // A completed page cannot publish proposals that became eligible on retry.
      const reason = "Previously completed clinical page no longer matches current canonical facts.";
      job.counts.held += accepted.length;
      recordHoldReason(job, reason);
    } else {
      verifiedIds.push(...await readbackClinicalEnrichmentPage(input.vaultRoot, accepted));
    }
    countPlannedHolds(job, holds);
    job.counts.created += canonical?.createdCount ?? 0;
    job.counts.existing += existing + (canonical?.skippedExistingCount ?? 0);
    const readback = await finishClinicalEnrichmentPage(input.vaultRoot, job, verifiedIds, job.prepared.totalPages);
    return { receipt: saved ?? canonical!.receipt, canonical: accepted.length ? canonical : null, counts: job.counts, readback };
  }));
}

async function finishClinicalEnrichmentPage(vaultRoot: string, job: Job, verifiedIds: string[], totalPages: number) {
  job.counts.pages++;
  job.lastReadback = { eventIds: verifiedIds, verifiedCount: verifiedIds.length };
  if (job.page >= totalPages) {
    advanceClinicalSource(job);
    job.page = 1;
    job.counts.documents++;
    delete job.source;
    delete job.totalPages;
  } else {
    job.page++;
  }
  delete job.prepared;
  job.status = "pending";
  await saveJob(vaultRoot, job);
  return job.lastReadback;
}

async function holdPreparedClinicalDocument(vaultRoot: string, job: Job, reason: string, receipt: ClinicalChangeReceipt) {
  holdIneligibleSource(job, reason);
  delete job.prepared;
  job.status = "pending";
  job.lastReadback = { eventIds: [], verifiedCount: 0 };
  await saveJob(vaultRoot, job);
  return { receipt, canonical: null, counts: job.counts, readback: job.lastReadback };
}

type RecheckedEnrichment = {
  pages: number;
  documents: number;
  held: number;
  existing: number;
  otherSourceOutcomes: number;
  holdsDigest: string;
};

/**
 * Replan the retained sources against current facts without advancing the terminal job.
 * `scheduledRepeat` says a later whole-history retrieval of this connection rechecks the page.
 */
export async function terminalClinicalEnrichmentCovers(vaultRoot: string, manifestPath: string, jobId: string,
  sources: ClinicalStructuredSource[], keptAttachments: ClinicalKeptAttachment[] = [], scheduledRepeat = false) {
  try {
    const job = await readJob(vaultRoot, jobId);
    if ((job.status !== "complete" && job.status !== "blocked") || job.root.manifestPath !== manifestPath) return false;
    if (job.status === "blocked" && job.reason !== finishedWithHolds) return false;
    const reads = await readJobSources(vaultRoot, job);
    const priorSources = job.structuredSources ?? [];
    const sourceKeys = new Set(priorSources.map(stable));
    if (!sources.every(source => sourceKeys.has(stable(source)))) return false;

    // A completed job can use the active keep directly. A blocked job must
    // first prove the hold belonged to that same parent and cached proposal.
    if (job.status === "complete") job.keptAttachments = [...keptAttachments, ...(job.keptAttachments ?? [])];
    const attachments = reads.manifest.documentAttachments ?? [];
    const downloaded = attachments.flatMap((item, attachmentIndex) => item.status === "downloaded" ? [{ attachmentIndex }] : []);
    const units = [...downloaded, ...priorSources.map((_, resourceIndex) => ({ resourceIndex }))];
    // The caller matched every fresh attachment outcome to the retained manifest.
    const checked: RecheckedEnrichment = {
      pages: 0, documents: 0, held: attachments.length - downloaded.length, existing: 0, otherSourceOutcomes: 0, holdsDigest: noHolds,
    };
    for (const locator of units) {
      const kept = "attachmentIndex" in locator ? keptAttachments.find(item => item.attachmentIndex === locator.attachmentIndex) : undefined;
      if (!await recheckClinicalUnit(vaultRoot, { ...job, ...locator }, reads, locator, checked, kept)) return false;
    }
    return terminalOutcomeMatches(job, checked, scheduledRepeat);
  } catch {
    // Missing or unreadable proof leaves the new retrieval to ordinary admission.
    return false;
  }
}

function terminalOutcomeMatches(job: Job, checked: RecheckedEnrichment, scheduledRepeat: boolean) {
  if (checked.pages !== job.counts.pages || checked.held !== job.counts.held) return false;
  // A later slice of this retrieval can withdraw the other source's fact. Without
  // reuse the fresh job plans after the whole retrieval. With reuse only the next
  // whole-history retrieval rechecks it: the next daily check, or a week later for
  // a dated window. A one-time import never runs one, so only daily sync reuses it.
  if (checked.otherSourceOutcomes && !scheduledRepeat) return false;
  if (job.status === "complete") return checked.held === 0;
  // Every hold a recheck can reproduce counts in the digest by what it held and
  // why. The same holds mean no held fact or source traded places with one that
  // succeeded or with another hold; anything else fails the recheck or the count.
  // A blocked job from before the digest proves nothing, so its page publishes once more.
  return job.holdsDigest !== undefined && checked.held > 0 && checked.documents === job.counts.documents
    && checked.existing === job.counts.existing + job.counts.created && checked.holdsDigest === job.holdsDigest;
}

async function recheckClinicalUnit(vaultRoot: string, job: Job, reads: ClinicalJobReads,
  locator: ClinicalExtractionUnit["locator"], checked: RecheckedEnrichment, kept?: ClinicalKeptAttachment) {
  const { parent, source, extractedText } = await attestClinicalUnitSource(vaultRoot, job, reads, locator);
  const sha256 = unitSha256(job, source, parent);
  if (kept && (parent.parentRevision !== kept.revision || sha256 !== (kept.sha256 ?? source.sha256))) return false;
  if (!parent.eligible) {
    if (!parent.reason) return false;
    checked.held++;
    checked.holdsDigest = addHolds(checked.holdsDigest, [holdIdentity(sha256, 0, "parent", parent.reason)]);
    return true;
  }
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    const proposal = await readCachedClinicalProposal(vaultRoot, sha256, source.mediaType, page, parent.clinicalOccurredAt);
    if (!proposal || (page > 1 && proposal.totalPages !== totalPages)) return false;
    totalPages = proposal.totalPages;
    if (source.resource && totalPages !== 1) return false;
    // Reuse retains this parent. Look up moved and member-deleted facts by identity as on a kept read.
    const plan = await planClinicalEnrichmentPage(vaultRoot, job, proposal, source, { ...parent, boundToEarlierRead: true }, extractedText);
    if (plan.accepted.length) return false;
    checked.pages++;
    checked.existing += plan.existing;
    checked.otherSourceOutcomes += plan.otherSourceOutcomes;
    checked.held += plan.holds.length;
    checked.holdsDigest = addHolds(checked.holdsDigest, plan.holds.map(hold => hold.identity));
  }
  checked.documents++;
  return true;
}

export async function readClinicalEnrichmentStatus(input: { vaultRoot: string; jobId: string }) {
  const job = await readJob(input.vaultRoot, input.jobId);
  return { status: job.status, counts: job.counts, nextAttemptAt: job.nextAttemptAt, reason: job.reason, holdReasons: job.holdReasons };
}

/**
 * A failure settles only while the job's cursor still points at the failed
 * unit, and holds it by the unit's own kind. The kind comes from the manifest,
 * never from a source the apply wake may not have initialized yet. Null means
 * the cursor moved; undefined means the caller named no unit.
 */
async function settledCursorKind(vaultRoot: string, job: Job, cursorRef: string | undefined): Promise<boolean | undefined | null> {
  if (cursorRef === undefined) return undefined;
  if (job.status !== "pending") return null;
  const manifest = await readJobManifest(vaultRoot, job);
  const attachmentCount = "documentAttachments" in manifest ? manifest.documentAttachments?.length ?? 0 : 0;
  return jobCursorRef(job, attachmentCount) === cursorRef ? cursorRef.startsWith("resource:") : null;
}

export async function deferClinicalEnrichment(input: { vaultRoot: string; jobId: string; reason: string; nextAttemptAt: string; cursorRef?: string }) {
  return locked(input.vaultRoot, async () => {
    const job = await readJob(input.vaultRoot, input.jobId);
    const structured = await settledCursorKind(input.vaultRoot, job, input.cursorRef);
    if (structured === null) return { status: job.status, nextAttemptAt: job.nextAttemptAt };
    if (job.status !== "pending") throw new Error("Only unprepared clinical enrichment can defer extraction.");
    job.failures++;
    job.reason = input.reason;
    if (job.failures >= 3) holdCurrentSource(job, "Clinical extraction exceeded three provider attempts.", structured);
    else job.nextAttemptAt = input.nextAttemptAt;
    await saveJob(input.vaultRoot, job);
    return { status: job.status, nextAttemptAt: job.nextAttemptAt };
  });
}

function recordHoldReason(job: Job, reason: string) {
  if (!job.holdReasons.includes(reason)) job.holdReasons = [...job.holdReasons, reason].slice(-maxHoldReasons);
}

function holdCurrentSource(job: Job, reason: string, structured?: boolean) {
  job.counts.held++;
  recordHoldReason(job, reason);
  advanceClinicalSource(job, structured);
  job.page = 1;
  job.failures = 0;
  delete job.source;
  delete job.totalPages;
  delete job.nextAttemptAt;
}

export async function blockClinicalEnrichment(input: { vaultRoot: string; jobId: string; reason: string; cursorRef?: string }): Promise<void> {
  await locked(input.vaultRoot, async () => {
    const job = await readJob(input.vaultRoot, input.jobId);
    if (job.status === "complete") return;
    const structured = await settledCursorKind(input.vaultRoot, job, input.cursorRef);
    if (structured === null) return;
    if (job.status === "prepared") throw new Error("Accepted clinical enrichment proposals must be applied before blocking.");
    job.reason = input.reason;
    holdCurrentSource(job, input.reason, structured);
    await saveJob(input.vaultRoot, job);
  });
}

function advanceClinicalSource(job: Job, structured = Boolean(job.source?.resource)): void {
  if (structured) job.resourceIndex = (job.resourceIndex ?? 0) + 1;
  else job.attachmentIndex++;
}
