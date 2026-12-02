import * as z from "@murphai/contracts/zod-runtime";
import { externalRefSchema } from "@murphai/contracts";
import { fhirResourceTypeToSlug, clinicalFhirResourceTypeSchema, clinicalRawPathSchema, clinicalSourceSystemSchema } from "@murphai/clinical-records";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const source = z.enum([...clinicalSourceSystemSchema.options, "apple-health-fhir"]);
const count = z.number().int().nonnegative();
const binding = z.object({
  representation: z.literal("original-json-v1"),
  sourceSystem: source, connectionId: z.string().min(1),
  fhirBaseUrlHash: digest, patientIdHash: digest,
  manifestPath: clinicalRawPathSchema, manifestSha256: digest,
});
const parent = z.object({
  type: clinicalFhirResourceTypeSchema, id: z.string().min(1), version: z.string().min(1),
  rawRef: clinicalRawPathSchema, pageSha256: digest, contentSha256: digest,
  system: z.string().min(1),
});
export const clinicalProofLocator = binding.extend(parent.shape);
export const clinicalRetrievalBinding = binding.extend({ parents: z.array(parent) });
export const clinicalWitness = z.object({ direct: clinicalProofLocator, apple: clinicalProofLocator });
export const clinicalNoticeChange = z.object({
  action: z.enum(["created", "superseded", "retracted"]), eventId: z.string().min(1),
  revision: z.number().int().positive(), externalRef: externalRefSchema,
});
export const clinicalFrozenPresentation = z.object({
  createdCount: count, supersededCount: count, retractedCount: count, labResultCount: count, reviewDecisionCount: count,
  visibleChanges: z.array(clinicalNoticeChange),
});
export type ClinicalProofLocator = z.infer<typeof clinicalProofLocator>;
export type ClinicalRetrievalBinding = z.infer<typeof clinicalRetrievalBinding>;
export type ClinicalWitness = z.infer<typeof clinicalWitness>;
export type ClinicalFrozenPresentation = z.infer<typeof clinicalFrozenPresentation>;

type ParentRef = Pick<z.infer<typeof externalRefSchema>, "system" | "resourceType" | "resourceId" | "facet">;

export function clinicalRefKey(ref: ParentRef): string {
  return JSON.stringify([ref.system, ref.resourceType, ref.resourceId, ref.facet ?? null]);
}

export function clinicalParentRef(parent: Pick<ClinicalProofLocator, "system" | "type" | "id">) {
  return { system: parent.system, resourceType: fhirResourceTypeToSlug(parent.type), resourceId: parent.id };
}

export function clinicalLineageKey(parent: Pick<ClinicalProofLocator, "system" | "type" | "id">): string {
  return clinicalRefKey(clinicalParentRef(parent));
}

export function clinicalMatchKey(parent: ClinicalProofLocator): string {
  return JSON.stringify([parent.fhirBaseUrlHash, parent.patientIdHash, parent.type, parent.id, parent.version, parent.contentSha256]);
}
