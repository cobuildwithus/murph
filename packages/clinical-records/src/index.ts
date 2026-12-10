import { CLINICAL_RECEIPT_PROTOCOL } from "./retrieval-limits.ts";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { CLINICAL_DOCUMENT_MAX_ATTACHMENTS, clinicalDocumentAttachmentsSchema } from "./attachments.ts";
export * from "./attachments.ts";
export * from "./document-eligibility.ts";
export * from "./document-text-window.ts";
export * from "./enrichment.ts";
export * from "./enrichment-date.ts";
import { createHash } from "node:crypto";

import {
  clinicalEvidenceRefSchema,
  eventImportRetractionDecisionSchema,
  isStrictIsoDateTime,
  isWritableIsoDateTime,
  publicEventImportJsonlRowPayloadSchemasByKind,
  versionedExternalRefSchema,
} from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";

import {
  CLINICAL_FHIR_MAX_RETRIEVAL_SLICES,
} from "./retrieval-limits.ts";

export {
  CLINICAL_FHIR_MAX_RETRIEVAL_SLICES,
} from "./retrieval-limits.ts";

export const CLINICAL_SOURCE_SYSTEMS = Object.freeze([
  "epic-fhir",
  "cerner-fhir",
  "athena-fhir",
  "generic-smart-fhir",
] as const);

export const CLINICAL_FHIR_RESOURCE_TYPES = Object.freeze([
  "Patient",
  "AllergyIntolerance",
  "Condition",
  "Device",
  "FamilyMemberHistory",
  "MedicationDispense",
  "MedicationRequest",
  "MedicationStatement",
  "Observation",
  "DiagnosticReport",
  "DocumentReference",
  "Encounter",
  "Procedure",
  "Immunization",
  "CarePlan",
  "CareTeam",
  "Goal",
  "ServiceRequest",
] as const);

export const CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES = 500;
export const CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE = 1_000;
export const CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES = 5_000;
export const CLINICAL_IMPORT_PLAN_MAX_DECISIONS =
  CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES + 1;
export const CLINICAL_RAW_MANIFEST_MAX_BYTES = 1024 * 1024;
export const CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const CLINICAL_RAW_RESOURCE_FILES_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const RAW_PATH_PATTERN = /^raw\/[A-Za-z0-9._/-]+$/u;
const RELATIVE_PATH_PATTERN = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/u;
const CLINICAL_FHIR_PATH_ID_PATTERN = /^[A-Za-z0-9._-]+$/u;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
const APPLE_HEALTH_CONNECTION_ID = /^apple-health-([a-f0-9]{64})$/u;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const UNIT_PATTERN = /^[A-Za-z0-9._/%-]+$/u;
const FHIR_RESOURCE_ID_PATTERN = /^[A-Za-z0-9.-]{1,64}$/u;
const FHIR_RELATIVE_PATIENT_REFERENCE_PATTERN =
  /^Patient\/([A-Za-z0-9.-]{1,64})(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/u;
const FHIR_ABSOLUTE_PATIENT_PATH_PATTERN =
  /^(.*)\/Patient\/([A-Za-z0-9.-]{1,64})(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/u;
const sha256HexSchema = z.string().regex(SHA256_HEX_PATTERN);

export const clinicalSourceSystemSchema = z.enum(CLINICAL_SOURCE_SYSTEMS);
// Companion evidence has its own namespace. SMART retrieval descriptors still
// accept only hospital source systems.
const clinicalImportSourceSystemSchema = z.enum([...CLINICAL_SOURCE_SYSTEMS, "apple-health-fhir"]);
export const clinicalFhirResourceTypeSchema = z.enum(CLINICAL_FHIR_RESOURCE_TYPES);

export const clinicalRawRelativePathSchema = z
  .string()
  .regex(RELATIVE_PATH_PATTERN, "Expected a relative path without parent traversal.");

export const clinicalRawPathSchema = z
  .string()
  .regex(RAW_PATH_PATTERN, "Expected a vault-relative raw/* path.")
  .refine(
    (value) => !value.split("/").includes(".."),
    "Expected a vault-relative raw/* path without parent traversal.",
  );

const clinicalFhirPathIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(CLINICAL_FHIR_PATH_ID_PATTERN, "Expected a path-safe clinical FHIR identifier.")
  .refine((value) => value !== "." && value !== "..", "Expected a path-safe clinical FHIR identifier.");

export const clinicalFhirQueryScopeIdSchema = clinicalFhirPathIdSchema;
export const clinicalFhirSliceIdSchema = clinicalFhirPathIdSchema;

export const clinicalFhirManifestPathSchema = clinicalRawPathSchema.refine((value) => {
  const parts = value.split("/");
  return (
    parts.length === 6
    && parts[0] === "raw"
    && parts[1] === "clinical"
    && parts[2] === "fhir"
    && clinicalFhirPathIdSchema.safeParse(parts[3]).success
    && clinicalFhirPathIdSchema.safeParse(parts[4]).success
    && parts[5] === "manifest.json"
  );
}, "Expected raw/clinical/fhir/<connectionId>/<retrievalJobId>/manifest.json.");

export const fhirResourceTypeSlugSchema = z.string().regex(SLUG_PATTERN);

export const clinicalIsoDateTimeSchema = z.string().refine(
  (value) => isStrictIsoDateTime(value),
  "Invalid ISO date-time string.",
);

export const clinicalRawManifestResourceFileSchema = z
  .object({
    resourceType: clinicalFhirResourceTypeSchema,
    relativePath: clinicalRawRelativePathSchema,
    count: z.number().int().min(0).max(CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE),
    sha256: sha256HexSchema,
    pageUrlHash: sha256HexSchema.optional(),
    nextPageUrlHash: sha256HexSchema.optional(),
  })
  .strict()
  .superRefine((resourceFile, context) => {
    const pathParts = resourceFile.relativePath.split("/");
    const hasResourceTypeDirectory = (
      clinicalFhirPathIdSchema.safeParse(resourceFile.resourceType).success
      && pathParts.length >= 2
      && pathParts[0] === resourceFile.resourceType
      && pathParts.slice(1).every((part) => part.length > 0 && part !== ".")
    );
    if (!hasResourceTypeDirectory) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected a relative path beneath the declared FHIR resource type directory.",
        path: ["relativePath"],
      });
    }
  });

