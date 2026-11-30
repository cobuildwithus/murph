import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, clinicalFhirResourceText, clinicalRawManifestSchema, clinicalRawPathSchema,
  indexClinicalFhirResources, type ClinicalDocumentAttachment, type ClinicalRawManifest,
} from "@murphai/clinical-records";
import { compareIsoTimestampsAscending, isWritableIsoDateTime, type EventImportDecision, type EventRecord } from "@murphai/contracts";
import { findEventsByExternalRefs, resolveVaultPathOnDisk } from "@murphai/core";

type SourceBinding = Pick<ClinicalRawManifest, "sourceSystem" | "fhirBaseUrlHash" | "patientIdHash">;
type Evidence = NonNullable<EventRecord["evidence"]>[number];
type DownloadedAttachment = Extract<ClinicalDocumentAttachment, { status: "downloaded" }>;
type AttestedManifest = { manifest: ClinicalRawManifest; manifestPath: string };
/** A document attachment of this retrieval whose parent kept an earlier revision with the same bytes. */
export type ClinicalKeptAttachment = { attachmentIndex: number; revision: string };
/** A record a later read kept, with the documents it downloaded again. */
export type ClinicalKeptSource = { recordId: string; attachments: ClinicalKeptAttachment[] };
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

async function readBounded(vaultRoot: string, rawRef: string, maxBytes: number, label: string) {
  const file = await resolveVaultPathOnDisk(vaultRoot, clinicalRawPathSchema.parse(rawRef));
  const info = await stat(file.absolutePath);
  if (!info.isFile() || info.size > maxBytes) throw new Error(`Clinical ${label} evidence exceeds its bound.`);
  const bytes = await readFile(file.absolutePath);
  if (bytes.length > maxBytes) throw new Error(`Clinical ${label} evidence exceeds its bound.`);
  return bytes;
}

/** The manifest of the retrieval that wrote one raw file, checked against the current source binding. */
async function readAttestedClinicalManifest(vaultRoot: string, rawRef: string, binding: SourceBinding, label = "source"): Promise<AttestedManifest> {
  const parts = clinicalRawPathSchema.parse(rawRef).split("/");
  const manifestPath = `${parts.slice(0, 5).join("/")}/manifest.json`;
  const manifest = clinicalRawManifestSchema.parse(JSON.parse((await readBounded(vaultRoot, manifestPath, 4 * 1024 * 1024, label)).toString("utf8")));
  if (parts[3] !== manifest.connectionId || parts[4] !== manifest.retrievalJobId
    || manifest.sourceSystem !== binding.sourceSystem || manifest.fhirBaseUrlHash !== binding.fhirBaseUrlHash
    || manifest.patientIdHash !== binding.patientIdHash) throw new Error(`Clinical ${label} source binding is invalid.`);
  return { manifest, manifestPath };
}

/** Read one immutable raw page, checked against its own manifest and the current source binding. */
export async function readAttestedClinicalPage(vaultRoot: string, rawRef: string, binding: SourceBinding, resourceType: string, label = "source") {
  const { manifest, manifestPath } = await readAttestedClinicalManifest(vaultRoot, rawRef, binding, label);
  const files = manifest.resourceFiles.filter((file) => file.resourceType === resourceType
    && path.posix.join(path.posix.dirname(manifestPath), file.relativePath) === rawRef);
  if (files.length !== 1) throw new Error(`Clinical ${label} page is not manifest-bound.`);
  const page = await readBounded(vaultRoot, rawRef, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, label);
  if (sha256(page) !== files[0]!.sha256) throw new Error(`Clinical ${label} page integrity mismatch.`);
  return page;
}

/** Everything in a source resource except `meta`, which carries no clinical content. */
export function clinicalSourceDigest(resource: Record<string, unknown>): string {
  const { meta: _meta, ...content } = resource;
  return sha256(clinicalFhirResourceText(content));
}

