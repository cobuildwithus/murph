import { ContractValidationError } from "@murphai/contracts/validation-error";
import {
  CLINICAL_FHIR_MAX_RETRIEVAL_SLICES, CLINICAL_RECEIPT_PROTOCOL, type ClinicalRetrievalProtocol,
} from "@murphai/clinical-records/retrieval-limits";

export { ORACLE_LIFETIME_PAGE_CALLBACK_MS } from "@murphai/clinical-records/retrieval-limits";
export const ORACLE_LIFETIME_PAGE_HEADER = "x-murph-oracle-lifetime-page";

export const HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS = 5 * 1024 * 1024;
export const HOSTED_CLINICAL_RECORDS_MAX_TOTAL_BODY_BYTES = 32 * 1024 * 1024;
export const HOSTED_CLINICAL_RECORDS_MAX_PAGES = 500;
export const HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS = 4_096;
export const HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS = 2_000;
// JSON may encode each UTF-16 code unit as six ASCII bytes. Descriptor ids,
// hashes and codes are restricted ASCII; 1 KiB covers their fields and syntax.
export const HOSTED_CLINICAL_RECORDS_FETCH_PAGE_RESPONSE_MAX_BYTES =
  (6 * HOSTED_CLINICAL_RECORDS_MAX_PAGE_BODY_CHARS) + (64 * 1024)
  + HOSTED_CLINICAL_RECORDS_MAX_PAGE_DOCUMENTS
    * (6 * HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_TICKET_CHARS + 1_024);
export const HOSTED_CLINICAL_RECORDS_FETCH_DOCUMENT_RESPONSE_MAX_BYTES =
  Math.ceil(HOSTED_CLINICAL_RECORDS_MAX_DOCUMENT_BYTES / 3) * 4 + 64 * 1024;
export const HOSTED_CLINICAL_RECORDS_RUNTIME_FETCH_DOCUMENT_PATH =
  "/api/internal/clinical-records/runtime/fetch-document";
export const HOSTED_CLINICAL_RECORDS_MAX_CURSOR_CHARS = 2_048;
export const HOSTED_CLINICAL_RECORDS_IDENTIFIER_MAX_CHARS = 120;
export const HOSTED_CLINICAL_RECORDS_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]+$/u;
export const HOSTED_CLINICAL_RECORDS_ERROR_CODE_MAX_CHARS = 80;
export const HOSTED_CLINICAL_RECORDS_ERROR_CODE_PATTERN =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
export const HOSTED_CLINICAL_RECORDS_AUTHORIZATION_REQUIRED_ERROR_CODE =
  "authorization-required";
export const HOSTED_CLINICAL_RECORDS_CONNECT_LINK_PATH =
  "/api/internal/clinical-records/connect-link";
export const HOSTED_CLINICAL_RECORDS_CONNECT_LINK_RESPONSE_MAX_BYTES = 4 * 1024;
export const HOSTED_CLINICAL_RECORDS_DIRECTORY_SEARCH_PATH =
  "/api/internal/clinical-records/directory-search";
export const HOSTED_CLINICAL_RECORDS_DIRECTORY_SEARCH_RESPONSE_MAX_BYTES = 32 * 1024;
export const HOSTED_CLINICAL_RECORDS_RUNTIME_READ_RUN_PATH =
  "/api/internal/clinical-records/runtime/read-run";
export const HOSTED_CLINICAL_RECORDS_RUNTIME_FETCH_PAGE_PATH =
  "/api/internal/clinical-records/runtime/fetch-page";
export const HOSTED_CLINICAL_RECORDS_RUNTIME_RECORD_OUTCOME_PATH =
  "/api/internal/clinical-records/runtime/record-outcome";
// Outcomes echo at most 80 bounded slice references inside the signed envelope.
export const HOSTED_CLINICAL_RECORDS_RECORD_OUTCOME_REQUEST_MAX_BYTES = 32 * 1024;

export interface HostedClinicalRecordsOutcomeCounts {
  createdCount: number;
  executableDecisionCount: number;
  fetchedPageCount: number;
  fetchedResourceFamilyCount: number;
  labResultCount?: number;
  rawFileCount: number;
  retractedCount: number;
  reviewDecisionCount: number;
  skippedExistingCount: number;
  supersededCount: number;
}

export interface HostedClinicalRecordsRetrievalSliceRef {
  queryScopeId: string;
  sliceId: string;
}

export interface HostedClinicalRecordsRecordOutcomeRequest {
  hasChangeReceipt?: true;
  counts: HostedClinicalRecordsOutcomeCounts;
  errorCode?: string;
  generation: number;
  retrievalProtocol: ClinicalRetrievalProtocol;
  retrievalSlices: HostedClinicalRecordsRetrievalSliceRef[];
  runId: string;
  status: "completed" | "failed" | "partial" | "preempted";
}

