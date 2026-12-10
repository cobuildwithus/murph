import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  CLINICAL_RAW_RETIREMENT_FILENAME, clinicalFhirResourceText, clinicalRawPathSchema, clinicalRawRetirementSchema,
  extractEpicSmokingPeriodEndStamp, indexClinicalFhirResources, indexClinicalResourcesForComparison, sameClinicalComparisonResource,
  type ClinicalComparisonResource, type ClinicalDocumentAttachment, type ClinicalRawManifest, type ClinicalRawRetirement,
} from "@murphai/clinical-records";
import { compareIsoTimestampsAscending, isWritableIsoDateTime, type EventImportDecision, type EventRecord } from "@murphai/contracts";
import { findEventsByExternalRefs, readAttestedClinicalManifest, readAttestedClinicalPage, readBoundedClinicalFile } from "@murphai/core";

import { clinicalDocumentContentDigest, isRerenderedClinicalDocument } from "./clinical-document-content.ts";

export { readAttestedClinicalPage } from "@murphai/core";

type SourceBinding = Pick<ClinicalRawManifest, "connectionId" | "sourceSystem" | "fhirBaseUrlHash" | "patientIdHash">;
type Evidence = NonNullable<EventRecord["evidence"]>[number];
type DownloadedAttachment = Extract<ClinicalDocumentAttachment, { status: "downloaded" }>;
type AttestedManifest = { manifest: ClinicalRawManifest; manifestPath: string; manifestSha256: string };
/**
 * A document attachment of this retrieval whose parent kept an earlier revision
 * with the same content. `sha256` names the earlier download's bytes when this
 * copy differs only in what its renderer restamps: the facts and extraction stay
 * keyed by those bytes, so the unchanged document is not read again.
 */
export type ClinicalKeptAttachment = { attachmentIndex: number; revision: string; sha256?: string };
type KeptDocument = { index: number; sha256?: string };
/** A record a later read kept, with the documents it downloaded again. */
export type ClinicalKeptSource = { recordId: string; attachments: ClinicalKeptAttachment[] };
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export interface AttestedClinicalSourceResource {
  comparison: ClinicalComparisonResource;
  resource: Record<string, unknown>;
  /** SHA-256 of `clinicalFhirResourceText(resource)` for structured enrichment identity binding. */
  textSha256: string;
}

/** Lossless comparison records of the resources a record's evidence names. Unattested, over-nested, or ambiguous sources have none. */
export function createClinicalSourceComparisons(
  vaultRoot: string,
  binding: SourceBinding,
  manifests: (rawRef: string) => Promise<AttestedManifest> = clinicalManifestReader(vaultRoot, binding),
) {
  const pages = new Map<string, Promise<{
    comparisons: ReturnType<typeof indexClinicalResourcesForComparison>;
    resources: ReturnType<typeof indexClinicalFhirResources>;
  } | null>>();
  return async (evidence: Evidence): Promise<AttestedClinicalSourceResource | undefined> => {
    const [resourceType] = evidence.sourceLabel?.split("/") ?? [];
    if (!evidence.rawRef || !resourceType) return undefined;
    const key = `${resourceType}\n${evidence.rawRef}`;
    if (!pages.has(key)) {
      pages.set(key, Promise.all([
        manifests(evidence.rawRef),
        readAttestedClinicalPage(vaultRoot, evidence.rawRef, binding, resourceType),
      ]).then(([attested, page]) => {
        const text = page.toString("utf8");
        return {
          comparisons: indexClinicalResourcesForComparison(text, {
            fetchedAt: attested.manifest.fetchedAt,
            sourceSystem: attested.manifest.sourceSystem,
            excludeMeta: true,
          }),
          resources: indexClinicalFhirResources(text),
        };
      }, () => null));
    }
    const loaded = await pages.get(key);
    const label = evidence.sourceLabel ?? "";
    const comparison = loaded?.comparisons.get(label);
    const resource = loaded?.resources.get(label);
    if (!comparison || !resource) return undefined;
    return { comparison, resource, textSha256: sha256(clinicalFhirResourceText(resource)) };
  };
}

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MAX_RETIREMENT_BYTES = 1024 * 1024;

/** Whether a download is rendered again on each download, by the query that returned it and its media type. */
function rerendered({ manifest }: AttestedManifest, attachment: DownloadedAttachment): boolean {
  const page = manifest.resourceFiles.find((file) => file.sha256 === attachment.parentPageSha256 && file.resourceType === attachment.resourceType);
  return page !== undefined && "queryScopeId" in page && isRerenderedClinicalDocument(page.queryScopeId, attachment.mediaType);
}

