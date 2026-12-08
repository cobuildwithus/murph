import { lstat } from "node:fs/promises";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { stageMealPhotoDeletion } from "./meal-photo-files.ts";
import type { EventRecord } from "@murphai/contracts";
import {
  collectEventRawReferencePaths,
  EVENT_KINDS,
  eventRecordSchema,
  isStrictIsoDate,
  publicEventImportJsonlRowPayloadSchemasByKind,
} from "@murphai/contracts";
import { startCliPhase, timeCliPhase } from "@murphai/runtime-state/node/cli-timing";

import { emitAuditRecord } from "../../audit.ts";
import { VAULT_LAYOUT } from "../../constants.ts";
import {
  assertNoLegacyRelatedIds,
  normalizeCanonicalEventLinks,
} from "../../event-links.ts";
import { VaultError } from "../../errors.ts";
import { startEventOwnerOperation, withEventOwnerScanTiming } from "../../event-owner-timing.ts";
import {
  listEventLedgerShardPaths,
  listEventLedgerShardSources,
  readEventLedgerShardRecords,
  type EventLedgerShardFileVersion,
  type EventLedgerShardSource,
} from "../../event-ledger-storage.ts";
import { resolveVaultPath } from "../../path-safety.ts";
import {
  buildEventSpineEnvelope,
  buildEventSpineLifecycle,
  compareEventSpineEntries,
  eventSpineRevision,
  isDeletedEventSpineRecord,
  parseEventSpineAttachments,
  parseEventSpineEvidence,
  selectLatestEventSpineEntry,
} from "../../history/event-spine.ts";
import { toMonthlyShardRelativePath } from "../../jsonl.ts";
import { withCanonicalWriteLock } from "../../operations/canonical-write-lock.ts";
import { loadVault } from "../../vault.ts";
import {
  compactObject,
  normalizeOptionalText,
  normalizeTimestampInput,
  runLoadedCanonicalWrite,
  uniqueTrimmedStringList,
  validateContract,
} from "../shared.ts";
import { isCaptureLookupBackedEvent } from "./capture-lookup.ts";
import {
  buildTypedEventRecord,
  normalizeDraftEventId,
  PUBLIC_EVENT_WRITE_KIND_LIST,
  requireText,
  valueAsString,
  type EventLifecycle,
  type PublicEventDraft,
  type PublicWritableEventKind,
} from "./drafts.ts";

type JsonObject = Record<string, unknown>;

export interface LoadedEventLedgerShard {
  relativePath: string;
  matchingRecords: EventRecord[];
}

export type MatchedEventRecord = {
  relativePath: string;
  record: EventRecord;
};

export interface UpsertEventPayloadInput {
  vaultRoot: string;
  payload: JsonObject;
  allowSpecializedKindRewrite?: boolean;
  expectedRevision?: number;
}

export interface UpsertEventDraftInput {
  vaultRoot: string;
  draft: PublicEventDraft;
  allowSpecializedKindRewrite?: boolean;
  expectedRevision?: number;
}

export type UpsertEventInput = UpsertEventPayloadInput | UpsertEventDraftInput;

export interface DeleteEventInput {
  vaultRoot: string;
  eventId: string;
  expectedRevision?: number;
}

export interface ReadEventInput {
  vaultRoot: string;
  eventId: string;
}

export interface ReadOwnedEventInput {
  vaultRoot: string;
  kind: "document" | "meal";
  ownerId: string;
}

export interface FindEventByExternalRefInput {
  vaultRoot: string;
  system: string;
  resourceType: string;
  resourceId: string;
  version?: string;
  /** null selects the facet-free parent; undefined keeps the existing wildcard lookup. */
  facet?: string | null;
  includeDeleted?: boolean;
}

export interface FindEventsByRawRefsInput {
  vaultRoot: string;
  rawRefs: readonly string[];
  system?: string;
  resourceType?: string;
}

export interface EventRawRefMatch {
  attachment: EventRecord;
  latest: EventRecord;
}

export interface UpsertEventResult {
  eventId: string;
  ledgerFile: string;
  created: boolean;
  event: EventRecord;
}

export interface ReadEventResult {
  eventId: string;
  ledgerFile: string;
  event: EventRecord;
}

export interface DeleteEventResult {
  eventId: string;
  kind: EventRecord["kind"];
  retainedPaths: string[];
  deleted: true;
}

export function buildDeletedEventTombstone(
  record: EventRecord,
  recordedAt: Date,
): EventRecord {
  return validateContract(
    eventRecordSchema,
    compactObject({
      ...record,
      recordedAt: recordedAt.toISOString(),
      lifecycle: buildEventSpineLifecycle(eventSpineRevision(record) + 1, "deleted"),
    }),
    "EVENT_CONTRACT_INVALID",
    "Deleted event tombstone is invalid.",
  );
}

const RESERVED_EVENT_KEYS = new Set([
  "schemaVersion",
  "id",
  "eventId",
  "kind",
  "occurredAt",
  "recordedAt",
  "dayKey",
  "timeZone",
  "source",
  "title",
  "note",
  "tags",
  "experimentSlug",
  "links",
  "rawRefs",
  "evidence",
  "lifecycle",
]);