export function parseHostedClinicalRecordsIdentifier(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length < 1
    || value.length > HOSTED_CLINICAL_RECORDS_IDENTIFIER_MAX_CHARS
    || !HOSTED_CLINICAL_RECORDS_IDENTIFIER_PATTERN.test(value)
  ) {
    throw new ContractValidationError("Hosted clinical records identifier is invalid.");
  }
  return value;
}

export function parseHostedClinicalRecordsRecordOutcomeRequest(
  value: unknown,
): HostedClinicalRecordsRecordOutcomeRequest {
  const record = requireExactObject(
    value,
    [
      "counts",
      "hasChangeReceipt",
      "errorCode",
      "generation",
      "retrievalProtocol",
      "retrievalSlices",
      "runId",
      "status",
    ],
    "Hosted clinical records outcome request",
  );
  const hasChangeReceipt = Reflect.get(record, "hasChangeReceipt");
  if (hasChangeReceipt !== undefined && (hasChangeReceipt !== true || !["completed", "partial"].includes(String(Reflect.get(record, "status"))))) {
    throw new ContractValidationError("Invalid clinical change proof.");
  }
  const counts = requireExactObject(
    Reflect.get(record, "counts"),
    [
      "createdCount",
      "executableDecisionCount",
      "fetchedPageCount",
      "fetchedResourceFamilyCount",
      "labResultCount",
      "rawFileCount",
      "retractedCount",
      "reviewDecisionCount",
      "skippedExistingCount",
      "supersededCount",
    ],
    "Hosted clinical records outcome counts",
  );
  const errorCode = Reflect.get(record, "errorCode");
  const retrievalProtocol = Reflect.get(record, "retrievalProtocol");
  const retrievalSlices = Reflect.get(record, "retrievalSlices");
  if (
    (
      (retrievalProtocol !== "query-slices-v2" && retrievalProtocol !== CLINICAL_RECEIPT_PROTOCOL)
      || !Array.isArray(retrievalSlices)
      || retrievalSlices.length < 1
      || retrievalSlices.length > CLINICAL_FHIR_MAX_RETRIEVAL_SLICES
    )
  ) {
    throw new ContractValidationError("Hosted clinical records outcome retrieval identity is invalid.");
  }
  return {
    ...(hasChangeReceipt === true ? { hasChangeReceipt } : {}),
    counts: {
      createdCount: parseNonNegativeCount(Reflect.get(counts, "createdCount")),
      executableDecisionCount: parseNonNegativeCount(
        Reflect.get(counts, "executableDecisionCount"),
      ),
      fetchedPageCount: parseNonNegativeCount(Reflect.get(counts, "fetchedPageCount")),
      fetchedResourceFamilyCount: parseNonNegativeCount(
        Reflect.get(counts, "fetchedResourceFamilyCount"),
      ),
      ...(Reflect.get(counts, "labResultCount") === undefined ? {} : { labResultCount: parseNonNegativeCount(Reflect.get(counts, "labResultCount")) }),
      rawFileCount: parseNonNegativeCount(Reflect.get(counts, "rawFileCount")),
      retractedCount: parseNonNegativeCount(Reflect.get(counts, "retractedCount")),
      reviewDecisionCount: parseNonNegativeCount(Reflect.get(counts, "reviewDecisionCount")),
      skippedExistingCount: parseNonNegativeCount(
        Reflect.get(counts, "skippedExistingCount"),
      ),
      supersededCount: parseNonNegativeCount(Reflect.get(counts, "supersededCount")),
    },
    ...(errorCode === undefined ? {} : { errorCode: parseErrorCode(errorCode) }),
    generation: parsePositiveSafeInteger(Reflect.get(record, "generation")),
    retrievalProtocol,
    retrievalSlices: retrievalSlices.map(parseRetrievalSliceRef),
    runId: parseHostedClinicalRecordsIdentifier(Reflect.get(record, "runId")),
    status: parseOutcomeStatus(Reflect.get(record, "status")),
  };
}

export interface HostedClinicalChangeProof {
  kind: "change-receipt" | "change-scheduled";
  generation: number;
  runId: string;
}