const clinicalRawManifestResourceFilesSchema = z
  .array(clinicalRawManifestResourceFileSchema)
  .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES)
  .superRefine((resourceFiles, context) => {
    const totalResourceCount = resourceFiles.reduce((sum, resourceFile) => sum + resourceFile.count, 0);
    if (totalResourceCount > CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Clinical raw FHIR manifest total resource count exceeds ${CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES}.`,
      });
    }

    const seenRelativePaths = new Set<string>();
    resourceFiles.forEach((resourceFile, index) => {
      if (seenRelativePaths.has(resourceFile.relativePath)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Clinical raw FHIR manifest resource file relativePath values must be unique.",
          path: [index, "relativePath"],
        });
      }
      seenRelativePaths.add(resourceFile.relativePath);
    });
  });

const clinicalRawManifestCompletedResourceTypesSchema = z
  .array(clinicalFhirResourceTypeSchema)
  .max(CLINICAL_FHIR_RESOURCE_TYPES.length)
  .superRefine((resourceTypes, context) => {
    if (new Set(resourceTypes).size !== resourceTypes.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected completed FHIR resource types to be unique.",
      });
    }
  });

export const clinicalFhirRetrievalScopeSchema = z.discriminatedUnion("coverage", [
  z
    .object({
      coverage: z.literal("whole-family"),
      queryFingerprint: sha256HexSchema,
      resourceType: clinicalFhirResourceTypeSchema,
    })
    .strict(),
  z
    .object({
      coverage: z.literal("bounded-window"),
      from: clinicalIsoDateTimeSchema,
      queryFingerprint: sha256HexSchema,
      resourceType: clinicalFhirResourceTypeSchema,
      to: clinicalIsoDateTimeSchema,
    })
    .strict()
    .superRefine((scope, context) => {
      if (Date.parse(scope.from) >= Date.parse(scope.to)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Expected bounded FHIR retrieval scope from to precede to.",
          path: ["from"],
        });
      }
    }),
]);

export const clinicalFhirRetrievalScopesSchema = z
  .array(clinicalFhirRetrievalScopeSchema)
  .max(CLINICAL_FHIR_RESOURCE_TYPES.length)
  .superRefine((scopes, context) => {
    const seenResourceTypes = new Set<string>();
    scopes.forEach((scope, index) => {
      if (seenResourceTypes.has(scope.resourceType)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Expected one retrieval scope per FHIR resource type.",
          path: [index, "resourceType"],
        });
      }
      seenResourceTypes.add(scope.resourceType);
    });
  });

const clinicalFhirRetrievalSliceIdentityShape = {
  queryScopeId: clinicalFhirQueryScopeIdSchema,
  sliceId: clinicalFhirSliceIdSchema,
} satisfies z.ZodRawShape;

export const clinicalFhirRetrievalSliceRefSchema = z
  .object(clinicalFhirRetrievalSliceIdentityShape)
  .strict();

export const clinicalFhirRetrievalSliceSchema = z.discriminatedUnion("coverage", [
  z
    .object({
      ...clinicalFhirRetrievalSliceIdentityShape,
      coverage: z.literal("whole-family"),
      queryFingerprint: sha256HexSchema,
      resourceType: clinicalFhirResourceTypeSchema,
    })
    .strict(),
  z
    .object({
      ...clinicalFhirRetrievalSliceIdentityShape,
      coverage: z.literal("bounded-window"),
      from: clinicalIsoDateTimeSchema,
      queryFingerprint: sha256HexSchema,
      resourceType: clinicalFhirResourceTypeSchema,
      to: clinicalIsoDateTimeSchema,
    })
    .strict()
    .superRefine((slice, context) => {
      if (Date.parse(slice.from) >= Date.parse(slice.to)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Expected bounded FHIR retrieval slice from to precede to.",
          path: ["from"],
        });
      }
    }),
]);

export const clinicalFhirRetrievalSlicesSchema = z
  .array(clinicalFhirRetrievalSliceSchema)
  .min(1)
  .max(CLINICAL_FHIR_MAX_RETRIEVAL_SLICES)
  .superRefine((slices, context) => {
    const seenSliceIds = new Set<string>();
    const closedQueryScopes = new Set<string>();
    const queryScopes = new Map<string, typeof slices>();
    let activeQueryScopeId: string | undefined;

    slices.forEach((slice, index) => {
      const identity = retrievalSliceIdentityKey(slice);
      if (seenSliceIds.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Expected retrieval slice identity to be unique within its query scope.",
          path: [index, "sliceId"],
        });
      }
      seenSliceIds.add(identity);

      if (slice.queryScopeId !== activeQueryScopeId) {
        if (activeQueryScopeId !== undefined) {
          closedQueryScopes.add(activeQueryScopeId);
        }
        if (closedQueryScopes.has(slice.queryScopeId)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Expected slices for a query scope to be contiguous.",
            path: [index, "queryScopeId"],
          });
        }
        activeQueryScopeId = slice.queryScopeId;
      }

      const querySlices = queryScopes.get(slice.queryScopeId) ?? [];
      querySlices.push(slice);
      queryScopes.set(slice.queryScopeId, querySlices);
    });

    for (const querySlices of queryScopes.values()) {
      const first = querySlices[0];
      if (!first) continue;
      querySlices.forEach((slice) => {
        if (
          slice.resourceType !== first.resourceType
          || slice.queryFingerprint !== first.queryFingerprint
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Expected one resource type and query fingerprint per query scope.",
          });
        }
      });
      if (first.coverage === "whole-family") {
        if (querySlices.length !== 1) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Expected a whole-family query scope to contain exactly one slice.",
          });
        }
        continue;
      }
      for (let index = 1; index < querySlices.length; index += 1) {
        const previous = querySlices[index - 1];
        const current = querySlices[index];
        if (
          !previous
          || !current
          || previous.coverage !== "bounded-window"
          || current.coverage !== "bounded-window"
          || Date.parse(previous.to) > Date.parse(current.from)
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Expected bounded retrieval slices to be ordered and non-overlapping.",
            path: [index, "from"],
          });
        }
      }
    }
  });

export const clinicalFhirRetrievalPlanSchema = z
  .object({
    schemaVersion: z.literal("murph.clinical-retrieval-plan.v1"),
    evidenceRepresentation: z.literal("original-json-v1").optional(),
    slices: clinicalFhirRetrievalSlicesSchema,
  })
  .strict();

// Anchored samples are never a completed chart search, even after an initial
// query drains. Keep these slices out of provider retrieval plans.
const appleHealthSlicesSchema = z.array(z.strictObject({
  ...clinicalFhirRetrievalSliceIdentityShape,
  coverage: z.literal("healthkit-anchor"),
  queryFingerprint: sha256HexSchema,
  resourceType: clinicalFhirResourceTypeSchema,
})).min(1).max(CLINICAL_FHIR_MAX_RETRIEVAL_SLICES)
  .refine((slices) => new Set(slices.map(retrievalSliceIdentityKey)).size === slices.length);

export const clinicalRawManifestErrorSchema = z
  .object({
    resourceType: clinicalFhirResourceTypeSchema.optional(),
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(500),
  })
  .strict();

export const clinicalRawManifestV2Schema = z
  .object({
    schemaVersion: z.literal("murph.clinical-raw-manifest.v2"),
    kind: z.literal("clinical_fhir_retrieval"),
    connectionId: clinicalFhirPathIdSchema,
    retrievalJobId: clinicalFhirPathIdSchema,
    providerDirectoryEntryId: z.string().min(1).max(120).optional(),
    sourceSystem: clinicalSourceSystemSchema,
    fhirBaseUrlHash: sha256HexSchema,
    patientIdHash: sha256HexSchema,
    fetchedAt: clinicalIsoDateTimeSchema,
    resourceFiles: clinicalRawManifestResourceFilesSchema,
    documentAttachments: clinicalDocumentAttachmentsSchema.optional(),
    retrievalScopes: clinicalFhirRetrievalScopesSchema,
    completedResourceTypes: clinicalRawManifestCompletedResourceTypesSchema,
    requestedScopes: z.array(z.string().min(1).max(200)).max(50),
    grantedScopes: z.array(z.string().min(1).max(200)).max(50),
    errors: z.array(clinicalRawManifestErrorSchema).max(100).optional(),
  })
  .strict()
  .superRefine((manifest, context) => {
    const declaredResourceTypes = new Set(manifest.resourceFiles.map((resourceFile) => resourceFile.resourceType));
    const scopedResourceTypes = new Set(manifest.retrievalScopes.map((scope) => scope.resourceType));
    for (const resourceType of declaredResourceTypes) {
      if (!scopedResourceTypes.has(resourceType)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A declared FHIR resource file must have an explicit retrieval scope.",
          path: ["retrievalScopes"],
        });
      }
    }
    for (const scope of manifest.retrievalScopes) {
      const hasResourceFile = declaredResourceTypes.has(scope.resourceType);
      const hasResourceError = manifest.errors?.some((error) =>
        error.resourceType === scope.resourceType
      ) === true;
      if (!hasResourceFile && !hasResourceError) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A scoped FHIR resource type must have raw evidence or a typed retrieval error.",
          path: ["retrievalScopes"],
        });
      }
    }
    for (const resourceType of manifest.completedResourceTypes) {
      if (!declaredResourceTypes.has(resourceType)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A completed FHIR resource type must have a declared raw resource file.",
          path: ["completedResourceTypes"],
        });
      }
    }
  });

export const clinicalRawManifestV3ResourceFileSchema = z
  .object({
    queryScopeId: clinicalFhirQueryScopeIdSchema,
    sliceId: clinicalFhirSliceIdSchema,
    resourceType: clinicalFhirResourceTypeSchema,
    relativePath: clinicalRawRelativePathSchema,
    count: z.number().int().min(0).max(CLINICAL_RAW_MANIFEST_MAX_RESOURCES_PER_FILE),
    sha256: sha256HexSchema,
    pageUrlHash: sha256HexSchema.optional(),
    nextPageUrlHash: sha256HexSchema.optional(),
  })
  .strict()
  .superRefine((resourceFile, context) => {
    const pathParts = resourceFile.relativePath.split("/");
    if (
      pathParts.length < 4
      || pathParts[0] !== resourceFile.queryScopeId
      || pathParts[1] !== resourceFile.sliceId
      || pathParts[2] !== resourceFile.resourceType
      || pathParts.slice(3).some((part) => part.length === 0 || part === ".")
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected a relative path beneath the declared query, slice, and resource type directories.",
        path: ["relativePath"],
      });
    }
  });

const clinicalRawManifestV3ResourceFilesSchema = z
  .array(clinicalRawManifestV3ResourceFileSchema)
  .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES)
  .superRefine((resourceFiles, context) => {
    const totalResourceCount = resourceFiles.reduce(
      (sum, resourceFile) => sum + resourceFile.count,
      0,
    );
    if (totalResourceCount > CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Clinical raw FHIR manifest total resource count exceeds ${CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES}.`,
      });
    }
    const seenRelativePaths = new Set<string>();
    resourceFiles.forEach((resourceFile, index) => {
      if (seenRelativePaths.has(resourceFile.relativePath)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Clinical raw FHIR manifest resource file relativePath values must be unique.",
          path: [index, "relativePath"],
        });
      }
      seenRelativePaths.add(resourceFile.relativePath);
    });
  });

