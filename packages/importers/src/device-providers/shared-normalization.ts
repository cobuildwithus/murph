import { createHash } from "node:crypto";
import { normalizeTimestamp, stripUndefined } from "../shared.ts";

import type {
  DeviceEventPayload,
  DeviceExternalRefPayload,
  DeviceEvidencePartPayload,
} from "../core-port.ts";
import type { NormalizedDeviceBatch } from "./types.ts";

export interface ObservationEventOptions {
  metric: string;
  value: unknown;
  unit: string;
  occurredAt?: string;
  recordedAt?: string;
  dayKey?: string;
  observationGrain?: string;
  timeZone?: string;
  title: string;
  note?: string;
  evidenceRoles?: string[];
  externalRef: DeviceExternalRefPayload;
  legacyExternalRefs?: DeviceExternalRefPayload[];
}

export interface MetricEmissionContext<T> {
  source: T;
  occurredAt?: string;
  recordedAt?: string;
  dayKey?: string;
  observationGrain?: string;
  timeZone?: string;
  evidenceRoles?: string[];
  externalRef: (facet?: string) => DeviceExternalRefPayload;
  legacyExternalRefs?: (facet?: string) => DeviceExternalRefPayload[];
}

export interface ObservationMetricDescriptor<T> {
  metric: string;
  value: (source: T) => unknown;
  transform?: (value: unknown, source: T) => unknown;
  unit: string;
  title: string | ((source: T) => string);
  note?: string | ((source: T) => string | undefined);
  facet?: string | ((source: T) => string | undefined);
}

export interface PlainObject {
  [key: string]: unknown;
}

export interface DeletionObservationOptions {
  provider: string;
  providerDisplayName: string;
  resourceType: string;
  resourceId: string;
  occurredAt: string;
  sourceEventType?: string;
  makeExternalRef: (
    resourceType: string,
    resourceId: string,
    version?: string,
    facet?: string,
  ) => DeviceExternalRefPayload;
}

export type NormalizedDeviceBatchOptions = Omit<NormalizedDeviceBatch, "source">;

const DELETION_ARTIFACT_IDENTITY_PREFIX = "device-deletion-observation";
const DELETION_ARTIFACT_PART_MAX_LENGTH = 32;

export interface SyntheticDeletionResourceIdOptions {
  provider: string;
  resourceType: string;
  occurredAt: string;
  sourceEventType?: string;
  deletion: PlainObject;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stableSortValue(entry));
  }

  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .reduce<Record<string, unknown>>((result, [key, entry]) => {
        result[key] = stableSortValue(entry);
        return result;
      }, {});
  }

  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableSortValue(value));
}

const SYNTHETIC_DELETION_NORMALIZED_KEYS = new Set([
  "dataType",
  "data_type",
  "eventTime",
  "event_type",
  "event_time",
  "objectId",
  "object_id",
  "occurredAt",
  "occurred_at",
  "resourceId",
  "resourceType",
  "resource_id",
  "resource_type",
  "sourceEventType",
  "source_event_type",
]);

export function buildSyntheticDeletionResourceId(
  options: SyntheticDeletionResourceIdOptions,
): string {
  const identity = createHash("sha256")
    .update(stableStringify({
      provider: options.provider,
      resourceType: options.resourceType,
      occurredAt: options.occurredAt,
      sourceEventType: options.sourceEventType ?? null,
      deletion: stripNormalizedDeletionIdentityFields(options.deletion),
    }))
    .digest("hex");

  return `deleted-${identity.slice(0, 16)}`;
}

function stripNormalizedDeletionIdentityFields(
  deletion: unknown,
): unknown {
  if (!deletion || typeof deletion !== "object" || Array.isArray(deletion)) {
    return deletion;
  }

  return Object.fromEntries(
    Object.entries(deletion as Record<string, unknown>).filter(
      ([key]) => !SYNTHETIC_DELETION_NORMALIZED_KEYS.has(key),
    ),
  );
}

export function asPlainObject(value: unknown): PlainObject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  return value as PlainObject;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function stringId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  return undefined;
}

export function slugify(value: unknown, fallback: string): string {
  const candidate = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return candidate || fallback;
}

export function toIso(value: unknown): string | undefined {
  return normalizeTimestamp(value, "timestamp");
}

/** Preserve provider date-string acceptance without applying the strict event timestamp schema. */
export function normalizeProviderTimestamp(value: unknown): string | undefined {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }

  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }

  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

