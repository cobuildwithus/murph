import { prepareClinicalPublication } from "./clinical-retrieval-binding.ts";
import { CLINICAL_RECEIPT_PROTOCOL, clinicalRetrievalProtocols, type ClinicalRetrievalProtocol } from "@murphai/clinical-records/retrieval-limits";
import { parseAppleHealthClinicalBatch } from "@murphai/clinical-records/apple-health";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES,
  CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES,
  CLINICAL_RAW_RESOURCE_FILES_MAX_TOTAL_BYTES,
  CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES,
  clinicalDocumentAttachmentsSchema,
  clinicalDocumentAttachmentIdentitySchema,
  decodeClinicalDocumentBase64,
  hashClinicalDocumentBytes,
  type ClinicalDocumentAttachment,
  clinicalFhirQueryScopeIdSchema,
  clinicalFhirRetrievalSliceRefSchema,
  clinicalFhirRetrievalSlicesSchema,
  clinicalFhirSliceIdSchema,
  clinicalFhirResourceTypeSchema,
  clinicalIsoDateTimeSchema,
  clinicalSourceSystemSchema,
  clinicalRawManifestSchema,
  clinicalRawPathSchema,
  countClinicalFhirPageResources,
  type ClinicalFhirRetrievalSlice,
  type ClinicalFhirRetrievalSliceRef,
  type ClinicalImportPlan,
  type ClinicalRawManifest,
  type ClinicalSourceSystem,
} from "@murphai/clinical-records";
import type { EventImportDecision } from "@murphai/contracts";
import {
  applyCanonicalWriteBatch,
  clinicalUnitPublication,
  readClinicalChangeReceipt,
  type ClinicalChangeReceipt,
  type ClinicalChangeReceiptIdentity,
  importEventBatch,
  isVaultError,
  withCanonicalWriteLock,
} from "@murphai/core";
import {
  resolveRuntimePaths,
  writeJsonFileAtomic,
} from "@murphai/runtime-state/node";
import * as z from "@murphai/contracts/zod-runtime";

import {
  currentClinicalSliceWasStaged, recordObservedClinicalRepeatSmokingEnds, rememberClinicalPage, retainedClinicalPage,
} from "./clinical-repeat-evidence.ts";
import { clinicalStructuredSources, type ClinicalStructuredSource } from "./clinical-structured-enrichment.ts";
import { retainUnchangedClinicalParserHolds } from "./clinical-parser-holds.ts";
import { confirmUnchangedClinicalSources, keptClinicalSources, keptClinicalSourcesOnReplay, type ClinicalKeptAttachment, type ClinicalKeptSource } from "./clinical-source-resources.ts";

import { extractClinicalDocumentText } from "./clinical-document-text.js";
import { readMinimizedClinicalDocument } from "./clinical-document-storage.ts";
export { minimizeClinicalDocumentImages, readClinicalStoredDocument } from "./clinical-document-storage.ts";

import { loadRuntimeModule } from "./runtime-import.js";

const CLINICAL_IMPORTER_MODULE_SPECIFIER = "@murphai/importers/clinical-records";
const JSON_MEDIA_TYPE = "application/fhir+json";
const CLINICAL_RETRIEVAL_CHECKPOINT_SCHEMA =
  "murph.clinical-retrieval-checkpoint.v4";
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
const TERMINAL_CLINICAL_IMPORT_ERROR_CODES = new Set([
  "CLINICAL_RECEIPT_CONFLICT",
  "EVENT_KIND_MISMATCH",
  "EVENT_SOURCE_REVISION_CONFLICT",
  "EVENT_SOURCE_REVISION_UNORDERED",
  "VAULT_RAW_IMMUTABLE",
]);

type ClinicalImporterModule = {
  readClinicalAttachmentText(bytes: Uint8Array, mediaType: string): string | undefined;
  buildClinicalImportPlanFromSnapshot(input: {
    attachments?: ClinicalFhirSnapshotAttachment[];
    previousBatch?: { manifestPath: string; manifestContent: string; page: { relativePath: string; content: string } };
    manifest: unknown;
    manifestPath: string;
    pages: ReadonlyArray<{
      content: string;
      relativePath: string;
    }>;
  }): ClinicalImportPlan;
  clinicalPlanToEventImportDecisions(
    input: ClinicalImportPlan,
  ): EventImportDecision[];
};

export interface ClinicalFhirSnapshotPage {
  content: string;
  pageUrlHash?: string;
  queryScopeId: string;
  resourceType: string;
  sliceId: string;
}

export interface ClinicalFhirSnapshotAttachment {
  relativePath: string;
  contentBase64: string;
  extractedText?: string;
}

export interface ClinicalFhirPendingDocument {
  parentPageSha256: string;
  resourceType: "DocumentReference" | "DiagnosticReport";
  resourceId: string;
  attachmentIndex: number;
  ticket: string | null;
  errorCode?: string;
}

interface ClinicalSnapshotInput {
  evidenceRepresentation?: "original-json-v1";
  generation?: number;
  batch?: {
    runId: string; index: number;
    previous?: { manifestPath: string; sha256: string };
    continuesWith?: { queryScopeId: string; sliceId: string; pageUrlHash: string };
  };
  attachments?: ClinicalFhirSnapshotAttachment[];
  documentAttachments?: ClinicalDocumentAttachment[];
  assertCurrent?: () => Promise<void>;
  completedRetrievalSlices: ClinicalFhirRetrievalSliceRef[];
  connectionId: string;
  errors?: Array<{
    code: string;
    message: string;
    queryScopeId?: string;
    resourceType?: string;
    sliceId?: string;
  }>;
  fetchedAt: string;
  fhirBaseUrlHash: string;
  grantedScopes: string[];
  pages: ClinicalFhirSnapshotPage[];
  patientIdHash: string;
  providerDirectoryEntryId?: string;
  requestedScopes: string[];
  retrievalJobId: string;
  retrievalProtocol: ClinicalRetrievalProtocol;
  retrievalSlices: Extract<ClinicalRawManifest, { schemaVersion: "murph.clinical-raw-manifest.v3" }>["retrievalSlices"];
  signal?: AbortSignal | null;
  sourceSystem: ClinicalRawManifest["sourceSystem"];
  vaultRoot: string;
}

