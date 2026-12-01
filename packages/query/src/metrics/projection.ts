import { isShortOrTentativeSleepSession } from "@murphai/contracts";
import { resolveMetricInputKey } from "@murphai/health-metrics";

import type { VaultReadModel } from "../read-model.ts";
import { summarizeDailySamples, type DailySampleSummary } from "../summaries.ts";
import {
  buildWearableSummaryBundleFromDataset,
  summarizeWearableActivityFromBundle,
  summarizeWearableBodyStateFromBundle,
  summarizeWearableRecoveryFromBundle,
  summarizeWearableSleepFromBundle,
  type WearableActivitySummary,
  type WearableBodyStateSummary,
  type WearableConfidenceLevel,
  type WearableRecoverySummary,
  type WearableResolvedMetric,
  type WearableSleepSummary,
  type WearableSummaryBundle,
} from "../wearables.ts";
import { collectWearableDataset } from "../wearables/candidates.ts";
import { supersededJunctionTotals } from "../wearables/metric-policies.ts";
import {
  isAppleWatchWearableSource,
  normalizeWearableOriginSourceSlug,
  resolveWearablePublicSourceProvider,
} from "../wearables/origin.ts";
import type { WearableDataset, WearableMetricSuppressionEvidence } from "../wearables/types.ts";
import { formatProviderName } from "../wearables/provider-policy.ts";
import {
  extractMetricPoints,
  type MetricPoint,
  type MetricRowEvidence,
} from "./index.ts";

const METRIC_PROJECTION_LIMIT = 365;
const HEART_RATE_ZONE_MAX_DAILY_MINUTES = 24 * 60;

export interface MetricProjection {
  dailySampleSummaries: DailySampleSummary[];
  metricPoints: MetricPoint[];
  wearableMetricRows: MetricRowEvidence[];
}

// Fixed diagnostic names, also admitted by the portable CLI timing vocabulary.
// Declared here so this browser-consumed owner never imports Node timing.
export type MetricProjectionStep =
  | "query-metric-samples"
  | "query-metric-evidence"
  | "query-metric-extract"
  | "query-metric-precedence";

export interface BuildMetricProjectionOptions {
  wearableDataset?: WearableDataset;
  // Synchronous, best-effort operation boundary from a Node-only owner. It
  // receives only a fixed name and returns that step's end callback.
  startStep?: (step: MetricProjectionStep) => () => void;
}

interface WearableMetricProjectionEvidence {
  rows: MetricRowEvidence[];
  suppressionEvidence: WearableMetricSuppressionEvidence[];
}

interface WearableMetricEvidenceResult {
  row: MetricRowEvidence;
  suppressionEvidence: WearableMetricSuppressionEvidence;
}

export function buildMetricProjection(
  vault: VaultReadModel,
  options: BuildMetricProjectionOptions = {},
): MetricProjection {
  const { startStep } = options;
  const dailySampleSummaries = observeMetricProjectionStep(startStep, "query-metric-samples",
    () => summarizeDailySamples(vault));
  const wearableMetricEvidence = observeMetricProjectionStep(startStep, "query-metric-evidence",
    () => resolveWearableMetricProjectionEvidence(vault, options));
  const wearableMetricRows = wearableMetricEvidence.rows;
  const metricPoints = observeMetricProjectionStep(startStep, "query-metric-extract", () => extractMetricPoints({
    metricRows: wearableMetricRows,
    sampleSummaries: dailySampleSummaries,
    vault,
  }));
  return {
    dailySampleSummaries,
    metricPoints: observeMetricProjectionStep(startStep, "query-metric-precedence", () =>
      applyJunctionPreciseBodyObservationPrecedence(
        applyWearableMetricSuppression(metricPoints, [
          ...wearableMetricEvidence.suppressionEvidence,
          ...junctionEnergySuppressionEvidence(metricPoints),
        ]),
      )),
    wearableMetricRows,
  };
}