type DocumentDigests = (attested: AttestedManifest, attachment: DownloadedAttachment, allowRetired?: boolean) => Promise<string | null>;

const isMissingFileError = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

/** The batch's bound retirement record, or null when missing, invalid, or bound to another manifest. */
async function readAttestedRetirement(vaultRoot: string, attested: AttestedManifest): Promise<ClinicalRawRetirement | null> {
  const pathOfRecord = path.posix.join(path.posix.dirname(attested.manifestPath), CLINICAL_RAW_RETIREMENT_FILENAME);
  try {
    const bytes = await readBoundedClinicalFile(vaultRoot, pathOfRecord, MAX_RETIREMENT_BYTES, "retirement");
    const record = clinicalRawRetirementSchema.parse(JSON.parse(bytes.toString("utf8")));
    return record.manifestSha256 === attested.manifestSha256 ? record : null;
  } catch {
    return null;
  }
}

/** Content digest recorded when an earlier copy was retired, or null unless the record binds this manifest and path unambiguously. */
async function readRetiredDocumentDigest(
  retirements: Map<string, Promise<ClinicalRawRetirement | null>>,
  vaultRoot: string,
  attested: AttestedManifest,
  attachment: DownloadedAttachment,
): Promise<string | null> {
  const shared = (attested.manifest.documentAttachments ?? [])
    .filter((candidate): candidate is DownloadedAttachment => candidate.status === "downloaded" && candidate.relativePath === attachment.relativePath);
  if (shared.some((candidate) => candidate.mediaType !== attachment.mediaType)) return null;
  const key = `${attested.manifestPath}\n${attested.manifestSha256}`;
  if (!retirements.has(key)) retirements.set(key, readAttestedRetirement(vaultRoot, attested));
  const record = await retirements.get(key)!;
  if (!record?.contentDigests || !record.files.includes(attachment.relativePath)) return null;
  return Object.hasOwn(record.contentDigests, attachment.relativePath) ? record.contentDigests[attachment.relativePath]! : null;
}

/** Content digests of downloaded documents, each read once per import and checked against its manifest hash. */
function clinicalDocumentDigests(vaultRoot: string): DocumentDigests {
  const digests = new Map<string, Promise<string | null>>();
  const retirements = new Map<string, Promise<ClinicalRawRetirement | null>>();
  return (attested, attachment, allowRetired = false) => {
    const rawRef = path.posix.join(path.posix.dirname(attested.manifestPath), attachment.relativePath);
    const key = `${allowRetired ? "r" : "d"}\n${rawRef}\n${attachment.sha256}\n${attachment.mediaType}`;
    if (!digests.has(key)) {
      digests.set(key, readBoundedClinicalFile(vaultRoot, rawRef, MAX_DOCUMENT_BYTES, "document")
        .then((bytes) => {
          if (sha256(bytes) !== attachment.sha256) throw new Error("Clinical document integrity mismatch.");
          return clinicalDocumentContentDigest(bytes, attachment.mediaType);
        }, (error) => {
          if (allowRetired && isMissingFileError(error)) return readRetiredDocumentDigest(retirements, vaultRoot, attested, attachment);
          throw error;
        }));
    }
    return digests.get(key)!;
  };
}

// Any extraction can read a document's original bytes, so equal facts need equal
// bytes. The one exception is a rendered clinical summary or note whose two
// copies differ only in the stamps its renderer puts on each download: the
// copy's own ids, version, generation time and citation anchors, never
// clinical content.
async function sameClinicalDocument(digests: DocumentDigests, earlier: { attested: AttestedManifest; attachment: ClinicalDocumentAttachment },
  current: { attested: AttestedManifest; attachment: DownloadedAttachment }): Promise<boolean> {
  const [before, after] = [earlier.attachment, current.attachment];
  if (before.status !== "downloaded" || before.mediaType !== after.mediaType) return false;
  if (before.sha256 === after.sha256) return before.byteLength === after.byteLength;
  if (!rerendered(earlier.attested, before) || !rerendered(current.attested, after)) return false;
  const [a, b] = await Promise.all([digests(earlier.attested, before, true), digests(current.attested, after, false)]);
  return a !== null && a === b;
}

/** The attachments the evidence page itself offered for its resource, so two revisions in one retrieval stay apart. */
function attachmentsOf({ manifest, manifestPath }: AttestedManifest, evidence: Evidence) {
  const page = manifest.resourceFiles.find((file) => path.posix.join(path.posix.dirname(manifestPath), file.relativePath) === evidence.rawRef);
  return page ? (manifest.documentAttachments ?? []).filter((attachment) => attachment.parentPageSha256 === page.sha256
    && `${attachment.resourceType}/${attachment.resourceId}` === evidence.sourceLabel) : null;
}

