import type { MedicalSummary } from "../medical-summary.ts";
import type { StrengthSession, DetailedWorkout, ProjectedActivitySession } from "./activity-session-types.ts";
import type { CanonicalRecordClass } from "../canonical-entities.ts";
import type {
  BloodTestFastingStatus,
  ExperimentOutcome,
  MemoryDemographics,
  CompanionMealsProjection,
  TestResultStatus,
} from "@murphai/contracts";
import {
  BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
  BROWSER_VAULT_REPLICA_SCHEMA,
} from "@murphai/contracts/browser-vault";
import type {
  OverviewExperiment,
  OverviewWeeklySampleSummary,
} from "../overview.ts";
import type { JournalView } from "../journal-view.ts";
import type { VaultReadModel } from "../read-model.ts";
import type { TimelineEntry } from "../timeline.ts";
import type {
  MetricConfidence,
  MetricComparator,
  MetricGoalProgressStatus,
  MetricGrain,
  MetricPoint,
  MetricSelectionStatus,
  MetricStatistic,
} from "@murphai/health-metrics";
import type { BrowserVaultMetricBucketId } from "./metric-buckets.ts";

/** Each local day's run distance in the vault, for the last year. Absent on replicas built before it shipped: unknown, never zero. */
export interface CompanionRunsProjection {
  schemaVersion: 1;
  days: { date: string; km: number }[];
}

export {
  BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
  BROWSER_VAULT_REPLICA_SCHEMA,
};
export const BROWSER_VAULT_REPLICA_POLICY_ID = "health-vault-browser";

export const BODY_PREVIEW_CHARS = 280;
export const METRIC_LOOKBACK_DAYS = 365;
export const TIMELINE_LIMIT = 240;
export const SOURCE_HEALTH_LIMIT = 24;
export const WEEKLY_SAMPLE_LOOKBACK_DAYS = 365;

export const INCLUDED_FAMILIES = [
  "allergy",
  "assessment",
  "condition",
  "event",
  "experiment",
  "family",
  "genetics",
  "goal",
  "journal",
  "protocol",
  "regimen",
  "provider",
  "sample",
  "workout_format",
] as const;

export const EXCLUDED_FAMILIES = [
  "audit",
  "core",
  "food",
  "habitat",
  "recipe",
] as const;

export type BrowserVaultEntityFamily = (typeof INCLUDED_FAMILIES)[number];

export interface BrowserVaultReplicaPolicy {
  bodyPreviewChars: number;
  excludedFamilies: string[];
  id: typeof BROWSER_VAULT_REPLICA_POLICY_ID;
  includedFamilies: string[];
  metricLookbackDays: number;
}

export interface BrowserVaultReplicaSource {
  dataVersion: string;
  sourceBundleHash: string;
}

export interface BrowserVaultEntityLink {
  targetId: string;
  type: string;
}

export interface BrowserVaultEntity {
  attributes: Record<string, unknown>;
  bodyPreview: string | null;
  date: string | null;
  experimentSlug: string | null;
  family: string;
  id: string;
  kind: string;
  links: BrowserVaultEntityLink[];
  lookupIds: string[];
  occurredAt: string | null;
  recordClass: CanonicalRecordClass;
  status: string | null;
  stream: string | null;
  tags: string[];
  title: string | null;
}

export interface BrowserVaultSummaryConfidence {
  level: MetricConfidence;
}

export interface BrowserVaultLabResultReferenceRange {
  high?: number;
  low?: number;
  text?: string;
}

export type BrowserVaultLabSpecimenKind = "plasma" | "serum" | "whole_blood";

export interface BrowserVaultLabResultRow {
  analyte: string;
  biomarkerKey: string | null;
  comparator: MetricComparator | null;
  date: string;
  /** Opaque identity shared by results from one canonical test. Legacy rows have no draw identity. */
  drawId: string | null;
  fastingStatus: BloodTestFastingStatus;
  flag: string | null;
  id: string;
  labName: string | null;
  metricKey: string;
  normalizedUnit: string | null;
  normalizedValue: number | null;
  /** Available on newer publications when the canonical test supplies these timestamps. */
  collectedAt?: string;
  reportedAt?: string;
  observedAt: string;
  parentResultStatus: TestResultStatus;
  referenceRange: BrowserVaultLabResultReferenceRange | null;
  rowSchema: "murph.browser-vault.lab-result-row.v1";
  sourceLabel: string | null;
  specimenKind: BrowserVaultLabSpecimenKind | null;
  textValue: string | null;
  unit: string | null;
  value: number | null;
}

