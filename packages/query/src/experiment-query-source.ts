import type { MetricPoint } from "@murphai/health-metrics";
import { withCanonicalWriteLock } from "@murphai/core";
import { startCliPhase, timeCliPhase, timeCliPhaseSync } from "@murphai/runtime-state/node/cli-timing";

import { buildMetricProjection } from "./metrics/projection.ts";
import { createVaultReadModel } from "./read-model.ts";
import { isDefaultProjectedQueryEntity } from "./query-visibility.ts";
import { listCanonicalSourceManifest, readVaultSourceStrict, type VaultSourceSnapshot } from "./vault-source.ts";
import type { QueryMetricPointFilters } from "./query-projection-types.ts";
import {
  normalizeMetricPointFilters,
  normalizeMetricPointLimit,
  projectMetricPointForQuery,
  queryStoredMetricPointsBatch,
} from "./projection/metric-store.ts";

import { currentQueryProjectionLocation, openQueryProjectionSection } from "./projection/schema.ts";
import { readFreshQueryProjectionSections } from "./projection/freshness.ts";
import { readStoredVaultSource } from "./projection/entity-store.ts";

/** Capture both sections under the writer lock. Close the snapshot after its last metric query. */
export async function readExperimentQuerySource(vaultRoot: string) {
  const endWait = startCliPhase("query-wait");
  try {
    return await withCanonicalWriteLock(vaultRoot, async () => {
      endWait();
      const location = currentQueryProjectionLocation(vaultRoot);
      const manifest = await timeCliPhase("query-manifest", () => listCanonicalSourceManifest(vaultRoot));
      const fresh = timeCliPhaseSync("query-status", () => readFreshQueryProjectionSections(location, manifest));
      if (fresh.has("entities") && fresh.has("metrics")) {
        const readModel = createVaultReadModel({ ...readStoredVaultSource(location), vaultRoot });
        // Publication replaces the file atomically. This handle keeps lazy metric
        // queries on the generation captured alongside the entity snapshot.
        const database = openQueryProjectionSection(location, "metrics");
        return {
          readModel,
          close: () => database.close(),
          listMetricPoints: (filters: readonly QueryMetricPointFilters[]) =>
            queryStoredMetricPointsBatch(database, filters.map(normalizeMetricPointFilters)),
        };
      }
      const snapshot = await timeCliPhase("query-source-read", () =>
        readVaultSourceStrict(vaultRoot, { audits: false }));
      return sourceFromSnapshot(vaultRoot, snapshot);
    });
  } finally {
    endWait();
  }
}

function sourceFromSnapshot(vaultRoot: string, snapshot: VaultSourceSnapshot) {
  const rawModel = createVaultReadModel({ ...snapshot, vaultRoot });
  const readModel = createVaultReadModel({
    ...snapshot,
    vaultRoot,
    entities: snapshot.entities.filter(isDefaultProjectedQueryEntity),
  });
  let metricPoints: MetricPoint[] | undefined;

  return {
    readModel,
    close: undefined,
    listMetricPoints(filtersList: readonly QueryMetricPointFilters[]): MetricPoint[] {
      if (filtersList.length === 0) return [];
      // Reuse only within this read. A subsequent call rereads canonical writes.
      metricPoints ??= timeCliPhaseSync("query-metric-projection", () =>
        buildMetricProjection(rawModel, { startStep: startCliPhase })).metricPoints.sort(compareMetricPoints);
      const selected = new Map<string, MetricPoint>();
      for (const input of filtersList) {
        const filters = normalizeMetricPointFilters(input);
        const limit = filters.limit === null ? Infinity : normalizeMetricPointLimit(filters.limit ?? 1_000);
        let count = 0;
        for (const point of metricPoints) {
          if (!matchesMetricPoint(point, filters)) continue;
          selected.set(point.id, point);
          if (++count >= limit) break;
        }
      }
      return [...selected.values()].map(projectMetricPointForQuery);
    },
  };
}

function matchesMetricPoint(point: MetricPoint, filters: QueryMetricPointFilters): boolean {
  return (!filters.metricKey || point.metricKey === filters.metricKey)
    && (!filters.biomarkerKey || point.biomarkerKey === filters.biomarkerKey)
    && (!filters.from || point.effectiveDate >= filters.from)
    && (!filters.to || point.effectiveDate <= filters.to);
}

function compareMetricPoints(left: MetricPoint, right: MetricPoint): number {
  // Match SQLite's binary ORDER BY, including the stable id tie-breaker.
  for (const [a, b] of [[right.effectiveDate, left.effectiveDate], [right.observedAt, left.observedAt], [left.id, right.id]]) {
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}
