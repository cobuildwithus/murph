import { withCanonicalWriteLock } from "@murphai/core";
import {
  normalizeMetricKey,
  resolveMetricInputKey,
} from "@murphai/health-metrics";
import { timeCliPhase } from "@murphai/runtime-state/node/cli-timing";

import type { CanonicalEntity } from "./canonical-entities.ts";
import { isDeletionSentinelObservation } from "./observation-sentinels.ts";
import {
  readEventLedgerEntitiesOfKinds,
  readMetricSampleEntities,
  readVaultMetadataSource,
} from "./vault-source.ts";
import { createVaultReadModel, listEntities } from "./read-model.ts";
import { isDefaultProjectedQueryEntity } from "./query-visibility.ts";
import {
  excludeShadowedAppleHealthStreams,
  hasIndividualAppleHealthStreamObservation,
} from "./wearables/observation.ts";

export interface CanonicalObservationMetricEntryFilters {
  from?: string;
  limit?: number | null;
  metrics?: readonly string[];
  to?: string;
}

export interface CanonicalObservationMetricEntry {
  eventId: string;
  metric: string;
  occurredAt: string;
  source: string | null;
  unit: string;
  value: number;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function observationEntry(
  entity: CanonicalEntity,
  metricSet: ReadonlySet<string> | null,
  filters: CanonicalObservationMetricEntryFilters,
): CanonicalObservationMetricEntry | null {
  if (
    entity.family !== "event"
    || entity.kind !== "observation"
    || isDeletionSentinelObservation(entity)
  ) {
    return null;
  }

  const occurredAt = entity.occurredAt;
  const rawMetric = readString(entity.attributes.metric);
  const unit = readString(entity.attributes.unit);
  const value = entity.attributes.value;
  if (
    !occurredAt
    || !rawMetric
    || !unit
    || typeof value !== "number"
    || !Number.isFinite(value)
  ) {
    return null;
  }

  const metric = normalizeMetricKey(rawMetric);
  const metricIdentity = resolveMetricInputKey(rawMetric);
  if (!metric || !metricIdentity || (metricSet && !metricSet.has(metricIdentity))) {
    return null;
  }

  const effectiveDate = readString(entity.attributes.dayKey)
    ?? entity.date
    ?? occurredAt.slice(0, 10);
  if (
    (filters.from && effectiveDate < filters.from)
    || (filters.to && effectiveDate > filters.to)
  ) {
    return null;
  }

  return {
    eventId: entity.entityId,
    metric,
    occurredAt,
    source: readString(entity.attributes.source),
    unit,
    value,
  };
}

export async function listCanonicalObservationMetricEntries(
  vaultRoot: string,
  filters: CanonicalObservationMetricEntryFilters = {},
): Promise<CanonicalObservationMetricEntry[]> {
  const observations = await timeCliPhase("query-source-read", async () => {
    await readVaultMetadataSource(vaultRoot);
    return readEventLedgerEntitiesOfKinds(vaultRoot, ["observation"]);
  });
  return selectObservationEntries(vaultRoot, observations, filters);
}

/** Measurement entry lists also need scalar observations hidden from the default projection. */
export async function readMeasurementEntrySource(
  vaultRoot: string,
  measurementKinds: readonly string[],
  filters: CanonicalObservationMetricEntryFilters,
) {
  return withCanonicalWriteLock(vaultRoot, async () => {
    const entities = await timeCliPhase("query-source-read", async () => {
      await readVaultMetadataSource(vaultRoot);
      return readEventLedgerEntitiesOfKinds(vaultRoot, [...measurementKinds, "observation"]);
    });
    const records = entities.filter((entity) => entity.kind !== "observation" && isDefaultProjectedQueryEntity(entity));
    return {
      records: listEntities(createVaultReadModel({ vaultRoot, entities: records }), { from: filters.from, to: filters.to }),
      observationEntries: await selectObservationEntries(vaultRoot, entities, filters),
    };
  });
}

async function selectObservationEntries(
  vaultRoot: string,
  entities: readonly CanonicalEntity[],
  filters: CanonicalObservationMetricEntryFilters,
): Promise<CanonicalObservationMetricEntry[]> {
  const metrics = filters.metrics
    ?.map(resolveMetricInputKey)
    .filter((metric) => metric.length > 0);
  const metricSet = metrics && metrics.length > 0 ? new Set(metrics) : null;
  // Legacy Apple Health combined metric samples can shadow individual watch
  // observations for the same UTC day; only read unfiltered sample shards when
  // an individual Apple Health observation is actually present.
  const shadowingCandidates = hasIndividualAppleHealthStreamObservation(entities)
    ? [...entities, ...(await readMetricSampleEntities(vaultRoot))]
    : entities;
  const entries = excludeShadowedAppleHealthStreams(shadowingCandidates)
    .map((entity) => observationEntry(entity, metricSet, filters))
    .filter((entry): entry is CanonicalObservationMetricEntry => entry !== null)
    .sort((left, right) => {
      const occurredAtOrder = right.occurredAt.localeCompare(left.occurredAt);
      return occurredAtOrder !== 0
        ? occurredAtOrder
        : left.eventId.localeCompare(right.eventId);
    });

  if (filters.limit === null) {
    return entries;
  }

  const limit = typeof filters.limit === "number" && Number.isSafeInteger(filters.limit)
    ? Math.max(1, Math.min(10_000, filters.limit))
    : 1_000;
  return entries.slice(0, limit);
}