export interface BrowserVaultMetricRow {
  biomarkerKey: string | null;
  comparator?: MetricComparator | null;
  confidence: MetricConfidence;
  context: Record<string, unknown>;
  date: string;
  grain: MetricGrain;
  id: string;
  metricKey: string;
  observedAt: string;
  pointIds: string[];
  recordIds: string[];
  rowSchema: "murph.browser-vault.metric-row.v1";
  sourceFamily: string | null;
  sourceKind: string | null;
  sourceLabel: string | null;
  statistic: MetricStatistic;
  unit: string | null;
  value: number | null;
  valueLabel: string | null;
}

export interface BrowserVaultMetricSelectionWarning {
  code: "COMPARATOR_VALUE" | "LOW_SAMPLE_COUNT" | "MIXED_SOURCES" | "SOURCE_STALE" | "UNIT_NOT_NORMALIZED" | "METHOD_CHANGED";
  message: string;
}

export interface BrowserVaultMetricSelectionRow {
  biomarkerKey: string | null;
  confidence: MetricConfidence;
  effectiveDate: string | null;
  id: string;
  metricKey: string;
  observedAt: string | null;
  pointIds: string[];
  recordIds: string[];
  selectedMetricRowId: string | null;
  selectionSchema: "murph.browser-vault.metric-selection.v1";
  sourceLabel: string | null;
  status: MetricSelectionStatus;
  unit: string | null;
  value: number | null;
  valueLabel: string | null;
  warnings: BrowserVaultMetricSelectionWarning[];
}

export interface BrowserVaultTimelineRow {
  date: string;
  entityId: string;
  entryType: TimelineEntry["entryType"];
  family: string;
  id: string;
  kind: string;
  occurredAt: string;
  stream: string | null;
  tags: string[];
  title: string;
}

export interface BrowserVaultSearchRow {
  date: string | null;
  entityId: string;
  family: string;
  id: string;
  kind: string;
  occurredAt: string | null;
  tags: string[];
  text: string;
  title: string | null;
}

export interface BrowserVaultSourceHealthRow {
  activityDays: number;
  bodyStateDays: number;
  conflictCount: number;
  firstDate: string | null;
  lastDate: string | null;
  latestRecordedAt: string | null;
  provider: string;
  providerDisplayName: string;
  recoveryDays: number;
  selectedMetrics: number;
  sleepNights: number;
  stalenessVsNewestDays: number | null;
}

export interface BrowserVaultAssistantSummary {
  highlights: string[];
  latestDate: string | null;
}

export interface BrowserVaultMetricGoalProgressRow {
  currentValue: number | null;
  currentValueLabel: string | null;
  deltaToTarget: number | null;
  goalId: string;
  metricKey: string;
  selectedPointIds: string[];
  status: MetricGoalProgressStatus;
  targetId: string;
  targetValueLabel: string;
  unit: string;
  warnings: BrowserVaultMetricSelectionWarning[];
}

export interface BrowserVaultReplica {
  /** Absent before generation 18, or when memory could not be read: unknown.
   * No canonical memory text is exported. */
  demographics?: MemoryDemographics;
  /** Resolved vault name; absent on older replicas or when unreadable. */
  displayName?: string;
  assistantSummary: BrowserVaultAssistantSummary;
  entities: BrowserVaultEntity[];
  /** Absent only on replicas produced before canonical outcome projection shipped. */
  experimentOutcomes?: ExperimentOutcome[];
  generatedAt: string;
  /** Absent only on legacy replicas produced before generation-aware freshness. */
  generation?: number;
  /** Highest system-mailbox laneSeq guaranteed reflected for member actions in this replica. */
  memberActionsThrough?: string;
  labResultRows: BrowserVaultLabResultRow[];
  medicalSummary?: MedicalSummary;
  /** Absent only on replicas produced before the derived Journal view shipped. */
  journal?: JournalView;
  /** Absent on older replicas or when canonical timezone is unavailable. */
  meals?: CompanionMealsProjection;
  /** Absent on replicas built before run days shipped: unknown, never zero. */
  runs?: CompanionRunsProjection;
  /** Provider of the selected main sleep window, keyed by local wake date. */
  sleepTimingProviders?: Record<string, string>;
  sleepTiming?: { date: string; startAt: string; endAt: string; timeZone: string }[];
  /** Recognized types for sessions represented as other in the legacy projection. */
  detailedWorkouts?: DetailedWorkout[];
  strengthSessions?: StrengthSession[];
  activitySessions?: ProjectedActivitySession[];
  metricGoalProgressRows: BrowserVaultMetricGoalProgressRow[];
  metricRows: BrowserVaultMetricRow[];
  metricSelectionRows: BrowserVaultMetricSelectionRow[];
  policy: BrowserVaultReplicaPolicy;
  schema: typeof BROWSER_VAULT_REPLICA_SCHEMA;
  searchRows: BrowserVaultSearchRow[];
  source: BrowserVaultReplicaSource;
  sourceHealthRows: BrowserVaultSourceHealthRow[];
  timelineRows: BrowserVaultTimelineRow[];
  weeklySampleSummaries: OverviewWeeklySampleSummary[];
  /** Absent only on legacy replicas produced before compact home state shipped. */
  hasLabBiomarkers?: boolean;
}