const PUBLIC_EVENT_WRITE_KINDS = new Set<EventRecord["kind"]>(PUBLIC_EVENT_WRITE_KIND_LIST);

function isPublicEventWriteKind(kind: EventRecord["kind"]): kind is PublicWritableEventKind {
  return PUBLIC_EVENT_WRITE_KINDS.has(kind);
}

function formatZodIssuePath(path: readonly (string | number | symbol)[]): string {
  return path.map((segment) => String(segment)).join(".");
}
const SUPPORTED_EVENT_KINDS = new Set<string>(EVENT_KINDS);

function normalizeEventId(payload: JsonObject): string | undefined {
  const value = payload.id !== undefined ? payload.id : payload.eventId;
  if (value === undefined) {
    return undefined;
  }

  const normalized = normalizeOptionalText(value);
  if (!normalized) {
    throw new VaultError(
      "EVENT_CONTRACT_INVALID",
      "Event payload requires a valid canonical id when identity is supplied.",
      { errors: ["$.id: Expected a non-empty canonical event id."] },
    );
  }

  return normalized;
}

function eventSpecificFields(payload: JsonObject): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key, value]) => !RESERVED_EVENT_KEYS.has(key) && value !== undefined,
    ),
  );
}

function normalizeEventKind(payload: JsonObject): EventRecord["kind"] {
  const kind = valueAsString(payload.kind);
  if (!kind || !SUPPORTED_EVENT_KINDS.has(kind)) {
    throw new VaultError("EVENT_KIND_INVALID", "Event payload requires a supported kind.");
  }

  return kind as EventRecord["kind"];
}

function dateOnlyInputDayKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return isStrictIsoDate(trimmed) ? trimmed : undefined;
}

function buildEventRecord(
  payload: JsonObject,
  fallbackTimeZone?: string,
  lifecycle?: EventLifecycle,
): EventRecord {
  const kind = normalizeEventKind(payload);
  const eventTimeZone = valueAsString(payload.timeZone);
  const occurredAt = normalizeTimestampInput(payload.occurredAt);
  if (!occurredAt) {
    throw new VaultError("EVENT_OCCURRED_AT_MISSING", "Event payload requires occurredAt.");
  }
  const attachments = parseEventSpineAttachments(payload.attachments);
  assertNoLegacyRelatedIds({
    value: payload.relatedIds,
    errorCode: "EVENT_CONTRACT_INVALID",
    errorMessage: "Event payload relatedIds is no longer supported; use links.",
  });
  const canonicalLinks = normalizeCanonicalEventLinks({
    value: payload.links,
    errorCode: "EVENT_CONTRACT_INVALID",
    errorMessage: "Event payload links must contain objects with type and targetId fields.",
  });

  return validateContract(
    eventRecordSchema,
    compactObject({
      ...buildEventSpineEnvelope({
        id: normalizeEventId(payload),
        occurredAt,
        recordedAt: normalizeTimestampInput(payload.recordedAt),
        dayKey: valueAsString(payload.dayKey) ?? dateOnlyInputDayKey(payload.occurredAt),
        timeZone: eventTimeZone,
        fallbackTimeZone,
        source: valueAsString(payload.source),
        title: requireText(payload.title, "Event payload requires a title."),
        note: normalizeOptionalText(valueAsString(payload.note)) ?? undefined,
        tags: uniqueTrimmedStringList(payload.tags) ?? undefined,
        experimentSlug: valueAsString(payload.experimentSlug),
        links: canonicalLinks,
        rawRefs: uniqueTrimmedStringList(payload.rawRefs) ?? undefined,
        evidence: parseEventSpineEvidence(payload.evidence),
        attachments,
        lifecycle,
      }),
      kind,
      ...eventSpecificFields(payload),
    }),
    "EVENT_CONTRACT_INVALID",
    `Event payload for kind "${kind}" is invalid.`,
  );
}

export function workoutAttestation(record: EventRecord) {
  const stamp = record.dataOrigin?.normalizerVersion;
  return stamp && ["junction-workout.v2", "junction-reported-run.v1", "oura-workout.v1", "whoop-typed-workout.v1"].includes(stamp) ? stamp : undefined;
}

export function withoutWorkoutAttestation(record: EventRecord): EventRecord {
  if (!workoutAttestation(record) || !record.dataOrigin) return record;
  const { normalizerVersion: _stamp, ...dataOrigin } = record.dataOrigin;
  return { ...record, dataOrigin };
}

export function revokeWorkout(record: EventRecord): EventRecord {
  const clean = withoutWorkoutAttestation(record);
  if (clean.kind !== "activity_session" || !clean.workout || !clean.externalRef || !["whoop", "oura", "junction"].includes(clean.externalRef.system)) return clean;
  return { ...clean, workout: { ...clean.workout, deviceWorkoutRevoked: true } };
}