function observeMetricProjectionStep<T>(
  startStep: BuildMetricProjectionOptions["startStep"],
  step: MetricProjectionStep,
  run: () => T,
): T {
  if (!startStep) {
    return run();
  }
  let endStep: (() => void) | undefined;
  try {
    endStep = startStep(step);
  } catch {
    // Optional diagnostics must not change projection output or errors.
  }
  try {
    return run();
  } finally {
    try {
      endStep?.();
    } catch {
      // Keep the original result or thrown error.
    }
  }
}

export function buildWearableMetricEvidence(vault: VaultReadModel): MetricRowEvidence[] {
  return buildWearableMetricProjectionEvidenceFromBundle(
    buildWearableSummaryBundleFromDataset(collectWearableDataset(vault, {}), { includeSourceHealth: false }),
  ).rows;
}

export function buildWearableMetricEvidenceFromBundle(bundle: WearableSummaryBundle): MetricRowEvidence[] {
  return buildWearableMetricProjectionEvidenceFromBundle(bundle).rows;
}

function resolveWearableMetricProjectionEvidence(
  vault: VaultReadModel,
  options: BuildMetricProjectionOptions,
): WearableMetricProjectionEvidence {
  const dataset = options.wearableDataset ?? collectWearableDataset(vault, {});
  return buildWearableMetricProjectionEvidenceFromBundle(
    buildWearableSummaryBundleFromDataset(dataset, { includeSourceHealth: false }),
    dataset.metricSuppressionEvidence,
  );
}

function buildWearableMetricProjectionEvidenceFromBundle(
  bundle: WearableSummaryBundle,
  additionalSuppressionEvidence: readonly WearableMetricSuppressionEvidence[] = [],
): WearableMetricProjectionEvidence {
  const sleepSummaries = summarizeWearableSleepFromBundle(bundle, { limit: METRIC_PROJECTION_LIMIT });
  const recoverySummaries = summarizeWearableRecoveryFromBundle(bundle, { limit: METRIC_PROJECTION_LIMIT });
  const activitySummaries = summarizeWearableActivityFromBundle(bundle, { limit: METRIC_PROJECTION_LIMIT });
  const bodyStateSummaries = summarizeWearableBodyStateFromBundle(bundle, { limit: METRIC_PROJECTION_LIMIT });

  const evidence = [
    ...sleepSummaries.flatMap((summary) => summaryMetricEvidence(summary, SLEEP_METRIC_EVIDENCE)),
    ...recoverySummaries.flatMap((summary) => summaryMetricEvidence(summary, RECOVERY_METRIC_EVIDENCE)),
    ...activitySummaries.flatMap((summary) => [
      ...summaryMetricEvidence(summary, ACTIVITY_METRIC_EVIDENCE),
      ...heartRateZoneMetricEvidence(summary),
    ]),
    ...bodyStateSummaries.flatMap((summary) => summaryMetricEvidence(summary, BODY_STATE_METRIC_EVIDENCE)),
  ];

  return {
    rows: evidence.map((entry) => entry.row),
    suppressionEvidence: [
      ...evidence.map((entry) => entry.suppressionEvidence),
      ...additionalSuppressionEvidence,
    ],
  };
}

type WearableSummaryBase = {
  date: string;
  sleepType?: WearableSleepSummary["sleepType"];
  sleepState?: WearableSleepSummary["sleepState"];
  summaryConfidence: {
    level: WearableConfidenceLevel;
  };
  timeZone?: string | null;
};

type WearableResolvedMetricField<TSummary> = Extract<{
  [K in keyof TSummary]: TSummary[K] extends WearableResolvedMetric ? K : never;
}[keyof TSummary], string>;

interface SummaryMetricEvidenceEntry<TField extends string> {
  metricKey: string;
  sourceKind: MetricRowEvidence["sourceKind"];
  summaryField: TField;
}