export interface ClinicalFhirSnapshotImportInput extends ClinicalSnapshotInput {
  sourceSystem: ClinicalSourceSystem;
  retrievalSlices: ClinicalFhirRetrievalSlice[];
}

export interface ClinicalFhirRetrievalCheckpointIdentity {
  evidenceRepresentation?: "original-json-v1";
  connectionId: string;
  fetchedAt: string;
  fhirBaseUrlHash: string;
  generation: number;
  grantedScopes: string[];
  patientIdHash: string;
  providerDirectoryEntryId?: string;
  requestedScopes: string[];
  retrievalJobId: string;
  retrievalProtocol: ClinicalRetrievalProtocol;
  retrievalSlices: ClinicalFhirRetrievalSlice[];
  runId: string;
  sourceSystem: ClinicalSourceSystem;
}

export interface ClinicalFhirRetrievalCheckpoint {
  batchIndex: number;
  previousBatch?: { manifestPath: string; sha256: string };
  importedCounts: { createdCount: number; executableDecisionCount: number; labResultCount: number; rawFileCount: number; retractedCount: number; reviewDecisionCount: number; skippedExistingCount: number; supersededCount: number; incompleteRevisionCount: number };
  attachments: ClinicalFhirSnapshotAttachment[];
  documentAttachments: ClinicalDocumentAttachment[];
  pendingDocuments: ClinicalFhirPendingDocument[];
  authorizationRequired: boolean;
  completedRetrievalSlices: ClinicalFhirRetrievalSliceRef[];
  currentResourceIndex: number;
  cursor: string | null;
  errors: NonNullable<ClinicalFhirSnapshotImportInput["errors"]>;
  pageFetchCount: number;
  pages: ClinicalFhirSnapshotPage[];
  resourcePageStartIndex: number;
  seenCursors: string[];
  seenPageUrlHashes: string[];
  successfulPageCount: number;
  totalBodyBytes: number;
  totalResourceCount: number;
}

export interface ClinicalFhirRetrievalCheckpointRecord {
  checkpoint: ClinicalFhirRetrievalCheckpoint;
  identity: ClinicalFhirRetrievalCheckpointIdentity;
}

export interface ClinicalFhirSnapshotImportResult {
  receipt: ClinicalChangeReceipt;
  structuredEnrichmentSources?: ClinicalStructuredSource[];
  /** Downloaded documents whose parent this retrieval kept: their derived facts already stand. */
  keptDocumentAttachments?: ClinicalKeptAttachment[];
  canonical: {
    applied: boolean;
    createdCount: number;
    retractedCount: number;
    skippedExistingCount: number;
    supersededCount: number;
  };
  executableDecisionCount: number;
  labResultCount: number;
  incompleteRevisionCount: number;
  manifestPath: string;
  manifestSha256: string;
  rawFileCount: number;
  reviewDecisionCount: number;
}

export class ClinicalFhirSnapshotRejectedError extends Error {
  readonly code = "CLINICAL_FHIR_SNAPSHOT_REJECTED" as const;

  constructor(cause: unknown) {
    super("Clinical FHIR snapshot failed semantic validation.", { cause });
    this.name = "ClinicalFhirSnapshotRejectedError";
  }
}

export class ClinicalFhirRetrievalCheckpointError extends Error {
  readonly code = "CLINICAL_FHIR_RETRIEVAL_CHECKPOINT_INVALID" as const;

  constructor(cause?: unknown) {
    super("Clinical FHIR retrieval checkpoint is invalid.", { cause });
    this.name = "ClinicalFhirRetrievalCheckpointError";
  }
}

const clinicalFhirRetrievalCheckpointIdentitySchema = z
  .object({
    evidenceRepresentation: z.literal("original-json-v1").optional(),
    connectionId: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/u),
    fetchedAt: clinicalIsoDateTimeSchema,
    fhirBaseUrlHash: z.string().regex(SHA256_HEX_PATTERN),
    generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    grantedScopes: z.array(z.string().min(1).max(200)).max(50),
    patientIdHash: z.string().regex(SHA256_HEX_PATTERN),
    providerDirectoryEntryId: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/u)
      .optional(),
    requestedScopes: z.array(z.string().min(1).max(200)).max(50),
    retrievalJobId: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/u),
    retrievalProtocol: z.enum(clinicalRetrievalProtocols),
    retrievalSlices: clinicalFhirRetrievalSlicesSchema,
    runId: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/u),
    sourceSystem: clinicalSourceSystemSchema,
  })
  .strict();

