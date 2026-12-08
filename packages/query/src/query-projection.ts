import { statSync } from "node:fs";
import path from "node:path";

import { CANONICAL_WRITE_LOCK_DIRECTORY, normalizeVaultRoot, withCanonicalWriteLock } from "@murphai/core";
import { startCliPhase, timeCliPhase } from "@murphai/runtime-state/node/cli-timing";
import {
  extractIsoDatePrefix,
  isValidIanaTimeZone,
} from "@murphai/contracts";
import {
  resolveMetricInputKey,
  selectMetricGoalProgress,
  type MetricGoalProgress,
  type MetricPoint,
} from "@murphai/health-metrics";

import type {
  AutomaticMealPhotoCloseoutEventFilters,
  PublicSourceSleepTimes,
  PublicSourceWindow,
  PublicSourceWindowRequest,
  QueryCanonicalEntityFilters,
  QueryMetricPointFilters,
  QueryMetricTargetRow,
  QueryProjectionStatus,
  RebuildQueryProjectionResult,
} from "./query-projection-types.ts";
import {
  explainWearableDriftFromBundle,
  summarizeWearableActivityFromBundle,
  summarizeWearableBodyStateFromBundle,
  summarizeWearableDayFromBundle,
  summarizeWearableLatestFromBundle,
  summarizeWearableMetricLatestFromBundle,
  summarizeWearableMetricTrendFromBundle,
  summarizeWearableRecoveryFromBundle,
  summarizeWearableSleepFromBundle,
  summarizeWearableSleepPatternFromBundle,
  summarizeWearableSourceHealthFromBundle,
  type ProjectedWearableActivitySummary,
  type ProjectedWearableBodyStateSummary,
  type ProjectedWearableDaySummary,
  type ProjectedWearableDriftSummary,
  type ProjectedWearableLatestSummary,
  type ProjectedWearableMetricLatestSummary,
  type ProjectedWearableMetricTrendSummary,
  type ProjectedWearableRecoverySummary,
  type ProjectedWearableSleepSummary,
  type ProjectedWearableSourceHealthSummary,
  type ProjectedWearableSummaryBundle,
  type WearableMetricSummaryFilters,
  type WearableSleepPatternFilters,
  type WearableSleepPatternSummary,
  type WearableSummaryFilters,
} from "./wearables.ts";
import {
  listCanonicalSourceManifest,
  readCanonicalEntityFamilySource,
  type VaultSourceSnapshot,
} from "./vault-source.ts";
import type {
  SearchFilters,
  SearchResult,
} from "./search-shared.ts";
import {
  listStoredCanonicalEntities,
  parseAutomaticMealPhotoCloseoutOccurrenceTime,
  readStoredVaultSource,
  selectAutomaticMealPhotoCloseoutEntities,
} from "./projection/entity-store.ts";
import {
  readProjectionStatus,
  readProjectionStatusWithTentative,
} from "./projection/freshness.ts";
import {
  composePublicWearableSummaryBundleFromStoredRows,
} from "./projection/wearable-summary-compose.ts";
import {
  listStoredMetricPoints,
  listStoredMetricPointsBatch,
  listStoredMetricTargets,
  metricPointFiltersForGoalTarget,
  normalizeMetricPointFilters,
  readStoredMetricPointsForWindow,
} from "./projection/metric-store.ts";
import {
  buildWearableMetricEvidenceFromBundle,
} from "./metrics/projection.ts";
import {
  extractMetricPointsFromMetricRows,
} from "./metrics/index.ts";
import {
  publishQueryProjectionSections,
  readFreshQueryProjectionSection,
  tryReadFreshSection,
  readFreshWearableSummaryRows,
} from "./projection/rebuild.ts";
import {
  searchQueryProjection,
} from "./projection/search-store.ts";
import {
  QUERY_PROJECTION_SECTION_NAMES,
  currentQueryProjectionLocation,
  readMeta,
} from "./projection/schema.ts";
import {
  groupWearableSummaryRowsByProvider,
  readWearableSummaryRows,
  type QueryWearableSummaryRowSet,
} from "./projection/wearable-summary-store.ts";
import { resolveWearableSleepPatternReadFilters } from "./wearables/sleep-pattern.ts";

export type {
  QueryCanonicalEntityFilters,
  QueryProjectionStatus,
  RebuildQueryProjectionResult,
  QueryMetricPointFilters,
  QueryMetricTargetRow,
} from "./query-projection-types.ts";

function normalizeWearableReadDate(value: string | undefined): string | undefined {
  return value ? extractIsoDatePrefix(value) ?? value : undefined;
}

