import { extractIsoDatePrefix } from "@murphai/contracts";
import { normalizeWearableQueryProviderSlug } from "@murphai/health-metrics";

import type { CanonicalEntity } from "../canonical-entities.ts";
import {
  MERGED_WEARABLE_SOURCE_TYPE,
  normalizeLowercaseString,
  normalizeNullableString,
  normalizeWearableOriginSourceSlug,
} from "./shared.ts";
import type { WearableExternalRef } from "./types.ts";

// Junction embeds the source spelling in its resource type. Group by the resource after that prefix.
const JUNCTION_SPLIT_RESOURCE = /^junction-(.+)-(steps|distance|floors-climbed|calories-active|calories-basal)$/u;

function isAppleHealthSource(source: string): boolean {
  const provider = normalizeWearableQueryProviderSlug(source);
  return provider === "apple-health" || provider === "apple-health-kit";
}

function isCombinedStream(entity: CanonicalEntity): boolean {
  const origin = entity.attributes.dataOrigin;
  return isRecord(origin) && normalizeWearableOriginSourceSlug(origin.sourceType) === MERGED_WEARABLE_SOURCE_TYPE;
}

function appleHealthStreamBucket(entity: CanonicalEntity): string | null {
  if (entity.family !== "sample" && !(entity.family === "event" && entity.kind === "observation")) return null;
  const { dataOrigin, externalRef } = entity.attributes;
  if (!isRecord(externalRef) || normalizeLowercaseString(externalRef.system) !== "junction") return null;

  const resourceType = normalizeLowercaseString(externalRef.resourceType);
  const match = resourceType && JUNCTION_SPLIT_RESOURCE.exec(resourceType);
  if (!match) return null;
  const [, refSource, resource] = match;
  if (!isAppleHealthSource(refSource)) return null;
  const source = normalizeWearableOriginSourceSlug(isRecord(dataOrigin) ? dataOrigin.sourceProviderSlug : null);
  if (source && source !== refSource && !isAppleHealthSource(source)) return null;

  const day = entity.family === "sample"
    ? deriveWearableDate(entity, null, { preferSleepEndAt: true })
    : normalizeNullableString(entity.attributes.dayKey);
  return day ? `${resource}/${day}` : null;
}

export function hasIndividualAppleHealthStreamObservation(entities: readonly CanonicalEntity[]): boolean {
  for (const entity of entities) {
    if (entity.family !== "event" || entity.kind !== "observation" || isCombinedStream(entity)) continue;
    if (appleHealthStreamBucket(entity)) return true;
  }
  return false;
}

/**
 * A combined Apple Health stream already includes its individual observations for the UTC day.
 * Individual streams are rare, so they are found first and combined rows are only bucketed when one exists.
 */
