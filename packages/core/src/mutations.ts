import { extractEpicSmokingPeriodEndStamp, isEligibleEpicSmokingPeriodEndProgression } from "@murphai/clinical-records";
import { invalidateIntegrationIngestInventory } from "./integration-ingest-inventory.ts";
import { mealNameViolation, MEAL_NAME_GUIDANCE } from "@murphai/contracts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { normalizeOptionalText } from "./domains/shared.ts";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import type {
  ContractSchema,
  DeviceDataOrigin,
  EventAttachment,
  EventImportDecision,
  EventImportRetractionDecision,
  EventImportUpsertDecision,
  ExternalRef,
  EventKind,
  EventRecord,
  EventSource,
  ExperimentEventRecord,
  JournalDayFrontmatter,
  MealNutrition,
  SampleQuality,
  SampleRecord,
  SampleSource,
  SampleStream,
  IntegrationIngestReceipt,
  IntegrationIngestRecord,
} from "@murphai/contracts";
import {
  assertContractId,
  collectEventRawReferencePaths,
  compareIsoTimestampsAscending,
  deviceDataOriginSchema,
  experimentFrontmatterSchema,
  externalRefSchema,
  journalDayFrontmatterSchema,
  eventRecordSchema,
  eventImportDecisionSchema,
  isWritableIsoDateTime,
  resolveFloatingIsoTimestampInTimeZone,
  safeParseContract,
  sampleRecordSchema,
} from "@murphai/contracts";

import {
  BASELINE_EVENT_KINDS,
  BASELINE_SAMPLE_STREAMS,
  EVENT_SCHEMA_VERSION,
  EVENT_SOURCES,
  FRONTMATTER_SCHEMA_VERSIONS,
  ID_PREFIXES,
  SAMPLE_QUALITIES,
  SAMPLE_SCHEMA_VERSION,
  SAMPLE_SOURCES,
  VAULT_LAYOUT,
} from "./constants.ts";
import { emitAuditRecord } from "./audit.ts";
import {
  prepareEventAttachments,
  stagePreparedEventAttachmentsInBatch,
} from "./event-attachments.ts";
import {
  assertNoLegacyRelatedIds,
  normalizeCanonicalEventLinks,
} from "./event-links.ts";
import {
  INBOX_DOCUMENT_DEFAULT_PROMOTION_AUDIT_COMMAND,
  WORKOUT_SOURCE_IMPORT_AUDIT_COMMAND,
  buildRawSourceReceiptTarget,
  findExactDocumentImport,
  inspectInboxDocumentDefaultPromotion,
  inspectWorkoutSourceImportStatus,
  type ImportDocumentResult,
  type InboxDocumentDefaultPromotionCorrelation,
} from "./domains/documents/source-evidence.ts";
import { VaultError } from "./errors.ts";
import { ReconciliationMap } from "./reconciliation-map.ts";
import { clinicalRefKey } from "./clinical-proof-types.ts";
import { clinicalUnitPublication, type ClinicalUnitEvidence } from "./clinical-presentation.ts";
import { inspectClinicalChangeReceipt, stageClinicalChangeReceipt, type ClinicalChangeReceipt, type ClinicalChangeReceiptIdentity, type ClinicalRecordChange } from "./clinical-change-receipts.ts";
import {
  listEventLedgerShardPaths,
  listEventLedgerShardPathsInterruptible,
  listEventLedgerShardSources,
  readEventLedgerShardRecords,
  visitEventLedgerShardRecordsInterruptible,
} from "./event-ledger-storage.ts";
import {
  pathExists,
  writeVaultTextFile,
} from "./fs.ts";
import { parseFrontmatterDocument, stringifyFrontmatterDocument } from "./frontmatter.ts";
import { deterministicContractId, generateRecordId } from "./ids.ts";
import {
  readJsonlRecords,
  toMonthlyShardRelativePath,
  visitJsonlRecordsInterruptible,
} from "./jsonl.ts";
import {
  buildEventSpineLifecycle,
  collapseEventSpineEntries,
  compareEventSpineEntries,
  eventSpineRevision,
  isDeletedEventSpineRecord,
  selectLatestEventSpineEntry,
  type EventSpineEntry,
} from "./history/event-spine.ts";
import {
  buildEventImportDecisionRecord,
  buildPublicEventImportRecord,
  workoutAttestation,
  withoutWorkoutAttestation,
  revokeWorkout,
  loadEventLedgerShardsById,
  selectLatestMatchedEvent,
  toEventLedgerFile,
} from "./domains/events/ledger.ts";
import {
  normalizeMealNutrition,
} from "./nutrition.ts";
import {
  stageRawImportManifest,
} from "./operations/raw-manifests.ts";
import {
  runCanonicalWrite,
  type CommittedPayloadReceipt,
  type WriteBatch,
} from "./operations/write-batch.ts";
import { assertCanonicalWriteLockScope } from "./operations/canonical-write-lock.ts";
import { resolveVaultPath } from "./path-safety.ts";
import { sanitizePathSegment } from "./path-safety.ts";
import {
  prepareInlineRawArtifact,
  prepareRawArtifact,
  resolveRawAssetDirectory,
} from "./raw.ts";
import {
  buildIntegrationEvidencePart,
  buildIntegrationIngestAppendPlanFromInspection,
  buildIntegrationIngestRecord,
  stageIntegrationIngestAppendPlan,
  compactIntegrationIngestReceipt,
  inspectIntegrationIngestHistory,
  type IntegrationIngestInspection,
  type IntegrationIngestAppendPlan,
} from "./integration-ingests.ts";
import type { IntegrationEvidencePart, IntegrationIngestEventOutput } from "@murphai/contracts";
import { normalizeUniqueTextList } from "./bank/shared.ts";
import {
  defaultTimeZone,
  normalizeTimeZone,
  toIsoTimestamp,
  toLocalDayKey,
} from "./time.ts";
import { loadVault } from "./vault.ts";

import type { PreparedEventAttachment } from "./event-attachments.ts";
import type { RawArtifact } from "./raw.ts";
import type { DateInput, UnknownRecord } from "./types.ts";

type EventRecordByKind<K extends EventKind> = Extract<EventRecord, { kind: K }>;
type LooseRecord = Record<string, unknown>;

const DENSE_DEVICE_TELEMETRY_NOT_ALLOWED_CODE = "VAULT_DENSE_DEVICE_TELEMETRY_NOT_ALLOWED";
const DENSE_DEVICE_SAMPLES_NOT_ALLOWED_LEGACY_CODE = "VAULT_DENSE_DEVICE_SAMPLES_NOT_ALLOWED";
const MAX_JUNCTION_DAILY_ALIAS_REPAIR_REVISIONS = 64;

const RESERVED_DEVICE_EVENT_FIELD_NAMES = new Set([
  "schemaVersion",
  "id",
  "kind",
  "occurredAt",
  "recordedAt",
  "dayKey",
  "timeZone",
  "source",
  "title",
  "note",
  "tags",
  "links",
  "rawRefs",
  "externalRef",
  "dataOrigin",
  "lifecycle",
  "attachments",
  "canonicalFact",
  "queryVisibility",
  "visibility",
]);

interface EnsureJournalDayInput {
  vaultRoot: string;
  date?: DateInput;
}

interface EnsureJournalDayResult {
  created: boolean;
  relativePath: string;
  auditPath?: string;
}

interface CreateExperimentInput {
  vaultRoot: string;
  slug: string;
  title?: string;
  hypothesis?: string;
  startedOn?: DateInput;
  status?: string;
}

interface CreateExperimentResult {
  created: boolean;
  experiment: {
    id: string;
    slug: string;
    relativePath: string;
  };
  event: ExperimentEventRecord | null;
  auditPath: string | null;
}

interface ImportDocumentInput {
  vaultRoot: string;
  sourcePath: string;
  occurredAt?: DateInput;
  title?: string;
  note?: string;
  source?: string;
  reuseExact?: boolean;
}

interface RecordInboxDocumentDefaultPromotionInput
  extends Omit<InboxDocumentDefaultPromotionCorrelation, "eventId"> {
  vaultRoot: string;
  occurredAt?: DateInput;
}

interface AddMealInput {
  photoCapturedAt?: DateInput;
  name?: string;
  uploadId?: string;
  vaultRoot: string;
  mealId?: string;
  eventId?: string;
  occurredAt?: DateInput;
  note?: string;
  photoPath?: string;
  audioPath?: string;
  ingredients?: string[];
  nutrition?: MealNutrition;
  source?: string;
  tags?: string[];
  externalRef?: ExternalRef;
}

interface AddMealResult {
  mealId: string;
  event: EventRecordByKind<"meal">;
  eventPath: string;
  photo: RawArtifact | null;
  audio: RawArtifact | null;
  auditPath: string;
  manifestPath: string;
}

interface SampleImportBatchProvenance {
  sourceFileName?: string;
  importConfig?: {
    presetId?: string;
    delimiter: string;
    tsColumn: string;
    valueColumn: string;
    metadataColumns?: string[];
  };
  rowCount?: number;
  skippedCount?: number;
  skipReasons?: Array<{ count: number; reason: string }>;
}

interface SampleInputRecord extends LooseRecord {
  occurredAt?: DateInput;
  recordedAt?: DateInput;
  value?: unknown;
  stage?: unknown;
  startAt?: DateInput;
  endAt?: DateInput;
  durationMinutes?: unknown;
}

interface ImportSamplesInput {
  vaultRoot: string;
  stream: string;
  unit: string;
  samples: SampleInputRecord[];
  sourcePath?: string;
  source?: string;
  quality?: string;
  batchProvenance?: SampleImportBatchProvenance;
}

interface ImportSamplesResult {
  count: number;
  records: SampleRecord[];
  shardPaths: string[];
  raw: RawArtifact | null;
  transformId: string;
  auditPath: string;
  manifestPath: string;
}

interface PreparedSampleImport {
  normalizedStream: SampleStream;
  preparedRecords: Array<{ record: SampleRecord; relativePath: string }>;
  source: string;
  transformId: string;
}

interface DeviceEvidencePartInput extends LooseRecord {
  role?: string;
  fileName?: string;
  mediaType?: string;
  content?: unknown;
  metadata?: unknown;
}

interface DeviceEventInput extends LooseRecord {
  kind?: string;
  occurredAt?: DateInput;
  recordedAt?: DateInput;
  dayKey?: string;
  timeZone?: string;
  source?: string;
  title?: string;
  note?: string;
  tags?: unknown;
  links?: unknown;
  evidenceRoles?: unknown;
  externalRef?: unknown;
  externalRefUpdatePolicy?: unknown;
  legacyExternalRefs?: unknown;
  dataOrigin?: unknown;
  fields?: unknown;
}

interface DeviceSampleInput extends LooseRecord {
  stream?: string;
  recordedAt?: DateInput;
  dayKey?: string;
  timeZone?: string;
  source?: string;
  quality?: string;
  unit?: string;
  externalRef?: unknown;
  dataOrigin?: unknown;
  sample?: unknown;
}

interface DeviceAuthoritativeEventSetInput extends LooseRecord {
  system?: unknown;
  resourceType?: unknown;
  resourceId?: unknown;
  version?: unknown;
  facetPrefixes?: unknown;
  currentFacets?: unknown;
}

export interface ImportDeviceBatchInput {
  vaultRoot: string;
  provider: string;
  accountId?: string;
  importedAt?: DateInput;
  source?: string;
  events?: readonly DeviceEventInput[];
  samples?: readonly DeviceSampleInput[];
  evidenceParts?: readonly DeviceEvidencePartInput[];
  authoritativeEventSets?: readonly DeviceAuthoritativeEventSetInput[];
  ingestReceipt?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

export interface DeviceBatchImportTiming {
  canonicalWriteElapsedMs: number;
  eventIdentityIndexCacheHit: boolean;
  eventIdentityIndexElapsedMs: number;
  ingestInspectionElapsedMs: number;
  ingestInventoryCacheHit: boolean;
  totalElapsedMs: number;
}

export interface ImportDeviceBatchExecutionOptions {
  signal?: AbortSignal | null;
  onTiming?: (timing: DeviceBatchImportTiming) => void;
}

interface ImportDeviceBatchResultBase {
  affectedEventDayKeys?: string[];
  affectedSparseCalendarTargets?: JunctionSparseCalendarTarget[];
  applied: boolean;
  ingestId: string | null;
  ingestShardPath: string | null;
  auditPath: string | null;
  provider: string;
  accountId?: string;
  importedAt: string;
  events: EventRecord[];
  samples: SampleRecord[];
  eventShardPaths: string[];
  sampleShardPaths: string[];
  evidencePartCount: number;
  persistedEvidencePartCount: number;
}

export interface AppliedDeviceBatchImportResult extends ImportDeviceBatchResultBase {
  applied: true;
  ingestId: string;
  ingestShardPath: string;
  auditPath: null;
}

export interface NoopDeviceBatchImportResult extends ImportDeviceBatchResultBase {
  applied: false;
  ingestId: null;
  ingestShardPath: null;
  auditPath: null;
}

export type ImportDeviceBatchResult =
  | AppliedDeviceBatchImportResult
  | NoopDeviceBatchImportResult;


interface NormalizedDeviceEvent {
  seed: NormalizedEventSeed<EventKind>;
  evidenceRoles: string[];
  externalRefUpdatePolicy?: "immutable";
  legacyExternalRefs: ExternalRef[];
  recordId: string;
}

interface NormalizedDeviceSample {
  seed: NormalizedSampleSeed;
  recordId: string;
}

interface NormalizedDeviceEvidencePart {
  role: string;
  fileName: string;
  mediaType?: string;
  content: string;
  metadata?: LooseRecord;
  sha256: string;
  index: number;
}

interface NormalizedDeviceBatchInputs {
  provider: string;
  accountId?: string;
  importedAt: string;
  source: EventSource;
  defaultTimeZone?: string;
  provenance: LooseRecord;
  ingestReceipt?: IntegrationIngestReceipt;
  legacyIngestReceipt?: LooseRecord;
  events: NormalizedDeviceEvent[];
  samples: NormalizedDeviceSample[];
  evidenceParts: NormalizedDeviceEvidencePart[];
  authoritativeEventSets: NormalizedDeviceAuthoritativeEventSet[];
}

interface NormalizedDeviceAuthoritativeEventSet {
  system: string;
  resourceType: string;
  resourceId: string;
  version: string;
  facetPrefixes: readonly string[];
  currentFacets: ReadonlySet<string>;
}

interface PreparedJsonlEntry<RecordType extends { id: string }> {
  relativePath: string;
  record: RecordType;
}

interface PreparedDeviceEventEntry extends PreparedJsonlEntry<EventRecord> {
  externalRefUpdatePolicy?: "immutable";
  legacyExternalRefs: ExternalRef[];
}

interface JsonlAppendPlan {
  targetShardPaths: string[];
  appendedShardPaths: string[];
  appendedRecordIds: string[];
  payloads: Map<string, string>;
}

interface DeviceBatchPlan {
  importId: string;
  legacyImportId: string;
  provider: string;
  accountId?: string;
  importedAt: string;
  source: EventSource;
  provenance: LooseRecord;
  ingestReceipt?: IntegrationIngestReceipt;
  effectiveOccurredAt: string;
  preparedEvents: PreparedDeviceEventEntry[];
  evidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
  preparedSamples: PreparedJsonlEntry<SampleRecord>[];
  preparedEvidenceParts: IntegrationEvidencePart[];
  authoritativeEventSets: readonly NormalizedDeviceAuthoritativeEventSet[];
}

const MAX_DEVICE_PROVIDER_SAMPLE_ROWS_DEFAULT = 1_000;
// Junction menstrual resources admit 512 dated non-BBT facts plus the
// period-length and cycle-length scalar facets for the same resource version.
const MAX_DEVICE_AUTHORITATIVE_CURRENT_FACETS = 514;

interface BuildEventRecordInput<K extends EventKind> {
  kind: K;
  occurredAt: DateInput;
  recordedAt?: DateInput;
  dayKey?: string;
  timeZone?: string;
  defaultTimeZone?: string;
  source?: string;
  title?: string;
  note?: string;
  tags?: unknown;
  links?: unknown;
  rawRefs?: unknown;
  externalRef?: unknown;
  dataOrigin?: unknown;
  fields?: LooseRecord;
  recordId?: string;
}

interface EventLinkInput {
  type: string;
  targetId: string;
}

interface BuildSampleRecordInput {
  stream: SampleStream;
  recordedAt?: DateInput;
  dayKey?: string;
  timeZone?: string;
  defaultTimeZone?: string;
  source?: string;
  quality?: string;
  sample: SampleInputRecord;
  unit: string;
  recordId?: string;
  externalRef?: unknown;
  dataOrigin?: unknown;
}

interface NormalizedEventSeed<K extends EventKind> {
  kind: K;
  occurredAt: string;
  recordedAt: string;
  dayKey: string;
  timeZone?: string;
  source: EventSource;
  title: string;
  note?: string;
  tags?: string[];
  links?: EventLinkInput[];
  rawRefs?: string[];
  externalRef?: ExternalRef;
  dataOrigin?: DeviceDataOrigin;
  fields: LooseRecord;
}

type NormalizedSampleMeasurement =
  | {
      kind: "numeric";
      value: number;
    }
  | {
      kind: "sleep_stage";
      stage: string;
      startAt: string;
      endAt: string;
      durationMinutes: number;
    };

interface NormalizedSampleSeed {
  stream: SampleStream;
  recordedAt: string;
  dayKey: string;
  timeZone?: string;
  source: SampleSource;
  quality: SampleQuality;
  externalRef?: ExternalRef;
  dataOrigin?: DeviceDataOrigin;
  unit: string;
  measurement: NormalizedSampleMeasurement;
}

const EVENT_KIND_SET = new Set<EventKind>(BASELINE_EVENT_KINDS as readonly EventKind[]);
const EVENT_SOURCE_SET = new Set<EventSource>(EVENT_SOURCES as readonly EventSource[]);
const SAMPLE_STREAM_SET = new Set<SampleStream>(BASELINE_SAMPLE_STREAMS as readonly SampleStream[]);
const SAMPLE_SOURCE_SET = new Set<SampleSource>(SAMPLE_SOURCES as readonly SampleSource[]);
const SAMPLE_QUALITY_SET = new Set<SampleQuality>(SAMPLE_QUALITIES as readonly SampleQuality[]);
function compactRecord(record: LooseRecord): UnknownRecord {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => {
      if (value === undefined || value === null) {
        return false;
      }

      if (Array.isArray(value)) {
        return true;
      }

      if (typeof value === "object") {
        return Object.keys(value).length > 0;
      }

      return true;
    }),
  ) as UnknownRecord;
}

function stableSortValue(value: unknown): unknown {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new VaultError(
        "VAULT_INVALID_RAW_CONTENT",
        "raw artifact content contains an invalid Date.",
      );
    }
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.map((entry) => stableSortValue(entry));
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    for (const entry of entries) {
      entry[1] = stableSortValue(entry[1]);
    }
    return Object.fromEntries(entries);
  }

  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableSortValue(value));
}

function normalizeExternalRef(value: unknown): ExternalRef | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const candidate = assertPlainObject<LooseRecord>(
    value,
    "VAULT_INVALID_EXTERNAL_REF",
    "externalRef must be a plain object.",
  );

  return compactRecord({
    system: typeof candidate.system === "string" ? candidate.system.trim() : undefined,
    resourceType: typeof candidate.resourceType === "string" ? candidate.resourceType.trim() : undefined,
    resourceId: typeof candidate.resourceId === "string" ? candidate.resourceId.trim() : undefined,
    version:
      typeof candidate.version === "string" && candidate.version.trim()
        ? candidate.version.trim()
        : undefined,
    facet:
      typeof candidate.facet === "string" && candidate.facet.trim()
        ? candidate.facet.trim()
        : undefined,
  }) as ExternalRef;
}

function normalizeLegacyExternalRefs(value: unknown, eventIndex: number): ExternalRef[] {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new VaultError(
      "VAULT_INVALID_EXTERNAL_REF",
      `Device event ${eventIndex + 1} legacyExternalRefs must be an array when provided.`,
    );
  }

  const legacyExternalRefs: ExternalRef[] = [];
  const seenKeys = new Set<string>();

  value.forEach((entry, refIndex) => {
    const normalized = normalizeExternalRef(entry);
    assertContractShape(
      externalRefSchema,
      normalized,
      "VAULT_INVALID_EXTERNAL_REF",
      `Device event ${eventIndex + 1} legacyExternalRefs entry ${refIndex + 1} failed contract validation.`,
    );

    const refKey = eventExternalRefKey(normalized);
    if (seenKeys.has(refKey)) {
      return;
    }

    seenKeys.add(refKey);
    legacyExternalRefs.push(normalized);
  });

  return legacyExternalRefs;
}

function normalizeDeviceDataOrigin(value: unknown): DeviceDataOrigin | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  assertContractShape<DeviceDataOrigin>(
    deviceDataOriginSchema,
    value,
    "VAULT_INVALID_DATA_ORIGIN",
    "dataOrigin failed contract validation.",
  );

  return value;
}

function normalizeLooseRecord(value: unknown, code: string, message: string): LooseRecord | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  return assertPlainObject<LooseRecord>(value, code, message);
}

function normalizeDayKeyInput(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
    ? value.trim()
    : undefined;
}

function isDateOnlyFloatingProviderDayInput(
  dayKey: string | undefined,
  dataOrigin: unknown,
): boolean {
  const normalizedDayKey = normalizeDayKeyInput(dayKey);
  if (
    !normalizedDayKey
    || !dataOrigin
    || typeof dataOrigin !== "object"
    || Array.isArray(dataOrigin)
  ) {
    return false;
  }

  const origin = dataOrigin as UnknownRecord;
  return origin.timestampSemantics === "floating"
    && origin.observedAtRaw === normalizedDayKey;
}

function normalizeRequiredRole(value: unknown, label: string): string {
  const candidate = String(value ?? "").trim();

  if (!candidate) {
    throw new VaultError("VAULT_INVALID_RAW_ROLE", `${label} must be a non-empty string.`);
  }

  return candidate;
}

function normalizeInlineRawContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (content === undefined) {
    throw new VaultError("VAULT_INVALID_RAW_CONTENT", "raw artifact content is required.");
  }

  return `${stableStringify(content)}\n`;
}

function earliestTimestamp(timestamps: readonly string[], fallback: DateInput = new Date()): string {
  if (timestamps.length === 0) {
    return toIsoTimestamp(fallback, "occurredAt");
  }

  return [...timestamps].sort()[0] as string;
}

function assertPlainObject<T extends LooseRecord>(
  value: unknown,
  code: string,
  message: string,
): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new VaultError(code, message);
  }

  return value as T;
}

function assertContractShape<T>(
  schema: ContractSchema<T>,
  value: unknown,
  code: string,
  message: string,
): asserts value is T {
  const result = safeParseContract(schema, value);

  if (!result.success) {
    throw new VaultError(code, `${message} ${JSON.stringify(result.errors)}`, { errors: result.errors });
  }
}

function normalizeSource<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === "string" && allowed.has(value as T) ? (value as T) : fallback;
}

function normalizeSampleInputRecord(
  value: unknown,
  code: string,
  message: string,
): SampleInputRecord {
  return assertPlainObject<SampleInputRecord>(value, code, message);
}

function trimStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const entries = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return entries.length > 0 ? entries : undefined;
}

const NUMERIC_UNIT_ALIASES = {
  glucose: {
    "mg/dl": "mg_dL",
    "mg_dl": "mg_dL",
    mg_dL: "mg_dL",
  },
  heart_rate: {
    bpm: "bpm",
  },
  spo2: {
    "%": "%",
    percent: "%",
    percentage: "%",
    spo2_percent: "%",
  },
  hrv: {
    ms: "ms",
  },
  steps: {
    count: "count",
  },
  respiratory_rate: {
    breaths_per_minute: "breaths_per_minute",
    "breaths/minute": "breaths_per_minute",
  },
  temperature: {
    celsius: "celsius",
    c: "celsius",
  },
  sleep_stage: {
    stage: "stage",
  },
} as const;

const EVENT_VALIDATION_PLACEHOLDER_ID = `${ID_PREFIXES.event}_00000000000000000000000000`;
const SAMPLE_VALIDATION_PLACEHOLDER_ID = `${ID_PREFIXES.sample}_00000000000000000000000000`;

function normalizeNumericUnit(stream: SampleStream, unit: unknown): string {
  const normalized = String(unit ?? "").trim();
  const aliases = NUMERIC_UNIT_ALIASES[stream];
  const candidate =
    aliases[normalized as keyof typeof aliases] ??
    aliases[normalized.toLowerCase() as keyof typeof aliases];

  if (!candidate) {
    throw new VaultError(
      "VAULT_INVALID_SAMPLE_UNIT",
      `Unsupported unit "${normalized}" for stream "${stream}".`,
      {
        stream,
        unit: normalized,
      },
    );
  }

  return candidate;
}

function sampleRecordTimeBounds(records: readonly SampleRecord[]): {
  firstSampleAt: string | null;
  lastSampleAt: string | null;
} {
  let firstSampleAt: string | null = null;
  let lastSampleAt: string | null = null;

  for (const record of records) {
    if (!firstSampleAt || record.recordedAt < firstSampleAt) {
      firstSampleAt = record.recordedAt;
    }

    if (!lastSampleAt || record.recordedAt > lastSampleAt) {
      lastSampleAt = record.recordedAt;
    }
  }

  return { firstSampleAt, lastSampleAt };
}

function normalizeOptionalContractId(value: string | undefined, prefix: string, fieldName: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  try {
    return assertContractId(value, prefix, fieldName);
  } catch (error) {
    const message = error instanceof Error ? error.message : `${fieldName} must be a valid id.`;
    throw new VaultError("VAULT_INVALID_INPUT", message);
  }
}

function buildPreparedAttachmentState(
  preparedAttachments: readonly PreparedEventAttachment[],
): {
  rawRefs: string[];
} {
  return {
    rawRefs: [...new Set(preparedAttachments.map((attachment) => attachment.raw.relativePath))],
  };
}

function buildNormalizedEventSeed<K extends EventKind>({
  kind,
  occurredAt,
  recordedAt = new Date(),
  dayKey,
  timeZone,
  defaultTimeZone: fallbackTimeZone,
  source,
  title,
  note,
  tags,
  links,
  rawRefs,
  externalRef,
  dataOrigin,
  fields = {},
}: Omit<BuildEventRecordInput<K>, "recordId">): NormalizedEventSeed<K> {
  if (!EVENT_KIND_SET.has(kind)) {
    throw new VaultError(
      "VAULT_UNSUPPORTED_EVENT_KIND",
      `Unsupported baseline event kind "${kind}".`,
      {
        kind,
      },
    );
  }

  const normalizedFields = assertPlainObject<LooseRecord>(
    fields,
    "VAULT_INVALID_EVENT_FIELDS",
    "Event fields must be a plain object.",
  );
  const occurredTimestamp = toIsoTimestamp(occurredAt, "occurredAt");
  const recordedTimestamp = toIsoTimestamp(recordedAt, "recordedAt");
  const resolvedTimeZone = normalizeTimeZone(timeZone ?? fallbackTimeZone);
  const resolvedDayKey = normalizeDayKeyInput(dayKey) ??
    toLocalDayKey(occurredTimestamp, resolvedTimeZone ?? defaultTimeZone(), "occurredAt");
  const canonicalLinks = normalizeCanonicalEventLinks({
    value: links,
    errorCode: "VAULT_INVALID_INPUT",
    errorMessage: "links entries must be objects with non-empty type and targetId fields.",
  });

  const seed: NormalizedEventSeed<K> = {
    kind,
    occurredAt: occurredTimestamp,
    recordedAt: recordedTimestamp,
    dayKey: resolvedDayKey,
    timeZone: resolvedTimeZone,
    source: normalizeSource(source, EVENT_SOURCE_SET, "manual"),
    title: typeof title === "string" && title.trim() ? title.trim() : kind,
    note: typeof note === "string" && note.trim() ? note.trim() : undefined,
    tags: trimStringList(tags),
    links: canonicalLinks,
    rawRefs: trimStringList(rawRefs),
    externalRef: normalizeExternalRef(externalRef),
    dataOrigin: normalizeDeviceDataOrigin(dataOrigin),
    fields: normalizedFields,
  };

  validateEventSeed(seed);

  return seed;
}

function buildEventContractInput<K extends EventKind>(
  seed: NormalizedEventSeed<K>,
  recordId?: string,
  lifecycle?: EventRecord["lifecycle"],
): UnknownRecord {
  return compactRecord({
    ...seed.fields,
    schemaVersion: EVENT_SCHEMA_VERSION,
    id: recordId,
    kind: seed.kind,
    occurredAt: seed.occurredAt,
    recordedAt: seed.recordedAt,
    dayKey: seed.dayKey,
    timeZone: seed.timeZone,
    source: seed.source,
    title: seed.title,
    note: seed.note,
    tags: seed.tags,
    links: seed.links?.length ? seed.links : undefined,
    rawRefs: seed.rawRefs,
    externalRef: seed.externalRef,
    dataOrigin: seed.dataOrigin,
    lifecycle,
  });
}

function validateEventSeed<K extends EventKind>(seed: NormalizedEventSeed<K>): void {
  assertContractShape(
    eventRecordSchema,
    buildEventContractInput(seed, EVENT_VALIDATION_PLACEHOLDER_ID),
    "EVENT_INVALID",
    "Event record failed contract validation before write.",
  );
}

function buildStoredEventRecord<K extends EventKind>(
  seed: NormalizedEventSeed<K>,
  recordId: string,
  lifecycle?: EventRecord["lifecycle"],
): EventRecordByKind<K> {
  const record = buildEventContractInput(seed, recordId, lifecycle);

  assertContractShape(
    eventRecordSchema,
    record,
    "EVENT_INVALID",
    "Event record failed contract validation before write.",
  );

  return record as EventRecordByKind<K>;
}

function prepareStoredEventLedgerEntry<K extends EventKind>(
  seed: NormalizedEventSeed<K>,
  recordId: string,
  lifecycle?: EventRecord["lifecycle"],
): PreparedJsonlEntry<EventRecordByKind<K>> {
  const record = buildStoredEventRecord(seed, recordId, lifecycle);

  return {
    relativePath: toMonthlyShardRelativePath(
      VAULT_LAYOUT.eventLedgerDirectory,
      record.occurredAt,
      "occurredAt",
    ),
    record,
  };
}

async function resolveExplicitEventLifecycle(input: {
  eventId: string;
  kind: EventKind;
  vaultRoot: string;
}): Promise<EventRecord["lifecycle"] | undefined> {
  const matchedShards = await loadEventLedgerShardsById(input.vaultRoot, input.eventId);
  const latestMatchedEvent = selectLatestMatchedEvent(matchedShards);

  if (!latestMatchedEvent) {
    return undefined;
  }

  if (latestMatchedEvent.record.kind !== input.kind) {
    throw new VaultError(
      "EVENT_KIND_MISMATCH",
      `Event "${input.eventId}" is already kind "${latestMatchedEvent.record.kind}" and cannot be rewritten as "${input.kind}".`,
    );
  }

  return buildEventSpineLifecycle(eventSpineRevision(latestMatchedEvent.record) + 1);
}

async function stageJsonlRecord(
  batch: WriteBatch,
  relativePath: string,
  record: object,
): Promise<string> {
  return batch.stageJsonlAppend(relativePath, `${JSON.stringify(record)}\n`);
}

function buildNormalizedSampleSeed({
  stream,
  recordedAt,
  dayKey,
  timeZone,
  defaultTimeZone: fallbackTimeZone,
  source,
  quality,
  sample,
  unit,
  externalRef,
  dataOrigin,
}: Omit<BuildSampleRecordInput, "recordId">): NormalizedSampleSeed {
  const recordedTimestamp = toIsoTimestamp(sample.recordedAt ?? recordedAt, "recordedAt");
  const normalizedUnit = normalizeNumericUnit(stream, unit);
  const resolvedTimeZone = normalizeTimeZone(timeZone ?? fallbackTimeZone);
  const resolvedDayKey = normalizeDayKeyInput(dayKey) ??
    toLocalDayKey(recordedTimestamp, resolvedTimeZone ?? defaultTimeZone(), "recordedAt");

  const baseSeed = {
    stream,
    recordedAt: recordedTimestamp,
    dayKey: resolvedDayKey,
    timeZone: resolvedTimeZone,
    source: normalizeSource(source, SAMPLE_SOURCE_SET, "import"),
    quality: normalizeSource(quality, SAMPLE_QUALITY_SET, "raw"),
    externalRef: normalizeExternalRef(externalRef),
    dataOrigin: normalizeDeviceDataOrigin(dataOrigin),
  };

  const seed: NormalizedSampleSeed = stream === "sleep_stage"
    ? {
      ...baseSeed,
      unit: normalizedUnit,
      measurement: {
        kind: "sleep_stage",
        stage: String(sample.stage ?? "").trim(),
        startAt: toIsoTimestamp(sample.startAt, "startAt"),
        endAt: toIsoTimestamp(sample.endAt, "endAt"),
        durationMinutes: Number(sample.durationMinutes),
      },
    }
    : (() => {
        if (typeof sample.value !== "number" || !Number.isFinite(sample.value)) {
          throw new VaultError("VAULT_INVALID_SAMPLE", "Sample value must be a finite number.", {
            stream,
            sampleSummary: JSON.stringify(sample),
          });
        }

        return {
          ...baseSeed,
          unit: normalizedUnit,
          measurement: {
            kind: "numeric",
            value: sample.value,
          },
        };
      })();

  assertContractShape<SampleRecord>(
    sampleRecordSchema,
    materializeSampleRecord({ seed, recordId: SAMPLE_VALIDATION_PLACEHOLDER_ID }),
    "SAMPLE_INVALID",
    "Sample record failed contract validation before write.",
  );

  return seed;
}

function materializeSampleRecord({
  seed,
  recordId,
}: {
  seed: NormalizedSampleSeed;
  recordId?: string;
}): UnknownRecord {
  const measurementFields = seed.measurement.kind === "sleep_stage"
    ? {
        stage: seed.measurement.stage,
        startAt: seed.measurement.startAt,
        endAt: seed.measurement.endAt,
        durationMinutes: seed.measurement.durationMinutes,
        unit: seed.unit,
      }
    : {
        value: seed.measurement.value,
        unit: seed.unit,
      };

  return compactRecord({
    schemaVersion: SAMPLE_SCHEMA_VERSION,
    id: recordId,
    dayKey: seed.dayKey,
    timeZone: seed.timeZone,
    stream: seed.stream,
    recordedAt: seed.recordedAt,
    source: seed.source,
    quality: seed.quality,
    externalRef: seed.externalRef,
    dataOrigin: seed.dataOrigin,
    ...measurementFields,
  });
}

function finalizeSampleRecord({
  seed,
  recordId,
}: {
  seed: NormalizedSampleSeed;
  recordId: string;
}): SampleRecord {
  const record = materializeSampleRecord({ seed, recordId });

  assertContractShape<SampleRecord>(
    sampleRecordSchema,
    record,
    "SAMPLE_INVALID",
    "Sample record failed contract validation before write.",
  );

  return record;
}

function buildSampleRecord({
  recordId,
  ...input
}: BuildSampleRecordInput): SampleRecord {
  return finalizeSampleRecord({
    seed: buildNormalizedSampleSeed(input),
    recordId: recordId ?? generateRecordId(ID_PREFIXES.sample),
  });
}

function buildIndexedSampleImportRecord({
  index,
  input,
}: {
  index: number;
  input: BuildSampleRecordInput;
}): SampleRecord {
  try {
    return buildSampleRecord(input);
  } catch (error) {
    const sampleField = error instanceof VaultError
      ? resolveSampleImportRepairField(error)
      : null;

    if (!sampleField || !(error instanceof VaultError)) {
      throw error;
    }

    throw new VaultError(
      error.code,
      `Sample ${index + 1} contains an invalid ${sampleField} field.`,
      {
        sampleIndex: index,
        sampleField,
      },
    );
  }
}

function resolveSampleImportRepairField(error: VaultError): string | null {
  const fieldName = error.details.fieldName;
  if (
    typeof fieldName === "string"
    && /^(?:recordedAt|startAt|endAt|timeZone)$/u.test(fieldName)
  ) {
    return fieldName;
  }

  if (error.code === "VAULT_INVALID_SAMPLE_UNIT") {
    return "unit";
  }
  if (error.code === "VAULT_INVALID_EXTERNAL_REF") {
    return "externalRef";
  }
  if (error.code === "VAULT_INVALID_DATA_ORIGIN") {
    return "dataOrigin";
  }
  if (
    error.code === "VAULT_INVALID_SAMPLE"
    && error.message === "Sample value must be a finite number."
  ) {
    return "value";
  }

  const contractErrors = error.details.errors;
  if (error.code !== "SAMPLE_INVALID" || !Array.isArray(contractErrors)) {
    return null;
  }

  for (const contractError of contractErrors) {
    if (typeof contractError !== "string") {
      continue;
    }

    const match = /^\$\.([A-Za-z_][A-Za-z0-9_]*)\s*:/u.exec(contractError);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
}

async function readExistingRecordIds(
  vaultRoot: string,
  relativePath: string,
  signal?: AbortSignal | null,
): Promise<Set<string>> {
  signal?.throwIfAborted();
  const resolved = resolveVaultPath(vaultRoot, relativePath);

  if (!(await pathExists(resolved.absolutePath))) {
    return new Set<string>();
  }

  const ids = new Set<string>();
  await visitJsonlRecordsInterruptible({
    vaultRoot,
    relativePath,
    signal,
    visit(record) {
      if (typeof record.id === "string") {
        ids.add(record.id);
      }
    },
  });
  return ids;
}

async function buildJsonlAppendPlan<Entry extends PreparedJsonlEntry<{ id: string }>>(
  vaultRoot: string,
  entries: readonly Entry[],
  options: {
    onAppend?: (entry: Entry) => void;
    dedupeWithinPlan?: boolean;
    forceAppendIds?: ReadonlySet<string>;
    signal?: AbortSignal | null;
  } = {},
): Promise<JsonlAppendPlan> {
  assertCanonicalWriteLockScope(vaultRoot);

  const payloads = new Map<string, string>();
  const existingIdsByShard = new Map<string, Set<string>>();
  const targetShardPaths = [...new Set(entries.map((entry) => entry.relativePath))].sort();
  const appendedRecordIds: string[] = [];

  for (const entry of entries) {
    options.signal?.throwIfAborted();
    const existingIds =
      existingIdsByShard.get(entry.relativePath) ??
      (await readExistingRecordIds(vaultRoot, entry.relativePath, options.signal));

    existingIdsByShard.set(entry.relativePath, existingIds);

    if (existingIds.has(entry.record.id) && !options.forceAppendIds?.has(entry.record.id)) {
      continue;
    }

    if (options.dedupeWithinPlan) {
      existingIds.add(entry.record.id);
    }

    options.onAppend?.(entry);
    appendedRecordIds.push(entry.record.id);
    const existingPayload = payloads.get(entry.relativePath) ?? "";
    payloads.set(entry.relativePath, `${existingPayload}${JSON.stringify(entry.record)}\n`);
  }

  return {
    targetShardPaths,
    appendedShardPaths: [...payloads.keys()].sort(),
    appendedRecordIds,
    payloads,
  };
}

async function stageJsonlAppendPlan(batch: WriteBatch, appendPlan: JsonlAppendPlan): Promise<void> {
  for (const relativePath of appendPlan.appendedShardPaths) {
    const payload = appendPlan.payloads.get(relativePath);

    if (!payload) {
      continue;
    }

    await batch.stageJsonlAppend(relativePath, payload);
  }
}

function normalizeDeviceEventInputs(
  eventInputs: readonly DeviceEventInput[],
  context: Pick<NormalizedDeviceBatchInputs, "provider" | "accountId" | "importedAt" | "source" | "defaultTimeZone">,
): NormalizedDeviceEvent[] {
  return eventInputs.map((eventInput, index) => {
    const kind = String(eventInput.kind ?? "").trim() as EventKind;

    if (!EVENT_KIND_SET.has(kind)) {
      throw new VaultError(
        "VAULT_UNSUPPORTED_EVENT_KIND",
        `Unsupported baseline event kind "${String(eventInput.kind ?? "")}".`,
        { index },
      );
    }

    const fields = normalizeLooseRecord(
      eventInput.fields,
      "VAULT_INVALID_EVENT_FIELDS",
      `Device event ${index + 1} fields must be a plain object.`,
    ) ?? {};
    assertNoReservedDeviceEventFields(fields, index);
    const evidenceRoles = trimStringList(eventInput.evidenceRoles) ?? [];
    assertNoLegacyRelatedIds({
      value: eventInput.relatedIds,
      errorCode: "VAULT_INVALID_INPUT",
      errorMessage: `Device event ${index + 1} relatedIds is no longer supported; use links.`,
    });
    const normalizedLegacyExternalRefs = normalizeLegacyExternalRefs(eventInput.legacyExternalRefs, index);
    const externalRefUpdatePolicy = eventInput.externalRefUpdatePolicy;
    if (externalRefUpdatePolicy !== undefined && externalRefUpdatePolicy !== "immutable") {
      throw new VaultError(
        "VAULT_INVALID_EXTERNAL_REF",
        `Device event ${index + 1} externalRefUpdatePolicy must be "immutable" when provided.`,
      );
    }
    const inputDayKey = typeof eventInput.dayKey === "string" ? eventInput.dayKey : undefined;
    const inputTimeZone = typeof eventInput.timeZone === "string" ? eventInput.timeZone : undefined;
    const preservesProviderDayWithoutTimeZone = Boolean(
      inputDayKey &&
        !inputTimeZone &&
        (
          context.provider === "junction"
          || isJunctionSleepStageExternalRefInput(eventInput.externalRef)
          || isDateOnlyFloatingProviderDayInput(inputDayKey, eventInput.dataOrigin)
        ),
    );
    const seed = buildNormalizedEventSeed({
      kind,
      occurredAt: eventInput.occurredAt ?? eventInput.recordedAt ?? context.importedAt,
      recordedAt: eventInput.recordedAt ?? eventInput.occurredAt,
      dayKey: inputDayKey,
      timeZone: inputTimeZone,
      defaultTimeZone: preservesProviderDayWithoutTimeZone ? undefined : context.defaultTimeZone,
      source: eventInput.source ?? context.source,
      title: typeof eventInput.title === "string" ? eventInput.title : undefined,
      note: eventInput.note,
      tags: eventInput.tags,
      links: eventInput.links,
      externalRef: eventInput.externalRef,
      dataOrigin: eventInput.dataOrigin,
      fields,
    });
    const { rawRefs: _rawRefs, ...seedRecord } = buildEventContractInput(seed);
    const seedExternalRefKey = seed.externalRef ? eventExternalRefKey(seed.externalRef) : undefined;
    const legacyExternalRefs = normalizedLegacyExternalRefs.filter((externalRef) =>
      eventExternalRefKey(externalRef) !== seedExternalRefKey
    );

    if (legacyExternalRefs.length > 0 && !seed.externalRef) {
      throw new VaultError(
        "VAULT_INVALID_EXTERNAL_REF",
        `Device event ${index + 1} legacyExternalRefs require externalRef.`,
      );
    }

    if (externalRefUpdatePolicy === "immutable" && !seed.externalRef) {
      throw new VaultError(
        "VAULT_INVALID_EXTERNAL_REF",
        `Device event ${index + 1} immutable externalRefUpdatePolicy requires externalRef.`,
      );
    }

    return {
      seed,
      evidenceRoles,
      ...(externalRefUpdatePolicy === "immutable" ? { externalRefUpdatePolicy } : {}),
      legacyExternalRefs,
      recordId: deterministicContractId(
        ID_PREFIXES.event,
        stableStringify({
          provider: context.provider,
          accountId: context.accountId ?? null,
          rawArtifactRoles: evidenceRoles,
          record: seedRecord,
        }),
      ),
    };
  });
}

function assertNoReservedDeviceEventFields(fields: LooseRecord, index: number): void {
  const reservedFieldName = Object.keys(fields).find((fieldName) =>
    RESERVED_DEVICE_EVENT_FIELD_NAMES.has(fieldName),
  );

  if (!reservedFieldName) {
    return;
  }

  throw new VaultError(
    "VAULT_INVALID_EVENT_FIELDS",
    `Device event ${index + 1} fields cannot override reserved event field "${reservedFieldName}".`,
    {
      field: reservedFieldName,
      index,
    },
  );
}

function normalizeDeviceSampleInputs(
  sampleInputs: readonly DeviceSampleInput[],
  context: Pick<NormalizedDeviceBatchInputs, "provider" | "accountId" | "source" | "defaultTimeZone">,
): NormalizedDeviceSample[] {
  return sampleInputs.map((sampleInput, index) => {
    const stream = String(sampleInput.stream ?? "").trim() as SampleStream;

    if (!SAMPLE_STREAM_SET.has(stream)) {
      throw new VaultError(
        "VAULT_UNSUPPORTED_SAMPLE_STREAM",
        `Unsupported baseline sample stream "${String(sampleInput.stream ?? "")}".`,
        { index },
      );
    }

    const sample = normalizeSampleInputRecord(
      sampleInput.sample,
      "VAULT_INVALID_SAMPLE",
      `Device sample ${index + 1} must include a sample object.`,
    );
    const seed = buildNormalizedSampleSeed({
      stream,
      recordedAt: sampleInput.recordedAt ?? sample.recordedAt ?? sample.occurredAt,
      dayKey: typeof sampleInput.dayKey === "string" ? sampleInput.dayKey : undefined,
      timeZone: typeof sampleInput.timeZone === "string" ? sampleInput.timeZone : undefined,
      defaultTimeZone: context.defaultTimeZone,
      source: sampleInput.source ?? context.source,
      quality: sampleInput.quality ?? "normalized",
      sample,
      unit: String(sampleInput.unit ?? ""),
      externalRef: sampleInput.externalRef,
      dataOrigin: sampleInput.dataOrigin,
    });
    const record = materializeSampleRecord({ seed });

    return {
      seed,
      recordId: deterministicContractId(
        ID_PREFIXES.sample,
        stableStringify({
          provider: context.provider,
          accountId: context.accountId ?? null,
          record,
        }),
      ),
    };
  });
}

function normalizeDeviceEvidencePartInputs(
  evidencePartInputs: readonly DeviceEvidencePartInput[],
  provider: string,
): NormalizedDeviceEvidencePart[] {
  const seenEvidenceRoles = new Set<string>();

  return evidencePartInputs.map((artifactInput, index) => {
    const role = normalizeRequiredRole(
      artifactInput.role ?? `artifact-${index + 1}`,
      `evidence part ${index + 1} role`,
    );

    if (seenEvidenceRoles.has(role)) {
      throw new VaultError(
        "VAULT_DUPLICATE_EVIDENCE_ROLE",
        `Device evidence role "${role}" may only appear once per batch.`,
      );
    }

    seenEvidenceRoles.add(role);
    const content = normalizeInlineRawContent(artifactInput.content);

    return {
      role,
      fileName:
        typeof artifactInput.fileName === "string" && artifactInput.fileName.trim()
          ? artifactInput.fileName.trim()
          : `${provider}-${String(index + 1).padStart(2, "0")}.json`,
      mediaType:
        typeof artifactInput.mediaType === "string" && artifactInput.mediaType.trim()
          ? artifactInput.mediaType.trim()
          : undefined,
      content,
      metadata: normalizeLooseRecord(
        artifactInput.metadata,
        "VAULT_INVALID_RAW_ARTIFACT",
        `Device raw artifact ${index + 1} metadata must be a plain object.`,
      ),
      sha256: createHash("sha256").update(content).digest("hex"),
      index,
    };
  });
}

function normalizeDeviceBatchObjectArray<T extends LooseRecord>(input: {
  value: unknown;
  code: string;
  message: string;
  itemCode: string;
  itemLabel: string;
}): T[] {
  if (input.value === undefined) {
    return [];
  }

  if (!Array.isArray(input.value)) {
    throw new VaultError(input.code, input.message);
  }

  return input.value.map((entry, index) =>
    assertPlainObject<T>(
      entry,
      input.itemCode,
      `${input.itemLabel} ${index + 1} must be a plain object.`,
    ),
  );
}

function normalizeDeviceAuthoritativeEventSets(
  inputs: readonly DeviceAuthoritativeEventSetInput[],
  events: readonly NormalizedDeviceEvent[],
): NormalizedDeviceAuthoritativeEventSet[] {
  if (inputs.length > 128) {
    throw new VaultError(
      "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SETS",
      "Device batch authoritativeEventSets exceeds 128 resources.",
    );
  }

  const sets = inputs.map((input, index): NormalizedDeviceAuthoritativeEventSet => {
    const parsedRef = safeParseContract(externalRefSchema, {
      system: input.system,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      version: input.version,
    });
    if (!parsedRef.success || !parsedRef.data.version || !isWritableIsoDateTime(parsedRef.data.version)) {
      throw new VaultError(
        "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SET",
        `Device authoritative event set ${index + 1} requires a valid versioned externalRef identity.`,
      );
    }
    const facetPrefixes = normalizeUniqueTextList(
      input.facetPrefixes,
      `authoritativeEventSets[${index}].facetPrefixes`,
      32,
      200,
    );
    const currentFacets = normalizeUniqueTextList(
      input.currentFacets,
      `authoritativeEventSets[${index}].currentFacets`,
      MAX_DEVICE_AUTHORITATIVE_CURRENT_FACETS,
      200,
    ) ?? [];
    if (!facetPrefixes || facetPrefixes.length === 0) {
      throw new VaultError(
        "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SET",
        `Device authoritative event set ${index + 1} requires at least one facet prefix.`,
      );
    }
    const ownsFacet = (facet: string): boolean => facetPrefixes.some((prefix) =>
      facet === prefix || facet.startsWith(`${prefix}-`)
    );
    if (currentFacets.some((facet) => !ownsFacet(facet))) {
      throw new VaultError(
        "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SET",
        `Device authoritative event set ${index + 1} contains a current facet outside its owned prefixes.`,
      );
    }

    return {
      system: parsedRef.data.system,
      resourceType: parsedRef.data.resourceType,
      resourceId: parsedRef.data.resourceId,
      version: parsedRef.data.version,
      facetPrefixes: [...facetPrefixes].sort(),
      currentFacets: new Set(currentFacets),
    };
  });
  const identityKeys = sets.map((set) => stableStringify({
    system: set.system,
    resourceType: set.resourceType,
    resourceId: set.resourceId,
  }));
  if (new Set(identityKeys).size !== identityKeys.length) {
    throw new VaultError(
      "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SETS",
      "Device batch authoritativeEventSets contains duplicate resource identities.",
    );
  }

  for (const set of sets) {
    for (const facet of set.currentFacets) {
      // Unversioned members follow complete-set reconciliation: the set's
      // version orders only retraction tombstones, while member events collapse
      // by semantic content and reassert through the serialized set seam.
      const hasCurrentEvent = events.some(({ seed }) =>
        seed.externalRef?.system === set.system
        && seed.externalRef.resourceType === set.resourceType
        && seed.externalRef.resourceId === set.resourceId
        && (seed.externalRef.version === set.version
          || seed.externalRef.version === undefined)
        && seed.externalRef.facet === facet
      );
      if (!hasCurrentEvent) {
        throw new VaultError(
          "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SET",
          `Device authoritative event set current facet "${facet}" has no matching current event.`,
        );
      }
    }
  }

  return sets;
}

function normalizeDeviceBatchInputs({
  provider,
  accountId,
  importedAt = new Date(),
  defaultTimeZone: fallbackTimeZone,
  source = "device",
  events = [],
  samples = [],
  evidenceParts = [],
  authoritativeEventSets = [],
  ingestReceipt,
  provenance,
}: Omit<ImportDeviceBatchInput, "vaultRoot"> & {
  defaultTimeZone?: string;
}): NormalizedDeviceBatchInputs {
  const normalizedProvider = sanitizePathSegment(provider, "provider");
  const normalizedAccountId = typeof accountId === "string" && accountId.trim() ? accountId.trim() : undefined;
  const normalizedImportedAt = toIsoTimestamp(importedAt, "importedAt");
  const normalizedSource = normalizeSource(source, EVENT_SOURCE_SET, "device");
  const defaultTimeZone = normalizeTimeZone(fallbackTimeZone);
  const normalizedProvenance = normalizeLooseRecord(
    provenance,
    "VAULT_INVALID_DEVICE_PROVENANCE",
    "Device import provenance must be a plain object.",
  ) ?? {};
  const legacyIngestReceipt = normalizeLooseRecord(
    ingestReceipt,
    "INTEGRATION_INGEST_RECEIPT_INVALID",
    "Device ingest receipt must be a plain object.",
  );
  const normalizedIngestReceipt = compactIntegrationIngestReceipt(legacyIngestReceipt);
  const eventInputs = normalizeDeviceBatchObjectArray<DeviceEventInput>({
    value: events,
    code: "VAULT_INVALID_DEVICE_EVENTS",
    message: "Device batch events must be an array when provided.",
    itemCode: "VAULT_INVALID_EVENT",
    itemLabel: "Device event",
  });
  const sampleInputs = normalizeDeviceBatchObjectArray<DeviceSampleInput>({
    value: samples,
    code: "VAULT_INVALID_DEVICE_SAMPLES",
    message: "Device batch samples must be an array when provided.",
    itemCode: "VAULT_INVALID_SAMPLE",
    itemLabel: "Device sample",
  });
  const evidencePartInputs = normalizeDeviceBatchObjectArray<DeviceEvidencePartInput>({
    value: evidenceParts,
    code: "VAULT_INVALID_DEVICE_RAW_ARTIFACTS",
    message: "Device batch evidenceParts must be an array when provided.",
    itemCode: "VAULT_INVALID_RAW_ARTIFACT",
    itemLabel: "Device raw artifact",
  });
  const authoritativeEventSetInputs = normalizeDeviceBatchObjectArray<DeviceAuthoritativeEventSetInput>({
    value: authoritativeEventSets,
    code: "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SETS",
    message: "Device batch authoritativeEventSets must be an array when provided.",
    itemCode: "VAULT_INVALID_DEVICE_AUTHORITATIVE_EVENT_SET",
    itemLabel: "Device authoritative event set",
  });

  if (
    eventInputs.length === 0
    && sampleInputs.length === 0
    && evidencePartInputs.length === 0
    && !normalizedIngestReceipt
  ) {
    throw new VaultError(
      "VAULT_INVALID_DEVICE_BATCH",
      "importDeviceBatch requires at least one event, sample, evidence part, or ingest receipt.",
    );
  }

  const normalizedEvents = normalizeDeviceEventInputs(eventInputs, {
    provider: normalizedProvider,
    accountId: normalizedAccountId,
    importedAt: normalizedImportedAt,
    source: normalizedSource,
    defaultTimeZone,
  });

  return {
    provider: normalizedProvider,
    accountId: normalizedAccountId,
    importedAt: normalizedImportedAt,
    source: normalizedSource,
    defaultTimeZone,
    provenance: normalizedProvenance,
    ingestReceipt: normalizedIngestReceipt,
    legacyIngestReceipt,
    events: normalizedEvents,
    samples: normalizeDeviceSampleInputs(sampleInputs, {
      provider: normalizedProvider,
      accountId: normalizedAccountId,
      source: normalizedSource,
      defaultTimeZone,
    }),
    evidenceParts: normalizeDeviceEvidencePartInputs(evidencePartInputs, normalizedProvider),
    authoritativeEventSets: normalizeDeviceAuthoritativeEventSets(
      authoritativeEventSetInputs,
      normalizedEvents,
    ),
  };
}

function prepareDeviceEvidenceParts(
  evidenceParts: readonly NormalizedDeviceEvidencePart[],
): IntegrationEvidencePart[] {
  return evidenceParts.map((part) =>
    buildIntegrationEvidencePart({
      role: part.role,
      fileName: part.fileName,
      mediaType: part.mediaType ?? "application/json",
      content: part.content,
      metadata: part.metadata,
    })
  );
}

interface PreparedDeviceEventPlan {
  entries: PreparedDeviceEventEntry[];
  evidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
}

function prepareDeviceEventEntries(
  events: readonly NormalizedDeviceEvent[],
  evidenceParts: readonly IntegrationEvidencePart[],
): PreparedDeviceEventPlan {
  const availableRoles = new Set(evidenceParts.map((part) => part.role));
  const soleEvidencePart = evidenceParts.length === 1 ? evidenceParts[0] : undefined;
  const soleEvidenceRole = soleEvidencePart && isImplicitDeviceEvidenceFallbackRole(soleEvidencePart.role)
    ? soleEvidencePart.role
    : undefined;
  const evidenceRolesByPreparedRecordId = new Map<string, readonly string[]>();

  const entries = events.map((event) => {
    const roles = event.evidenceRoles.length > 0
      ? event.evidenceRoles.map((role) => {
          if (!availableRoles.has(role)) {
            throw new VaultError(
              "VAULT_EVIDENCE_ROLE_MISSING",
              `No integration evidence part matched role "${role}" for device event ${event.recordId}.`,
              { eventId: event.recordId, role },
            );
          }
          return role;
        })
      : soleEvidenceRole
        ? [soleEvidenceRole]
        : [];
    const uniqueRoles = [...new Set(roles)];
    evidenceRolesByPreparedRecordId.set(event.recordId, uniqueRoles);
    return {
      ...prepareStoredEventLedgerEntry(event.seed, event.recordId),
      ...(event.externalRefUpdatePolicy
        ? { externalRefUpdatePolicy: event.externalRefUpdatePolicy }
        : {}),
      legacyExternalRefs: event.legacyExternalRefs,
    };
  });

  return { entries, evidenceRolesByPreparedRecordId };
}

function isImplicitDeviceEvidenceFallbackRole(role: string): boolean {
  return !role.startsWith("wearable-canonical-records:")
    && !role.startsWith("wearable-raw-receipt:");
}

interface EventExternalRefReconciliation {
  appendEntries: PreparedJsonlEntry<EventRecord>[];
  appendRecordIdByPreparedRecordId: ReadonlyMap<string, string>;
  records: EventRecord[];
  forceAppendIds: ReadonlySet<string>;
  retainedPreparedIds: ReadonlySet<string>;
}

// externalRef.version is intentionally NOT part of the reconcile identity:
// direct providers (WHOOP, Oura, Strava) stamp it from the record's mutable
// updated_at, so a provider-side rescore would change the key and mint a new
// event instead of superseding the existing one. Version still participates in
// content equality, so a version bump with changed data becomes a spine
// revision of the same event.
function eventExternalRefKey(externalRef: ExternalRef): string {
  return stableStringify({
    system: externalRef.system,
    resourceType: externalRef.resourceType,
    resourceId: externalRef.resourceId,
    facet: externalRef.facet ?? null,
  });
}

function compareIncomingExternalRefVersion(
  existing: ExternalRef,
  incoming: ExternalRef,
): number | null {
  const existingVersion = existing.version;
  const incomingVersion = incoming.version;
  if (
    !existingVersion
    || !incomingVersion
    || !isWritableIsoDateTime(existingVersion)
    || !isWritableIsoDateTime(incomingVersion)
  ) {
    return null;
  }

  return compareIsoTimestampsAscending(incomingVersion, existingVersion);
}

const JUNCTION_SPARSE_INTERVAL_RESOURCE_TYPE_SUFFIXES = [
  "-caffeine",
  "-mindfulness-minutes",
  "-water",
] as const;
const MAX_JUNCTION_SPARSE_AFFECTED_DAY_KEYS = 64;

interface JunctionSparseCalendarTarget {
  dayKey: string;
  sourceInstanceId?: string | null;
  sourceProviderSlug: string;
  sourceType?: string;
}

function isJunctionSparseIntervalExternalRef(externalRef: ExternalRef): boolean {
  return externalRef.system === "junction"
    && externalRef.facet === "interval"
    && JUNCTION_SPARSE_INTERVAL_RESOURCE_TYPE_SUFFIXES.some((suffix) =>
      externalRef.resourceType.endsWith(suffix)
    );
}

function junctionSparseAffectedCalendarTargets(
  events: readonly EventRecord[],
  index: EventExternalRefIndex,
): JunctionSparseCalendarTarget[] {
  const targets = new Map<string, JunctionSparseCalendarTarget>();
  for (const event of events) {
    if (!event.externalRef || !isJunctionSparseIntervalExternalRef(event.externalRef)) {
      continue;
    }
    const sourceProviderSlug = event.dataOrigin?.sourceProviderSlug;
    const externalRefSourceProviderSlug = JUNCTION_SPARSE_INTERVAL_RESOURCE_TYPE_SUFFIXES
      .find((suffix) => event.externalRef?.resourceType.endsWith(suffix));
    const resolvedSourceProviderSlug = sourceProviderSlug ?? (
      externalRefSourceProviderSlug
        ? event.externalRef.resourceType.slice(
            "junction-".length,
            -externalRefSourceProviderSlug.length,
          )
        : ""
    );
    if (!resolvedSourceProviderSlug) {
      continue;
    }
    const addTarget = (dayKey: string) => {
      const target: JunctionSparseCalendarTarget = {
        dayKey,
        sourceProviderSlug: resolvedSourceProviderSlug,
        ...(event.dataOrigin?.sourceInstanceId === undefined
          ? {}
          : { sourceInstanceId: event.dataOrigin.sourceInstanceId }),
        ...(event.dataOrigin?.sourceType
          ? { sourceType: event.dataOrigin.sourceType }
          : {}),
      };
      targets.set(stableStringify(target), target);
    };
    addTarget(event.dayKey);
    // Include the immediately displaced provider day so the caller can persist
    // one calendar-refresh job for each side of this accepted transition.
    const previousRevision = eventSpineRevision(event) - 1;
    if (previousRevision < 1) {
      continue;
    }
    const dayHistory = index.junctionSparseDayHistoryById.get(event.id);
    const previousDayKey = dayHistory?.latest.revision === previousRevision
      ? dayHistory.latest.dayKey
      : dayHistory?.previous?.revision === previousRevision
        ? dayHistory.previous.dayKey
        : undefined;
    if (previousDayKey) {
      addTarget(previousDayKey);
    }
  }
  const affectedTargets = [...targets.values()].sort((left, right) =>
    left.dayKey.localeCompare(right.dayKey)
    || left.sourceProviderSlug.localeCompare(right.sourceProviderSlug)
    || (left.sourceType ?? "").localeCompare(right.sourceType ?? "")
    || (left.sourceInstanceId ?? "").localeCompare(right.sourceInstanceId ?? "")
  );
  const affectedDayKeys = new Set(affectedTargets.map((target) => target.dayKey));
  if (
    affectedDayKeys.size > MAX_JUNCTION_SPARSE_AFFECTED_DAY_KEYS
    || affectedTargets.length > MAX_JUNCTION_SPARSE_AFFECTED_DAY_KEYS
  ) {
    throw new VaultError(
      "DEVICE_IMPORT_AFFECTED_DAY_LIMIT_EXCEEDED",
      "Junction sparse import exceeded the affected provider-day limit; nothing was imported.",
      {
        affectedDayCount: affectedDayKeys.size,
        affectedTargetCount: affectedTargets.length,
        maxAllowed: MAX_JUNCTION_SPARSE_AFFECTED_DAY_KEYS,
      },
    );
  }
  return affectedTargets;
}

function junctionSparseAffectedDayKeys(
  targets: readonly JunctionSparseCalendarTarget[],
): string[] {
  return [...new Set(targets.map((target) => target.dayKey))].sort();
}

// Device-sync content equality ignores per-import identity (id, lifecycle,
// recordedAt) AND rawRefs, because device imports mint fresh raw-artifact
// paths on every sync run. Member-edit comparison additionally excludes the
// immutable provider attribution fields while retaining every public edit.
function eventContentKey(
  record: EventRecord,
  options: { includeProviderAttribution: boolean },
): string {
  const {
    id: _id,
    rawRefs: _rawRefs,
    lifecycle: _lifecycle,
    recordedAt: _recordedAt,
    ...content
  } = record;
  if (options.includeProviderAttribution) {
    return stableStringify(content);
  }

  const {
    dataOrigin: _dataOrigin,
    externalRef: _externalRef,
    ...memberMutableContent
  } = content;
  return stableStringify(memberMutableContent);
}

function deviceEventContentKey(record: EventRecord): string {
  const {
    id: _id,
    rawRefs: _rawRefs,
    lifecycle: _lifecycle,
    recordedAt: _recordedAt,
    externalRef,
    dataOrigin,
    ...semanticContent
  } = record;
  return stableStringify({
    ...semanticContent,
    // Identity and source ordering are enforced independently. Keeping them
    // out of semantic equality prevents a newer provider capture/version from
    // masquerading as a health-data change over a member-authored revision.
    externalRef: externalRef
      ? {
          system: externalRef.system,
          resourceType: externalRef.resourceType,
          resourceId: externalRef.resourceId,
          facet: externalRef.facet ?? null,
        }
      : null,
    dataOrigin: dataOrigin
      ? {
          // This is the fixed data-origin schema discriminator, not the
          // provider resource version used for ordering.
          ...(workoutAttestation(record) && { workoutAttestation: dataOrigin.normalizerVersion }),
          version: dataOrigin.version,
          aggregatorProvider: dataOrigin.aggregatorProvider ?? null,
          sourceProviderSlug: dataOrigin.sourceProviderSlug ?? null,
          sourceType: dataOrigin.sourceType ?? null,
          sourceInstanceId: dataOrigin.sourceInstanceId ?? null,
        }
      : null,
  });
}

function deviceEventContentFingerprint(record: EventRecord): string {
  return createHash("sha256").update(deviceEventContentKey(record)).digest("hex");
}

// Public bulk-import content equality also ignores per-import identity (id,
// lifecycle, and recordedAt, which defaults to the import wall clock), but it
// keeps rawRefs. For unversioned rows, a rawRefs-only correction supersedes the
// stored event. Comparable versioned rows are ordered by source revision:
// older revisions are skipped, equal revisions must replay-match or the batch
// is rejected as a conflict, and newer revisions supersede. A newer
// `retrievalRevision` that leaves the clinical content unchanged is skipped.
function eventImportContentKey(record: EventRecord): string {
  const {
    id: _id,
    lifecycle: _lifecycle,
    recordedAt: _recordedAt,
    ...content
  } = withoutWorkoutAttestation(record);
  return stableStringify(content);
}

// Equal source revisions must compare caller-supplied provenance while
// ignoring vault-local day placement and equivalent version lexemes.
function eventImportVersionedReplayContentKey(record: EventRecord): string {
  const {
    id: _id,
    dayKey: _dayKey,
    lifecycle: _lifecycle,
    recordedAt: _recordedAt,
    externalRef,
    ...content
  } = withoutWorkoutAttestation(record);
  const semanticExternalRef = externalRef
    ? {
        system: externalRef.system,
        resourceType: externalRef.resourceType,
        resourceId: externalRef.resourceId,
        facet: externalRef.facet,
      }
    : undefined;
  return stableStringify({ ...content, externalRef: semanticExternalRef });
}

// Comparable source revisions describe the provider resource, not the local
// retrieval that happened to carry it. Ignore capture-local provenance, the
// vault-timezone-derived day key, and the version lexeme while deciding
// whether an equal revision is a replay.
function eventImportSourceSemanticContentKey(record: EventRecord): string {
  const {
    id: _id,
    dayKey: _dayKey,
    lifecycle: _lifecycle,
    recordedAt: _recordedAt,
    rawRefs: _rawRefs,
    evidence: _evidence,
    externalRef,
    ...content
  } = withoutWorkoutAttestation(record);
  const semanticExternalRef = externalRef
    ? {
        system: externalRef.system,
        resourceType: externalRef.resourceType,
        resourceId: externalRef.resourceId,
        facet: externalRef.facet,
      }
    : undefined;
  return stableStringify({ ...content, externalRef: semanticExternalRef });
}

type PreparedEventImportDecision =
  | {
      action: "upsert";
      allowsKindReplacement: boolean;
      entry: PreparedJsonlEntry<EventRecord>;
      expectedLatest?: EventImportUpsertDecision["expectedLatest"];
      sourceParent?: EventImportUpsertDecision["sourceParent"];
      invalidateFacetPrefixes?: EventImportUpsertDecision["invalidateFacetPrefixes"];
      retrievalRevision?: true;
    }
  | {
      action: "retract";
      externalRef: EventImportRetractionDecision["externalRef"];
      evidence?: EventRecord["evidence"];
      reason: EventImportRetractionDecision["reason"];
      retractFacetPrefixes?: EventImportRetractionDecision["retractFacetPrefixes"];
      retrievalRevision?: true;
      markerEntry: PreparedJsonlEntry<EventRecord>;
    };

const EVENT_IMPORT_RETRACTION_MARKER_NOTE_TYPE = "event_import_retraction_marker";

// Decision entries carry their predecessor, including a tombstone on re-creation.
// A new source identity has a null predecessor.
// Auxiliary tombstones still append through the same plan.
interface EventImportAppendEntry extends PreparedJsonlEntry<EventRecord> {
  previous?: EventRecord | null;
  invalidatesFacet?: true;
}

interface EventImportReconciliation {
  appendEntries: EventImportAppendEntry[];
  forceAppendIds: ReadonlySet<string>;
  createdCount: number;
  skippedExistingCount: number;
  supersededCount: number;
  retractedCount: number;
  eventIds: string[];
  retractedEventIds: string[];
  eventShardPaths: string[];
}

function preparedEventImportDecisionExternalRef(
  decision: PreparedEventImportDecision,
): ExternalRef | undefined {
  return decision.action === "retract"
    ? decision.externalRef
    : decision.entry.record.externalRef;
}

function orderEventImportDecisionsBySourceVersion(
  decisions: readonly PreparedEventImportDecision[],
): PreparedEventImportDecision[] {
  const ordered = [...decisions];
  const groups = new Map<string, Array<{ decision: PreparedEventImportDecision; index: number }>>();

  decisions.forEach((decision, index) => {
    const externalRef = preparedEventImportDecisionExternalRef(decision);
    const isExplicitDecision = decision.action === "retract" || decision.allowsKindReplacement;
    if (
      !isExplicitDecision
      || !externalRef?.version
      || !isWritableIsoDateTime(externalRef.version)
    ) {
      return;
    }

    const refKey = eventExternalRefKey(externalRef);
    const group = groups.get(refKey) ?? [];
    group.push({ decision, index });
    groups.set(refKey, group);
  });

  for (const group of groups.values()) {
    const sortedDecisions = group
      .map(({ decision }) => decision)
      .sort((left, right) => {
        const leftRef = preparedEventImportDecisionExternalRef(left);
        const rightRef = preparedEventImportDecisionExternalRef(right);
        return compareIsoTimestampsAscending(leftRef?.version ?? "", rightRef?.version ?? "");
      });
    group.forEach(({ index }, groupIndex) => {
      ordered[index] = sortedDecisions[groupIndex]!;
    });
  }

  return ordered;
}

interface EventExternalRefIndex {
  revokedWorkoutIds: Set<string>;
  junctionWorkoutRefs: Map<string, ExternalRef>;
  entriesById: Map<string, EventExternalRefIndexState>;
  matchesByRefKey: Map<string, IndexedEventExternalRefMatch[]>;
  shardRowCounts: Map<string, number>;
  aliasRepairContaminatedEventIds: Set<string>;
  aliasRepairContaminatedRefKeys: Set<string>;
  aliasRepairHistoryById: Map<string, EventSpineEntry<EventRecord>[]>;
  liveOwnerIdsByRefKey: Map<string, ReadonlySet<string>>;
  junctionSparseDayHistoryById: Map<string, {
    latest: EventLedgerPosition & { dayKey: string; revision: number };
    previous?: EventLedgerPosition & { dayKey: string; revision: number };
  }>;
  deviceOwnerRevisionsByRefKeyAndFingerprint: Map<
    string,
    Map<string, Map<string, Set<number>>>
  >;
  junctionNoIdProfilePredecessorsByScope: Map<
    string,
    IndexedEventExternalRefMatch[]
  >;
  latestByRefKey: Map<string, IndexedEventExternalRefMatch>;
  latestById: Map<string, EventRecord>;
  maxRevisionById: Map<string, number>;
  revisionsById: Map<string, Set<number>>;
}

interface IndexedEventExternalRefMatch {
  indexedExternalRef: ExternalRef;
  indexedRecord: EventRecord;
  relativePath: string;
  record: EventRecord;
}

interface EventLedgerPosition {
  relativePath: string;
  rowNumber: number;
}

function compareEventLedgerPositions(left: EventLedgerPosition, right: EventLedgerPosition): number {
  return left.relativePath.localeCompare(right.relativePath) || left.rowNumber - right.rowNumber;
}

interface EventExternalRefIndexState {
  firstPosition: EventLedgerPosition;
  indexedRefKey?: string;
  latestDeviceExternalRefEntryByRefKey: Map<string, EventSpineEntry<EventRecord>>;
  latestExternalRefEntry: EventSpineEntry<EventRecord> | null;
  latestEntry: EventSpineEntry<EventRecord>;
}

function createEventExternalRefIndex(): EventExternalRefIndex {
  return {
    revokedWorkoutIds: new Set(),
    junctionWorkoutRefs: new Map(),
    entriesById: new Map(),
    matchesByRefKey: new Map(),
    shardRowCounts: new Map(),
    aliasRepairContaminatedEventIds: new Set(),
    aliasRepairContaminatedRefKeys: new Set(),
    aliasRepairHistoryById: new Map(),
    deviceOwnerRevisionsByRefKeyAndFingerprint: new Map(),
    junctionNoIdProfilePredecessorsByScope: new Map(),
    junctionSparseDayHistoryById: new Map(),
    latestByRefKey: new Map(),
    latestById: new Map(),
    liveOwnerIdsByRefKey: new Map(),
    maxRevisionById: new Map(),
    revisionsById: new Map(),
  };
}

function reduceJunctionSparseDayHistory(
  index: EventExternalRefIndex,
  record: EventRecord,
  position: EventLedgerPosition,
): void {
  const { junctionSparseDayHistoryById } = index;
  const revision = eventSpineRevision(record);
  if (
    record.externalRef
    && isJunctionSparseIntervalExternalRef(record.externalRef)
  ) {
    const candidate = { ...position, dayKey: record.dayKey, revision };
    const history = junctionSparseDayHistoryById.get(record.id);
    if (!history || revision > history.latest.revision) {
      junctionSparseDayHistoryById.set(record.id, {
        latest: candidate,
        ...(history ? { previous: history.latest } : {}),
      });
    } else if (
      revision === history.latest.revision
      && compareEventLedgerPositions(candidate, history.latest) < 0
    ) {
      history.latest = candidate;
    } else if (
      revision < history.latest.revision
      && (!history.previous || revision > history.previous.revision
        || (revision === history.previous.revision && compareEventLedgerPositions(candidate, history.previous) < 0))
    ) {
      junctionSparseDayHistoryById.set(record.id, {
        latest: history.latest,
        previous: candidate,
      });
    }
  }
}

function reduceEventExternalRefRow(
  index: EventExternalRefIndex,
  relativePath: string,
  raw: unknown,
): string | undefined {
  const rowNumber = (index.shardRowCounts.get(relativePath) ?? 0) + 1;
  const position = { relativePath, rowNumber };
  index.shardRowCounts.set(relativePath, rowNumber);
  const {
    aliasRepairContaminatedEventIds, aliasRepairContaminatedRefKeys,
    maxRevisionById, revisionsById, deviceOwnerRevisionsByRefKeyAndFingerprint, entriesById,
  } = index;
  const parsed = safeParseContract(eventRecordSchema, raw);

  if (!parsed.success) {
    if (isLooseRecordValue(raw)) {
      if (typeof raw.id === "string" && raw.id.length > 0) {
        aliasRepairContaminatedEventIds.add(raw.id);
      }
      const rejectedRefKey = readRejectedEventExternalRefKey(raw.externalRef);
      if (rejectedRefKey) {
        aliasRepairContaminatedRefKeys.add(rejectedRefKey);
      }
    }
    return;
  }
  const entry = { relativePath, record: parsed.data };
  indexWorkoutRevision(index,entry.record);
  maxRevisionById.set(
    entry.record.id,
    Math.max(maxRevisionById.get(entry.record.id) ?? 0, eventSpineRevision(entry.record)),
  );
  const revisions = revisionsById.get(entry.record.id) ?? new Set<number>();
  const revision = eventSpineRevision(entry.record);
  revisions.add(revision);
  revisionsById.set(entry.record.id, revisions);
  reduceJunctionSparseDayHistory(index, entry.record, position);

  const state = entriesById.get(entry.record.id);
  const latestDeviceExternalRefEntryByRefKey =
    state?.latestDeviceExternalRefEntryByRefKey ?? new Map<string, EventSpineEntry<EventRecord>>();

  if (entry.record.source === "device" && entry.record.externalRef) {
    const refKey = eventExternalRefKey(entry.record.externalRef);
    const ownersByFingerprint = deviceOwnerRevisionsByRefKeyAndFingerprint.get(refKey)
      ?? new Map<string, Map<string, Set<number>>>();
    const fingerprint = deviceEventContentFingerprint(entry.record);
    const revisionsByOwnerId = ownersByFingerprint.get(fingerprint)
      ?? new Map<string, Set<number>>();
    const ownerRevisions = revisionsByOwnerId.get(entry.record.id) ?? new Set<number>();
    ownerRevisions.add(eventSpineRevision(entry.record));
    revisionsByOwnerId.set(entry.record.id, ownerRevisions);
    ownersByFingerprint.set(fingerprint, revisionsByOwnerId);
    deviceOwnerRevisionsByRefKeyAndFingerprint.set(refKey, ownersByFingerprint);
    const latestDeviceExternalRefEntry = latestDeviceExternalRefEntryByRefKey.get(refKey);
    if (!latestDeviceExternalRefEntry || compareEventSpineEntries(latestDeviceExternalRefEntry, entry) < 0) {
      latestDeviceExternalRefEntryByRefKey.set(refKey, entry);
    }
  }

  const latestExternalRefEntry = entry.record.externalRef &&
      (!state?.latestExternalRefEntry || compareEventSpineEntries(state.latestExternalRefEntry, entry) < 0)
    ? entry
    : state?.latestExternalRefEntry ?? null;

  entriesById.set(entry.record.id, {
    firstPosition: !state || compareEventLedgerPositions(position, state.firstPosition) < 0
      ? position : state.firstPosition,
    indexedRefKey: state?.indexedRefKey,
    latestDeviceExternalRefEntryByRefKey,
    latestEntry: !state || compareEventSpineEntries(state.latestEntry, entry) < 0
      ? entry
      : state.latestEntry,
    latestExternalRefEntry,
  });
  return entry.record.id;
}

async function refreshEventExternalRefMatches(
  index: EventExternalRefIndex,
  changedIds: Iterable<string>,
  signal?: AbortSignal | null,
): Promise<void> {
  const changedRefs = new Set<string>();
  let count = 0;
  for (const id of changedIds) {
    if (++count % 256 === 0) await yieldToEventLoop();
    signal?.throwIfAborted();
    const state = index.entriesById.get(id)!;
    if (state.indexedRefKey) {
      const group = index.matchesByRefKey.get(state.indexedRefKey) ?? [];
      index.matchesByRefKey.set(state.indexedRefKey, group.filter((match) => match.record.id !== id));
      changedRefs.add(state.indexedRefKey);
    }
    const latestForId = state.latestEntry;
    index.latestById.set(id, latestForId.record);
    const externalRefEntry = latestForId.record.externalRef ? latestForId : state.latestExternalRefEntry;
    state.indexedRefKey = undefined;
    if (!externalRefEntry?.record.externalRef) continue;
    const refKey = eventExternalRefKey(externalRefEntry.record.externalRef);
    const indexedEntry = state.latestDeviceExternalRefEntryByRefKey.get(refKey) ?? externalRefEntry;
    const group = index.matchesByRefKey.get(refKey) ?? [];
    group.push({
      indexedExternalRef: indexedEntry.record.externalRef ?? externalRefEntry.record.externalRef,
      indexedRecord: indexedEntry.record,
      relativePath: latestForId.relativePath,
      record: latestForId.record,
    });
    index.matchesByRefKey.set(refKey, group);
    state.indexedRefKey = refKey;
    changedRefs.add(refKey);
  }
  for (const refKey of changedRefs) {
    if (++count % 256 === 0) await yieldToEventLoop();
    signal?.throwIfAborted();
    const old = index.latestByRefKey.get(refKey);
    if (old) updateJunctionNoIdProfilePredecessor(index, old, false);
    // Ties retain the first owner in ledger order, even after an earlier-month append.
    const group = (index.matchesByRefKey.get(refKey) ?? []).sort((a, b) =>
      compareEventLedgerPositions(
        index.entriesById.get(a.record.id)!.firstPosition,
        index.entriesById.get(b.record.id)!.firstPosition,
      ));
    const liveIds = new Set(group
      .filter((match) => !isDeletedEventSpineRecord(match.record))
      .map((match) => match.record.id));
    index.liveOwnerIdsByRefKey.delete(refKey);
    if (liveIds.size) index.liveOwnerIdsByRefKey.set(refKey, liveIds);
    const latest = selectLatestIndexedEventExternalRefMatch(group);
    index.latestByRefKey.delete(refKey);
    if (latest) {
      index.latestByRefKey.set(refKey, latest);
      updateJunctionNoIdProfilePredecessor(index, latest, true);
    } else {
      index.matchesByRefKey.delete(refKey);
    }
  }
}

async function indexLatestEventsByExternalRef(
  vaultRoot: string,
  relativePaths: readonly string[],
  signal?: AbortSignal | null,
): Promise<EventExternalRefIndex> {
  const index = createEventExternalRefIndex();
  for (const relativePath of relativePaths) {
    signal?.throwIfAborted();
    await visitEventLedgerShardRecordsInterruptible({
      vaultRoot, relativePath, signal,
      visit(raw) { reduceEventExternalRefRow(index, relativePath, raw); },
    });
  }
  await refreshEventExternalRefMatches(index, index.entriesById.keys(), signal);
  return index;
}

async function loadBoundedAliasRepairHistories(
  vaultRoot: string,
  relativePaths: readonly string[],
  eventIds: ReadonlySet<string>,
  signal?: AbortSignal | null,
): Promise<Map<string, EventSpineEntry<EventRecord>[]>> {
  const histories = new Map<string, EventSpineEntry<EventRecord>[]>();
  for (const relativePath of relativePaths) {
    await visitJsonlRecordsInterruptible({
      vaultRoot,
      relativePath,
      signal,
      visit(raw) {
        const parsed = safeParseContract(eventRecordSchema, raw);
        if (!parsed.success || !eventIds.has(parsed.data.id)) {
          return;
        }
        const history = histories.get(parsed.data.id) ?? [];
        if (history.length <= MAX_JUNCTION_DAILY_ALIAS_REPAIR_REVISIONS) {
          history.push({ relativePath, record: parsed.data });
          histories.set(parsed.data.id, history);
        }
      },
    });
  }
  for (const history of histories.values()) {
    history.sort((left, right) =>
      eventSpineRevision(left.record) - eventSpineRevision(right.record)
    );
  }
  return histories;
}

function isSameObservationFacet(existing: EventRecord, incoming: EventRecord): boolean {
  return existing.kind === "observation" &&
    incoming.kind === "observation" &&
    existing.metric === incoming.metric &&
    existing.unit === incoming.unit &&
    existing.observationGrain === incoming.observationGrain;
}

function isSameObservationValue(existing: EventRecord, incoming: EventRecord): boolean {
  return isSameObservationFacet(existing, incoming) &&
    existing.kind === "observation" &&
    incoming.kind === "observation" &&
    existing.value === incoming.value;
}

const JUNCTION_SLEEP_STAGE_METRIC_FACETS = new Set([
  "sleep-awake-minutes",
  "sleep-light-minutes",
  "sleep-deep-minutes",
  "sleep-rem-minutes",
]);
const JUNCTION_SLEEP_STAGE_SUMMARY_NORMALIZER_VERSION = "junction-sleep-stage-summary.v1";
const JUNCTION_SLEEP_STAGE_CYCLE_FALLBACK_NORMALIZER_VERSION = "junction-sleep-stage-cycle-fallback.v1";
const JUNCTION_NO_ID_PROFILE_NORMALIZER_VERSION = "junction-no-id-profile.v1";
const JUNCTION_STABLE_PROFILE_CREATED_AT_NORMALIZER_VERSION =
  "junction-stable-profile-created-at.v1";

function deviceDataOriginSourceMatches(
  existing: DeviceDataOrigin | undefined,
  incoming: DeviceDataOrigin | undefined,
): boolean {
  if (!existing || !incoming) {
    return false;
  }

  let compared = false;
  for (const key of ["aggregatorProvider", "sourceProviderSlug", "sourceType", "sourceInstanceId"] as const) {
    const existingValue = existing[key];
    const incomingValue = incoming[key];

    if (existingValue === undefined && incomingValue === undefined) {
      continue;
    }

    compared = true;
    if (existingValue !== incomingValue) {
      return false;
    }
  }

  return compared;
}

function junctionNoIdProfileScopeKey(
  externalRef: ExternalRef | undefined,
  origin: DeviceDataOrigin | undefined,
): string | null {
  if (
    externalRef?.system !== "junction"
    || !externalRef.resourceType.endsWith("-profile")
    || typeof externalRef.facet !== "string"
    || !/^profile-[a-f0-9]{16}$/u.test(externalRef.resourceId)
    || origin?.sourceProviderSlug === undefined
  ) {
    return null;
  }

  return stableStringify({
    resourceType: externalRef.resourceType,
    facet: externalRef.facet,
    aggregatorProvider: origin.aggregatorProvider,
    sourceProviderSlug: origin.sourceProviderSlug,
    sourceType: origin.sourceType,
    sourceInstanceId: origin.sourceInstanceId,
  });
}

function junctionNoIdProfileResourceId(
  origin: DeviceDataOrigin,
  occurredAt: string,
): string {
  return `profile-${createHash("sha256")
    .update(JSON.stringify([
      "profile",
      origin.sourceProviderSlug,
      origin.sourceType,
      origin.sourceInstanceId,
      occurredAt,
    ]))
    .digest("hex")
    .slice(0, 16)}`;
}

function junctionNoIdProfileProviderBaselineRevision(
  match: IndexedEventExternalRefMatch,
): string | null {
  const externalRef = match.indexedExternalRef;
  const providerRecord = match.indexedRecord;
  const origin = providerRecord.dataOrigin;
  const isCurrentNoIdProfile = origin?.normalizerVersion
    === JUNCTION_NO_ID_PROFILE_NORMALIZER_VERSION;
  const isLegacyNoIdProfile = origin?.normalizerVersion === "junction-normalizer.v1";
  const persistedRevision = isCurrentNoIdProfile
    ? externalRef.version
    : externalRef.version ?? providerRecord.occurredAt;
  if (
    (!isCurrentNoIdProfile && !isLegacyNoIdProfile)
    || !junctionNoIdProfileScopeKey(externalRef, origin)
    || persistedRevision === undefined
    || !isWritableIsoDateTime(persistedRevision)
    || !isWritableIsoDateTime(providerRecord.occurredAt)
    || origin?.observedAtRaw !== providerRecord.occurredAt
    || (isLegacyNoIdProfile && providerRecord.occurredAt !== persistedRevision)
  ) {
    return null;
  }

  const expectedResourceId = junctionNoIdProfileResourceId(origin, providerRecord.occurredAt);
  return externalRef.resourceId === expectedResourceId ? persistedRevision : null;
}

function junctionNoIdProfilePredecessorRevision(
  match: IndexedEventExternalRefMatch,
): string | null {
  return isDeletedEventSpineRecord(match.record)
    ? null
    : junctionNoIdProfileProviderBaselineRevision(match);
}

function isJunctionNoIdProfilePredecessor(
  match: IndexedEventExternalRefMatch,
): boolean {
  return junctionNoIdProfileProviderBaselineRevision(match) !== null;
}

function updateJunctionNoIdProfilePredecessor(
  index: EventExternalRefIndex,
  match: IndexedEventExternalRefMatch,
  add: boolean,
): void {
  if (!isJunctionNoIdProfilePredecessor(match)) return;
  const scope = junctionNoIdProfileScopeKey(match.indexedExternalRef, match.indexedRecord.dataOrigin);
  if (!scope) return;
  const matches = (index.junctionNoIdProfilePredecessorsByScope.get(scope) ?? []).filter((entry) => entry !== match);
  if (add) matches.push(match);
  matches.sort((a, b) => eventExternalRefKey(a.indexedExternalRef).localeCompare(eventExternalRefKey(b.indexedExternalRef)));
  if (matches.length) index.junctionNoIdProfilePredecessorsByScope.set(scope, matches);
  else index.junctionNoIdProfilePredecessorsByScope.delete(scope);
}

function isIncomingJunctionNoIdProfile(record: EventRecord): boolean {
  return record.dataOrigin?.normalizerVersion === JUNCTION_NO_ID_PROFILE_NORMALIZER_VERSION
    && junctionNoIdProfileScopeKey(record.externalRef, record.dataOrigin) !== null;
}

function isIncomingJunctionStableProfileCreatedAt(record: EventRecord): boolean {
  return record.dataOrigin?.normalizerVersion === JUNCTION_STABLE_PROFILE_CREATED_AT_NORMALIZER_VERSION
    && junctionNoIdProfileScopeKey(record.externalRef, record.dataOrigin) !== null;
}

function isExactJunctionProfileCreatedAtTimestampReplay(
  existing: EventRecord,
  incoming: EventRecord,
): boolean {
  const existingRef = existing.externalRef;
  const incomingRef = incoming.externalRef;
  const existingOrigin = existing.dataOrigin;
  const incomingOrigin = incoming.dataOrigin;
  const existingRevision = existingRef?.version ?? existing.occurredAt;
  const existingScopeKey = junctionNoIdProfileScopeKey(existingRef, existingOrigin);
  const incomingScopeKey = junctionNoIdProfileScopeKey(incomingRef, incomingOrigin);
  if (
    !existingOrigin
    || !incomingOrigin
    || existingScopeKey === null
    || existingScopeKey !== incomingScopeKey
    || !existingRef
    || !incomingRef?.version
    || !isWritableIsoDateTime(existingRevision)
    || !isWritableIsoDateTime(incomingRef.version)
    || !isWritableIsoDateTime(existing.occurredAt)
    || !isWritableIsoDateTime(existing.recordedAt)
    || !isWritableIsoDateTime(incoming.occurredAt)
    || !isWritableIsoDateTime(incoming.recordedAt)
    || compareIsoTimestampsAscending(incomingRef.version, existingRevision) !== 0
    || (
      !isDeletedEventSpineRecord(existing)
      && compareIsoTimestampsAscending(existing.recordedAt, existing.occurredAt) !== 0
    )
    || (
      isDeletedEventSpineRecord(existing)
      && compareIsoTimestampsAscending(existing.recordedAt, existing.occurredAt) < 0
    )
    || existing.dayKey !== toIsoTimestamp(existing.occurredAt, "existing.occurredAt").slice(0, 10)
    || compareIsoTimestampsAscending(incoming.occurredAt, existing.occurredAt) >= 0
    || compareIsoTimestampsAscending(incoming.recordedAt, incoming.occurredAt) !== 0
    || incoming.dayKey !== toIsoTimestamp(incoming.occurredAt, "incoming.occurredAt").slice(0, 10)
    || existingOrigin.observedAtRaw !== existing.occurredAt
    || incomingOrigin.observedAtRaw !== incoming.occurredAt
    || !deviceDataOriginSourceMatches(existingOrigin, incomingOrigin)
    || existingOrigin.timeZoneOffsetMinutes !== incomingOrigin.timeZoneOffsetMinutes
    || existingOrigin.timestampSemantics !== incomingOrigin.timestampSemantics
    || existingOrigin.originConfidence !== incomingOrigin.originConfidence
  ) {
    return false;
  }

  return deviceEventContentKey({
    ...existing,
    occurredAt: incoming.occurredAt,
    recordedAt: incoming.recordedAt,
    dayKey: incoming.dayKey,
    externalRef: incomingRef,
    dataOrigin: incomingOrigin,
  }) === deviceEventContentKey(incoming);
}

// One released Junction normalizer pinned stable-profile occurrence to the
// mutable updated-at revision. The successor pins occurrence to created-at but
// deliberately keeps updated-at as source ordering. Admit only that exact,
// one-way timestamp-only replay so the generic equal-revision guard remains
// fail-closed for health-data changes.
function isJunctionStableProfileCreatedAtTimestampMigration(
  existing: EventRecord,
  incoming: EventRecord,
): boolean {
  const existingRef = existing.externalRef;
  const incomingRef = incoming.externalRef;
  return isIncomingJunctionStableProfileCreatedAt(incoming)
    && existing.dataOrigin?.normalizerVersion === "junction-normalizer.v1"
    && existingRef?.version !== undefined
    && incomingRef !== undefined
    && eventExternalRefKey(existingRef) === eventExternalRefKey(incomingRef)
    && isExactJunctionProfileCreatedAtTimestampReplay(existing, incoming);
}

// Revision-2 admission is account-wide, so a released no-ID profile can be
// replayed after created_at becomes available while updated_at (the provider
// revision) is unchanged. Its timestamp-derived resource identity changes,
// but the replay must not split a member edit or bypass a deletion. Retain the
// old identity only for this exact timestamp-only transition; changed health
// data at the same source revision remains a conflict.
function isJunctionNoIdProfileEqualRevisionTimestampReplay(
  existing: EventRecord,
  incoming: EventRecord,
): boolean {
  const existingRef = existing.externalRef;
  const incomingRef = incoming.externalRef;
  const existingOrigin = existing.dataOrigin;
  const incomingOrigin = incoming.dataOrigin;
  if (
    !isIncomingJunctionNoIdProfile(incoming)
    || !existingRef
    || !incomingRef
    || !existingOrigin
    || !incomingOrigin
    || eventExternalRefKey(existingRef) === eventExternalRefKey(incomingRef)
    || junctionNoIdProfileResourceId(existingOrigin, existing.occurredAt)
      !== existingRef.resourceId
    || junctionNoIdProfileResourceId(incomingOrigin, incoming.occurredAt)
      !== incomingRef.resourceId
    || !(
      existingOrigin.normalizerVersion === "junction-normalizer.v1"
      || existingOrigin.normalizerVersion === JUNCTION_NO_ID_PROFILE_NORMALIZER_VERSION
    )
  ) {
    return false;
  }

  return isExactJunctionProfileCreatedAtTimestampReplay(existing, incoming);
}

function isMemberDeletedJunctionStableProfile(
  existing: EventRecord,
  incoming: EventRecord,
): boolean {
  const existingRef = existing.externalRef;
  const incomingRef = incoming.externalRef;
  if (!existingRef || !incomingRef) {
    return false;
  }
  return isDeletedEventSpineRecord(existing)
    && isIncomingJunctionStableProfileCreatedAt(incoming)
    && junctionNoIdProfileScopeKey(existingRef, existing.dataOrigin) !== null
    && eventExternalRefKey(existingRef) === eventExternalRefKey(incomingRef)
    && deviceDataOriginSourceMatches(existing.dataOrigin, incoming.dataOrigin)
    && existingRef?.version !== undefined
    && isWritableIsoDateTime(existingRef.version)
    && isWritableIsoDateTime(existing.recordedAt)
    && compareIsoTimestampsAscending(existing.recordedAt, existingRef.version) > 0;
}

function isDateLikeWhoopBodyMeasurementResourceId(resourceId: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/u.test(resourceId) ||
    /^date:\d{4}-\d{2}-\d{2}$/u.test(resourceId);
}

function isScopedDateLikeWhoopBodyMeasurementResourceId(resourceId: string): boolean {
  return /(?:^|\/)date:\d{4}-\d{2}-\d{2}$/u.test(resourceId);
}

function isWhoopBodyMeasurementDateOnlyLegacyRef(
  legacyExternalRef: ExternalRef,
  incoming: EventRecord,
): boolean {
  return legacyExternalRef.system === "whoop" &&
    legacyExternalRef.resourceType === "body-measurement" &&
    isDateLikeWhoopBodyMeasurementResourceId(legacyExternalRef.resourceId) &&
    incoming.externalRef?.system === "whoop" &&
    incoming.externalRef.resourceType === "body-measurement" &&
    isScopedDateLikeWhoopBodyMeasurementResourceId(incoming.externalRef.resourceId);
}

function isJunctionSleepStageExternalRefInput(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const externalRef = value as UnknownRecord;
  return externalRef.system === "junction" &&
    typeof externalRef.resourceType === "string" &&
    /^junction-[a-z0-9-]+-sleep$/u.test(externalRef.resourceType) &&
    typeof externalRef.facet === "string" &&
    JUNCTION_SLEEP_STAGE_METRIC_FACETS.has(externalRef.facet);
}

function isJunctionSleepStageObservation(record: EventRecord): boolean {
  return record.kind === "observation" &&
    isJunctionSleepStageExternalRefInput(record.externalRef);
}

function isJunctionSleepStageSummaryObservation(record: EventRecord): boolean {
  return isJunctionSleepStageObservation(record) &&
    record.dataOrigin?.normalizerVersion === JUNCTION_SLEEP_STAGE_SUMMARY_NORMALIZER_VERSION;
}

function isJunctionSleepStageCycleFallbackObservation(record: EventRecord): boolean {
  return isJunctionSleepStageObservation(record) &&
    record.dataOrigin?.normalizerVersion === JUNCTION_SLEEP_STAGE_CYCLE_FALLBACK_NORMALIZER_VERSION;
}

/**
 * A sleep session's total and stage minutes were keyed on its coverage window
 * (`sleep-stage-`) before they were keyed on the provider's session id
 * (`sleep-session-`). The window ref moves a stored record across once, to
 * one session. Every session a source sends for the same start and end names
 * that record, and before session refs each of them wrote it, so it holds the
 * values of the last one. The session whose values it holds takes it over (the
 * first in the import when none or several do), through that session's first
 * event in the import, so a member edit stays over the values it was made on;
 * the others resolve by their own session refs, as they would in an empty vault. After that the session ref owns the record, and a
 * window ref can only name a stale copy left by an earlier rewrite of the
 * session's start or end, which must not turn the import into an ambiguous
 * merge of two live records.
 */
function isSupersededJunctionSleepWindowRef(
  legacyExternalRef: ExternalRef,
  incomingExternalRef: ExternalRef,
): boolean {
  return incomingExternalRef.system === "junction" &&
    legacyExternalRef.system === "junction" &&
    legacyExternalRef.resourceType === incomingExternalRef.resourceType &&
    /^junction-[a-z0-9-]+-sleep$/u.test(incomingExternalRef.resourceType) &&
    legacyExternalRef.facet === incomingExternalRef.facet &&
    incomingExternalRef.resourceId.startsWith("sleep-session-") &&
    legacyExternalRef.resourceId.startsWith("sleep-stage-");
}

/** Whether an incoming event may adopt the record stored under one of its legacy refs. */
function claimsLegacyExternalRef(
  legacyExternalRef: ExternalRef,
  incomingExternalRef: ExternalRef,
  incomingRefHasOwner: boolean,
): boolean {
  if (eventExternalRefKey(legacyExternalRef) === eventExternalRefKey(incomingExternalRef)) {
    return false;
  }
  return !incomingRefHasOwner
    || !isSupersededJunctionSleepWindowRef(legacyExternalRef, incomingExternalRef);
}

function isJunctionSleepStageSummaryLegacyRef(
  legacyExternalRef: ExternalRef,
  incoming: EventRecord,
): boolean {
  return isJunctionSleepStageSummaryObservation(incoming) &&
    legacyExternalRef.system === "junction" &&
    incoming.externalRef?.system === "junction" &&
    legacyExternalRef.resourceType === incoming.externalRef.resourceType &&
    /^junction-[a-z0-9-]+-sleep$/u.test(legacyExternalRef.resourceType) &&
    legacyExternalRef.facet !== undefined &&
    legacyExternalRef.facet === incoming.externalRef.facet &&
    JUNCTION_SLEEP_STAGE_METRIC_FACETS.has(legacyExternalRef.facet);
}

function hasStableJunctionSleepStageSummaryLegacyProof(
  existing: IndexedEventExternalRefMatch,
  incoming: EventRecord,
): boolean {
  if (!isSameObservationFacet(existing.record, incoming)) {
    return false;
  }

  const existingDataOrigin = existing.indexedRecord.dataOrigin ?? existing.record.dataOrigin;
  return existing.record.occurredAt === incoming.occurredAt &&
    deviceDataOriginSourceMatches(existingDataOrigin, incoming.dataOrigin);
}

function shouldKeepExistingJunctionSleepStageSummaryObservation(
  existing: EventRecord,
  incoming: EventRecord,
): boolean {
  if (!isSameObservationFacet(existing, incoming)) {
    return false;
  }

  return isJunctionSleepStageSummaryObservation(existing) &&
    isJunctionSleepStageCycleFallbackObservation(incoming);
}

const JUNCTION_COMPANION_HEALTH_METADATA_SOURCE_TYPE =
  "companion-whoop-metadata-unverified";
const JUNCTION_SPARSE_FLOATING_FALLBACK_NORMALIZER_VERSION =
  "junction-sparse-timeseries.floating-fallback.v2";

function resolveJunctionFloatingFallbackTime(
  existing: EventRecord | undefined,
  incoming: EventRecord,
): EventRecord | null {
  if (
    incoming.externalRef?.system !== "junction"
    || incoming.dataOrigin?.normalizerVersion
      !== JUNCTION_SPARSE_FLOATING_FALLBACK_NORMALIZER_VERSION
    || incoming.dataOrigin.timestampSemantics !== "floating"
  ) {
    return incoming;
  }

  if (!incoming.timeZone) {
    return incoming;
  }

  // Junction documents Libre's +00:00 values as wall clocks, not instants.
  // The importer carries those raw wall values through a schema-valid transient
  // event. Resolve them only after stable external identity lookup, so a matched
  // row uses its event spine's accepted zone while a new row uses the incoming
  // fallback zone. Each endpoint resolves independently across DST transitions.
  const acceptedExisting = existing?.externalRef?.system === "junction"
    && existing.dataOrigin?.timestampSemantics === "floating"
    && deviceDataOriginSourceMatches(existing.dataOrigin, incoming.dataOrigin)
    ? existing
    : undefined;
  const targetTimeZone = acceptedExisting?.timeZone ?? incoming.timeZone;
  const startRaw = incoming.dataOrigin.observedAtRaw;
  if (typeof startRaw !== "string") {
    return incoming;
  }
  const resolvedOccurrence = resolveFloatingIsoTimestampInTimeZone(
    startRaw,
    targetTimeZone,
  );
  const resolvedStart = incoming.kind === "intervention_session"
    && typeof incoming.fields?.["start-at"] === "string"
    ? resolveFloatingIsoTimestampInTimeZone(
        incoming.fields["start-at"],
        targetTimeZone,
      )
    : undefined;
  const resolvedStartAt = resolvedStart?.timestamp;
  const resolvedEndAt = incoming.kind === "intervention_session"
    && typeof incoming.fields?.["end-at"] === "string"
    ? resolveFloatingIsoTimestampInTimeZone(
        incoming.fields["end-at"],
        targetTimeZone,
      )?.timestamp
    : undefined;
  if (
    !resolvedOccurrence
    || (
      incoming.kind === "intervention_session"
      && (
        !resolvedStartAt
        || !resolvedEndAt
        || Date.parse(resolvedEndAt) < Date.parse(resolvedStartAt)
      )
    )
  ) {
    return null;
  }
  const resolvedInterventionFields = incoming.kind === "intervention_session"
    && incoming.fields
    ? {
        ...incoming.fields,
        ...(resolvedStartAt ? { "start-at": resolvedStartAt } : {}),
        ...(resolvedEndAt ? { "end-at": resolvedEndAt } : {}),
      }
    : undefined;
  const canonicalOccurrence = incoming.kind === "intervention_session"
    && resolvedStartAt
    ? resolvedStartAt
    : resolvedOccurrence.timestamp;
  const canonicalDayKey = incoming.kind === "intervention_session"
    && resolvedStart
    ? resolvedStart.dayKey
    : resolvedOccurrence.dayKey;
  return {
    ...incoming,
    occurredAt: canonicalOccurrence,
    recordedAt: acceptedExisting?.recordedAt ?? incoming.recordedAt,
    dayKey: canonicalDayKey,
    timeZone: targetTimeZone,
    ...(incoming.kind === "intervention_session" && resolvedInterventionFields
      ? { fields: resolvedInterventionFields }
      : {}),
  };
}

function resolveJunctionFloatingFallbackEntries(
  entries: readonly PreparedDeviceEventEntry[],
  context: DeviceEventIdentityContext,
): PreparedDeviceEventEntry[] {
  return entries.flatMap((entry) => {
    if (
      entry.record.externalRef?.system !== "junction"
      || entry.record.dataOrigin?.normalizerVersion
        !== JUNCTION_SPARSE_FLOATING_FALLBACK_NORMALIZER_VERSION
    ) {
      return [entry];
    }
    const resolved = resolveDeviceEventIdentity(entry, context, { strict: true });
    const indexedProviderMatch = resolved?.matchedEntries.find(
      (match) => match.indexedMatch.record.id === resolved.latest?.id,
    )?.indexedMatch ?? resolved?.matchedEntries[0]?.indexedMatch;
    const canonicalRecord = resolveJunctionFloatingFallbackTime(
      indexedProviderMatch?.indexedRecord,
      entry.record,
    );
    return canonicalRecord
      ? [{
          ...entry,
          relativePath: toEventLedgerFile(canonicalRecord.occurredAt),
          record: canonicalRecord,
        }]
      : [];
  });
}

function parseJunctionCompanionSyncVersion(version: string | undefined): number | undefined {
  if (!version || !/^(?:0|[1-9]\d*)$/u.test(version)) {
    return undefined;
  }

  const parsed = Number(version);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function shouldKeepExistingJunctionCompanionHealthMetadata(
  existing: EventRecord,
  incoming: EventRecord,
): boolean {
  if (
    existing.kind !== "observation"
    || incoming.kind !== "observation"
    || existing.externalRef?.system !== "junction"
    || incoming.externalRef?.system !== "junction"
    || existing.dataOrigin?.sourceType !== JUNCTION_COMPANION_HEALTH_METADATA_SOURCE_TYPE
    || incoming.dataOrigin?.sourceType !== JUNCTION_COMPANION_HEALTH_METADATA_SOURCE_TYPE
  ) {
    return false;
  }

  const existingVersion = parseJunctionCompanionSyncVersion(existing.externalRef.version);
  if (existingVersion === undefined) {
    return false;
  }

  const incomingVersion = parseJunctionCompanionSyncVersion(incoming.externalRef.version);
  return incomingVersion === undefined || incomingVersion <= existingVersion;
}

function hasStableLegacyOccurrenceProof(
  existing: IndexedEventExternalRefMatch,
  incoming: EventRecord,
  legacyExternalRef: ExternalRef,
): boolean {
  if (isWhoopBodyMeasurementDateOnlyLegacyRef(legacyExternalRef, incoming)) {
    return existing.record.recordedAt === incoming.recordedAt &&
      isSameObservationValue(existing.record, incoming);
  }

  if (existing.indexedRecord.occurredAt === incoming.occurredAt || existing.record.occurredAt === incoming.occurredAt) {
    const existingDataOrigin = existing.indexedRecord.dataOrigin ?? existing.record.dataOrigin;
    if (existingDataOrigin || incoming.dataOrigin) {
      return deviceDataOriginSourceMatches(existingDataOrigin, incoming.dataOrigin) &&
        isSameObservationValue(existing.record, incoming);
    }

    return isSameObservationValue(existing.record, incoming);
  }

  return false;
}

function isCompatibleLegacyExternalRefMatch(
  existing: IndexedEventExternalRefMatch,
  incoming: EventRecord,
  legacyExternalRef: ExternalRef,
): boolean {
  if (existing.record.kind !== incoming.kind) {
    return false;
  }

  if (existing.indexedExternalRef.system !== legacyExternalRef.system ||
    existing.indexedExternalRef.resourceType !== legacyExternalRef.resourceType ||
    existing.indexedExternalRef.facet !== legacyExternalRef.facet ||
    incoming.externalRef?.system !== legacyExternalRef.system ||
    incoming.externalRef.resourceType !== legacyExternalRef.resourceType ||
    incoming.externalRef.facet !== legacyExternalRef.facet) {
    return false;
  }

  if (isWhoopBodyMeasurementDateOnlyLegacyRef(legacyExternalRef, incoming)) {
    return isSameObservationFacet(existing.record, incoming) &&
      hasStableLegacyOccurrenceProof(existing, incoming, legacyExternalRef);
  }

  if (isJunctionSleepStageSummaryLegacyRef(legacyExternalRef, incoming)) {
    return hasStableJunctionSleepStageSummaryLegacyProof(existing, incoming);
  }

  return existing.record.dayKey === incoming.dayKey ||
    (isSameObservationFacet(existing.record, incoming) &&
      hasStableLegacyOccurrenceProof(existing, incoming, legacyExternalRef));
}

function selectLatestIndexedEventExternalRefMatch(
  entries: readonly IndexedEventExternalRefMatch[],
): IndexedEventExternalRefMatch | null {
  if (entries.length === 0) {
    return null;
  }
  if (entries.length === 1) {
    return entries[0]!;
  }

  const hasOrderedImportSourceVersions = entries.every((entry) =>
    entry.record.source === "import"
    && entry.indexedExternalRef.version !== undefined
    && isWritableIsoDateTime(entry.indexedExternalRef.version)
  );
  if (hasOrderedImportSourceVersions) {
    return entries.reduce((latest, candidate) => {
      const sourceVersionComparison = compareIncomingExternalRefVersion(
        latest.indexedExternalRef,
        candidate.indexedExternalRef,
      );
      if (sourceVersionComparison !== null && sourceVersionComparison !== 0) {
        return sourceVersionComparison > 0 ? candidate : latest;
      }

      const latestDeleted = isDeletedEventSpineRecord(latest.record);
      const candidateDeleted = isDeletedEventSpineRecord(candidate.record);
      if (latestDeleted !== candidateDeleted) {
        return candidateDeleted ? latest : candidate;
      }

      const recordedAtComparison = compareIsoTimestampsAscending(
        candidate.record.recordedAt,
        latest.record.recordedAt,
      );
      if (recordedAtComparison !== 0) {
        return recordedAtComparison > 0 ? candidate : latest;
      }
      if (candidate.relativePath !== latest.relativePath) {
        return candidate.relativePath > latest.relativePath ? candidate : latest;
      }
      return candidate.record.id > latest.record.id ? candidate : latest;
    });
  }

  const liveEntries = entries.filter((entry) => !isDeletedEventSpineRecord(entry.record));
  const candidates = liveEntries.length > 0 ? liveEntries : entries;

  return candidates.reduce((latest, candidate) =>
    compareEventSpineEntries(latest, candidate) >= 0 ? latest : candidate
  );
}

function toIndexedExternalRefMatch(
  record: EventRecord,
  externalRef: ExternalRef,
  relativePath = "",
): IndexedEventExternalRefMatch {
  return {
    indexedExternalRef: externalRef,
    indexedRecord: record,
    relativePath,
    record,
  };
}

interface LegacyExternalRefReservation {
  entry: PreparedDeviceEventEntry;
  indexedMatch: IndexedEventExternalRefMatch;
}

interface DeviceEventIdentityContext<Index = EventExternalRefIndex> {
  index: Index;
  legacyReservations: ReadonlyMap<string, LegacyExternalRefReservation>;
}

// One resident vault is normal. Bound retained history, including revisions and
// rejected rows; oversized ledgers still use the complete builder per import.
type DeviceEventIdentityCacheEntry = {
  index: EventExternalRefIndex;
  eventLedgerFingerprint: string;
  pendingPayloads: [string, string][];
};
const deviceEventIdentityCache = new Map<string, DeviceEventIdentityCacheEntry>();
const deviceEventIdentityPassCache = new AsyncLocalStorage<Map<string, DeviceEventIdentityCacheEntry>>();
const MAX_WARM_IDENTITY_ROWS = 100_000;
const MAX_PASS_IDENTITY_ROWS = 150_000;

// Each hosted drain owns its index until the last import in that pass finishes.
export function withDeviceBatchImportPass<T>(work: () => Promise<T>): Promise<T> {
  const cache = new Map<string, DeviceEventIdentityCacheEntry>();
  return deviceEventIdentityPassCache.run(cache, async () => {
    try {
      return await work();
    } finally {
      cache.clear();
    }
  });
}

function currentDeviceEventIdentityRowLimit(cache: Map<string, DeviceEventIdentityCacheEntry>): number {
  return cache === deviceEventIdentityCache ? MAX_WARM_IDENTITY_ROWS : MAX_PASS_IDENTITY_ROWS;
}

function retainDeviceEventIdentityIndex(
  cache: Map<string, DeviceEventIdentityCacheEntry>,
  vaultRoot: string,
  index: EventExternalRefIndex,
  fingerprint?: string,
  pendingPayloads: [string, string][] = [],
): void {
  const rows = [...index.shardRowCounts.values()].reduce((sum, count) => sum + count, 0);
  // A drain also evicts the previous process-resident vault.
  if (cache !== deviceEventIdentityCache) deviceEventIdentityCache.clear();
  cache.clear();
  if (fingerprint && rows <= currentDeviceEventIdentityRowLimit(cache)) {
    // Alias histories belong to one repair request, not the reusable ledger index.
    cache.set(vaultRoot, {
      index: { ...index, aliasRepairHistoryById: new Map() },
      eventLedgerFingerprint: fingerprint,
      pendingPayloads,
    });
  }
}

function emitDeviceBatchImportTiming(
  observer: ImportDeviceBatchExecutionOptions["onTiming"],
  timing: DeviceBatchImportTiming,
): void {
  try {
    observer?.({ ...timing });
  } catch {
    // Diagnostics must not turn an already-committed canonical write into an
    // apparent import failure.
  }
}

async function buildDeviceEventLedgerFingerprint(vaultRoot: string): Promise<string> {
  const root = await stat(vaultRoot);
  const shardSources = await listEventLedgerShardSources(vaultRoot);
  const metadata = await Promise.all(shardSources.map(async (source) => {
    const shard = await stat(resolveVaultPath(vaultRoot, source.sourcePath).absolutePath);
    return [
      source.logicalPath,
      source.kind,
      shard.dev,
      shard.ino,
      shard.size,
      shard.mtimeMs,
      shard.ctimeMs,
    ].join("\0");
  }));
  return createHash("sha256").update([root.dev, root.ino, root.birthtimeMs, ...metadata].join("\n")).digest("hex");
}

async function tryBuildDeviceEventLedgerFingerprint(
  vaultRoot: string,
): Promise<string | undefined> {
  try {
    return await buildDeviceEventLedgerFingerprint(vaultRoot);
  } catch {
    // A failed cache fence disables reuse. The canonical import path remains
    // authoritative and will surface any real ledger read failure itself.
    return undefined;
  }
}

interface ResolvedDeviceEventIdentity {
  associationSafe: boolean;
  latest: EventRecord | undefined;
  matchedEntries: Array<{ refKey: string; indexedMatch: IndexedEventExternalRefMatch }>;
  refKey: string;
}

interface CurrentDeviceEventOwners {
  allExist: boolean;
  associationSafePreparedIds: ReadonlySet<string>;
  canonicalIdByPreparedId: ReadonlyMap<string, string>;
  currentRecordByPreparedId: ReadonlyMap<string, EventRecord>;
  historicalContentOwnerRevisionsByPreparedId: ReadonlyMap<
    string,
    ReadonlyMap<string, ReadonlySet<number>>
  >;
  historicallyDeliveredPreparedIds: ReadonlySet<string>;
  incomingNewerPreparedIds: ReadonlySet<string>;
  physicallyExistingPreparedIds: ReadonlySet<string>;
}

function userAuthoredEventStateKey(record: EventRecord): string {
  return eventContentKey(record, { includeProviderAttribution: false });
}

function hasHistoricalExternalRefUserAuthoredChanges(match: IndexedEventExternalRefMatch): boolean {
  return eventSpineRevision(match.record) > eventSpineRevision(match.indexedRecord) &&
    userAuthoredEventStateKey(match.record) !== userAuthoredEventStateKey(match.indexedRecord);
}

/** Whether a claimant carries the provider values its legacy record holds, identity aside. */
function holdsLegacyProviderContent({ entry, indexedMatch }: LegacyExternalRefReservation): boolean {
  return eventContentKey(entry.record, { includeProviderAttribution: false })
    === eventContentKey(indexedMatch.indexedRecord, { includeProviderAttribution: false });
}

/**
 * Which event holds each shared sleep window record (see
 * isSupersededJunctionSleepWindowRef). The session of the first claim whose
 * values the record holds owns it, else the session of the first claim, and
 * that session's first claim in the import holds it. The window a session
 * claims first moves through the session's first event instead, even when that
 * event names another window: it writes the session's record, so no later copy
 * leaves the stored record beside it. Any other window the session owns stays
 * with its claim, which keeps other sessions off it and leaves it a stale copy
 * once the session has its record.
 */
function selectSleepWindowOwners(
  claimsByRefKey: ReadonlyMap<string, readonly LegacyExternalRefReservation[]>,
  entries: readonly PreparedDeviceEventEntry[],
): Map<string, LegacyExternalRefReservation> {
  const owners = new Map<string, LegacyExternalRefReservation>();
  if (claimsByRefKey.size === 0) {
    return owners;
  }
  const sessionOf = (entry: PreparedDeviceEventEntry | undefined) =>
    entry?.record.externalRef && eventExternalRefKey(entry.record.externalRef);
  const windowByHolder = new Map<PreparedDeviceEventEntry, { refKey: string } & LegacyExternalRefReservation>();
  for (const [refKey, claims] of claimsByRefKey) {
    const session = sessionOf((claims.find(holdsLegacyProviderContent) ?? claims[0])?.entry);
    const holder = claims.find((claim) => sessionOf(claim.entry) === session);
    if (holder) {
      owners.set(refKey, holder);
      windowByHolder.set(holder.entry, { ...holder, refKey });
    }
  }
  const firstEntryBySession = new Map<string, PreparedDeviceEventEntry>();
  const movedSessions = new Set<string>();
  for (const entry of entries) {
    const session = sessionOf(entry);
    if (!session) {
      continue;
    }
    const first = firstEntryBySession.get(session) ?? entry;
    firstEntryBySession.set(session, first);
    const window = windowByHolder.get(entry);
    if (window && !movedSessions.has(session)) {
      movedSessions.add(session);
      owners.set(window.refKey, { entry: first, indexedMatch: window.indexedMatch });
    }
  }
  return owners;
}

function buildLegacyExternalRefReservations(
  entries: readonly PreparedDeviceEventEntry[],
  index: EventExternalRefIndex,
): Map<string, LegacyExternalRefReservation> {
  const reservations = new Map<string, LegacyExternalRefReservation>();
  // Every claim on a shared sleep window record is in before one holds it.
  const sleepWindowClaims = new Map<string, LegacyExternalRefReservation[]>();

  const reserve = (
    entry: PreparedDeviceEventEntry,
    refKey: string,
    indexedMatch: IndexedEventExternalRefMatch,
    sharedSleepWindow = false,
  ): void => {
    if (sharedSleepWindow) {
      sleepWindowClaims.set(refKey, [
        ...(sleepWindowClaims.get(refKey) ?? []),
        { entry, indexedMatch },
      ]);
      return;
    }
    const existing = reservations.get(refKey);
    if (existing && existing.entry !== entry) {
      const externalRef = indexedMatch.indexedExternalRef;
      throw new VaultError(
        "EVENT_EXTERNAL_REF_ALIAS_CONFLICT",
        `Event legacy externalRef "${externalRef.system}/${externalRef.resourceType}/` +
          `${externalRef.resourceId}${externalRef.facet ? `#${externalRef.facet}` : ""}" ` +
          "matched multiple incoming device events; ambiguous legacy cleanup must be repaired explicitly.",
      );
    }

    reservations.set(refKey, { entry, indexedMatch });
  };

  for (const entry of entries) {
    const externalRef = entry.record.externalRef;
    if (!externalRef) {
      continue;
    }

    const primaryRefKey = eventExternalRefKey(externalRef);
    const dailyAliasOwnerSplit = resolveJunctionDailyAggregateAliasOwnerSplit(
      entry,
      index,
    );
    for (const legacyExternalRef of entry.legacyExternalRefs) {
      const legacyRefKey = eventExternalRefKey(legacyExternalRef);
      if (
        !claimsLegacyExternalRef(
          legacyExternalRef,
          externalRef,
          index.latestByRefKey.has(primaryRefKey),
        )
      ) {
        continue;
      }

      const persistedAliasMatch = dailyAliasOwnerSplit?.legacyRefKey === legacyRefKey
        ? dailyAliasOwnerSplit.legacyOwner
        : undefined;
      const indexedMatch = persistedAliasMatch ?? index.latestByRefKey.get(legacyRefKey);
      if (
        !indexedMatch
        || (
          !persistedAliasMatch
          && !isCompatibleLegacyExternalRefMatch(
            indexedMatch,
            entry.record,
            legacyExternalRef,
          )
        )
      ) {
        continue;
      }

      reserve(
        entry,
        legacyRefKey,
        indexedMatch,
        isSupersededJunctionSleepWindowRef(legacyExternalRef, externalRef),
      );
    }

    if (!isIncomingJunctionNoIdProfile(entry.record)) {
      continue;
    }

    const scopeKey = junctionNoIdProfileScopeKey(externalRef, entry.record.dataOrigin);
    const incomingRevision = externalRef.version;
    if (!scopeKey || !incomingRevision || !isWritableIsoDateTime(incomingRevision)) {
      continue;
    }
    const scopedMatches = (index.junctionNoIdProfilePredecessorsByScope.get(scopeKey) ?? [])
      .filter((match) => eventExternalRefKey(match.indexedExternalRef) !== primaryRefKey);
    const equalRevisionMatches = scopedMatches.filter((match) => {
      const predecessorRevision = junctionNoIdProfileProviderBaselineRevision(match);
      return predecessorRevision !== null
        && compareIsoTimestampsAscending(incomingRevision, predecessorRevision) === 0;
    });
    if (equalRevisionMatches.length > 1) {
      throw new VaultError(
        "EVENT_EXTERNAL_REF_ALIAS_CONFLICT",
        `Junction profile externalRef "${externalRef.system}/${externalRef.resourceType}/` +
          `${externalRef.resourceId}${externalRef.facet ? `#${externalRef.facet}` : ""}" ` +
          "matched multiple persisted identities at the same provider revision; nothing was imported.",
      );
    }
    const equalRevisionMatch = equalRevisionMatches[0];
    if (equalRevisionMatch) {
      if (!isJunctionNoIdProfileEqualRevisionTimestampReplay(
        equalRevisionMatch.indexedRecord,
        entry.record,
      )) {
        throw new VaultError(
          "EVENT_SOURCE_REVISION_CONFLICT",
          `Junction profile externalRef "${externalRef.system}/${externalRef.resourceType}/` +
            `${externalRef.resourceId}${externalRef.facet ? `#${externalRef.facet}` : ""}" ` +
            `has conflicting content for source revision "${incomingRevision}"; nothing was imported.`,
        );
      }
      reserve(
        entry,
        eventExternalRefKey(equalRevisionMatch.indexedExternalRef),
        equalRevisionMatch,
      );
      continue;
    }

    const predecessorMatches = scopedMatches.filter((match) => {
      const predecessorRevision = junctionNoIdProfilePredecessorRevision(match);
      return predecessorRevision !== null
        && compareIsoTimestampsAscending(incomingRevision, predecessorRevision) > 0;
    });
    if (predecessorMatches.length > 1) {
      throw new VaultError(
        "EVENT_EXTERNAL_REF_ALIAS_CONFLICT",
        `Junction profile externalRef "${externalRef.system}/${externalRef.resourceType}/` +
          `${externalRef.resourceId}${externalRef.facet ? `#${externalRef.facet}` : ""}" ` +
          "matched multiple persisted predecessor identities; nothing was imported.",
      );
    }
    const predecessor = predecessorMatches[0];
    if (predecessor) {
      reserve(entry, eventExternalRefKey(predecessor.indexedExternalRef), predecessor);
    }
  }

  selectSleepWindowOwners(sleepWindowClaims, entries).forEach((owner, refKey) => {
    reserve(owner.entry, refKey, owner.indexedMatch);
  });
  return reservations;
}

async function buildDeviceEventIdentityContext(
  vaultRoot: string,
  incoming: readonly PreparedDeviceEventEntry[],
  authoritativeEventSets: readonly NormalizedDeviceAuthoritativeEventSet[] = [],
  signal?: AbortSignal | null,
  cachedIndex?: EventExternalRefIndex,
): Promise<DeviceEventIdentityContext & { entries: PreparedDeviceEventEntry[] }> {
  signal?.throwIfAborted();
  if (incoming.length === 0 && authoritativeEventSets.length === 0) {
    return {
      entries: [], index: createEventExternalRefIndex(),
      legacyReservations: new Map(),
    };
  }
  const shardPaths = cachedIndex ? []
    : (await listEventLedgerShardPathsInterruptible({ vaultRoot, signal })).relativePaths;
  const index = cachedIndex ?? await indexLatestEventsByExternalRef(vaultRoot, shardPaths, signal);
  const entries = applyWorkoutRevocations(incoming,index);
  const context: DeviceEventIdentityContext = { index, legacyReservations: new Map() };
  // A legitimate primary spine may advance before the duplicate is repaired.
  // Load only structural candidates first so reservations can use the bounded
  // common-initial-history proof instead of latest-record equality.
  const aliasRepairOwnerIds = new Set<string>();
  for (const entry of entries) {
    const ownerSplit = resolveStructuralJunctionDailyAggregateAliasOwnerSplit(
      entry,
      index,
    );
    if (!ownerSplit) {
      continue;
    }
    assertJunctionDailyAggregateAliasHistoryIsUncontaminated(entry, context);
    aliasRepairOwnerIds.add(ownerSplit.primaryOwner.record.id);
    aliasRepairOwnerIds.add(ownerSplit.legacyOwner.record.id);
  }
  if (aliasRepairOwnerIds.size > 0) {
    context.index = {
      ...index,
      aliasRepairHistoryById: await loadBoundedAliasRepairHistories(
        vaultRoot,
        cachedIndex
          ? (await listEventLedgerShardPathsInterruptible({ vaultRoot, signal })).relativePaths
          : shardPaths,
        aliasRepairOwnerIds,
        signal,
      ),
    };
  }
  context.legacyReservations = buildLegacyExternalRefReservations(entries, context.index);
  return { ...context, entries };
}

// Alias proofs and reservations are read from the ledger before any repair is
// staged. Only these four lookups can change during reconciliation.
function createDeviceEventReconciliationIndex(base: EventExternalRefIndex) {
  return {
    latestByRefKey: new ReconciliationMap(base.latestByRefKey),
    latestById: new ReconciliationMap(base.latestById),
    maxRevisionById: new ReconciliationMap(base.maxRevisionById),
    revisionsById: new ReconciliationMap<ReadonlySet<number>>(base.revisionsById),
  };
}

type DeviceEventReconciliationIndex = ReturnType<typeof createDeviceEventReconciliationIndex>;

function buildEmptyDeviceEventIdentityContext(
  entries: readonly PreparedDeviceEventEntry[],
): DeviceEventIdentityContext {
  const index = createEventExternalRefIndex();
  return {
    index,
    legacyReservations: buildLegacyExternalRefReservations(entries, index),
  };
}

function eventSpineRevisionsAreComplete(
  index: DeviceEventReconciliationIndex,
  eventId: string,
): boolean {
  const maxRevision = index.maxRevisionById.get(eventId) ?? 0;
  const revisions = index.revisionsById.get(eventId);
  return Number.isSafeInteger(maxRevision)
    && maxRevision > 0
    && revisions !== undefined
    && revisions.size === maxRevision;
}

interface DeviceEventAliasRepairContext {
  evidenceByRole: ReadonlyMap<string, IntegrationEvidencePart>;
  evidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
}

interface JunctionDailyAggregateAliasEvidence {
  dayKey: string;
  legacyDayKey: string;
  resource: string;
}

interface JunctionDailyAggregateAliasOverlay {
  links: NonNullable<EventRecord["links"]>;
  memberAuthored: boolean;
  note?: string;
  tags: NonNullable<EventRecord["tags"]>;
}

interface JunctionDailyAggregateAliasOwnerSplit {
  legacyOwner: IndexedEventExternalRefMatch;
  legacyRefKey: string;
  primaryOwner: IndexedEventExternalRefMatch;
  primaryRefKey: string;
  resource: string;
}

interface JunctionDailyAggregateAliasHistoryProof
  extends JunctionDailyAggregateAliasOwnerSplit {
  legacyOverlay: JunctionDailyAggregateAliasOverlay;
  primaryOverlay: JunctionDailyAggregateAliasOverlay;
}

interface JunctionDailyAggregateAliasRepairPlan {
  legacyRefKey: string;
  loserPath: string;
  loserTombstone: EventRecord;
  overlaySurvivor?: EventRecord;
  primaryExternalRef: ExternalRef;
  primaryRefKey: string;
  providerSurvivor: EventRecord;
  survivorPath: string;
}

function buildDeviceEventAliasRepairContext(
  plan: Pick<DeviceBatchPlan, "evidenceRolesByPreparedRecordId" | "preparedEvidenceParts">,
): DeviceEventAliasRepairContext {
  return {
    evidenceByRole: new Map(plan.preparedEvidenceParts.map((part) => [part.role, part])),
    evidenceRolesByPreparedRecordId: plan.evidenceRolesByPreparedRecordId,
  };
}

function isLooseRecordValue(value: unknown): value is LooseRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRejectedEventExternalRefKey(value: unknown): string | undefined {
  if (!isLooseRecordValue(value)) {
    return undefined;
  }
  const parsed = safeParseContract(externalRefSchema, {
    system: value.system,
    resourceType: value.resourceType,
    resourceId: value.resourceId,
    ...(value.facet === undefined ? {} : { facet: value.facet }),
    ...(value.version === undefined ? {} : { version: value.version }),
  });
  return parsed.success ? eventExternalRefKey(parsed.data) : undefined;
}

function junctionDailyAggregateAliasRefShape(externalRef: ExternalRef): string {
  return stableStringify({
    facet: externalRef.facet ?? null,
    resourceType: externalRef.resourceType,
    system: externalRef.system,
    version: externalRef.version ?? null,
  });
}

function junctionDailyAggregateAliasOriginKey(
  origin: DeviceDataOrigin | undefined,
): string | null {
  if (!origin) {
    return null;
  }
  const { observedAtRaw: _observedAtRaw, ...stableOrigin } = origin;
  return stableStringify(stableOrigin);
}

function junctionDailyAggregateAliasHistoricalOriginMatches(
  historical: DeviceDataOrigin | undefined,
  current: DeviceDataOrigin,
): boolean {
  if (!historical) {
    return false;
  }
  if (junctionDailyAggregateAliasOriginKey(historical)
    === junctionDailyAggregateAliasOriginKey(current)) {
    return true;
  }
  if (historical.timeZoneOffsetMinutes !== undefined) {
    return false;
  }
  const {
    observedAtRaw: _historicalObservedAtRaw,
    timeZoneOffsetMinutes: _historicalOffset,
    ...stableHistorical
  } = historical;
  const {
    observedAtRaw: _currentObservedAtRaw,
    timeZoneOffsetMinutes: _currentOffset,
    ...stableCurrent
  } = current;
  return stableStringify(stableHistorical) === stableStringify(stableCurrent);
}

function junctionDailyAggregateProviderStateKey(record: EventRecord): string {
  const {
    dataOrigin: _dataOrigin,
    dayKey: _dayKey,
    externalRef: _externalRef,
    id: _id,
    lifecycle: _lifecycle,
    links: _links,
    note: _note,
    recordedAt: _recordedAt,
    source: _source,
    tags: _tags,
    ...providerState
  } = record;
  return stableStringify(providerState);
}

function isJunctionDailyAggregateAliasCandidate(entry: PreparedDeviceEventEntry): boolean {
  const externalRef = entry.record.externalRef;
  const legacyExternalRef = entry.legacyExternalRefs[0];
  return externalRef !== undefined
    && legacyExternalRef !== undefined
    && entry.legacyExternalRefs.length === 1
    && entry.record.kind === "observation"
    && entry.record.source === "device"
    && entry.record.dataOrigin?.aggregatorProvider === "junction"
    && entry.record.dataOrigin.normalizerVersion === "junction-normalizer.v1"
    && externalRef.system === "junction"
    && externalRef.version === undefined
    && legacyExternalRef.version === undefined
    && eventExternalRefKey(externalRef) !== eventExternalRefKey(legacyExternalRef)
    && junctionDailyAggregateAliasRefShape(externalRef)
      === junctionDailyAggregateAliasRefShape(legacyExternalRef)
    && entry.record.note === undefined
    && entry.record.tags === undefined
    && entry.record.links === undefined
    && entry.record.rawRefs === undefined
    && entry.record.evidence === undefined
    && entry.record.attachments === undefined;
}

function resolveStructuralJunctionDailyAggregateAliasOwnerSplit(
  entry: PreparedDeviceEventEntry,
  index: EventExternalRefIndex,
): JunctionDailyAggregateAliasOwnerSplit | null {
  const externalRef = entry.record.externalRef;
  const legacyExternalRef = entry.legacyExternalRefs[0];
  if (
    !externalRef
    || !legacyExternalRef
    || !isJunctionDailyAggregateAliasCandidate(entry)
  ) {
    return null;
  }
  const primaryRefKey = eventExternalRefKey(externalRef);
  const legacyRefKey = eventExternalRefKey(legacyExternalRef);
  const primaryOwnerIds = index.liveOwnerIdsByRefKey.get(primaryRefKey)
    ?? new Set<string>();
  const legacyOwnerIds = index.liveOwnerIdsByRefKey.get(legacyRefKey)
    ?? new Set<string>();
  if (primaryOwnerIds.size === 0 || legacyOwnerIds.size === 0) {
    return null;
  }

  const primaryOwner = index.latestByRefKey.get(primaryRefKey);
  const legacyOwner = index.latestByRefKey.get(legacyRefKey);
  if (!primaryOwner || !legacyOwner) {
    return null;
  }

  const primaryProviderRecord = primaryOwner.indexedRecord;
  const legacyProviderRecord = legacyOwner.indexedRecord;
  const primaryOrigin = primaryProviderRecord.dataOrigin;
  const legacyOrigin = legacyProviderRecord.dataOrigin;
  const incomingOrigin = entry.record.dataOrigin;
  const observedAtRaw = incomingOrigin?.observedAtRaw;
  const observedAtRawPrefix = `${entry.record.dayKey}:`;
  const resource = observedAtRaw?.startsWith(observedAtRawPrefix)
    && observedAtRaw.endsWith(":daily")
    ? observedAtRaw.slice(observedAtRawPrefix.length, -":daily".length)
    : "";
  if (
    primaryProviderRecord.dayKey !== entry.record.dayKey
    || !isSameObservationFacet(primaryProviderRecord, entry.record)
    || !isSameObservationFacet(primaryProviderRecord, legacyProviderRecord)
    || junctionDailyAggregateAliasRefShape(primaryOwner.indexedExternalRef)
      !== junctionDailyAggregateAliasRefShape(externalRef)
    || junctionDailyAggregateAliasRefShape(legacyOwner.indexedExternalRef)
      !== junctionDailyAggregateAliasRefShape(legacyExternalRef)
    || !primaryOrigin
    || !legacyOrigin
    || !incomingOrigin
    || resource.length === 0
    || !deviceDataOriginSourceMatches(primaryOrigin, incomingOrigin)
    || !deviceDataOriginSourceMatches(legacyOrigin, incomingOrigin)
  ) {
    return null;
  }

  const distinctOwnerIds = new Set([...primaryOwnerIds, ...legacyOwnerIds]);
  if (distinctOwnerIds.size < 2) {
    return null;
  }
  if (
    primaryOwnerIds.size !== 1
    || legacyOwnerIds.size !== 1
    || distinctOwnerIds.size !== 2
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_OWNER_REFUSED",
      "Junction daily aggregate alias repair requires exactly one live owner per claimed reference.",
    );
  }
  if (
    !primaryOwnerIds.has(primaryOwner.record.id)
    || !legacyOwnerIds.has(legacyOwner.record.id)
    || primaryOwner.record.id === legacyOwner.record.id
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_OWNER_REFUSED",
      "Junction daily aggregate alias repair could not prove the two live reference owners.",
    );
  }

  return { legacyOwner, legacyRefKey, primaryOwner, primaryRefKey, resource };
}

function assertJunctionDailyAggregateAliasHistoryIsUncontaminated(
  entry: PreparedDeviceEventEntry,
  context: DeviceEventIdentityContext,
): void {
  const externalRef = entry.record.externalRef;
  const legacyExternalRef = entry.legacyExternalRefs[0];
  if (!externalRef || !legacyExternalRef) {
    return;
  }
  const primaryRefKey = eventExternalRefKey(externalRef);
  const legacyRefKey = eventExternalRefKey(legacyExternalRef);
  const ownerIds = new Set([
    ...(context.index.liveOwnerIdsByRefKey.get(primaryRefKey) ?? []),
    ...(context.index.liveOwnerIdsByRefKey.get(legacyRefKey) ?? []),
  ]);
  if (
    [...ownerIds].some((id) => context.index.aliasRepairContaminatedEventIds.has(id))
    || context.index.aliasRepairContaminatedRefKeys.has(primaryRefKey)
    || context.index.aliasRepairContaminatedRefKeys.has(legacyRefKey)
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_HISTORY_REFUSED",
      "Junction daily aggregate alias repair found a schema-rejected candidate revision.",
    );
  }
}

function parseJunctionDailyAggregateAliasEvidence(
  entry: PreparedDeviceEventEntry,
  context: DeviceEventAliasRepairContext,
): JunctionDailyAggregateAliasEvidence {
  const roles = context.evidenceRolesByPreparedRecordId.get(entry.record.id) ?? [];
  const part = roles.length === 1 ? context.evidenceByRole.get(roles[0]!) : undefined;
  const metadata = part?.metadata;
  if (
    !part
    || !isLooseRecordValue(metadata)
    || metadata.artifactClass !== "compact_provider_timeseries_aggregate"
    || metadata.provider !== "junction"
    || metadata.resourceCategory !== "timeseries_daily_aggregate"
    || metadata.retentionClass !== "provider_evidence"
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_EVIDENCE_REFUSED",
      "Junction daily aggregate alias repair requires one exact compact provider evidence role.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(part.content);
  } catch {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_EVIDENCE_REFUSED",
      "Junction daily aggregate alias repair evidence was not valid JSON.",
    );
  }
  if (!isLooseRecordValue(parsed)) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_EVIDENCE_REFUSED",
      "Junction daily aggregate alias repair evidence did not contain an object.",
    );
  }

  const legacyDayKeys = parsed.legacyDayKeys;
  const origin = entry.record.dataOrigin;
  if (
    parsed.schema !== "junction.timeseries_daily_aggregate.v1"
    || parsed.provider !== "junction"
    || typeof parsed.resource !== "string"
    || parsed.resource.length === 0
    || metadata.resource !== parsed.resource
    || typeof parsed.dayKey !== "string"
    || !/^\d{4}-\d{2}-\d{2}$/u.test(parsed.dayKey)
    || parsed.dayKey !== entry.record.dayKey
    || typeof parsed.sourceProviderSlug !== "string"
    || parsed.sourceProviderSlug.length === 0
    || typeof parsed.sampleCount !== "number"
    || !Number.isSafeInteger(parsed.sampleCount)
    || parsed.sampleCount <= 0
    || !Array.isArray(legacyDayKeys)
    || legacyDayKeys.length !== 1
    || typeof legacyDayKeys[0] !== "string"
    || !/^\d{4}-\d{2}-\d{2}$/u.test(legacyDayKeys[0])
    || legacyDayKeys[0] === parsed.dayKey
    || (parsed.sourceType !== undefined && typeof parsed.sourceType !== "string")
    || (
      parsed.sourceInstanceId !== undefined
      && parsed.sourceInstanceId !== null
      && typeof parsed.sourceInstanceId !== "string"
    )
    || origin?.sourceProviderSlug !== parsed.sourceProviderSlug
    || (origin.sourceType ?? null) !== (parsed.sourceType ?? null)
    || (origin.sourceInstanceId ?? null) !== (parsed.sourceInstanceId ?? null)
    || origin.observedAtRaw !== `${parsed.dayKey}:${parsed.resource}:daily`
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_EVIDENCE_REFUSED",
      "Junction daily aggregate alias repair evidence did not prove one normalized primary and legacy day split.",
    );
  }

  return {
    dayKey: parsed.dayKey,
    legacyDayKey: legacyDayKeys[0],
    resource: parsed.resource,
  };
}

function readCompleteJunctionDailyAggregateAliasHistory(
  index: EventExternalRefIndex,
  eventId: string,
): readonly EventSpineEntry<EventRecord>[] {
  const history = index.aliasRepairHistoryById.get(eventId) ?? [];
  const maxRevision = index.maxRevisionById.get(eventId) ?? 0;
  const revisions = index.revisionsById.get(eventId);
  if (
    maxRevision < 1
    || maxRevision > MAX_JUNCTION_DAILY_ALIAS_REPAIR_REVISIONS
    || !revisions
    || revisions.size !== maxRevision
    || history.length !== maxRevision
    || history.some((entry, historyIndex) =>
      eventSpineRevision(entry.record) !== historyIndex + 1
    )
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_HISTORY_REFUSED",
      "Junction daily aggregate alias repair requires a complete bounded event history.",
    );
  }
  return history;
}

function junctionDailyAggregateAliasPersistedOriginsMatch(
  left: DeviceDataOrigin | undefined,
  right: DeviceDataOrigin | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  return junctionDailyAggregateAliasHistoricalOriginMatches(left, right)
    || junctionDailyAggregateAliasHistoricalOriginMatches(right, left);
}

function junctionDailyAggregateAliasInitialRecordMatches(
  record: EventRecord | undefined,
  input: {
    expectedDayKey: string;
    expectedExternalRef: ExternalRef;
    expectedObservedAtRaw: string;
  },
): record is EventRecord {
  return record !== undefined
    && record.source === "device"
    && !isDeletedEventSpineRecord(record)
    && record.dayKey === input.expectedDayKey
    && record.dataOrigin?.observedAtRaw === input.expectedObservedAtRaw
    && record.externalRef !== undefined
    && eventExternalRefKey(record.externalRef)
      === eventExternalRefKey(input.expectedExternalRef)
    && junctionDailyAggregateAliasRefShape(record.externalRef)
      === junctionDailyAggregateAliasRefShape(input.expectedExternalRef);
}

function analyzeJunctionDailyAggregateAliasHistoryEvolution(input: {
  allowProviderEvolution: boolean;
  expectedDayKey: string;
  expectedExternalRef: ExternalRef;
  expectedOrigin: DeviceDataOrigin;
  expectedObservedAtRaw: string;
  history: readonly EventSpineEntry<EventRecord>[];
  initialProviderStateKey: string;
  initialRecord: EventRecord;
}): JunctionDailyAggregateAliasOverlay {
  const expectedRefKey = eventExternalRefKey(input.expectedExternalRef);
  let providerStateKey = input.initialProviderStateKey;
  let memberCarrierStateKey: string | undefined;
  for (const { record } of input.history) {
    const recordProviderStateKey = junctionDailyAggregateProviderStateKey(record);
    const providerRecord = record.source === "device";
    const manualMatchesProvider = recordProviderStateKey === providerStateKey;
    const manualMatchesCarrier = memberCarrierStateKey !== undefined
      && recordProviderStateKey === memberCarrierStateKey;
    if (
      isDeletedEventSpineRecord(record)
      || (record.source !== "device" && record.source !== "manual")
      || record.dayKey !== input.expectedDayKey
      || !isSameObservationFacet(input.initialRecord, record)
      || (
        providerRecord
        && (
          !record.externalRef
          || !record.dataOrigin
        )
      )
      || (
        record.externalRef !== undefined
        && (
          eventExternalRefKey(record.externalRef) !== expectedRefKey
          || junctionDailyAggregateAliasRefShape(record.externalRef)
            !== junctionDailyAggregateAliasRefShape(input.expectedExternalRef)
        )
      )
      || (
        record.dataOrigin !== undefined
        && (
          record.dataOrigin.observedAtRaw !== input.expectedObservedAtRaw
          || !junctionDailyAggregateAliasHistoricalOriginMatches(
            record.dataOrigin,
            input.expectedOrigin,
          )
        )
      )
      || (
        providerRecord
          ? !input.allowProviderEvolution
            && recordProviderStateKey !== input.initialProviderStateKey
          : !manualMatchesProvider && !manualMatchesCarrier
      )
    ) {
      throw new VaultError(
        "EVENT_ALIAS_REPAIR_HISTORY_REFUSED",
        "Junction daily aggregate alias repair found unsupported or divergent historical state.",
      );
    }
    if (providerRecord) {
      providerStateKey = recordProviderStateKey;
    } else if (manualMatchesProvider) {
      memberCarrierStateKey = recordProviderStateKey;
    }
  }

  const latest = input.history.at(-1)?.record;
  if (!latest) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_HISTORY_REFUSED",
      "Junction daily aggregate alias repair requires a complete bounded event history.",
    );
  }
  const links = [...(latest.links ?? [])];
  const tags = [...(latest.tags ?? [])];
  return {
    links,
    memberAuthored: latest.source === "manual"
      || latest.note !== undefined
      || tags.length > 0
      || links.length > 0,
    ...(latest.note ? { note: latest.note } : {}),
    tags,
  };
}

function resolveJunctionDailyAggregateAliasOwnerSplit(
  entry: PreparedDeviceEventEntry,
  index: EventExternalRefIndex,
): JunctionDailyAggregateAliasHistoryProof | null {
  const ownerSplit = resolveStructuralJunctionDailyAggregateAliasOwnerSplit(
    entry,
    index,
  );
  const externalRef = entry.record.externalRef;
  const legacyExternalRef = entry.legacyExternalRefs[0];
  if (!ownerSplit || !externalRef || !legacyExternalRef || !entry.record.dataOrigin) {
    return null;
  }

  const primaryInitial = index.aliasRepairHistoryById.get(
    ownerSplit.primaryOwner.record.id,
  )?.[0]?.record;
  const legacyInitial = index.aliasRepairHistoryById.get(
    ownerSplit.legacyOwner.record.id,
  )?.[0]?.record;
  const legacyDayKey = ownerSplit.legacyOwner.indexedRecord.dayKey;
  // Divergent initial baselines are ordinary adjacent-day owners. Once the
  // baselines match, every later revision must satisfy the bounded evolution
  // rules before this pair can reserve or mutate either identity.
  if (
    !junctionDailyAggregateAliasInitialRecordMatches(primaryInitial, {
      expectedDayKey: entry.record.dayKey,
      expectedExternalRef: externalRef,
      expectedObservedAtRaw: `${entry.record.dayKey}:${ownerSplit.resource}:daily`,
    })
    || !junctionDailyAggregateAliasInitialRecordMatches(legacyInitial, {
      expectedDayKey: legacyDayKey,
      expectedExternalRef: legacyExternalRef,
      expectedObservedAtRaw: `${legacyDayKey}:${ownerSplit.resource}:daily`,
    })
    || !isSameObservationFacet(primaryInitial, legacyInitial)
    || junctionDailyAggregateProviderStateKey(primaryInitial)
      !== junctionDailyAggregateProviderStateKey(legacyInitial)
    || !junctionDailyAggregateAliasPersistedOriginsMatch(
      primaryInitial.dataOrigin,
      legacyInitial.dataOrigin,
    )
  ) {
    return null;
  }

  const primaryHistory = readCompleteJunctionDailyAggregateAliasHistory(
    index,
    ownerSplit.primaryOwner.record.id,
  );
  const legacyHistory = readCompleteJunctionDailyAggregateAliasHistory(
    index,
    ownerSplit.legacyOwner.record.id,
  );

  const primaryOverlay = analyzeJunctionDailyAggregateAliasHistoryEvolution({
    allowProviderEvolution: true,
    expectedDayKey: entry.record.dayKey,
    expectedExternalRef: externalRef,
    expectedOrigin: entry.record.dataOrigin,
    expectedObservedAtRaw: `${entry.record.dayKey}:${ownerSplit.resource}:daily`,
    history: primaryHistory,
    initialProviderStateKey: junctionDailyAggregateProviderStateKey(primaryInitial),
    initialRecord: primaryInitial,
  });
  const legacyOverlay = analyzeJunctionDailyAggregateAliasHistoryEvolution({
    allowProviderEvolution: false,
    expectedDayKey: legacyDayKey,
    expectedExternalRef: legacyExternalRef,
    expectedOrigin: entry.record.dataOrigin,
    expectedObservedAtRaw: `${legacyDayKey}:${ownerSplit.resource}:daily`,
    history: legacyHistory,
    initialProviderStateKey: junctionDailyAggregateProviderStateKey(legacyInitial),
    initialRecord: legacyInitial,
  });
  return { ...ownerSplit, legacyOverlay, primaryOverlay };
}

function hasJunctionDailyAggregateAliasSplit(
  entry: PreparedDeviceEventEntry,
  context: DeviceEventIdentityContext,
): boolean {
  return resolveJunctionDailyAggregateAliasOwnerSplit(entry, context.index) !== null;
}

function mergeJunctionDailyAggregateAliasOverlays(
  primary: JunctionDailyAggregateAliasOverlay,
  legacy: JunctionDailyAggregateAliasOverlay,
): JunctionDailyAggregateAliasOverlay {
  if (primary.note && legacy.note && primary.note !== legacy.note) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_OVERLAY_REFUSED",
      "Junction daily aggregate alias repair found conflicting member notes.",
    );
  }
  const linksByKey = new Map<string, NonNullable<EventRecord["links"]>[number]>();
  for (const link of [...primary.links, ...legacy.links]) {
    linksByKey.set(stableStringify(link), link);
  }
  return {
    links: [...linksByKey.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, link]) => link),
    memberAuthored: primary.memberAuthored || legacy.memberAuthored,
    ...(primary.note || legacy.note ? { note: primary.note ?? legacy.note } : {}),
    tags: [...new Set([...primary.tags, ...legacy.tags])].sort(),
  };
}

function buildJunctionDailyAggregateAliasRepairPlan(input: {
  aliasRepairContext?: DeviceEventAliasRepairContext;
  context: DeviceEventIdentityContext;
  entry: PreparedDeviceEventEntry;
}): JunctionDailyAggregateAliasRepairPlan | null {
  const { aliasRepairContext, context, entry } = input;
  const externalRef = entry.record.externalRef;
  const legacyExternalRef = entry.legacyExternalRefs[0];
  const ownerSplit = resolveJunctionDailyAggregateAliasOwnerSplit(
    entry,
    context.index,
  );
  if (
    !aliasRepairContext
    || !externalRef
    || !legacyExternalRef
    || !ownerSplit
  ) {
    return null;
  }
  assertJunctionDailyAggregateAliasHistoryIsUncontaminated(entry, context);

  const {
    legacyOverlay,
    legacyOwner,
    legacyRefKey,
    primaryOverlay,
    primaryOwner,
    primaryRefKey,
  } = ownerSplit;

  const evidence = parseJunctionDailyAggregateAliasEvidence(entry, aliasRepairContext);
  if (
    primaryOwner.record.dayKey !== evidence.dayKey
    || legacyOwner.record.dayKey !== evidence.legacyDayKey
    || ownerSplit.resource !== evidence.resource
  ) {
    throw new VaultError(
      "EVENT_ALIAS_REPAIR_HISTORY_REFUSED",
      "Junction daily aggregate alias repair owner days did not match the normalized evidence.",
    );
  }

  const overlay = mergeJunctionDailyAggregateAliasOverlays(primaryOverlay, legacyOverlay);
  const primaryRevision = (context.index.maxRevisionById.get(primaryOwner.record.id) ?? 0) + 1;
  const legacyRevision = (context.index.maxRevisionById.get(legacyOwner.record.id) ?? 0) + 1;
  const providerSurvivor: EventRecord = {
    ...entry.record,
    id: primaryOwner.record.id,
    lifecycle: buildEventSpineLifecycle(primaryRevision),
  };
  const loserTombstone: EventRecord = {
    ...entry.record,
    id: legacyOwner.record.id,
    lifecycle: buildEventSpineLifecycle(legacyRevision, "deleted"),
  };
  const overlaySurvivor: EventRecord | undefined = overlay.memberAuthored
    ? {
        ...providerSurvivor,
        source: "manual",
        ...(overlay.note ? { note: overlay.note } : {}),
        ...(overlay.tags.length > 0 ? { tags: overlay.tags } : {}),
        ...(overlay.links.length > 0 ? { links: overlay.links } : {}),
        lifecycle: buildEventSpineLifecycle(primaryRevision + 1),
      }
    : undefined;

  return {
    legacyRefKey,
    loserPath: legacyOwner.relativePath || toEventLedgerFile(legacyOwner.record.occurredAt),
    loserTombstone,
    ...(overlaySurvivor ? { overlaySurvivor } : {}),
    primaryExternalRef: externalRef,
    primaryRefKey,
    providerSurvivor,
    survivorPath: entry.relativePath,
  };
}

function applyJunctionDailyAggregateAliasRepairToIndex(
  plan: JunctionDailyAggregateAliasRepairPlan,
  index: DeviceEventReconciliationIndex,
): void {
  const survivor = plan.overlaySurvivor ?? plan.providerSurvivor;
  index.latestByRefKey.set(plan.primaryRefKey, {
    indexedExternalRef: plan.primaryExternalRef,
    indexedRecord: plan.providerSurvivor,
    relativePath: plan.survivorPath,
    record: survivor,
  });
  index.latestByRefKey.delete(plan.legacyRefKey);
  index.latestById.set(survivor.id, survivor);
  index.latestById.set(plan.loserTombstone.id, plan.loserTombstone);

  for (const record of [
    plan.providerSurvivor,
    ...(plan.overlaySurvivor ? [plan.overlaySurvivor] : []),
    plan.loserTombstone,
  ]) {
    const revision = eventSpineRevision(record);
    index.maxRevisionById.set(record.id, revision);
    const revisions = new Set(index.revisionsById.get(record.id));
    index.revisionsById.set(record.id, revisions.add(revision));
  }
}

function whoopSleepTypeProviderBaselineRevision(
  index: EventExternalRefIndex,
  refKey: string,
  eventId: string,
  incoming: EventRecord,
): number | null {
  if (
    incoming.kind !== "sleep_session"
    || incoming.externalRef?.system !== "whoop"
    || incoming.externalRef.resourceType !== "sleep"
    || (incoming.sleepType !== "main_sleep" && incoming.sleepType !== "nap")
  ) {
    return null;
  }

  const ownersByFingerprint = index.deviceOwnerRevisionsByRefKeyAndFingerprint.get(refKey);
  const earliestRevisionFor = (record: EventRecord): number | null => {
    const revisions = ownersByFingerprint
      ?.get(deviceEventContentFingerprint(record))
      ?.get(eventId);
    // Exact device replays do not append revisions. Use the earliest match as
    // the provider baseline because later matching revisions may be supported
    // user edits that retained source=device.
    let baselineRevision: number | null = null;
    for (const revision of revisions ?? []) {
      baselineRevision = Math.min(baselineRevision ?? revision, revision);
    }
    return baselineRevision;
  };

  const typedBaselineRevision = earliestRevisionFor(incoming);
  if (typedBaselineRevision !== null) {
    return typedBaselineRevision;
  }

  // Before sleepType normalization shipped, the provider-authored row had the
  // same content without this field. Keep that one-time legacy fallback only
  // after complete typed history fails to match.
  const { sleepType: _sleepType, ...withoutSleepType } = incoming;
  return earliestRevisionFor(withoutSleepType);
}

function resolveDeviceEventIdentity(
  entry: PreparedDeviceEventEntry,
  context: DeviceEventIdentityContext<EventExternalRefIndex | DeviceEventReconciliationIndex>,
  options: { strict?: boolean } = {},
): ResolvedDeviceEventIdentity | null {
  const externalRef = entry.record.externalRef;
  if (!externalRef) {
    return null;
  }

  const { index, legacyReservations } = context;
  const refKey = eventExternalRefKey(externalRef);
  const reservedForLegacyClaim = legacyReservations.get(refKey);
  const primaryMatch = reservedForLegacyClaim && reservedForLegacyClaim.entry !== entry
    ? undefined
    : index.latestByRefKey.get(refKey);
  const explicitLegacyRefKeys = new Set(
    entry.legacyExternalRefs.map((legacyExternalRef) => eventExternalRefKey(legacyExternalRef)),
  );
  const legacyMatchedEntries = entry.legacyExternalRefs
    .map((legacyExternalRef) => ({
      legacyExternalRef,
      refKey: eventExternalRefKey(legacyExternalRef),
    }))
    .filter((match) =>
      claimsLegacyExternalRef(match.legacyExternalRef, externalRef, primaryMatch !== undefined)
    )
    .map(({ legacyExternalRef, refKey: legacyRefKey }) => {
      const reservation = legacyReservations.get(legacyRefKey);
      return {
        legacyExternalRef,
        refKey: legacyRefKey,
        indexedMatch: reservation?.entry === entry
          ? reservation.indexedMatch
          : index.latestByRefKey.get(legacyRefKey),
      };
    })
    .filter((match): match is {
      refKey: string;
      indexedMatch: IndexedEventExternalRefMatch;
      legacyExternalRef: ExternalRef;
    } => {
      if (!match.indexedMatch) {
        return false;
      }
      const reservation = legacyReservations.get(match.refKey);
      return (!reservation || reservation.entry === entry)
        && isCompatibleLegacyExternalRefMatch(match.indexedMatch, entry.record, match.legacyExternalRef);
    });
  const implicitReservedEntries = [...legacyReservations.entries()]
    .filter(([reservedRefKey, reservation]) =>
      reservation.entry === entry
      && reservedRefKey !== refKey
      && !explicitLegacyRefKeys.has(reservedRefKey)
    )
    .map(([reservedRefKey, reservation]) => ({
      refKey: reservedRefKey,
      indexedMatch: reservation.indexedMatch,
    }));
  // A window record handed to a session's first event (selectSleepWindowOwners)
  // only stands in for a new record; it never joins a record the event reaches.
  const isWindowHandoff = (match: { indexedMatch: IndexedEventExternalRefMatch }) =>
    isSupersededJunctionSleepWindowRef(match.indexedMatch.indexedExternalRef, externalRef);
  const directMatches = [
    ...(primaryMatch ? [{ refKey, indexedMatch: primaryMatch }] : []),
    ...legacyMatchedEntries,
    ...implicitReservedEntries.filter((match) => !isWindowHandoff(match)),
  ];
  const matchedEntries = directMatches.length > 0
    ? directMatches
    : implicitReservedEntries.filter(isWindowHandoff);
  const selectedPrimaryMatch = matchedEntries.find((match) => match.refKey === refKey);
  const latest = selectedPrimaryMatch?.indexedMatch.record ?? matchedEntries[0]?.indexedMatch.record;
  let associationSafe = true;

  for (const match of matchedEntries) {
    if (match.indexedMatch.record.kind !== entry.record.kind) {
      associationSafe = false;
      if (options.strict) {
        throw new VaultError(
          "EVENT_KIND_MISMATCH",
          `Event externalRef "${externalRef.system}/${externalRef.resourceType}/${externalRef.resourceId}` +
            `${externalRef.facet ? `#${externalRef.facet}` : ""}" already belongs to kind ` +
            `"${match.indexedMatch.record.kind}" and cannot be rewritten as "${entry.record.kind}"; nothing was imported.`,
        );
      }
    }
  }

  const matchedIds = new Set(matchedEntries.map((match) => match.indexedMatch.record.id));
  if (matchedIds.size > 1) {
    associationSafe = false;
    if (options.strict) {
      throw new VaultError(
        "EVENT_EXTERNAL_REF_ALIAS_CONFLICT",
        `Event externalRef "${externalRef.system}/${externalRef.resourceType}/${externalRef.resourceId}` +
          `${externalRef.facet ? `#${externalRef.facet}` : ""}" matched multiple live event IDs; ` +
          "ambiguous legacy cleanup must be repaired explicitly.",
      );
    }
  }

  return { associationSafe, latest, matchedEntries, refKey };
}

function findHistoricalDeviceEventContentOwners(
  entry: PreparedDeviceEventEntry,
  index: EventExternalRefIndex,
): Map<string, Set<number>> {
  let incomingContentFingerprint: string | undefined;
  const owners = new Map<string, Set<number>>();
  for (const externalRef of [entry.record.externalRef, ...entry.legacyExternalRefs]) {
    if (!externalRef) {
      continue;
    }
    const ownersByFingerprint =
      index.deviceOwnerRevisionsByRefKeyAndFingerprint.get(eventExternalRefKey(externalRef));
    if (!ownersByFingerprint) {
      continue;
    }
    incomingContentFingerprint ??= deviceEventContentFingerprint(entry.record);
    for (const [ownerId, revisions] of ownersByFingerprint.get(incomingContentFingerprint) ?? []) {
      const ownerRevisions = owners.get(ownerId) ?? new Set<number>();
      for (const revision of revisions) {
        ownerRevisions.add(revision);
      }
      owners.set(ownerId, ownerRevisions);
    }
  }
  return owners;
}

function mapCurrentDeviceEventOwners(
  entries: readonly PreparedDeviceEventEntry[],
  context: DeviceEventIdentityContext,
): CurrentDeviceEventOwners {
  const associationSafePreparedIds = new Set<string>();
  const canonicalIdByPreparedId = new Map<string, string>();
  const currentRecordByPreparedId = new Map<string, EventRecord>();
  const historicalContentOwnerRevisionsByPreparedId = new Map<
    string,
    ReadonlyMap<string, ReadonlySet<number>>
  >();
  const historicallyDeliveredPreparedIds = new Set<string>();
  const incomingNewerPreparedIds = new Set<string>();
  const physicallyExistingPreparedIds = new Set<string>();
  let allExist = true;
  for (const entry of entries) {
    if (context.index.latestById.has(entry.record.id)) {
      physicallyExistingPreparedIds.add(entry.record.id);
    }
    const historicalContentOwnerRevisions = findHistoricalDeviceEventContentOwners(entry, context.index);
    if (historicalContentOwnerRevisions.size > 0) {
      historicalContentOwnerRevisionsByPreparedId.set(
        entry.record.id,
        new Map(historicalContentOwnerRevisions),
      );
    }
    const resolved = resolveDeviceEventIdentity(entry, context);
    if (!resolved) {
      const current = context.index.latestById.get(entry.record.id);
      canonicalIdByPreparedId.set(entry.record.id, entry.record.id);
      allExist = current !== undefined && allExist;
      if (!current) {
        associationSafePreparedIds.add(entry.record.id);
      } else {
        currentRecordByPreparedId.set(entry.record.id, current);
        if (
          !isDeletedEventSpineRecord(current)
          && deviceEventContentKey(current) === deviceEventContentKey(entry.record)
        ) {
          associationSafePreparedIds.add(entry.record.id);
        }
      }
      continue;
    }
    let current = resolved.latest;
    if (!current) {
      const historicalOwners = [...historicalContentOwnerRevisions.keys()]
        .map((ownerId) => context.index.latestById.get(ownerId))
        .filter((record): record is EventRecord => record !== undefined);
      if (historicalOwners.length === 1) {
        [current] = historicalOwners;
        historicallyDeliveredPreparedIds.add(entry.record.id);
      } else if (historicalOwners.length > 1) {
        canonicalIdByPreparedId.set(entry.record.id, entry.record.id);
        historicallyDeliveredPreparedIds.add(entry.record.id);
        allExist = false;
        continue;
      }
    }
    canonicalIdByPreparedId.set(entry.record.id, current?.id ?? entry.record.id);
    allExist = current !== undefined && allExist;
    if (!current) {
      if (resolved.associationSafe) {
        associationSafePreparedIds.add(entry.record.id);
      }
      continue;
    }
    currentRecordByPreparedId.set(entry.record.id, current);
    const incomingContentKey = deviceEventContentKey(entry.record);
    const wasPreviouslyDelivered = historicalContentOwnerRevisions.size > 0;
    const incomingExternalRef = entry.record.externalRef;
    const sourceVersionComparisons = incomingExternalRef === undefined
      ? []
      : resolved.matchedEntries.map(({ indexedMatch }) =>
          compareIncomingExternalRefVersion(
            indexedMatch.indexedExternalRef,
            incomingExternalRef,
          )
        ).filter((comparison): comparison is number => comparison !== null);
    const incomingHasEqualOrNewerComparableVersion = sourceVersionComparisons.some(
      (comparison) => comparison >= 0,
    );
    const incomingHasOnlyOlderComparableVersions = sourceVersionComparisons.length > 0
      && !incomingHasEqualOrNewerComparableVersion;
    if (sourceVersionComparisons.some((comparison) => comparison > 0)) {
      incomingNewerPreparedIds.add(entry.record.id);
    }
    if (
      wasPreviouslyDelivered
      && !incomingHasEqualOrNewerComparableVersion
      && deviceEventContentKey(current) !== incomingContentKey
    ) {
      historicallyDeliveredPreparedIds.add(entry.record.id);
    }
    if (
      resolved.associationSafe
      && !incomingHasOnlyOlderComparableVersions
      && !isDeletedEventSpineRecord(current)
      && deviceEventContentKey(current) === deviceEventContentKey(entry.record)
    ) {
      associationSafePreparedIds.add(entry.record.id);
    }
  }
  return {
    allExist,
    associationSafePreparedIds,
    canonicalIdByPreparedId,
    currentRecordByPreparedId,
    historicalContentOwnerRevisionsByPreparedId,
    historicallyDeliveredPreparedIds,
    incomingNewerPreparedIds,
    physicallyExistingPreparedIds,
  };
}

// A provider update and the member overlay above it are one ordered revision
// pair, regardless of whether the provider changed content or only its version.
function buildDeviceProviderRevisionEntries(input: {
  entry: PreparedDeviceEventEntry;
  externalRef: ExternalRef;
  latest: EventRecord;
  maxRevision: number;
  memberMatch?: IndexedEventExternalRefMatch;
  migratesIdentity: boolean;
  migratesTimestamp: boolean;
  indexedProviderRecord?: EventRecord;
}): {
  providerEntry: PreparedJsonlEntry<EventRecord>;
  memberEntry?: PreparedJsonlEntry<EventRecord>;
} {
  const { entry, externalRef, latest, memberMatch } = input;
  const revision = Math.max(eventSpineRevision(latest), input.maxRevision) + 1;
  const providerEntry = {
    relativePath: entry.relativePath,
    record: {
      ...entry.record,
      id: latest.id,
      lifecycle: buildEventSpineLifecycle(revision),
    },
  };
  if (!memberMatch) {
    return { providerEntry };
  }
  const migratesMemberOccurrence = input.migratesTimestamp
    && input.indexedProviderRecord !== undefined
    && latest.occurredAt === input.indexedProviderRecord.occurredAt
    && latest.dayKey === input.indexedProviderRecord.dayKey;
  const memberEntry = {
    relativePath: migratesMemberOccurrence
      ? entry.relativePath
      : memberMatch.relativePath || toEventLedgerFile(latest.occurredAt),
    record: revokeWorkout({
      ...latest,
      ...(migratesMemberOccurrence
        ? { occurredAt: entry.record.occurredAt, dayKey: entry.record.dayKey }
        : {}),
      ...(input.migratesTimestamp || input.migratesIdentity
        ? { externalRef, dataOrigin: entry.record.dataOrigin }
        : {}),
      lifecycle: buildEventSpineLifecycle(revision + 1),
    }),
  };
  return { providerEntry, memberEntry };
}

// Match provider revisions within the account. The first mainline external reference
// remains the canonical resource, even if later source metadata changes its spelling.
function junctionWorkoutGroup(record: EventRecord) {
  if (record.kind !== "activity_session" || record.externalRef?.system !== "junction" || !record.workout?.sourceWorkoutId) return;
  if (!record.workout.workoutAccountKey && !workoutAttestation(record) && !record.workout.deviceWorkoutRevoked) return;
  return JSON.stringify([record.workout.workoutAccountKey ?? record.dataOrigin?.sourceProviderSlug,record.workout.sourceWorkoutId]);
}

function indexWorkoutRevision(index: EventExternalRefIndex, record: EventRecord) {
  const group = junctionWorkoutGroup(record), ref = record.externalRef;
  if (group && ref && !index.junctionWorkoutRefs.has(group)) index.junctionWorkoutRefs.set(group,ref);
  if (record.kind === "activity_session" && (record.workout?.deviceWorkoutRevoked || isDeletedEventSpineRecord(record))) index.revokedWorkoutIds.add(record.id);
}

function canonicalWorkoutRevision(entry: PreparedDeviceEventEntry, index: EventExternalRefIndex, firstRefs: Map<string, ExternalRef>) {
  const record = entry.record, ref = record.externalRef, group = junctionWorkoutGroup(record);
  if (!group || !ref || record.kind !== "activity_session") return entry;

  // Adopt main's exact unscoped reference once. A different authenticated account keeps its own reference.
  const legacy = entry.legacyExternalRefs.find(alias => alias.system === ref.system && alias.resourceType === ref.resourceType &&
    alias.facet === ref.facet && /^workouts-[a-f0-9]{16}$/u.test(alias.resourceId));
  const owner = legacy && index.latestByRefKey.get(eventExternalRefKey(legacy))?.record;
  const original = owner?.kind === "activity_session" && owner.workout?.sourceWorkoutId === record.workout?.sourceWorkoutId &&
    !owner.workout?.workoutAccountKey ? legacy : undefined;
  const first = index.junctionWorkoutRefs.get(group) ?? firstRefs.get(group) ?? original ?? ref;
  firstRefs.set(group, first);
  if (first.resourceId === ref.resourceId && !legacy) return entry;
  return { ...entry, record: { ...record, externalRef: { ...ref, resourceId: first.resourceId } },
    legacyExternalRefs: entry.legacyExternalRefs.filter(alias => alias !== legacy) };
}

function applyWorkoutRevocations(entries: readonly PreparedDeviceEventEntry[], index: EventExternalRefIndex) {
  const firstRefs = new Map<string, ExternalRef>();
  const canonical = entries.map(entry => canonicalWorkoutRevision(entry,index,firstRefs));
  const revoked = new Set(canonical.flatMap(({record}) => record.kind === "activity_session" && record.workout?.deviceWorkoutRevoked &&
    record.externalRef ? [eventExternalRefKey(record.externalRef)] : []));
  return canonical.map(entry => {
    const { record } = entry, ref = record.externalRef;
    if (record.kind !== "activity_session" || !ref) return entry;
    const key = eventExternalRefKey(ref);
    const current = index.latestByRefKey.get(key);
    if (!revoked.has(key) && !(workoutAttestation(record) && current && index.revokedWorkoutIds.has(current.record.id))) return entry;
    if (current?.record.kind === "activity_session" && current.record.workout && current.record.externalRef &&
      (compareIncomingExternalRefVersion(current.record.externalRef,ref) ?? 1) <= 0) {
      return { ...entry, relativePath: current.relativePath, record: { ...revokeWorkout(current.record), id: record.id } };
    }
    return { ...entry, record: revokeWorkout(record) };
  });
}

function shouldRetainJunctionSparseRevision(
  indexedExternalRef: ExternalRef,
  externalRef: ExternalRef,
): boolean {
  if (
    !isJunctionSparseIntervalExternalRef(indexedExternalRef)
    || !isJunctionSparseIntervalExternalRef(externalRef)
    || (indexedExternalRef.version === undefined && externalRef.version === undefined)
  ) {
    return false;
  }
  const comparison = compareIncomingExternalRefVersion(indexedExternalRef, externalRef);
  if (comparison === null) {
    const incomingVersion = externalRef.version;
    const existingVersion = indexedExternalRef.version;
    const replacesUnorderedBaseline = incomingVersion !== undefined
      && isWritableIsoDateTime(incomingVersion)
      && (existingVersion === undefined || !isWritableIsoDateTime(existingVersion));
    if (!replacesUnorderedBaseline) {
      throw new VaultError(
        "EVENT_SOURCE_REVISION_UNORDERED",
        "Changed Junction sparse intervals require comparable explicit provider revisions; nothing was imported.",
      );
    }
  }
  if (comparison === 0) {
    throw new VaultError(
      "EVENT_SOURCE_REVISION_CONFLICT",
      "Junction sparse interval content conflicts at the same provider revision; nothing was imported.",
    );
  }
  return comparison !== null && comparison < 0;
}

// Legacy WHOOP workouts may have no origin. Compare their provider-owned fields before upgrading evidence.
function upgradesWhoopWorkoutEvidence(attested: EventRecord, unstamped: EventRecord) {
  if (!workoutAttestation(attested) || workoutAttestation(unstamped)) return false;
  const comparable = unstamped.dataOrigin ? withoutWorkoutAttestation(attested) : { ...attested, dataOrigin: undefined };
  return deviceEventContentKey(comparable) === deviceEventContentKey(unstamped);
}

function shouldRetainWhoopProviderRevision(input: {
  index: EventExternalRefIndex;
  refKey: string;
  latest: EventRecord;
  incoming: EventRecord;
  externalRef: ExternalRef;
  indexedExternalRef: ExternalRef;
  indexedRecord: EventRecord;
  matchedEntries: ResolvedDeviceEventIdentity["matchedEntries"];
}): boolean {
  const { index, refKey, latest, incoming, externalRef, indexedExternalRef, matchedEntries } = input;
  if (indexedExternalRef.system !== "whoop" || externalRef.system !== "whoop") {
    return false;
  }
  const comparison = compareIncomingExternalRefVersion(indexedExternalRef, externalRef);
  if (comparison !== null && comparison < 0) {
    return true;
  }
  if (comparison !== 0) {
    return false;
  }
  if (externalRef.resourceType === "workout" && incoming.kind === "activity_session") {
    const stored = input.indexedRecord;
    if (incoming.workout?.deviceWorkoutRevoked && deviceEventContentKey(revokeWorkout(stored)) === deviceEventContentKey(incoming)) return false;
    if (upgradesWhoopWorkoutEvidence(incoming, stored)) return false;
    if (upgradesWhoopWorkoutEvidence(stored, incoming)) return true;
  }
  // Recovery placement used to follow the cycle end. On an equal recovery revision
  // retain the stored placement if every provider-owned measurement field agrees.
  if (externalRef.resourceType === "recovery" && incoming.kind === "observation"
    && deviceEventContentKey({ ...input.indexedRecord, occurredAt: incoming.occurredAt, dayKey: incoming.dayKey })
      === deviceEventContentKey(incoming)) return true;
  const baselineRevision = whoopSleepTypeProviderBaselineRevision(index, refKey, latest.id, incoming);
  if (baselineRevision === null) {
    throw new VaultError(
      "EVENT_SOURCE_REVISION_CONFLICT",
      "WHOOP supplied conflicting content for source revision; nothing was imported.",
    );
  }
  // sleepType normalization cannot resurrect deletions or replace a newer
  // canonical/member revision. Unrelated snapshot resources may still commit.
  return isDeletedEventSpineRecord(latest)
    || eventSpineRevision(latest) !== baselineRevision
    || matchedEntries.some((match) =>
      hasHistoricalExternalRefUserAuthoredChanges(match.indexedMatch)
    );
}

interface DeviceProviderRevisionStage {
  entryIndex?: number;
  refKey: string;
  externalRef: ExternalRef;
  providerEntry: PreparedJsonlEntry<EventRecord>;
  memberEntry?: PreparedJsonlEntry<EventRecord>;
  indexedRelativePath?: string;
  matchedEntries?: ResolvedDeviceEventIdentity["matchedEntries"];
}

function planDeviceEventAliasRepairs(
  entries: readonly PreparedDeviceEventEntry[],
  context: DeviceEventIdentityContext,
  aliasRepairContext: DeviceEventAliasRepairContext | undefined,
): {
  aliasRepairByEntryIndex: Map<number, JunctionDailyAggregateAliasRepairPlan>;
  aliasRepairOwnerIds: Set<string>;
} {
  const aliasRepairByEntryIndex = new Map<number, JunctionDailyAggregateAliasRepairPlan>();
  for (const [entryIndex, entry] of entries.entries()) {
    const aliasRepair = buildJunctionDailyAggregateAliasRepairPlan({
      aliasRepairContext,
      context,
      entry,
    });
    if (aliasRepair) {
      aliasRepairByEntryIndex.set(entryIndex, aliasRepair);
    }
  }
  const aliasRepairOwnerIds = new Set<string>();
  for (const aliasRepair of aliasRepairByEntryIndex.values()) {
    for (const ownerId of [
      aliasRepair.providerSurvivor.id,
      aliasRepair.loserTombstone.id,
    ]) {
      if (aliasRepairOwnerIds.has(ownerId)) {
        throw new VaultError(
          "EVENT_ALIAS_REPAIR_OWNER_REFUSED",
          "Junction daily aggregate alias repair operations cannot share persisted owners.",
        );
      }
      aliasRepairOwnerIds.add(ownerId);
    }
  }
  return { aliasRepairByEntryIndex, aliasRepairOwnerIds };
}

function findCurrentAuthoritativeDeviceEventSet(
  externalRef: ExternalRef | undefined,
  authoritativeEventSets: readonly NormalizedDeviceAuthoritativeEventSet[],
): NormalizedDeviceAuthoritativeEventSet | undefined {
  return externalRef && authoritativeEventSets.find((set) =>
    externalRef.system === set.system
    && externalRef.resourceType === set.resourceType
    && externalRef.resourceId === set.resourceId
    && externalRef.facet !== undefined
    && set.currentFacets.has(externalRef.facet)
  );
}

function shouldRetainOlderAuthoritativeDeviceEvent(input: {
  authoritativeSet: NormalizedDeviceAuthoritativeEventSet | undefined;
  matchedEntries: ResolvedDeviceEventIdentity["matchedEntries"];
  refKey: string;
  latest: EventRecord;
  entry: PreparedDeviceEventEntry;
  externalRef: ExternalRef;
  matchesIndexedProviderContent: boolean;
  migratesJunctionStableProfileTimestamp: boolean;
}): boolean {
  const {
    authoritativeSet, matchedEntries, refKey, latest, entry, externalRef,
    matchesIndexedProviderContent, migratesJunctionStableProfileTimestamp,
  } = input;
  if (!authoritativeSet) {
    return false;
  }
  const sourceVersionComparison = compareIncomingExternalRefVersion(
    matchedEntries.find((match) => match.refKey === refKey)?.indexedMatch.indexedExternalRef
      ?? matchedEntries[0]?.indexedMatch.indexedExternalRef
      ?? latest.externalRef
      ?? externalRef,
    externalRef,
  );
  if (sourceVersionComparison !== null && sourceVersionComparison < 0) {
    return true;
  }
  if (
    sourceVersionComparison === 0
    && (
      isDeletedEventSpineRecord(latest)
      || deviceEventContentKey(latest) !== deviceEventContentKey(entry.record)
    )
    && !matchesIndexedProviderContent
    && !migratesJunctionStableProfileTimestamp
  ) {
    throw new VaultError(
      "EVENT_SOURCE_REVISION_CONFLICT",
      `Authoritative device event externalRef "${externalRef.system}/${externalRef.resourceType}/` +
        `${externalRef.resourceId}#${externalRef.facet}" has conflicting content for source revision ` +
        `"${authoritativeSet.version}"; nothing was imported.`,
    );
  }
  return false;
}

// A provider-owned retraction, unlike a member deletion, carries the set revision.
function isProviderOwnedDeviceRetraction(record: EventRecord): boolean {
  return isDeletedEventSpineRecord(record)
    && record.source === "device"
    && record.externalRef?.version !== undefined;
}

// Member deletion also preserves source/version. Newer explicit revisions may
// reuse the deleted ID only when the authoritative-set writer stamped it.
function canReassertDeviceRetraction(
  record: EventRecord,
  sourceVersionComparison: number | null,
): boolean {
  return isProviderOwnedDeviceRetraction(record)
    && (sourceVersionComparison === null || (
      sourceVersionComparison > 0
      && record.recordedAt === record.externalRef?.version
    ));
}

function retractMissingAuthoritativeDeviceFacets(
  index: DeviceEventReconciliationIndex,
  authoritativeEventSets: readonly NormalizedDeviceAuthoritativeEventSet[],
  stageProviderRevision: (input: DeviceProviderRevisionStage) => void,
): void {
  for (const set of authoritativeEventSets) {
    const ownsFacet = (facet: string): boolean => set.facetPrefixes.some((prefix) =>
      facet === prefix || facet.startsWith(`${prefix}-`)
    );
    for (const [refKey, latestMatch] of index.latestByRefKey.entries()) {
      const latest = latestMatch.record;
      const latestRef = latest.externalRef;
      if (
        !latestRef?.facet
        || latestRef.system !== set.system
        || latestRef.resourceType !== set.resourceType
        || latestRef.resourceId !== set.resourceId
        || !ownsFacet(latestRef.facet)
        || set.currentFacets.has(latestRef.facet)
        || isDeletedEventSpineRecord(latest)
      ) {
        continue;
      }
      const incomingRef: ExternalRef = { ...latestRef, version: set.version };
      const sourceVersionComparison = compareIncomingExternalRefVersion(
        latestMatch.indexedExternalRef,
        incomingRef,
      );
      if (sourceVersionComparison !== null && sourceVersionComparison < 0) {
        continue;
      }
      if (
        sourceVersionComparison === 0
        && isDeletedEventSpineRecord(latestMatch.indexedRecord)
      ) {
        continue;
      }
      if (sourceVersionComparison === 0) {
        throw new VaultError(
          "EVENT_SOURCE_REVISION_CONFLICT",
          `Authoritative device event externalRef "${set.system}/${set.resourceType}/` +
            `${set.resourceId}#${latestRef.facet}" has conflicting membership for source revision ` +
            `"${set.version}"; nothing was imported.`,
        );
      }
      const hasMemberEdit = hasHistoricalExternalRefUserAuthoredChanges(latestMatch);

      const revision = Math.max(
        eventSpineRevision(latest),
        index.maxRevisionById.get(latest.id) ?? 0,
      ) + 1;
      const tombstone: EventRecord = {
        ...latestMatch.indexedRecord,
        source: "device",
        recordedAt: set.version,
        externalRef: incomingRef,
        lifecycle: buildEventSpineLifecycle(revision, "deleted"),
      };
      const retainedMemberRevision = hasMemberEdit
        ? {
            ...latest,
            lifecycle: buildEventSpineLifecycle(revision + 1),
          }
        : null;
      const latestPath = latestMatch.relativePath || toEventLedgerFile(latest.occurredAt);

      stageProviderRevision({
        refKey,
        externalRef: incomingRef,
        providerEntry: { relativePath: latestPath, record: tombstone },
        memberEntry: retainedMemberRevision
          ? { relativePath: latestPath, record: retainedMemberRevision }
          : undefined,
        indexedRelativePath: latestPath,
      });
    }
  }
}

// Device-sync ingestion invariant 4: merge is idempotent on the record's own
// externalRef, so overlapping push/pull re-imports of the same provider record
// must not mint new events. Re-imports with identical content (ignoring
// per-import identity such as id, rawRefs, lifecycle, and recordedAt) are
// skipped; changed content normally appends an event-spine revision onto the
// existing event id instead of a new event. Callers may mark a capture's
// externalRef immutable when changed content must be rejected instead.
function reconcileDeviceEventEntriesByExternalRef(
  vaultRoot: string,
  entries: readonly PreparedDeviceEventEntry[],
  baseline: DeviceEventIdentityContext,
  authoritativeEventSets: readonly NormalizedDeviceAuthoritativeEventSet[] = [],
  aliasRepairContext?: DeviceEventAliasRepairContext,
): EventExternalRefReconciliation {
  assertCanonicalWriteLockScope(vaultRoot);
  const index = createDeviceEventReconciliationIndex(baseline.index);
  const context = { index, legacyReservations: baseline.legacyReservations };
  const appendEntries: PreparedJsonlEntry<EventRecord>[] = [];
  const appendRecordIdByPreparedRecordId = new Map<string, string>();
  const recordsByEntryIndex = new Map<number, EventRecord>();
  const forceAppendIds = new Set<string>();
  const retainedPreparedIds = new Set<string>();

  const retainRecord = (entryIndex: number, record: EventRecord, retainPreparedId = true) => {
    if (retainPreparedId) {
      retainedPreparedIds.add(entries[entryIndex]!.record.id);
    }
    recordsByEntryIndex.set(entryIndex, record);
  };

  // Keep the provider baseline and optional member overlay together in both
  // the in-memory index and the ordered append list.
  const stageProviderRevision = (input: DeviceProviderRevisionStage) => {
    const { refKey, externalRef, providerEntry, memberEntry } = input;
    const current = memberEntry?.record ?? providerEntry.record;
    forceAppendIds.add(providerEntry.record.id);
    index.latestByRefKey.set(refKey, memberEntry
      ? {
          indexedExternalRef: externalRef,
          indexedRecord: providerEntry.record,
          relativePath: memberEntry.relativePath,
          record: memberEntry.record,
        }
      : toIndexedExternalRefMatch(providerEntry.record, externalRef, input.indexedRelativePath));
    for (const { refKey: matchedRefKey, indexedMatch } of input.matchedEntries ?? []) {
      const currentMatch = index.latestByRefKey.get(matchedRefKey);
      if (
        matchedRefKey !== refKey
        && indexedMatch.record.id === providerEntry.record.id
        && currentMatch?.record.id === providerEntry.record.id
      ) {
        index.latestByRefKey.delete(matchedRefKey);
      }
    }
    index.maxRevisionById.set(providerEntry.record.id, eventSpineRevision(current));
    appendEntries.push(providerEntry);
    if (memberEntry) {
      appendEntries.push(memberEntry);
    }
    if (input.entryIndex !== undefined) {
      appendRecordIdByPreparedRecordId.set(
        entries[input.entryIndex]!.record.id,
        providerEntry.record.id,
      );
      recordsByEntryIndex.set(input.entryIndex, current);
    }
  };

  const { aliasRepairByEntryIndex, aliasRepairOwnerIds } = planDeviceEventAliasRepairs(
    entries,
    baseline,
    aliasRepairContext,
  );
  for (const [entryIndex, aliasRepair] of aliasRepairByEntryIndex) {
    const entry = entries[entryIndex]!;
    appendEntries.push(
      { relativePath: aliasRepair.survivorPath, record: aliasRepair.providerSurvivor },
      { relativePath: aliasRepair.loserPath, record: aliasRepair.loserTombstone },
    );
    if (aliasRepair.overlaySurvivor) {
      appendEntries.push({
        relativePath: aliasRepair.survivorPath,
        record: aliasRepair.overlaySurvivor,
      });
    }
    appendRecordIdByPreparedRecordId.set(
      entry.record.id,
      aliasRepair.providerSurvivor.id,
    );
    forceAppendIds.add(aliasRepair.providerSurvivor.id);
    forceAppendIds.add(aliasRepair.loserTombstone.id);
    recordsByEntryIndex.set(
      entryIndex,
      aliasRepair.overlaySurvivor ?? aliasRepair.providerSurvivor,
    );
    applyJunctionDailyAggregateAliasRepairToIndex(aliasRepair, index);
  }

  for (const [entryIndex, entry] of entries.entries()) {
    if (aliasRepairByEntryIndex.has(entryIndex)) {
      continue;
    }
    const externalRef = entry.record.externalRef;

    if (!externalRef) {
      const current = index.latestById.get(entry.record.id);
      if (
        current
        && !isDeletedEventSpineRecord(current)
        && deviceEventContentKey(current) === deviceEventContentKey(entry.record)
      ) {
        retainRecord(entryIndex, current);
        continue;
      }
      appendEntries.push(entry);
      appendRecordIdByPreparedRecordId.set(entry.record.id, entry.record.id);
      recordsByEntryIndex.set(entryIndex, entry.record);
      continue;
    }

    const resolved = resolveDeviceEventIdentity(entry, context, { strict: true });
    if (!resolved) {
      throw new VaultError(
        "EVENT_EXTERNAL_REF_ALIAS_CONFLICT",
        "Device event identity unexpectedly lost its externalRef during reconciliation.",
      );
    }
    if (resolved.latest && aliasRepairOwnerIds.has(resolved.latest.id)) {
      throw new VaultError(
        "EVENT_ALIAS_REPAIR_OWNER_REFUSED",
        "Junction daily aggregate alias repair operations cannot share persisted owners.",
      );
    }
    const { matchedEntries, refKey } = resolved;
    const latest = resolved.latest;
    const migratesJunctionNoIdProfileIdentity = isIncomingJunctionNoIdProfile(entry.record)
      && matchedEntries.some((match) => match.refKey !== refKey);

    if (!latest) {
      index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(entry.record, externalRef));
      appendEntries.push({ relativePath: entry.relativePath, record: entry.record });
      appendRecordIdByPreparedRecordId.set(entry.record.id, entry.record.id);
      recordsByEntryIndex.set(entryIndex, entry.record);
      continue;
    }

    const indexedProviderMatch = matchedEntries.find(
      (match) => match.indexedMatch.record.id === latest.id,
    )?.indexedMatch ?? matchedEntries[0]?.indexedMatch;
    const replaysJunctionNoIdProfileTimestamp = indexedProviderMatch !== undefined
      && isJunctionNoIdProfileEqualRevisionTimestampReplay(
        indexedProviderMatch.indexedRecord,
        entry.record,
      );
    if (replaysJunctionNoIdProfileTimestamp) {
      retainRecord(entryIndex, latest);
      continue;
    }
    const matchesIndexedProviderContent = indexedProviderMatch !== undefined
      && deviceEventContentKey(indexedProviderMatch.indexedRecord)
        === deviceEventContentKey(entry.record);
    const indexedSourceVersionComparison = indexedProviderMatch
      ? compareIncomingExternalRefVersion(
          indexedProviderMatch.indexedExternalRef,
          externalRef,
        )
      : null;
    const migratesJunctionStableProfileTimestamp = indexedProviderMatch !== undefined
      && isJunctionStableProfileCreatedAtTimestampMigration(
        indexedProviderMatch.indexedRecord,
        entry.record,
      );
    const retainsDeletedJunctionStableProfile = isMemberDeletedJunctionStableProfile(
      latest,
      entry.record,
    );
    if (
      isDeletedEventSpineRecord(latest)
      && (migratesJunctionStableProfileTimestamp || retainsDeletedJunctionStableProfile)
    ) {
      retainRecord(entryIndex, latest);
      continue;
    }

    const authoritativeSet = findCurrentAuthoritativeDeviceEventSet(
      externalRef,
      authoritativeEventSets,
    );
    if (shouldRetainOlderAuthoritativeDeviceEvent({
      authoritativeSet,
      matchedEntries,
      refKey,
      latest,
      entry,
      externalRef,
      matchesIndexedProviderContent,
      migratesJunctionStableProfileTimestamp,
    })) {
      recordsByEntryIndex.set(entryIndex, latest);
      continue;
    }

    // externalRef identity does not include kind. Event spines are kind-stable,
    // so device reconciliation must reject under-faceted provider refs instead
    // of rewriting an existing event id as a different event kind.
    if (latest.kind !== entry.record.kind) {
      throw new VaultError(
        "EVENT_KIND_MISMATCH",
        `Event externalRef "${externalRef.system}/${externalRef.resourceType}/${externalRef.resourceId}` +
          `${externalRef.facet ? `#${externalRef.facet}` : ""}" already belongs to kind ` +
          `"${latest.kind}" and cannot be rewritten as "${entry.record.kind}"; nothing was imported.`,
      );
    }

    // Source ordering precedes reassertion: stale revisions were retained and
    // conflicting equal revisions rejected above. Unversioned set members keep
    // serialized arrival order; newer revisions reuse the provider tombstone.
    const reassertsRetractedSetMember = Boolean(
      authoritativeSet
      && canReassertDeviceRetraction(latest, indexedSourceVersionComparison),
    );
    if (
      deviceEventContentKey(latest) === deviceEventContentKey(entry.record)
      && (indexedSourceVersionComparison === null || indexedSourceVersionComparison === 0)
      && !reassertsRetractedSetMember
    ) {
      retainRecord(entryIndex, latest);
      continue;
    }

    const historicalUserEditMatch = matchedEntries.find((match) =>
      hasHistoricalExternalRefUserAuthoredChanges(match.indexedMatch)
    );
    if (matchesIndexedProviderContent && !reassertsRetractedSetMember) {
      if (
        historicalUserEditMatch
        && indexedSourceVersionComparison !== null
        && indexedSourceVersionComparison > 0
      ) {
        stageProviderRevision({
          entryIndex,
          refKey,
          externalRef,
          ...buildDeviceProviderRevisionEntries({
            entry,
            externalRef,
            latest,
            maxRevision: index.maxRevisionById.get(latest.id) ?? 0,
            memberMatch: historicalUserEditMatch.indexedMatch,
            migratesIdentity: migratesJunctionNoIdProfileIdentity,
            migratesTimestamp: false,
          }),
          matchedEntries,
        });
        continue;
      }
      if (indexedSourceVersionComparison === null || indexedSourceVersionComparison === 0) {
        retainRecord(entryIndex, latest);
        continue;
      }
    }

    if (entry.externalRefUpdatePolicy === "immutable") {
      throw new VaultError(
        "EVENT_IMMUTABLE_EXTERNAL_REF_CONFLICT",
        "Immutable device event externalRef already exists with different content; nothing was imported.",
      );
    }

    if (
      indexedProviderMatch
      && (
        shouldRetainJunctionSparseRevision(indexedProviderMatch.indexedExternalRef, externalRef)
        || shouldRetainWhoopProviderRevision({
          index: baseline.index,
          refKey,
          latest,
          incoming: entry.record,
          externalRef,
          indexedExternalRef: indexedProviderMatch.indexedExternalRef,
          indexedRecord: indexedProviderMatch.indexedRecord,
          matchedEntries,
        })
      )
    ) {
      retainRecord(entryIndex, latest, eventSpineRevisionsAreComplete(index, latest.id));
      continue;
    }

    // Companion HealthKit sync versions are nonnegative monotonic integers.
    // Keep this comparison scoped to that closed source type: other providers
    // use timestamp-shaped versions whose ordering semantics are not universal.
    if (shouldKeepExistingJunctionCompanionHealthMetadata(latest, entry.record)) {
      retainRecord(entryIndex, latest, eventSpineRevisionsAreComplete(index, latest.id));
      continue;
    }

    const replaysProviderOwnedRetractionWithoutSetAuthority = Boolean(
      isProviderOwnedDeviceRetraction(latest)
      && externalRef.version === undefined
      && !authoritativeSet,
    );
    if (replaysProviderOwnedRetractionWithoutSetAuthority) {
      retainRecord(entryIndex, latest);
      continue;
    }

    if (isDeletedEventSpineRecord(latest) && !reassertsRetractedSetMember) {
      // A member-authored deletion tombstone (unversioned reference) stays
      // dead under authoritative replay: no append, no index change, so a
      // later empty-then-populated cadence cannot launder the deletion away.
      if (authoritativeSet && indexedSourceVersionComparison === null) {
        retainRecord(entryIndex, latest);
        continue;
      }
      index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(entry.record, externalRef));
      appendEntries.push(entry);
      appendRecordIdByPreparedRecordId.set(entry.record.id, entry.record.id);
      recordsByEntryIndex.set(entryIndex, entry.record);
      continue;
    }
    // A member declared current by this batch's authoritative set falls
    // through to the superseding append below, so the reassertion lands as
    // the next serialized event-spine revision over the retraction tombstone.

    if (shouldKeepExistingJunctionSleepStageSummaryObservation(latest, entry.record)) {
      retainRecord(entryIndex, latest, eventSpineRevisionsAreComplete(index, latest.id));
      continue;
    }

    stageProviderRevision({
      entryIndex,
      refKey,
      externalRef,
      ...buildDeviceProviderRevisionEntries({
        entry,
        externalRef,
        latest,
        maxRevision: index.maxRevisionById.get(latest.id) ?? 0,
        memberMatch: historicalUserEditMatch?.indexedMatch,
        migratesIdentity: migratesJunctionNoIdProfileIdentity,
        migratesTimestamp: migratesJunctionStableProfileTimestamp,
        indexedProviderRecord: indexedProviderMatch?.indexedRecord,
      }),
      matchedEntries,
    });
  }

  retractMissingAuthoritativeDeviceFacets(
    index,
    authoritativeEventSets,
    stageProviderRevision,
  );

  const records = entries.map((entry, entryIndex) => {
    const record = recordsByEntryIndex.get(entryIndex);
    if (!record) {
      throw new VaultError(
        "EVENT_EXTERNAL_REF_ALIAS_CONFLICT",
        `Device event reconciliation did not produce a result for "${entry.record.id}".`,
      );
    }
    return record;
  });

  return {
    appendEntries,
    appendRecordIdByPreparedRecordId,
    records,
    forceAppendIds,
    retainedPreparedIds,
  };
}

function isClinicalBookkeepingNote(record: EventRecord): boolean {
  return record.kind === "note" && (record.noteType === "clinical-document-receipt" || record.noteType === EVENT_IMPORT_RETRACTION_MARKER_NOTE_TYPE);
}

function isClinicalDocumentReceiptTransition(receipt: EventRecord, materialized: EventRecord): boolean {
  return !isDeletedEventSpineRecord(receipt) && !isDeletedEventSpineRecord(materialized)
    && receipt.kind === "note" && receipt.noteType === "clinical-document-receipt"
    && materialized.kind === "note"
    && (materialized.noteType === "fhir_document_reference" || materialized.noteType === "fhir_diagnostic_report");
}

function replaysEqualEventImportDecision(latest: EventRecord, incoming: EventRecord, allowsKindReplacement: boolean): boolean {
  if (isClinicalDocumentReceiptTransition(incoming, latest)) return true;
  if (isClinicalDocumentReceiptTransition(latest, incoming)) return false;
  const existingKey = allowsKindReplacement ? eventImportSourceSemanticContentKey(latest) : eventImportVersionedReplayContentKey(latest);
  const incomingKey = allowsKindReplacement ? eventImportSourceSemanticContentKey(incoming) : eventImportVersionedReplayContentKey(incoming);
  if (existingKey === incomingKey) return true;
  throw new VaultError("EVENT_SOURCE_REVISION_CONFLICT",
    "Event content conflicts at the same source revision; nothing was imported.");
}

// A retrieval revision records when the source was read. A later read with the
// active record's clinical content leaves that record as its revision.
function rereadsActiveEventImportContent(latest: EventRecord, incoming: EventRecord): boolean {
  if (isDeletedEventSpineRecord(latest)) return false;
  return clinicalReceiptContentKey(latest) === clinicalReceiptContentKey(incoming)
    || rereadsRetrievalDatedEpicSmokingObservationNote(latest, incoming);
}

// An older revision is stale. The same revision, or a later retrieval read,
// that still withdraws an already withdrawn source changes nothing.
function retractionChangesNothing(comparison: number, latest: EventRecord, retrievalRevision: true | undefined): boolean {
  return comparison < 0 || (isDeletedEventSpineRecord(latest) && (comparison === 0 || retrievalRevision === true));
}

function validateEventImportSourceOptions(decision: EventImportDecision): void {
  if (decision.action === "retract") {
    if (decision.retractFacetPrefixes && decision.externalRef.facet !== undefined) {
      throw new Error("Facet retraction authority requires a facet-free source parent.");
    }
    return;
  }
  if (decision.invalidateFacetPrefixes && (!decision.payload.externalRef || decision.payload.externalRef.facet !== undefined
    || !decision.payload.externalRef.version || !isWritableIsoDateTime(decision.payload.externalRef.version))) {
    throw new Error("Facet invalidation authority requires a versioned facet-free source parent.");
  }
  if (!decision.sourceParent) return;
  const ref = decision.payload.externalRef;
  if (!ref?.facet || decision.sourceParent.facet !== undefined
    || eventExternalRefKey({ ...ref, facet: undefined }) !== eventExternalRefKey(decision.sourceParent)
    || ref.version !== decision.sourceParent.version) {
    throw new Error("Derived event source parent must match its source identity and revision.");
  }
}

// Source-parent admission and facet withdrawal share the import's existing ledger index.
// They add no persisted index and perform no additional ledger reads.
function assertEventImportSourceParents(decisions: readonly PreparedEventImportDecision[], index: EventExternalRefIndex): void {
  const incomingParents = new Map<string, PreparedEventImportDecision[]>();
  for (const decision of decisions) {
    const ref = preparedEventImportDecisionExternalRef(decision);
    if (!ref || ref.facet !== undefined) continue;
    const key = eventExternalRefKey(ref);
    incomingParents.set(key, [...(incomingParents.get(key) ?? []), decision]);
  }
  for (const decision of decisions) {
    if (decision.action !== "upsert" || !decision.sourceParent) continue;
    const parent = decision.sourceParent;
    const key = eventExternalRefKey(parent);
    const latest = index.latestByRefKey.get(key);
    if (latest) assertEventImportParentRevision(parent, latest.indexedExternalRef, isDeletedEventSpineRecord(latest.record));
    for (const candidate of incomingParents.get(key) ?? []) {
      assertEventImportParentRevision(parent, preparedEventImportDecisionExternalRef(candidate)!, candidate.action === "retract");
    }
  }
}

function assertEventImportParentRevision(parent: ExternalRef, current: ExternalRef, deleted: boolean): void {
  const comparison = compareIncomingExternalRefVersion(current, parent);
  if (comparison === null || comparison < 0 || (comparison === 0 && deleted)) {
    throw new VaultError(deleted ? "EVENT_SOURCE_PARENT_WITHDRAWN" : "EVENT_SOURCE_PARENT_STALE",
      "The derived event source parent is withdrawn or has a newer canonical revision; nothing was imported.");
  }
}

function expandEventImportFacetRetractions(decisions: readonly PreparedEventImportDecision[], index: EventExternalRefIndex): PreparedEventImportDecision[] {
  const withdrawals = new Map<string, Extract<PreparedEventImportDecision, { action: "retract" }>[]>();
  for (const decision of decisions) {
    if (decision.action !== "retract" || !decision.retractFacetPrefixes) continue;
    const key = eventExternalRefKey(decision.externalRef);
    withdrawals.set(key, [...(withdrawals.get(key) ?? []), decision]);
  }
  if (withdrawals.size === 0) return [...decisions];
  const expanded = [...decisions];
  for (const match of index.latestByRefKey.values()) {
    const ref = match.indexedExternalRef;
    if (!ref.facet) continue;
    const candidates = withdrawals.get(eventExternalRefKey({ ...ref, facet: undefined })) ?? [];
    for (const withdrawal of candidates) {
      if (!withdrawal.retractFacetPrefixes?.some((prefix) => ref.facet === prefix || ref.facet?.startsWith(`${prefix}-`))) continue;
      expanded.push({ ...withdrawal, retractFacetPrefixes: undefined,
        externalRef: { ...withdrawal.externalRef, facet: ref.facet } });
    }
  }
  return expanded;
}

function invalidateOlderEventImportFacets(decisions: readonly PreparedEventImportDecision[], index: EventExternalRefIndex): PreparedJsonlEntry<EventRecord>[] {
  const scopes = new Map<string, Extract<PreparedEventImportDecision, { action: "upsert" }>>();
  for (const decision of decisions) {
    if (decision.action !== "upsert" || !decision.invalidateFacetPrefixes) continue;
    const ref = decision.entry.record.externalRef!;
    const key = eventExternalRefKey(ref);
    const latest = index.latestByRefKey.get(key);
    if (latest && !isDeletedEventSpineRecord(latest.record) && compareIncomingExternalRefVersion(latest.indexedExternalRef, ref) === 0) scopes.set(key, decision);
  }
  if (scopes.size === 0) return [];
  const entries: PreparedJsonlEntry<EventRecord>[] = [];
  for (const [key, match] of index.latestByRefKey) {
    const ref = match.indexedExternalRef;
    if (!ref.facet || isDeletedEventSpineRecord(match.record)) continue;
    const scope = scopes.get(eventExternalRefKey({ ...ref, facet: undefined }));
    if (!scope || !scope.invalidateFacetPrefixes?.some((prefix) => ref.facet === prefix || ref.facet?.startsWith(`${prefix}-`))) continue;
    const comparison = compareIncomingExternalRefVersion(ref, scope.entry.record.externalRef!);
    if (comparison === null) throw new VaultError("EVENT_SOURCE_REVISION_UNORDERED", "Derived source facets require comparable revisions; nothing was imported.");
    if (comparison <= 0) continue;
    const revision = Math.max(eventSpineRevision(match.record), index.maxRevisionById.get(match.record.id) ?? 0) + 1;
    // Keep the old child source revision: the new parent owns rejection of old
    // proposals, while an eligible same-content facet can materialize at its new revision.
    const record = { ...match.record, recordedAt: scope.entry.record.recordedAt, lifecycle: buildEventSpineLifecycle(revision, "deleted") };
    const relativePath = match.relativePath || toEventLedgerFile(record.occurredAt);
    index.latestByRefKey.set(key, toIndexedExternalRefMatch(record, ref, relativePath));
    index.maxRevisionById.set(record.id, revision);
    entries.push({ relativePath, record });
  }
  return entries;
}

// Public bulk import reconciles externalRef identity vault-wide, not per
// monthly shard: a re-import whose corrected occurredAt moves the row to a
// different month must still find and supersede the original event instead of
// minting a duplicate. This mirrors upsertEvent, which resolves an event id
// across every shard and writes the new revision into the shard for the new
// occurredAt, so an event spine may span shards and readers collapse it by id.
async function reconcileEventImportDecisionsByExternalRef(
  vaultRoot: string,
  decisions: readonly PreparedEventImportDecision[],
  signal?: AbortSignal | null,
): Promise<EventImportReconciliation> {
  assertCanonicalWriteLockScope(vaultRoot);

  const { relativePaths: shardPaths } = await listEventLedgerShardPathsInterruptible({
    signal,
    vaultRoot,
  });
  const index = await indexLatestEventsByExternalRef(vaultRoot, shardPaths, signal);

  for (const decision of decisions) {
    signal?.throwIfAborted();
    if (decision.action !== "upsert" || !decision.expectedLatest) {
      continue;
    }
    const externalRef = decision.entry.record.externalRef;
    const latestById = index.latestById.get(decision.expectedLatest.eventId);
    const latestByRef = externalRef
      ? index.latestByRefKey.get(eventExternalRefKey(externalRef))?.record
      : undefined;
    if (
      !latestById
      || latestById.id !== latestByRef?.id
      || eventSpineRevision(latestById) !== decision.expectedLatest.lifecycleRevision
    ) {
      throw new VaultError(
        "EVENT_EXPECTED_LATEST_MISMATCH",
        "An imported event changed after it was inspected; the whole batch was rejected without writes.",
      );
    }
  }

  const appendEntries: EventImportAppendEntry[] = [];
  const forceAppendIds = new Set<string>();
  const eventIds: string[] = [];
  const retractedEventIds: string[] = [];
  const eventShardPaths = new Set<string>();
  assertEventImportSourceParents(decisions, index);
  const orderedDecisions = orderEventImportDecisionsBySourceVersion(expandEventImportFacetRetractions(decisions, index));
  let createdCount = 0;
  let skippedExistingCount = 0;
  let supersededCount = 0;
  let retractedCount = 0;

  for (const decision of orderedDecisions) {
    signal?.throwIfAborted();
    if (decision.action === "retract") {
      const refKey = eventExternalRefKey(decision.externalRef);
      const latestMatch = index.latestByRefKey.get(refKey);
      const latest = latestMatch?.record;
      if (!latestMatch || !latest) {
        const marker: EventRecord = {
          ...decision.markerEntry.record,
          lifecycle: buildEventSpineLifecycle(1, "deleted"),
        };
        eventShardPaths.add(decision.markerEntry.relativePath);
        index.latestByRefKey.set(
          refKey,
          toIndexedExternalRefMatch(marker, decision.externalRef, decision.markerEntry.relativePath),
        );
        index.maxRevisionById.set(marker.id, 1);
        appendEntries.push({ relativePath: decision.markerEntry.relativePath, record: marker });
        retractedEventIds.push(marker.id);
        retractedCount += 1;
        continue;
      }

      const latestPath = latestMatch?.relativePath || toEventLedgerFile(latest.occurredAt);
      eventShardPaths.add(latestPath);
      const sourceVersionComparison = compareIncomingExternalRefVersion(
        latestMatch.indexedExternalRef,
        decision.externalRef,
      );
      if (sourceVersionComparison === null) {
        throw new VaultError(
          "EVENT_SOURCE_REVISION_UNORDERED",
          `Event externalRef "${decision.externalRef.system}/${decision.externalRef.resourceType}/` +
            `${decision.externalRef.resourceId}${decision.externalRef.facet ? `#${decision.externalRef.facet}` : ""}" ` +
            "cannot be retracted without comparable source revisions; nothing was imported.",
        );
      }
      if (retractionChangesNothing(sourceVersionComparison, latest, decision.retrievalRevision)) {
        skippedExistingCount += 1;
        continue;
      }
      if (sourceVersionComparison === 0) {
        throw new VaultError(
          "EVENT_SOURCE_REVISION_CONFLICT",
          `Event externalRef "${decision.externalRef.system}/${decision.externalRef.resourceType}/` +
            `${decision.externalRef.resourceId}${decision.externalRef.facet ? `#${decision.externalRef.facet}` : ""}" ` +
            `has conflicting content for source revision "${decision.externalRef.version}"; nothing was imported.`,
        );
      }

      const revision = Math.max(
        eventSpineRevision(latest),
        index.maxRevisionById.get(latest.id) ?? 0,
      ) + 1;
      const tombstone: EventRecord = {
        ...latest,
        recordedAt: decision.markerEntry.record.recordedAt,
        externalRef: decision.externalRef,
        ...(decision.evidence ? { evidence: decision.evidence } : {}),
        ...(latest.kind === "note" && latest.noteType === EVENT_IMPORT_RETRACTION_MARKER_NOTE_TYPE
          ? { note: decision.reason }
          : {}),
        lifecycle: buildEventSpineLifecycle(revision, "deleted"),
      };

      forceAppendIds.add(latest.id);
      index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(tombstone, decision.externalRef, latestPath));
      index.maxRevisionById.set(latest.id, revision);
      appendEntries.push({ relativePath: latestPath, record: tombstone, previous: latest });
      retractedEventIds.push(latest.id);
      retractedCount += 1;
      continue;
    }

    const entry = decision.entry;
    eventShardPaths.add(entry.relativePath);
    const externalRef = entry.record.externalRef;

    if (!externalRef) {
      appendEntries.push({ ...entry, previous: null });
      eventIds.push(entry.record.id);
      createdCount += 1;
      continue;
    }

    const refKey = eventExternalRefKey(externalRef);
    const latestMatch = index.latestByRefKey.get(refKey);
    const latest = latestMatch?.record;

    if (!latest) {
      index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(entry.record, externalRef, entry.relativePath));
      appendEntries.push({ ...entry, previous: null });
      eventIds.push(entry.record.id);
      createdCount += 1;
      continue;
    }

    const sourceVersionComparison = compareIncomingExternalRefVersion(
      latestMatch.indexedExternalRef,
      externalRef,
    );
    if (sourceVersionComparison !== null) {
      if (sourceVersionComparison < 0) {
        skippedExistingCount += 1;
        continue;
      }
      if (sourceVersionComparison === 0 && replaysEqualEventImportDecision(latest, entry.record, decision.allowsKindReplacement)) {
        skippedExistingCount += 1;
        continue;
      }
      // The incoming revision is newer here.
      if (decision.retrievalRevision && rereadsActiveEventImportContent(latest, entry.record)) {
        skippedExistingCount += 1;
        continue;
      }
    } else {
      // Preserve the legacy public-import contract for unversioned or
      // non-temporal sources: provenance changes remain content changes and a
      // kind mismatch remains invalid.
      if (latest.kind !== entry.record.kind) {
        throw new VaultError(
          "EVENT_KIND_MISMATCH",
          `Event externalRef "${externalRef.system}/${externalRef.resourceType}/${externalRef.resourceId}` +
            `${externalRef.facet ? `#${externalRef.facet}` : ""}" already belongs to kind ` +
            `"${latest.kind}" and cannot be rewritten as "${entry.record.kind}"; nothing was imported.`,
        );
      }
      if (eventImportContentKey(latest) === eventImportContentKey(entry.record)) {
        skippedExistingCount += 1;
        continue;
      }
    }

    if (latest.kind !== entry.record.kind && !decision.allowsKindReplacement) {
      throw new VaultError(
        "EVENT_KIND_MISMATCH",
        `Event externalRef "${externalRef.system}/${externalRef.resourceType}/${externalRef.resourceId}` +
          `${externalRef.facet ? `#${externalRef.facet}` : ""}" already belongs to kind ` +
          `"${latest.kind}" and cannot be rewritten as "${entry.record.kind}"; nothing was imported.`,
      );
    }

    if (isDeletedEventSpineRecord(latest)) {
      index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(entry.record, externalRef, entry.relativePath));
      appendEntries.push({ ...entry, previous: latest });
      eventIds.push(entry.record.id);
      createdCount += 1;
      continue;
    }

    if (latest.kind !== entry.record.kind) {
      const latestPath = latestMatch?.relativePath || toEventLedgerFile(latest.occurredAt);
      const revision = Math.max(
        eventSpineRevision(latest),
        index.maxRevisionById.get(latest.id) ?? 0,
      ) + 1;
      const tombstone: EventRecord = {
        ...latest,
        recordedAt: entry.record.recordedAt,
        externalRef,
        ...(entry.record.evidence ? { evidence: entry.record.evidence } : {}),
        lifecycle: buildEventSpineLifecycle(revision, "deleted"),
      };

      forceAppendIds.add(latest.id);
      index.maxRevisionById.set(latest.id, revision);
      index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(entry.record, externalRef, entry.relativePath));
      appendEntries.push({ relativePath: latestPath, record: tombstone }, { ...entry, previous: latest });
      eventShardPaths.add(latestPath);
      eventIds.push(entry.record.id);
      createdCount += 1;
      supersededCount += 1;
      continue;
    }

    const revision = Math.max(
      eventSpineRevision(latest),
      index.maxRevisionById.get(latest.id) ?? 0,
    ) + 1;
    const superseding: EventRecord = {
      ...entry.record,
      id: latest.id,
      lifecycle: buildEventSpineLifecycle(revision),
    };

    forceAppendIds.add(latest.id);
    index.latestByRefKey.set(refKey, toIndexedExternalRefMatch(superseding, externalRef, entry.relativePath));
    index.maxRevisionById.set(latest.id, revision);
    appendEntries.push({ relativePath: entry.relativePath, record: superseding, previous: latest });
    eventIds.push(superseding.id);
    supersededCount += 1;
  }

  for (const entry of invalidateOlderEventImportFacets(decisions, index)) {
    appendEntries.push({ ...entry, invalidatesFacet: true });
    forceAppendIds.add(entry.record.id);
    retractedEventIds.push(entry.record.id);
    eventShardPaths.add(entry.relativePath);
    retractedCount++;
  }

  return {
    appendEntries,
    forceAppendIds,
    createdCount,
    skippedExistingCount,
    supersededCount,
    retractedCount,
    eventIds,
    retractedEventIds,
    eventShardPaths: [...eventShardPaths].sort(),
  };
}

export interface DedupeDeviceEventsByExternalRefInput {
  vaultRoot: string;
  apply?: boolean;
}

export interface DedupeDeviceEventsByExternalRefResult {
  applied: boolean;
  scannedLiveDeviceEventCount: number;
  duplicateGroupCount: number;
  tombstonedEventCount: number;
  tombstonedByKind: Record<string, number>;
  skippedRevisedElsewhereCount: number;
  shardPaths: string[];
  auditPath: string | null;
}

const AUDIT_TARGET_ID_LIMIT = 50;

// One-time/maintenance cleanup for vaults that accumulated duplicate device
// events before importDeviceBatch merged idempotently on externalRef: group
// live device events by the same externalRef identity the importer uses, keep
// the spine-latest copy per group, and tombstone the rest (append-only spine
// deletes, same shape as deleteEvent). Dry-run by default.
export async function dedupeDeviceEventsByExternalRef({
  vaultRoot,
  apply = false,
}: DedupeDeviceEventsByExternalRefInput): Promise<DedupeDeviceEventsByExternalRefResult> {
  const shardPaths = await listEventLedgerShardPaths(vaultRoot);
  const deletedAt = new Date().toISOString();
  const groupedByShard = new Map<string, Map<string, EventSpineEntry<EventRecord>[]>>();
  // Highest revision per event id across ALL parsed rows in ALL shards,
  // including revisions without a device source or externalRef (e.g. a user
  // edit through upsertEvent that did not echo them). The device-filtered
  // grouping below cannot see those revisions, so any id with a higher
  // revision elsewhere is left untouched instead of risking a tombstone that
  // collides with or shadows the invisible revision.
  const maxRevisionById = new Map<string, number>();

  for (const relativePath of shardPaths) {
    const grouped = new Map<string, EventSpineEntry<EventRecord>[]>();

    for (const raw of await readEventLedgerShardRecords({ vaultRoot, relativePath })) {
      const parsed = safeParseContract(eventRecordSchema, raw);

      if (!parsed.success) {
        continue;
      }

      maxRevisionById.set(
        parsed.data.id,
        Math.max(maxRevisionById.get(parsed.data.id) ?? 0, eventSpineRevision(parsed.data)),
      );

      if (parsed.data.source !== "device" || !parsed.data.externalRef) {
        continue;
      }

      const refKey = eventExternalRefKey(parsed.data.externalRef);
      const group = grouped.get(refKey) ?? [];
      group.push({ relativePath, record: parsed.data });
      grouped.set(refKey, group);
    }

    if (grouped.size > 0) {
      groupedByShard.set(relativePath, grouped);
    }
  }

  const tombstonePayloadByShard = new Map<string, string>();
  const tombstonedEventIds: string[] = [];
  const tombstonedByKind: Record<string, number> = {};
  let scannedLiveDeviceEventCount = 0;
  let duplicateGroupCount = 0;
  let skippedRevisedElsewhereCount = 0;

  for (const grouped of groupedByShard.values()) {
    for (const group of grouped.values()) {
      const livePerId = collapseEventSpineEntries(group);
      scannedLiveDeviceEventCount += livePerId.length;

      if (livePerId.length <= 1) {
        continue;
      }

      const winner = selectLatestEventSpineEntry(livePerId);
      duplicateGroupCount += 1;

      for (const entry of livePerId) {
        if (entry.record.id === winner?.record.id) {
          continue;
        }

        if ((maxRevisionById.get(entry.record.id) ?? 0) > eventSpineRevision(entry.record)) {
          skippedRevisedElsewhereCount += 1;
          continue;
        }

        const tombstone = {
          ...entry.record,
          recordedAt: deletedAt,
          lifecycle: buildEventSpineLifecycle(eventSpineRevision(entry.record) + 1, "deleted"),
        };
        assertContractShape(
          eventRecordSchema,
          tombstone,
          "EVENT_CONTRACT_INVALID",
          "Deduped device event tombstone is invalid.",
        );
        tombstonePayloadByShard.set(
          entry.relativePath,
          `${tombstonePayloadByShard.get(entry.relativePath) ?? ""}${JSON.stringify(tombstone)}\n`,
        );
        tombstonedEventIds.push(entry.record.id);
        tombstonedByKind[entry.record.kind] = (tombstonedByKind[entry.record.kind] ?? 0) + 1;
      }
    }
  }

  const touchedShardPaths = [...tombstonePayloadByShard.keys()].sort();
  const truncationNote = tombstonedEventIds.length > AUDIT_TARGET_ID_LIMIT
    ? ` (first ${AUDIT_TARGET_ID_LIMIT} target ids listed)`
    : "";
  const summary =
    `Deduped device events by externalRef: tombstoned ${tombstonedEventIds.length} duplicate event(s) `
    + `across ${duplicateGroupCount} group(s), keeping the latest copy per group${truncationNote}.`;

  if (!apply || tombstonedEventIds.length === 0) {
    return {
      applied: false,
      scannedLiveDeviceEventCount,
      duplicateGroupCount,
      tombstonedEventCount: tombstonedEventIds.length,
      tombstonedByKind,
      skippedRevisedElsewhereCount,
      shardPaths: touchedShardPaths,
      auditPath: null,
    };
  }

  return runCanonicalWrite({
    vaultRoot,
    operationType: "device_event_dedupe",
    summary,
    occurredAt: deletedAt,
    mutate: async ({ batch }) => {
      for (const relativePath of touchedShardPaths) {
        const payload = tombstonePayloadByShard.get(relativePath);

        if (payload) {
          await batch.stageJsonlAppend(relativePath, payload);
        }
      }

      const audit = await emitAuditRecord({
        vaultRoot,
        batch,
        action: "event_delete",
        commandName: "core.dedupeDeviceEventsByExternalRef",
        summary,
        occurredAt: deletedAt,
        files: touchedShardPaths,
        targetIds: tombstonedEventIds.slice(0, AUDIT_TARGET_ID_LIMIT),
      });

      return {
        applied: true,
        scannedLiveDeviceEventCount,
        duplicateGroupCount,
        tombstonedEventCount: tombstonedEventIds.length,
        tombstonedByKind,
        skippedRevisedElsewhereCount,
        shardPaths: touchedShardPaths,
        auditPath: audit.relativePath,
      };
    },
  });
}

function mapPreparedDeviceEventsToCanonicalIds(
  preparedEntries: readonly PreparedJsonlEntry<EventRecord>[],
  reconciledRecords: readonly EventRecord[],
): ReadonlyMap<string, string> {
  if (preparedEntries.length !== reconciledRecords.length) {
    throw new VaultError(
      "INTEGRATION_INGEST_EVENT_MAPPING_MISSING",
      "Device event reconciliation did not return one canonical result per prepared event.",
    );
  }
  return new Map(
    preparedEntries.map((entry, index) => [
      entry.record.id,
      reconciledRecords[index]?.id ?? entry.record.id,
    ]),
  );
}

function buildIntegrationEventOutputs(
  preparedEntries: readonly PreparedJsonlEntry<EventRecord>[],
  canonicalIdByPreparedId: ReadonlyMap<string, string>,
  evidenceRolesByPreparedId: ReadonlyMap<string, readonly string[]>,
): IntegrationIngestEventOutput[] {
  const rolesByCanonicalId = new Map<string, Set<string>>();
  for (const entry of preparedEntries) {
    const canonicalId = canonicalIdByPreparedId.get(entry.record.id);
    if (!canonicalId) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_MISSING",
        `No canonical event id was recorded for prepared event "${entry.record.id}".`,
      );
    }
    const roles = rolesByCanonicalId.get(canonicalId) ?? new Set<string>();
    for (const role of evidenceRolesByPreparedId.get(entry.record.id) ?? []) {
      roles.add(role);
    }
    rolesByCanonicalId.set(canonicalId, roles);
  }
  return [...rolesByCanonicalId.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, roles]) => ({ id, roles: [...roles].sort() }));
}

function prepareDeviceSampleEntries(
  samples: readonly NormalizedDeviceSample[],
): PreparedJsonlEntry<SampleRecord>[] {
  return samples.map((sample) => {
    const record = finalizeSampleRecord({
      seed: sample.seed,
      recordId: sample.recordId,
    });

    return {
      record,
      relativePath: toMonthlyShardRelativePath(
        `${VAULT_LAYOUT.sampleLedgerDirectory}/${sample.seed.stream}`,
        record.recordedAt,
        "recordedAt",
      ),
    };
  });
}

function buildLegacyReceiptFingerprint(
  receipt: LooseRecord | undefined,
  provider: string,
): Array<{ role: string; fileName: string; mediaType: string; sha256: string }> {
  if (!receipt) {
    return [];
  }
  const receiptId = typeof receipt.id === "string" ? receipt.id.trim() : "";
  if (!receiptId) {
    throw new VaultError(
      "INTEGRATION_INGEST_RECEIPT_INVALID",
      "Device ingest receipt requires an id.",
    );
  }
  const content = normalizeInlineRawContent(receipt);
  return [{
    role: `wearable-raw-receipt:${receiptId}`,
    fileName: `${provider}-raw-ingest-receipt-${receiptId}.json`,
    mediaType: "application/json",
    sha256: createHash("sha256").update(content).digest("hex"),
  }];
}

function prepareDeviceBatchPlan({
  provider,
  accountId,
  importedAt = new Date(),
  defaultTimeZone: fallbackTimeZone,
  source = "device",
  events = [],
  samples = [],
  evidenceParts = [],
  authoritativeEventSets = [],
  ingestReceipt,
  provenance,
}: Omit<ImportDeviceBatchInput, "vaultRoot"> & {
  defaultTimeZone?: string;
}): DeviceBatchPlan {
  const normalizedInputs = normalizeDeviceBatchInputs({
    provider,
    accountId,
    importedAt,
    defaultTimeZone: fallbackTimeZone,
    source,
    events,
    samples,
    evidenceParts,
    authoritativeEventSets,
    ingestReceipt,
    provenance,
  });

  const effectiveOccurredAt = earliestTimestamp(
    [
      ...normalizedInputs.events.map(({ seed }) => seed.occurredAt),
      ...normalizedInputs.samples.map(({ seed }) => seed.recordedAt),
    ],
    normalizedInputs.importedAt,
  );
  const rawArtifactFingerprint = [
    ...normalizedInputs.evidenceParts.map((part) => ({
      role: part.role,
      fileName: part.fileName,
      mediaType: part.mediaType ?? null,
      sha256: part.sha256,
      ...(part.metadata === undefined ? {} : { metadata: part.metadata }),
    })),
    ...buildLegacyReceiptFingerprint(normalizedInputs.ingestReceipt, normalizedInputs.provider),
  ];
  const legacyRawArtifactFingerprint = [
    ...normalizedInputs.evidenceParts.map((part) => ({
      role: part.role,
      fileName: part.fileName,
      mediaType: part.mediaType ?? null,
      sha256: part.sha256,
    })),
    ...buildLegacyReceiptFingerprint(normalizedInputs.legacyIngestReceipt, normalizedInputs.provider),
  ];
  const compactedIngestReceipt = compactIntegrationIngestReceipt(normalizedInputs.ingestReceipt);
  const buildImportId = (fingerprint: readonly unknown[]) => deterministicContractId(
    ID_PREFIXES.transform,
    stableStringify({
      provider: normalizedInputs.provider,
      accountId: normalizedInputs.accountId ?? null,
      source: normalizedInputs.source,
      importedAt: normalizedInputs.importedAt,
      provenance: normalizedInputs.provenance,
      receipt: compactedIngestReceipt ?? null,
      eventIds: normalizedInputs.events.map(({ recordId }) => recordId),
      sampleIds: normalizedInputs.samples.map(({ recordId }) => recordId),
      ...(normalizedInputs.authoritativeEventSets.length === 0
        ? {}
        : {
            authoritativeEventSets: normalizedInputs.authoritativeEventSets.map((set) => ({
              system: set.system,
              resourceType: set.resourceType,
              resourceId: set.resourceId,
              version: set.version,
              facetPrefixes: set.facetPrefixes,
              currentFacets: [...set.currentFacets].sort(),
            })),
          }),
      evidenceParts: fingerprint,
    }),
  );
  const importId = buildImportId(rawArtifactFingerprint);
  const legacyImportId = buildImportId(legacyRawArtifactFingerprint);
  const preparedEvidenceParts = prepareDeviceEvidenceParts(normalizedInputs.evidenceParts);
  const eventPlan = prepareDeviceEventEntries(normalizedInputs.events, preparedEvidenceParts);
  const preparedSamples = prepareDeviceSampleEntries(normalizedInputs.samples);

  return {
    importId,
    legacyImportId,
    provider: normalizedInputs.provider,
    accountId: normalizedInputs.accountId,
    importedAt: normalizedInputs.importedAt,
    source: normalizedInputs.source,
    provenance: normalizedInputs.provenance,
    ingestReceipt: compactedIngestReceipt,
    effectiveOccurredAt,
    preparedEvents: eventPlan.entries,
    evidenceRolesByPreparedRecordId: eventPlan.evidenceRolesByPreparedRecordId,
    preparedSamples,
    preparedEvidenceParts,
    authoritativeEventSets: normalizedInputs.authoritativeEventSets,
  };
}

async function hashSourceFile(sourcePath: string): Promise<CommittedPayloadReceipt> {
  const hash = createHash("sha256");
  let byteLength = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(sourcePath);
    stream.on("data", (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += bytes.byteLength;
      hash.update(bytes);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { byteLength, sha256: hash.digest("hex") };
}

export async function recordInboxDocumentDefaultPromotion({
  vaultRoot,
  occurredAt = new Date(),
  ...rawCorrelation
}: RecordInboxDocumentDefaultPromotionInput): Promise<{ created: boolean }> {
  const correlation = await inspectInboxDocumentDefaultPromotion({
    vaultRoot,
    ...rawCorrelation,
  });
  if (!correlation) {
    return { created: false };
  }
  const targetIds = [
    correlation.captureId,
    correlation.attachmentId,
    correlation.documentId,
    correlation.eventId,
  ];

  return runCanonicalWrite({
    vaultRoot,
    operationType: "inbox_document_promotion_correlation",
    summary: "Record an inbox document promotion correlation.",
    occurredAt,
    mutate: async ({ batch }) => {
      await emitAuditRecord({
        vaultRoot,
        batch,
        action: "document_import",
        commandName: INBOX_DOCUMENT_DEFAULT_PROMOTION_AUDIT_COMMAND,
        summary: "Recorded an inbox document promotion correlation.",
        occurredAt,
        targetIds,
      });
      return { created: true };
    },
  });
}

export async function importDocument({
  vaultRoot,
  sourcePath,
  occurredAt = new Date(),
  title,
  note,
  source = "import",
  reuseExact = false,
}: ImportDocumentInput): Promise<ImportDocumentResult> {
  const vault = await loadVault({ vaultRoot });
  const sourceReceipt = await hashSourceFile(sourcePath);
  if (reuseExact) {
    const existing = await findExactDocumentImport({ vaultRoot, sourceReceipt });
    if (existing) {
      const verifiedSourceReceipt = await hashSourceFile(sourcePath);
      if (
        verifiedSourceReceipt.byteLength !== sourceReceipt.byteLength
        || verifiedSourceReceipt.sha256 !== sourceReceipt.sha256
      ) {
        throw new VaultError(
          "DOCUMENT_SOURCE_CHANGED",
          "Document source changed while exact reuse was being verified.",
        );
      }
      return existing;
    }
  }
  const documentId = generateRecordId(ID_PREFIXES.document);
  const eventId = generateRecordId(ID_PREFIXES.event);
  const preparedAttachments = prepareEventAttachments({
    ownerKind: "document",
    ownerId: documentId,
    occurredAt,
    attachments: [
      {
        role: "source_document",
        kind: "document",
        sourcePath,
        expectedSourceReceipt: sourceReceipt,
      },
    ],
  });
  const raw = preparedAttachments[0]!.raw;
  const pendingAttachmentState = buildPreparedAttachmentState(preparedAttachments);
  const eventSeed = buildNormalizedEventSeed({
    kind: "document",
    occurredAt,
    recordedAt: new Date(),
    timeZone: vault.metadata.timezone,
    source,
    title: String(title ?? raw.originalFileName).trim(),
    note,
    links: [{ type: "related_to", targetId: documentId }],
    rawRefs: pendingAttachmentState.rawRefs,
    fields: {
      documentId,
      mimeType: raw.mediaType,
    },
  });
  return runCanonicalWrite({
    vaultRoot,
    operationType: "document_import",
    summary: `Import document ${documentId}`,
    occurredAt,
    mutate: async ({ batch }) => {
      const stagedAttachments = await stagePreparedEventAttachmentsInBatch({
        batch,
        owner: {
          kind: "document",
          id: documentId,
        },
        importId: documentId,
        importKind: "document",
        importedAt: eventSeed.recordedAt,
        source: eventSeed.source ?? source ?? null,
        attachments: preparedAttachments,
        provenance: {
          eventId,
          lookupId: documentId,
          occurredAt: eventSeed.occurredAt,
          title: eventSeed.title ?? null,
          note: eventSeed.note ?? null,
        },
      });
      if (!stagedAttachments) {
        throw new VaultError("EVENT_ATTACHMENTS_MISSING", "Document import expected one staged attachment.");
      }
      const stagedSourceAttachment = stagedAttachments.attachments.find((attachment) =>
        attachment.role === "source_document"
      );
      if (!stagedSourceAttachment) {
        throw new VaultError(
          "EVENT_ATTACHMENTS_MISSING",
          "Document import expected one source attachment receipt.",
        );
      }
      const sourceTargetId = buildRawSourceReceiptTarget({
        byteLength: sourceReceipt.byteLength,
        sha256: stagedSourceAttachment.sha256,
      });
      const event = prepareStoredEventLedgerEntry(
        {
          ...eventSeed,
          rawRefs: stagedAttachments.rawRefs,
          fields: {
            ...eventSeed.fields,
            attachments: stagedAttachments.attachments,
          },
        },
        eventId,
      );
      const manifestPath = stagedAttachments.manifestPath;
      await stageJsonlRecord(batch, event.relativePath, event.record);
      const audit = await emitAuditRecord({
        vaultRoot,
        batch,
        action: "document_import",
        commandName: "core.importDocument",
        summary: `Imported document ${raw.originalFileName}.`,
        occurredAt,
        files: [raw.relativePath, manifestPath, event.relativePath],
        targetIds: [sourceTargetId, documentId, event.record.id],
      });

      return {
        created: true,
        documentId,
        raw,
        event: event.record,
        eventPath: event.relativePath,
        auditPath: audit.relativePath,
        manifestPath,
      };
    },
  });
}

function mealPhotoCaptureTime(photoPath: string | undefined, capturedAt: DateInput | undefined): string | undefined {
  return photoPath ? new Date(capturedAt ?? new Date()).toISOString() : undefined;
}

function assertMealName(name: string | undefined): void {
  // Unnamed raw attachment intake is reviewed later; named writes enforce policy.
  if (name !== undefined && mealNameViolation(name) !== null) {
    throw new VaultError("VAULT_INVALID_MEAL_NAME", MEAL_NAME_GUIDANCE);
  }
}

export async function addMeal({
  photoCapturedAt,
  uploadId,
  vaultRoot,
  mealId: requestedMealId,
  eventId: requestedEventId,
  occurredAt = new Date(),
  name,
  note,
  photoPath,
  audioPath,
  ingredients,
  nutrition,
  source = "manual",
  tags,
  externalRef,
}: AddMealInput): Promise<AddMealResult> {
  assertMealName(name);
  const vault = await loadVault({ vaultRoot });
  const normalizedNote = normalizeOptionalText(note) ?? undefined;
  const normalizedIngredients = normalizeUniqueTextList(ingredients, "ingredients");
  const normalizedNutrition = normalizeMealNutrition(nutrition, "nutrition");

  if (!photoPath && !audioPath && !normalizedNote && !normalizedIngredients && !normalizedNutrition) {
    throw new VaultError(
      "VAULT_MEAL_CONTENT_REQUIRED",
      "Meal imports require at least one of photoPath, audioPath, note, ingredients, or nutrition.",
    );
  }

  const mealId = normalizeOptionalContractId(requestedMealId, ID_PREFIXES.meal, "mealId") ??
    generateRecordId(ID_PREFIXES.meal);
  const eventId = normalizeOptionalContractId(requestedEventId, ID_PREFIXES.event, "eventId") ??
    generateRecordId(ID_PREFIXES.event);
  const eventLifecycle = requestedEventId
    ? await resolveExplicitEventLifecycle({
        eventId,
        kind: "meal",
        vaultRoot,
      })
    : undefined;
  const preparedAttachments = prepareEventAttachments({
    ownerKind: "meal",
    ownerId: mealId,
    occurredAt,
    attachments: [
      ...(photoPath
        ? [
            {
              role: "photo",
              kind: "photo" as const,
              sourcePath: photoPath,
            },
          ]
        : []),
      ...(audioPath
        ? [
            {
              role: "audio",
              kind: "audio" as const,
              sourcePath: audioPath,
            },
          ]
        : []),
    ],
  });
  const photo = preparedAttachments.find((attachment) => attachment.role === "photo")?.raw ?? null;
  const audio = preparedAttachments.find((attachment) => attachment.role === "audio")?.raw ?? null;
  const rawDirectory = resolveRawAssetDirectory({
    owner: {
      kind: "meal",
      id: mealId,
    },
    occurredAt,
  });
  const pendingAttachmentState = buildPreparedAttachmentState(preparedAttachments);
  const eventSeed = buildNormalizedEventSeed({
    kind: "meal",
    occurredAt,
    recordedAt: new Date(),
    timeZone: vault.metadata.timezone,
    source,
    title: normalizeOptionalText(name) ?? "Meal",
    note: normalizedNote,
    tags,
    externalRef,
    links: [{ type: "related_to", targetId: mealId }],
    rawRefs: pendingAttachmentState.rawRefs,
    fields: {
      mealId,
      uploadId,
      photoCapturedAt: mealPhotoCaptureTime(photoPath, photoCapturedAt),
      ingredients: normalizedIngredients,
      nutrition: normalizedNutrition,
    },
  });
  return runCanonicalWrite({
    vaultRoot,
    operationType: "meal_import",
    summary: `Import meal ${mealId}`,
    occurredAt,
    mutate: async ({ batch }) => {
      const stagedAttachments = await stagePreparedEventAttachmentsInBatch({
        batch,
        owner: {
          kind: "meal",
          id: mealId,
        },
        importId: mealId,
        importKind: "meal",
        importedAt: eventSeed.recordedAt,
        source: eventSeed.source ?? source ?? null,
        attachments: preparedAttachments,
        provenance: {
          eventId,
          lookupId: mealId,
          photoCapturedAt: eventSeed.fields?.photoCapturedAt ?? null,
          occurredAt: eventSeed.occurredAt,
          note: eventSeed.note ?? null,
        },
      });
      let rawRefs = eventSeed.rawRefs;
      let attachments: EventAttachment[] | undefined;

      if (stagedAttachments) {
        rawRefs = stagedAttachments.rawRefs;
        attachments = stagedAttachments.attachments;
      }
      const manifestPath = stagedAttachments
        ? stagedAttachments.manifestPath
        : await stageRawImportManifest({
            batch,
            importId: mealId,
            importKind: "meal",
            importedAt: eventSeed.recordedAt,
            owner: {
              kind: "meal",
              id: mealId,
            },
            rawDirectory,
            source: eventSeed.source ?? source ?? null,
            artifacts: [],
            provenance: {
              eventId,
              lookupId: mealId,
              occurredAt: eventSeed.occurredAt,
              note: eventSeed.note ?? null,
            },
          });
      if (!stagedAttachments) {
        rawRefs = [manifestPath];
      }
      const event = prepareStoredEventLedgerEntry(
        {
          ...eventSeed,
          rawRefs,
          fields: {
            ...eventSeed.fields,
            attachments,
          },
        },
        eventId,
        eventLifecycle,
      );
      await stageJsonlRecord(batch, event.relativePath, event.record);
      const touchedFiles = [photo?.relativePath, audio?.relativePath, manifestPath, event.relativePath].filter(
        (value): value is string => typeof value === "string",
      );
      const audit = await emitAuditRecord({
        vaultRoot,
        batch,
        action: "meal_add",
        commandName: "core.addMeal",
        summary: `Added meal ${mealId}.`,
        occurredAt,
        files: touchedFiles,
        targetIds: [mealId, event.record.id],
      });

      return {
        mealId,
        event: event.record,
        eventPath: event.relativePath,
        photo,
        audio,
        auditPath: audit.relativePath,
        manifestPath,
      };
    },
  });
}

async function prepareSampleImport({
  vaultRoot,
  stream,
  unit,
  samples,
  sourcePath,
  source = "import",
  quality = "raw",
}: ImportSamplesInput): Promise<PreparedSampleImport> {
  const vault = await loadVault({ vaultRoot });

  if (!SAMPLE_STREAM_SET.has(stream as SampleStream)) {
    throw new VaultError(
      "VAULT_UNSUPPORTED_SAMPLE_STREAM",
      `Unsupported baseline sample stream "${stream}".`,
      {
        stream,
      },
    );
  }

  if (!Array.isArray(samples) || samples.length === 0) {
    throw new VaultError("VAULT_INVALID_SAMPLES", "importSamples requires a non-empty samples array.");
  }

  const normalizedStream = stream as SampleStream;
  const normalizedSamples = samples.map((sample) =>
    normalizeSampleInputRecord(
      sample,
      "VAULT_INVALID_SAMPLE",
      "Each sample must be a plain object.",
    ),
  );
  const transformFingerprint = normalizedSamples.map((sample, index) => {
    const { id: _id, ...record } = buildIndexedSampleImportRecord({
      index,
      input: {
        stream: normalizedStream,
        recordedAt: sample.recordedAt ?? sample.occurredAt,
        timeZone: vault.metadata.timezone,
        source,
        quality,
        sample,
        unit,
        recordId: `${ID_PREFIXES.sample}_00000000000000000000000000`,
      },
    });

    return record;
  });
  const transformId = deterministicContractId(
    ID_PREFIXES.transform,
    JSON.stringify({
      stream: normalizedStream,
      unit,
      source,
      quality,
      sourcePath: sourcePath ?? null,
      samples: transformFingerprint,
    }),
  );
  const preparedRecords: Array<{ record: SampleRecord; relativePath: string }> = [];

  for (const [index, normalizedSample] of normalizedSamples.entries()) {
    const record = buildIndexedSampleImportRecord({
      index,
      input: {
        stream: normalizedStream,
        recordedAt: normalizedSample.recordedAt ?? normalizedSample.occurredAt,
        timeZone: vault.metadata.timezone,
        source,
        quality,
        sample: normalizedSample,
        unit,
        recordId: deterministicContractId(ID_PREFIXES.sample, `${transformId}:${index}`),
      },
    });
    const relativePath = toMonthlyShardRelativePath(
      `${VAULT_LAYOUT.sampleLedgerDirectory}/${normalizedStream}`,
      record.recordedAt,
      "recordedAt",
    );

    preparedRecords.push({ record, relativePath });
  }

  return {
    normalizedStream,
    preparedRecords,
    source,
    transformId,
  };
}

export async function validateSampleImport(input: ImportSamplesInput): Promise<void> {
  await prepareSampleImport(input);
}

export async function importSamples(input: ImportSamplesInput): Promise<ImportSamplesResult> {
  const {
    normalizedStream,
    preparedRecords,
    source,
    transformId,
  } = await prepareSampleImport(input);
  const {
    batchProvenance,
    sourcePath,
    unit,
    vaultRoot,
  } = input;

  const raw = sourcePath
    ? prepareRawArtifact({
        sourcePath,
        owner: {
          kind: "sample_batch",
          id: transformId,
          partition: normalizedStream,
        },
        occurredAt: preparedRecords[0]?.record.recordedAt ?? new Date(),
      })
    : null;
  const touchedFiles = raw ? [raw.relativePath] : [];
  const records = preparedRecords.map((entry) => entry.record);
  const appendPlan = await buildJsonlAppendPlan(vaultRoot, preparedRecords);
  const rowCount = typeof batchProvenance?.rowCount === "number"
    ? Math.max(0, Math.trunc(batchProvenance.rowCount))
    : records.length;
  const skippedCount = typeof batchProvenance?.skippedCount === "number"
    ? Math.max(0, Math.trunc(batchProvenance.skippedCount))
    : Math.max(0, rowCount - records.length);
  const skipReasons = Array.isArray(batchProvenance?.skipReasons)
    ? batchProvenance.skipReasons
        .filter((entry) => typeof entry.reason === "string" && Number.isFinite(entry.count))
        .map((entry) => ({ reason: entry.reason, count: Math.max(0, Math.trunc(entry.count)) }))
    : [];
  const sampleBounds = sampleRecordTimeBounds(records);
  return runCanonicalWrite({
    vaultRoot,
    operationType: "sample_batch_import",
    summary: `Import ${normalizedStream} sample batch ${transformId}`,
    occurredAt: preparedRecords[0]?.record.recordedAt ?? new Date(),
    mutate: async ({ batch }) => {
      const stagedRaw = raw && sourcePath
        ? await batch.stageRawCopy({
            sourcePath,
            targetRelativePath: raw.relativePath,
            originalFileName: raw.originalFileName,
            mediaType: raw.mediaType,
            allowExistingMatch: true,
          })
        : null;
      const manifestPath = stagedRaw
        ? await stageRawImportManifest({
            batch,
            importId: transformId,
            importKind: "sample_batch",
            importedAt: records[0]?.recordedAt ?? new Date().toISOString(),
            owner: {
              kind: "sample_batch",
              id: transformId,
              partition: normalizedStream,
            },
            source: source ?? null,
            artifacts: [
              {
                role: "source_csv",
                raw: stagedRaw,
              },
            ],
            provenance: {
              stream: normalizedStream,
              unit,
              importedCount: records.length,
              ledgerFiles: appendPlan.targetShardPaths,
              sourceFileName: batchProvenance?.sourceFileName ?? raw?.originalFileName ?? null,
              importConfig: batchProvenance?.importConfig ?? null,
              rowCount,
              skippedCount,
              skipReasons,
              firstSampleAt: sampleBounds.firstSampleAt,
              lastSampleAt: sampleBounds.lastSampleAt,
            },
          })
        : "";
      await stageJsonlAppendPlan(batch, appendPlan);

      const touchedPaths = [...touchedFiles];
      touchedPaths.push(...(manifestPath ? [manifestPath] : []), ...appendPlan.appendedShardPaths);

      const audit = await emitAuditRecord({
        vaultRoot,
        batch,
        action: "samples_import_csv",
        commandName: "core.importSamples",
        summary: `Imported ${records.length} ${normalizedStream} sample record(s).`,
        occurredAt: records[0]?.recordedAt ?? new Date(),
        files: touchedPaths,
        targetIds: [transformId],
      });

      return {
        count: records.length,
        records,
        shardPaths: appendPlan.targetShardPaths,
        raw,
        transformId,
        auditPath: audit.relativePath,
        manifestPath,
      };
    },
  });
}

function integrationEvidencePartIdentity(part: IntegrationEvidencePart): string {
  return stableStringify({
    role: part.role,
    fileName: part.fileName,
    mediaType: part.mediaType,
    sha256: part.sha256,
    metadata: part.metadata ?? null,
  });
}

function storedIntegrationIngestMatchesDeviceDeliveryBase(
  record: IntegrationIngestRecord,
  plan: DeviceBatchPlan,
): boolean {
  return record.provider === plan.provider
    && (record.accountId ?? null) === (plan.accountId ?? null)
    && record.source === plan.source
    && record.importedAt === plan.importedAt
    && stableStringify(record.provenance ?? {}) === stableStringify(plan.provenance)
    && stableStringify(record.receipt ?? null) === stableStringify(plan.ingestReceipt ?? null);
}

function storedIntegrationIngestIsDeviceDeliveryCandidate(
  record: IntegrationIngestRecord,
  plan: DeviceBatchPlan,
): boolean {
  if (!storedIntegrationIngestMatchesDeviceDeliveryBase(record, plan)) {
    return false;
  }
  const incomingPartIdentities = new Set(
    plan.preparedEvidenceParts.map(integrationEvidencePartIdentity),
  );
  return record.parts.every((part) => incomingPartIdentities.has(integrationEvidencePartIdentity(part)));
}

function storedIntegrationIngestMatchesDeviceDelivery(
  record: IntegrationIngestRecord,
  plan: DeviceBatchPlan,
): boolean {
  return storedIntegrationIngestMatchesDeviceDeliveryBase(record, plan)
    && stableStringify(record.parts.map(integrationEvidencePartIdentity))
      === stableStringify(plan.preparedEvidenceParts.map(integrationEvidencePartIdentity));
}

function hasAuthorizedCurrentDeviceEventOutput(
  currentEventOwners: CurrentDeviceEventOwners,
  preparedId: string,
): boolean {
  return currentEventOwners.associationSafePreparedIds.has(preparedId)
    && currentEventOwners.currentRecordByPreparedId.has(preparedId);
}

interface PreparedDeviceEventOutputOwner {
  preparedIds: ReadonlySet<string>;
}

interface PreparedDeviceEventOutputOwners {
  byOutputId: ReadonlyMap<string, PreparedDeviceEventOutputOwner>;
  byPreparedId: ReadonlyMap<string, PreparedDeviceEventOutputOwner>;
}

function buildPreparedDeviceEventOutputOwners(input: {
  baselineEventReconciliation: EventExternalRefReconciliation;
  currentEventOwners: CurrentDeviceEventOwners;
  deviceBatchPlan: DeviceBatchPlan;
}): PreparedDeviceEventOutputOwners {
  const baselineCanonicalIdByPreparedId = mapPreparedDeviceEventsToCanonicalIds(
    input.deviceBatchPlan.preparedEvents,
    input.baselineEventReconciliation.records,
  );
  const preparedIdsByBaselineCanonicalId = new Map<string, Set<string>>();
  for (const entry of input.deviceBatchPlan.preparedEvents) {
    const baselineCanonicalId = baselineCanonicalIdByPreparedId.get(entry.record.id);
    if (!baselineCanonicalId) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_MISSING",
        `No baseline canonical event id was recorded for prepared event "${entry.record.id}".`,
      );
    }
    const preparedIds = preparedIdsByBaselineCanonicalId.get(baselineCanonicalId)
      ?? new Set<string>();
    preparedIds.add(entry.record.id);
    preparedIdsByBaselineCanonicalId.set(baselineCanonicalId, preparedIds);
  }
  const ownerByBaselineCanonicalId = new Map<string, PreparedDeviceEventOutputOwner>(
    [...preparedIdsByBaselineCanonicalId].map(([canonicalId, preparedIds]) => [
      canonicalId,
      {
        preparedIds: new Set(preparedIds),
      },
    ]),
  );
  const byPreparedId = new Map<string, PreparedDeviceEventOutputOwner>();
  const byOutputId = new Map<string, PreparedDeviceEventOutputOwner>();
  const claimOutputId = (
    outputId: string,
    owner: PreparedDeviceEventOutputOwner,
  ): void => {
    const existingOwner = byOutputId.get(outputId);
    if (existingOwner && existingOwner !== owner) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
        `Stored canonical event "${outputId}" was claimed by multiple prepared device event spines.`,
      );
    }
    byOutputId.set(outputId, owner);
  };

  for (const entry of input.deviceBatchPlan.preparedEvents) {
    const baselineCanonicalId = baselineCanonicalIdByPreparedId.get(entry.record.id);
    const owner = baselineCanonicalId
      ? ownerByBaselineCanonicalId.get(baselineCanonicalId)
      : undefined;
    if (!owner) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_MISSING",
        `No event-spine owner was recorded for prepared event "${entry.record.id}".`,
      );
    }
    byPreparedId.set(entry.record.id, owner);
    claimOutputId(entry.record.id, owner);
    const canonicalId = input.currentEventOwners.canonicalIdByPreparedId.get(entry.record.id);
    if (canonicalId) {
      claimOutputId(canonicalId, owner);
    }
    for (
      const ownerId of input.currentEventOwners.historicalContentOwnerRevisionsByPreparedId.get(
        entry.record.id,
      )?.keys() ?? []
    ) {
      claimOutputId(ownerId, owner);
    }
  }

  return { byOutputId, byPreparedId };
}

function storedEventOutputMatchesPreparedOwner(input: {
  output: IntegrationIngestEventOutput;
  preparedEventOutputOwners: PreparedDeviceEventOutputOwners;
}): PreparedDeviceEventOutputOwner | undefined {
  return input.preparedEventOutputOwners.byOutputId.get(input.output.id);
}

function preparedIdsRetainedByStoredEventOutput(input: {
  evidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
  output: IntegrationIngestEventOutput;
  owner: PreparedDeviceEventOutputOwner;
}): string[] | undefined {
  const outputRoles = new Set(input.output.roles);
  const preparedRolesById = [...input.owner.preparedIds]
    .map((preparedId) => ({
      preparedId,
      roles: input.evidenceRolesByPreparedRecordId.get(preparedId),
    }))
    .filter((entry): entry is { preparedId: string; roles: readonly string[] } =>
      entry.roles !== undefined
    );
  if (outputRoles.size === 0) {
    const emptyRoleOwners = preparedRolesById.filter((entry) => entry.roles.length === 0);
    return emptyRoleOwners.length === 1
      ? [emptyRoleOwners[0]!.preparedId]
      : undefined;
  }
  const preparedIdsByRole = new Map<string, string[]>();
  for (const { preparedId, roles } of preparedRolesById) {
    if (roles.length === 0 || roles.some((role) => !outputRoles.has(role))) {
      continue;
    }
    for (const role of roles) {
      const preparedIds = preparedIdsByRole.get(role) ?? [];
      preparedIds.push(preparedId);
      preparedIdsByRole.set(role, preparedIds);
    }
  }
  const retainedPreparedIds = new Set<string>();
  for (const role of outputRoles) {
    const preparedIds = preparedIdsByRole.get(role);
    if (preparedIds?.length !== 1) {
      return undefined;
    }
    retainedPreparedIds.add(preparedIds[0]!);
  }
  return [...retainedPreparedIds];
}

function storedEventOutputRolesBelongToPreparedOwner(input: {
  evidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
  output: IntegrationIngestEventOutput;
  owner: PreparedDeviceEventOutputOwner;
}): boolean {
  if (input.output.roles.length === 0) {
    return [...input.owner.preparedIds].some((preparedId) =>
      (input.evidenceRolesByPreparedRecordId.get(preparedId) ?? []).length === 0
    );
  }
  return input.output.roles.every((role) => [...input.owner.preparedIds].some((preparedId) =>
    input.evidenceRolesByPreparedRecordId.get(preparedId)?.includes(role)
  ));
}

function storedOutputIdsByPreparedId(input: {
  evidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
  preparedEventOutputOwners: PreparedDeviceEventOutputOwners;
  storedDeliveries: readonly IntegrationIngestRecord[];
}): {
  ownedOutputIds: ReadonlySet<string>;
  outputIdByPreparedId: ReadonlyMap<string, string>;
  unresolvedOutputIds: ReadonlySet<string>;
} {
  const ownedOutputIds = new Set<string>();
  const outputIdByPreparedId = new Map<string, string>();
  const unresolvedOutputIds = new Set<string>();
  for (const storedDelivery of input.storedDeliveries) {
    for (const output of storedDelivery.outputs.events) {
      const owner = input.preparedEventOutputOwners.byOutputId.get(output.id);
      const retainedPreparedIds = owner
        ? preparedIdsRetainedByStoredEventOutput({
            evidenceRolesByPreparedRecordId: input.evidenceRolesByPreparedRecordId,
            output,
            owner,
          })
        : undefined;
      if (!owner) {
        unresolvedOutputIds.add(output.id);
        continue;
      }
      ownedOutputIds.add(output.id);
      if (!retainedPreparedIds) {
        unresolvedOutputIds.add(output.id);
        continue;
      }
      for (const preparedId of retainedPreparedIds) {
        const storedOutputId = outputIdByPreparedId.get(preparedId);
        if (storedOutputId && storedOutputId !== output.id) {
          throw new VaultError(
            "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
            `Prepared device event "${preparedId}" maps to conflicting stored canonical events.`,
          );
        }
        outputIdByPreparedId.set(preparedId, output.id);
      }
    }
  }
  return { ownedOutputIds, outputIdByPreparedId, unresolvedOutputIds };
}

function outputOwnerHasAuthorizedCurrentEvent(
  currentEventOwners: CurrentDeviceEventOwners,
  owner: PreparedDeviceEventOutputOwner,
): boolean {
  return [...owner.preparedIds].some((preparedId) =>
    hasAuthorizedCurrentDeviceEventOutput(currentEventOwners, preparedId)
  );
}

function preparedDeviceEventRetainsCurrentOutput(input: {
  currentEventOwners: CurrentDeviceEventOwners;
  entry: PreparedDeviceEventEntry;
}): boolean {
  const preparedId = input.entry.record.id;
  if (
    hasAuthorizedCurrentDeviceEventOutput(input.currentEventOwners, preparedId)
    || input.currentEventOwners.historicallyDeliveredPreparedIds.has(preparedId)
  ) {
    return true;
  }
  const current = input.currentEventOwners.currentRecordByPreparedId.get(preparedId);
  return current !== undefined && (
    isDeletedEventSpineRecord(current)
    || (
      current.source !== "device"
      && eventSpineRevision(current) > eventSpineRevision(input.entry.record)
      && userAuthoredEventStateKey(current) !== userAuthoredEventStateKey(input.entry.record)
    )
  );
}

type StoredIntegrationIngestCurrentOutputInput = {
  allSamplesExist: boolean;
  associationEvidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
  baselineRetainedPreparedIds: ReadonlySet<string>;
  currentEventOwners: CurrentDeviceEventOwners;
  replayRetainedPreparedIds: ReadonlySet<string>;
  deviceBatchPlan: DeviceBatchPlan;
  preparedEventOutputOwners: PreparedDeviceEventOutputOwners;
  sampleRecords: readonly SampleRecord[];
  storedDelivery: IntegrationIngestRecord;
};

function storedIntegrationIngestRetainsCurrentOutputLocators(
  input: StoredIntegrationIngestCurrentOutputInput,
): boolean {
  if (!input.allSamplesExist) {
    return false;
  }
  const associationPreparedEvents = input.deviceBatchPlan.preparedEvents.filter((entry) =>
    input.associationEvidenceRolesByPreparedRecordId.has(entry.record.id)
  );
  if (
    input.storedDelivery.outputs.events.length > 0
    && associationPreparedEvents.some((entry) =>
      !input.currentEventOwners.currentRecordByPreparedId.has(entry.record.id)
      && !input.currentEventOwners.physicallyExistingPreparedIds.has(entry.record.id)
    )
  ) {
    return false;
  }
  const currentlyOwnedAssociationEvents = associationPreparedEvents.filter((entry) => {
    const owner = input.preparedEventOutputOwners.byPreparedId.get(entry.record.id);
    return owner
      ? outputOwnerHasAuthorizedCurrentEvent(input.currentEventOwners, owner)
      : false;
  });
  const expectedEventIds = new Set(
    currentlyOwnedAssociationEvents
      .map((entry) => input.currentEventOwners.canonicalIdByPreparedId.get(entry.record.id))
      .filter((eventId): eventId is string => eventId !== undefined),
  );
  const expectedSampleIds = input.sampleRecords.map((record) => record.id).sort();
  const preparedEventById = new Map(
    input.deviceBatchPlan.preparedEvents.map((entry) => [entry.record.id, entry]),
  );
  for (const output of input.storedDelivery.outputs.events) {
    const owner = storedEventOutputMatchesPreparedOwner({
      output,
      preparedEventOutputOwners: input.preparedEventOutputOwners,
    });
    if (!owner) {
      return false;
    }
    const ownerEntries = [...owner.preparedIds]
      .map((preparedId) => preparedEventById.get(preparedId))
      .filter((entry): entry is PreparedDeviceEventEntry => entry !== undefined);
    const retainedOwnerEntries = ownerEntries.filter((entry) =>
      input.baselineRetainedPreparedIds.has(entry.record.id)
    );
    const retainsOutput = retainedOwnerEntries.length > 0
      && retainedOwnerEntries.every((entry) =>
        input.replayRetainedPreparedIds.has(entry.record.id)
      );
    if (!retainsOutput) {
      return false;
    }
  }
  return input.storedDelivery.outputs.eventIdsComplete
    && input.storedDelivery.outputs.sampleIdsComplete
    && [...expectedEventIds].every((eventId) =>
      input.storedDelivery.outputs.events.some((output) => output.id === eventId)
    )
    && stableStringify([...input.storedDelivery.outputs.sampleIds].sort()) === stableStringify(expectedSampleIds);
}

function storedIntegrationIngestRetainsCurrentOutputs(
  input: StoredIntegrationIngestCurrentOutputInput,
): boolean {
  return storedIntegrationIngestRetainsCurrentOutputLocators(input)
    && input.storedDelivery.outputs.events.every((output) => {
      const owner = storedEventOutputMatchesPreparedOwner({
        output,
        preparedEventOutputOwners: input.preparedEventOutputOwners,
      });
      return owner !== undefined
        && storedEventOutputRolesBelongToPreparedOwner({
          evidenceRolesByPreparedRecordId: input.deviceBatchPlan.evidenceRolesByPreparedRecordId,
          output,
          owner,
        });
    });
}

function buildStoredEventRepairIds(input: {
  currentEventOwners: CurrentDeviceEventOwners;
  deviceBatchPlan: DeviceBatchPlan;
  preparedEventOutputOwners: PreparedDeviceEventOutputOwners;
  storedOutputIdByPreparedId: ReadonlyMap<string, string>;
  storedDeliveries: readonly IntegrationIngestRecord[];
}): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  const storedOutputRoles = new Set(
    input.storedDeliveries.flatMap((storedDelivery) =>
      storedDelivery.outputs.events.flatMap((output) => output.roles)
    ),
  );
  for (const entry of input.deviceBatchPlan.preparedEvents) {
    if (
      (
        input.currentEventOwners.currentRecordByPreparedId.has(entry.record.id)
        && input.currentEventOwners.associationSafePreparedIds.has(entry.record.id)
      )
      || input.currentEventOwners.historicalContentOwnerRevisionsByPreparedId.has(entry.record.id)
    ) {
      continue;
    }
    const storedOutputId = input.storedOutputIdByPreparedId.get(entry.record.id);
    if (storedOutputId) {
      result.set(entry.record.id, storedOutputId);
      continue;
    }
    const deliveryRoles = input.deviceBatchPlan.evidenceRolesByPreparedRecordId
      .get(entry.record.id) ?? [];
    const owner = input.preparedEventOutputOwners.byPreparedId.get(entry.record.id);
    const ownerHasStoredOutput = owner !== undefined
      && [...owner.preparedIds].some((preparedId) =>
        input.storedOutputIdByPreparedId.has(preparedId)
      );
    if (
      (deliveryRoles.length === 0 && ownerHasStoredOutput)
      || deliveryRoles.some((role) => storedOutputRoles.has(role))
    ) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
        "Missing device event member shares evidence with a different stored output.",
      );
    }
  }
  return result;
}

function buildStoredDeviceDeliveryNoopResult(input: {
  associationEvidenceRolesByPreparedRecordId: ReadonlyMap<string, readonly string[]>;
  currentEventOwners: CurrentDeviceEventOwners;
  deviceBatchPlan: DeviceBatchPlan;
  eventTargetShardPaths: readonly string[];
  preparedEventOutputOwners: PreparedDeviceEventOutputOwners;
  sampleRecords: readonly SampleRecord[];
  storedDelivery: IntegrationIngestRecord;
}): NoopDeviceBatchImportResult {
  const eventsById = new Map<string, EventRecord>();
  for (const output of input.storedDelivery.outputs.events) {
    const owner = storedEventOutputMatchesPreparedOwner({
      output,
      preparedEventOutputOwners: input.preparedEventOutputOwners,
    });
    if (!owner) {
      continue;
    }
    for (const preparedId of owner.preparedIds) {
      if (!hasAuthorizedCurrentDeviceEventOutput(input.currentEventOwners, preparedId)) {
        continue;
      }
      const current = input.currentEventOwners.currentRecordByPreparedId.get(preparedId);
      if (current?.id === output.id) {
        eventsById.set(current.id, current);
        break;
      }
    }
  }
  return {
    applied: false,
    ingestId: null,
    ingestShardPath: null,
    provider: input.deviceBatchPlan.provider,
    accountId: input.deviceBatchPlan.accountId,
    importedAt: input.deviceBatchPlan.importedAt,
    events: [...eventsById.values()],
    samples: [...input.sampleRecords],
    eventShardPaths: [...input.eventTargetShardPaths],
    sampleShardPaths: [
      ...new Set(input.deviceBatchPlan.preparedSamples.map((entry) => entry.relativePath)),
    ].sort(),
    evidencePartCount: input.deviceBatchPlan.preparedEvidenceParts.length,
    persistedEvidencePartCount: 0,
    auditPath: null,
  };
}

export async function importDeviceBatch(
  input: ImportDeviceBatchInput,
  options: ImportDeviceBatchExecutionOptions = {},
): Promise<ImportDeviceBatchResult> {
  assertCanonicalWriteLockScope(input.vaultRoot);
  const startedAt = performance.now();
  const timing: DeviceBatchImportTiming = {
    canonicalWriteElapsedMs: 0,
    eventIdentityIndexCacheHit: false,
    eventIdentityIndexElapsedMs: 0,
    ingestInspectionElapsedMs: 0,
    ingestInventoryCacheHit: false,
    totalElapsedMs: 0,
  };
  try {
    options.signal?.throwIfAborted();
    const result = await importDeviceBatchWithExecutionOptions(input, options, timing);
    // Replay results can borrow resident records. Never expose mutable cache state.
    return { ...result, events: structuredClone(result.events) };
  } catch (error) {
    deviceEventIdentityCache.delete(input.vaultRoot);
    deviceEventIdentityPassCache.getStore()?.delete(input.vaultRoot);
    invalidateIntegrationIngestInventory(input.vaultRoot);
    throw error;
  } finally {
    timing.totalElapsedMs = Math.max(0, performance.now() - startedAt);
    emitDeviceBatchImportTiming(options.onTiming, timing);
  }
}

async function importDeviceBatchWithExecutionOptions({
  vaultRoot,
  provider,
  accountId,
  importedAt = new Date(),
  source = "device",
  events = [],
  samples = [],
  evidenceParts = [],
  authoritativeEventSets = [],
  ingestReceipt,
  provenance,
}: ImportDeviceBatchInput,
options: ImportDeviceBatchExecutionOptions,
timing: DeviceBatchImportTiming,
): Promise<ImportDeviceBatchResult> {
  assertDeviceSampleRowLimit(Array.isArray(samples) ? samples.length : 0);
  const vault = await loadVault({ vaultRoot });
  const deviceBatchPlan = prepareDeviceBatchPlan({
    provider,
    accountId,
    importedAt,
    defaultTimeZone: vault.metadata.timezone,
    source,
    events,
    samples,
    evidenceParts,
    authoritativeEventSets,
    ingestReceipt,
    provenance,
  });
  options.signal?.throwIfAborted();
  const sampleRecords = deviceBatchPlan.preparedSamples.map((entry) => entry.record);
  const sampleAppendPlan = await buildJsonlAppendPlan(vaultRoot, deviceBatchPlan.preparedSamples, {
    dedupeWithinPlan: true,
    signal: options.signal,
  });
  const requiresEventIdentityContext = deviceBatchPlan.preparedEvents.length > 0
    || deviceBatchPlan.authoritativeEventSets.length > 0;
  const indexStartedAt = performance.now();
  const cache = deviceEventIdentityPassCache.getStore() ?? deviceEventIdentityCache;
  const cached = requiresEventIdentityContext ? cache.get(vaultRoot) : undefined;
  const fingerprint = requiresEventIdentityContext
    ? await tryBuildDeviceEventLedgerFingerprint(vaultRoot) : undefined;
  let cachedIndex: EventExternalRefIndex | undefined;
  if (cached && fingerprint && cached.eventLedgerFingerprint === fingerprint) {
    try {
      const { index } = cached;
      const changedIds = new Set<string>();
      for (const [relativePath, payload] of cached.pendingPayloads) {
        for (const line of payload.trimEnd().split("\n")) {
          const id = reduceEventExternalRefRow(index, relativePath, JSON.parse(line));
          if (id) changedIds.add(id);
        }
      }
      await refreshEventExternalRefMatches(index, changedIds, options.signal);
      index.aliasRepairHistoryById = new Map();
      cached.pendingPayloads = [];
      const limit = currentDeviceEventIdentityRowLimit(cache);
      if ([...index.shardRowCounts.values()].reduce((sum, count) => sum + count, 0) <= limit) {
        cachedIndex = index;
      }
    } catch {
      cachedIndex = undefined;
    }
  }
  if (cached && !cachedIndex) cache.delete(vaultRoot);
  const initialEventIdentityContext = await buildDeviceEventIdentityContext(
    vaultRoot,
    deviceBatchPlan.preparedEvents,
    deviceBatchPlan.authoritativeEventSets,
    options.signal,
    cachedIndex,
  );
  timing.eventIdentityIndexCacheHit = cachedIndex !== undefined;
  options.signal?.throwIfAborted();
  timing.eventIdentityIndexElapsedMs = Math.max(0, performance.now() - indexStartedAt);
  if (requiresEventIdentityContext) {
    retainDeviceEventIdentityIndex(cache, vaultRoot, initialEventIdentityContext.index, fingerprint);
  }
  deviceBatchPlan.preparedEvents = resolveJunctionFloatingFallbackEntries(
    initialEventIdentityContext.entries, initialEventIdentityContext,
  );
  const eventIdentityContext: DeviceEventIdentityContext = {
    index: initialEventIdentityContext.index,
    legacyReservations: buildLegacyExternalRefReservations(
      deviceBatchPlan.preparedEvents,
      initialEventIdentityContext.index,
    ),
  };
  const aliasRepairContext = buildDeviceEventAliasRepairContext(deviceBatchPlan);
  const eventTargetShardPaths = [
    ...new Set(deviceBatchPlan.preparedEvents.map((entry) => entry.relativePath)),
  ].sort();
  const currentEventOwners = mapCurrentDeviceEventOwners(
    deviceBatchPlan.preparedEvents,
    eventIdentityContext,
  );
  const baselineEventReconciliation = reconcileDeviceEventEntriesByExternalRef(
    vaultRoot,
    deviceBatchPlan.preparedEvents,
    buildEmptyDeviceEventIdentityContext(deviceBatchPlan.preparedEvents),
  );
  const baselineRetainedPreparedIds = new Set(
    baselineEventReconciliation.appendRecordIdByPreparedRecordId.keys(),
  );
  const baselineRecordByPreparedId = new Map(
    deviceBatchPlan.preparedEvents.map((entry, index) => [
      entry.record.id,
      baselineEventReconciliation.records[index] ?? entry.record,
    ]),
  );
  const preparedEventOutputOwners = buildPreparedDeviceEventOutputOwners({
    baselineEventReconciliation,
    currentEventOwners,
    deviceBatchPlan,
  });
  const replayRetainedPreparedIds = new Set(
    deviceBatchPlan.preparedEvents
      .filter((entry) =>
        baselineRetainedPreparedIds.has(entry.record.id)
        && !hasJunctionDailyAggregateAliasSplit(entry, eventIdentityContext)
        && (
          currentEventOwners.historicallyDeliveredPreparedIds.has(entry.record.id)
          || (
            entry.record.externalRef === undefined
            && currentEventOwners.currentRecordByPreparedId.has(entry.record.id)
            && !currentEventOwners.associationSafePreparedIds.has(entry.record.id)
            && preparedDeviceEventRetainsCurrentOutput({ currentEventOwners, entry })
          )
        )
      )
      .map((entry) => entry.record.id),
  );
  // Historical delivery proof still authorizes an exact-receipt no-op, but it
  // must not block a new authoritative delivery from reasserting its retraction.
  const protectedPreparedEventIds = new Set(
    deviceBatchPlan.preparedEvents
      .filter((entry) => {
        if (!replayRetainedPreparedIds.has(entry.record.id)) {
          return false;
        }
        const current = currentEventOwners.currentRecordByPreparedId.get(entry.record.id);
        if (current && workoutAttestation(current) && entry.record.kind === "activity_session" && entry.record.workout?.deviceWorkoutRevoked) return false;
        if (!findCurrentAuthoritativeDeviceEventSet(
          entry.record.externalRef,
          deviceBatchPlan.authoritativeEventSets,
        )) {
          return true;
        }
        const resolved = resolveDeviceEventIdentity(entry, eventIdentityContext);
        return !resolved?.associationSafe
          || !resolved.latest
          || !isProviderOwnedDeviceRetraction(resolved.latest)
          // Member deletion preserves source/version but not the set's stamp.
          || resolved.latest.recordedAt !== resolved.latest.externalRef?.version;
      })
      .map((entry) => entry.record.id),
  );
  const ordinaryReconciliationEntries = deviceBatchPlan.preparedEvents.filter((entry) =>
    baselineRetainedPreparedIds.has(entry.record.id)
    && !protectedPreparedEventIds.has(entry.record.id)
  );
  const currentEventReconciliation = reconcileDeviceEventEntriesByExternalRef(
    vaultRoot,
    ordinaryReconciliationEntries,
    eventIdentityContext,
    deviceBatchPlan.authoritativeEventSets,
    aliasRepairContext,
  );
  currentEventReconciliation.retainedPreparedIds.forEach((preparedId) =>
    replayRetainedPreparedIds.add(preparedId)
  );
  const unresolvedBaselinePreparedIds = new Set(
    [...baselineRetainedPreparedIds].filter((preparedId) =>
      !replayRetainedPreparedIds.has(preparedId)
    ),
  );
  const associationEvidenceRolesByPreparedRecordId = new Map(
    deviceBatchPlan.preparedEvents
      .filter((entry) => baselineRetainedPreparedIds.has(entry.record.id) && (
        currentEventOwners.allExist
          ? preparedDeviceEventRetainsCurrentOutput({ currentEventOwners, entry })
          : currentEventOwners.associationSafePreparedIds.has(entry.record.id)
      )
      )
      .map((entry) => [
        entry.record.id,
        deviceBatchPlan.evidenceRolesByPreparedRecordId.get(entry.record.id) ?? [],
      ]),
  );
  const associationPreparedEvents = deviceBatchPlan.preparedEvents.filter((entry) =>
    associationEvidenceRolesByPreparedRecordId.has(entry.record.id)
  );
  const currentEventOutputs = buildIntegrationEventOutputs(
    associationPreparedEvents,
    currentEventOwners.canonicalIdByPreparedId,
    associationEvidenceRolesByPreparedRecordId,
  );
  const buildAssociationImportId = (
    eventOutputs: readonly IntegrationIngestEventOutput[],
  ): string =>
    deterministicContractId(
      ID_PREFIXES.transform,
      stableStringify({
        associationRevisionOfDeviceImportId: deviceBatchPlan.importId,
        eventOutputs,
        sampleIds: sampleRecords.map((record) => record.id).sort(),
      }),
    );
  const associationImportId = buildAssociationImportId(currentEventOutputs);
  const incrementalEvidenceImportId = deterministicContractId(
    ID_PREFIXES.transform,
    stableStringify({
      incrementalEvidenceOfDeviceImportId: deviceBatchPlan.importId,
    }),
  );
  const candidateImportIds = new Set([
    deviceBatchPlan.importId,
    deviceBatchPlan.legacyImportId,
    associationImportId,
    incrementalEvidenceImportId,
  ]);
  let ingestInspection: IntegrationIngestInspection;
  const orderedCandidateImportIds = [
    deviceBatchPlan.importId,
    associationImportId,
    deviceBatchPlan.legacyImportId,
    incrementalEvidenceImportId,
  ];
  const candidateStoredDeliveries = () => orderedCandidateImportIds
    .map((id) => ingestInspection.invalidIds.has(id)
      ? undefined
      : ingestInspection.entriesById.get(id))
    .filter((record): record is IntegrationIngestRecord =>
      record !== undefined
      && record.id !== incrementalEvidenceImportId
      && storedIntegrationIngestIsDeviceDeliveryCandidate(record, deviceBatchPlan)
    );
  const matchingStoredDeliveries = () => candidateStoredDeliveries().filter((record) =>
    storedIntegrationIngestMatchesDeviceDelivery(record, deviceBatchPlan)
  );
  const partialStoredDelivery = () => {
    const record = ingestInspection.entriesById.get(incrementalEvidenceImportId);
    return record && storedIntegrationIngestIsDeviceDeliveryCandidate(record, deviceBatchPlan)
      ? record
      : undefined;
  };
  const storedDeliveryRetainsCurrentOutputs = (
    storedDelivery: IntegrationIngestRecord,
  ): boolean =>
    (currentEventOwners.allExist || storedDelivery.outputs.events.length === 0)
    && storedIntegrationIngestRetainsCurrentOutputs({
      allSamplesExist: sampleAppendPlan.appendedRecordIds.length === 0,
      associationEvidenceRolesByPreparedRecordId,
      baselineRetainedPreparedIds,
      currentEventOwners,
      deviceBatchPlan,
      preparedEventOutputOwners,
      replayRetainedPreparedIds,
      sampleRecords,
      storedDelivery,
    });
  const filteredMarkerRetainsCurrentOutputLocators = (
    storedDelivery: IntegrationIngestRecord,
  ): boolean =>
    (currentEventOwners.allExist || storedDelivery.outputs.events.length === 0)
    && storedIntegrationIngestRetainsCurrentOutputLocators({
      allSamplesExist: sampleAppendPlan.appendedRecordIds.length === 0,
      associationEvidenceRolesByPreparedRecordId,
      baselineRetainedPreparedIds,
      currentEventOwners,
      deviceBatchPlan,
      preparedEventOutputOwners,
      replayRetainedPreparedIds,
      sampleRecords,
      storedDelivery,
    });
  const authorizedStoredDelivery = () => {
    if (ingestInspection.unsafe) {
      return undefined;
    }
    return matchingStoredDeliveries().find(storedDeliveryRetainsCurrentOutputs);
  };
  const hasInvalidCandidateId = () => orderedCandidateImportIds.some((id) =>
    ingestInspection.invalidIds.has(id)
  );
  const assertNoCurrentImportIdConflict = (): void => {
    const current = ingestInspection.entriesById.get(deviceBatchPlan.importId);
    if (current && !storedIntegrationIngestIsDeviceDeliveryCandidate(current, deviceBatchPlan)) {
      throw new VaultError(
        "INTEGRATION_INGEST_ID_CONFLICT",
        `Device ingest id "${deviceBatchPlan.importId}" already belongs to a different delivery.`,
        { ingestId: deviceBatchPlan.importId },
      );
    }
    const partial = ingestInspection.entriesById.get(incrementalEvidenceImportId);
    if (partial && !storedIntegrationIngestIsDeviceDeliveryCandidate(partial, deviceBatchPlan)) {
      throw new VaultError(
        "INTEGRATION_INGEST_ID_CONFLICT",
        `Device ingest id "${incrementalEvidenceImportId}" already belongs to a different delivery.`,
        { ingestId: incrementalEvidenceImportId },
      );
    }
  };
  const buildExactNoopResult = (
    storedDelivery: IntegrationIngestRecord,
  ): NoopDeviceBatchImportResult => {
    const result = buildStoredDeviceDeliveryNoopResult({
      associationEvidenceRolesByPreparedRecordId,
      currentEventOwners,
      deviceBatchPlan,
      eventTargetShardPaths,
      preparedEventOutputOwners,
      sampleRecords,
      storedDelivery,
    });
    const affectedSparseCalendarTargets = junctionSparseAffectedCalendarTargets(
      result.events,
      eventIdentityContext.index,
    );
    const affectedEventDayKeys = junctionSparseAffectedDayKeys(affectedSparseCalendarTargets);
    return affectedSparseCalendarTargets.length > 0
      ? { ...result, affectedEventDayKeys, affectedSparseCalendarTargets }
      : result;
  };
  type ExactDeliveryState = {
    authorizedStoredDelivery?: IntegrationIngestRecord;
    evidenceRepairRequired: boolean;
    untrustedExactIdentityObserved: boolean;
  };
  const inspectExactDeliveryState = (): ExactDeliveryState => {
    assertNoCurrentImportIdConflict();
    const partial = partialStoredDelivery();
    if (partial && !filteredMarkerRetainsCurrentOutputLocators(partial)) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
        "Filtered device delivery marker cannot prove the current canonical outputs.",
      );
    }
    const retainedDelivery = authorizedStoredDelivery();
    if (retainedDelivery) {
      return {
        authorizedStoredDelivery: retainedDelivery,
        evidenceRepairRequired: false,
        untrustedExactIdentityObserved: false,
      };
    }
    const candidateDeliveries = candidateStoredDeliveries();
    const hasCompleteRetainedDelivery = matchingStoredDeliveries().some((storedDelivery) =>
      (currentEventOwners.allExist || storedDelivery.outputs.events.length === 0)
      && storedIntegrationIngestRetainsCurrentOutputs({
        allSamplesExist: sampleAppendPlan.appendedRecordIds.length === 0,
        associationEvidenceRolesByPreparedRecordId,
        baselineRetainedPreparedIds,
        currentEventOwners,
        deviceBatchPlan,
        preparedEventOutputOwners,
        replayRetainedPreparedIds,
        sampleRecords,
        storedDelivery,
      })
    );
    return {
      evidenceRepairRequired: hasInvalidCandidateId()
        || (candidateDeliveries.length > 0 && !hasCompleteRetainedDelivery),
      untrustedExactIdentityObserved: hasInvalidCandidateId()
        || candidateDeliveries.length > 0,
    };
  };
  const currentEventIdsByRole = new Map<string, Set<string>>();
  for (const output of currentEventOutputs) {
    for (const role of output.roles) {
      const ids = currentEventIdsByRole.get(role) ?? new Set<string>();
      ids.add(output.id);
      currentEventIdsByRole.set(role, ids);
    }
  }
  const ingestInspectionStartedAt = performance.now();
  ingestInspection = await inspectIntegrationIngestHistory(
    vaultRoot,
    deviceBatchPlan.importedAt,
    candidateImportIds,
    {
      useInventory: true,
      deferEvidence: true,
      evidence: {
        provider: deviceBatchPlan.provider,
        accountId: deviceBatchPlan.accountId,
        parts: deviceBatchPlan.preparedEvidenceParts,
        receipt: deviceBatchPlan.ingestReceipt,
      },
      canUseTail: (inspection) => {
        ingestInspection = inspection;
        const exact = inspectExactDeliveryState();
        if (exact.authorizedStoredDelivery) return true;
        if (exact.evidenceRepairRequired || unresolvedBaselinePreparedIds.size > 0
          || currentEventReconciliation.appendEntries.length > 0
          || sampleAppendPlan.appendedRecordIds.length > 0) return false;
        const novelty = inspection.selectNovelEvidence({
          eventIdsByRole: currentEventIdsByRole,
          sampleIds: new Set(sampleRecords.map((record) => record.id)),
        });
        return novelty.parts.length === 0 && !novelty.receiptIsNovel;
      },
    },
  );
  timing.ingestInspectionElapsedMs = Math.max(0, performance.now() - ingestInspectionStartedAt);
  timing.ingestInventoryCacheHit = ingestInspection.inventoryCacheHit;
  const preparePersistence = async (exactState: ExactDeliveryState) => {
    const { evidenceRepairRequired } = exactState;
    if (exactState.untrustedExactIdentityObserved) {
      const owners = new Set(
        deviceBatchPlan.preparedEvents
          .filter((entry) => baselineRetainedPreparedIds.has(entry.record.id))
          .map((entry) => preparedEventOutputOwners.byPreparedId.get(entry.record.id))
          .filter((owner): owner is PreparedDeviceEventOutputOwner => owner !== undefined),
      );
      const ownerWithoutSurvivingRevision = [...owners].some((owner) =>
        ![...owner.preparedIds].some((preparedId) =>
          currentEventOwners.currentRecordByPreparedId.has(preparedId)
        )
      );
      if (ownerWithoutSurvivingRevision) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Observed exact device delivery has no surviving event owner revision.",
        );
      }
    }
    const exactStoredDeliveries = matchingStoredDeliveries();
    for (const storedDelivery of exactStoredDeliveries) {
      for (const output of storedDelivery.outputs.events) {
        const owner = preparedEventOutputOwners.byOutputId.get(output.id);
        if (!owner) {
          continue;
        }
        if (!storedEventOutputRolesBelongToPreparedOwner({
          evidenceRolesByPreparedRecordId: deviceBatchPlan.evidenceRolesByPreparedRecordId,
          output,
          owner,
        })) {
          throw new VaultError(
            "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
            `Stored canonical event "${output.id}" has evidence roles outside its owner.`,
          );
        }
      }
    }
    const storedOutputProof = storedOutputIdsByPreparedId({
      evidenceRolesByPreparedRecordId: deviceBatchPlan.evidenceRolesByPreparedRecordId,
      preparedEventOutputOwners,
      storedDeliveries: exactStoredDeliveries,
    });
    const unresolvedPreparedIdWithoutStoredProof =
      [...unresolvedBaselinePreparedIds].find((preparedId) =>
        !storedOutputProof.outputIdByPreparedId.has(preparedId)
      );
    if (evidenceRepairRequired && unresolvedPreparedIdWithoutStoredProof !== undefined) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
        `Unresolved device event member "${unresolvedPreparedIdWithoutStoredProof}" has no exact stored-output proof.`,
      );
    }
    const retainedStoredEvidenceRoles = new Map(
      [...storedOutputProof.outputIdByPreparedId.keys()].map((preparedId) => [
        preparedId,
        deviceBatchPlan.evidenceRolesByPreparedRecordId.get(preparedId) ?? [],
      ]),
    );
    const acceptedEvidenceRolesByPreparedRecordId = evidenceRepairRequired
      && exactStoredDeliveries.length > 0
      ? retainedStoredEvidenceRoles
      : deviceBatchPlan.evidenceRolesByPreparedRecordId;
    const persistenceProtectedPreparedEventIds = new Set([
      ...protectedPreparedEventIds,
      ...deviceBatchPlan.preparedEvents
        .filter((entry) =>
          evidenceRepairRequired
          && baselineRetainedPreparedIds.has(entry.record.id)
          && currentEventOwners.currentRecordByPreparedId.has(entry.record.id)
          && !currentEventOwners.associationSafePreparedIds.has(entry.record.id)
          && !currentEventOwners.incomingNewerPreparedIds.has(entry.record.id)
        )
        .map((entry) => entry.record.id),
    ]);
    const reconciliationEntries = deviceBatchPlan.preparedEvents.filter(
      (entry) =>
        baselineRetainedPreparedIds.has(entry.record.id)
        && !persistenceProtectedPreparedEventIds.has(entry.record.id)
        && (
          !evidenceRepairRequired
          || acceptedEvidenceRolesByPreparedRecordId.has(entry.record.id)
        ),
    );
    const storedEventOutputs = exactStoredDeliveries.flatMap((storedDelivery) =>
      storedDelivery.outputs.events
    );
    const eventRepairRequired = evidenceRepairRequired
      && storedEventOutputs.length > 0
      && (
        storedEventOutputs.some((output) =>
          !storedOutputProof.ownedOutputIds.has(output.id)
        )
        || unresolvedBaselinePreparedIds.size > 0
      );
    const unresolvedStoredOutputId = storedOutputProof.unresolvedOutputIds.values().next().value;
    if (eventRepairRequired && unresolvedStoredOutputId !== undefined) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
        `Stored canonical event "${unresolvedStoredOutputId}" is not owned by the prepared device event.`,
      );
    }
    const storedEventRepairIds = eventRepairRequired
      ? buildStoredEventRepairIds({
          currentEventOwners,
          deviceBatchPlan,
          preparedEventOutputOwners,
          storedOutputIdByPreparedId: storedOutputProof.outputIdByPreparedId,
          storedDeliveries: exactStoredDeliveries,
        })
      : new Map<string, string>();
    for (const [preparedId, repairId] of storedEventRepairIds) {
      const owner = preparedEventOutputOwners.byPreparedId.get(preparedId);
      const hasSurvivingOwnerRevision = owner !== undefined
        && [...owner.preparedIds].some((ownerPreparedId) =>
          currentEventOwners.currentRecordByPreparedId.get(ownerPreparedId)?.id === repairId
        );
      if (!hasSurvivingOwnerRevision) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Missing device event spine has no surviving owner revision.",
        );
      }
    }
    const historicalRepairEntryByPreparedId = new Map<
      string,
      PreparedJsonlEntry<EventRecord>
    >();
    const historicalRepairRevision = (
      preparedId: string,
      owner: PreparedDeviceEventOutputOwner,
      repairId: string,
    ): number => {
      const baselineRecord = baselineRecordByPreparedId.get(preparedId);
      const current = currentEventOwners.currentRecordByPreparedId.get(preparedId);
      if (!baselineRecord || !current) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Missing historical device event revision has no surviving delivery anchor.",
        );
      }
      if (currentEventOwners.incomingNewerPreparedIds.has(preparedId)) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Accepted device event revision has no owner-issued historical placement proof.",
        );
      }
      let candidateOffsets: Set<number> | undefined;
      for (const anchorPreparedId of owner.preparedIds) {
        if (
          !baselineRetainedPreparedIds.has(anchorPreparedId)
          || storedOutputProof.outputIdByPreparedId.get(anchorPreparedId) !== repairId
        ) {
          continue;
        }
        const anchorBaselineRecord = baselineRecordByPreparedId.get(anchorPreparedId);
        const matchedRevisions =
          currentEventOwners.historicalContentOwnerRevisionsByPreparedId
            .get(anchorPreparedId)
            ?.get(repairId);
        if (!anchorBaselineRecord || !matchedRevisions || matchedRevisions.size === 0) {
          continue;
        }
        const offsets = new Set(
          [...matchedRevisions]
            .map((revision) => revision - eventSpineRevision(anchorBaselineRecord))
            .filter((offset) => offset >= 0),
        );
        candidateOffsets = candidateOffsets === undefined
          ? offsets
          : new Set([...candidateOffsets].filter((offset) => offsets.has(offset)));
      }
      if (candidateOffsets?.size !== 1) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Missing historical device event revision has no unique surviving delivery anchor.",
        );
      }
      return eventSpineRevision(baselineRecord) + [...candidateOffsets][0]!;
    };
    for (const entry of deviceBatchPlan.preparedEvents) {
      const repairId = storedEventRepairIds.get(entry.record.id);
      const current = currentEventOwners.currentRecordByPreparedId.get(entry.record.id);
      const owner = preparedEventOutputOwners.byPreparedId.get(entry.record.id);
      const baselineRecord = baselineRecordByPreparedId.get(entry.record.id);
      if (
        !repairId
        || !current
        || current.id !== repairId
        || isDeletedEventSpineRecord(current)
        || !owner
        || !baselineRecord
      ) {
        continue;
      }
      const repairRevision = historicalRepairRevision(entry.record.id, owner, repairId);
      if (
        !Number.isSafeInteger(repairRevision)
        || repairRevision < 1
        || repairRevision >= eventSpineRevision(current)
        || eventIdentityContext.index.revisionsById.get(repairId)?.has(repairRevision)
      ) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Missing historical device event revision conflicts with the surviving event spine.",
        );
      }
      const repairedRecord: EventRecord = {
        ...baselineRecord,
        id: repairId,
        lifecycle: buildEventSpineLifecycle(repairRevision),
      };
      historicalRepairEntryByPreparedId.set(entry.record.id, {
        relativePath: entry.relativePath,
        record: repairedRecord,
      });
    }
    for (const preparedId of storedEventRepairIds.keys()) {
      if (!historicalRepairEntryByPreparedId.has(preparedId)) {
        throw new VaultError(
          "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
          "Missing historical device event revision could not be restored safely.",
        );
      }
    }
    const persistenceReconciliationEntries = reconciliationEntries.filter((entry) =>
      !storedEventRepairIds.has(entry.record.id)
    );
    const reconciled = evidenceRepairRequired
      ? reconcileDeviceEventEntriesByExternalRef(
          vaultRoot,
          persistenceReconciliationEntries,
          eventIdentityContext,
          deviceBatchPlan.authoritativeEventSets,
          aliasRepairContext,
        )
      : currentEventReconciliation;
    const reconciledRecordByPreparedId = new Map(
      persistenceReconciliationEntries.map((entry, index) => [
        entry.record.id,
        reconciled.records[index] ?? entry.record,
      ]),
    );
    const eventReconciliation: EventExternalRefReconciliation = {
      ...reconciled,
      appendEntries: [
        ...reconciled.appendEntries,
        ...historicalRepairEntryByPreparedId.values(),
      ],
      appendRecordIdByPreparedRecordId: new Map([
        ...reconciled.appendRecordIdByPreparedRecordId,
        ...[...historicalRepairEntryByPreparedId].map(([preparedId, repairEntry]) => [
          preparedId,
          repairEntry.record.id,
        ] as const),
      ]),
      forceAppendIds: new Set([
        ...reconciled.forceAppendIds,
        ...[...historicalRepairEntryByPreparedId.values()].map((repairEntry) =>
          repairEntry.record.id
        ),
      ]),
      records: deviceBatchPlan.preparedEvents.map((entry) => {
        const historicalRepair = historicalRepairEntryByPreparedId.get(entry.record.id);
        if (historicalRepair) {
          return historicalRepair.record;
        }
        const current = currentEventOwners.currentRecordByPreparedId.get(entry.record.id);
        if (current && persistenceProtectedPreparedEventIds.has(entry.record.id)) {
          return current;
        }
        return reconciledRecordByPreparedId.get(entry.record.id) ?? entry.record;
      }),
      retainedPreparedIds: new Set([
        ...reconciled.retainedPreparedIds,
        ...persistenceProtectedPreparedEventIds,
      ]),
    };
    const eventAppendPlan = await buildJsonlAppendPlan(vaultRoot, eventReconciliation.appendEntries, {
      dedupeWithinPlan: true,
      forceAppendIds: eventReconciliation.forceAppendIds,
      signal: options.signal,
    });
    const eventRecords = eventReconciliation.records;
    const canonicalIdByPreparedId = mapPreparedDeviceEventsToCanonicalIds(
      deviceBatchPlan.preparedEvents,
      eventRecords,
    );
    const appendedEventRecordIds = new Set(eventAppendPlan.appendedRecordIds);
    const appendedPreparedEventIds = new Set(
      [...eventReconciliation.appendRecordIdByPreparedRecordId.entries()]
        .filter(([, recordId]) => appendedEventRecordIds.has(recordId))
        .map(([preparedRecordId]) => preparedRecordId),
    );
    const associablePreparedEventIds = new Set([
      ...deviceBatchPlan.preparedEvents
        .filter((entry) =>
          baselineRetainedPreparedIds.has(entry.record.id)
          && hasAuthorizedCurrentDeviceEventOutput(
            currentEventOwners,
            entry.record.id,
          )
        )
        .map((entry) => entry.record.id),
      ...[...appendedPreparedEventIds].filter((preparedId) =>
        baselineRetainedPreparedIds.has(preparedId)
      ),
    ]);
    const canonicalEventRecords = eventRecords.filter((_, index) => {
      const preparedId = deviceBatchPlan.preparedEvents[index]?.record.id;
      return preparedId !== undefined && associablePreparedEventIds.has(preparedId);
    });
    const affectedSparseCalendarTargets = junctionSparseAffectedCalendarTargets(
      canonicalEventRecords,
      eventIdentityContext.index,
    );
    const affectedEventDayKeys = junctionSparseAffectedDayKeys(affectedSparseCalendarTargets);
    const persistenceEvidenceRolesByPreparedRecordId = new Map(
      deviceBatchPlan.preparedEvents
        .filter((entry) =>
          associablePreparedEventIds.has(entry.record.id)
          && acceptedEvidenceRolesByPreparedRecordId.has(entry.record.id)
        )
        .map((entry) => [
          entry.record.id,
          acceptedEvidenceRolesByPreparedRecordId.get(entry.record.id) ?? [],
        ]),
    );
    const persistencePreparedEvents = deviceBatchPlan.preparedEvents.filter((entry) =>
      associablePreparedEventIds.has(entry.record.id)
      && persistenceEvidenceRolesByPreparedRecordId.has(entry.record.id)
    );
    const hasAppendedOutputs = eventAppendPlan.appendedRecordIds.length > 0
      || sampleAppendPlan.appendedRecordIds.length > 0;
    const eventIdsByEvidenceRole = new Map<string, Set<string>>();
    for (const entry of deviceBatchPlan.preparedEvents) {
      const canonicalEventId = canonicalIdByPreparedId.get(entry.record.id);
      if (!canonicalEventId) {
        continue;
      }
      for (const role of persistenceEvidenceRolesByPreparedRecordId.get(entry.record.id) ?? []) {
        const eventIds = eventIdsByEvidenceRole.get(role) ?? new Set<string>();
        eventIds.add(canonicalEventId);
        eventIdsByEvidenceRole.set(role, eventIds);
      }
    }
    const appendedEventEvidenceRoles = new Set(
      [...appendedPreparedEventIds].flatMap((preparedId) =>
        persistenceEvidenceRolesByPreparedRecordId.get(preparedId) ?? []
      ),
    );
    // Appended-event support is retained regardless of novelty. A partial marker
    // still needs the real novelty result to decide whether to repair all parts.
    const evidenceInspectionStartedAt = performance.now();
    const novelty = await ingestInspection.inspectEvidence({
      includeReceipt: !hasAppendedOutputs,
      eventIdsByRole: eventIdsByEvidenceRole,
      sampleIds: new Set(sampleRecords.map((record) => record.id)),
    }, appendedEventEvidenceRoles, partialStoredDelivery() !== undefined);
    timing.ingestInspectionElapsedMs += Math.max(0, performance.now() - evidenceInspectionStartedAt);
    const hasNovelEvidence = novelty.parts.length > 0 || novelty.receiptIsNovel;
    const partialMarkerNeedsEvidenceRepair = partialStoredDelivery() !== undefined
      && hasNovelEvidence;
    const shouldPersistDelivery = hasAppendedOutputs
      || hasNovelEvidence
      || evidenceRepairRequired;
    const acceptedEvidenceRoles = new Set(
      [...persistenceEvidenceRolesByPreparedRecordId.values()].flat(),
    );
    const hasUnassociatedNovelEvidence = persistencePreparedEvents.length > 0
      && novelty.parts.some((part) => !acceptedEvidenceRoles.has(part.role));
    const preparedCanonicalEventIds = deviceBatchPlan.preparedEvents.map((entry) =>
      canonicalIdByPreparedId.get(entry.record.id) ?? entry.record.id
    );
    const hasSharedCanonicalEventOwner = new Set(preparedCanonicalEventIds).size
      !== preparedCanonicalEventIds.length;
    const novelEvidenceParts = new Set(novelty.parts);
    const retainedEvidenceParts = evidenceRepairRequired
      || partialMarkerNeedsEvidenceRepair
      || hasUnassociatedNovelEvidence
      || hasSharedCanonicalEventOwner
      ? deviceBatchPlan.preparedEvidenceParts
      : deviceBatchPlan.preparedEvidenceParts.filter((part) =>
          novelEvidenceParts.has(part) || appendedEventEvidenceRoles.has(part.role)
        );
    const retainedEvidenceRoles = new Set(retainedEvidenceParts.map((part) => part.role));
    const retainedEvidenceRolesByPreparedRecordId = new Map<string, readonly string[]>();
    for (const entry of deviceBatchPlan.preparedEvents) {
      retainedEvidenceRolesByPreparedRecordId.set(
        entry.record.id,
        (persistenceEvidenceRolesByPreparedRecordId.get(entry.record.id) ?? []).filter((role) =>
          retainedEvidenceRoles.has(role)
        ),
      );
    }
    const eventOutputs = buildIntegrationEventOutputs(
      shouldPersistDelivery ? persistencePreparedEvents : [],
      canonicalIdByPreparedId,
      retainedEvidenceRolesByPreparedRecordId,
    );
    const buildNoopResult = (): NoopDeviceBatchImportResult => ({
      ...(affectedEventDayKeys.length > 0
        ? { affectedEventDayKeys, affectedSparseCalendarTargets }
        : {}),
      applied: false,
      ingestId: null,
      ingestShardPath: null,
      provider: deviceBatchPlan.provider,
      accountId: deviceBatchPlan.accountId,
      importedAt: deviceBatchPlan.importedAt,
      events: canonicalEventRecords,
      samples: sampleRecords,
      eventShardPaths: eventTargetShardPaths,
      sampleShardPaths: sampleAppendPlan.targetShardPaths,
      evidencePartCount: deviceBatchPlan.preparedEvidenceParts.length,
      persistedEvidencePartCount: 0,
      auditPath: null,
    });
    return {
      affectedEventDayKeys,
      affectedSparseCalendarTargets,
      buildNoopResult,
      eventAppendPlan,
      eventOutputs,
      eventReconciliation,
      canonicalEventRecords,
      retainedEvidenceParts,
      shouldPersistDelivery,
    };
  };

  const exactState = inspectExactDeliveryState();
  if (exactState.authorizedStoredDelivery) {
    return buildExactNoopResult(exactState.authorizedStoredDelivery);
  }
  const persistence = await preparePersistence(exactState);
  const unresolvedBaselineMember = unresolvedBaselinePreparedIds.size > 0;
  const assertInspectionCanAuthorizeNoop = (): void => {
    if (
      unresolvedBaselineMember
      && (!ingestInspection.historyComplete || ingestInspection.unsafe)
    ) {
      throw new VaultError(
        "INTEGRATION_INGEST_EVENT_MAPPING_AMBIGUOUS",
        "Unresolved device event member has no authoritative exact-delivery inspection.",
      );
    }
  };
  if (!persistence.shouldPersistDelivery) {
    assertInspectionCanAuthorizeNoop();
    return persistence.buildNoopResult();
  }

  const {
    affectedEventDayKeys,
    affectedSparseCalendarTargets,
    buildNoopResult,
    eventAppendPlan,
    eventOutputs,
    eventReconciliation,
    canonicalEventRecords,
    retainedEvidenceParts,
  } = persistence;

  const currentImportIdOccupied = ingestInspection.entriesById.has(deviceBatchPlan.importId)
    || ingestInspection.invalidIds.has(deviceBatchPlan.importId);
  const finalAssociationImportId = buildAssociationImportId(eventOutputs);
  const evidenceWasFiltered = retainedEvidenceParts.length
    !== deviceBatchPlan.preparedEvidenceParts.length;
  const persistedImportId = evidenceWasFiltered
    ? incrementalEvidenceImportId
    : currentImportIdOccupied
      ? finalAssociationImportId
      : deviceBatchPlan.importId;
  const ingestRecord = buildIntegrationIngestRecord({
    id: persistedImportId,
    provider: deviceBatchPlan.provider,
    accountId: deviceBatchPlan.accountId,
    source: deviceBatchPlan.source,
    importedAt: deviceBatchPlan.importedAt,
    receipt: deviceBatchPlan.ingestReceipt,
    parts: retainedEvidenceParts,
    eventOutputs,
    eventIdsComplete: true,
    sampleIds: sampleRecords.map((record) => record.id),
    sampleIdsComplete: true,
    eventCount: eventOutputs.length,
    sampleCount: sampleRecords.length,
    provenance: deviceBatchPlan.provenance,
  });
  const finalIngestInspectionStartedAt = performance.now();
  ingestInspection = await ingestInspection.inspectIds([persistedImportId]);
  timing.ingestInspectionElapsedMs += Math.max(0, performance.now() - finalIngestInspectionStartedAt);
  timing.ingestInventoryCacheHit = ingestInspection.inventoryCacheHit;
  const ingestAppendPlan = buildIntegrationIngestAppendPlanFromInspection(
    [ingestRecord], ingestInspection, { allowArchivedShardAmendments: true },
  );
  const [ingestShardPath] = ingestAppendPlan.targetShardPaths;
  if (!ingestShardPath) {
    throw new VaultError(
      "INTEGRATION_INGEST_SHARD_INVALID",
      `No integration ingest shard was prepared for "${ingestRecord.id}".`,
    );
  }
  if (
    ingestAppendPlan.appendedIds.length === 0
    && eventAppendPlan.appendedRecordIds.length === 0
    && sampleAppendPlan.appendedRecordIds.length === 0
  ) {
    assertInspectionCanAuthorizeNoop();
    return buildNoopResult();
  }

  // Publication must finish atomically once started; only preparation yields.
  if (options.signal) {
    await yieldToEventLoop();
    options.signal.throwIfAborted();
  }
  const canonicalWriteStartedAt = performance.now();
  const result: ImportDeviceBatchResult = await runCanonicalWrite({
    vaultRoot,
    operationType: "device_batch_import",
    summary: `Import ${deviceBatchPlan.provider} device batch ${persistedImportId}`,
    occurredAt: deviceBatchPlan.effectiveOccurredAt,
    mutate: async ({ batch }) => {
      await stageIntegrationIngestAppendPlan(batch, ingestAppendPlan);
      await stageJsonlAppendPlan(batch, eventAppendPlan);
      await stageJsonlAppendPlan(batch, sampleAppendPlan);

      return {
        ...(affectedEventDayKeys.length > 0
          ? { affectedEventDayKeys, affectedSparseCalendarTargets }
          : {}),
        applied: true,
        ingestId: persistedImportId,
        ingestShardPath,
        provider: deviceBatchPlan.provider,
        accountId: deviceBatchPlan.accountId,
        importedAt: deviceBatchPlan.importedAt,
        events: canonicalEventRecords,
        samples: sampleRecords,
        eventShardPaths: [
          ...new Set([
            ...eventTargetShardPaths,
            ...eventAppendPlan.targetShardPaths,
          ]),
        ].sort(),
        sampleShardPaths: sampleAppendPlan.targetShardPaths,
        evidencePartCount: deviceBatchPlan.preparedEvidenceParts.length,
        persistedEvidencePartCount: retainedEvidenceParts.length,
        auditPath: null,
      };
    },
  });
  timing.canonicalWriteElapsedMs = Math.max(
    0,
    performance.now() - canonicalWriteStartedAt,
  );
  await ingestInspection.recordCommittedAppend(ingestAppendPlan.payloads);
  const publishedCache = cache.get(vaultRoot);
  if (publishedCache && eventAppendPlan.appendedRecordIds.length > 0) {
    // Only the append payloads represent rows actually published. Reconciliation
    // also returns unchanged owners and must never be used to advance this cache.
    cache.delete(vaultRoot);
    try {
      retainDeviceEventIdentityIndex(
        cache, vaultRoot, publishedCache.index,
        await tryBuildDeviceEventLedgerFingerprint(vaultRoot),
        [...publishedCache.pendingPayloads, ...eventAppendPlan.payloads],
      );
    } catch {
      // Cache failure cannot turn successful publication into an apparent failure.
    }
  }
  return result;
}

export interface ImportEventPayloadBatchInput {
  vaultRoot: string;
  payloads: readonly LooseRecord[];
  decisions?: never;
  rejectIfSourceRawRefAlreadyImported?: string;
  apply?: boolean;
  signal?: AbortSignal | null;
}

export interface ImportEventDecisionBatchInput {
  clinicalEvidence?: ClinicalUnitEvidence;
  receiptIdentity?: ClinicalChangeReceiptIdentity;
  vaultRoot: string;
  decisions: readonly LooseRecord[];
  payloads?: never;
  rejectIfSourceRawRefAlreadyImported?: never;
  apply?: boolean;
  signal?: AbortSignal | null;
}

export type ImportEventBatchInput = ImportEventPayloadBatchInput | ImportEventDecisionBatchInput;

type ImportEventBatchFailure = {
  index: number;
  message: string;
};

export interface ImportEventBatchResult {
  receipt?: ClinicalChangeReceipt;
  applied: boolean;
  receivedCount: number;
  createdCount: number;
  skippedExistingCount: number;
  supersededCount: number;
  retractedCount: number;
  eventIds: string[];
  retractedEventIds: string[];
  // Monthly event shards targeted by the batch, including shards where every
  // row was skipped as existing — same semantics as importDeviceBatch.
  eventShardPaths: string[];
  auditPath: string | null;
}

const EVENT_BATCH_FAILURE_REPORT_LIMIT = 20;

// importEventBatch is public API surface, so the batch-shape invariants live
// here rather than in CLI adapters: payloads must be a non-empty array of
// plain objects.
function normalizeImportEventBatchPayloads(
  value: unknown,
  signal?: AbortSignal | null,
): LooseRecord[] {
  if (!Array.isArray(value)) {
    throw new VaultError("EVENT_BATCH_INVALID", "Event batch payloads must be an array.");
  }

  if (value.length === 0) {
    throw new VaultError("EVENT_BATCH_EMPTY", "Event batch payloads must not be empty.");
  }

  return value.map((entry, index) => {
    signal?.throwIfAborted();
    return assertPlainObject<LooseRecord>(
      entry,
      "EVENT_BATCH_INVALID",
      `Event batch payload ${index + 1} must be a plain object.`,
    );
  });
}

function normalizeImportEventBatchDecisions(
  value: unknown,
  signal?: AbortSignal | null,
): LooseRecord[] {
  if (!Array.isArray(value)) {
    throw new VaultError("EVENT_BATCH_INVALID", "Event batch decisions must be an array.");
  }

  if (value.length === 0) {
    throw new VaultError("EVENT_BATCH_EMPTY", "Event batch decisions must not be empty.");
  }

  return value.map((entry, index) => {
    signal?.throwIfAborted();
    return assertPlainObject<LooseRecord>(
      entry,
      "EVENT_BATCH_INVALID",
      `Event batch decision ${index + 1} must be a plain object.`,
    );
  });
}

// Bulk canonical event import: every payload is validated through the same
// strict contract path as the single-event upsert before anything is staged,
// so one invalid payload rejects the whole batch. Valid rows reconcile on
// externalRef vault-wide (idempotent skip / in-place supersede on system +
// resourceType + resourceId + facet, even when a corrected occurredAt moves
// the row to another monthly shard) and land in one canonical write with one
// audit record. Dry-run by default; `apply` commits.
export async function importEventBatch(input: ImportEventBatchInput): Promise<ImportEventBatchResult> {
  const { vaultRoot, apply = false, signal } = input;
  signal?.throwIfAborted();
  const usesPayloads = "payloads" in input && input.payloads !== undefined;
  const usesDecisions = "decisions" in input && input.decisions !== undefined;
  if (usesPayloads === usesDecisions) {
    throw new VaultError(
      "EVENT_BATCH_INVALID",
      "Event batch must define exactly one of payloads or decisions.",
    );
  }
  const sourceRawRef = usesPayloads
    ? input.rejectIfSourceRawRefAlreadyImported?.trim()
    : undefined;
  if (usesPayloads && input.rejectIfSourceRawRefAlreadyImported !== undefined && !sourceRawRef) {
    throw new VaultError(
      "EVENT_BATCH_INVALID",
      "Event batch source raw reference must not be empty.",
    );
  }
  const receiptIdentity = usesDecisions ? input.receiptIdentity : undefined;
  let clinicalEvidence: ClinicalUnitEvidence | undefined;
  let invalidated: ReadonlyMap<string, number> | undefined;
  if (usesDecisions && receiptIdentity) {
    const history = await inspectClinicalChangeReceipt(vaultRoot, receiptIdentity);
    const completed = await replayOrCompleteEmptyClinicalImport(input, receiptIdentity, history.receipt);
    invalidated = history.invalidated;
    clinicalEvidence = input.clinicalEvidence;
    if (completed) return completed;
  }
  const normalizedRows = usesDecisions
    ? normalizeImportEventBatchDecisions(input.decisions, signal)
    : normalizeImportEventBatchPayloads(input.payloads, signal);
  const vault = await loadVault({ vaultRoot });
  const decisions: PreparedEventImportDecision[] = [];
  const failures: ImportEventBatchFailure[] = [];
  const recordedAt = new Date().toISOString();

  normalizedRows.forEach((row, index) => {
    signal?.throwIfAborted();
    try {
      if (!usesDecisions) {
        const record = buildPublicEventImportRecord(row, vault.metadata.timezone);
        decisions.push({
          action: "upsert",
          allowsKindReplacement: false,
          entry: { relativePath: toEventLedgerFile(record.occurredAt), record },
        });
        return;
      }

      const parsed = safeParseContract(eventImportDecisionSchema, row);
      if (!parsed.success) {
        throw new Error(parsed.errors.join("; "));
      }
      const decision: EventImportDecision = parsed.data;
      validateEventImportSourceOptions(decision);

      if (decision.action === "retract") {
        const markerRecord = buildPublicEventImportRecord({
          kind: "note",
          occurredAt: decision.externalRef.version,
          recordedAt,
          source: "import",
          title: "Retracted imported source record",
          note: decision.reason,
          noteType: EVENT_IMPORT_RETRACTION_MARKER_NOTE_TYPE,
          ...(decision.evidence ? { evidence: decision.evidence } : {}),
          externalRef: decision.externalRef,
        }, vault.metadata.timezone);
        decisions.push({
          action: "retract",
          externalRef: decision.externalRef,
          evidence: decision.evidence,
          reason: decision.reason,
          retractFacetPrefixes: decision.retractFacetPrefixes,
          retrievalRevision: decision.retrievalRevision,
          markerEntry: {
            relativePath: toEventLedgerFile(markerRecord.occurredAt),
            record: markerRecord,
          },
        });
        return;
      }

      const record = buildEventImportDecisionRecord(
        { ...decision.payload },
        vault.metadata.timezone,
      );
      decisions.push({
        action: "upsert",
        allowsKindReplacement: true,
        entry: { relativePath: toEventLedgerFile(record.occurredAt), record },
        ...(decision.expectedLatest ? { expectedLatest: decision.expectedLatest } : {}),
        sourceParent: decision.sourceParent,
        invalidateFacetPrefixes: decision.invalidateFacetPrefixes,
        retrievalRevision: decision.retrievalRevision,
      });
    } catch (error) {
      failures.push({
        index,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  if (failures.length > 0) {
    throw new VaultError(
      "EVENT_BATCH_INVALID",
      `${failures.length} of ${normalizedRows.length} event import decision(s) failed validation; nothing was imported.`,
      {
        failureCount: failures.length,
        failures: failures.slice(0, EVENT_BATCH_FAILURE_REPORT_LIMIT),
      },
    );
  }

  let sourceCompletionTargetId: string | null = null;
  if (sourceRawRef) {
    const invalidSourceIndexes = decisions.flatMap((decision, index) =>
      decision.action === "upsert"
      && decision.entry.record.kind === "activity_session"
      && decision.entry.record.externalRef === undefined
      && collectEventRawReferencePaths(decision.entry.record).includes(sourceRawRef)
        ? []
        : [index],
    );
    if (invalidSourceIndexes.length > 0) {
      throw new VaultError(
        "EVENT_BATCH_SOURCE_ROW_INVALID",
        "Every event in a source-guarded batch must be an externalRef-free activity session that references the guarded raw source; nothing was imported.",
        { indexes: invalidSourceIndexes.slice(0, EVENT_BATCH_FAILURE_REPORT_LIMIT) },
      );
    }

    const sourceState = await inspectWorkoutSourceImportStatus({
      vaultRoot,
      rawRef: sourceRawRef,
    });
    if (sourceState.status === "completed") {
      throw new VaultError(
        "EVENT_BATCH_SOURCE_ALREADY_IMPORTED",
        "The atomic workout import for this exact source already completed; nothing was imported.",
      );
    }
    if (sourceState.status === "partial_conflict") {
      throw new VaultError(
        "EVENT_BATCH_SOURCE_PARTIAL_CONFLICT",
        "This exact source has workout history without a whole-source completion receipt; nothing was imported. Resolve the partial import before retrying.",
      );
    }
    sourceCompletionTargetId = sourceState.completionTargetId;
  }

  return publishEventImportBatch({ vaultRoot, decisions, signal, receiptIdentity, clinicalEvidence, invalidated, sourceCompletionTargetId, apply });
}

async function replayOrCompleteEmptyClinicalImport(input: ImportEventDecisionBatchInput, identity: ClinicalChangeReceiptIdentity, saved: ClinicalChangeReceipt | null) {
  if (!input.apply || !Array.isArray(input.decisions)) {
    throw new VaultError("EVENT_BATCH_INVALID", "A change receipt requires an applied decision batch.");
  }
  const receivedCount = input.decisions.length;
  if (!saved && receivedCount > 0) return null;
  if (!saved) await loadVault({ vaultRoot: input.vaultRoot });
  const receipt = saved ?? await runCanonicalWrite({
    vaultRoot: input.vaultRoot, operationType: "event_batch_import", summary: "Complete empty clinical import",
    mutate: async ({ batch }) => stageClinicalChangeReceipt(batch, identity, [], [], input.clinicalEvidence
      ? await clinicalUnitPublication(input.vaultRoot, input.clinicalEvidence, { createdCount: 0, supersededCount: 0, retractedCount: 0 }, []) : undefined),
  });
  return { receipt, applied: false, receivedCount, createdCount: 0, supersededCount: 0, retractedCount: 0,
    skippedExistingCount: receivedCount, eventIds: [], retractedEventIds: [], eventShardPaths: [], auditPath: null };
}

// An undated typed fact's occurredAt is documentation time. FHIR source notes
// also print their fallback time in a generated paragraph before the provider
// JSON (in the first section for long notes), and an undated document receipt
// names it in one line. Preserve the provider text.
function clinicalReceiptContentKey(record: EventRecord): string {
  if (record.kind !== "note") return eventImportSourceSemanticContentKey(record);
  if (record.noteType === "clinical_fact" && record.clinicalFact?.clinicalDate === null) {
    return eventImportSourceSemanticContentKey({ ...record, occurredAt: "" });
  }
  if (!record.externalRef?.version || Date.parse(record.occurredAt) !== Date.parse(record.externalRef.version)) {
    return eventImportSourceSemanticContentKey(record);
  }
  const receipt = withoutRetrievalReceiptLine(record);
  if (receipt) return eventImportSourceSemanticContentKey(receipt);
  const text = record.sections?.[0]?.text ?? record.note;
  const observation = record.noteType === "fhir_observation_source";
  const history = record.noteType === `fhir_${record.externalRef.resourceType.replaceAll("-", "")}`
    && text?.startsWith("Provider ");
  if (!text || !(history || observation)) return eventImportSourceSemanticContentKey(record);
  const caption = observation ? "Source record timestamp" : "Record retrieved";
  const paragraph = `\n\n${caption}: ${record.occurredAt}. Clinical event date is not available.\n\n`;
  if (!text.includes(paragraph)) return eventImportSourceSemanticContentKey(record);
  const normalized = text.replace(paragraph, "\n\n");
  const body = record.sections ? { sections: [{ ...record.sections[0]!, text: normalized }, ...record.sections.slice(1)] } : { note: normalized };
  return eventImportSourceSemanticContentKey({ ...record, ...body, occurredAt: "" });
}

// An undated document receipt names the retrieval it was read in.
function withoutRetrievalReceiptLine(record: EventRecord): EventRecord | null {
  const line = `\nRecord timestamp describes the retrieval revision: ${record.occurredAt}.`;
  return record.kind === "note" && record.noteType === "clinical-document-receipt" && record.note?.includes(line)
    ? { ...record, note: record.note.replace(line, ""), occurredAt: "" } : null;
}

const OBSERVATION_SOURCE_NOTE_PREFIX =
  "Original source observation. Values and codes are preserved without metric normalization or inferred units.\n\n";
const SPLIT_SOURCE_NOTE_PLACEHOLDER =
  "The complete provider record is retained in the ordered sections below.";
const EPIC_FHIR_EXTERNAL_REF_SYSTEM = /^epic-fhir-[a-f0-9]{64}-[a-f0-9]{64}$/u;

function observationSourceNoteBody(record: Extract<EventRecord, { kind: "note" }>): string | null {
  if (!record.sections) return record.note ?? null;
  const generatedSections = record.note === SPLIT_SOURCE_NOTE_PLACEHOLDER
    && record.sections.every((section, index) => section.kind === "other" && section.heading === `Provider record — part ${index + 1}`);
  return generatedSections ? record.sections.map((section) => section.text).join("") : null;
}

/** Patch a fixed-length character range inside a single-note or split-section body without changing any section boundary. */
function replaceRangeInNoteBody(
  record: Extract<EventRecord, { kind: "note" }>,
  start: number,
  end: number,
  replacement: string,
): Extract<EventRecord, { kind: "note" }> {
  if (!record.sections) {
    return { ...record, note: `${record.note.slice(0, start)}${replacement}${record.note.slice(end)}` };
  }
  let cursor = 0;
  const sections = record.sections.map((section) => {
    const sectionStart = cursor;
    const sectionEnd = cursor + section.text.length;
    cursor = sectionEnd;
    if (sectionEnd <= start || sectionStart >= end) return section;
    const overlapStart = Math.max(start, sectionStart);
    const overlapEnd = Math.min(end, sectionEnd);
    const localStart = overlapStart - sectionStart;
    const localEnd = overlapEnd - sectionStart;
    const slice = replacement.slice(overlapStart - start, overlapEnd - start);
    return { ...section, text: `${section.text.slice(0, localStart)}${slice}${section.text.slice(localEnd)}` };
  });
  return { ...record, sections };
}

function epicObservationSourceNoteJson(
  record: EventRecord,
): { noteRecord: Extract<EventRecord, { kind: "note" }>; json: string; version: string; system: string } | null {
  if (record.kind !== "note" || record.noteType !== "fhir_observation_source") return null;
  const system = record.externalRef?.system;
  const version = record.externalRef?.version;
  if (!system || !version || !EPIC_FHIR_EXTERNAL_REF_SYSTEM.test(system)) return null;
  const body = observationSourceNoteBody(record);
  if (!body?.startsWith(OBSERVATION_SOURCE_NOTE_PREFIX)) return null;
  return { noteRecord: record, json: body.slice(OBSERVATION_SOURCE_NOTE_PREFIX.length), version, system };
}

// Retrieval-dated Epic FHIR Smoking Status source notes embed the provider JSON verbatim.
// Patch only the exact 10-char `effectivePeriod.end` stamp on a verified forward retrieval
// progression so member edits to `meta`, whitespace, formatting, or section boundaries never match.
function rereadsRetrievalDatedEpicSmokingObservationNote(latest: EventRecord, incoming: EventRecord): boolean {
  const earlier = epicObservationSourceNoteJson(latest);
  const later = epicObservationSourceNoteJson(incoming);
  if (!earlier || !later || earlier.system !== later.system) return false;
  const latestStamp = extractEpicSmokingPeriodEndStamp(earlier.json, { fetchedAt: earlier.version, sourceSystem: "epic-fhir" });
  const incomingStamp = extractEpicSmokingPeriodEndStamp(later.json, { fetchedAt: later.version, sourceSystem: "epic-fhir" });
  if (!latestStamp || !incomingStamp
    || latestStamp.valueStart === undefined || latestStamp.valueEnd === undefined
    || !isEligibleEpicSmokingPeriodEndProgression(latestStamp, incomingStamp)) {
    return false;
  }
  const patchedLatest = replaceRangeInNoteBody(
    earlier.noteRecord,
    OBSERVATION_SOURCE_NOTE_PREFIX.length + latestStamp.valueStart,
    OBSERVATION_SOURCE_NOTE_PREFIX.length + latestStamp.valueEnd,
    incomingStamp.end,
  );
  return clinicalReceiptContentKey(patchedLatest) === clinicalReceiptContentKey(incoming);
}

function clinicalChangeForAppend({ record, previous }: EventImportAppendEntry, invalidated?: ReadonlyMap<string, number>): ClinicalRecordChange | null {
  if (previous === undefined) return null;
  const savedBefore = previous && !isDeletedEventSpineRecord(previous) && !isClinicalBookkeepingNote(previous);
  const savedAfter = !isDeletedEventSpineRecord(record) && !isClinicalBookkeepingNote(record);
  if (!savedAfter && !savedBefore) return null;
  const reasserted = previous && invalidated?.get(previous.id) === eventSpineRevision(previous);
  if (savedAfter && previous && (savedBefore || reasserted) && clinicalReceiptContentKey(previous) === clinicalReceiptContentKey(record)) return null;
  if (!record.externalRef) throw new VaultError("EVENT_BATCH_INVALID", "Clinical changes require source provenance.");
  const action = savedAfter ? (savedBefore ? "superseded" : "created") : "retracted";
  return { action, eventId: record.id, revision: eventSpineRevision(record), externalRef: record.externalRef };
}

async function publishEventImportBatch({ vaultRoot, decisions, signal, receiptIdentity, clinicalEvidence, invalidated, sourceCompletionTargetId, apply }: {
  vaultRoot: string;
  decisions: PreparedEventImportDecision[];
  signal?: AbortSignal | null;
  clinicalEvidence?: ClinicalUnitEvidence;
  receiptIdentity?: ClinicalChangeReceiptIdentity;
  sourceCompletionTargetId: string | null;
  invalidated?: ReadonlyMap<string, number>;
  apply: boolean;
}): Promise<ImportEventBatchResult> {
  signal?.throwIfAborted();
  const changes: ClinicalRecordChange[] = [];
  const invalidatedFacets: { eventId: string; revision: number }[] = [];
  const reconciliation = await reconcileEventImportDecisionsByExternalRef(vaultRoot, decisions, signal);
  const appendPlan = await buildJsonlAppendPlan(vaultRoot, reconciliation.appendEntries, {
    onAppend: receiptIdentity && ((entry) => {
      if (entry.invalidatesFacet) invalidatedFacets.push({ eventId: entry.record.id, revision: eventSpineRevision(entry.record) });
      const change = clinicalChangeForAppend(entry, invalidated);
      if (change) changes.push(change);
    }),
    dedupeWithinPlan: true,
    forceAppendIds: reconciliation.forceAppendIds,
    signal,
  });
  signal?.throwIfAborted();
  // Target shards come from the prepared rows (pre-reconcile), matching
  // importDeviceBatch: an all-skipped batch still reports the shards it
  // evaluated.
  const appendedCount = appendPlan.appendedRecordIds.length;
  const counts = {
    receivedCount: decisions.length,
    createdCount: reconciliation.createdCount,
    skippedExistingCount: reconciliation.skippedExistingCount,
    supersededCount: reconciliation.supersededCount,
    retractedCount: reconciliation.retractedCount,
    eventIds: reconciliation.eventIds,
    retractedEventIds: reconciliation.retractedEventIds,
  };

  if (!apply || (appendedCount === 0 && !receiptIdentity)) {
    return {
      applied: false,
      ...counts,
      eventShardPaths: reconciliation.eventShardPaths,
      auditPath: null,
    };
  }

  const occurredAt = earliestTimestamp(
    reconciliation.appendEntries.map((entry) => entry.record.occurredAt),
  );

  signal?.throwIfAborted();
  return runCanonicalWrite({
    vaultRoot,
    operationType: "event_batch_import",
    summary: `Import event batch with ${decisions.length} decision(s)`,
    occurredAt,
    mutate: async ({ batch }) => {
      await stageJsonlAppendPlan(batch, appendPlan);
      const publication = clinicalEvidence ? await clinicalUnitPublication(vaultRoot, clinicalEvidence, {
        createdCount: counts.createdCount, supersededCount: counts.supersededCount, retractedCount: counts.retractedCount,
      }, changes, new Set(reconciliation.appendEntries.flatMap(({ record }) =>
        record.externalRef && !isDeletedEventSpineRecord(record) ? [clinicalRefKey(record.externalRef)] : []))) : undefined;
      const receipt = receiptIdentity ? await stageClinicalChangeReceipt(batch, receiptIdentity, changes, invalidatedFacets, publication) : undefined;
      if (appendedCount === 0) return { receipt, ...counts, applied: false, eventShardPaths: reconciliation.eventShardPaths, auditPath: null };
      const audit = await emitAuditRecord({
        vaultRoot,
        batch,
        action: "event_upsert",
        commandName: sourceCompletionTargetId
          ? WORKOUT_SOURCE_IMPORT_AUDIT_COMMAND
          : "core.importEventBatch",
        summary: `Imported event batch: ${counts.createdCount} created, ` +
          `${counts.supersededCount} superseded, ` +
          `${counts.retractedCount} retracted, ` +
          `${counts.skippedExistingCount} skipped existing of ${counts.receivedCount} received.`,
        occurredAt,
        files: appendPlan.appendedShardPaths,
        targetIds: [
          ...(sourceCompletionTargetId ? [sourceCompletionTargetId] : []),
          ...new Set(appendPlan.appendedRecordIds),
        ].slice(0, AUDIT_TARGET_ID_LIMIT),
      });

      return {
        ...(receipt ? { receipt } : {}),
        applied: true,
        ...counts,
        eventShardPaths: reconciliation.eventShardPaths,
        auditPath: audit.relativePath,
      };
    },
  });
}

function assertDeviceSampleRowLimit(sampleCount: number): void {
  if (sampleCount <= MAX_DEVICE_PROVIDER_SAMPLE_ROWS_DEFAULT) {
    return;
  }

  throw new VaultError(
    DENSE_DEVICE_TELEMETRY_NOT_ALLOWED_CODE,
    "Device provider imports must keep dense telemetry as raw evidence and emit compact product facts.",
    {
      codeAliases: [DENSE_DEVICE_SAMPLES_NOT_ALLOWED_LEGACY_CODE],
      legacyCode: DENSE_DEVICE_SAMPLES_NOT_ALLOWED_LEGACY_CODE,
      maxAllowed: MAX_DEVICE_PROVIDER_SAMPLE_ROWS_DEFAULT,
      sampleCount,
    },
  );
}