const clinicalRawManifestV3ErrorSchema = z.union([
  z.object({
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(500),
  }).strict(),
  z.object({
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(500),
    queryScopeId: clinicalFhirQueryScopeIdSchema,
    resourceType: clinicalFhirResourceTypeSchema,
    sliceId: clinicalFhirSliceIdSchema,
  }).strict(),
]);

export const clinicalRawManifestBatchSchema = z.object({
  runId: clinicalFhirPathIdSchema,
  index: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  previous: z.object({
    manifestPath: clinicalFhirManifestPathSchema,
    sha256: sha256HexSchema,
  }).strict().optional(),
  continuesWith: z.object({
    queryScopeId: clinicalFhirQueryScopeIdSchema,
    sliceId: clinicalFhirSliceIdSchema,
    pageUrlHash: sha256HexSchema,
  }).strict().optional(),
}).strict().superRefine((batch, context) => {
  if ((batch.index === 0) !== (batch.previous === undefined)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Only the first clinical retrieval batch may omit its predecessor.",
      path: ["previous"],
    });
  }
});

function hasInvalidAppleHealthManifestShape(manifest: {
  sourceSystem: string;
  connectionId: string;
  retrievalSlices: readonly { coverage?: string }[];
  completedRetrievalSlices: readonly unknown[];
  requestedScopes: readonly unknown[];
  grantedScopes: readonly unknown[];
  documentAttachments?: unknown;
  batch?: unknown;
}): boolean {
  const apple = manifest.sourceSystem === "apple-health-fhir";
  if (manifest.retrievalSlices.some((slice) => (slice.coverage === "healthkit-anchor") !== apple)) {
    return true;
  }
  return apple && (!APPLE_HEALTH_CONNECTION_ID.test(manifest.connectionId)
    || manifest.completedRetrievalSlices.length > 0
    || manifest.requestedScopes.length > 0
    || manifest.grantedScopes.length > 0
    || Boolean(manifest.documentAttachments)
    || Boolean(manifest.batch));
}