export function excludeShadowedAppleHealthStreams(entities: readonly CanonicalEntity[]): readonly CanonicalEntity[] {
  const individual = new Map<CanonicalEntity, string>();
  for (const entity of entities) {
    if (entity.family !== "event" || entity.kind !== "observation" || isCombinedStream(entity)) continue;
    const bucket = appleHealthStreamBucket(entity);
    if (bucket) individual.set(entity, bucket);
  }
  if (!individual.size) return entities;

  const wanted = new Set(individual.values());
  const combined = new Set<string>();
  for (const entity of entities) {
    if (!isCombinedStream(entity)) continue;
    const bucket = appleHealthStreamBucket(entity);
    if (bucket && wanted.has(bucket)) combined.add(bucket);
  }
  if (!combined.size) return entities;
  return entities.filter(entity => {
    const bucket = individual.get(entity);
    return bucket === undefined || !combined.has(bucket);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readWearableExternalRef(record: unknown): WearableExternalRef | null {
  if (!isRecord(record)) return null;
  const system = normalizeLowercaseString(record.system);
  const resourceType = normalizeLowercaseString(record.resourceType);
  const resourceId = normalizeNullableString(record.resourceId);
  const version = normalizeNullableString(record.version);
  const facet = normalizeNullableString(record.facet);

  if (!system && !resourceType && !resourceId && !version && !facet) {
    return null;
  }

  return {
    system,
    resourceType,
    resourceId,
    version,
    facet,
  };
}

export function deriveWearableObservationEffectiveDate(
  entity: CanonicalEntity,
  externalRef: WearableExternalRef | null = readWearableExternalRef(entity.attributes.externalRef),
  options: {
    preferDayKey?: boolean;
  } = {},
): string | null {
  return deriveWearableDate(entity, externalRef, {
    preferDayKey: options.preferDayKey ?? !shouldIgnoreCoreDefaultSleepDayKey(entity, externalRef),
    preferSleepEndAt: true,
  });
}

export function inferWearableObservationGrain(entity: CanonicalEntity): string | null {
  if (normalizeNullableString(entity.attributes.source) !== "device") {
    return null;
  }

  const externalRef = readWearableExternalRef(entity.attributes.externalRef);
  const system = normalizeLowercaseString(externalRef?.system);
  const resourceType = normalizeLowercaseString(externalRef?.resourceType)?.replace(/_/gu, "-") ?? null;
  if (!system || !resourceType) {
    return null;
  }

  if (resourceType.startsWith("daily-") || resourceType.includes("-daily-")) {
    return "summary";
  }

  if ((system === "oura" || system === "whoop") && [
    "body-measurement",
    "cycle",
    "recovery",
    "sleep",
  ].includes(resourceType)) {
    return "summary";
  }

  return null;
}

export function deriveWearableDate(
  entity: CanonicalEntity,
  externalRef: WearableExternalRef | null,
  options: {
    preferDayKey?: boolean;
    preferSleepEndAt: boolean;
  },
): string | null {
  const dayKey = normalizeNullableString(entity.attributes.dayKey);
  if (dayKey && options.preferDayKey !== false) {
    return dayKey;
  }

  const resourceType = normalizeLowercaseString(externalRef?.resourceType);
  const startAt = normalizeNullableString(entity.attributes.startAt);
  const endAt = normalizeNullableString(entity.attributes.endAt);
  const recordedAt = normalizeNullableString(entity.attributes.recordedAt) ?? entity.occurredAt ?? null;
  const candidates = options.preferSleepEndAt || resourceType?.includes("sleep")
    ? [endAt, recordedAt, entity.occurredAt, startAt, entity.date]
    : [entity.date, recordedAt, entity.occurredAt, endAt, startAt];

  for (const candidate of candidates) {
    const date = extractIsoDatePrefix(candidate);
    if (date) {
      return date;
    }
  }

  return null;
}

function shouldIgnoreCoreDefaultSleepDayKey(
  entity: CanonicalEntity,
  externalRef: WearableExternalRef | null,
): boolean {
  if (normalizeNullableString(entity.attributes.observationGrain)) {
    return false;
  }
  const system = normalizeLowercaseString(externalRef?.system);
  const resourceType = normalizeLowercaseString(externalRef?.resourceType)?.replace(/_/gu, "-") ?? null;
  if ((system !== "oura" && system !== "whoop") || !resourceType?.includes("sleep")) {
    return false;
  }
  const dayKey = normalizeNullableString(entity.attributes.dayKey);
  const occurredDate = extractIsoDatePrefix(entity.occurredAt);
  if (!dayKey || !occurredDate || dayKey !== occurredDate) {
    return false;
  }
  const effectiveDateWithoutDayKey = extractIsoDatePrefix(normalizeNullableString(entity.attributes.endAt));
  return Boolean(
    effectiveDateWithoutDayKey
      && effectiveDateWithoutDayKey !== dayKey
      && isNearbyLaterDate(dayKey, effectiveDateWithoutDayKey),
  );
}

function isNearbyLaterDate(startDate: string, candidateDate: string): boolean {
  const start = Date.parse(`${startDate}T00:00:00.000Z`);
  const candidate = Date.parse(`${candidateDate}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(candidate)) {
    return false;
  }
  const deltaDays = Math.round((candidate - start) / (24 * 60 * 60 * 1000));
  return deltaDays > 0 && deltaDays <= 2;
}