export function laterIsoTimestamp(left: string, right: string): string {
  return Date.parse(right) > Date.parse(left) ? right : left;
}

export function laterOptionalIsoTimestamp(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  return laterIsoTimestamp(left, right);
}

export function minutesBetween(startAt: string | undefined, endAt: string | undefined): number | undefined {
  if (!startAt || !endAt) {
    return undefined;
  }

  const durationMs = Date.parse(endAt) - Date.parse(startAt);

  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return undefined;
  }

  return Math.max(1, Math.round(durationMs / 60000));
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }

  return undefined;
}

export function kilojoulesToKilocalories(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  return numeric === undefined ? undefined : Number((numeric / 4.184).toFixed(4));
}

export function trimToLength(value: string, maxLength: number): string {
  return value.trim().slice(0, maxLength);
}

export function makeProviderExternalRef(
  system: string,
  resourceType: string,
  resourceId: string,
  version?: string,
  facet?: string,
): DeviceExternalRefPayload {
  return stripUndefined({
    system,
    resourceType,
    resourceId,
    version,
    facet,
  });
}

export function makeNormalizedDeviceBatch(
  options: NormalizedDeviceBatchOptions,
): NormalizedDeviceBatch {
  return stripUndefined({
    provider: options.provider,
    accountId: options.accountId,
    importedAt: options.importedAt,
    source: "device",
    events: options.events,
    samples: options.samples,
    evidenceParts: options.evidenceParts,
    authoritativeEventSets: options.authoritativeEventSets,
    provenance: options.provenance,
  });
}

export function createEvidencePart(
  role: string,
  fileName: string,
  content: unknown,
): DeviceEvidencePartPayload | null {
  if (content === undefined || content === null) {
    return null;
  }

  if (Array.isArray(content) && content.length === 0) {
    return null;
  }

  if (
    !Array.isArray(content) &&
    typeof content === "object" &&
    Object.keys(content as Record<string, unknown>).length === 0
  ) {
    return null;
  }

  return {
    role,
    fileName,
    mediaType: "application/json",
    content,
  };
}

export function pushEvidencePart(
  evidenceParts: DeviceEvidencePartPayload[],
  artifact: DeviceEvidencePartPayload | null,
): void {
  if (!artifact) {
    return;
  }

  evidenceParts.push(artifact);
}

function buildDeletionArtifactIdentity(options: DeletionObservationOptions): string {
  return createHash("sha256")
    .update(JSON.stringify([
      DELETION_ARTIFACT_IDENTITY_PREFIX,
      options.provider,
      options.resourceType,
      options.resourceId,
      options.occurredAt,
      options.sourceEventType ?? null,
    ]))
    .digest("hex")
}

interface DeletionArtifactDescriptor {
  content: Record<string, unknown>;
  fileName: string;
  role: string;
}

function buildDeletionArtifactDescriptor(
  options: DeletionObservationOptions,
): DeletionArtifactDescriptor {
  const identity = buildDeletionArtifactIdentity(options);
  const artifactParts = [
    options.resourceType,
    options.sourceEventType,
  ]
    .flatMap((value) => {
      const part = sanitizeDeletionArtifactPart(value);
      return part ? [part] : [];
    });

  return {
    content: stripUndefined({
      provider: options.provider,
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      occurredAt: options.occurredAt,
      sourceEventType: options.sourceEventType,
    }),
    fileName: `deletion-${[...artifactParts, identity].join("-")}.json`,
    role: ["deletion", ...artifactParts, identity].join(":"),
  };
}

function sanitizeDeletionArtifactPart(value: string | undefined): string | null {
  const sanitized = value
    ?.trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, DELETION_ARTIFACT_PART_MAX_LENGTH);

  return sanitized || null;
}

export function pushObservationEvent(
  events: DeviceEventPayload[],
  options: ObservationEventOptions,
): void {
  const numeric = finiteNumber(options.value);
  const occurredAt = options.occurredAt ?? options.recordedAt;

  if (numeric === undefined || !occurredAt) {
    return;
  }

  events.push(
    stripUndefined({
      kind: "observation",
      occurredAt,
      recordedAt: options.recordedAt,
      dayKey: options.dayKey,
      timeZone: options.timeZone,
      source: "device",
      title: trimToLength(options.title, 160),
      note: options.note ? trimToLength(options.note, 4000) : undefined,
      evidenceRoles: options.evidenceRoles,
      externalRef: options.externalRef,
      legacyExternalRefs: options.legacyExternalRefs,
      fields: stripUndefined({
        metric: options.metric,
        observationGrain: options.observationGrain,
        value: numeric,
        unit: options.unit,
      }),
    }),
  );
}