type BrowserVaultLegacyCompatibleCoreReplica = Pick<
  BrowserVaultReplica,
  | "demographics"
  | "displayName"
  | "assistantSummary"
  | "entities"
  | "generatedAt"
  | "generation"
  | "memberActionsThrough"
  | "hasLabBiomarkers"
  | "journal"
  | "meals"
  | "policy"
  | "sleepTimingProviders"
  | "sleepTiming"
  | "detailedWorkouts"
  | "strengthSessions"
  | "activitySessions"
  | "runs"
  | "schema"
  | "searchRows"
  | "source"
  | "timelineRows"
  | "weeklySampleSummaries"
>;

export type BrowserVaultCoreReplica = Omit<
  BrowserVaultLegacyCompatibleCoreReplica,
  "hasLabBiomarkers"
> & {
  hasLabBiomarkers: boolean;
};

export type BrowserVaultMetricsReplica = BrowserVaultCoreReplica & Pick<
  BrowserVaultReplica,
  | "experimentOutcomes"
  | "metricGoalProgressRows"
  | "metricRows"
  | "metricSelectionRows"
  | "sourceHealthRows"
> & {
  experimentOutcomes: ExperimentOutcome[];
};

export type BrowserVaultMetricsIndexReplica = BrowserVaultCoreReplica & Pick<
  BrowserVaultReplica,
  | "experimentOutcomes"
  | "metricGoalProgressRows"
  | "metricSelectionRows"
  | "sourceHealthRows"
> & {
  experimentOutcomes: ExperimentOutcome[];
};

export type BrowserVaultLabsReplica = BrowserVaultCoreReplica & Pick<
  BrowserVaultReplica,
  "labResultRows" | "medicalSummary"
>;

export interface CreateBrowserVaultReplicaInput {
  summaryIdentity?: Pick<MedicalSummary, "name" | "dob">;
  demographics?: MemoryDemographics;
  /** Resolved vault name; absent on older replicas or when unreadable. */
  displayName?: string;
  experimentOutcomes?: readonly ExperimentOutcome[];
  generatedAt?: string;
  /** Highest system-mailbox laneSeq guaranteed reflected for member actions in this replica. */
  memberActionsThrough?: string;
  metricPoints: readonly MetricPoint[];
  signal?: AbortSignal;
  sourceBundleHash: string;
  vault: VaultReadModel;
}

export interface BrowserVaultEntityFilters {
  families?: readonly string[];
  from?: string;
  ids?: readonly string[];
  kinds?: readonly string[];
  statuses?: readonly string[];
  tags?: readonly string[];
  text?: string;
  to?: string;
}

export interface BrowserVaultMetricFilters {
  biomarkerKey?: string;
  from?: string;
  grain?: MetricGrain;
  metricKey?: string;
  to?: string;
}

export interface BrowserVaultLabResultFilters {
  biomarkerKey?: string;
  from?: string;
  metricKey?: string;
  to?: string;
}

export type BrowserVaultMetricSelectionFilters = Pick<BrowserVaultMetricFilters, "biomarkerKey" | "metricKey">;

export interface BrowserVaultTimelineFilters {
  families?: readonly string[];
  from?: string;
  kinds?: readonly string[];
  tags?: readonly string[];
  to?: string;
}

export interface BrowserVaultSearchFilters {
  families?: readonly string[];
}

interface BrowserVaultCoreQueryAccess {
  entities: {
    get(idOrLookupId: string): BrowserVaultEntity | null;
    list(filters?: BrowserVaultEntityFilters): BrowserVaultEntity[];
  };
  search(query: string, filters?: BrowserVaultSearchFilters): BrowserVaultSearchRow[];
  timeline: {
    list(filters?: BrowserVaultTimelineFilters): BrowserVaultTimelineRow[];
  };
}