// Validates one canonical event payload through the same contract path as the
// single-event upsert, gated to the public-write kinds, without touching the
// ledger. Batch import builds records up front so an invalid payload can
// reject the whole batch before any write. Explicit event ids are rejected:
// externalRef is the only re-import identity for bulk import (reconciled
// vault-wide), so a caller-picked id could only bypass that reconcile and
// mint a colliding revision-1 copy of an existing event.
export function buildPublicEventImportRecord(
  payload: JsonObject,
  fallbackTimeZone?: string,
): EventRecord {
  const kind = normalizeEventKind(payload);

  if (!isPublicEventWriteKind(kind)) {
    throw new VaultError(
      "EVENT_KIND_INVALID",
      `Event kind "${kind}" is not supported by generic event import.`,
    );
  }

  if (normalizeEventId(payload) !== undefined) {
    throw new VaultError(
      "EVENT_ID_NOT_ALLOWED",
      "Bulk event import payloads must not carry an explicit event id; re-import identity comes from externalRef.",
    );
  }

  const payloadSchema = publicEventImportJsonlRowPayloadSchemasByKind[kind];
  const payloadResult = payloadSchema.safeParse(payload);
  if (!payloadResult.success) {
    const errors = payloadResult.error.issues.map((issue) => {
      const path = formatZodIssuePath(issue.path);
      return path ? `${path}: ${issue.message}` : issue.message;
    });
    throw new VaultError(
      "EVENT_IMPORT_PAYLOAD_INVALID",
      `Bulk event import payload failed validation: ${errors.join("; ")}`,
      { errors },
    );
  }

  return withoutWorkoutAttestation(buildEventRecord(payload, fallbackTimeZone));
}

// Import decisions are produced by trusted domain owners after their own
// evidence validation and validated against the decision payload schema.
export function buildEventImportDecisionRecord(
  payload: JsonObject,
  fallbackTimeZone?: string,
): EventRecord {
  return withoutWorkoutAttestation(buildEventRecord(payload, fallbackTimeZone));
}

export function toEventLedgerFile(occurredAt: string): string {
  return toMonthlyShardRelativePath(
    VAULT_LAYOUT.eventLedgerDirectory,
    occurredAt,
    "occurredAt",
  );
}

function isMatchingEventId(record: unknown, eventId: string): record is JsonObject & { id: string } {
  return (
    typeof record === "object" &&
    record !== null &&
    typeof (record as { id?: unknown }).id === "string" &&
    (record as { id: string }).id === eventId
  );
}

function validateStoredEventRecord(record: JsonObject): EventRecord {
  return validateContract(
    eventRecordSchema,
    record,
    "EVENT_CONTRACT_INVALID",
    "Stored event record is invalid.",
    { stage: "read" },
  );
}

function externalRefMatches(record: { externalRef?: unknown }, input: FindEventByExternalRefInput): boolean {
  if (!record.externalRef || typeof record.externalRef !== "object" || Array.isArray(record.externalRef)) {
    return false;
  }
  const externalRef = record.externalRef as Record<string, unknown>;

  return externalRef.system === input.system &&
    externalRef.resourceType === input.resourceType &&
    externalRef.resourceId === input.resourceId &&
    revisionMatches(externalRef, input);
}

function revisionMatches(revision: { version?: unknown; facet?: unknown }, input: FindEventByExternalRefInput): boolean {
  return (input.version === undefined || revision.version === input.version) &&
    (input.facet === undefined || (input.facet === null ? revision.facet === undefined : revision.facet === input.facet));
}

export async function findEventByExternalRef(
  input: FindEventByExternalRefInput,
): Promise<EventRecord | null> {
  return (await findEventsByExternalRefs({ vaultRoot: input.vaultRoot, refs: [input] }))[0] ?? null;
}

const externalIdentityKey = (ref: unknown): string => {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return "";
  const value = ref as Record<string, unknown>;
  return JSON.stringify([value.system, value.resourceType, value.resourceId]);
};

/**
 * One ledger shard's event ids, and the revisions under each external
 * identity, as the shard's file stood when it was read. A lookup reads a shard
 * again only once its file has changed, so repeated lookups between writes do
 * not parse the whole ledger. Any write changes the file's change time, and a
 * replaced file has a new inode. A revision without an event id keeps its row,
 * so a lookup it matches still fails validation.
 */
type IdentityRevision = { id?: string; row?: JsonObject; version: unknown; facet: unknown; admitted: boolean };
type ShardIdentityIndex = { stamp: string; size: number; ids: ReadonlySet<string>; byIdentity: ReadonlyMap<string, readonly IdentityRevision[]> };
const shardIdentityIndexes = new Map<string, ShardIdentityIndex>();
// Bounds what indexes retain; past it, older indexes are dropped and read again.
const MAX_INDEXED_ROWS = 250_000;
let indexedRows = 0;