function resolveMetricDescriptorValue<T, TValue>(
  value: TValue | ((source: T) => TValue),
  source: T,
): TValue {
  return typeof value === "function" ? (value as (source: T) => TValue)(source) : value;
}

export function emitObservationMetrics<T>(
  events: DeviceEventPayload[],
  context: MetricEmissionContext<T>,
  descriptors: readonly ObservationMetricDescriptor<T>[],
): void {
  for (const descriptor of descriptors) {
    const rawValue = descriptor.value(context.source);
    const value = descriptor.transform ? descriptor.transform(rawValue, context.source) : rawValue;
    const facet = descriptor.facet
      ? resolveMetricDescriptorValue(descriptor.facet, context.source)
      : undefined;
    const legacyExternalRefs = context.legacyExternalRefs?.(facet);

    pushObservationEvent(events, {
      metric: descriptor.metric,
      value,
      unit: descriptor.unit,
      occurredAt: context.occurredAt,
      recordedAt: context.recordedAt,
      dayKey: context.dayKey,
      observationGrain: context.observationGrain,
      timeZone: context.timeZone,
      title: resolveMetricDescriptorValue(descriptor.title, context.source),
      note: descriptor.note
        ? resolveMetricDescriptorValue(descriptor.note, context.source)
        : undefined,
      evidenceRoles: context.evidenceRoles,
      externalRef: context.externalRef(facet),
      legacyExternalRefs: legacyExternalRefs && legacyExternalRefs.length > 0 ? legacyExternalRefs : undefined,
    });
  }
}

export function pushDeletionObservation(
  events: DeviceEventPayload[],
  evidenceParts: DeviceEvidencePartPayload[],
  options: DeletionObservationOptions,
): void {
  const deletionArtifact = buildDeletionArtifactDescriptor(options);

  if (evidenceParts.some((artifact) => artifact.role === deletionArtifact.role)) {
    return;
  }

  pushEvidencePart(
    evidenceParts,
    createEvidencePart(
      deletionArtifact.role,
      deletionArtifact.fileName,
      deletionArtifact.content,
    ),
  );

  events.push(
    stripUndefined({
      kind: "observation",
      occurredAt: options.occurredAt,
      recordedAt: options.occurredAt,
      source: "device",
      title: trimToLength(`${options.providerDisplayName} ${options.resourceType} deleted`, 160),
      note: options.sourceEventType
        ? trimToLength(`Webhook event: ${options.sourceEventType}`, 4000)
        : undefined,
      evidenceRoles: [deletionArtifact.role],
      externalRef: options.makeExternalRef(
        options.resourceType,
        options.resourceId,
        options.occurredAt,
        "deleted",
      ),
      fields: {
        metric: "external-resource-deleted",
        value: 1,
        unit: "boolean",
      },
    }),
  );
}

const ineligibleWorkoutFlags = new Set(["manual", "userentered", "edited", "deleted", "partial", "offbody", "incomplete", "painorstop"]);

export function eligibleWorkoutSource(row: PlainObject): boolean {
  const source = asPlainObject(row.source);
  if (typeof row.source === "string" && ["manual","app","phone"].includes(row.source.trim().toLowerCase())) return false;
  const manualValues = asPlainObject(row.manualValuesSpecified ?? row.manual_values_specified);
  if ((row.logType ?? row.log_type) === "manual" || Object.values(manualValues ?? {}).includes(true)) return false;
  const types = [row.sourceType, row.source_type, source?.type].filter(value => value != null)
    .map(value => String(value).trim().toLowerCase().replaceAll("_", "-")).filter(type => type && type !== "unknown");
  if (new Set(types).size > 1 || types.some(type => ["phone", "manual", "manual-scan", "user-entered", "app", "multiple-sources"].includes(type))) return false;
  return [row, source ?? {}].every(fields => Object.keys(fields).every(key => {
    const flag = key.toLowerCase().replace(/[_-]/gu, "").replace(/^is/u, "");
    if (flag !== "complete" && flag !== "onbody" && !ineligibleWorkoutFlags.has(flag)) return true;
    const value = fields[key];
    if (value == null) return true;
    const disabled = ["false", "0"].includes(String(value).trim().toLowerCase());
    if (flag === "complete" || flag === "onbody") return !disabled;
    return !ineligibleWorkoutFlags.has(flag) || disabled;
  }));
}