const SLEEP_METRIC_EVIDENCE = [
  { metricKey: "total-sleep-minutes", summaryField: "totalSleepMinutes", sourceKind: "sleep-summary" },
  { metricKey: "sleep-score", summaryField: "sleepScore", sourceKind: "sleep-summary" },
  { metricKey: "deep-sleep-minutes", summaryField: "deepMinutes", sourceKind: "sleep-summary" },
  { metricKey: "rem-sleep-minutes", summaryField: "remMinutes", sourceKind: "sleep-summary" },
  { metricKey: "spo2", summaryField: "spo2", sourceKind: "sleep-summary" },
  { metricKey: "lowest-spo2", summaryField: "lowestSpo2", sourceKind: "sleep-summary" },
] as const satisfies readonly SummaryMetricEvidenceEntry<WearableResolvedMetricField<WearableSleepSummary>>[];

const RECOVERY_METRIC_EVIDENCE = [
  { metricKey: "readiness-score", summaryField: "readinessScore", sourceKind: "wearable-summary" },
  { metricKey: "resting-heart-rate", summaryField: "restingHeartRate", sourceKind: "wearable-summary" },
  // Recovery is the sole daily MetricPoint owner; sleep retains HRV in its
  // presentation summary without projecting a duplicate point.
  { metricKey: "hrv-rmssd", summaryField: "hrv", sourceKind: "wearable-summary" },
] as const satisfies readonly SummaryMetricEvidenceEntry<WearableResolvedMetricField<WearableRecoverySummary>>[];

const ACTIVITY_METRIC_EVIDENCE = [
  { metricKey: "steps", summaryField: "steps", sourceKind: "activity-summary" },
  { metricKey: "activity-minutes", summaryField: "activityMinutes", sourceKind: "activity-summary" },
  { metricKey: "low-activity-minutes", summaryField: "lowActivityMinutes", sourceKind: "activity-summary" },
  { metricKey: "medium-activity-minutes", summaryField: "mediumActivityMinutes", sourceKind: "activity-summary" },
  { metricKey: "high-activity-minutes", summaryField: "highActivityMinutes", sourceKind: "activity-summary" },
  { metricKey: "workout-minutes", summaryField: "sessionMinutes", sourceKind: "activity-summary" },
  { metricKey: "workout-count", summaryField: "sessionCount", sourceKind: "activity-summary" },
  { metricKey: "active-calories", summaryField: "activeCalories", sourceKind: "activity-summary" },
  { metricKey: "activity-score", summaryField: "activityScore", sourceKind: "activity-summary" },
  { metricKey: "activity-average-heart-rate", summaryField: "activityAverageHeartRate", sourceKind: "activity-summary" },
  { metricKey: "walking-average-heart-rate", summaryField: "walkingAverageHeartRate", sourceKind: "activity-summary" },
  { metricKey: "minimum-heart-rate", summaryField: "minimumHeartRate", sourceKind: "activity-summary" },
  { metricKey: "day-strain", summaryField: "dayStrain", sourceKind: "activity-summary" },
  { metricKey: "distance-km", summaryField: "distanceKm", sourceKind: "activity-summary" },
  { metricKey: "elevation-gain-meters", summaryField: "totalElevationGainMeters", sourceKind: "activity-summary" },
  { metricKey: "estimated-vo2-max", summaryField: "estimatedVo2Max", sourceKind: "activity-summary" },
  { metricKey: "floors-climbed", summaryField: "floorsClimbed", sourceKind: "activity-summary" },
  { metricKey: "average-heart-rate", summaryField: "averageHeartRate", sourceKind: "activity-summary" },
  { metricKey: "lowest-heart-rate", summaryField: "lowestHeartRate", sourceKind: "activity-summary" },
  { metricKey: "max-heart-rate", summaryField: "maxHeartRate", sourceKind: "activity-summary" },
  { metricKey: "workout-strain", summaryField: "workoutStrain", sourceKind: "activity-summary" },
] as const satisfies readonly SummaryMetricEvidenceEntry<WearableResolvedMetricField<WearableActivitySummary>>[];

