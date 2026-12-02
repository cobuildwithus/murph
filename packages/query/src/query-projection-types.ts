import type { GoalMetricTarget } from "@murphai/health-metrics";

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

export interface QueryMetricTarget {
  goalId: string;
  id: string;
  target: GoalMetricTarget;
}

export type QueryMetricTargetRow = QueryMetricTarget;
