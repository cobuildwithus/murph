import { CLINICAL_RECEIPT_PROTOCOL, clinicalRetrievalProtocols } from "@murphai/clinical-records/retrieval-limits";
export * from "./apple-clinical.ts";
export { clinicalRecordRecipients } from "./clinical-record-recipients.ts";
import {
  CLINICAL_FHIR_RESOURCE_TYPES,
  clinicalFhirResourceTypeSchema,
  clinicalFhirRetrievalSliceSchema,
  clinicalFhirRetrievalSlicesSchema,
  clinicalIsoDateTimeSchema,
  clinicalSourceSystemSchema,
} from "@murphai/clinical-records";
import * as z from "@murphai/contracts/zod-runtime";
import {
  HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE,
  HOSTED_CLINICAL_RECORDS_CONNECT_LINK_PATH,
  HOSTED_CLINICAL_RECORDS_CONNECT_LINK_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_DIRECTORY_SEARCH_PATH,
  HOSTED_CLINICAL_RECORDS_DIRECTORY_SEARCH_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_ERROR_CODE_MAX_CHARS,
  HOSTED_CLINICAL_RECORDS_ERROR_CODE_PATTERN,
  HOSTED_CLINICAL_RECORDS_IDENTIFIER_MAX_CHARS,
  HOSTED_CLINICAL_RECORDS_IDENTIFIER_PATTERN,
  HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_BYTES,
  HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS,
  HOSTED_CLINICAL_RECORDS_FETCH_DOCUMENT_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_RUNTIME_FETCH_DOCUMENT_PATH,
  HOSTED_CLINICAL_RECORDS_MAX_CURSOR_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGES,
  HOSTED_CLINICAL_RECORDS_MAX_TOTAL_BODY_BYTES,
  HOSTED_CLINICAL_RECORDS_RECORD_OUTCOME_REQUEST_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_RUNTIME_FETCH_PAGE_PATH,
  HOSTED_CLINICAL_RECORDS_RUNTIME_READ_RUN_PATH,
  HOSTED_CLINICAL_RECORDS_RUNTIME_RECORD_OUTCOME_PATH,
  parseHostedClinicalRecordsIdentifier,
  parseHostedClinicalRecordsRecordOutcomeRequest,
  type HostedClinicalRecordsOutcomeCounts,
  type HostedClinicalRecordsRecordOutcomeRequest,
} from "./clinical-records-boundary.ts";

export {
  HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE,
  HOSTED_CLINICAL_RECORDS_CONNECT_LINK_PATH,
  HOSTED_CLINICAL_RECORDS_CONNECT_LINK_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_DIRECTORY_SEARCH_PATH,
  HOSTED_CLINICAL_RECORDS_DIRECTORY_SEARCH_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_ERROR_CODE_MAX_CHARS,
  HOSTED_CLINICAL_RECORDS_ERROR_CODE_PATTERN,
  HOSTED_CLINICAL_RECORDS_IDENTIFIER_MAX_CHARS,
  HOSTED_CLINICAL_RECORDS_IDENTIFIER_PATTERN,
  HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_BYTES,
  HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS,
  HOSTED_CLINICAL_RECORDS_FETCH_DOCUMENT_RESPONSE_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_RUNTIME_FETCH_DOCUMENT_PATH,
  HOSTED_CLINICAL_RECORDS_MAX_CURSOR_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS,
  HOSTED_CLINICAL_RECORDS_MAX_PAGES,
  HOSTED_CLINICAL_RECORDS_MAX_TOTAL_BODY_BYTES,
  HOSTED_CLINICAL_RECORDS_RECORD_OUTCOME_REQUEST_MAX_BYTES,
  HOSTED_CLINICAL_RECORDS_RUNTIME_FETCH_PAGE_PATH,
  HOSTED_CLINICAL_RECORDS_RUNTIME_READ_RUN_PATH,
  HOSTED_CLINICAL_RECORDS_RUNTIME_RECORD_OUTCOME_PATH,
  parseHostedClinicalRecordsIdentifier,
  parseHostedClinicalRecordsRecordOutcomeRequest,
  type HostedClinicalRecordsOutcomeCounts,
  type HostedClinicalRecordsRecordOutcomeRequest,
};

export const HOSTED_CLINICAL_RECORDS_MAX_RESOURCE_FAMILIES =
  CLINICAL_FHIR_RESOURCE_TYPES.length;

const identifierSchema = z
  .string()
  .min(1)
  .max(HOSTED_CLINICAL_RECORDS_IDENTIFIER_MAX_CHARS)
  .regex(HOSTED_CLINICAL_RECORDS_IDENTIFIER_PATTERN);
