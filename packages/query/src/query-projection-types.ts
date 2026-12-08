import type { GoalMetricTarget, MetricPoint } from "@murphai/health-metrics";
import type { ProjectedWearableSleepSummary } from "./wearables.ts";

export interface QueryProjectionStatus {
  dbPath: string;
  exists: boolean;
  schemaVersion: string | null;
  builtAt: string | null;
  entityCount: number;
  searchDocumentCount: number;
  fresh: boolean;
}

export interface RebuildQueryProjectionResult extends QueryProjectionStatus {
  rebuilt: true;
}

export interface QueryMetricPointFilters {
  biomarkerKey?: string;
  from?: string;
  limit?: number | null;
  metricKey?: string;
  to?: string;
}

export interface QueryCanonicalEntityFilters {
  /** Select retained automatic meal photos and revisions from this closeout occurrence. */
  automaticMealPhotoCloseoutAt?: string;
  family?: string;
  families?: readonly string[];
  /** Also match these family names when a public kind aliases a whole family. */
  kindAliasFamilies?: readonly string[];
  status?: string;
  streams?: readonly string[];
  tags?: readonly string[];
  experimentSlug?: string;
  /** Select the first matches in readVault/listEntities order. */
  canonicalOrder?: boolean;
  /** Keep imported meal corrections eligible before their final day is known. */
  includeDeviceMealRevisions?: boolean;
  from?: string;
  kinds?: readonly string[];
  limit?: number | null;
  to?: string;
}

export interface AutomaticMealPhotoCloseoutEventFilters {
  limit?: number | null;
  /** Optional canonical write lock wait budget (ms) when falling back to direct event-ledger reads. */
  lockTimeoutMs?: number;
  occurrenceAt: string;
  to?: string;
}

export interface QueryMetricTarget {
  goalId: string;
  id: string;
  target: GoalMetricTarget;
}

export type QueryMetricTargetRow = QueryMetricTarget;

/** Inclusive civil dates. Stored metric points can be restricted to the caller's fallback sources. */
export interface PublicSourceWindowRequest {
  from: string;
  to: string;
  metricKeys: readonly string[];
  includeSleepTimes?: boolean;
  includeStoredPoint?: (point: MetricPoint) => boolean;
}

export type PublicSourceSleepTimes = Pick<ProjectedWearableSleepSummary,
  "date" | "sleepStartAt" | "sleepEndAt" | "sleepType" | "sleepState">;

export interface PublicSourceWindow {
  sleepTimesByProvider: ReadonlyMap<string, readonly PublicSourceSleepTimes[]>;
  /** Select already-read points in provider order, followed by stored points in key order. */
  metricPoints(keys: readonly string[]): MetricPoint[];
}
