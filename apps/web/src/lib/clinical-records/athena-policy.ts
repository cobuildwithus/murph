import type { AthenaProviderDirectoryEntry } from "./provider-directory-artifact";
import { createHash } from "node:crypto";
import {
  clinicalFhirRetrievalPlanSchema, type ClinicalFhirRetrievalPlan, type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";

// Each query is an athenaOne FHIR R4 patient read or a patient-scoped search.
// Daily refreshes replay the same bounded, paginated families with the existing
// source revision de-duplication. Observation searches require a category.
const queries: ReadonlyArray<{
  id: string;
  resourceType: ClinicalFhirRetrievalSlice["resourceType"];
  filter?: readonly [string, string];
}> = [
  { id: "patient", resourceType: "Patient" },
  { id: "encounters", resourceType: "Encounter" },
  { id: "conditions", resourceType: "Condition" },
  { id: "allergies", resourceType: "AllergyIntolerance" },
  { id: "immunizations", resourceType: "Immunization" },
  { id: "procedures", resourceType: "Procedure" },
  { id: "prescriptions", resourceType: "MedicationRequest", filter: ["intent", "order"] },
  { id: "labs", resourceType: "Observation", filter: ["category", "laboratory"] },
  { id: "vitals", resourceType: "Observation", filter: ["category", "vital-signs"] },
];

export const ATHENA_RESOURCE_TYPES = [...new Set(queries.map(query => query.resourceType))];

export const ATHENA_INTEGRATION = "athena-phr-r4";

type AthenaPractice = Pick<AthenaProviderDirectoryEntry, "brandName" | "fhirBaseUrl" | "facilities" | "aliases">;
export const ATHENA_ENTRY_DEFAULTS = { sourceSystem: "athena-fhir", policyId: ATHENA_INTEGRATION, requestedBaseScopes: ["openid", "launch/patient"],
  resourceTypes: ATHENA_RESOURCE_TYPES } as const;

export function isAthenaProductionBase(base: string): boolean {
  return /^https:\/\/api\.platform\.athenahealth\.com\/[0-9]{1,12}\/brand\/[0-9]{1,12}\/csg\/[0-9]{1,12}\/fhir\/r4$/u.test(base);
}

export function athenaPracticeId(base: string): string {
  return "athena-" + createHash("sha256").update(base).digest("hex").slice(0, 20);
}

export function buildAthenaProviderEntry(practice: AthenaPractice): AthenaProviderDirectoryEntry {
  if (!isAthenaProductionBase(practice.fhirBaseUrl)) throw new TypeError("Unsupported athenahealth practice endpoint.");
  return { ...ATHENA_ENTRY_DEFAULTS, ...practice, id: athenaPracticeId(practice.fhirBaseUrl) };
}

function sliceFor(query: typeof queries[number]): ClinicalFhirRetrievalSlice {
  const shape = query.resourceType === "Patient" ? "read" : "search:patient:_count=100";
  const filter = query.filter?.join("=") ?? "";
  return { queryScopeId: query.id, resourceType: query.resourceType, coverage: "whole-family", sliceId: "whole",
    queryFingerprint: createHash("sha256").update(`athena-phr-r4:v1:${query.resourceType}:${shape}:${filter}`).digest("hex") };
}

export function buildAthenaRetrievalPlan(resourceTypes: readonly string[]): ClinicalFhirRetrievalPlan {
  if (resourceTypes.some(type => !queries.some(query => query.resourceType === type))) throw new TypeError("Unsupported athenahealth resource type.");
  return clinicalFhirRetrievalPlanSchema.parse({ schemaVersion: "murph.clinical-retrieval-plan.v1",
    slices: queries.filter(query => resourceTypes.includes(query.resourceType)).map(sliceFor) });
}

export function buildAthenaDailyRetrievalPlan(previous: ClinicalFhirRetrievalPlan): ClinicalFhirRetrievalPlan | null {
  const slices = previous.slices.filter(slice => queries.some(query => query.id === slice.queryScopeId
    && query.resourceType === slice.resourceType && sliceFor(query).queryFingerprint === slice.queryFingerprint));
  return slices.length ? clinicalFhirRetrievalPlanSchema.parse({ ...previous, slices }) : null;
}

export function isAthenaQuery(id: string): boolean {
  return queries.some(query => query.id === id);
}

export function buildAthenaPageUrl(input: { fhirBaseUrl: string; patientId: string; retrievalSlice: ClinicalFhirRetrievalSlice }): URL {
  const slice = input.retrievalSlice;
  const query = queries.find(q => q.id === slice.queryScopeId && q.resourceType === slice.resourceType);
  if (!query || slice.coverage !== "whole-family" || slice.sliceId !== "whole" || slice.queryFingerprint !== sliceFor(query).queryFingerprint) {
    throw new TypeError("Invalid athenahealth retrieval slice.");
  }
  if (query.resourceType === "Patient") return new URL(`${input.fhirBaseUrl}/Patient/${encodeURIComponent(input.patientId)}`);
  const url = new URL(`${input.fhirBaseUrl}/${query.resourceType}`);
  url.searchParams.set("patient", `Patient/${input.patientId}`);
  url.searchParams.set("_count", "100");
  if (query.filter) url.searchParams.set(...query.filter);
  return url;
}