export const clinicalRawManifestV3Schema = z
  .object({
    schemaVersion: z.literal("murph.clinical-raw-manifest.v3"),
    kind: z.literal("clinical_fhir_retrieval"),
    connectionId: clinicalFhirPathIdSchema,
    retrievalJobId: clinicalFhirPathIdSchema,
    providerDirectoryEntryId: z.string().min(1).max(120).optional(),
    sourceSystem: clinicalImportSourceSystemSchema,
    fhirBaseUrlHash: sha256HexSchema,
    patientIdHash: sha256HexSchema,
    fetchedAt: clinicalIsoDateTimeSchema,
    resourceFiles: clinicalRawManifestV3ResourceFilesSchema,
    batch: clinicalRawManifestBatchSchema.optional(),
    retrievalProtocol: z.literal(CLINICAL_RECEIPT_PROTOCOL).optional(),
    documentAttachments: clinicalDocumentAttachmentsSchema.optional(),
    retrievalSlices: z.union([clinicalFhirRetrievalSlicesSchema, appleHealthSlicesSchema]),
    completedRetrievalSlices: z.array(clinicalFhirRetrievalSliceRefSchema)
      .max(CLINICAL_FHIR_MAX_RETRIEVAL_SLICES),
    requestedScopes: z.array(z.string().min(1).max(200)).max(50),
    grantedScopes: z.array(z.string().min(1).max(200)).max(50),
    errors: z.array(clinicalRawManifestV3ErrorSchema).max(100).optional(),
  })
  .strict()
  .superRefine((manifest, context) => {
    if (hasInvalidAppleHealthManifestShape(manifest)) {
      context.addIssue({ code: "custom", message: "Apple Health evidence requires incomplete anchored slices without provider grants or downloads." });
    }
    if (manifest.batch) {
      const batch = manifest.batch;
      const slice = manifest.retrievalSlices[0];
      if (
        manifest.resourceFiles.length !== 1
        || manifest.retrievalSlices.length !== 1
        || manifest.completedRetrievalSlices.length !== 0
        || manifest.retrievalJobId !== `${batch.runId}-batch-${batch.index}`
        || (batch.continuesWith && (
          batch.continuesWith.queryScopeId !== slice?.queryScopeId
          || batch.continuesWith.sliceId !== slice?.sliceId
        ))
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Clinical retrieval batches require one page and slice, no whole-slice completion, and matching batch identity.",
          path: ["batch"],
        });
      }
    }
    const slices = new Map(manifest.retrievalSlices.map((slice) => [
      retrievalSliceIdentityKey(slice),
      slice,
    ]));
    const slicesWithEvidence = new Set(manifest.resourceFiles.map((resourceFile) =>
      retrievalSliceIdentityKey(resourceFile)
    ));
    const slicesWithErrors = new Set((manifest.errors ?? []).flatMap((error) =>
      "queryScopeId" in error ? [retrievalSliceIdentityKey(error)] : []
    ));
    const completed = new Set<string>();

    manifest.resourceFiles.forEach((resourceFile, index) => {
      const slice = slices.get(retrievalSliceIdentityKey(resourceFile));
      if (!slice || slice.resourceType !== resourceFile.resourceType) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A declared FHIR resource file must match an explicit retrieval slice.",
          path: ["resourceFiles", index],
        });
      }
    });
    manifest.retrievalSlices.forEach((slice, index) => {
      const identity = retrievalSliceIdentityKey(slice);
      if (!slicesWithEvidence.has(identity) && !slicesWithErrors.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A retrieval slice must have raw evidence or a typed retrieval error.",
          path: ["retrievalSlices", index],
        });
      }
    });
    (manifest.errors ?? []).forEach((error, index) => {
      if (!("queryScopeId" in error)) return;
      const slice = slices.get(retrievalSliceIdentityKey(error));
      if (!slice || slice.resourceType !== error.resourceType) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A typed retrieval error must match an explicit retrieval slice.",
          path: ["errors", index],
        });
      }
    });
    manifest.completedRetrievalSlices.forEach((sliceRef, index) => {
      const identity = retrievalSliceIdentityKey(sliceRef);
      if (completed.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Expected completed retrieval slice identities to be unique.",
          path: ["completedRetrievalSlices", index],
        });
      }
      completed.add(identity);
      if (!slices.has(identity) || !slicesWithEvidence.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "A completed retrieval slice must have a declared slice and raw evidence.",
          path: ["completedRetrievalSlices", index],
        });
      }
    });
  });