const BODY_STATE_METRIC_EVIDENCE = [
  { metricKey: "body-weight", summaryField: "weightKg", sourceKind: "wearable-summary" },
  { metricKey: "body-fat-percentage", summaryField: "bodyFatPercentage", sourceKind: "wearable-summary" },
  { metricKey: "bmi", summaryField: "bmi", sourceKind: "wearable-summary" },
  { metricKey: "lean-body-mass", summaryField: "leanBodyMassKg", sourceKind: "wearable-summary" },
  { metricKey: "waist-circumference", summaryField: "waistCircumference", sourceKind: "wearable-summary" },
  { metricKey: "body-water-percentage", summaryField: "bodyWaterPercentage", sourceKind: "wearable-summary" },
  { metricKey: "bone-mass-percentage", summaryField: "boneMassPercentage", sourceKind: "wearable-summary" },
  { metricKey: "muscle-mass-percentage", summaryField: "muscleMassPercentage", sourceKind: "wearable-summary" },
  { metricKey: "visceral-fat-index", summaryField: "visceralFatIndex", sourceKind: "wearable-summary" },
] as const satisfies readonly SummaryMetricEvidenceEntry<WearableResolvedMetricField<WearableBodyStateSummary>>[];

const SUMMARY_METRIC_EVIDENCE_ENTRIES = [
  ...SLEEP_METRIC_EVIDENCE,
  ...RECOVERY_METRIC_EVIDENCE,
  ...ACTIVITY_METRIC_EVIDENCE,
  ...BODY_STATE_METRIC_EVIDENCE,
];

export function listWearableSummaryMetricEvidenceKeys(): string[] {
  return uniqueStrings(
    SUMMARY_METRIC_EVIDENCE_ENTRIES.map((entry) => resolveMetricInputKey(entry.metricKey)),
  ).sort();
}

function summaryMetricEvidence<TField extends string>(
  summary: WearableSummaryBase & Record<TField, WearableResolvedMetric>,
  entries: readonly SummaryMetricEvidenceEntry<TField>[],
): WearableMetricEvidenceResult[] {
  return entries.map((entry) => {
    const resolved = summary[entry.summaryField];
    const confidence = isShortOrTentativeSleepSession(summary) || resolved.confidence.level === "none"
      ? summary.summaryConfidence.level : resolved.confidence.level;
    return metricEvidence(
      summary.date,
      entry.metricKey,
      resolved,
      confidence,
      entry.sourceKind,
      summary.timeZone,
      summary.sleepType,
      summary.sleepState,
    );
  });
}

