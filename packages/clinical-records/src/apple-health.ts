import * as z from "@murphai/contracts/zod-runtime";
import {
  classifyClinicalFhirSourceRevision, hashClinicalFhirBaseUrl, hashClinicalFhirPatientId, normalizeClinicalFhirPatientReference,
} from "./index.ts";

export const APPLE_HEALTH_CLINICAL_BODY_BYTES = 1024 * 1024;
export const APPLE_HEALTH_CLINICAL_RESOURCE_BYTES = 256 * 1024;
export const APPLE_HEALTH_CLINICAL_MAX_RECORDS = 50;

const families = {
  allergyRecord: ["AllergyIntolerance"],
  clinicalNoteRecord: ["DocumentReference", "DiagnosticReport"],
  conditionRecord: ["Condition"],
  immunizationRecord: ["Immunization"],
  labResultRecord: ["Observation", "DiagnosticReport"],
  medicationRecord: ["MedicationRequest", "MedicationDispense", "MedicationStatement"],
  procedureRecord: ["Procedure"],
  vitalSignRecord: ["Observation"],
} as const;
type ResourceType = typeof families[keyof typeof families][number];

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const chartSchema = z.strictObject({
  sourceBundleHash: hash,
  fhirBaseUrlHash: hash.optional(),
  patientIdHash: hash,
});
const envelope = z.strictObject({
  schemaVersion: z.literal(1),
  enrollmentId: z.string().uuidv4(),
  batchId: z.string().uuidv4(),
  clinicalType: z.enum(Object.keys(families) as (keyof typeof families)[]),
  chart: chartSchema.optional(),
  records: z.array(z.discriminatedUnion("release", [
    z.strictObject({ release: z.literal("R4"), resourceJson: z.string().min(1) }),
    z.strictObject({ release: z.literal("DSTU2") }),
    z.strictObject({ release: z.literal("unknown") }),
  ])).min(1).max(APPLE_HEALTH_CLINICAL_MAX_RECORDS),
});