export const clinicalRawManifestSchema = z.union([
  clinicalRawManifestV3Schema,
  clinicalRawManifestV2Schema,
]);

/**
 * Sits beside a snapshot's manifest once files it lists were retired as copies of
 * evidence the vault keeps elsewhere. The manifest stays, so its digest still binds
 * receipts and batch chains; listed paths are manifest-relative and may be absent.
 */
export const CLINICAL_RAW_RETIREMENT_FILENAME = "retired.json";
export const clinicalRawRetirementSchema = z.object({
  schemaVersion: z.literal("murph.clinical-raw-retirement.v1"),
  manifestSha256: sha256HexSchema,
  retiredAt: z.string().refine((value) => isStrictIsoDateTime(value), "Invalid ISO date-time string."),
  files: z.array(clinicalRawRelativePathSchema).min(1)
    .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES + CLINICAL_DOCUMENT_MAX_ATTACHMENTS),
  /**
   * Content digests of retired rendered clinical documents, keyed by manifest-relative
   * path, so later syncs can prove an unchanged re-render without keeping the older copy.
   */
  contentDigests: z.record(clinicalRawRelativePathSchema, sha256HexSchema).optional(),
}).strict().superRefine((record, context) => {
  if (record.contentDigests === undefined) return;
  const entries = Object.keys(record.contentDigests);
  if (entries.length === 0 || entries.length > CLINICAL_DOCUMENT_MAX_ATTACHMENTS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Clinical retirement content digests must be non-empty and bounded.",
      path: ["contentDigests"],
    });
  }
  const files = new Set(record.files);
  for (const relativePath of entries) {
    if (!files.has(relativePath)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Clinical retirement content digest must name a retired file.",
        path: ["contentDigests", relativePath],
      });
    }
  }
});
export type ClinicalRawRetirement = z.infer<typeof clinicalRawRetirementSchema>;

export const clinicalFhirExternalRefSchema = versionedExternalRefSchema.omit({ facet: true });

const clinicalDecisionEvidenceSchema = z.array(clinicalEvidenceRefSchema).min(1).max(50);

const clinicalUpsertOwnedShape = {
  evidence: clinicalDecisionEvidenceSchema,
  externalRef: clinicalFhirExternalRefSchema,
  source: z.literal("import"),
} satisfies z.ZodRawShape;

const clinicalImportBoundaryFields = {
  attachments: true,
  dataOrigin: true,
  evidence: true,
  externalRef: true,
  links: true,
  rawRefs: true,
  source: true,
} as const;

export const clinicalImportUpsertPayloadSchema = z.discriminatedUnion("kind", [
  publicEventImportJsonlRowPayloadSchemasByKind.clinical_assertion
    .omit(clinicalImportBoundaryFields)
    .extend(clinicalUpsertOwnedShape)
    .strict(),
  publicEventImportJsonlRowPayloadSchemasByKind.measurement
    .omit(clinicalImportBoundaryFields)
    .extend(clinicalUpsertOwnedShape)
    .strict(),
  publicEventImportJsonlRowPayloadSchemasByKind.note
    .omit(clinicalImportBoundaryFields)
    .extend(clinicalUpsertOwnedShape)
    .strict(),
  publicEventImportJsonlRowPayloadSchemasByKind.test
    .omit(clinicalImportBoundaryFields)
    .extend(clinicalUpsertOwnedShape)
    .strict(),
]);

export const clinicalImportUpsertDecisionSchema = z
  .object({
    action: z.literal("upsert"),
    payload: clinicalImportUpsertPayloadSchema,
    retrievalRevision: z.literal(true).optional(),
  })
  .strict();

export const clinicalImportRetractDecisionSchema = eventImportRetractionDecisionSchema
  .extend({
    evidence: clinicalDecisionEvidenceSchema,
    externalRef: clinicalFhirExternalRefSchema,
  })
  .strict();

export const clinicalImportReviewDecisionSchema = z
  .object({
    action: z.literal("review"),
    disposition: z.enum(["raw-only", "hold", "incomplete"]),
    resourceType: clinicalFhirResourceTypeSchema,
    resourceId: z.string().min(1).max(200).optional(),
    externalRef: clinicalFhirExternalRefSchema.optional(),
    reason: z.string().min(1).max(240),
    evidence: clinicalDecisionEvidenceSchema,
    retrievalRevision: z.literal(true).optional(),
  })
  .strict();