const clinicalFhirRetrievalCheckpointSchema = z
  .object({
    batchIndex: z.number().int().nonnegative(),
    previousBatch: z.object({ manifestPath: clinicalRawPathSchema, sha256: z.string().regex(SHA256_HEX_PATTERN) }).strict().optional(),
    importedCounts: z.object({
      createdCount: z.number().int().nonnegative(), executableDecisionCount: z.number().int().nonnegative(),
      labResultCount: z.number().int().nonnegative(), rawFileCount: z.number().int().nonnegative(),
      retractedCount: z.number().int().nonnegative(), reviewDecisionCount: z.number().int().nonnegative(),
      skippedExistingCount: z.number().int().nonnegative(), supersededCount: z.number().int().nonnegative(),
      incompleteRevisionCount: z.number().int().nonnegative(),
    }).strict(),
    attachments: z.array(z.object({
      relativePath: z.string().regex(/^attachments\/[a-f0-9]{64}\.bin$/u),
      contentBase64: z.string(),
      extractedText: z.string().optional(),
    }).strict()).max(2_000),
    documentAttachments: clinicalDocumentAttachmentsSchema,
    pendingDocuments: z.array(clinicalDocumentAttachmentIdentitySchema.extend({
      ticket: z.string().min(1).max(16_384).nullable(),
      errorCode: z.string().min(1).max(128).optional(),
    }).strict()).max(2_000),
    authorizationRequired: z.boolean(),
    completedRetrievalSlices: z
      .array(clinicalFhirRetrievalSliceRefSchema)
      .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES),
    currentResourceIndex: z
      .number()
      .int()
      .nonnegative()
      .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES),
    cursor: z.string().min(1).max(2_048).nullable(),
    errors: z
      .array(
        z
          .object({
            code: z.string().min(1).max(128),
            message: z.string().min(1).max(512),
            queryScopeId: clinicalFhirQueryScopeIdSchema.optional(),
            resourceType: clinicalFhirResourceTypeSchema.optional(),
            sliceId: clinicalFhirSliceIdSchema.optional(),
          })
          .strict(),
      )
      .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES),
    identity: clinicalFhirRetrievalCheckpointIdentitySchema,
    identityHash: z.string().regex(SHA256_HEX_PATTERN),
    pageFetchCount: z.number().int().nonnegative(),
    pages: z
      .array(
        z
          .object({
            content: z.string(),
            pageUrlHash: z.string().regex(SHA256_HEX_PATTERN).optional(),
            queryScopeId: clinicalFhirQueryScopeIdSchema,
            resourceType: clinicalFhirResourceTypeSchema,
            sliceId: clinicalFhirSliceIdSchema,
          })
          .strict(),
      )
      .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES),
    resourcePageStartIndex: z
      .number()
      .int()
      .nonnegative()
      .max(CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES),
    schema: z.literal(CLINICAL_RETRIEVAL_CHECKPOINT_SCHEMA),
    seenCursors: z.array(z.string().min(1).max(2_048)),
    seenPageUrlHashes: z.array(z.string().regex(SHA256_HEX_PATTERN)),
    successfulPageCount: z.number().int().nonnegative(),
    totalBodyBytes: z.number().int().nonnegative().max(CLINICAL_RAW_RESOURCE_FILES_MAX_TOTAL_BYTES),
    totalResourceCount: z
      .number()
      .int()
      .nonnegative()
      .max(CLINICAL_RAW_MANIFEST_MAX_TOTAL_RESOURCES),
  })
  .strict()
  .superRefine((checkpoint, context) => {
    const slices = new Map(
      checkpoint.identity.retrievalSlices.map((slice) => [
        `${slice.queryScopeId}\n${slice.sliceId}`,
        slice,
      ]),
    );
    for (const item of [
      ...checkpoint.pages,
      ...checkpoint.completedRetrievalSlices,
      ...checkpoint.errors,
    ]) {
      if (
        "code" in item &&
        item.queryScopeId === undefined &&
        item.sliceId === undefined &&
        item.resourceType === undefined
      )
        continue;
      const slice = slices.get(`${item.queryScopeId}\n${item.sliceId}`);
      if (
        !slice ||
        ("resourceType" in item &&
          item.resourceType !== undefined &&
          item.resourceType !== slice.resourceType)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Checkpoint evidence must match its frozen retrieval slice.",
        });
      }
    }
    if (checkpoint.currentResourceIndex > slices.size) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Checkpoint position exceeds its retrieval plan.",
      });
    }
  });

export async function readClinicalFhirRetrievalCheckpoint(input: {
  identity: ClinicalFhirRetrievalCheckpointIdentity;
  vaultRoot: string;
}): Promise<ClinicalFhirRetrievalCheckpoint | null> {
  const record = await readClinicalFhirRetrievalCheckpointForRun(input);
  if (!record) {
    return null;
  }
  if (
    hashClinicalFhirRetrievalCheckpointIdentity(record.identity)
    !== hashClinicalFhirRetrievalCheckpointIdentity(input.identity)
  ) {
    throw new ClinicalFhirRetrievalCheckpointError(
      new TypeError("Clinical FHIR retrieval checkpoint identity changed."),
    );
  }
  return record.checkpoint;
}