/** Digests of the resources a record's evidence names. Unattested or ambiguous sources have none. */
export function createClinicalSourceDigests(vaultRoot: string, binding: SourceBinding) {
  const pages = new Map<string, Promise<ReturnType<typeof indexClinicalFhirResources> | null>>();
  return async (evidence: Evidence): Promise<string | undefined> => {
    const [resourceType] = evidence.sourceLabel?.split("/") ?? [];
    if (!evidence.rawRef || !resourceType) return undefined;
    const key = `${resourceType}\n${evidence.rawRef}`;
    if (!pages.has(key)) {
      pages.set(key, readAttestedClinicalPage(vaultRoot, evidence.rawRef, binding, resourceType)
        .then((page) => indexClinicalFhirResources(page.toString("utf8")), () => null));
    }
    const resource = (await pages.get(key))?.get(evidence.sourceLabel ?? "");
    return resource ? clinicalSourceDigest(resource) : undefined;
  };
}

// Any extraction can read a document's original bytes, so only equal bytes
// derive equal facts: markup a provider regenerates on each download is a change.
const sameClinicalDocument = (earlier: ClinicalDocumentAttachment, current: DownloadedAttachment) => earlier.status === "downloaded"
  && earlier.sha256 === current.sha256 && earlier.byteLength === current.byteLength && earlier.mediaType === current.mediaType;

/** The attachments the evidence page itself offered for its resource, so two revisions in one retrieval stay apart. */
function attachmentsOf({ manifest, manifestPath }: AttestedManifest, evidence: Evidence) {
  const page = manifest.resourceFiles.find((file) => path.posix.join(path.posix.dirname(manifestPath), file.relativePath) === evidence.rawRef);
  return page ? (manifest.documentAttachments ?? []).filter((attachment) => attachment.parentPageSha256 === page.sha256
    && `${attachment.resourceType}/${attachment.resourceId}` === evidence.sourceLabel) : null;
}

/**
 * The manifest positions of the attachments this retrieval downloaded for one
 * cited resource, when each has the bytes the active record's retrieval
 * downloaded at the same position. A download that failed this time is not
 * compared, as before: the record's own content then decides whether it stays.
 */
async function keptClinicalAttachments(manifests: (rawRef: string) => Promise<AttestedManifest>, before: Evidence, after: Evidence): Promise<number[] | null> {
  const current = await manifests(after.rawRef!);
  const offered = attachmentsOf(current, after);
  const downloaded = offered?.filter((attachment) => attachment.status === "downloaded") ?? [];
  if (!offered || downloaded.length === 0) return offered ? [] : null;
  const prior = attachmentsOf(await manifests(before.rawRef!), before);
  const kept: number[] = [];
  for (const attachment of downloaded) {
    const earlier = prior?.filter((candidate) => candidate.attachmentIndex === attachment.attachmentIndex) ?? [];
    if (earlier.length === 0 || !earlier.every((candidate) => sameClinicalDocument(candidate, attachment))) return null;
    kept.push(current.manifest.documentAttachments!.indexOf(attachment));
  }
  return kept;
}

// Enrichment binds a kept document's facts to the kept record, so it must
// still be a live record of the kind this read renders.
const keepsLiveRecord = (record: EventRecord, decision: EventImportDecision) => decision.action === "upsert"
  && record.lifecycle?.state !== "deleted" && record.kind === decision.payload.kind
  && ("noteType" in record ? record.noteType : undefined) === ("noteType" in decision.payload ? decision.payload.noteType : undefined);

type Upsert = Extract<EventImportDecision, { action: "upsert" }>;
const decisionRef = (decision: EventImportDecision) => decision.action === "upsert" ? decision.payload.externalRef : decision.externalRef;
const decisionEvidence = (decision: EventImportDecision) => (decision.action === "upsert" ? decision.payload.evidence : decision.evidence) ?? [];
// Source notes whose whole text renders the provider resource. Documents also
// depend on attachment bytes, so their parents never take the rendering path.
const isSourceNote = (noteType: string | undefined) => noteType?.startsWith("fhir_") === true
  && !["fhir_document_reference", "fhir_diagnostic_report"].includes(noteType);