export { CLINICAL_TEXT_TRANSPORT_BLOCK, parseHostedClinicalCheckpointRequest, type HostedClinicalChangeProof } from "./clinical-records-boundary.ts";

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const errorCodeSchema = z
  .string()
  .min(1)
  .max(HOSTED_CLINICAL_RECORDS_ERROR_CODE_MAX_CHARS)
  .regex(HOSTED_CLINICAL_RECORDS_ERROR_CODE_PATTERN);

export const hostedClinicalRecordsConnectLinkRequestSchema = z.object({
  requestKey: z.string().regex(/^scheduled_[a-f0-9]{64}$/u).optional(),
}).strict();

const hostedClinicalRecordsConnectUrlSchema = z.string().url().max(2_048).refine(
  isHostedClinicalRecordsConnectUrl,
  "Hosted clinical records connect URL is invalid.",
);

export const hostedClinicalRecordsConnectLinkResponseSchema = z.object({
  connectUrl: hostedClinicalRecordsConnectUrlSchema,
  expiresAt: clinicalIsoDateTimeSchema.nullable(),
  ok: z.literal(true),
}).strict();

export const hostedClinicalRecordsDirectorySearchRequestSchema = z.object({
  query: z.string().trim().min(2).max(120),
}).strict();

// The public app link for one portal: `#find=<name>&provider=<id>`, form encoded.
const medicalRecordsFindUrlSchema = z.string().max(1_024)
  .regex(/^https:\/\/www\.withmurph\.ai\/connect\/medical-records#find=[^#&]+&provider=[a-z0-9-]+$/u);
const directoryText = (max: number) => z.string().min(1).max(max).optional();

export const hostedClinicalRecordsDirectoryMatchSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("hospital"),
    name: z.string().min(1).max(160),
    place: directoryText(240),
    connectUrl: medicalRecordsFindUrlSchema,
  }).strict(),
  z.object({
    kind: z.literal("doctor"),
    name: z.string().min(1).max(160),
    specialty: directoryText(120),
    practice: directoryText(160),
    place: directoryText(240),
    recordsFrom: directoryText(160),
    connectUrl: medicalRecordsFindUrlSchema.optional(),
  }).strict(),
]);

export const hostedClinicalRecordsDirectorySearchResponseSchema = z.object({
  matches: z.array(hostedClinicalRecordsDirectoryMatchSchema).max(10),
  ok: z.literal(true),
}).strict();

export type HostedClinicalRecordsDirectorySearchRequest = z.infer<typeof hostedClinicalRecordsDirectorySearchRequestSchema>;
export type HostedClinicalRecordsDirectoryMatch = z.infer<typeof hostedClinicalRecordsDirectoryMatchSchema>;
export type HostedClinicalRecordsDirectorySearchResponse = z.infer<typeof hostedClinicalRecordsDirectorySearchResponseSchema>;

export const hostedClinicalRecordsSyncRequestedWakeSchema = z.object({
  eventId: z.string().min(1),
  generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  kind: z.literal("clinical-records.sync-requested"),
  occurredAt: z.string().min(1),
  runId: identifierSchema,
  userId: z.string().min(1),
}).strict();

export const hostedClinicalRecordsReadRunRequestSchema = z.object({
  generation: z.number().int().min(1),
  runId: identifierSchema,
}).strict();

export const clinicalNotificationRequestSchema = hostedClinicalRecordsReadRunRequestSchema.extend({
  purpose: z.literal("notification"),
  savedReplyResult: z.object({ turnId: z.string().regex(/^turn_[a-f0-9]{32}$/u),
    status: z.enum(["missing", "drained"]) }).strict().optional(),
}).strict();

export const clinicalNotificationDecisionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off") }).strict(),
  z.object({ mode: z.literal("detail"), savedTurnId: z.string().regex(/^turn_[a-f0-9]{32}$/u).optional(), threadId: z.string().min(1).max(256) }).strict(),
]);
export type ClinicalNotificationDecision = z.infer<typeof clinicalNotificationDecisionSchema>;

export const hostedClinicalRecordsRetrievalSliceSchema = clinicalFhirRetrievalSliceSchema;

const hostedClinicalRecordsRunDescriptorBaseShape = {
  connectionId: identifierSchema,
  fetchedAt: clinicalIsoDateTimeSchema,
  fhirBaseUrlHash: sha256Schema,
  generation: z.number().int().min(1),
  grantedScopes: z.array(z.string().min(1).max(200)).max(50),
  patientIdHash: sha256Schema,
  providerDirectoryEntryId: identifierSchema.optional(),
  requestedScopes: z.array(z.string().min(1).max(200)).max(50),
  retrievalJobId: identifierSchema,
  runId: identifierSchema,
  sourceSystem: clinicalSourceSystemSchema,
} satisfies z.ZodRawShape;