async function readShardIdentityIndex(vaultRoot: string, source: EventLedgerShardSource): Promise<ShardIdentityIndex> {
  const absolutePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
  // Stamp before the read: a write in between only makes the next lookup read
  // again. Only a regular file is kept, so the reader checks anything else.
  const stats = await lstat(absolutePath, { bigint: true }).catch(() => null);
  const stamp = stats?.isFile() ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}` : null;
  const cached = shardIdentityIndexes.get(absolutePath);
  if (stamp && cached?.stamp === stamp) return cached;
  const ids = new Set<string>();
  const byIdentity = new Map<string, IdentityRevision[]>();
  let size = 0;
  for (const row of await readEventLedgerShardRecords({ vaultRoot, relativePath: source.logicalPath })) {
    const id = typeof row.id === "string" ? row.id : undefined;
    if (id) ids.add(id);
    const identity = externalIdentityKey(row.externalRef);
    if (!identity) continue;
    const { version, facet } = row.externalRef as JsonObject;
    const revision = { ...(id ? { id } : { row: row as JsonObject }), version, facet, admitted: !(row.lifecycle && typeof row.lifecycle === "object" && "state" in row.lifecycle && row.lifecycle.state === "deleted") };
    const bucket = byIdentity.get(identity);
    if (bucket) bucket.push(revision);
    else byIdentity.set(identity, [revision]);
    size++;
  }
  const index = { stamp: stamp ?? "", size: size + ids.size, ids, byIdentity };
  if (cached) {
    shardIdentityIndexes.delete(absolutePath);
    indexedRows -= cached.size;
  }
  if (stamp && index.size <= MAX_INDEXED_ROWS) {
    if (indexedRows + index.size > MAX_INDEXED_ROWS) {
      shardIdentityIndexes.clear();
      indexedRows = 0;
    }
    shardIdentityIndexes.set(absolutePath, index);
    indexedRows += index.size;
  }
  return index;
}

/** All physical ids ever bound to each requested parent, including replaced and edited events. */
export async function historicalClinicalParentIds(vaultRoot: string, refs: readonly { system: string; resourceType: string; resourceId: string; version?: string }[]) {
  const ids = refs.map(() => new Set<string>());
  if (!refs.length) return ids;
  for (const shard of await listEventLedgerShardSources(vaultRoot)) {
    const index = await readShardIdentityIndex(vaultRoot, shard);
    refs.forEach((ref, i) => {
      for (const revision of index.byIdentity.get(externalIdentityKey(ref)) ?? []) {
        if (revision.id && revision.facet === undefined && (ref.version === undefined || (revision.admitted && ref.version === revision.version))) ids[i]!.add(revision.id);
      }
    });
  }
  return ids;
}

/** The events with a revision matching one of the requests, as a full scan would choose them. */
async function externalRefCandidates(vaultRoot: string, requests: ReadonlyMap<string, readonly FindEventByExternalRefInput[]>): Promise<Set<string>> {
  const candidateIds = new Set<string>();
  for (const source of await listEventLedgerShardSources(vaultRoot)) {
    const index = await readShardIdentityIndex(vaultRoot, source);
    for (const [identity, bucket] of requests) {
      for (const revision of index.byIdentity.get(identity) ?? []) {
        if (!bucket.some((request) => revisionMatches(revision, request))) continue;
        candidateIds.add(revision.id ?? validateStoredEventRecord(revision.row!).id);
      }
    }
  }
  return candidateIds;
}

/**
 * Resolve a bounded caller batch. Candidates are the events with a revision
 * matching a request; the latest revision of each, read only from the shards
 * that hold it, must still match.
 */
export async function findEventsByExternalRefs(input: {
  vaultRoot: string;
  refs: readonly Omit<FindEventByExternalRefInput, "vaultRoot">[];
}): Promise<Array<EventRecord | null>> {
  if (input.refs.length === 0) return [];
  const requests = new Map<string, FindEventByExternalRefInput[]>();
  for (const ref of input.refs) {
    const request = { ...ref, vaultRoot: input.vaultRoot };
    const bucket = requests.get(externalIdentityKey(ref)) ?? [];
    bucket.push(request);
    requests.set(externalIdentityKey(ref), bucket);
  }
  const candidateIds = await externalRefCandidates(input.vaultRoot, requests);
  if (candidateIds.size === 0) return input.refs.map(() => null);
  const candidates = [...candidateIds];
  // Each id is one pass over an archive's text, so a large batch parses it instead.
  const containing = candidates.length <= 64 ? candidates : undefined;
  const latestByCandidateId = new Map<string, MatchedEventRecord>();
  for (const source of await listEventLedgerShardSources(input.vaultRoot)) {
    // Listed and stamped again, so a shard written since the candidates were found is read.
    const index = await readShardIdentityIndex(input.vaultRoot, source);
    if (!candidates.some((id) => index.ids.has(id))) continue;
    const relativePath = source.logicalPath;
    for (const rawRecord of await readEventLedgerShardRecords({ vaultRoot: input.vaultRoot, relativePath, ...(containing ? { containing } : {}) })) {
      if (typeof rawRecord.id !== "string" || !candidateIds.has(rawRecord.id)) continue;
      const entry = { relativePath, record: validateStoredEventRecord(rawRecord as JsonObject) };
      const latest = latestByCandidateId.get(entry.record.id);
      if (!latest || compareEventSpineEntries(latest, entry) < 0) latestByCandidateId.set(entry.record.id, entry);
    }
  }
  const latestByIdentity = new Map<string, MatchedEventRecord[]>();
  for (const entry of latestByCandidateId.values()) {
    const ref = entry.record.externalRef;
    if (!ref) continue;
    const bucket = latestByIdentity.get(externalIdentityKey(ref)) ?? [];
    bucket.push(entry);
    latestByIdentity.set(externalIdentityKey(ref), bucket);
  }
  return input.refs.map((ref) => {
    const matching = (latestByIdentity.get(externalIdentityKey(ref)) ?? []).filter((entry) =>
      externalRefMatches(entry.record, { ...ref, vaultRoot: input.vaultRoot }));
    const live = matching.filter((entry) => !isDeletedEventSpineRecord(entry.record));
    const latest = selectLatestEventSpineEntry(live.length > 0 ? live : matching);
    return !latest || (!ref.includeDeleted && isDeletedEventSpineRecord(latest.record)) ? null : latest.record;
  });
}

function rawRefMatches(record: EventRecord, rawRef: string, input: FindEventsByRawRefsInput): boolean {
  return collectEventRawReferencePaths(record).includes(rawRef)
    && (input.system === undefined || record.externalRef?.system === input.system)
    && (input.resourceType === undefined || record.externalRef?.resourceType === input.resourceType);
}

export async function findEventsByRawRefs(
  input: FindEventsByRawRefsInput,
): Promise<EventRawRefMatch[][]> {
  if (input.rawRefs.length > 100) {
    throw new ContractValidationError("Event raw-reference lookup is limited to 100 references.");
  }
  if (input.rawRefs.length === 0) {
    return [];
  }

  const relativePaths = await listEventLedgerShardPaths(input.vaultRoot);
  const refIndexesByRawRef = new Map<string, number[]>();
  const attachmentsByRefIndex = input.rawRefs.map(
    () => new Map<string, MatchedEventRecord>(),
  );
  input.rawRefs.forEach((rawRef, index) => {
    const indexes = refIndexesByRawRef.get(rawRef) ?? [];
    indexes.push(index);
    refIndexesByRawRef.set(rawRef, indexes);
  });

  for (const relativePath of relativePaths) {
    const records = await readEventLedgerShardRecords({ vaultRoot: input.vaultRoot, relativePath });
    for (const rawRecord of records) {
      const record = validateStoredEventRecord(rawRecord as JsonObject);
      for (const rawRef of collectEventRawReferencePaths(record)) {
        for (const refIndex of refIndexesByRawRef.get(rawRef) ?? []) {
          if (rawRefMatches(record, rawRef, input)) {
            const attachments = attachmentsByRefIndex[refIndex];
            const entry = { relativePath, record };
            const prior = attachments?.get(record.id);
            if (attachments && (!prior || compareEventSpineEntries(entry, prior) < 0)) {
              attachments.set(record.id, entry);
            }
          }
        }
      }
    }
  }

  const candidateIds = new Set(
    attachmentsByRefIndex.flatMap((attachments) => [...attachments.keys()]),
  );
  if (candidateIds.size === 0) {
    return input.rawRefs.map(() => []);
  }

  const latestByCandidateId = new Map<string, MatchedEventRecord>();
  for (const relativePath of relativePaths) {
    const records = await readEventLedgerShardRecords({ vaultRoot: input.vaultRoot, relativePath });
    for (const rawRecord of records) {
      const record = validateStoredEventRecord(rawRecord as JsonObject);
      if (!candidateIds.has(record.id)) {
        continue;
      }
      const entry = { relativePath, record };
      const latest = latestByCandidateId.get(record.id);
      if (!latest || compareEventSpineEntries(latest, entry) < 0) {
        latestByCandidateId.set(record.id, entry);
      }
    }
  }

  return input.rawRefs.map((_rawRef, refIndex) =>
    [...(attachmentsByRefIndex[refIndex] ?? new Map<string, MatchedEventRecord>())]
      .map(([candidateId, attachment]) => {
        const latest = latestByCandidateId.get(candidateId);
        return latest
          ? { attachment: attachment.record, latest: latest.record }
          : undefined;
      })
      .filter((match): match is EventRawRefMatch => match !== undefined)
      .sort((left, right) => left.latest.id.localeCompare(right.latest.id)));
}

function flattenMatchedEventRecords(
  matchedShards: readonly LoadedEventLedgerShard[],
): MatchedEventRecord[] {
  return matchedShards.flatMap((shard) =>
    shard.matchingRecords.map((record) => ({
      relativePath: shard.relativePath,
      record,
    })),
  );
}

export function selectLatestMatchedEvent(
  matchedShards: readonly LoadedEventLedgerShard[],
): MatchedEventRecord | null {
  return selectLatestEventSpineEntry(flattenMatchedEventRecords(matchedShards));
}

export async function loadEventLedgerShardsById(
  vaultRoot: string,
  eventId: string,
): Promise<LoadedEventLedgerShard[]> {
  const relativePaths = await listEventLedgerShardPaths(vaultRoot);
  const matches: LoadedEventLedgerShard[] = [];

  for (const relativePath of relativePaths) {
    const records = await readEventLedgerShardRecords({
      vaultRoot,
      relativePath,
      containing: [eventId],
    });
    const matchingRecords = records
      .filter((record) => isMatchingEventId(record, eventId))
      .map((record) => validateStoredEventRecord(record as JsonObject));

    if (matchingRecords.length > 0) {
      matches.push({
        relativePath,
        matchingRecords,
      });
    }
  }

  return matches;
}

function requireCurrentEvent(
  eventId: string,
  matchedShards: readonly LoadedEventLedgerShard[],
): MatchedEventRecord {
  const latestMatchedEvent = selectLatestMatchedEvent(matchedShards);
  if (!latestMatchedEvent || isDeletedEventSpineRecord(latestMatchedEvent.record)) {
    throw new VaultError("EVENT_MISSING", `Event "${eventId}" was not found.`);
  }
  return latestMatchedEvent;
}

function assertExpectedEventRevision(input: {
  eventId: string;
  expectedRevision: number | undefined;
  latestMatchedEvent: MatchedEventRecord | null;
}): void {
  if (input.expectedRevision === undefined) {
    return;
  }
  if (
    !Number.isInteger(input.expectedRevision)
    || input.expectedRevision < 1
    || input.latestMatchedEvent === null
    || isDeletedEventSpineRecord(input.latestMatchedEvent.record)
    || eventSpineRevision(input.latestMatchedEvent.record) !== input.expectedRevision
  ) {
    throw new VaultError(
      "EVENT_REVISION_CONFLICT",
      `Event "${input.eventId}" changed before the operation could be applied.`,
    );
  }
}

export async function readEvent(input: ReadEventInput): Promise<ReadEventResult> {
  const latestMatchedEvent = requireCurrentEvent(
    input.eventId,
    await timeCliPhase("query-source-read", () => loadEventLedgerShardsById(input.vaultRoot, input.eventId)),
  );
  return {
    eventId: latestMatchedEvent.record.id,
    ledgerFile: latestMatchedEvent.relativePath,
    event: latestMatchedEvent.record,
  };
}

export async function readOwnedEvent(
  input: ReadOwnedEventInput,
): Promise<ReadEventResult> {
  let relativePaths: string[];
  let candidateIds: Set<string>;
  let ruledOutVersions: Map<string, { checkedIds: number; version: EventLedgerShardFileVersion }>;

  const endCandidates = startCliPhase("event-owner-candidates");
  try {
    ({ relativePaths, candidateIds, ruledOutVersions } = await withEventOwnerScanTiming(input.kind, "candidates", async () => {
      let relativePaths: string[];
      const endSource = startEventOwnerOperation("source");
      try { relativePaths = await listEventLedgerShardPaths(input.vaultRoot); }
      finally { endSource(); }
      const candidateIds = new Set<string>();
      const ownerField = input.kind === "document" ? "documentId" : "mealId";
      // Search newest first. Once an owner is found, the same byte scan can
      // rule out its event IDs in older archives when the physical shard file
      // is unchanged on the revision pass.
      const ruledOutVersions = new Map<string, { checkedIds: number; version: EventLedgerShardFileVersion }>();
      for (const relativePath of relativePaths.slice().reverse()) {
        const checkedIds = candidateIds.size;
        const records = await readEventLedgerShardRecords({
          vaultRoot: input.vaultRoot,
          relativePath,
          containing: [input.ownerId],
          probe: checkedIds > 0 && checkedIds <= 64 ? {
            values: [...candidateIds],
            onAbsent: (version) => ruledOutVersions.set(relativePath, { checkedIds, version }),
          } : undefined,
        });
        const endSelect = startEventOwnerOperation("select");
        try {
          for (const rawRecord of records) {
            const candidate = rawRecord as JsonObject;
            if (
              candidate.kind === input.kind
              && candidate[ownerField] === input.ownerId
            ) {
              candidateIds.add(validateStoredEventRecord(candidate).id);
            }
          }
        } finally { endSelect(); }
      }
      const endSelect = startEventOwnerOperation("select");
      try {
        if (candidateIds.size === 0) {
          throw new VaultError(
            "EVENT_MISSING",
            `${input.kind} event owner "${input.ownerId}" was not found.`,
          );
        }
        return { relativePaths, candidateIds, ruledOutVersions };
      } finally { endSelect(); }
    }));
  } finally {
    endCandidates();
  }

  const endRevisions = startCliPhase("event-owner-revisions");
  try {
    return await withEventOwnerScanTiming(input.kind, "revisions", async () => {
      const matchesById = new Map<string, MatchedEventRecord[]>();
      const containing = [...candidateIds];
      for (const relativePath of relativePaths) {
        const ruledOut = ruledOutVersions.get(relativePath);
        const records = await readEventLedgerShardRecords({
          vaultRoot: input.vaultRoot,
          relativePath,
          containing,
          skipIfUnchanged: ruledOut && ruledOut.checkedIds === candidateIds.size
            ? ruledOut.version
            : undefined,
        });
        const endSelect = startEventOwnerOperation("select");
        try {
          for (const rawRecord of records) {
            const rawId = (rawRecord as JsonObject).id;
            if (typeof rawId !== "string" || !candidateIds.has(rawId)) {
              continue;
            }
            const record = validateStoredEventRecord(rawRecord as JsonObject);
            const matches = matchesById.get(record.id) ?? [];
            matches.push({ relativePath, record });
            matchesById.set(record.id, matches);
          }
        } finally { endSelect(); }
      }

      const endSelect = startEventOwnerOperation("select");
      try {
        const liveMatches = [...matchesById.values()].flatMap((matches) => {
          const latest = selectLatestEventSpineEntry(matches);
          return latest
            && !isDeletedEventSpineRecord(latest.record)
            && ownedEventId(latest.record, input.kind) === input.ownerId
            ? [latest]
            : [];
        });
        if (liveMatches.length === 0) {
          throw new VaultError(
            "EVENT_MISSING",
            `${input.kind} event owner "${input.ownerId}" was not found.`,
          );
        }
        if (liveMatches.length > 1) {
          throw new VaultError(
            "EVENT_OWNER_AMBIGUOUS",
            `${input.kind} event owner "${input.ownerId}" resolves to multiple events.`,
          );
        }

        const match = liveMatches[0]!;
        return {
          eventId: match.record.id,
          ledgerFile: match.relativePath,
          event: match.record,
        };
      } finally { endSelect(); }
    });
  } finally {
    endRevisions();
  }
}

function ownedEventId(
  record: EventRecord,
  kind: ReadOwnedEventInput["kind"],
): string | null {
  if (kind === "document" && record.kind === "document") {
    return record.documentId;
  }
  if (kind === "meal" && record.kind === "meal") {
    return record.mealId;
  }
  return null;
}

export function extractRetainedPaths(record: EventRecord): string[] {
  return collectEventRawReferencePaths(record);
}

function canWriteEventKind(input: {
  kind: EventRecord["kind"],
  latestMatchedEvent: MatchedEventRecord | null,
  allowSpecializedKindRewrite: boolean | undefined,
}): boolean {
  const { kind, latestMatchedEvent, allowSpecializedKindRewrite } = input;
  if (PUBLIC_EVENT_WRITE_KINDS.has(kind)) {
    return true;
  }

  return allowSpecializedKindRewrite === true &&
    latestMatchedEvent !== null &&
    latestMatchedEvent.record.kind === kind &&
    !isDeletedEventSpineRecord(latestMatchedEvent.record);
}

function isDraftUpsertInput(input: UpsertEventInput): input is UpsertEventDraftInput {
  return "draft" in input;
}

export async function upsertEvent(
  input: UpsertEventInput,
): Promise<UpsertEventResult> {
  return withCanonicalWriteLock(input.vaultRoot, () => upsertEventLocked(input));
}

async function upsertEventLocked(
  input: UpsertEventInput,
): Promise<UpsertEventResult> {
  const vault = await loadVault({ vaultRoot: input.vaultRoot });
  const suppliedEventId = isDraftUpsertInput(input)
    ? normalizeDraftEventId(input.draft.id)
    : normalizeEventId(input.payload);
  const kind = isDraftUpsertInput(input)
    ? input.draft.kind
    : normalizeEventKind(input.payload);
  const matchedShards =
    suppliedEventId === undefined
      ? []
      : await loadEventLedgerShardsById(input.vaultRoot, suppliedEventId);

  const latestMatchedEvent = selectLatestMatchedEvent(matchedShards);
  assertExpectedEventRevision({
    eventId: suppliedEventId ?? "new event",
    expectedRevision: input.expectedRevision,
    latestMatchedEvent,
  });
  if (
    suppliedEventId !== undefined &&
    latestMatchedEvent !== null &&
    !isDeletedEventSpineRecord(latestMatchedEvent.record) &&
    latestMatchedEvent.record.kind !== kind
  ) {
    throw new VaultError(
      "EVENT_KIND_MISMATCH",
      `Event "${suppliedEventId}" is already kind "${latestMatchedEvent.record.kind}" and cannot be rewritten as "${kind}".`,
    );
  }
  if (!canWriteEventKind({
    allowSpecializedKindRewrite: input.allowSpecializedKindRewrite,
    kind,
    latestMatchedEvent,
  })) {
    throw new VaultError(
      "EVENT_KIND_INVALID",
      `Event kind "${kind}" is not supported by generic event upsert.`,
    );
  }
  if (latestMatchedEvent !== null && isCaptureLookupBackedEvent(latestMatchedEvent.record)) {
    throw new VaultError(
      "CAPTURE_LOOKUP_IMMUTABLE",
      `Event "${latestMatchedEvent.record.id}" is a lookup-backed capture and cannot be rewritten.`,
    );
  }

  const lifecycle = buildEventSpineLifecycle(
    latestMatchedEvent ? eventSpineRevision(latestMatchedEvent.record) + 1 : 1,
  );
  const draft = isDraftUpsertInput(input)
    ? buildTypedEventRecord(input.draft, vault.metadata.timezone, lifecycle)
    : buildEventRecord(input.payload, vault.metadata.timezone, lifecycle);
  const eventRecord = latestMatchedEvent ? revokeWorkout(draft) : withoutWorkoutAttestation(draft);

  const existingPlan = await findExistingPlanCreation(input.vaultRoot, eventRecord, suppliedEventId);
  if (existingPlan) return existingPlan;

  const ledgerFile = toEventLedgerFile(eventRecord.occurredAt);

  return runLoadedCanonicalWrite<UpsertEventResult>({
    vaultRoot: input.vaultRoot,
    operationType: "event_upsert",
    summary: `Upsert event ${eventRecord.id}`,
    occurredAt: eventRecord.occurredAt,
    mutate: async ({ batch }) => {
      await batch.stageJsonlAppend(ledgerFile, `${JSON.stringify(eventRecord)}\n`);
      await emitAuditRecord({
        vaultRoot: input.vaultRoot,
        batch,
        action: "event_upsert",
        commandName: "core.upsertEvent",
        summary: `Upserted ${eventRecord.kind} ${eventRecord.id}.`,
        occurredAt: eventRecord.occurredAt,
        files: [ledgerFile],
        targetIds: [eventRecord.id],
      });

      return {
        eventId: eventRecord.id,
        ledgerFile,
        created: matchedShards.length === 0,
        event: eventRecord,
      };
    },
  });
}

async function findExistingPlanCreation(
  vaultRoot: string,
  eventRecord: EventRecord,
  suppliedEventId: string | undefined,
): Promise<UpsertEventResult | null> {
  // A retry recovers the canonical write even when source mapping persistence
  // failed. Updates must target the existing id explicitly.
  if (suppliedEventId || eventRecord.kind !== "note"
    || eventRecord.noteType !== "journal-plan" || !eventRecord.externalRef) return null;
  const existing = await findEventByExternalRef({
    vaultRoot, ...eventRecord.externalRef, includeDeleted: true,
  });
  if (!existing) return null;
  if (existing.kind !== "note" || existing.noteType !== "journal-plan") {
    throw new VaultError("EVENT_KIND_MISMATCH", "This source identity already belongs to another event kind.");
  }
  if (isDeletedEventSpineRecord(existing)) {
    throw new VaultError("EVENT_PLAN_DELETED", "This source plan was deleted; do not recreate it without confirming the member's intent.");
  }
  return {
    eventId: existing.id,
    ledgerFile: toEventLedgerFile(existing.occurredAt),
    created: false,
    event: existing,
  };
}

export async function deleteEvent(
  input: DeleteEventInput,
): Promise<DeleteEventResult> {
  return withCanonicalWriteLock(input.vaultRoot, () => deleteEventLocked(input));
}

async function deleteEventLocked(
  input: DeleteEventInput,
): Promise<DeleteEventResult> {
  const matchedShards = await loadEventLedgerShardsById(input.vaultRoot, input.eventId);
  const latestMatchedEvent = requireCurrentEvent(input.eventId, matchedShards);
  assertExpectedEventRevision({
    eventId: input.eventId,
    expectedRevision: input.expectedRevision,
    latestMatchedEvent,
  });
  const now = new Date();
  const tombstoneRecord = buildDeletedEventTombstone(latestMatchedEvent.record, now);
  if (tombstoneRecord.kind === "meal") {
    const photos = new Set(tombstoneRecord.attachments?.filter(a => a.kind === "photo").map(a => a.relativePath));
    tombstoneRecord.attachments = tombstoneRecord.attachments?.filter(a => a.kind !== "photo");
    tombstoneRecord.rawRefs = tombstoneRecord.rawRefs?.filter(ref => !photos.has(ref));
    delete tombstoneRecord.photoThumbnail;
  }
  const tombstoneLedgerFile = toEventLedgerFile(tombstoneRecord.occurredAt);

  return runLoadedCanonicalWrite<DeleteEventResult>({
    vaultRoot: input.vaultRoot,
    operationType: "event_delete",
    summary: `Delete event ${input.eventId}`,
    occurredAt: now,
    mutate: async ({ batch }) => {
      await stageMealPhotoDeletion(input.vaultRoot, batch, latestMatchedEvent.record, now);
      await batch.stageJsonlAppend(tombstoneLedgerFile, `${JSON.stringify(tombstoneRecord)}\n`);
      await emitAuditRecord({
        vaultRoot: input.vaultRoot,
        batch,
        action: "event_delete",
        commandName: "core.deleteEvent",
        summary: `Deleted ${latestMatchedEvent.record.kind} ${input.eventId}.`,
        occurredAt: now,
        files: [tombstoneLedgerFile],
        targetIds: [input.eventId],
      });

      return {
        eventId: input.eventId,
        kind: latestMatchedEvent.record.kind,
        retainedPaths: extractRetainedPaths(tombstoneRecord),
        deleted: true,
      };
    },
  });
}