/**
 * The manifest positions of the attachments this retrieval downloaded for one
 * cited resource, when each has the content the active record's retrieval
 * downloaded at the same position, with the earlier bytes when they differ. A
 * download that failed this time is not compared, as before: the record's own
 * content then decides whether it stays.
 */
async function keptClinicalAttachments(digests: DocumentDigests, manifests: (rawRef: string) => Promise<AttestedManifest>,
  before: Evidence, after: Evidence): Promise<KeptDocument[] | null> {
  const current = await manifests(after.rawRef!);
  const offered = attachmentsOf(current, after);
  const downloaded = offered?.filter((attachment) => attachment.status === "downloaded") ?? [];
  if (!offered || downloaded.length === 0) return offered ? [] : null;
  const priorManifest = await manifests(before.rawRef!);
  const prior = attachmentsOf(priorManifest, before);
  const kept: KeptDocument[] = [];
  for (const attachment of downloaded) {
    const earlier = prior?.filter((candidate) => candidate.attachmentIndex === attachment.attachmentIndex) ?? [];
    const identity = earlier[0]?.status === "downloaded" ? earlier[0].sha256 : undefined;
    if (!identity || earlier.some((candidate) => candidate.status !== "downloaded" || candidate.sha256 !== identity)) return null;
    if (!await sameClinicalDocument(digests, { attested: priorManifest, attachment: earlier[0]! }, { attested: current, attachment })) return null;
    kept.push({ index: current.manifest.documentAttachments!.indexOf(attachment), ...(identity !== attachment.sha256 ? { sha256: identity } : {}) });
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
  const prove = clinicalKeepProof(input.vaultRoot, input.manifest);
  let unchangedCount = 0;
  const decisions: EventImportDecision[] = [];
  const kept: ClinicalKeptSource[] = [];
  for (const decision of input.decisions) {
    const record = stored.get(decision);
    const check = record ? sourceCheck(record, decision) : null;
    const proof = check ? await prove(record!, decision, check === "later-read") : null;
    if (check === "later-read" && !proof) {
      const { retrievalRevision: _unproven, ...superseding } = decision;
      decisions.push(superseding);
    } else if (check === "same-revision-rendering" && proof) {
      unchangedCount++;
    } else {
      if (check === "later-read" && proof?.length) kept.push({ recordId: record!.id, attachments: proof });
      decisions.push(decision);
    }
  }
  return { decisions, unchangedCount, kept };
}

const OBSERVATION_SOURCE_NOTE_PREFIX =
  "Original source observation. Values and codes are preserved without metric normalization or inferred units.\n\n";
const SPLIT_SOURCE_NOTE_PLACEHOLDER =
  "The complete provider record is retained in the ordered sections below.";

function storedNoteMatchesAttestedSmokingEnd(record: EventRecord, attestedEarlierEnd: string): boolean {
  if (record.kind !== "note" || record.noteType !== "fhir_observation_source" || !record.externalRef?.version) {
    return true;
  }
  const body = record.sections
    ? (record.note === SPLIT_SOURCE_NOTE_PLACEHOLDER
        && record.sections.every((section, index) => section.kind === "other" && section.heading === `Provider record — part ${index + 1}`)
        ? record.sections.map((section) => section.text).join("") : null)
    : record.note;
  if (!body?.startsWith(OBSERVATION_SOURCE_NOTE_PREFIX)) return false;
  const stamp = extractEpicSmokingPeriodEndStamp(
    body.slice(OBSERVATION_SOURCE_NOTE_PREFIX.length),
    { fetchedAt: record.externalRef.version, sourceSystem: "epic-fhir" },
  );
  return stamp !== null && stamp.end === attestedEarlierEnd;
}

/**
 * Proves that a read leaves a stored record's sources, and so its facts,
 * unchanged: the documents it kept, bound to that record's revision, or null.
 * Sources without documents prove with an empty list.
 */
function clinicalKeepProof(vaultRoot: string, manifest: ClinicalRawManifest) {
  const manifests = clinicalManifestReader(vaultRoot, manifest);
  const readSource = createClinicalSourceComparisons(vaultRoot, manifest, manifests);
  const digests = clinicalDocumentDigests(vaultRoot);
  return async (
    record: EventRecord,
    decision: EventImportDecision,
    allowRetrievalProgression: boolean,
  ): Promise<ClinicalKeptAttachment[] | null> => {
    const before = (record.evidence ?? []).filter((item) => item.sourceLabel?.includes("/"));
    const after = decisionEvidence(decision).filter((item) => item.sourceLabel?.includes("/"));
    if (!isDeepStrictEqual(before.map((item) => item.sourceLabel), after.map((item) => item.sourceLabel))) return null;
    const documents: KeptDocument[] = [];
    for (const [index, item] of after.entries()) {
      const [earlierSource, currentSource] = await Promise.all([readSource(before[index]!), readSource(item)]);
      if (!earlierSource || !currentSource) return null;
      const sameSource = allowRetrievalProgression
        ? sameClinicalComparisonResource(earlierSource.comparison, currentSource.comparison)
        : earlierSource.comparison.exact === currentSource.comparison.exact;
      if (!sameSource) return null;
      if (allowRetrievalProgression && earlierSource.comparison.exact !== currentSource.comparison.exact
        && earlierSource.comparison.epicSmokingPeriodEnd
        && !storedNoteMatchesAttestedSmokingEnd(record, earlierSource.comparison.epicSmokingPeriodEnd.end)) {
        return null;
      }
      const kept = await keptClinicalAttachments(digests, manifests, before[index]!, item).catch(() => null);
      if (!kept) return null;
      documents.push(...kept);
    }
    const revision = record.externalRef?.version;
    if (documents.length > 0 && (!revision || !keepsLiveRecord(record, decision))) return null;
    return documents.map(({ index, sha256: earlier }) => ({ attachmentIndex: index, revision: revision!, ...(earlier ? { sha256: earlier } : {}) }));
  };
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
 * A replayed import rebuilds its kept list. The committed run wrote every later
 * read it could not prove, so a later read it left unwritten kept the earlier
 * record. A live record must still prove the keep, as a fresh read would: one
 * corrected in between, or whose earlier download is unreadable, is not kept,
 * and its facts take the later read as a sync would. A record a member deleted
 * binds its facts to its own revision, so core withholds them instead of
 * publishing them under a revision that was never imported.
 */
export async function keptClinicalSourcesOnReplay(input: {
  vaultRoot: string; decisions: EventImportDecision[]; manifest: ClinicalRawManifest; receipt: { changes: readonly { eventId: string }[] };
}): Promise<ClinicalKeptSource[]> {
  const written = new Set(input.receipt.changes.map((change) => change.eventId));
  const stored = await readStoredRecords(input.vaultRoot, input.decisions);
  const prove = clinicalKeepProof(input.vaultRoot, input.manifest);
  const manifests = clinicalManifestReader(input.vaultRoot, input.manifest);
  const kept: ClinicalKeptSource[] = [];
  for (const decision of input.decisions) {
    const record = stored.get(decision);
    const revision = record && !written.has(record.id) ? keptRevision(record, decision) : undefined;
    if (!revision) continue;
    const attachments = record!.lifecycle?.state === "deleted"
      ? await withheldAttachments(manifests, decision, revision)
      : await prove(record!, decision, true);
    if (attachments?.length) kept.push({ recordId: record!.id, attachments });
  }
  return kept;
}

/** The earlier revision a later read claimed to leave in place, if it is one. */
function keptRevision(record: EventRecord, decision: EventImportDecision): string | undefined {
  const revision = record.externalRef?.version;
  const version = decisionRef(decision)?.version;
  if (decision.action !== "upsert" || !decision.retrievalRevision || !revision || !version || !isWritableIsoDateTime(revision)) return undefined;
  return compareIsoTimestampsAscending(version, revision) > 0 ? revision : undefined;
}

// Every document this read downloaded, bound to the deleted record's revision.
async function withheldAttachments(manifests: (rawRef: string) => Promise<AttestedManifest>, decision: EventImportDecision, revision: string) {
  const attachments: ClinicalKeptAttachment[] = [];
  for (const item of decisionEvidence(decision).filter((evidence) => evidence.rawRef && evidence.sourceLabel?.includes("/"))) {
    const current = await manifests(item.rawRef!);
    for (const attachment of attachmentsOf(current, item) ?? []) {
      if (attachment.status === "downloaded") attachments.push({ attachmentIndex: current.manifest.documentAttachments!.indexOf(attachment), revision });
    }
  }
  return attachments;
}

function clinicalManifestReader(vaultRoot: string, binding: SourceBinding) {
  const reads = new Map<string, Promise<AttestedManifest>>();
  return (rawRef: string) => {
    const key = clinicalRawPathSchema.parse(rawRef).split("/").slice(0, 5).join("/");
    if (!reads.has(key)) reads.set(key, readAttestedClinicalManifest(vaultRoot, rawRef, binding));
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