export const clinicalImportDecisionSchema = z.discriminatedUnion("action", [
  clinicalImportUpsertDecisionSchema,
  clinicalImportRetractDecisionSchema,
  clinicalImportReviewDecisionSchema,
]);

export const clinicalImportPlanSchema = z
  .object({
    schemaVersion: z.literal("murph.clinical-import-plan.v1"),
    source: z
      .object({
        kind: z.literal("fhir"),
        rawManifestPath: clinicalFhirManifestPathSchema,
        sourceSystem: clinicalImportSourceSystemSchema,
        connectionId: clinicalFhirPathIdSchema,
        retrievalJobId: clinicalFhirPathIdSchema,
      })
      .strict(),
    decisions: z.array(clinicalImportDecisionSchema).max(CLINICAL_IMPORT_PLAN_MAX_DECISIONS),
  })
  .strict();

export type ClinicalSourceSystem = z.infer<typeof clinicalSourceSystemSchema>;
export type ClinicalRawManifest = z.infer<typeof clinicalRawManifestSchema>;
export type ClinicalRawManifestResourceFile =
  | z.infer<typeof clinicalRawManifestResourceFileSchema>
  | z.infer<typeof clinicalRawManifestV3ResourceFileSchema>;
export type ClinicalFhirRetrievalScope = z.infer<typeof clinicalFhirRetrievalScopeSchema>;
export type ClinicalFhirRetrievalSlice = z.infer<typeof clinicalFhirRetrievalSliceSchema>;
export type ClinicalFhirRetrievalSliceRef = z.infer<typeof clinicalFhirRetrievalSliceRefSchema>;
export type ClinicalFhirRetrievalPlan = z.infer<typeof clinicalFhirRetrievalPlanSchema>;
export type ClinicalFhirExternalRef = z.infer<typeof clinicalFhirExternalRefSchema>;
export type ClinicalImportUpsertPayload = z.infer<typeof clinicalImportUpsertPayloadSchema>;
export type ClinicalImportDecision = z.infer<typeof clinicalImportDecisionSchema>;
export type ClinicalImportPlan = z.infer<typeof clinicalImportPlanSchema>;