export class AppleHealthClinicalBatchError extends Error {
  constructor(readonly code: "INVALID_BATCH" | "BODY_TOO_LARGE" | "RESOURCE_TOO_LARGE") {
    super(code);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new AppleHealthClinicalBatchError("INVALID_BATCH");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The downstream FHIR mapper also renders nested clinical fields. Limit
// nesting before handing any data to its recursive renderers.
function withinDepth(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  return value === null || typeof value !== "object"
    || Object.values(value).every((child) => withinDepth(child, depth + 1));
}

function isAllowedFamily(allowed: readonly ResourceType[], value: unknown): value is ResourceType {
  return allowed.some((family) => family === value);
}

function decodeEnvelope(bytes: Uint8Array) {
  if (bytes.byteLength > APPLE_HEALTH_CLINICAL_BODY_BYTES) throw new AppleHealthClinicalBatchError("BODY_TOO_LARGE");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AppleHealthClinicalBatchError("INVALID_BATCH");
  }
  const body = parseJson(text);
  // Reject an oversized list before schema validation allocates issues for
  // every malformed entry in a compact, otherwise byte-bounded request.
  if (!isObject(body) || !Array.isArray(body.records) || body.records.length > APPLE_HEALTH_CLINICAL_MAX_RECORDS) {
    throw new AppleHealthClinicalBatchError("INVALID_BATCH");
  }
  const parsed = envelope.safeParse(body);
  if (!parsed.success) throw new AppleHealthClinicalBatchError("INVALID_BATCH");
  return parsed.data;
}

function validatePatientReferences(
  resource: Record<string, unknown>,
  resourceType: ResourceType,
  chart: { fhirBaseUrlHash: string; patientIdHash: string },
  hasExplicitBase: boolean,
): void {
  const patientField = resourceType === "AllergyIntolerance" || resourceType === "Immunization" ? "patient" : "subject";
  const otherField = patientField === "patient" ? "subject" : "patient";
  const references = Object.hasOwn(resource, otherField)
    ? [resource[patientField], resource[otherField]]
    : [resource[patientField]];
  for (const ref of references) {
    const reference = isObject(ref) ? ref.reference : undefined;
    const allowedPrefix = typeof reference === "string" && reference === reference.trim()
      && (reference.startsWith("Patient/") || (hasExplicitBase && reference.startsWith("https://")));
    const patient = allowedPrefix
      ? normalizeClinicalFhirPatientReference({ reference, fhirBaseUrlHash: chart.fhirBaseUrlHash })
      : null;
    if (!patient || hashClinicalFhirPatientId(patient) !== chart.patientIdHash) {
      throw new AppleHealthClinicalBatchError("INVALID_BATCH");
    }
  }
}

function parseR4Record(
  resourceJson: string,
  clinicalType: keyof typeof families,
  chart: { fhirBaseUrlHash: string; patientIdHash: string } | undefined,
  hasExplicitBase: boolean,
): { resourceType: ResourceType; content: string; unorderableRevision: boolean } {
  if (Buffer.byteLength(resourceJson) > APPLE_HEALTH_CLINICAL_RESOURCE_BYTES) {
    throw new AppleHealthClinicalBatchError("RESOURCE_TOO_LARGE");
  }
  const resource = parseJson(resourceJson);
  if (!chart || !isObject(resource) || !withinDepth(resource)
    || !isAllowedFamily(families[clinicalType], resource.resourceType)
    || typeof resource.id !== "string" || !/^[A-Za-z0-9.-]{1,200}$/u.test(resource.id)) {
    throw new AppleHealthClinicalBatchError("INVALID_BATCH");
  }
  validatePatientReferences(resource, resource.resourceType, chart, hasExplicitBase);
  // A device can redeliver an old sample after a correction. The server's
  // upload time cannot provide the ordering guaranteed by a fresh SMART read.
  const lastUpdated = isObject(resource.meta) ? resource.meta.lastUpdated : undefined;
  return {
    resourceType: resource.resourceType,
    content: resourceJson,
    unorderableRevision: classifyClinicalFhirSourceRevision(lastUpdated).source !== "resource",
  };
}

/** Private namespace for relative patient references when HealthKit supplies no issuer. */
export function appleHealthChartFallbackBaseHash(sourceBundleHash: string): string {
  return hashClinicalFhirBaseUrl(`https://healthkit.invalid/source/${sourceBundleHash}`);
}

/** Accepts the original, stream-limited HTTP body, also used at vault consumption. */
export function parseAppleHealthClinicalBatch(bytes: Uint8Array) {
  const { batchId, clinicalType, enrollmentId, records, chart: source } = decodeEnvelope(bytes);
  const chart = source && {
    ...source,
    // A sourceURL is optional in HealthKit. Relative references still bind to
    // this chart. An absolute reference requires an independently supplied base.
    fhirBaseUrlHash: source.fhirBaseUrlHash ?? appleHealthChartFallbackBaseHash(source.sourceBundleHash),
  };
  const skipped = { dstu2: 0, unknownRelease: 0, unorderableRevision: 0 };
  const resources: { resourceType: ResourceType; content: string }[] = [];
  for (const record of records) {
    if (record.release !== "R4") {
      skipped[record.release === "DSTU2" ? "dstu2" : "unknownRelease"]++;
      continue;
    }
    const parsedRecord = parseR4Record(record.resourceJson, clinicalType, chart, Boolean(source?.fhirBaseUrlHash));
    if (parsedRecord.unorderableRevision) skipped.unorderableRevision++;
    resources.push({ resourceType: parsedRecord.resourceType, content: parsedRecord.content });
  }
  return { batchId: batchId.toLowerCase(), enrollmentId: enrollmentId.toLowerCase(), chart, clinicalType, resources, skipped };
}