async function readFreshPublicWearableSummaryBundle(
  vaultRoot: string,
  filters: WearableSummaryFilters | WearableMetricSummaryFilters,
) {
  // Prune only rows composition would discard by date; keep every summary kind,
  // because multi-provider composition reads shared recovery/activity/sleep keys.
  const rows = await readFreshWearableSummaryRows(vaultRoot, {
    from: normalizeWearableReadDate(filters.date || filters.from),
    providers: filters.providers,
    to: normalizeWearableReadDate(filters.date || filters.to),
  });
  return composePublicWearableSummaryBundleFromStoredRows(rows, filters);
}

export async function getQueryProjectionStatus(
  vaultRoot: string,
): Promise<QueryProjectionStatus> {
  const location = currentQueryProjectionLocation(vaultRoot);
  const currentManifest = await listCanonicalSourceManifest(vaultRoot);
  const { status, tentativeEntities } = readProjectionStatusWithTentative(location, currentManifest);
  if (!tentativeEntities) return status;
  const lockPath = path.join(normalizeVaultRoot(vaultRoot), CANONICAL_WRITE_LOCK_DIRECTORY);
  if (statSync(lockPath, { throwIfNoEntry: false })) return status;
  return await withCanonicalWriteLock(vaultRoot, async () => {
    const lockedManifest = await listCanonicalSourceManifest(vaultRoot);
    return readProjectionStatus(location, lockedManifest, true, { allowTentativeFresh: false });
  });
}

export async function rebuildQueryProjection(
  vaultRoot: string,
): Promise<RebuildQueryProjectionResult> {
  return await publishQueryProjectionSections(
    vaultRoot,
    QUERY_PROJECTION_SECTION_NAMES,
    (location, manifest) => ({
      ...readProjectionStatus(location, manifest, true),
      rebuilt: true,
    }),
    { force: true },
  );
}

export async function loadProjectedVaultSource(
  vaultRoot: string,
): Promise<VaultSourceSnapshot> {
  return readFreshQueryProjectionSection(vaultRoot, "entities", readStoredVaultSource);
}

export async function listCanonicalEntitiesRuntime(
  vaultRoot: string,
  filters: QueryCanonicalEntityFilters = {},
): Promise<import("./canonical-entities.ts").CanonicalEntity[]> {
  return readFreshQueryProjectionSection(vaultRoot, "entities", database => listStoredCanonicalEntities(database, filters));
}

/** Read-only unlocked fast path for callers that can fall back to direct family reads without taking the canonical write lock. */
export async function tryListFreshCanonicalEventEntitiesRuntime(
  vaultRoot: string,
  filters: Pick<QueryCanonicalEntityFilters, "kinds" | "from" | "to" | "includeDeviceMealRevisions"> = {},
  locked = false,
): Promise<import("./canonical-entities.ts").CanonicalEntity[] | null> {
  const hit = await timeCliPhase("query-freshness", () =>
    tryReadFreshSection(vaultRoot, "entities", database =>
      listStoredCanonicalEntities(database, { ...filters, family: "event", limit: null }), locked));
  return hit ? hit.value : null;
}

/** An event list never publishes: it uses the entities section when that is
 * fresh and otherwise reads only the event sources, so a malformed record of
 * another family cannot fail it. Limits follow tag/experiment filters in the
 * usecase.
 */
export async function listCanonicalEventEntitiesRuntime(
  vaultRoot: string,
  filters: Pick<QueryCanonicalEntityFilters, "kinds" | "from" | "to" | "includeDeviceMealRevisions"> = {},
): Promise<import("./canonical-entities.ts").CanonicalEntity[]> {
  const indexed = await tryListFreshCanonicalEventEntitiesRuntime(vaultRoot, filters);
  if (indexed !== null) return indexed;

  // Do not join a pending reader: it may be waiting for our reentrant lock.
  const endWait = startCliPhase("query-wait");
  try {
    return await withCanonicalWriteLock(vaultRoot, async () => {
      endWait();
      // An entity reader may have published while this reader waited.
      const indexed = await tryListFreshCanonicalEventEntitiesRuntime(vaultRoot, filters, true);
      if (indexed !== null) return indexed;
      // A kind filter scopes the source read itself; the filter below still
      // applies, so both paths return the same entities.
      const entities = await timeCliPhase("query-source-read", () =>
        readCanonicalEntityFamilySource(
          vaultRoot,
          "event",
          filters.kinds?.length ? { eventKinds: filters.kinds } : {},
        ));
      return entities.filter((entity) => {
        if (filters.kinds?.length && (entity.kind === null || !filters.kinds.includes(entity.kind))) return false;
        if (filters.includeDeviceMealRevisions && (entity.date === null ||
          (typeof entity.attributes.source === "string" && entity.attributes.source.trim() === "device"))) return true;
        // Match the indexed COALESCE(date, substr(occurred_at, 1, 10)) predicate,
        // without changing source-owner ordering, lifecycle or visibility.
        const date = entity.date ?? entity.occurredAt?.slice(0, 10) ?? null;
        if (filters.from && (date === null || date < filters.from)) return false;
        if (filters.to && (date === null || date > filters.to)) return false;
        return true;
      });
    });
  } finally {
    endWait();
  }
}