export function fhirResourceTypeToSlug(resourceType: string): string {
  return resourceType
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

export function normalizeClinicalFhirPatientId(value: string): string | null {
  const trimmed = value.trim();
  if (FHIR_RESOURCE_ID_PATTERN.test(trimmed)) {
    return trimmed;
  }

  return parseClinicalFhirPatientReference(trimmed)?.patientId ?? null;
}

export function hashClinicalFhirPatientId(value: string): string {
  const patientId = normalizeClinicalFhirPatientId(value);
  if (!patientId) {
    throw new Error("Expected a FHIR Patient id or reference.");
  }

  return createHash("sha256").update(patientId, "utf8").digest("hex");
}

export function hashClinicalFhirBaseUrl(value: string): string {
  const fhirBaseUrl = normalizeClinicalFhirBaseUrl(value);
  if (!fhirBaseUrl) {
    throw new Error("Expected an absolute HTTP(S) FHIR base URL without credentials, query, or fragment.");
  }

  return createHash("sha256").update(fhirBaseUrl, "utf8").digest("hex");
}

export function normalizeClinicalFhirPatientReference(input: {
  fhirBaseUrlHash: string;
  reference: string;
}): string | null {
  const expectedFhirBaseUrlHash = sha256HexSchema.safeParse(input.fhirBaseUrlHash);
  const parsedReference = parseClinicalFhirPatientReference(input.reference.trim());
  if (!expectedFhirBaseUrlHash.success || !parsedReference) {
    return null;
  }
  if (
    parsedReference.fhirBaseUrl
    && hashClinicalFhirBaseUrl(parsedReference.fhirBaseUrl) !== expectedFhirBaseUrlHash.data
  ) {
    return null;
  }

  return parsedReference.patientId;
}

export function isClinicalFhirUrlWithinBase(input: {
  fhirBaseUrlHash: string;
  url: string;
}): boolean {
  const expectedFhirBaseUrlHash = sha256HexSchema.safeParse(input.fhirBaseUrlHash);
  const pageUrlText = input.url.trim();
  if (!expectedFhirBaseUrlHash.success || pageUrlText.length === 0 || pageUrlText.length > 4_096) {
    return false;
  }

  let pageUrl: URL;
  try {
    pageUrl = new URL(pageUrlText);
  } catch {
    return false;
  }
  if (
    (pageUrl.protocol !== "http:" && pageUrl.protocol !== "https:")
    || pageUrl.username.length > 0
    || pageUrl.password.length > 0
    || pageUrl.hash.length > 0
  ) {
    return false;
  }

  const pathSegments = pageUrl.pathname.split("/");
  for (let segmentCount = 1; segmentCount <= pathSegments.length; segmentCount += 1) {
    const pathname = pathSegments.slice(0, segmentCount).join("/");
    const candidateBaseUrl = `${pageUrl.origin}${pathname}`;
    if (hashClinicalFhirBaseUrl(candidateBaseUrl) === expectedFhirBaseUrlHash.data) {
      return true;
    }
  }

  return false;
}

export function isClinicalFhirUrlWithinBaseResourceType(input: {
  fhirBaseUrlHash: string;
  resourceType: string;
  url: string;
}): boolean {
  const resourceType = clinicalFhirResourceTypeSchema.safeParse(input.resourceType);
  const expectedFhirBaseUrlHash = sha256HexSchema.safeParse(input.fhirBaseUrlHash);
  if (
    !resourceType.success
    || !expectedFhirBaseUrlHash.success
    || !isClinicalFhirUrlWithinBase(input)
  ) {
    return false;
  }

  const pageUrl = new URL(input.url.trim());
  const pathSegments = pageUrl.pathname.split("/");
  for (let segmentCount = 1; segmentCount < pathSegments.length; segmentCount += 1) {
    const candidateBaseUrl = `${pageUrl.origin}${pathSegments.slice(0, segmentCount).join("/")}`;
    if (
      hashClinicalFhirBaseUrl(candidateBaseUrl) === expectedFhirBaseUrlHash.data
      && pathSegments[segmentCount] === resourceType.data
    ) {
      return true;
    }
  }
  return false;
}

export function hashClinicalFhirPageUrl(value: string): string {
  if (value.length === 0 || value.length > 4_096) {
    throw new Error("Expected a bounded FHIR page URL.");
  }

  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseClinicalFhirPatientReference(value: string): {
  fhirBaseUrl?: string;
  patientId: string;
} | null {
  const relativeMatch = FHIR_RELATIVE_PATIENT_REFERENCE_PATTERN.exec(value);
  if (relativeMatch?.[1]) {
    return { patientId: relativeMatch[1] };
  }
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(value)) {
    return null;
  }

  let referenceUrl: URL;
  try {
    referenceUrl = new URL(value);
  } catch {
    return null;
  }
  if (
    (referenceUrl.protocol !== "http:" && referenceUrl.protocol !== "https:")
    || referenceUrl.username.length > 0
    || referenceUrl.password.length > 0
    || referenceUrl.search.length > 0
    || referenceUrl.hash.length > 0
  ) {
    return null;
  }

  const absoluteMatch = FHIR_ABSOLUTE_PATIENT_PATH_PATTERN.exec(referenceUrl.pathname);
  const patientId = absoluteMatch?.[2];
  if (!patientId) {
    return null;
  }
  const fhirBaseUrl = normalizeClinicalFhirBaseUrl(
    `${referenceUrl.origin}${absoluteMatch[1] ?? ""}`,
  );
  return fhirBaseUrl ? { fhirBaseUrl, patientId } : null;
}

function normalizeClinicalFhirBaseUrl(value: string): string | null {
  let fhirBaseUrl: URL;
  try {
    fhirBaseUrl = new URL(value.trim());
  } catch {
    return null;
  }
  if (
    (fhirBaseUrl.protocol !== "http:" && fhirBaseUrl.protocol !== "https:")
    || fhirBaseUrl.username.length > 0
    || fhirBaseUrl.password.length > 0
    || fhirBaseUrl.search.length > 0
    || fhirBaseUrl.hash.length > 0
  ) {
    return null;
  }

  const pathname = fhirBaseUrl.pathname.replace(/\/+$/u, "");
  return `${fhirBaseUrl.origin}${pathname}`;
}

export type ClinicalFhirSourceRevision =
  | { source: "resource"; version: string }
  | { source: "batch" }
  | { source: "none" };

/**
 * `meta.lastUpdated` is optional in FHIR R4 and some servers omit it on every
 * resource. An absent value defers to the retrieval batch (`manifest.fetchedAt`);
 * a present but non-comparable value yields no revision so every owner fails
 * closed. The importer and enrichment parent attestation share this rule so
 * derived document facets bind to the revision the importer assigned.
 */
export function classifyClinicalFhirSourceRevision(lastUpdated: unknown): ClinicalFhirSourceRevision {
  if (lastUpdated === undefined) return { source: "batch" };
  return typeof lastUpdated === "string" && lastUpdated.length <= 200 && isWritableIsoDateTime(lastUpdated)
    ? { source: "resource", version: lastUpdated }
    : { source: "none" };
}

/** The comparable `externalRef.version` for a resource in its retrieval batch, or undefined when it cannot be ordered. */
export function resolveClinicalFhirSourceRevision(input: {
  lastUpdated: unknown; fetchedAt: string; sourceSystem?: ClinicalRawManifest["sourceSystem"];
}): string | undefined {
  const revision = classifyClinicalFhirSourceRevision(input.lastUpdated);
  if (revision.source === "resource") return revision.version;
  // An anchor replay may contain an older hospital revision. Its upload time
  // orders deliveries only. Preserve the evidence until it can be ordered.
  return revision.source === "batch" && input.sourceSystem !== "apple-health-fhir" ? input.fetchedAt : undefined;
}

export function externalRefForFhir(input: {
  connectionId?: string;
  fhirBaseUrlHash: string;
  patientIdHash: string;
  sourceSystem: ClinicalRawManifest["sourceSystem"];
  resourceType: string;
  resourceId: string;
  version: string;
}) {
  const fhirBaseUrlHash = sha256HexSchema.parse(input.fhirBaseUrlHash);
  const patientIdHash = sha256HexSchema.parse(input.patientIdHash);
  // HealthKit identifies a record by its source bundle, FHIR type and id.
  // A hospital sourceURL can be absent on one delivery of the same record.
  const sourceNamespace = input.sourceSystem === "apple-health-fhir"
    ? sha256HexSchema.parse(APPLE_HEALTH_CONNECTION_ID.exec(input.connectionId ?? "")?.[1])
    : fhirBaseUrlHash;
  const system = [
    input.sourceSystem,
    sourceNamespace,
    patientIdHash,
  ].join("-");

  return clinicalFhirExternalRefSchema.parse({
    system,
    resourceType: fhirResourceTypeToSlug(input.resourceType),
    resourceId: input.resourceId,
    version: input.version,
  });
}

export function rawRefForClinicalManifestFile(input: {
  manifestPath: string;
  resourceFile: ClinicalRawManifestResourceFile;
}): string {
  const resourceFile = z.union([
    clinicalRawManifestV3ResourceFileSchema,
    clinicalRawManifestResourceFileSchema,
  ]).parse(input.resourceFile);
  const manifestParts = clinicalFhirManifestPathSchema.parse(input.manifestPath).split("/");
  manifestParts.pop();
  const rawRef = [...manifestParts, resourceFile.relativePath].join("/");
  return clinicalRawPathSchema.parse(rawRef);
}

export function hasWholeFamilyClinicalFhirRetrievalScope(
  manifest: ClinicalRawManifest,
  resourceType: string,
): boolean {
  const scopes = manifest.schemaVersion === "murph.clinical-raw-manifest.v2"
    ? manifest.retrievalScopes
    : manifest.retrievalSlices;
  return scopes.some((scope) =>
    scope.resourceType === resourceType && scope.coverage === "whole-family"
  );
}

export function isCompleteWholeFamilyClinicalFhirRetrieval(
  manifest: ClinicalRawManifest,
  resourceType: string,
): boolean {
  if (manifest.schemaVersion === "murph.clinical-raw-manifest.v2") {
    return manifest.completedResourceTypes.includes(
      clinicalFhirResourceTypeSchema.parse(resourceType),
    ) && hasWholeFamilyClinicalFhirRetrievalScope(manifest, resourceType);
  }
  const completed = new Set(manifest.completedRetrievalSlices.map((slice) =>
    retrievalSliceIdentityKey(slice)
  ));
  return manifest.retrievalSlices.some((slice) =>
    slice.resourceType === resourceType
    && slice.coverage === "whole-family"
    && completed.has(retrievalSliceIdentityKey(slice))
  );
}

export function clinicalRawManifestResourceFileRetrievalKey(
  resourceFile: ClinicalRawManifestResourceFile,
): string {
  return "queryScopeId" in resourceFile
    ? retrievalSliceIdentityKey(resourceFile)
    : resourceFile.resourceType;
}

export function countClinicalFhirPageResources(content: string): number {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new ContractValidationError("Clinical FHIR raw page must be valid JSON.");
  }

  if (Array.isArray(value)) {
    return value.length;
  }
  if (
    !isClinicalFhirResourceRecord(value)
    || typeof value.resourceType !== "string"
  ) {
    throw new ContractValidationError("Clinical FHIR raw page must contain a FHIR resource or Bundle.");
  }
  if (value.resourceType !== "Bundle") {
    return 1;
  }
  if (value.entry === undefined) {
    return 0;
  }
  if (!Array.isArray(value.entry)) {
    throw new ContractValidationError("Clinical FHIR Bundle entry must be an array.");
  }
  return value.entry.length;
}

function isClinicalFhirResourceRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function retrievalSliceIdentityKey(input: {
  queryScopeId: string;
  sliceId: string;
}): string {
  return `${input.queryScopeId}\n${input.sliceId}`;
}

/** Match the SMART operation that produced the retained evidence. */
export function clinicalFhirScopeAllowsOperation(
  scope: string,
  resourceType: string,
  operation: "read" | "search",
): boolean {
  const match = /^(?:patient|user|system)\/([^\s.]+)\.([a-z]+)$/u.exec(scope);
  if (!match || (match[1] !== "*" && match[1] !== resourceType)) return false;
  const permission = match[2] ?? "";
  return permission === "read"
    || (/^c?r?u?d?s?$/u.test(permission) && permission.includes(operation === "read" ? "r" : "s"));
}

/** Search warnings must not establish complete coverage or clinical absence. */
export function clinicalFhirPageHasIncompleteSearchOutcome(
  content: string,
  options: { ignorePatientAccessNotices?: boolean } = {},
): boolean {
  const value: unknown = JSON.parse(content);
  if (!value || typeof value !== "object" || !("resourceType" in value) || value.resourceType !== "Bundle"
    || !("entry" in value) || !Array.isArray(value.entry)) return false;
  return value.entry.some((entry: unknown) => {
    if (!entry || typeof entry !== "object" || !("resource" in entry)) return false;
    const resource = entry.resource;
    if (!resource || typeof resource !== "object" || !("resourceType" in resource)
      || resource.resourceType !== "OperationOutcome") return false;
    if (!("issue" in resource) || !Array.isArray(resource.issue) || resource.issue.length === 0) return true;
    return resource.issue.some((issue: unknown) => !issue || typeof issue !== "object"
      || !("severity" in issue) || (issue.severity !== "information"
        && !(options.ignorePatientAccessNotices && isExpectedEpicPatientNotice(issue))));
  });
}

/** Retrieval can finish within patient access without proving whole-chart absence. */
function isExpectedEpicPatientNotice(issue: object): boolean {
  if (!("severity" in issue) || issue.severity !== "warning"
    || !("code" in issue) || issue.code !== "processing"
    || !("details" in issue) || !issue.details || typeof issue.details !== "object"
    || !("coding" in issue.details) || !Array.isArray(issue.details.coding)
    || issue.details.coding.length === 0) return false;
  return issue.details.coding.every((coding: unknown) => !!coding && typeof coding === "object"
    && "system" in coding && typeof coding.system === "string"
    && /^urn:oid:1\.2\.840\.114350\.1\.13\.\d+\.\d+\.7\.2\.657369$/u.test(coding.system)
    && "code" in coding && (coding.code === "4101" || coding.code === "4119"));
}

export { selectClinicalFhirResource, clinicalFhirResourceText, clinicalFhirResourceExtractionText, indexClinicalFhirResources } from "./enrichment.ts";

export {
  clinicalSearchPageComparison,
  compareClinicalSearchPage,
  extractEpicSmokingPeriodEndStamp,
  indexClinicalResourcesForComparison,
  indexOriginalClinicalResources,
  isEligibleEpicSmokingPeriodEndProgression,
  sameClinicalComparisonResource,
  sameClinicalSearchPage,
  type ClinicalComparisonOptions,
  type ClinicalComparisonResource,
  type EpicSmokingPeriodEndStamp,
  type ObservedSmokingEnd,
} from "./original-fhir.ts";