export async function readClinicalFhirRetrievalCheckpointForRun(input: {
  identity: Pick<ClinicalFhirRetrievalCheckpointIdentity, "generation" | "runId">;
  vaultRoot: string;
}): Promise<ClinicalFhirRetrievalCheckpointRecord | null> {
  let raw: string;
  try {
    raw = await readFile(resolveClinicalFhirRetrievalCheckpointPath(input), "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }

  try {
    const parsed = clinicalFhirRetrievalCheckpointSchema.parse(JSON.parse(raw));
    if (
      parsed.identity.runId !== input.identity.runId
      || parsed.identity.generation !== input.identity.generation
      || parsed.identityHash !== hashClinicalFhirRetrievalCheckpointIdentity(parsed.identity)
    ) {
      throw new TypeError("Clinical FHIR retrieval checkpoint identity changed.");
    }
    assertClinicalFhirRetrievalCheckpointConsistent(parsed);
    const {
      identity,
      identityHash: _identityHash,
      schema: _schema,
      ...checkpoint
    } = parsed;
    return { checkpoint, identity };
  } catch (error) {
    throw new ClinicalFhirRetrievalCheckpointError(error);
  }
}

export async function writeClinicalFhirRetrievalCheckpoint(input: {
  checkpoint: ClinicalFhirRetrievalCheckpoint;
  identity: ClinicalFhirRetrievalCheckpointIdentity;
  vaultRoot: string;
}): Promise<void> {
  const parsed = encodeClinicalFhirRetrievalCheckpoint(input.checkpoint, input.identity);
  const directory = resolveRuntimePaths(input.vaultRoot).clinicalRecordsRuntimeRoot;
  await mkdir(directory, { mode: 0o700, recursive: true });
  await chmod(directory, 0o700);
  await writeJsonFileAtomic(resolveClinicalFhirRetrievalCheckpointPath(input), parsed, {
    mode: 0o600,
  });
}

export function encodeClinicalFhirRetrievalCheckpoint(checkpoint: unknown, identity: ClinicalFhirRetrievalCheckpointIdentity) {
  const parsed = clinicalFhirRetrievalCheckpointSchema.parse({
    ...(typeof checkpoint === "object" && checkpoint), identity, identityHash: hashClinicalFhirRetrievalCheckpointIdentity(identity),
    schema: CLINICAL_RETRIEVAL_CHECKPOINT_SCHEMA,
  });
  assertClinicalFhirRetrievalCheckpointConsistent(parsed);
  return parsed;
}

export async function clearClinicalFhirRetrievalCheckpoint(input: {
  identity: Pick<ClinicalFhirRetrievalCheckpointIdentity, "generation" | "runId">;
  vaultRoot: string;
}): Promise<void> {
  await rm(resolveClinicalFhirRetrievalCheckpointPath(input), { force: true });
}

/** Consume one encrypted staging item under the caller's member write fence. */
export async function importAppleHealthClinicalBatch(input: {
  body: Uint8Array;
  expectedBatchId?: string;
  /** Frozen by the server on first durable admission. */
  acceptedAt: string;
  /** Compare the staged member and this enrollment with current hosted authority. */
  assertCurrent: (enrollmentId: string) => Promise<void>;
  vaultRoot: string;
  signal?: AbortSignal;
}) {
  input.signal?.throwIfAborted();
  const { batchId, chart, clinicalType, enrollmentId, resources, skipped } = parseAppleHealthClinicalBatch(input.body);
  if (input.expectedBatchId !== undefined && batchId !== input.expectedBatchId) throw new Error("Clinical batch identity mismatch.");
  const assertCurrent = () => input.assertCurrent(enrollmentId);
  await assertCurrent();
  if (!chart || !resources.length) return { r4: 0, skipped, snapshot: null };

  const byFamily = new Map<typeof resources[number]["resourceType"], string[]>();
  for (const { resourceType, content } of resources) {
    const family = byFamily.get(resourceType) ?? [];
    family.push(content);
    byFamily.set(resourceType, family);
  }
  const retrievalSlices = Array.from(byFamily.keys(), (resourceType) => ({
    queryScopeId: clinicalType,
    sliceId: resourceType,
    resourceType,
    coverage: "healthkit-anchor" as const,
    queryFingerprint: createHash("sha256").update(JSON.stringify([clinicalType, resourceType])).digest("hex"),
  }));
  const snapshot = await importClinicalSnapshot({
    vaultRoot: input.vaultRoot, assertCurrent, signal: input.signal,
    evidenceRepresentation: "original-json-v1",
    connectionId: `apple-health-${chart.sourceBundleHash}`,
    retrievalJobId: batchId, fetchedAt: input.acceptedAt, sourceSystem: "apple-health-fhir",
    fhirBaseUrlHash: chart.fhirBaseUrlHash, patientIdHash: chart.patientIdHash,
    requestedScopes: [], grantedScopes: [], completedRetrievalSlices: [], retrievalSlices,
    retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
    pages: Array.from(byFamily, ([resourceType, entries]) => ({
      queryScopeId: clinicalType, sliceId: resourceType, resourceType,
      content: `[${entries.join(",")}]`,
    })),
  });
  return { r4: resources.length, skipped, snapshot };
}

export async function importClinicalFhirSnapshot(input: ClinicalFhirSnapshotImportInput, pageIndex?: number): Promise<ClinicalFhirSnapshotImportResult> {
  const result = await importClinicalSnapshot(input);
  if (pageIndex !== undefined) {
    // A disposable lookup must never strand a published batch before its enrichment admission.
    await rememberClinicalPage(input, pageIndex, result).catch(() => undefined);
  }
  return result;
}

type PreviousPage = NonNullable<Parameters<ClinicalImporterModule["buildClinicalImportPlanFromSnapshot"]>[0]["previousBatch"]>;

async function planClinicalSnapshot(input: ClinicalSnapshotInput, predecessor?: PreviousPage) {
  await yieldClinicalFhirImportControl(input.signal ?? null);
  let prepared: ReturnType<typeof prepareClinicalFhirSnapshot>;
  try {
    prepared = prepareClinicalFhirSnapshot(input);
  } catch (error) {
    throw new ClinicalFhirSnapshotRejectedError(error);
  }
  await yieldClinicalFhirImportControl(input.signal ?? null);
  const importer = await loadRuntimeModule<ClinicalImporterModule>(
    CLINICAL_IMPORTER_MODULE_SPECIFIER,
  );
  input.signal?.throwIfAborted();
  const previousBatch = predecessor ?? await readPreviousClinicalBatch(input);
  const attachmentFiles = await prepareClinicalDocumentExtraction(input);
  let plan: ClinicalImportPlan;
  let executableDecisions: EventImportDecision[];
  try {
    plan = importer.buildClinicalImportPlanFromSnapshot({
      attachments: attachmentFiles,
      ...(previousBatch ? { previousBatch } : {}),
      manifest: prepared.manifest,
      manifestPath: prepared.manifestPath,
      pages: prepared.pages.map((page) => ({
        content: page.content,
        relativePath: page.relativePath,
      })),
    });
    executableDecisions = importer.clinicalPlanToEventImportDecisions(plan);
  } catch (error) {
    throw new ClinicalFhirSnapshotRejectedError(error);
  }
  return { prepared, plan, executableDecisions };
}

/** Validate the fresh page and dry-run its publication against a fully attested retained page. */
export async function checkRepeatedClinicalPage(input: ClinicalFhirSnapshotImportInput, pageIndex: number, predecessor?: PreviousPage) {
  if (!input.batch || !input.generation || input.pages.length !== 1 || input.attachments?.some(item => item.extractedText !== undefined)) return null;
  try {
    return await previewRetainedPage(input, pageIndex, predecessor);
  } catch {
    // The ordinary import rechecks authority, validates input and reports its own failures.
    input.signal?.throwIfAborted();
    return null;
  }
}

async function verifyAndRecordRetainedPage(
  input: ClinicalFhirSnapshotImportInput,
  pageIndex: number,
  manifest: ClinicalRawManifest,
  retained: NonNullable<Awaited<ReturnType<typeof retainedClinicalPage>>>,
  sources: ClinicalStructuredSource[],
  keptAttachments: ClinicalKeptAttachment[],
): Promise<boolean> {
  if (sources.length || manifest.documentAttachments?.some(item => item.status === "downloaded")) {
    const { terminalClinicalEnrichmentCovers } = await import("./clinical-enrichment.js");
    // Web keeps offline_access only with an issued refresh token, so daily sync runs a later whole-history retrieval.
    const scheduledRepeat = input.grantedScopes.includes("offline_access");
    if (!await terminalClinicalEnrichmentCovers(input.vaultRoot, retained.manifestPath, retained.sha256, sources,
      keptAttachments, scheduledRepeat)) return false;
  }
  if (!retained.nextObservedSmokingEnds) return true;
  // Fail closed if the latest observed Epic smoking-status end cannot be persisted:
  // an elided read must never hide a subsequent backward stop-date correction.
  return await recordObservedClinicalRepeatSmokingEnds(input, pageIndex, retained.hint, retained.nextObservedSmokingEnds);
}

async function previewRetainedPage(input: ClinicalFhirSnapshotImportInput, pageIndex: number, predecessor?: PreviousPage) {
  const manifest = prepareClinicalFhirSnapshot(input).manifest;
  if (manifest.schemaVersion !== "murph.clinical-raw-manifest.v3") return null;
  // The index is disposable. Missing, obsolete or damaged proof takes the normal writer.
  const retained = await retainedClinicalPage(input, manifest, pageIndex);
  if (!retained) return null;
  const { prepared, plan, executableDecisions } = await planClinicalSnapshot(input, predecessor);
  const page = prepared.pages[0]!;
  const manifestContent = JSON.stringify(prepared.manifest, null, 2) + "\n";
  const manifestSha256 = createHash("sha256").update(manifestContent).digest("hex");
  await input.assertCurrent?.();
  return withCanonicalWriteLock(input.vaultRoot, async () => {
    input.signal?.throwIfAborted();
    // A committed current-run unit must replay its actual evidence and admissions.
    if (await currentClinicalSliceWasStaged(input.vaultRoot, prepared.manifestPath, manifest)) return null;
    const retainedDirectory = path.posix.dirname(retained.manifestPath);
    const currentDirectory = path.posix.dirname(prepared.manifestPath);
    const decisions = executableDecisions.map(decision => {
      const items = decision.action === "upsert" ? decision.payload.evidence : decision.evidence;
      const evidence = items?.map(item => ({ ...item, ...(item.rawRef?.startsWith(currentDirectory + "/")
        ? { rawRef: retainedDirectory + item.rawRef.slice(currentDirectory.length) } : {}) }));
      return decision.action === "upsert" ? { ...decision, payload: { ...decision.payload, evidence } } : { ...decision, evidence };
    });
    const retainedPage = { ...page, rawPath: retained.rawPath, content: retained.content };
    const pages = new Map([[retained.rawPath, retained.content]]);
    const holds = await retainUnchangedClinicalParserHolds({ vaultRoot: input.vaultRoot, decisions, manifest: retained.manifest, pages });
    const reviews = plan.decisions.filter(d => d.action === "review").length + holds.retainedCount;
    const publication = await prepareClinicalPublication(input, { ...retained, pages: [retainedPage] }, retained.sha256, holds.decisions, reviews);
    const confirmed = await confirmUnchangedClinicalSources({ vaultRoot: input.vaultRoot, decisions: publication.decisions, manifest: retained.manifest });
    const preview = confirmed.decisions.length ? await importEventBatch({ vaultRoot: input.vaultRoot, decisions: confirmed.decisions,
      apply: false, signal: input.signal }) : null;
    if (preview && (preview.createdCount || preview.supersededCount || preview.retractedCount || preview.eventIds.length || preview.retractedEventIds.length)) return null;
    let labResultCount = plan.decisions.filter(d => d.action === "upsert" && d.payload.kind === "test" && d.payload.testCategory === "laboratory").length - holds.retainedLabCount;
    if (publication.clinicalEvidence) {
      const proof = await clinicalUnitPublication(input.vaultRoot, publication.clinicalEvidence, { createdCount: 0, retractedCount: 0, supersededCount: 0 }, []);
      if (proof.witnesses?.length || !isDeepStrictEqual(proof.binding, retained.receipt.binding)) return null;
      labResultCount = proof.presentation.labResultCount;
    }
    const sources = clinicalStructuredSources(plan, new Map([[page.rawPath, retained.content]])).map(source => ({ ...source, rawRef: retained.rawPath }));
    if (!await verifyAndRecordRetainedPage(input, pageIndex, manifest, retained, sources, confirmed.kept.flatMap(source => source.attachments))) {
      return null;
    }
    return {
      previous: { manifestPath: prepared.manifestPath, manifestContent, page: { relativePath: page.relativePath, content: page.content } },
      manifestSha256,
      counts: { createdCount: 0, supersededCount: 0, retractedCount: 0, rawFileCount: 0, labResultCount,
        skippedExistingCount: confirmed.unchangedCount + (preview?.skippedExistingCount ?? 0), reviewDecisionCount: reviews,
        executableDecisionCount: executableDecisions.length, incompleteRevisionCount: plan.decisions.filter(d => d.action === "review" && d.disposition === "incomplete").length },
    };
  });
}

async function importClinicalSnapshot(
  input: ClinicalSnapshotInput,
): Promise<ClinicalFhirSnapshotImportResult> {
  const { prepared, plan, executableDecisions } = await planClinicalSnapshot(input);
  await yieldClinicalFhirImportControl(input.signal ?? null);
  await input.assertCurrent?.();
  input.signal?.throwIfAborted();
  let reviewDecisionCount = plan.decisions.filter(
    (decision) => decision.action === "review",
  ).length;
  let rawFileCount = 0;
  try {
    await withCanonicalWriteLock(input.vaultRoot, async () => {
      const rawContents = [
        ...await prepareClinicalDocumentRawContents(input, prepared.manifestPath),
        ...prepared.pages.map((page) => ({
          allowExistingMatch: true,
          content: page.content,
          mediaType: JSON_MEDIA_TYPE,
          originalFileName: path.posix.basename(page.relativePath),
          targetRelativePath: page.rawPath,
        })),
        {
          allowExistingMatch: true,
          content: `${JSON.stringify(prepared.manifest, null, 2)}\n`,
          mediaType: "application/json",
          originalFileName: "manifest.json",
          targetRelativePath: prepared.manifestPath,
        },
      ];

      await applyCanonicalWriteBatch({
        audit: {
          action: "raw_copy",
          commandName: "vault-usecases.importClinicalFhirSnapshot",
          summary: "Persisted an immutable clinical FHIR retrieval snapshot.",
        },
        operationType: "clinical_fhir_snapshot",
        rawContents,
        summary: "Persist clinical FHIR retrieval snapshot",
        vaultRoot: input.vaultRoot,
      });
      rawFileCount = rawContents.length;
    });
  } catch (error) {
    rethrowClinicalFhirImportError(error);
  }

  await yieldClinicalFhirImportControl(input.signal ?? null);
  await input.assertCurrent?.();
  input.signal?.throwIfAborted();
  const manifestSha256 = createHash("sha256").update(`${JSON.stringify(prepared.manifest, null, 2)}\n`).digest("hex");
  const identity = clinicalSnapshotIdentity(input, manifestSha256);
  const labs = plan.decisions.flatMap(decision => decision.action === "upsert" && decision.payload.kind === "test"
    && decision.payload.testCategory === "laboratory" ? [decision.payload.externalRef] : []);
  let retainedLabCount = 0;
  let kept: ClinicalKeptSource[] = [];
  const canonical = await withCanonicalWriteLock(input.vaultRoot, async () => {
    try {
      const saved = await readClinicalChangeReceipt(input.vaultRoot, identity);
      const retained = await retainUnchangedClinicalParserHolds({
        vaultRoot: input.vaultRoot, decisions: executableDecisions, manifest: prepared.manifest,
        pages: new Map(prepared.pages.map((page) => [page.rawPath, page.content])),
      });
      reviewDecisionCount += retained.retainedCount;
      retainedLabCount = retained.retainedLabCount;
      if (saved) {
        kept = await keptClinicalSourcesOnReplay({ vaultRoot: input.vaultRoot, decisions: retained.decisions, manifest: prepared.manifest, receipt: saved });
        return replayClinicalSnapshot(input, retained.decisions, saved);
      }
      const publication = await prepareClinicalPublication(input, prepared, manifestSha256, retained.decisions, reviewDecisionCount);
      const confirmed = await confirmUnchangedClinicalSources({ vaultRoot: input.vaultRoot, decisions: publication.decisions, manifest: prepared.manifest });
      const result = await importEventBatch({ apply: true, receiptIdentity: identity, decisions: confirmed.decisions,
        clinicalEvidence: publication.clinicalEvidence,
        signal: input.signal, vaultRoot: input.vaultRoot });
      kept = keptClinicalSources(confirmed.kept, result);
      return { ...result, skippedExistingCount: result.skippedExistingCount + confirmed.unchangedCount };
    } catch (error) {
      rethrowClinicalFhirImportError(error);
    }
  });

  const counts = canonical.receipt.presentation ?? { ...canonical, reviewDecisionCount, labResultCount: labs.length - retainedLabCount };
  return {
    receipt: canonical.receipt,
    canonical: {
      applied: canonical.applied,
      createdCount: counts.createdCount,
      retractedCount: counts.retractedCount,
      skippedExistingCount: canonical.skippedExistingCount,
      supersededCount: counts.supersededCount,
    },
    structuredEnrichmentSources: clinicalStructuredSources(plan, new Map(prepared.pages.map((page) => [page.rawPath, page.content]))),
    keptDocumentAttachments: kept.flatMap((source) => source.attachments),
    executableDecisionCount: executableDecisions.length,
    labResultCount: counts.labResultCount,
    incompleteRevisionCount: plan.decisions.filter((decision) => decision.action === "review" && decision.disposition === "incomplete").length,
    manifestPath: prepared.manifestPath,
    manifestSha256,
    rawFileCount,
    reviewDecisionCount: counts.reviewDecisionCount,
  };
}

function clinicalSnapshotIdentity(input: ClinicalSnapshotInput, manifestSha256: string): ClinicalChangeReceiptIdentity {
  // File digests and the predecessor are already bound by the immutable manifest.
  const suppliedText = (input.attachments ?? []).flatMap((file) => file.extractedText === undefined
    ? [] : [[file.relativePath, file.extractedText] as const]).sort(([left], [right]) => left.localeCompare(right));
  return {
    connectionId: input.connectionId,
    runId: input.batch?.runId ?? input.retrievalJobId,
    unit: { kind: "retrieval", batch: input.batch?.index ?? 0, ...(input.generation === undefined ? {} : { generation: input.generation }) },
    inputDigest: createHash("sha256").update(JSON.stringify([manifestSha256, suppliedText])).digest("hex"),
  };
}

async function replayClinicalSnapshot(input: ClinicalSnapshotInput, decisions: EventImportDecision[], receipt: ClinicalChangeReceipt) {
  // Legacy counts include the saved child facets covered by a parent withdrawal.
  // Ask Core to expand those withdrawals without republishing the completed import.
  const withdrawals = decisions.filter((decision) => decision.action === "retract" && decision.retractFacetPrefixes);
  const preview = withdrawals.length ? await importEventBatch({
    vaultRoot: input.vaultRoot, decisions: withdrawals, apply: false, signal: input.signal,
  }) : null;
  return { receipt, applied: false, createdCount: 0, retractedCount: 0, supersededCount: 0,
    skippedExistingCount: decisions.length - withdrawals.length + (preview?.skippedExistingCount ?? 0) };
}

function resolveClinicalFhirRetrievalCheckpointPath(input: {
  identity: Pick<ClinicalFhirRetrievalCheckpointIdentity, "generation" | "runId">;
  vaultRoot: string;
}): string {
  const fileName = `${createHash("sha256")
    .update(`${input.identity.runId}\n${input.identity.generation}`, "utf8")
    .digest("hex")}.json`;
  return path.join(
    resolveRuntimePaths(input.vaultRoot).clinicalRecordsRuntimeRoot,
    fileName,
  );
}

export function hashClinicalFhirRetrievalCheckpointIdentity(
  identity: ClinicalFhirRetrievalCheckpointIdentity,
): string {
  const normalized = {
    ...(identity.evidenceRepresentation && { evidenceRepresentation: identity.evidenceRepresentation }),
    connectionId: identity.connectionId,
    fetchedAt: identity.fetchedAt,
    fhirBaseUrlHash: identity.fhirBaseUrlHash,
    generation: identity.generation,
    grantedScopes: [...identity.grantedScopes],
    patientIdHash: identity.patientIdHash,
    providerDirectoryEntryId: identity.providerDirectoryEntryId ?? null,
    requestedScopes: [...identity.requestedScopes],
    retrievalJobId: identity.retrievalJobId,
    retrievalProtocol: identity.retrievalProtocol,
    retrievalSlices: clinicalFhirRetrievalSlicesSchema.parse(identity.retrievalSlices),
    runId: identity.runId,
    sourceSystem: clinicalSourceSystemSchema.parse(identity.sourceSystem),
  };
  return createHash("sha256")
    .update(JSON.stringify(normalized), "utf8")
    .digest("hex");
}

function assertClinicalFhirRetrievalCheckpointConsistent(
  checkpoint: z.infer<typeof clinicalFhirRetrievalCheckpointSchema>,
): void {
  if (
    checkpoint.resourcePageStartIndex > checkpoint.pages.length
    || checkpoint.successfulPageCount < checkpoint.pages.length
    || checkpoint.pageFetchCount < checkpoint.successfulPageCount
    || (
      new Set(checkpoint.completedRetrievalSlices.map((slice) =>
        `${slice.queryScopeId}\n${slice.sliceId}`
      )).size !== checkpoint.completedRetrievalSlices.length
    )
    || new Set(checkpoint.seenCursors).size !== checkpoint.seenCursors.length
    || new Set(checkpoint.seenPageUrlHashes).size
      !== checkpoint.seenPageUrlHashes.length
  ) {
    throw new TypeError("Clinical FHIR retrieval checkpoint counters are inconsistent.");
  }

  const attachmentFiles = new Map(checkpoint.attachments.map((attachment) => [attachment.relativePath, attachment]));
  if (attachmentFiles.size !== checkpoint.attachments.length) throw new TypeError("Clinical checkpoint repeats document bytes.");
  for (const document of checkpoint.documentAttachments) {
    if (document.status !== "downloaded") continue;
    const file = attachmentFiles.get(document.relativePath);
    const bytes = file ? decodeClinicalDocumentBase64(file.contentBase64) : null;
    if (!bytes || bytes.length !== document.byteLength || hashClinicalDocumentBytes(bytes) !== document.sha256) throw new TypeError("Clinical checkpoint document integrity is invalid.");
  }
  let stagedBytes = 0;
  for (const page of checkpoint.pages) {
    const pageBytes = Buffer.byteLength(page.content, "utf8");
    if (pageBytes > CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES) {
      throw new TypeError("Clinical FHIR retrieval checkpoint page is too large.");
    }
    stagedBytes += pageBytes;
  }
  if (stagedBytes > checkpoint.totalBodyBytes) {
    throw new TypeError("Clinical FHIR retrieval checkpoint byte count is inconsistent.");
  }
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && error.code === "ENOENT";
}

function rethrowClinicalFhirImportError(error: unknown): never {
  if (isVaultError(error) && TERMINAL_CLINICAL_IMPORT_ERROR_CODES.has(error.code)) {
    throw new ClinicalFhirSnapshotRejectedError(error);
  }
  throw error;
}

async function yieldClinicalFhirImportControl(signal: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) {
    return;
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  signal.throwIfAborted();
}

function prepareClinicalFhirSnapshot(input: ClinicalSnapshotInput): {
  manifest: ClinicalRawManifest;
  manifestPath: string;
  pages: Array<ClinicalFhirSnapshotPage & {
    rawPath: string;
    relativePath: string;
  }>;
} {
  if (input.pages.length > CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES) {
    throw new ContractValidationError(
      `Clinical FHIR snapshot exceeds ${CLINICAL_RAW_MANIFEST_MAX_RESOURCE_FILES} raw page files.`,
    );
  }

  const manifestPath = clinicalRawPathSchema.parse(
    `raw/clinical/fhir/${input.connectionId}/${input.retrievalJobId}/manifest.json`,
  );
  const ordinalsByRetrieval = new Map<string, number>();
  let totalBytes = 0;
  const pages = input.pages.map((page) => {
    const resourceType = clinicalFhirResourceTypeSchema.parse(page.resourceType);
    const queryScopeId = page.queryScopeId;
    const sliceId = page.sliceId;
    const byteSize = Buffer.byteLength(page.content, "utf8");
    if (byteSize > CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES) {
      throw new ContractValidationError(
        `Clinical FHIR raw page exceeds ${CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES} bytes.`,
      );
    }
    totalBytes += byteSize;
    if (totalBytes > CLINICAL_RAW_RESOURCE_FILES_MAX_TOTAL_BYTES) {
      throw new ContractValidationError(
        `Clinical FHIR raw pages exceed ${CLINICAL_RAW_RESOURCE_FILES_MAX_TOTAL_BYTES} total bytes.`,
      );
    }

    const retrievalKey = `${queryScopeId}\n${sliceId}`;
    const ordinal = (ordinalsByRetrieval.get(retrievalKey) ?? 0) + 1;
    ordinalsByRetrieval.set(retrievalKey, ordinal);
    const relativePath = `${queryScopeId}/${sliceId}/${resourceType}/page-${String(ordinal).padStart(4, "0")}.json`;
    return {
      ...page,
      rawPath: clinicalRawPathSchema.parse(
        `${path.posix.dirname(manifestPath)}/${relativePath}`,
      ),
      relativePath,
      queryScopeId,
      sliceId,
      resourceType,
    };
  });

  const manifestBase = {
    kind: "clinical_fhir_retrieval",
    connectionId: input.connectionId,
    retrievalJobId: input.retrievalJobId,
    ...(input.providerDirectoryEntryId
      ? { providerDirectoryEntryId: input.providerDirectoryEntryId }
      : {}),
    sourceSystem: input.sourceSystem,
    fhirBaseUrlHash: input.fhirBaseUrlHash,
    patientIdHash: input.patientIdHash,
    fetchedAt: input.fetchedAt,
    requestedScopes: input.requestedScopes,
    grantedScopes: input.grantedScopes,
  } as const;
  const resourceFiles = pages.map((page) => ({
    queryScopeId: page.queryScopeId,
    sliceId: page.sliceId,
    resourceType: page.resourceType,
    relativePath: page.relativePath,
    count: countClinicalFhirPageResources(page.content),
    sha256: createHash("sha256").update(page.content, "utf8").digest("hex"),
    ...(page.pageUrlHash ? { pageUrlHash: page.pageUrlHash } : {}),
  }));
  const manifest = clinicalRawManifestSchema.parse({
    ...manifestBase,
    ...(input.retrievalProtocol === CLINICAL_RECEIPT_PROTOCOL ? { retrievalProtocol: input.retrievalProtocol } : {}),
    schemaVersion: "murph.clinical-raw-manifest.v3",
    ...(input.batch ? { batch: input.batch } : {}),
    resourceFiles,
    retrievalSlices: input.retrievalSlices,
    completedRetrievalSlices: input.completedRetrievalSlices,
    ...(input.documentAttachments ? { documentAttachments: input.documentAttachments } : {}),
    ...(input.errors ? { errors: input.errors } : {}),
  });

  return {
    manifest,
    manifestPath,
    pages,
  };
}

async function prepareClinicalDocumentRawContents(
  input: ClinicalSnapshotInput,
  manifestPath: string,
) {
  const files = new Map((input.attachments ?? []).map((attachment) => [attachment.relativePath, attachment]));
  const prepared = new Map<string, { allowExistingMatch: true; content: Uint8Array; mediaType: string; originalFileName: string; targetRelativePath: string }>();
  for (const attachment of input.documentAttachments ?? []) {
    if (attachment.status !== "downloaded" || prepared.has(attachment.relativePath)) continue;
    const file = files.get(attachment.relativePath);
    const bytes = file ? decodeClinicalDocumentBase64(file.contentBase64) : null;
    if (!bytes || bytes.length !== attachment.byteLength || hashClinicalDocumentBytes(bytes) !== attachment.sha256) {
      throw new ClinicalFhirSnapshotRejectedError(new ContractValidationError("Clinical document bytes do not match the manifest."));
    }
    const rawRef = clinicalRawPathSchema.parse(`${path.posix.dirname(manifestPath)}/${attachment.relativePath}`);
    // Replays still validate the original provider bytes above. Retention receipts
    // permit an exact existing minimized postimage without restoring omitted data.
    const retained = await readMinimizedClinicalDocument({ vaultRoot: input.vaultRoot,
      source: { rawRef, sha256: attachment.sha256, byteLength: attachment.byteLength, mediaType: attachment.mediaType },
    }) ?? bytes;
    prepared.set(attachment.relativePath, {
      allowExistingMatch: true,
      content: retained,
      mediaType: attachment.mediaType,
      originalFileName: path.posix.basename(attachment.relativePath),
      targetRelativePath: clinicalRawPathSchema.parse(`${path.posix.dirname(manifestPath)}/${attachment.relativePath}`),
    });
  }
  return [...prepared.values()];
}

async function readPreviousClinicalBatch(input: ClinicalSnapshotInput) {
  if (!input.batch?.previous) return undefined;
  const previous = input.batch.previous;
  const expectedPath = `raw/clinical/fhir/${input.connectionId}/${input.batch.runId}-batch-${input.batch.index - 1}/manifest.json`;
  if (previous.manifestPath !== expectedPath) throw new ClinicalFhirSnapshotRejectedError(new ContractValidationError("Clinical batch predecessor path is invalid."));
  const manifestContent = await readFile(path.join(input.vaultRoot, clinicalRawPathSchema.parse(previous.manifestPath)), "utf8");
  if (createHash("sha256").update(manifestContent, "utf8").digest("hex") !== previous.sha256) throw new ClinicalFhirSnapshotRejectedError(new TypeError("Clinical batch predecessor digest is invalid."));
  const manifest = clinicalRawManifestSchema.parse(JSON.parse(manifestContent));
  const protocol = ("retrievalProtocol" in manifest && manifest.retrievalProtocol) || "query-slices-v2";
  if (protocol !== input.retrievalProtocol) throw new ClinicalFhirSnapshotRejectedError(new TypeError("Clinical batch predecessor protocol changed."));
  if (manifest.resourceFiles.length !== 1) throw new ClinicalFhirSnapshotRejectedError(new TypeError("Clinical batch predecessor page is invalid."));
  const relativePath = manifest.resourceFiles[0]!.relativePath;
  const content = await readFile(path.join(input.vaultRoot, path.posix.dirname(previous.manifestPath), relativePath), "utf8");
  return { manifestPath: previous.manifestPath, manifestContent, page: { relativePath, content } };
}

async function prepareClinicalDocumentExtraction(input: ClinicalSnapshotInput): Promise<ClinicalFhirSnapshotAttachment[]> {
  const files: ClinicalFhirSnapshotAttachment[] = [];
  for (const attachment of input.attachments ?? []) {
    input.signal?.throwIfAborted();
    const evidence = input.documentAttachments?.find((document) => document.status === "downloaded" && document.relativePath === attachment.relativePath);
    if (!evidence || evidence.status !== "downloaded") throw new ClinicalFhirSnapshotRejectedError(new ContractValidationError("Clinical document has no bound evidence."));
    const bytes = decodeClinicalDocumentBase64(attachment.contentBase64);
    if (!bytes || hashClinicalDocumentBytes(bytes) !== evidence.sha256 || bytes.length !== evidence.byteLength) throw new ClinicalFhirSnapshotRejectedError(new ContractValidationError("Clinical document integrity validation failed."));
    const extractedText = attachment.extractedText ?? await extractClinicalDocumentText({ bytes, mediaType: evidence.mediaType, signal: input.signal, vaultRoot: input.vaultRoot });
    files.push({ ...attachment, ...(extractedText ? { extractedText } : {}) });
  }
  return files;
}

/** Reuse the importer-owned clinical charset and markup rules at the runtime boundary. */
export async function readClinicalDocumentSourceText(input: {
  bytes: Uint8Array;
  mediaType: string;
}): Promise<string | undefined> {
  const importer = await loadRuntimeModule<ClinicalImporterModule>(CLINICAL_IMPORTER_MODULE_SPECIFIER);
  return importer.readClinicalAttachmentText(input.bytes, input.mediaType);
}