export function parseHostedClinicalCheckpointRequest(value: unknown): HostedClinicalRecordsRecordOutcomeRequest | HostedClinicalChangeProof {
  const kind: unknown = value && typeof value === "object" ? Reflect.get(value, "kind") : null;
  if (kind !== "change-receipt" && kind !== "change-scheduled") {
    return parseHostedClinicalRecordsRecordOutcomeRequest(value);
  }
  const record = requireExactObject(value, ["kind", "generation", "runId"], "Hosted clinical change proof");
  return {
    kind,
    generation: parsePositiveSafeInteger(Reflect.get(record, "generation")),
    runId: parseHostedClinicalRecordsIdentifier(Reflect.get(record, "runId")),
  };
}

function parseRetrievalSliceRef(
  value: unknown,
): HostedClinicalRecordsRetrievalSliceRef {
  const record = requireExactObject(
    value,
    ["queryScopeId", "sliceId"],
    "Hosted clinical records outcome retrieval slice",
  );
  return {
    queryScopeId: parseClinicalFhirPathId(Reflect.get(record, "queryScopeId")),
    sliceId: parseClinicalFhirPathId(Reflect.get(record, "sliceId")),
  };
}

function parseClinicalFhirPathId(value: unknown): string {
  const parsed = parseHostedClinicalRecordsIdentifier(value);
  if (parsed === "." || parsed === "..") {
    throw new ContractValidationError("Hosted clinical records retrieval identifier is invalid.");
  }
  return parsed;
}

function requireExactObject(
  value: unknown,
  allowedKeys: readonly string[],
  label: string,
): object {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an object.`);
  }
  const allowed = new Set(allowedKeys);
  const unsupported = Object.keys(value).find((key) => !allowed.has(key));
  if (unsupported) {
    throw new ContractValidationError(`${label} contains an unsupported field.`);
  }
  return value;
}

function parseNonNegativeCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
    throw new ContractValidationError("Hosted clinical records outcome count is invalid.");
  }
  return value;
}

function parsePositiveSafeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ContractValidationError("Hosted clinical records outcome generation is invalid.");
  }
  return value;
}

function parseErrorCode(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length < 1
    || value.length > HOSTED_CLINICAL_RECORDS_ERROR_CODE_MAX_CHARS
    || !HOSTED_CLINICAL_RECORDS_ERROR_CODE_PATTERN.test(value)
  ) {
    throw new ContractValidationError("Hosted clinical records outcome error code is invalid.");
  }
  return value;
}

function parseOutcomeStatus(
  value: unknown,
): HostedClinicalRecordsRecordOutcomeRequest["status"] {
  if (value === "completed" || value === "failed" || value === "partial" || value === "preempted") {
    return value;
  }
  throw new ContractValidationError("Hosted clinical records outcome status is invalid.");
}

// Linq selects a service per plain-text send. Neither a chat projection nor
// preferred_service guarantees that the provider will reject an SMS downgrade.
export const CLINICAL_TEXT_TRANSPORT_BLOCK = "clinical_imessage_only_unavailable";

export function clinicalChangeDeliveryKey(runId: string): string {
  return `clinical-change:v1:${runId}:detail`;
}

export function clinicalReplyTurnKey(baseKey: string, turnId: string): string {
  return `${baseKey}:${turnId}`;
}

/** Only the final bubble has no suffix. Its presence certifies that staging reached the end. */
export function parseClinicalDeliveryKey(key: string | null | undefined) {
  const match = /^clinical-change:v1:([A-Za-z0-9._-]{1,120}):detail(?::(turn_[a-f0-9]{32}))?((?::bubble:(?:0|[1-9][0-9]*))?(?::(?:voice|transcript|fallback|link))?)$/u.exec(key ?? "");
  if (!match) return null;
  return { runId: match[1]!, turnId: match[2] ?? null, suffix: match[3]! };
}

export const CLINICAL_DAILY_NOTICE_REVISION = 4;

/** Only Web's durable wake can re-arm a clinical reply stopped before provider entry. */
export const CLINICAL_REPLY_DEFERRED = "ASSISTANT_CLINICAL_REPLY_DEFERRED";

/** Member-controlled authority loss ends an occurrence. Service health and rollout blocks can clear on their own. */
export function clinicalBlockDisposition(code: import("./routes.js").HostedRuntimeLinqDeliveryBlockCode) {
  switch (code) {
    case "clinical_authority_unavailable":
    case "chat_opted_out":
      return "close";
    case "automation_engagement_paused":
    case "clinical_checkpoint_pending":
    case "clinical_window_closed":
    case "clinical_imessage_only_unavailable":
    case "operator_disabled":
    case "line_flagged":
    case "line_critical":
    case "line_at_risk_new_conversation":
    case "chat_critical":
    case "delivery_unhealthy":
    case "delivery_warning_new_conversation":
      return "hold";
    default: {
      const unclassified: never = code;
      throw new ContractValidationError("Unknown clinical dispatch policy: " + unclassified);
    }
  }
}