/** Event-only automatic meal photo closeout queue: reuses a fresh entities
 * section when available and otherwise reads only meal event sources without
 * rebuilding the shared SQLite query projection.
 */
export async function listAutomaticMealPhotoCloseoutEventEntitiesRuntime(
  vaultRoot: string,
  filters: AutomaticMealPhotoCloseoutEventFilters,
): Promise<import("./canonical-entities.ts").CanonicalEntity[]> {
  const occurrenceAt = new Date(
    parseAutomaticMealPhotoCloseoutOccurrenceTime(filters.occurrenceAt),
  ).toISOString();
  const indexedFilters: QueryCanonicalEntityFilters = {
    automaticMealPhotoCloseoutAt: occurrenceAt,
    family: "event",
    kinds: ["meal"],
    limit: filters.limit ?? null,
    to: filters.to,
  };
  const tryFresh = (locked: boolean) =>
    timeCliPhase("query-freshness", () =>
      tryReadFreshSection(
        vaultRoot,
        "entities",
        (database) => listStoredCanonicalEntities(database, indexedFilters),
        locked,
      ));

  const indexed = await tryFresh(false);
  if (indexed !== null) return indexed.value;

  const endWait = startCliPhase("query-wait");
  const lockOptions = filters.lockTimeoutMs !== undefined
    ? { timeoutMs: filters.lockTimeoutMs }
    : undefined;
  try {
    return await withCanonicalWriteLock(vaultRoot, async () => {
      endWait();
      const lockedIndexed = await tryFresh(true);
      if (lockedIndexed !== null) return lockedIndexed.value;
      const entities = await timeCliPhase("query-source-read", () =>
        readCanonicalEntityFamilySource(vaultRoot, "event", { eventKinds: ["meal"] }));
      const dateBounded = filters.to
        ? entities.filter((entity) => {
            const date = entity.date ?? entity.occurredAt?.slice(0, 10) ?? null;
            return date !== null && date <= filters.to!;
          })
        : entities;
      return selectAutomaticMealPhotoCloseoutEntities(
        dateBounded,
        occurrenceAt,
        filters.limit,
      );
    }, lockOptions);
  } finally {
    endWait();
  }
}

export async function searchVaultRuntime(
  vaultRoot: string,
  query: string,
  filters: SearchFilters = {},
): Promise<SearchResult> {
  return readFreshQueryProjectionSection(vaultRoot, "entities", database => searchQueryProjection(database, query, filters));
}

export async function listMetricPointsRuntime(
  vaultRoot: string,
  filters: QueryMetricPointFilters = {},
): Promise<MetricPoint[]> {
  return readFreshQueryProjectionSection(vaultRoot, "metrics", database => listStoredMetricPoints(database, normalizeMetricPointFilters(filters)));
}

export async function listMetricPointsBatchRuntime(
  vaultRoot: string,
  filtersList: readonly QueryMetricPointFilters[],
): Promise<MetricPoint[]> {
  if (filtersList.length === 0) {
    return [];
  }

  return readFreshQueryProjectionSection(vaultRoot, "metrics", database =>
    listStoredMetricPointsBatch(database, filtersList.map(normalizeMetricPointFilters)));
}

export async function listMetricPointsByPublicSourceRuntime(
  vaultRoot: string,
  input: {
    from?: string;
    metricKeys: readonly string[];
    providers: readonly string[];
    to?: string;
  },
): Promise<Array<{ points: MetricPoint[]; provider: string }>> {
  // These points are derived from the stored wearable rows, not from the
  // metric tables, so this reader needs the wearables section.
  const metricKeys = new Set(input.metricKeys);
  const from = normalizeWearableReadDate(input.from);
  const to = normalizeWearableReadDate(input.to);
  const rowSets = await readFreshQueryProjectionSection(vaultRoot, "wearables", database =>
    input.providers.map(provider => readWearableSummaryRows(database, { from, providers: [provider], to })));
  return input.providers.map((provider, index) => {
    const bundle = composePublicWearableSummaryBundleFromStoredRows(rowSets[index]!, {
      ...(input.from ? { from: input.from } : {}),
      providers: [provider],
      ...(input.to ? { to: input.to } : {}),
    });
    return { points: publicSourceMetricPoints(bundle, metricKeys, input), provider };
  });
}