export const hostedClinicalRecordsRunDescriptorSchema = z.object({
  ...hostedClinicalRecordsRunDescriptorBaseShape,
  evidenceRepresentation: z.literal("original-json-v1").optional(),
  changeReceipts: z.literal(true).optional(),
  retrievalProtocol: z.enum(clinicalRetrievalProtocols),
  retrievalSlices: clinicalFhirRetrievalSlicesSchema,
}).strict();


export const hostedClinicalRecordsReadRunResponseSchema = z.discriminatedUnion("status", [
  z.object({
    run: hostedClinicalRecordsRunDescriptorSchema,
    status: z.literal("ready"),
  }).strict(),
  z.object({
    errorCode: errorCodeSchema,
    retryable: z.boolean(),
    status: z.literal("unavailable"),
  }).strict(),
]);

const hostedClinicalRecordsFetchPageRequestBaseShape = {
  cursor: z.string().min(1).max(HOSTED_CLINICAL_RECORDS_MAX_CURSOR_CHARS).nullable(),
  generation: z.number().int().min(1),
  requestId: identifierSchema,
  resourceType: clinicalFhirResourceTypeSchema,
  runId: identifierSchema,
} satisfies z.ZodRawShape;

export const hostedClinicalRecordsFetchPageRequestSchema = z.object({
  ...hostedClinicalRecordsFetchPageRequestBaseShape,
  queryFingerprint: sha256Schema,
  queryScopeId: clinicalFhirRetrievalSliceSchema.options[0].shape.queryScopeId,
  retrievalProtocol: z.enum(clinicalRetrievalProtocols),
  sliceId: clinicalFhirRetrievalSliceSchema.options[0].shape.sliceId,
}).strict();


export const hostedClinicalRecordsDocumentDescriptorSchema = z.object({
  parentPageSha256: sha256Schema,
  resourceType: z.enum(["DocumentReference", "DiagnosticReport"]),
  resourceId: z.string().regex(/^[A-Za-z0-9.-]{1,200}$/u),
  attachmentIndex: z.number().int().nonnegative().max(1_999),
  ticket: z.string().min(1).max(HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS).nullable(),
  errorCode: errorCodeSchema.optional(),
}).strict();
export type HostedClinicalRecordsDocumentDescriptor = z.infer<typeof hostedClinicalRecordsDocumentDescriptorSchema>;

export const hostedClinicalRecordsFetchDocumentRequestSchema = z.object({
  retrievalProtocol: z.literal(CLINICAL_RECEIPT_PROTOCOL).optional(),
  runId: identifierSchema,
  generation: z.number().int().min(1),
  ticket: z.string().min(1).max(HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS),
}).strict();
export type HostedClinicalRecordsFetchDocumentRequest = z.infer<typeof hostedClinicalRecordsFetchDocumentRequestSchema>;

export const hostedClinicalRecordsFetchDocumentResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("document"),
    contentBase64: z.string().max(Math.ceil(HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_BYTES / 3) * 4),
    mediaType: z.string().min(1).max(255),
    sha256: sha256Schema,
    byteLength: z.number().int().min(1).max(HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_BYTES),
  }).strict(),
  z.object({status: z.literal("unavailable"), errorCode: errorCodeSchema, retryable: z.boolean()}).strict(),
]);
export type HostedClinicalRecordsFetchDocumentResponse = z.infer<typeof hostedClinicalRecordsFetchDocumentResponseSchema>;
export function parseHostedClinicalRecordsFetchDocumentResponse(value: unknown): HostedClinicalRecordsFetchDocumentResponse {
  return hostedClinicalRecordsFetchDocumentResponseSchema.parse(value);
}
export function parseHostedClinicalRecordsFetchDocumentRequest(value: unknown): HostedClinicalRecordsFetchDocumentRequest {
  return hostedClinicalRecordsFetchDocumentRequestSchema.parse(value);
}

export const hostedClinicalRecordsFetchPageResponseSchema = z.discriminatedUnion("status", [
  z.object({
    body: z.string().max(HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS),
    nextCursor: z.string().min(1).max(HOSTED_CLINICAL_RECORDS_MAX_CURSOR_CHARS).nullable(),
    pageUrlHash: sha256Schema.optional(),
    documents: z.array(hostedClinicalRecordsDocumentDescriptorSchema).max(HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS).optional(),
    status: z.literal("page"),
  }).strict(),
  z.object({
    errorCode: errorCodeSchema,
    retryable: z.boolean(),
    status: z.literal("unavailable"),
  }).strict(),
]);