export type BrowserVaultMetricSeriesCoverage =
  | { bucketId: BrowserVaultMetricBucketId; status: "unloaded" }
  | { bucketId: BrowserVaultMetricBucketId | null; rowCount: 0; status: "loaded-empty" }
  | { bucketId: BrowserVaultMetricBucketId; rowCount: number; status: "loaded" };

interface BrowserVaultMetricsQueryAccess {
  metricGoals: {
    progress(filters?: { goalId?: string; metricKey?: string }): BrowserVaultMetricGoalProgressRow[];
  };
  metrics: {
    latestRow(filters?: BrowserVaultMetricFilters): BrowserVaultMetricRow | null;
    list(filters?: BrowserVaultMetricFilters): BrowserVaultMetricRow[];
    series(filters?: BrowserVaultMetricFilters): BrowserVaultMetricRow[];
    seriesMany(filters: readonly BrowserVaultMetricFilters[]): BrowserVaultMetricRow[][];
  };
  metricSelections: {
    get(idOrMetricKey: string): BrowserVaultMetricSelectionRow | null;
    getByBiomarker(biomarkerKey: string): BrowserVaultMetricSelectionRow | null;
    list(filters?: BrowserVaultMetricSelectionFilters): BrowserVaultMetricSelectionRow[];
  };
}

interface BrowserVaultLabsQueryAccess {
  labResults: {
    list(filters?: BrowserVaultLabResultFilters): BrowserVaultLabResultRow[];
  };
}

export interface BrowserVaultCoreQueryClient extends BrowserVaultCoreQueryAccess {
  capability: "core";
  replica: BrowserVaultCoreReplica;
}

export interface BrowserVaultMetricsQueryClient extends BrowserVaultCoreQueryAccess, BrowserVaultMetricsQueryAccess {
  capability: "core+metrics";
  replica: BrowserVaultMetricsReplica;
}

/** A route-scoped metrics client. Its replica intentionally has no metricRows field. */
export interface BrowserVaultInteractiveMetricsQueryClient extends BrowserVaultCoreQueryAccess, BrowserVaultMetricsQueryAccess {
  capability: "core+metrics-partial";
  loadedMetricBuckets: readonly BrowserVaultMetricBucketId[];
  metricCoverage: {
    get(metricKey: string): BrowserVaultMetricSeriesCoverage;
  };
  replica: BrowserVaultMetricsIndexReplica;
}

export interface BrowserVaultInteractiveQueryClient extends BrowserVaultCoreQueryAccess, BrowserVaultMetricsQueryAccess, BrowserVaultLabsQueryAccess {
  capability: "core+metrics-partial+labs";
  loadedMetricBuckets: readonly BrowserVaultMetricBucketId[];
  metricCoverage: BrowserVaultInteractiveMetricsQueryClient["metricCoverage"];
  replica: BrowserVaultMetricsIndexReplica & Pick<BrowserVaultReplica, "labResultRows" | "medicalSummary">;
}

export interface BrowserVaultLabsQueryClient extends BrowserVaultCoreQueryAccess, BrowserVaultLabsQueryAccess {
  capability: "core+labs";
  replica: BrowserVaultLabsReplica;
}

export interface BrowserVaultQueryClient extends BrowserVaultCoreQueryAccess, BrowserVaultMetricsQueryAccess, BrowserVaultLabsQueryAccess {
  capability: "core+metrics+labs";
  replica: BrowserVaultReplica & {
    experimentOutcomes: ExperimentOutcome[];
    hasLabBiomarkers: boolean;
  };
}

export type BrowserVaultCoreCapableQueryClient =
  | BrowserVaultCoreQueryClient
  | BrowserVaultInteractiveMetricsQueryClient
  | BrowserVaultInteractiveQueryClient
  | BrowserVaultMetricsQueryClient
  | BrowserVaultLabsQueryClient
  | BrowserVaultQueryClient;

export type BrowserVaultMetricsCapableQueryClient =
  | BrowserVaultMetricsQueryClient
  | BrowserVaultQueryClient;

export type BrowserVaultMetricSeriesCapableQueryClient =
  | BrowserVaultInteractiveMetricsQueryClient
  | BrowserVaultInteractiveQueryClient
  | BrowserVaultMetricsCapableQueryClient;

export type BrowserVaultLabsCapableQueryClient =
  | BrowserVaultLabsQueryClient
  | BrowserVaultInteractiveQueryClient
  | BrowserVaultQueryClient;