function publicSourceMetricPoints(
  bundle: ProjectedWearableSummaryBundle,
  metricKeys: ReadonlySet<string>,
  { from, to }: { from?: string; to?: string },
) {
  // Derive the complete provider evidence so malformed summaries still fail.
  // Only requested points need to survive extraction, deduplication and sorting.
  return extractMetricPointsFromMetricRows(buildWearableMetricEvidenceFromBundle(bundle), metricKeys)
    .filter(point => (from === undefined || point.effectiveDate >= from)
      && (to === undefined || point.effectiveDate <= to));
}

function collectPublicSourceWindow(
  stored: QueryWearableSummaryRowSet,
  input: PublicSourceWindowRequest,
) {
  // Health needs every summary kind for cross-provider conflict reconciliation.
  // Reuse the same ordered, decoded rows for each provider's individual results.
  const { sourceHealth } = composePublicWearableSummaryBundleFromStoredRows(stored, input, { sourceHealthOnly: true });
  const sleepProviders = new Set(sourceHealth.filter(row => row.sleepNights > 0).map(row => row.provider));
  const providers = [...new Set(sourceHealth.map(row => row.provider))].sort();
  const providerRows = groupWearableSummaryRowsByProvider(stored.rows);
  const metricKeys = new Set(input.metricKeys);
  const points: MetricPoint[] = [];
  const sleepTimesByProvider = new Map<string, PublicSourceSleepTimes[]>();
  for (const provider of providers) {
    const includeSleep = input.includeSleepTimes && sleepProviders.has(provider);
    if (!metricKeys.size && !includeSleep) continue;
    const bundle = composePublicWearableSummaryBundleFromStoredRows(providerRows(provider), input);
    if (metricKeys.size) {
      for (const point of publicSourceMetricPoints(bundle, metricKeys, input)) points.push(point);
    }
    if (includeSleep) {
      sleepTimesByProvider.set(provider, summarizeWearableSleepFromBundle(bundle, input).map(
        ({ date, sleepStartAt, sleepEndAt, sleepType, sleepState }) =>
          ({ date, sleepStartAt, sleepEndAt, sleepType, sleepState }),
      ));
    }
  }
  return { points, sleepTimesByProvider };
}

export async function readPublicSourceWindowRuntime(
  vaultRoot: string,
  input: PublicSourceWindowRequest,
): Promise<PublicSourceWindow> {
  const metricKeys = new Set(input.metricKeys.map(resolveMetricInputKey));
  const request = { ...input, metricKeys: [...metricKeys] };
  const wearable = collectPublicSourceWindow(
    await readFreshWearableSummaryRows(vaultRoot, {
      from: normalizeWearableReadDate(input.from),
      to: normalizeWearableReadDate(input.to),
    }),
    request,
  );
  const storedPoints = metricKeys.size
    ? await readFreshQueryProjectionSection(vaultRoot, "metrics", db => readStoredMetricPointsForWindow(db, request))
    : () => [];
  return {
    sleepTimesByProvider: wearable.sleepTimesByProvider,
    metricPoints(keys: readonly string[]): MetricPoint[] {
      // Keep provider order, followed by fallbacks in the selector's key order.
      const selected = new Set(keys.map(resolveMetricInputKey));
      for (const key of selected) {
        if (!metricKeys.has(key)) throw new RangeError("Metric was not requested for this public-source window.");
      }
      return wearable.points.filter(point => selected.has(point.metricKey))
        .concat([...selected].flatMap(storedPoints));
    },
  };
}

export async function summarizeWearableDayRuntime(
  vaultRoot: string,
  date: string,
  filters: Omit<WearableSummaryFilters, "date" | "from" | "to"> = {},
): Promise<ProjectedWearableDaySummary | null> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, {
    date,
    providers: filters.providers,
  });
  return summarizeWearableDayFromBundle(bundle, date);
}

export async function summarizeWearableLatestRuntime(
  vaultRoot: string,
  filters: WearableSummaryFilters = {},
): Promise<ProjectedWearableLatestSummary | null> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableLatestFromBundle(bundle, filters);
}

export async function summarizeWearableMetricLatestRuntime(
  vaultRoot: string,
  metric: string,
  filters: WearableMetricSummaryFilters = {},
): Promise<ProjectedWearableMetricLatestSummary | null> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableMetricLatestFromBundle(bundle, metric, filters);
}