/**
 * Called under the canonical lock, before core reconciles the batch. A later
 * read may leave the active record in place only when every resource it cites
 * equals the active record's stored resource, excluding `meta`, and every
 * document it downloaded has the bytes of the active record's documents, which
 * must be a live record of the same kind: derived facts read more of the source
 * than the canonical record shows. An
 * unproven retrieval-dated read therefore supersedes, which also invalidates
 * its facts. At the same revision, an unchanged source note whose rendering
 * changed keeps its stored note instead of conflicting; the next source
 * revision renders it. `kept` names each proven later read's record and
 * documents; core still decides whether that record stays.
 */
export async function confirmUnchangedClinicalSources(input: {
  vaultRoot: string;
  decisions: EventImportDecision[];
  manifest: ClinicalRawManifest;
}): Promise<{ decisions: EventImportDecision[]; unchangedCount: number; kept: ClinicalKeptSource[] }> {
  const stored = await readStoredRecords(input.vaultRoot, input.decisions);
  const digest = createClinicalSourceDigests(input.vaultRoot, input.manifest);
  const manifests = clinicalManifestReader(input.vaultRoot, input.manifest);
  const sameSources = async (record: EventRecord, decision: EventImportDecision): Promise<number[] | null> => {
    const before = (record.evidence ?? []).filter((item) => item.sourceLabel?.includes("/"));
    const after = decisionEvidence(decision).filter((item) => item.sourceLabel?.includes("/"));
    if (!isDeepStrictEqual(before.map((item) => item.sourceLabel), after.map((item) => item.sourceLabel))) return null;
    const attachments: number[] = [];
    for (const [index, item] of after.entries()) {
      const current = await digest(item);
      if (!current || current !== await digest(before[index]!)) return null;
      const documents = await keptClinicalAttachments(manifests, before[index]!, item).catch(() => null);
      if (!documents) return null;
      attachments.push(...documents);
    }
    return attachments;
  };

  let unchangedCount = 0;
  const decisions: EventImportDecision[] = [];
  const kept: ClinicalKeptSource[] = [];
  for (const decision of input.decisions) {
    const record = stored.get(decision);
    const check = record ? sourceCheck(record, decision) : null;
    const sources = check ? await sameSources(record!, decision) : null;
    const proof = sources?.length && !keepsLiveRecord(record!, decision) ? null : sources;
    if (check === "later-read" && !proof) {
      const { retrievalRevision: _unproven, ...superseding } = decision;
      decisions.push(superseding);
    } else if (check === "same-revision-rendering" && proof) {
      unchangedCount++;
    } else {
      const revision = record?.externalRef?.version;
      if (check === "later-read" && proof?.length && revision) {
        kept.push({ recordId: record!.id, attachments: proof.map((attachmentIndex) => ({ attachmentIndex, revision })) });
      }
      decisions.push(decision);
    }
  }
  return { decisions, unchangedCount, kept };
}

/** Core lists every record it writes; a proven later read it did not write kept its record. */
export function keptClinicalSources(
  kept: readonly ClinicalKeptSource[],
  result: { eventIds: readonly string[]; retractedEventIds: readonly string[] },
): ClinicalKeptSource[] {
  const written = new Set([...result.eventIds, ...result.retractedEventIds]);
  return kept.filter(({ recordId }) => !written.has(recordId));
}

/**
 * A replayed import binds documents as its committed run did. That run wrote
 * every later read it could not prove, so a later read it left unwritten kept
 * the earlier record, whose revision the facts bind to even if a member has
 * since deleted it: core then withholds them instead of publishing them under a
 * revision that was never imported.
 */
