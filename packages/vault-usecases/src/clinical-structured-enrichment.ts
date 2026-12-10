import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, classifyClinicalFhirSourceRevision, clinicalFhirResourceText, clinicalFhirResourceExtractionText,
  clinicalRawPathSchema, externalRefForFhir, hashClinicalFhirPatientId, indexClinicalFhirResources,
  indexClinicalResourcesForComparison, normalizeClinicalFhirPatientReference, resolveClinicalFhirSourceRevision,
  sameClinicalComparisonResource, type ClinicalComparisonResource, type ClinicalImportPlan, type ClinicalRawManifest,
} from "@murphai/clinical-records";
import { compareIsoTimestampsAscending, isWritableIsoDateTime } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { findEventByExternalRef, resolveVaultPathOnDisk } from "@murphai/core";

import { readPageOnce, type ClinicalPageReads } from "./clinical-page-reads.ts";
import { createClinicalSourceComparisons } from "./clinical-source-resources.ts";

export const clinicalStructuredSourceSchema = z.object({
  rawRef: clinicalRawPathSchema,
  resourceType: z.string().min(1).max(100),
  resourceId: z.string().min(1).max(200),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
export type ClinicalStructuredSource = z.infer<typeof clinicalStructuredSourceSchema>;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Select only parser-owned source notes, never already structured facts or safety holds. */
export function clinicalStructuredSources(plan: ClinicalImportPlan, pages: ReadonlyMap<string, string>): ClinicalStructuredSource[] {
  const indexes = new Map<string, ReturnType<typeof indexClinicalFhirResources>>();
  return plan.decisions.flatMap((decision) => {
    if (decision.action !== "upsert" || decision.payload.kind !== "note"
      || !decision.payload.noteType?.startsWith("fhir_")) return [];
    const resourceType = decision.payload.evidence?.[0]?.sourceLabel?.split("/")[0];
    if (!resourceType || ["DocumentReference", "DiagnosticReport"].includes(resourceType)) return [];
    const rawRef = decision.payload.evidence?.[0]?.rawRef;
    const resourceId = decision.payload.externalRef?.resourceId;
    const content = rawRef ? pages.get(rawRef) : undefined;
    if (!rawRef || !resourceId || !content) return [];
    if (!indexes.has(rawRef)) indexes.set(rawRef, indexClinicalFhirResources(content));
    const resource = indexes.get(rawRef)!.get(`${resourceType}/${resourceId}`);
    if (!resource) return [];
    const text = clinicalFhirResourceText(resource);
    if (Buffer.byteLength(text) > 600_000) return [];
    return [{ rawRef, resourceType, resourceId, sha256: hash(text) }];
  });
}

/** Parsed resource pages of one job, so a caller reading many of its sources parses each page once. */
export type ClinicalStructuredPages = ClinicalPageReads<{
  absolutePath: string;
  byteLength: number;
  resources: ReturnType<typeof indexClinicalFhirResources>;
  comparisons: ReturnType<typeof indexClinicalResourcesForComparison>;
}>;

/**
 * What a structured source's manifest-bound bytes fix: its resource, revision
 * and clinical date. It reads no canonical state.
 */
export async function readClinicalStructuredSourceFile(input: {
  vaultRoot: string; manifestPath: string; manifest: ClinicalRawManifest; source: ClinicalStructuredSource; pages?: ClinicalStructuredPages;
}) {
  const source = clinicalStructuredSourceSchema.parse(input.source);
  const files = input.manifest.resourceFiles.filter((file) => file.resourceType === source.resourceType
    && path.posix.join(path.posix.dirname(input.manifestPath), file.relativePath) === source.rawRef);
  if (files.length !== 1) throw new Error("Clinical structured source is not manifest-bound.");
  const page = await readPageOnce(
    input.pages,
    `${source.rawRef}\n${files[0]!.sha256}\n${input.manifest.fetchedAt}\n${input.manifest.sourceSystem}`,
    () => readClinicalStructuredPage(input.vaultRoot, source.rawRef, files[0]!.sha256, input.manifest),
  );
  const label = `${source.resourceType}/${source.resourceId}`;
  const resource = page.resources.get(label);
  if (!resource) throw new Error("Clinical resource selection is not unique.");
  const comparison = page.comparisons.get(label) ?? undefined;
  const text = clinicalFhirResourceText(resource);
  if (Buffer.byteLength(text) > 600_000 || hash(text) !== source.sha256) throw new Error("Clinical structured resource integrity mismatch.");
  const subject = object(resource.subject) ? resource.subject : object(resource.patient) ? resource.patient : undefined;
  const patient = typeof subject?.reference === "string" ? normalizeClinicalFhirPatientReference({
    fhirBaseUrlHash: input.manifest.fhirBaseUrlHash, reference: subject.reference,
  }) : null;
  if (!patient || hashClinicalFhirPatientId(patient) !== input.manifest.patientIdHash) throw new Error("Clinical structured patient binding mismatch.");
  const lastUpdated = object(resource.meta) ? resource.meta.lastUpdated : undefined;
  const revision = resolveClinicalFhirSourceRevision({ lastUpdated, fetchedAt: input.manifest.fetchedAt, sourceSystem: input.manifest.sourceSystem });
  if (!revision) throw new Error("Clinical structured revision is unavailable.");
  const ref = externalRefForFhir({ connectionId: input.manifest.connectionId, sourceSystem: input.manifest.sourceSystem,
    fhirBaseUrlHash: input.manifest.fhirBaseUrlHash, patientIdHash: input.manifest.patientIdHash,
    resourceType: source.resourceType, resourceId: source.resourceId, version: revision });
  return { source, resource, comparison, ref, revision, retrievalDated: classifyClinicalFhirSourceRevision(lastUpdated).source === "batch",
    documentPath: page.absolutePath, mediaType: "application/fhir+json" as const, clinicalOccurredAt: clinicalDate(resource),
    stored: { rawRef: source.rawRef, sha256: files[0]!.sha256, byteLength: page.byteLength } };
}

async function readClinicalStructuredPage(
  vaultRoot: string,
  rawRef: string,
  sha256: string,
  manifest: Pick<ClinicalRawManifest, "fetchedAt" | "sourceSystem">,
) {
  const resolved = await resolveVaultPathOnDisk(vaultRoot, rawRef);
  const info = await stat(resolved.absolutePath);
  if (!info.isFile() || info.size > CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES) throw new Error("Clinical structured page exceeds its bound.");
  const bytes = await readFile(resolved.absolutePath);
  if (bytes.length > CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES || hash(bytes) !== sha256) throw new Error("Clinical structured page integrity mismatch.");
  const text = bytes.toString("utf8");
  return {
    absolutePath: resolved.absolutePath,
    byteLength: bytes.length,
    resources: indexClinicalFhirResources(text),
    comparisons: indexClinicalResourcesForComparison(text, {
      fetchedAt: manifest.fetchedAt,
      sourceSystem: manifest.sourceSystem,
      excludeMeta: true,
    }),
  };
}

/** Bind one model assignment to immutable source bytes and a still-active canonical source note. */
export async function attestClinicalStructuredSource(input: Parameters<typeof readClinicalStructuredSourceFile>[0]) {
  const file = await readClinicalStructuredSourceFile(input);
  const { source, ref, revision } = file;
  const active = await readActiveClinicalSourceRevision({ vaultRoot: input.vaultRoot, manifest: input.manifest, source, ref,
    comparison: file.comparison, retrievalDated: file.retrievalDated });
  const parentRevision = active?.revision ?? revision;
  return { documentPath: file.documentPath, extractedText: active?.canonicalExtractedText ?? clinicalFhirResourceExtractionText(file.resource),
    source: { ...file.stored, mediaType: file.mediaType, resource: source },
    parent: { eligible: active !== undefined, reason: active !== undefined ? undefined : "Clinical structured source parent is withdrawn, changed or unavailable.",
      parentExternalRef: { ...ref, version: parentRevision }, parentRevision, retrievedAt: input.manifest.fetchedAt,
      ...(active !== undefined && active.revision !== revision ? { boundToEarlierRead: true } : {}),
      ...(active?.canonicalSourceSha256 ? { canonicalSourceSha256: active.canonicalSourceSha256 } : {}),
      clinicalOccurredAt: file.clinicalOccurredAt } };
}

/**
 * The parent revision derived facts bind to, or undefined when the source note
 * is withdrawn or was replaced by a newer revision. A later retrieval that reads
 * the same source leaves the earlier revision active, so a retrieval-dated
 * source binds to it only when the parent's stored resource equals this one.
 * When a kept earlier revision had a different verbatim `source.sha256` (such as
 * a restamped Epic Smoking Status `effectivePeriod.end`), `canonicalSourceSha256`
 * carries the active parent's text digest so cache lookup and derived-fact facets
 * stay bound to the earlier revision instead of re-extracting or resurrecting facts.
 */
function readCurrentStructuredParent(
  parent: Awaited<ReturnType<typeof findEventByExternalRef>>,
  source: Pick<ClinicalStructuredSource, "resourceType" | "resourceId">,
) {
  if (!parent || parent.kind !== "note" || parent.noteType?.startsWith("fhir_") !== true
    || ["DocumentReference", "DiagnosticReport"].includes(source.resourceType)
    || parent.lifecycle?.state === "deleted") {
    return null;
  }
  const active = parent.externalRef?.version;
  const evidence = parent.evidence?.find((item) => item.sourceLabel === `${source.resourceType}/${source.resourceId}`);
  return active && evidence ? { active, evidence } : null;
}

export async function readActiveClinicalSourceRevision(input: { vaultRoot: string; manifest: ClinicalRawManifest;
  source: ClinicalStructuredSource; ref: ReturnType<typeof externalRefForFhir>; comparison?: ClinicalComparisonResource; retrievalDated: boolean;
}): Promise<{ revision: string; canonicalSourceSha256?: string; canonicalExtractedText?: string } | undefined> {
  const { source, ref } = input;
  const { version: _version, ...identity } = ref;
  const parent = await findEventByExternalRef({ vaultRoot: input.vaultRoot, ...identity, facet: null, includeDeleted: true });
  const current = readCurrentStructuredParent(parent, source);
  if (!current) return undefined;
  if (current.active === ref.version) return { revision: current.active };
  const earlier = input.retrievalDated && isWritableIsoDateTime(current.active)
    && compareIsoTimestampsAscending(current.active, ref.version) < 0;
  if (!earlier || !input.comparison) return undefined;
  const activeSource = await createClinicalSourceComparisons(input.vaultRoot, input.manifest)(current.evidence);
  if (!activeSource || !sameClinicalComparisonResource(activeSource.comparison, input.comparison)) return undefined;
  // Carry the active parent's source identity and extraction text ONLY for an attested
  // Epic smoking-status forward progression whose verbatim bytes moved.
  const restampedEpicSmoking = activeSource.comparison.exact !== input.comparison.exact
    && activeSource.comparison.epicSmokingPeriodEnd !== undefined
    && input.comparison.epicSmokingPeriodEnd !== undefined
    && activeSource.textSha256 !== source.sha256;
  return {
    revision: current.active,
    ...(restampedEpicSmoking
      ? {
          canonicalSourceSha256: activeSource.textSha256,
          canonicalExtractedText: clinicalFhirResourceExtractionText(activeSource.resource),
        }
      : {}),
  };
}

function clinicalDate(resource: Record<string, unknown>): string | undefined {
  const keys = resource.resourceType === "Observation" ? ["effectiveDateTime"]
    : ["recordedDate", "authoredOn", "dateAsserted", "whenHandedOver", "whenPrepared", "occurrenceDateTime", "performedDateTime", "effectiveDateTime", "date", "startDate", "recorded"];
  for (const key of keys) {
    const value = resource[key];
    if (typeof value === "string" && isWritableIsoDateTime(value)) return new Date(value).toISOString();
  }
  for (const key of ["period", "effectivePeriod", "performedPeriod", "occurrencePeriod"]) {
    const period = resource[key];
    if (object(period) && typeof period.start === "string" && isWritableIsoDateTime(period.start)) return new Date(period.start).toISOString();
  }
  return undefined;
}