function heartRateZoneMetricEvidence(summary: WearableActivitySummary): WearableMetricEvidenceResult[] {
  return summary.heartRateZones.flatMap((zone) => {
    if (
      typeof zone.zone !== "number"
      || !Number.isInteger(zone.zone)
      || zone.zone < 0
      || zone.zone > 20
      || typeof zone.durationMinutes !== "number"
      || !Number.isFinite(zone.durationMinutes)
      || zone.durationMinutes < 0
      || zone.durationMinutes > HEART_RATE_ZONE_MAX_DAILY_MINUTES
    ) {
      return [];
    }

    const metricKey = `heart-rate-zone-${zone.zone}-minutes`;
    const sourceMetric = summary.sessionMinutes;
    const selection = sourceMetric.selection;
    const sourceCandidate = selectWearableSourceCandidate(sourceMetric);
    const provider = selection.provider ?? sourceCandidate?.provider ?? null;
    const publicProvider = sourceCandidate
      ? resolveWearablePublicSourceProvider(sourceCandidate, {
          suppressJunctionSourceInstanceFallback: true,
        })
      : provider
        ? resolveWearablePublicSourceProvider({ provider })
        : null;
    const rawRefs = uniqueStrings([
      ...selection.paths,
      ...(sourceCandidate?.paths ?? []),
    ]);
    const syntheticRecordId = `activity-summary:${metricKey}:${summary.date}`;
    const contributingRecordIds = uniqueStrings([
      ...selection.recordIds,
      ...(sourceCandidate?.recordIds ?? []),
    ]);
    const recordIds = contributingRecordIds.length > 0 ? contributingRecordIds : [syntheticRecordId];
    const suppressionRecordIds = uniqueStrings([
      ...contributingRecordIds,
      ...sourceMetric.candidates.flatMap((candidate) => candidate.recordIds),
    ]);
    const zoneLabel = sanitizeContextText(zone.label);

    return [{
      row: {
        confidence: sourceMetric.confidence.level === "none"
          ? summary.summaryConfidence.level
          : sourceMetric.confidence.level,
        context: {
          candidateCount: sourceMetric.confidence.candidateCount,
          conflictingProviders: sourceMetric.confidence.conflictingProviders,
          contributingRecordIds,
          exactDuplicateCount: sourceMetric.confidence.exactDuplicateCount,
          recordedAt: selection.recordedAt,
          sourceFamily: selection.sourceFamily ?? sourceCandidate?.sourceFamily ?? null,
          sourceKind: selection.sourceKind ?? sourceCandidate?.sourceKind ?? null,
          syntheticRecordId,
          ...(zoneLabel === null ? {} : { zoneLabel }),
          zone: zone.zone,
        },
        dataOrigin: sourceCandidate?.dataOrigin ?? null,
        date: summary.date,
        externalRef: sourceCandidate?.externalRef ?? null,
        metricKey,
        provider,
        rawRefs,
        recordIds,
        sourceFamily: "derived",
        sourceKind: "activity-summary",
        sourceLabel: wearableMetricSourceLabel(metricKey, publicProvider, sourceCandidate),
        unit: "minutes",
        value: zone.durationMinutes,
      },
      suppressionEvidence: {
        date: summary.date,
        metricKey,
        recordIds: suppressionRecordIds,
      },
    }];
  });
}

const JUNCTION_PRECISE_BODY_RESOURCE_BY_METRIC = new Map<string, string>([
  [resolveMetricInputKey("bmi"), "body-mass-index"],
  [resolveMetricInputKey("body-fat-percentage"), "fat"],
  [resolveMetricInputKey("lean-body-mass"), "lean-body-mass"],
  [resolveMetricInputKey("waist-circumference"), "waist-circumference"],
]);

interface JunctionBodyObservationIdentity {
  kind: "precise" | "summary";
  key: string;
}

function applyJunctionPreciseBodyObservationPrecedence(
  points: readonly MetricPoint[],
): MetricPoint[] {
  const preciseEventIdentities = new Set(
    points.flatMap((point) => {
      const identity = resolveJunctionBodyObservationIdentity(point);
      return identity?.kind === "precise" && point.source.family === "event"
        ? [identity.key]
        : [];
    }),
  );

  if (preciseEventIdentities.size === 0) {
    return [...points];
  }

  return points.filter((point) => {
    const identity = resolveJunctionBodyObservationIdentity(point);
    if (!identity || !preciseEventIdentities.has(identity.key)) {
      return true;
    }
    return identity.kind === "precise" && point.source.family === "event";
  });
}