export async function summarizeWearableMetricTrendRuntime(
  vaultRoot: string,
  metric: string,
  filters: WearableMetricSummaryFilters = {},
): Promise<ProjectedWearableMetricTrendSummary | null> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableMetricTrendFromBundle(bundle, metric, filters);
}

export async function explainWearableDriftRuntime(
  vaultRoot: string,
  filters: WearableMetricSummaryFilters = {},
): Promise<ProjectedWearableDriftSummary | null> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return explainWearableDriftFromBundle(bundle, filters);
}

export async function summarizeWearableSleepRuntime(
  vaultRoot: string,
  filters: WearableSummaryFilters = {},
): Promise<ProjectedWearableSleepSummary[]> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableSleepFromBundle(bundle, filters);
}

export async function summarizeWearableSleepPatternRuntime(
  vaultRoot: string,
  filters: WearableSleepPatternFilters = {},
): Promise<WearableSleepPatternSummary> {
  const { rows, readFilters, resolvedFilters, vaultTimeZone } = await readFreshQueryProjectionSection(
    vaultRoot, "wearables", database => {
      const zone = filters.timeZone === undefined ? readMeta(database, "timezone") : null;
      const vaultTimeZone = zone && isValidIanaTimeZone(zone) ? zone : undefined;
      const resolvedFilters = vaultTimeZone ? { ...filters, timeZone: vaultTimeZone } : filters;
      const readFilters = resolveWearableSleepPatternReadFilters(resolvedFilters);
      const rows = readWearableSummaryRows(database, { ...readFilters, summaryKinds: ["sleep", "source_health"] });
      return { rows, readFilters, resolvedFilters, vaultTimeZone };
    },
  );
  const bundle = composePublicWearableSummaryBundleFromStoredRows(
    rows,
    readFilters,
    { retainSourceHealthOutsideDateFilters: true },
  );
  return summarizeWearableSleepPatternFromBundle(bundle, resolvedFilters, {
    reportingTimeZoneSource: filters.timeZone !== undefined
      ? "user_filter"
      : vaultTimeZone
        ? "vault_metadata"
        : undefined,
  });
}

export async function summarizeWearableActivityRuntime(
  vaultRoot: string,
  filters: WearableSummaryFilters = {},
): Promise<ProjectedWearableActivitySummary[]> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableActivityFromBundle(bundle, filters);
}

export async function summarizeWearableBodyStateRuntime(
  vaultRoot: string,
  filters: WearableSummaryFilters = {},
): Promise<ProjectedWearableBodyStateSummary[]> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableBodyStateFromBundle(bundle, filters);
}

export async function summarizeWearableRecoveryRuntime(
  vaultRoot: string,
  filters: WearableSummaryFilters = {},
): Promise<ProjectedWearableRecoverySummary[]> {
  const bundle = await readFreshPublicWearableSummaryBundle(vaultRoot, filters);
  return summarizeWearableRecoveryFromBundle(bundle, filters);
}

export async function summarizeWearableSourceHealthRuntime(
  vaultRoot: string,
  filters: WearableSummaryFilters = {},
): Promise<ProjectedWearableSourceHealthSummary[]> {
  const rows = await readFreshWearableSummaryRows(vaultRoot, {
    from: normalizeWearableReadDate(filters.date || filters.from),
    providers: filters.providers,
    to: normalizeWearableReadDate(filters.date || filters.to),
  });
  const bundle = composePublicWearableSummaryBundleFromStoredRows(rows, filters, {
    sourceHealthOnly: true,
  });
  return summarizeWearableSourceHealthFromBundle(bundle, filters);
}

export async function listMetricTargetsRuntime(vaultRoot: string): Promise<QueryMetricTargetRow[]> {
  return readFreshQueryProjectionSection(vaultRoot, "metrics", listStoredMetricTargets);
}

export async function selectMetricGoalProgressRuntime(input: {
  goalId: string;
  now?: string;
  targetId: string;
  vaultRoot: string;
}): Promise<MetricGoalProgress | null> {
  const targets = await listMetricTargetsRuntime(input.vaultRoot);
  const target = targets.find((entry) => entry.goalId === input.goalId && entry.target.targetId === input.targetId);
  if (!target) {
    return null;
  }

  const points = await listMetricPointsRuntime(
    input.vaultRoot,
    metricPointFiltersForGoalTarget(target.target, input.now),
  );
  return selectMetricGoalProgress({ goalId: target.goalId, now: input.now, points, target: target.target });
}