export const hostedClinicalRecordsRecordOutcomeResponseSchema = z.object({
  ok: z.literal(true),
}).strict();

export type HostedClinicalRecordsRetrievalSlice = z.infer<
  typeof hostedClinicalRecordsRetrievalSliceSchema
>;
export type HostedClinicalRecordsConnectLinkResponse = z.infer<
  typeof hostedClinicalRecordsConnectLinkResponseSchema
>;
export type HostedClinicalRecordsConnectLinkRequest = z.infer<
  typeof hostedClinicalRecordsConnectLinkRequestSchema
>;
export type HostedClinicalRecordsRunDescriptor = z.infer<
  typeof hostedClinicalRecordsRunDescriptorSchema
>;
export type HostedClinicalRecordsReadRunResponse = z.infer<
  typeof hostedClinicalRecordsReadRunResponseSchema
>;
export type HostedClinicalRecordsReadRunRequest = z.infer<
  typeof hostedClinicalRecordsReadRunRequestSchema
>;
export type HostedClinicalRecordsFetchPageRequest = z.infer<
  typeof hostedClinicalRecordsFetchPageRequestSchema
>;
export type HostedClinicalRecordsFetchPageResponse = z.infer<
  typeof hostedClinicalRecordsFetchPageResponseSchema
>;
export type HostedExecutionClinicalRecordsSyncRequestedWake = z.infer<
  typeof hostedClinicalRecordsSyncRequestedWakeSchema
>;

export function buildHostedExecutionClinicalRecordsSyncRequestedWake(
  input: Omit<HostedExecutionClinicalRecordsSyncRequestedWake, "kind">,
): HostedExecutionClinicalRecordsSyncRequestedWake {
  return parseHostedClinicalRecordsSyncRequestedWake({
    ...input,
    kind: "clinical-records.sync-requested",
  });
}

export function parseHostedClinicalRecordsSyncRequestedWake(
  value: unknown,
): HostedExecutionClinicalRecordsSyncRequestedWake {
  return hostedClinicalRecordsSyncRequestedWakeSchema.parse(value);
}

export function parseHostedClinicalRecordsConnectLinkResponse(
  value: unknown,
): HostedClinicalRecordsConnectLinkResponse {
  return hostedClinicalRecordsConnectLinkResponseSchema.parse(value);
}

function isHostedClinicalRecordsConnectUrl(value: string): boolean {
  const url = new URL(value);
  const httpLoopbackAllowed = url.protocol === "http:"
    && isLoopbackHostname(url.hostname);
  if (
    (url.protocol !== "https:" && !httpLoopbackAllowed)
    || url.username.length > 0
    || url.password.length > 0
    || url.pathname !== "/records/connect"
  ) {
    return false;
  }

  if (
    url.hash.length === 0
    && url.searchParams.size === 1
    && url.searchParams.get("launch") === "clinical-records"
  ) {
    return true;
  }
  if (url.search.length > 0) {
    return false;
  }

  return /^clinicalRecordsIntent=cr_[A-Za-z0-9_-]{32}$/u.test(
    url.hash.slice(1),
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "::1";
}

export function parseHostedClinicalRecordsRunDescriptor(
  value: unknown,
): HostedClinicalRecordsRunDescriptor {
  return hostedClinicalRecordsRunDescriptorSchema.parse(value);
}

export function parseHostedClinicalRecordsReadRunRequest(
  value: unknown,
): HostedClinicalRecordsReadRunRequest {
  return hostedClinicalRecordsReadRunRequestSchema.parse(value);
}

export function parseHostedClinicalRecordsFetchPageRequest(
  value: unknown,
): HostedClinicalRecordsFetchPageRequest {
  return hostedClinicalRecordsFetchPageRequestSchema.parse(value);
}

export function parseHostedClinicalRecordsReadRunResponse(
  value: unknown,
): HostedClinicalRecordsReadRunResponse {
  return hostedClinicalRecordsReadRunResponseSchema.parse(value);
}

export function parseHostedClinicalRecordsFetchPageResponse(
  value: unknown,
): HostedClinicalRecordsFetchPageResponse {
  return hostedClinicalRecordsFetchPageResponseSchema.parse(value);
}

export function parseHostedClinicalRecordsRecordOutcomeResponse(
  value: unknown,
): { ok: true } {
  return hostedClinicalRecordsRecordOutcomeResponseSchema.parse(value);
}