function resolveJunctionBodyObservationIdentity(
  point: MetricPoint,
): JunctionBodyObservationIdentity | null {
  const metricKey = resolveMetricInputKey(point.metricKey);
  const preciseResource = JUNCTION_PRECISE_BODY_RESOURCE_BY_METRIC.get(metricKey);
  if (!preciseResource) {
    return null;
  }

  const externalRef = readPlainRecord(point.provenance.externalRef);
  if (readPlainString(externalRef?.system) !== "junction") {
    return null;
  }
  const dataOrigin = readPlainRecord(point.provenance.dataOrigin);
  const sourceProviderSlug = normalizeJunctionIdentitySlug(
    readPlainString(dataOrigin?.sourceProviderSlug),
  );
  const sourceInstanceId = readPlainString(dataOrigin?.sourceInstanceId);
  const observedAtRaw = readPlainString(dataOrigin?.observedAtRaw);
  if (!sourceProviderSlug || !sourceInstanceId || !observedAtRaw) {
    return null;
  }

  const resourceType = readPlainString(externalRef?.resourceType);
  const resourcePrefix = `junction-${sourceProviderSlug}-`;
  const kind = resourceType === `${resourcePrefix}body`
    ? "summary"
    : resourceType === `${resourcePrefix}${preciseResource}`
      ? "precise"
      : null;
  if (!kind) {
    return null;
  }

  return {
    kind,
    key: [
      metricKey,
      sourceProviderSlug,
      sourceInstanceId,
      readPlainString(dataOrigin?.sourceType) ?? "",
      observedAtRaw,
    ].join("\0"),
  };
}

function normalizeJunctionIdentitySlug(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const normalized = value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return normalized || null;
}

function readPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readPlainString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

const JUNCTION_ENERGY_RESOURCES = new Map([
  ["active-calories", "calories-active"],
  ["basal-calories", "calories-basal"],
]);

function junctionEnergySuppressionEvidence(points: readonly MetricPoint[]): WearableMetricSuppressionEvidence[] {
  const totals = [];
  for (const point of points) {
    const resource = JUNCTION_ENERGY_RESOURCES.get(point.metricKey);
    if (!resource || point.source.family !== "event" || point.source.kind !== "observation") continue;
    const ref = readPlainRecord(point.provenance.externalRef);
    const origin = readPlainRecord(point.provenance.dataOrigin);
    const source = normalizeWearableOriginSourceSlug(readPlainString(origin?.sourceProviderSlug));
    if (!source || ref?.system !== "junction" || ref.resourceType !== `junction-${source}-${resource}`) continue;

    // The importer dates each active-energy hour by its last sample.
    const timestamp = Date.parse(point.observedAt);
    if (!Number.isFinite(timestamp)) continue;
    const period = resource === "calories-active" ? Math.floor(timestamp / 3_600_000) : point.effectiveDate;
    totals.push({
      bucket: `${source}|${point.metricKey}|${period}`, point, timestamp,
      sourceType: point.context.measurementMethodKey, value: point.canonicalValue,
    });
  }
  return supersededJunctionTotals(totals).map(({ point }) => ({
    date: point.effectiveDate, metricKey: point.metricKey, recordIds: [point.source.recordId],
  }));
}

function applyWearableMetricSuppression(
  points: readonly MetricPoint[],
  suppressionEvidence: readonly WearableMetricSuppressionEvidence[],
): MetricPoint[] {
  const suppressionIdsByDay = new Map<string, Set<string>>();

  for (const evidence of suppressionEvidence) {
    const dayKey = metricDayKey(resolveMetricInputKey(evidence.metricKey), evidence.date);
    const recordIds = suppressionIdsByDay.get(dayKey) ?? new Set<string>();
    for (const recordId of evidence.recordIds) {
      if (typeof recordId === "string") {
        recordIds.add(recordId);
      }
    }
    suppressionIdsByDay.set(dayKey, recordIds);
  }

  return points.filter((point) => {
    if (point.source.family !== "event" || point.source.kind !== "observation") {
      return true;
    }

    if (resolveJunctionBodyObservationIdentity(point)?.kind === "precise") {
      return true;
    }

    // Suppress the observation by its own ID. Only contributing records belong
    // in the selected value's public provenance.
    return !suppressionIdsByDay.get(metricPointDayKey(point))?.has(point.source.recordId);
  });
}

function metricPointDayKey(point: MetricPoint): string {
  return metricDayKey(point.metricKey, point.effectiveDate);
}

function metricDayKey(metricKey: string, date: string): string {
  return `${metricKey}\0${date.slice(0, 10)}`;
}

