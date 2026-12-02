import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

import {
  CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE,
  clinicalDocumentAttachmentKey,
  clinicalDocumentParentEligibility,
  clinicalRawManifestSchema,
  decodeClinicalDocumentBase64,
  externalRefForFhir,
  hashClinicalDocumentBytes,
  hashClinicalFhirPatientId,
  listClinicalFhirAttachments,
  normalizeClinicalFhirPatientReference,
  rawRefForClinicalManifestFile,
  resolveClinicalFhirSourceRevision,
  type ClinicalDocumentAttachment,
  type ClinicalRawManifest,
} from "@murphai/clinical-records";
import { resolveVaultPathOnDisk } from "@murphai/core";
import { isWritableIsoDateTime } from "@murphai/contracts";

import { readPageOnce, type ClinicalPageReads } from "./clinical-page-reads.ts";

const MAX_PARENT_PAGE_BYTES = 5 * 1024 * 1024;
type DownloadedAttachment = Extract<ClinicalDocumentAttachment, { status: "downloaded" }>;
const invalidParent = () => new Error("Clinical enrichment parent failed source attestation.");
/** Parsed parent pages of one job, so a caller reading many of its attachments parses each page once. */
export type ClinicalParentPages = ClinicalPageReads<Record<string, unknown>[]>;

/** Resolve one immutable manifest-bound parent without requiring successful source-note extraction. */
export async function readClinicalEnrichmentParentEligibility(input: {
  vaultRoot: string;
  manifestPath: string;
  manifest: ClinicalRawManifest;
  attachment: DownloadedAttachment;
  parentPages?: ClinicalParentPages;
}) {
  const manifest = clinicalRawManifestSchema.parse(input.manifest);
  const attachment = manifest.documentAttachments?.find((candidate) =>
    clinicalDocumentAttachmentKey(candidate) === clinicalDocumentAttachmentKey(input.attachment));
  if (attachment?.status !== "downloaded" || attachment.sha256 !== input.attachment.sha256
    || attachment.relativePath !== input.attachment.relativePath || attachment.mediaType !== input.attachment.mediaType
    || attachment.byteLength !== input.attachment.byteLength) throw invalidParent();
  const parent = await readAttestedParent({ ...input, manifest, attachment });
  validateParentPatient(parent, manifest);
  const hasInlineContent = validateParentAttachment(parent, attachment);
  // Same revision rule as the importer: an absent `meta.lastUpdated` binds the
  // parent to the retrieval batch, so derived facets match the imported parent.
  const revision = resolveClinicalFhirSourceRevision({
    sourceSystem: manifest.sourceSystem,
    lastUpdated: isRecord(parent.meta) ? parent.meta.lastUpdated : undefined, fetchedAt: manifest.fetchedAt });
  if (revision === undefined) throw invalidParent();
  const parentExternalRef = externalRefForFhir({ connectionId: manifest.connectionId, fhirBaseUrlHash: manifest.fhirBaseUrlHash,
    patientIdHash: manifest.patientIdHash, sourceSystem: manifest.sourceSystem,
    resourceType: attachment.resourceType, resourceId: attachment.resourceId, version: revision });
  const eligibility = clinicalDocumentParentEligibility({ resourceType: attachment.resourceType,
    status: parent.status, docStatus: parent.docStatus });
  return { eligible: eligibility.action === "eligible", ...("reason" in eligibility ? { reason: eligibility.reason } : {}),
    parentExternalRef, parentRevision: revision, hasInlineContent,
    clinicalOccurredAt: readParentClinicalDate(parent), retrievedAt: manifest.fetchedAt };
}

function readParentClinicalDate(parent: Record<string, unknown>): string | undefined {
  // Match the canonical importer's readClinicalOccurredAt contract. In
  // particular, an effective date must not silently fall back to issue time.
  const effective = "effectiveDateTime" in parent || "effectivePeriod" in parent;
  const value = effective
    ? (typeof parent.effectiveDateTime === "string" && parent.effectiveDateTime.trim() ? parent.effectiveDateTime : undefined) ?? (isRecord(parent.effectivePeriod) ? parent.effectivePeriod.start : undefined)
    : parent.resourceType === "DocumentReference" ? parent.date : parent.issued;
  return typeof value === "string" && isWritableIsoDateTime(value) ? new Date(value).toISOString() : undefined;
}

async function readAttestedParent(input: {
  vaultRoot: string; manifestPath: string; manifest: ClinicalRawManifest; attachment: DownloadedAttachment; parentPages?: ClinicalParentPages;
}) {
  const files = input.manifest.resourceFiles.filter((file) => file.sha256 === input.attachment.parentPageSha256
    && file.resourceType === input.attachment.resourceType);
  if (files.length !== 1) throw invalidParent();
  const parentPageRawRef = rawRefForClinicalManifestFile({ manifestPath: input.manifestPath, resourceFile: files[0]! });
  const page = await readPageOnce(input.parentPages, `${parentPageRawRef}\n${input.attachment.parentPageSha256}`,
    () => readParentPage(input.vaultRoot, parentPageRawRef, input.attachment.parentPageSha256));
  const parents = page.filter((resource) =>
    resource.resourceType === input.attachment.resourceType && resource.id === input.attachment.resourceId);
  if (parents.length !== 1) throw invalidParent();
  return parents[0]!;
}

async function readParentPage(vaultRoot: string, rawRef: string, sha256: string): Promise<Record<string, unknown>[]> {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, rawRef);
  const metadata = await stat(resolved.absolutePath);
  if (!metadata.isFile() || metadata.size > MAX_PARENT_PAGE_BYTES) throw invalidParent();
  const bytes = await readFile(resolved.absolutePath);
  if (bytes.length > MAX_PARENT_PAGE_BYTES || createHash("sha256").update(bytes).digest("hex") !== sha256) throw invalidParent();
  const bundle: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isRecord(bundle) || bundle.resourceType !== "Bundle" || !Array.isArray(bundle.entry)
    || bundle.entry.length > CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE) throw invalidParent();
  return bundle.entry.flatMap((entry: unknown) => isRecord(entry) && isRecord(entry.resource) ? [entry.resource] : []);
}

function validateParentPatient(parent: Record<string, unknown>, manifest: ClinicalRawManifest): void {
  const reference = isRecord(parent.subject) ? parent.subject.reference : undefined;
  const patientId = typeof reference === "string" ? normalizeClinicalFhirPatientReference({
    fhirBaseUrlHash: manifest.fhirBaseUrlHash, reference,
  }) : null;
  if (!patientId || hashClinicalFhirPatientId(patientId) !== manifest.patientIdHash) throw invalidParent();
}

function validateParentAttachment(parent: Record<string, unknown>, attachment: DownloadedAttachment): boolean {
  const source = listClinicalFhirAttachments(parent)[attachment.attachmentIndex];
  if (!source || (!source.data && !source.url)) throw invalidParent();
  if (source.data) {
    const bytes = decodeClinicalDocumentBase64(source.data);
    if (!bytes || hashClinicalDocumentBytes(bytes) !== attachment.sha256) throw invalidParent();
  }
  return Boolean(source.data);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