export async function keptClinicalSourcesOnReplay(input: {
  vaultRoot: string; decisions: EventImportDecision[]; manifest: ClinicalRawManifest; receipt: { changes: readonly { eventId: string }[] };
}): Promise<ClinicalKeptSource[]> {
  const written = new Set(input.receipt.changes.map((change) => change.eventId));
  const stored = await readStoredRecords(input.vaultRoot, input.decisions);
  const manifests = clinicalManifestReader(input.vaultRoot, input.manifest);
  const kept: ClinicalKeptSource[] = [];
  for (const decision of input.decisions) {
    const record = stored.get(decision);
    const revision = record?.externalRef?.version;
    const version = decisionRef(decision)?.version;
    if (!record || !revision || !version || written.has(record.id) || decision.action !== "upsert" || !decision.retrievalRevision
      || !isWritableIsoDateTime(revision) || compareIsoTimestampsAscending(version, revision) <= 0) continue;
    const attachments: ClinicalKeptAttachment[] = [];
    for (const item of decisionEvidence(decision).filter((evidence) => evidence.rawRef && evidence.sourceLabel?.includes("/"))) {
      const current = await manifests(item.rawRef!);
      for (const attachment of attachmentsOf(current, item) ?? []) {
        if (attachment.status === "downloaded") attachments.push({ attachmentIndex: current.manifest.documentAttachments!.indexOf(attachment), revision });
      }
    }
    if (attachments.length > 0) kept.push({ recordId: record.id, attachments });
  }
  return kept;
}

function clinicalManifestReader(vaultRoot: string, manifest: ClinicalRawManifest) {
  const reads = new Map<string, Promise<AttestedManifest>>();
  return (rawRef: string) => {
    const key = clinicalRawPathSchema.parse(rawRef).split("/").slice(0, 5).join("/");
    if (!reads.has(key)) reads.set(key, readAttestedClinicalManifest(vaultRoot, rawRef, manifest));
    return reads.get(key)!;
  };
}

/** The active record for each versioned, facet-free decision, read in one batched lookup. */
async function readStoredRecords(vaultRoot: string, decisions: readonly EventImportDecision[]) {
  const candidates = decisions.flatMap((decision) => {
    const ref = decisionRef(decision);
    return ref?.version && !ref.facet ? [{ decision, ref }] : [];
  });
  const records = await findEventsByExternalRefs({ vaultRoot, refs: candidates.map(({ ref }) =>
    ({ system: ref.system, resourceType: ref.resourceType, resourceId: ref.resourceId, facet: null, includeDeleted: true })) });
  const stored = new Map<EventImportDecision, EventRecord>();
  candidates.forEach(({ decision }, index) => { if (records[index]) stored.set(decision, records[index]); });
  return stored;
}

/** Which decisions need source equality before core sees them. */
function sourceCheck(record: EventRecord, decision: EventImportDecision): "later-read" | "same-revision-rendering" | null {
  const version = record.externalRef?.version;
  const ref = decisionRef(decision);
  if (!version || !ref?.version || !isWritableIsoDateTime(version)) return null;
  const order = compareIsoTimestampsAscending(ref.version, version);
  // Core uses the mark only to keep a live record, or an already withdrawn one.
  const withdrawn = record.lifecycle?.state === "deleted";
  if (order > 0 && decision.retrievalRevision && (decision.action === "upsert") !== withdrawn) return "later-read";
  return order === 0 && decision.action === "upsert" && rendersDifferently(record, decision) ? "same-revision-rendering" : null;
}

function rendersDifferently(record: EventRecord, decision: Upsert): boolean {
  const { payload } = decision;
  return record.lifecycle?.state !== "deleted" && record.kind === "note" && payload.kind === "note"
    && isSourceNote(record.noteType) && payload.noteType === record.noteType
    && !isDeepStrictEqual([payload.note, payload.sections], [record.note, record.sections]);
}