function metricEvidence(
  date: string,
  metricKey: string,
  resolved: WearableResolvedMetric,
  confidence: WearableConfidenceLevel,
  sourceKind: MetricRowEvidence["sourceKind"],
  timeZone: string | null | undefined,
  sleepType?: WearableSleepSummary["sleepType"],
  sleepState?: WearableSleepSummary["sleepState"],
): WearableMetricEvidenceResult {
  const selection = resolved.selection;
  const sourceCandidate = selectWearableSourceCandidate(resolved);
  const provider = selection.provider ?? sourceCandidate?.provider ?? null;
  const publicProvider = sourceCandidate
    ? resolveWearablePublicSourceProvider(sourceCandidate, {
        suppressJunctionSourceInstanceFallback: true,
      })
    : provider
      ? resolveWearablePublicSourceProvider({ provider })
      : null;
  const rawRefs = uniqueStrings([
    ...selection.paths,
    ...(sourceCandidate?.paths ?? []),
  ]);
  const syntheticRecordId = `${sourceKind}:${metricKey}:${date}`;
  // Public provenance stays limited to the selected/source record IDs.
  // Suppression has its own internal ID list below so losing candidates can
  // suppress raw duplicates without corrupting anchored experiment evidence.
  const contributingRecordIds = uniqueStrings([
    ...selection.recordIds,
    ...(sourceCandidate?.recordIds ?? []),
  ]);
  const recordIds = contributingRecordIds.length > 0 ? contributingRecordIds : [syntheticRecordId];
  const suppressionRecordIds = uniqueStrings([
    ...contributingRecordIds,
    ...resolved.candidates.flatMap((candidate) => candidate.recordIds),
  ]);

  return {
    row: {
      confidence,
      context: {
        candidateCount: resolved.confidence.candidateCount,
        conflictingProviders: resolved.confidence.conflictingProviders,
        contributingRecordIds,
        exactDuplicateCount: resolved.confidence.exactDuplicateCount,
        recordedAt: selection.recordedAt,
        sleepType,
        sleepState,
        sourceFamily: selection.sourceFamily ?? sourceCandidate?.sourceFamily ?? null,
        sourceKind: selection.sourceKind ?? sourceCandidate?.sourceKind ?? null,
        syntheticRecordId,
        timeZone: timeZone ?? undefined,
      },
      dataOrigin: sourceCandidate?.dataOrigin ?? null,
      date,
      externalRef: sourceCandidate?.externalRef ?? null,
      metricKey,
      provider,
      rawRefs,
      recordIds,
      sourceFamily: "derived",
      sourceKind,
      sourceLabel: wearableMetricSourceLabel(metricKey, publicProvider, sourceCandidate),
      unit: selection.unit ?? sourceCandidate?.unit ?? null,
      value: selection.value,
    },
    suppressionEvidence: {
      date,
      metricKey,
      recordIds: suppressionRecordIds,
    },
  };
}

function wearableMetricSourceLabel(
  metricKey: string,
  publicProvider: string | null,
  candidate: WearableResolvedMetric["candidates"][number] | null,
): string {
  if (metricKey === "resting-heart-rate" && candidate && isAppleWatchWearableSource(candidate)) {
    return "Apple Watch";
  }
  return publicProvider ? formatProviderName(publicProvider) : candidate?.title ?? "Wearable summary";
}

function selectWearableSourceCandidate(resolved: WearableResolvedMetric): WearableResolvedMetric["candidates"][number] | null {
  const selectedRecordIds = new Set(resolved.selection.recordIds);
  return resolved.candidates.find((candidate) =>
    candidate.provider === resolved.selection.provider
      && candidate.recordIds.some((recordId) => selectedRecordIds.has(recordId))
  )
    ?? resolved.candidates.find((candidate) => candidate.provider === resolved.selection.provider)
    ?? resolved.candidates[0]
    ?? null;
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))];
}

function sanitizeContextText(value: string | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 80 && !/[\u0000-\u001f\u007f]/u.test(trimmed)
    ? trimmed
    : null;
}
