import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readMemoryDemographics } from "@murphai/core";

import {
  activityTextMatchesKind,
  deviceDataOriginSchema,
  formatTimeZoneDateTimeParts,
  hasMemoryDisplayNameEvidence,
  isShortOrTentativeSleepSession,
  isStrictIsoDate,
  isStrictIsoDateTime,
  memoryDisplayNameSchema,
  normalizeActivityKindToken,
  normalizeIanaTimeZone,
  parseFrontmatterDocument,
  resolveMemoryDisplayName,
  validateCurrentVaultMetadata,
  VAULT_LAYOUT,
} from "@murphai/contracts";
import {
  buildHostedVaultShareProjectionScopeKey,
  HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS,
  isHostedVaultShareRecentDateProjectionKind,
  parseHostedVaultShareDeliverRequest,
  parseHostedVaultShareSleepClassification,
  serializeHostedVaultShareProjectionContentDigestInput,
  getHostedVaultShareProjectionMaxRecords,
  HOSTED_VAULT_SHARE_SERIALIZED_PROJECTION_MAX_BYTES,
  getHostedVaultShareActivityDistanceProjectionSpec,
  getHostedVaultShareActivityMinutesProjectionSpec,
  getHostedVaultShareActivitySessionCountProjectionSpec,
  getHostedVaultShareDailyMetricProjectionSpec,
  hostedVaultShareRetainedHistoryDays,
  memberAgeGroupFromBirthYear,
  HOSTED_VAULT_SHARE_BROAD_ACTIVITY_MINUTES_SEMANTICS,
  HOSTED_VAULT_SHARE_CANONICAL_WORKOUT_DAY_SEMANTICS,
  HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES,
  HOSTED_VAULT_SHARE_DEVICE_SYNC_STATUS_PROJECTION_KIND,
  HOSTED_VAULT_SHARE_HEART_RATE_ZONE_LABEL_MAX_LENGTH,
  HOSTED_VAULT_SHARE_HEART_RATE_ZONES_MAX_PER_DAY,
  hostedVaultShareWorkoutsFitDailyCapacity,
  HOSTED_VAULT_SHARE_PROFILE_NAME_MAX_LENGTH,
  HOSTED_VAULT_SHARE_PROFILE_NAME_RECORD_KEY,
  HOSTED_VAULT_SHARE_SLEEP_METRIC_MAX_SOURCES,
  HOSTED_VAULT_SHARE_SLEEP_METRIC_MAX_WEARABLE_SOURCES,
  HOSTED_VAULT_SHARE_SOURCE_TAGGED_WORKOUTS_MAX_PER_DAY,
  HOSTED_VAULT_SHARE_TIME_ZONE_RECORD_KEY,
  HOSTED_VAULT_SHARE_WORKOUT_GENERIC_KIND,
  HOSTED_VAULT_SHARE_WORKOUT_KIND_MAX_LENGTH,
  HOSTED_VAULT_SHARE_WORKOUT_TIME_SEMANTICS,
  resolveHostedVaultShareDataSource,
  type HostedVaultShareActivityDistanceProjectionSpec,
  type HostedVaultShareActivityMinutesProjectionSpec,
  type HostedVaultShareActivitySessionCountProjectionSpec,
  type HostedVaultShareDeliveryRecord,
  type HostedVaultShareAgeGroup,
  type HostedVaultShareDataSource,
  type HostedVaultShareDailyMetricProjectionSpec,
  type HostedVaultShareActiveProjectionKindsResponse,
  type HostedVaultShareProjectionKind,
  type HostedVaultShareProjectionMode,
  type HostedVaultShareProjectionScope,
  type HostedVaultShareSleepMetricSource,
  type HostedVaultShareWorkout,
} from "@murphai/hosted-execution/vault-share";
import {
  type ProjectedWearableSleepSummary,
  listCanonicalEntities,
  isManualMetricSource,
  readPublicSourceWindow,
  type PublicSourceWindowRequest,
  readMealNutritionTotals,
  readMemoryDocument,
  resolveAdherenceObservationActivityKind,
  resolveWearablePublicSourceProvider,
  selectAuthoritativeMetricPoint,
  selectMetricSeries,
  type CanonicalEntity,
  type MealNutritionDayTotal,
  type MealNutritionTotalsResult,
  type MetricPoint,
  type MetricSeriesPoint,
  type WearableExternalRef,
} from "@murphai/query";

import type { HostedRuntimeVaultSharePort } from "./platform.ts";
import {
  emptyHostedVaultShareProjectionPublicationState,
  readHostedVaultShareProjectionPublicationState,
  type HostedVaultShareProjectionPublication,
  type HostedVaultShareProjectionPublicationState,
  upsertHostedVaultShareProjectionPublication,
  writeHostedVaultShareProjectionPublicationState,
} from "./vault-share-publication-state.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_MAX_MINUTES = 24 * 60;
const DAY_MAX_DISTANCE_METERS = 1_000_000;
const DAY_MAX_SESSIONS = 100;
const ACTIVITY_SESSION_DUPLICATE_MIN_OVERLAP_RATIO = 0.8;
const HEART_RATE_ZONE_MINUTES_METRIC_KEY_PATTERN = /^heart-rate-zone-(\d+)-minutes$/u;
const WORKOUT_DAY_METRIC_KEYS = ["workout-count", "workout-minutes"];
const HEART_RATE_ZONE_MINUTES_METRIC_KEYS = Array.from(
  { length: 21 },
  (_, zone) => `heart-rate-zone-${zone}-minutes`,
);

// Dated metric grants publish this member-local retention window; the pair
// board's four metrics retain longer (hostedVaultShareRetainedHistoryDays).
// Short reporting windows are selected by the shared-read owner, not here.
export const HOSTED_VAULT_SHARE_PROJECTION_NIGHT_WINDOW = HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS;

export const HOSTED_VAULT_SHARE_PROJECTION_MAX_NIGHT_AGE_DAYS = HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1;

export const HOSTED_VAULT_SHARE_PROJECTION_DAILY_RECORD_WINDOW = HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS;

export const HOSTED_VAULT_SHARE_PROJECTION_MAX_DAILY_RECORD_AGE_DAYS = HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1;

export function buildHostedVaultShareProjectionContentDigest(input: {
  memberTimeZone?: string;
  memberAgeGroup?: HostedVaultShareAgeGroup;
  projectionScope: HostedVaultShareProjectionScope;
  records: readonly HostedVaultShareDeliveryRecord[];
}): string {
  return createHash("sha256")
    .update(serializeHostedVaultShareProjectionContentDigestInput(input))
    .digest("base64url");
}

// Canonical source dates can straddle either side of an event-local date.
// At 90 dates plus two boundary dates, the complete 104-workout/day shape and
// one overflow probe total 9,569 rows, below the query owner's 10,000-row cap.
const ACTIVITY_SESSION_SOURCE_ROW_LIMIT =
  HOSTED_VAULT_SHARE_SOURCE_TAGGED_WORKOUTS_MAX_PER_DAY * (HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS + 2);

const HOSTED_VAULT_SHARE_WORKOUT_CALENDAR_TIME_ZONE = "Etc/GMT+12";

function projectionCutoffDate(currentDate: string, maxAgeDays: number): string | null {
  return shiftIsoDate(currentDate, -maxAgeDays);
}

function isDateInProjectionWindow(
  date: string,
  currentDate: string,
  maxAgeDays: number,
): boolean {
  const cutoffDate = projectionCutoffDate(currentDate, maxAgeDays);
  return cutoffDate !== null
    && isStrictIsoDate(date)
    && date >= cutoffDate
    && date <= currentDate;
}

type MetricSourceOwnerPoint = Pick<
  MetricSeriesPoint,
  "recordIds" | "sourceFamily" | "sourceKind"
>;

type MetricSourceRevisionPoint = MetricSourceOwnerPoint & Pick<
  MetricSeriesPoint,
  "observedAt" | "pointIds"
> & {
  recordedAt?: string | null;
};

type PublicSourceProjectionPoint = {
  source?: HostedVaultShareDataSource;
};

type DailyMetricProjectionPoint = MetricSourceRevisionPoint & Pick<
  MetricSeriesPoint,
  "context" | "date" | "grain" | "metricKey" | "sourceLabel" | "statistic" | "unit" | "value"
> & PublicSourceProjectionPoint & {
  provisional?: boolean;
  recordedAt?: string | null;
  sources?: readonly HostedVaultShareSleepMetricSource[];
};

type WorkoutMetricProjectionRow = MetricSourceRevisionPoint & Pick<
  MetricSeriesPoint,
  "date" | "grain" | "metricKey" | "statistic" | "value"
> & PublicSourceProjectionPoint;

type HeartRateZoneMetricProjectionRow = MetricSourceRevisionPoint & Pick<
  MetricSeriesPoint,
  "context" | "date" | "grain" | "metricKey" | "statistic" | "value"
> & PublicSourceProjectionPoint;

export type ActivitySessionProjectionRow = MetricSourceRevisionPoint & PublicSourceProjectionPoint & {
  activityKind: string | null;
  date: string;
  distanceMeters?: number | null;
  durationMinutes?: number | null;
  endedAt?: string | null;
  isWorkout: boolean;
  startedAt?: string | null;
  timeZone?: string | null;
};

type ProjectableWorkoutCandidate = {
  row: ActivitySessionProjectionRow;
  startedAtMs: number;
  timeZone: string;
  workout: HostedVaultShareWorkout;
};

type ActivitySessionProjectionReadResult = {
  complete: boolean;
  rows: ActivitySessionProjectionRow[];
};

type ProjectableProfileNameResolution = {
  displayName: string;
  occurredAt: string;
  sourceRevision: string;
};

type ProjectableMemoryProfileNameRead =
  | { resolution: ProjectableProfileNameResolution; status: "resolved" }
  | { status: "absent" | "no-evidence" | "unresolved" };

export interface HostedVaultShareProjectionOfferResult {
  failureReason?:
    | "serialized_projection_too_large"
    | "delivery_exception"
    | "scope_failed";
  outcome:
    | "continued"
    | "deferred"
    | "delivered"
    | "error"
    | "no-active-share"
    | "no-port"
    | "no-projectable-records"
    | "preempted";
}

export type HostedVaultShareProjectionScopeResolution =
  | {
    generationTokensByProjectionScopeKey: Record<string, string>;
    hasDeferredProjectionWork: boolean;
    outcome: "active-scopes";
    publishedSourceWorkspaceVersionByProjectionScopeKey: Record<string, string>;
    projectionMode?: HostedVaultShareProjectionMode;
    projectionScopes: HostedVaultShareProjectionScope[];
  }
  | { outcome: "deferred" }
  | { outcome: "error" }
  | { outcome: "no-active-share" };

export interface HostedVaultShareProjectionCapture {
  hasDeferredProjectionWork: boolean;
  publishedSourceWorkspaceVersionByProjectionScopeKey?: Record<string, string>;
  projectionMode?: HostedVaultShareProjectionMode;
  sourceWorkspaceVersion: string;
  snapshots: Array<{
    contentDigest?: string;
    memberTimeZone?: string;
    memberAgeGroup?: HostedVaultShareAgeGroup;
    generationToken: string;
    projectionScope: HostedVaultShareProjectionScope;
    records: HostedVaultShareDeliveryRecord[];
  }>;
}

type HostedVaultShareProjectionCaptureSnapshot =
  HostedVaultShareProjectionCapture["snapshots"][number];

function ageGroupEnvelopeField(group: HostedVaultShareAgeGroup | null | undefined): { memberAgeGroup?: HostedVaultShareAgeGroup } {
  return group ? { memberAgeGroup: group } : {};
}

async function readMemberAgeGroupBestEffort(vaultRoot: string, timeZone: string | null): Promise<HostedVaultShareAgeGroup | null> {
  if (!timeZone) return null;
  try {
    const demographics = await readMemoryDemographics(vaultRoot);
    if (demographics.status !== "resolved" || demographics.birthYear === null || demographics.biologicalSex === null) return null;
    return memberAgeGroupFromBirthYear({ birthYear: demographics.birthYear, biologicalSex: demographics.biologicalSex,
      now: new Date(), timeZone });
  } catch {
    return null;
  }
}

function createAgeGroupCaptureReader(vaultRoot: string, timeZone: string | null) {
  let read: Promise<HostedVaultShareAgeGroup | null> | undefined;
  return (kind: HostedVaultShareProjectionKind): Promise<HostedVaultShareAgeGroup | null> => {
    if (kind !== "resting-heart-rate-days.v0" && kind !== "vo2-max-days.v0") return Promise.resolve(null);
    return read ??= readMemberAgeGroupBestEffort(vaultRoot, timeZone);
  };
}

export type HostedVaultShareProjectionCaptureResult =
  | {
    capture: HostedVaultShareProjectionCapture;
    outcome: "captured";
  }
  | { outcome: "error" }
  | { outcome: "no-projectable-records" };

/**
 * Resolve Web-owned active share scopes without retaining access to the member vault.
 * The caller may cancel this network-only phase when foreground work wakes.
 */
export async function resolveHostedVaultShareProjectionScopesBestEffort(input: {
  projectionMode?: HostedVaultShareProjectionMode;
  signal?: AbortSignal | null;
  sourceWorkspaceVersion: string;
  vaultSharePort: HostedRuntimeVaultSharePort;
}): Promise<HostedVaultShareProjectionScopeResolution> {
  try {
    const activeProjections = await input.vaultSharePort.listActiveProjectionScopes({
      sourceWorkspaceVersion: input.sourceWorkspaceVersion,
      ...(input.projectionMode ? { projectionMode: input.projectionMode } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (
      input.projectionMode
      && activeProjections.projectionMode !== input.projectionMode
    ) {
      return { outcome: "error" };
    }
    const projectionScopes = uniqueHostedVaultShareProjectionScopes(
      activeProjections.projectionScopes,
    );
    if (projectionScopes.length === 0) {
      return {
        outcome: activeProjections.hasDeferredProjectionWork === true
          ? "deferred"
          : "no-active-share",
      };
    }
    const generationTokensByProjectionScopeKey: Record<string, string> = {};
    const publishedSourceWorkspaceVersionByProjectionScopeKey: Record<string, string> = {};
    for (const projectionScope of projectionScopes) {
      const projectionScopeKey = buildHostedVaultShareProjectionScopeKey(
        projectionScope,
      );
      const generationToken =
        activeProjections.generationTokensByProjectionScopeKey?.[
          projectionScopeKey
        ];
      if (!generationToken) {
        return { outcome: "error" };
      }
      generationTokensByProjectionScopeKey[projectionScopeKey] = generationToken;
      const publishedSourceWorkspaceVersion =
        activeProjections.publishedSourceWorkspaceVersionByProjectionScopeKey?.[
          projectionScopeKey
        ];
      if (publishedSourceWorkspaceVersion !== undefined) {
        publishedSourceWorkspaceVersionByProjectionScopeKey[projectionScopeKey] =
          publishedSourceWorkspaceVersion;
      }
    }
    return {
      generationTokensByProjectionScopeKey,
      hasDeferredProjectionWork:
        activeProjections.hasDeferredProjectionWork === true,
      outcome: "active-scopes",
      publishedSourceWorkspaceVersionByProjectionScopeKey,
      ...(activeProjections.projectionMode
        ? { projectionMode: activeProjections.projectionMode }
        : {}),
      projectionScopes,
    };
  } catch {
    return { outcome: "error" };
  }
}

/**
 * Materialize every active projectable scope while the invocation still owns the
 * restored vault. The returned capture contains no vault path or lazy read, so later
 * delivery cannot observe a successor invocation's mutable workspace generation.
 *
 * Never throws. If any read fails, no scope is delivered from this capture. For a
 * projectable scope, an empty read remains an intentional replacement snapshot.
 */
export async function captureHostedVaultShareProjectionBestEffort(input: {
  generationTokensByProjectionScopeKey: Readonly<Record<string, string>>;
  hasDeferredProjectionWork: boolean;
  publishedSourceWorkspaceVersionByProjectionScopeKey?: Readonly<Record<string, string>>;
  projectionMode?: HostedVaultShareProjectionMode;
  projectionScopes: readonly HostedVaultShareProjectionScope[];
  sourceWorkspaceVersion: string;
  vaultRoot: string;
}): Promise<HostedVaultShareProjectionCaptureResult> {
  const snapshots: HostedVaultShareProjectionCapture["snapshots"] = [];
  const memberTimeZone = await readProjectableVaultTimeZone(input.vaultRoot);
  const context = createProjectionReadContext(input.vaultRoot, input.projectionScopes, memberTimeZone);
  const ageGroupForScope = createAgeGroupCaptureReader(input.vaultRoot, memberTimeZone);

  for (const projectionScope of input.projectionScopes) {
    const readRecords = resolveProjectableRecordReader(projectionScope);
    if (!readRecords) {
      continue;
    }
    try {
      const generationToken = input.generationTokensByProjectionScopeKey[
        buildHostedVaultShareProjectionScopeKey(projectionScope)
      ];
      if (!generationToken) {
        return { outcome: "error" };
      }
      const dated = isHostedVaultShareRecentDateProjectionKind(projectionScope.projectionKind);
      if (dated && !memberTimeZone) return { outcome: "error" };
      const records = await readRecords({ context, vaultRoot: input.vaultRoot });
      assertCompleteProjectionRecords(records, getHostedVaultShareProjectionMaxRecords(projectionScope));
      const memberAgeGroup = await ageGroupForScope(projectionScope.projectionKind);
      const projectionRequest = parseHostedVaultShareDeliverRequest({
        projectionScope, projectionKind: projectionScope.projectionKind, records,
        expectedGenerationToken: generationToken, sourceWorkspaceVersion: input.sourceWorkspaceVersion,
        ...(dated && memberTimeZone ? { memberTimeZone } : {}),
        ...ageGroupEnvelopeField(memberAgeGroup),
      });
      snapshots.push({
        contentDigest: buildHostedVaultShareProjectionContentDigest({
          ...(projectionRequest.memberTimeZone
            ? { memberTimeZone: projectionRequest.memberTimeZone }
            : {}),
          ...ageGroupEnvelopeField(projectionRequest.memberAgeGroup),
          projectionScope: projectionRequest.projectionScope,
          records: projectionRequest.records,
        }),
        ...(projectionRequest.memberTimeZone
          ? { memberTimeZone: projectionRequest.memberTimeZone }
          : {}),
        ...ageGroupEnvelopeField(projectionRequest.memberAgeGroup),
        generationToken,
        projectionScope: projectionRequest.projectionScope,
        records: projectionRequest.records,
      });
    } catch {
      return { outcome: "error" };
    }
  }

  return snapshots.length === 0
    ? { outcome: "no-projectable-records" }
    : {
      capture: {
        hasDeferredProjectionWork: input.hasDeferredProjectionWork,
        publishedSourceWorkspaceVersionByProjectionScopeKey:
          { ...(input.publishedSourceWorkspaceVersionByProjectionScopeKey ?? {}) },
        ...(input.projectionMode ? { projectionMode: input.projectionMode } : {}),
        snapshots,
        sourceWorkspaceVersion: input.sourceWorkspaceVersion,
      },
      outcome: "captured",
    };
}

type HostedVaultShareOfferOutcome =
  | "delivered"
  | "error"
  | "no-active-share"
  | "no-projectable-records";

export interface HostedVaultShareProjectionReadContext {
  readPublicSourceWindow?: (historyDays: number) => ReturnType<typeof loadProjectionWindow>;
  activityRowsByVaultAndCutoff?: Map<
    string,
    Promise<ActivitySessionProjectionReadResult>
  >;
  mealNutritionTotalsByVaultAndCutoff?: Map<string, Promise<MealNutritionTotalsResult>>;
}

type ProjectableRecordReader = (input: {
  context: HostedVaultShareProjectionReadContext;
  vaultRoot: string;
}) => Promise<HostedVaultShareDeliveryRecord[]>;

/**
 * Deliver an immutable capture. This phase performs no vault reads and is safe to
 * finish after its originating invocation releases the mutable workspace path; Web's
 * committed-version fence remains the final stale-writer authority.
 */
export async function offerCapturedHostedVaultShareProjectionBestEffort(input: {
  capture: HostedVaultShareProjectionCapture;
  publicationStateVaultRoot?: string;
  shouldStop?: () => boolean;
  vaultSharePort: HostedRuntimeVaultSharePort;
}): Promise<HostedVaultShareProjectionOfferResult> {
  const outcomes: HostedVaultShareOfferOutcome[] = [];
  let publicationState = emptyHostedVaultShareProjectionPublicationState();
  if (input.publicationStateVaultRoot) {
    try {
      publicationState = await readHostedVaultShareProjectionPublicationState(
        input.publicationStateVaultRoot,
      );
    } catch {
      publicationState = emptyHostedVaultShareProjectionPublicationState();
    }
  }
  for (const snapshot of input.capture.snapshots) {
    if (input.shouldStop?.()) {
      return { outcome: "preempted" };
    }
    try {
      const projectionScopeKey = buildHostedVaultShareProjectionScopeKey(
        snapshot.projectionScope,
      );
      const recordedPublication =
        publicationState.publicationsByProjectionScopeKey[projectionScopeKey];
      if (canSkipHostedVaultShareProjectionDelivery({
        capture: input.capture,
        projectionScopeKey,
        recordedPublication,
        snapshot,
      })) {
        outcomes.push("delivered");
        continue;
      }
      const request = {
        ...(snapshot.memberTimeZone ? { memberTimeZone: snapshot.memberTimeZone } : {}),
        ...(snapshot.memberAgeGroup ? { memberAgeGroup: snapshot.memberAgeGroup } : {}),
        expectedGenerationToken: snapshot.generationToken,
        ...(input.capture.projectionMode
          ? { projectionMode: input.capture.projectionMode }
          : {}),
        projectionKind: snapshot.projectionScope.projectionKind,
        projectionScope: snapshot.projectionScope,
        records: snapshot.records,
        sourceWorkspaceVersion: input.capture.sourceWorkspaceVersion,
      };
      if (new TextEncoder().encode(JSON.stringify(request)).byteLength > HOSTED_VAULT_SHARE_SERIALIZED_PROJECTION_MAX_BYTES - 1024) {
        // Reserve the existing destination-continuation envelope. An oversized
        // complete result is an error, never an empty replacement or truncation.
        return { failureReason: "serialized_projection_too_large", outcome: "error" };
      }
      const response = await input.vaultSharePort.deliver(request);
      if (response.status === "scope-failed") {
        outcomes.push("error");
        continue;
      }
      if (response.status === "delivered") {
        publicationState = await recordHostedVaultShareProjectionPublicationBestEffort({
          capture: input.capture,
          projectionScopeKey,
          publicationState,
          snapshot,
          vaultRoot: input.publicationStateVaultRoot,
        });
      }
      outcomes.push(
        response.status === "delivered" ? "delivered" : "no-active-share",
      );
    } catch {
      return { failureReason: "delivery_exception", outcome: "error" };
    }
  }
  const outcome = combineHostedVaultShareOfferOutcomes(outcomes);
  if (outcome !== "error" && input.capture.hasDeferredProjectionWork) {
    return {
      outcome:
        input.capture.projectionMode && input.capture.snapshots.length > 0
          ? "continued"
          : "deferred",
    };
  }
  return outcome === "error"
    ? { failureReason: "scope_failed", outcome }
    : { outcome };
}

function canSkipHostedVaultShareProjectionDelivery(input: {
  capture: HostedVaultShareProjectionCapture;
  projectionScopeKey: string;
  recordedPublication: HostedVaultShareProjectionPublication | undefined;
  snapshot: HostedVaultShareProjectionCaptureSnapshot;
}): boolean {
  const publishedSourceWorkspaceVersion =
    input.capture.publishedSourceWorkspaceVersionByProjectionScopeKey?.[
      input.projectionScopeKey
    ];
  return (
    !input.capture.projectionMode
    && publishedSourceWorkspaceVersion !== undefined
    && input.snapshot.contentDigest !== undefined
    && input.recordedPublication?.generationToken === input.snapshot.generationToken
    && input.recordedPublication.contentDigest === input.snapshot.contentDigest
    && input.recordedPublication.sourceWorkspaceVersion
      === publishedSourceWorkspaceVersion
  );
}

async function recordHostedVaultShareProjectionPublicationBestEffort(input: {
  capture: HostedVaultShareProjectionCapture;
  projectionScopeKey: string;
  publicationState: HostedVaultShareProjectionPublicationState;
  snapshot: HostedVaultShareProjectionCaptureSnapshot;
  vaultRoot?: string;
}): Promise<HostedVaultShareProjectionPublicationState> {
  if (
    !input.vaultRoot
    || input.capture.projectionMode
    || input.snapshot.contentDigest === undefined
  ) {
    return input.publicationState;
  }
  const next = upsertHostedVaultShareProjectionPublication(
    input.publicationState,
    {
      contentDigest: input.snapshot.contentDigest,
      generationToken: input.snapshot.generationToken,
      projectionScopeKey: input.projectionScopeKey,
      sourceWorkspaceVersion: input.capture.sourceWorkspaceVersion,
    },
  );
  await writeHostedVaultShareProjectionPublicationState({
    state: next,
    vaultRoot: input.vaultRoot,
  }).catch(() => undefined);
  return next;
}

function resolveProjectableRecordReader(
  projectionScope: HostedVaultShareProjectionScope,
): ProjectableRecordReader | null {
  const projectionKind = projectionScope.projectionKind;
  switch (projectionKind) {
    case HOSTED_VAULT_SHARE_DEVICE_SYNC_STATUS_PROJECTION_KIND:
      return null;
    case "group-email.v0":
      return null;
    case "heart-rate-zones-days.v0":
      return ({ context, vaultRoot }) => readProjectableHeartRateZoneDays(vaultRoot, context);
    case "profile-name.v0":
      return ({ vaultRoot }) => readProjectableProfileName(vaultRoot);
    case "time-zone.v0":
      return ({ vaultRoot }) => readProjectableTimeZone(vaultRoot);
    case "sleep-times.v0":
      return ({ context, vaultRoot }) => readProjectableSleepNights(vaultRoot, context);
    case "workout-days.v0":
      return ({ context, vaultRoot }) => readProjectableWorkoutDays(vaultRoot, context);
    case "workouts.v0":
      return ({ context, vaultRoot }) =>
        readProjectableWorkoutsDays(vaultRoot, context);
    default: {
      const activityMinutesSpec =
        getHostedVaultShareActivityMinutesProjectionSpec(projectionScope);
      if (activityMinutesSpec) {
        return ({ context, vaultRoot }) =>
          readProjectableActivityMinutesDays(vaultRoot, activityMinutesSpec, context);
      }
      const activityDistanceSpec =
        getHostedVaultShareActivityDistanceProjectionSpec(projectionScope);
      if (activityDistanceSpec) {
        return ({ context, vaultRoot }) =>
          readProjectableActivityDistanceDays(vaultRoot, activityDistanceSpec, context);
      }
      const activitySessionCountSpec =
        getHostedVaultShareActivitySessionCountProjectionSpec(projectionScope);
      if (activitySessionCountSpec) {
        return ({ context, vaultRoot }) =>
          readProjectableActivitySessionCountDays(vaultRoot, activitySessionCountSpec, context);
      }
      const spec = getHostedVaultShareDailyMetricProjectionSpec(projectionKind);
      if (spec) {
        if (spec.source.kind === "meal-nutrition-total") {
          return ({ context, vaultRoot }) =>
            readProjectableMealNutritionDays(vaultRoot, spec, context);
        }
        return ({ context, vaultRoot }) => readProjectableDailyMetricDays(vaultRoot, spec, context);
      }
      return null;
    }
  }
}

function uniqueHostedVaultShareProjectionScopes(
  projectionScopes: readonly HostedVaultShareProjectionScope[],
): HostedVaultShareProjectionScope[] {
  const unique: HostedVaultShareProjectionScope[] = [];
  const seen = new Set<string>();
  for (const projectionScope of projectionScopes) {
    const scopeKey = buildHostedVaultShareProjectionScopeKey(projectionScope);
    if (!seen.has(scopeKey)) {
      seen.add(scopeKey);
      unique.push(projectionScope);
    }
  }
  return unique;
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Scope outcomes collapse to one summary for the existing single-outcome logging seam:
 * any error is worth the warn log, otherwise any delivery counts as delivered. The
 * control-plane deferred bit is applied only after this scope-local summary.
 */
function combineHostedVaultShareOfferOutcomes(
  outcomes: readonly HostedVaultShareOfferOutcome[],
): HostedVaultShareOfferOutcome {
  for (const outcome of ["error", "delivered", "no-active-share"] as const) {
    if (outcomes.includes(outcome)) {
      return outcome;
    }
  }
  return "no-projectable-records";
}

/**
 * The group-visible display name projects from canonical memory. The resolver prefers
 * the typed memory record and only uses narrow legacy Identity memories as a backfill.
 * occurredAt reuses the source memory record's updatedAt so retries stay byte-identical.
 */
export async function readProjectableProfileName(
  vaultRoot: string,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const memoryRead = await readProjectableMemoryProfileName(vaultRoot);
  const resolved =
    memoryRead.status === "resolved"
      ? memoryRead.resolution
      : memoryRead.status === "absent" || memoryRead.status === "no-evidence"
        ? await readProjectableLegacyProfileName(vaultRoot)
        : null;
  if (resolved === null) {
    return [];
  }

  return [
    {
      data: { displayName: resolved.displayName },
      occurredAt: resolved.occurredAt,
      recordKey: HOSTED_VAULT_SHARE_PROFILE_NAME_RECORD_KEY,
      sourceRevision: resolved.sourceRevision,
    },
  ];
}

async function readProjectableMemoryProfileName(
  vaultRoot: string,
): Promise<ProjectableMemoryProfileNameRead> {
  const snapshot = await readMemoryDocument(vaultRoot).catch(() => null);
  if (snapshot === null) {
    return { status: "unresolved" };
  }
  if (!snapshot.exists) {
    return { status: "absent" };
  }
  if (!hasMemoryDisplayNameEvidence(snapshot)) {
    return { status: "no-evidence" };
  }

  const resolved = resolveMemoryDisplayName(snapshot);
  if (
    resolved === null
    || resolved.displayName.length > HOSTED_VAULT_SHARE_PROFILE_NAME_MAX_LENGTH
    || !Number.isFinite(Date.parse(resolved.record.updatedAt))
  ) {
    return { status: "unresolved" };
  }

  return {
    resolution: {
      displayName: resolved.displayName,
      occurredAt: new Date(Date.parse(resolved.record.updatedAt)).toISOString(),
      sourceRevision: hashOpaqueSourceRevision({
        memoryDisplayNameRecordId: resolved.record.id,
        memoryDisplayNameSource: resolved.source,
        memoryDisplayNameUpdatedAt: resolved.record.updatedAt,
        projectionKind: "profile-name.v0",
        recordKey: HOSTED_VAULT_SHARE_PROFILE_NAME_RECORD_KEY,
      }),
    },
    status: "resolved",
  };
}

async function readProjectableLegacyProfileName(
  vaultRoot: string,
): Promise<ProjectableProfileNameResolution | null> {
  let markdown: string;
  try {
    markdown = await readFile(path.join(vaultRoot, "bank/profile.md"), "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }

  const frontmatter = parseFrontmatterDocument(markdown).attributes;
  if (
    frontmatter === null
    || typeof frontmatter !== "object"
    || Array.isArray(frontmatter)
  ) {
    return null;
  }

  const displayName = memoryDisplayNameSchema.safeParse(
    (frontmatter as { displayName?: unknown }).displayName,
  );
  const updatedAt = (frontmatter as { updatedAt?: unknown }).updatedAt;
  const updatedAtMs = typeof updatedAt === "string" ? Date.parse(updatedAt) : NaN;
  if (
    !displayName.success
    || displayName.data.length > HOSTED_VAULT_SHARE_PROFILE_NAME_MAX_LENGTH
    || !Number.isFinite(updatedAtMs)
  ) {
    return null;
  }

  const occurredAt = new Date(updatedAtMs).toISOString();
  return {
    displayName: displayName.data,
    occurredAt,
    sourceRevision: hashOpaqueSourceRevision({
      legacyProfileDisplayName: displayName.data,
      legacyProfilePath: "bank/profile.md",
      legacyProfileUpdatedAt: occurredAt,
      projectionKind: "profile-name.v0",
      recordKey: HOSTED_VAULT_SHARE_PROFILE_NAME_RECORD_KEY,
    }),
  };
}

export async function readProjectableTimeZone(
  vaultRoot: string,
): Promise<HostedVaultShareDeliveryRecord[]> {
  // Reuses the existing validated vault timezone; there is no second source of
  // truth for it. A vault with no valid timezone shares nothing rather than
  // guessing one.
  const timeZone = await readProjectableVaultTimeZone(vaultRoot);
  if (!timeZone) {
    return [];
  }
  return [{
    data: { timeZone },
    occurredAt: new Date(Date.now()).toISOString(),
    recordKey: HOSTED_VAULT_SHARE_TIME_ZONE_RECORD_KEY,
  }];
}

export async function readProjectableSleepNights(
  vaultRoot: string,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const window = await readProjectionWindow(vaultRoot, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS, {
    includeSleepTimes: true, metricKeys: [],
  }, context);
  if (!window) return [];
  if (window.sleepTimesByProvider.size > HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES) {
    throw new TypeError("Vault share sleep sources exceed the complete projection bound.");
  }
  const records: HostedVaultShareDeliveryRecord[] = [];
  for (const [provider, summaries] of window.sleepTimesByProvider) {
    const source = resolveHostedVaultShareDataSource(provider);
    if (!source) return [];
    records.push(...selectProjectableSleepNights(summaries, window.currentDate, source));
  }
  assertCompleteProjectionRecords(records, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records.sort(compareHostedVaultShareDeliveryRecords);
}

export async function readProjectableDailyMetricDays(
  vaultRoot: string,
  spec: HostedVaultShareDailyMetricProjectionSpec,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  // A longer window never costs a member the default one. Older dates can bring
  // an unresolvable source, or more source/dates than the unchanged record
  // ceiling holds; both publish the complete default window instead.
  const retainedDays = hostedVaultShareRetainedHistoryDays(spec.projectionKind);
  const retained = retainedDays > HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS
    ? await readProjectableDailyMetricWindow(vaultRoot, spec, retainedDays, context).catch(() => null)
    : null;
  return retained
    ?? await readProjectableDailyMetricWindow(vaultRoot, spec, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS, context)
    ?? [];
}

async function readProjectableDailyMetricWindow(
  vaultRoot: string,
  spec: HostedVaultShareDailyMetricProjectionSpec,
  historyDays: number,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[] | null> {
  const window = await readProjectionWindow(vaultRoot, historyDays, { metricKeys: [spec.metricKey] }, context);
  if (!window) return null;
  const { cutoffDate, currentDate, nowMs, timeZone: memberTimeZone } = window;
  const sourcePoints = uniqueMetricPointsByPublicSource(window.metricPoints([spec.metricKey]));
  const acceptsManualSleepStage = spec.metricKey === "deep-sleep-minutes"
    || spec.metricKey === "rem-sleep-minutes";
  // A nap does not establish a reported night; retain other metrics from naps.
  const points = spec.metricKey === "total-sleep-minutes" || acceptsManualSleepStage
    ? sourcePoints.filter((point) => point.context.sleepType !== "nap")
    : sourcePoints;
  const dayGrainPoints = acceptsManualSleepStage
    ? points.map((point) =>
        isManualSleepStageCorrection(point)
          && point.grain === "event"
          ? { ...point, grain: "day" as const }
          : point
      )
    : points;
  const projectionPoints = acceptsManualSleepStage
    ? selectAuthoritativeManualSleepStageCorrections(dayGrainPoints)
    : dayGrainPoints;
  const rows = selectPublicSourceMetricSeries({
    cutoffDate,
    metricKey: spec.metricKey,
    points: projectionPoints,
  });
  if (!rows) {
    return null;
  }

  const completedDateScope = [
    "deep-sleep-days.v0",
    "deep-sleep-sources-days.v1",
    "rem-sleep-days.v0",
    "rem-sleep-sources-days.v1",
  ].includes(spec.projectionKind);
  if (!completedDateScope) {
    return selectProjectableDailyMetricDays(rows, spec, nowMs, currentDate, historyDays);
  }

  return selectProjectableDailyMetricDays(rows.flatMap((row) => {
    const timeZone = normalizeIanaTimeZone(readContextString(row.context, "timeZone"))
      ?? memberTimeZone;
    const currentDate = formatTimeZoneDateTimeParts(nowMs, timeZone).dayKey;
    return row.date > currentDate ? [] : [row];
  }), spec, nowMs, currentDate, historyDays);
}

function selectPublicSourceMetricSeries(input: {
  cutoffDate: string;
  metricKey: string;
  points: readonly MetricPoint[];
}): DailyMetricProjectionPoint[] | null {
  const pointsBySource = new Map<string, {
    points: MetricPoint[];
    source: HostedVaultShareDataSource;
  }>();
  for (const point of input.points) {
    if (
      point.metricKey !== input.metricKey
      || point.grain !== "day"
      || point.statistic !== "value"
    ) {
      continue;
    }
    const source = resolveMetricPointPublicSource(point);
    if (!source) {
      return null;
    }
    const group = pointsBySource.get(source.source) ?? { points: [], source };
    group.points.push(point);
    pointsBySource.set(source.source, group);
  }
  if (pointsBySource.size > HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES) {
    throw new TypeError("Vault share metric sources exceed the complete projection bound.");
  }
  const preservesRecordedAt = input.metricKey === "deep-sleep-minutes"
    || input.metricKey === "rem-sleep-minutes";

  return [...pointsBySource.values()].flatMap(({ points, source }) => {
    const pointById = new Map(points.map((point) => [point.id, point]));
    return selectMetricSeries({
      duplicatePolicy: "selection-policy",
      from: input.cutoffDate,
      grain: "day",
      metricKey: input.metricKey,
      points,
      statistic: "value",
    }).rows.map((row) => {
      const selectedPoint = row.pointIds?.length === 1
        ? pointById.get(row.pointIds[0] ?? "")
        : undefined;
      return {
        ...row,
        ...(preservesRecordedAt
          ? {
              recordedAt: selectedPoint?.recordedAt
                ?? readContextString(selectedPoint?.context, "recordedAt")
                ?? null,
            }
          : {}),
        source,
      };
    });
  });
}

function uniqueMetricPointsByPublicSource(
  points: readonly MetricPoint[],
): MetricPoint[] {
  return [...new Map(points.map((point) => {
    const source = resolveMetricPointPublicSource(point);
    return [`${source?.source ?? "unresolved"}\u0000${point.id}`, point] as const;
  })).values()];
}

type ProjectionWindowRequest = Pick<PublicSourceWindowRequest, "metricKeys" | "includeSleepTimes">;

function publicSourceMetricKeys(kind: HostedVaultShareProjectionKind): readonly string[] {
  if (kind === "workout-days.v0") return WORKOUT_DAY_METRIC_KEYS;
  if (kind === "heart-rate-zones-days.v0") return HEART_RATE_ZONE_MINUTES_METRIC_KEYS;
  const spec = getHostedVaultShareDailyMetricProjectionSpec(kind);
  return spec?.source.kind === "metric-series" ? [spec.metricKey] : [];
}

function createProjectionReadContext(
  vaultRoot: string,
  scopes: readonly HostedVaultShareProjectionScope[],
  timeZone: string | null,
): HostedVaultShareProjectionReadContext {
  const nowMs = Date.now();
  const windows = new Map<number, ReturnType<typeof loadProjectionWindow>>();
  return {
    readPublicSourceWindow(historyDays) {
      const existing = windows.get(historyDays);
      if (existing) return existing;
      // A board metric can require either window. Only open a window when a
      // selector needs it, including a failed longer-window selection.
      const kinds = scopes.map(scope => scope.projectionKind)
        .filter(kind => hostedVaultShareRetainedHistoryDays(kind) >= historyDays);
      const request = {
        metricKeys: [...new Set(kinds.flatMap(publicSourceMetricKeys))],
        includeSleepTimes: kinds.includes("sleep-times.v0"),
      };
      const read = loadProjectionWindow(vaultRoot, nowMs, timeZone, historyDays, request);
      windows.set(historyDays, read);
      return read;
    },
  };
}

async function readProjectionWindow(
  vaultRoot: string,
  historyDays: number,
  request: ProjectionWindowRequest,
  context?: HostedVaultShareProjectionReadContext,
) {
  if (context?.readPublicSourceWindow) return context.readPublicSourceWindow(historyDays);
  return loadProjectionWindow(vaultRoot, Date.now(), await readProjectableVaultTimeZone(vaultRoot), historyDays, request);
}

async function loadProjectionWindow(
  vaultRoot: string,
  nowMs: number,
  timeZone: string | null,
  historyDays: number,
  request: ProjectionWindowRequest,
) {
  if (!timeZone) return null;
  const currentDate = readTimeZoneDate(nowMs, timeZone);
  if (!currentDate) return null;
  const cutoffDate = projectionCutoffDate(currentDate, historyDays - 1);
  if (!cutoffDate) return null;
  const { metricPoints, sleepTimesByProvider } = await readPublicSourceWindow(vaultRoot, {
    ...request,
    from: cutoffDate,
    to: currentDate,
    includeStoredPoint(point) {
      const source = resolveMetricPointPublicSource(point);
      return source?.source === "manual" || source?.source === "murph";
    },
  });
  return { cutoffDate, currentDate, nowMs, metricPoints, sleepTimesByProvider, timeZone };
}

function isManualSleepStageCorrection(point: MetricPoint): boolean {
  return point.source.family === "event"
    && point.source.kind === "observation"
    && point.provenance.provider === null
    && isManualMetricSource(point.provenance.sourceLabel);
}

function resolveMetricPointPublicSource(
  point: MetricPoint,
): HostedVaultShareDataSource | null {
  if (
    point.provenance.provider === null
    && isManualMetricSource(point.provenance.sourceLabel)
  ) {
    return resolveHostedVaultShareDataSource("manual");
  }
  return resolvePublicWearableSource({
    dataOrigin: point.provenance.dataOrigin,
    externalRef: point.provenance.externalRef,
    provider: point.provenance.provider,
  });
}

function resolvePublicWearableSource(input: {
  dataOrigin: unknown;
  externalRef: unknown;
  provider: string | null;
}): HostedVaultShareDataSource | null {
  const dataOrigin = deviceDataOriginSchema.safeParse(input.dataOrigin);
  const externalRef = parseWearableExternalRef(input.externalRef);
  const sourceKey = resolveWearablePublicSourceProvider({
    dataOrigin: dataOrigin.success ? dataOrigin.data : null,
    externalRef,
    provider: input.provider,
  }, {
    suppressJunctionSourceInstanceFallback: true,
  });
  return resolveHostedVaultShareDataSource(sourceKey);
}

function parseWearableExternalRef(value: unknown): WearableExternalRef | null {
  const record = readRecord(value);
  if (!record) {
    return null;
  }
  return {
    facet: readOptionalString(record.facet),
    resourceId: readOptionalString(record.resourceId),
    resourceType: readOptionalString(record.resourceType),
    system: readOptionalString(record.system),
    version: readOptionalString(record.version),
  };
}

function selectAuthoritativeManualSleepStageCorrections(
  points: readonly MetricPoint[],
): MetricPoint[] {
  const manualPointsByDate = new Map<string, MetricPoint[]>();
  for (const point of points) {
    if (point.grain !== "day" || !isManualSleepStageCorrection(point)) {
      continue;
    }
    const datePoints = manualPointsByDate.get(point.effectiveDate) ?? [];
    datePoints.push(point);
    manualPointsByDate.set(point.effectiveDate, datePoints);
  }
  const authoritativeManualPointIds = new Set(
    [...manualPointsByDate.values()].flatMap((datePoints) => {
      const selected = selectAuthoritativeMetricPoint(datePoints);
      return selected ? [selected.id] : [];
    }),
  );
  return points.filter((point) =>
    !isManualSleepStageCorrection(point)
    || authoritativeManualPointIds.has(point.id)
  );
}

export async function readProjectableWorkoutDays(
  vaultRoot: string,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const window = await readProjectionWindow(vaultRoot, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS, {
    metricKeys: WORKOUT_DAY_METRIC_KEYS,
  }, context);
  if (!window) return [];
  const { cutoffDate, currentDate } = window;
  const points = uniqueMetricPointsByPublicSource(window.metricPoints(WORKOUT_DAY_METRIC_KEYS));
  const countRows = selectPublicSourceMetricSeries({
    cutoffDate, metricKey: "workout-count", points,
  });
  const minuteRows = selectPublicSourceMetricSeries({
    cutoffDate, metricKey: "workout-minutes", points,
  });
  if (!countRows || !minuteRows) {
    return [];
  }
  return selectProjectableWorkoutDays({
    countRows,
    currentDate,
    minuteRows,
  });
}

export async function readProjectableWorkoutsDays(
  vaultRoot: string,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const nowMs = Date.now();
  const vaultTimeZone = await readProjectableVaultTimeZone(vaultRoot);
  const currentDate = readTimeZoneDate(nowMs, vaultTimeZone ?? "");
  if (!currentDate) return [];
  const sourceReadFromDate = shiftIsoDate(currentDate, -HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS);
  if (!sourceReadFromDate) {
    return [];
  }
  const sourceReadThroughDate = shiftIsoDate(currentDate, 1);
  if (!sourceReadThroughDate) return [];
  const activityRead = await readProjectableActivitySessionRows(
    vaultRoot, sourceReadFromDate, sourceReadThroughDate, context,
  );
  if (!activityRead.complete) {
    throw new TypeError("Vault share canonical session query exceeded its complete-read bound.");
  }
  return requireCompleteWorkoutItemSources(selectProjectableWorkoutsDays({
    nowMs,
    rows: activityRead.rows,
    vaultTimeZone,
  }));
}

export async function readProjectableVaultTimeZone(
  vaultRoot: string,
): Promise<string | null> {
  try {
    const rawMetadata: unknown = JSON.parse(
      await readFile(path.join(vaultRoot, VAULT_LAYOUT.metadata), "utf8"),
    );
    const validation = validateCurrentVaultMetadata(rawMetadata, {
      relativePath: VAULT_LAYOUT.metadata,
    });
    return validation.success
      ? normalizeIanaTimeZone(validation.data.metadata.timezone)
      : null;
  } catch {
    return null;
  }
}

async function readProjectableVaultDateContext(
  vaultRoot: string,
  nowMs: number,
): Promise<{ currentDate: string; timeZone: string } | null> {
  const timeZone = await readProjectableVaultTimeZone(vaultRoot);
  if (!timeZone) {
    return null;
  }
  const currentDate = readTimeZoneDate(nowMs, timeZone);
  return currentDate ? { currentDate, timeZone } : null;
}

export async function readProjectableActivityMinutesDays(
  vaultRoot: string,
  spec: HostedVaultShareActivityMinutesProjectionSpec,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const nowMs = Date.now();
  const dateContext = await readProjectableVaultDateContext(vaultRoot, nowMs);
  if (!dateContext) {
    return [];
  }
  const cutoffDate = projectionCutoffDate(
    dateContext.currentDate,
    HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
  );
  if (!cutoffDate) {
    return [];
  }
  const activityRead = await readProjectableActivitySessionRows(
    vaultRoot,
    cutoffDate,
    dateContext.currentDate,
    context,
  );
  if (!activityRead.complete) {
    throw new TypeError("Vault share canonical session query exceeded its complete-read bound.");
  }
  return requireCompleteRecordSources(selectProjectableActivityMinutesDays({
    currentDate: dateContext.currentDate,
    rows: activityRead.rows,
    spec,
  }));
}

export async function readProjectableActivityDistanceDays(
  vaultRoot: string,
  spec: HostedVaultShareActivityDistanceProjectionSpec,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const nowMs = Date.now();
  const dateContext = await readProjectableVaultDateContext(vaultRoot, nowMs);
  if (!dateContext) {
    return [];
  }
  const cutoffDate = projectionCutoffDate(
    dateContext.currentDate,
    HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
  );
  if (!cutoffDate) {
    return [];
  }
  const activityRead = await readProjectableActivitySessionRows(
    vaultRoot,
    cutoffDate,
    dateContext.currentDate,
    context,
  );
  if (!activityRead.complete) {
    throw new TypeError("Vault share canonical session query exceeded its complete-read bound.");
  }
  return requireCompleteRecordSources(selectProjectableActivityDistanceDays({
    currentDate: dateContext.currentDate,
    rows: activityRead.rows,
    spec,
  }));
}

export async function readProjectableActivitySessionCountDays(
  vaultRoot: string,
  spec: HostedVaultShareActivitySessionCountProjectionSpec,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const nowMs = Date.now();
  const dateContext = await readProjectableVaultDateContext(vaultRoot, nowMs);
  if (!dateContext) {
    return [];
  }
  const cutoffDate = projectionCutoffDate(
    dateContext.currentDate,
    HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
  );
  if (!cutoffDate) {
    return [];
  }
  const activityRead = await readProjectableActivitySessionRows(
    vaultRoot,
    cutoffDate,
    dateContext.currentDate,
    context,
  );
  if (!activityRead.complete) {
    throw new TypeError("Vault share canonical session query exceeded its complete-read bound.");
  }
  return requireCompleteRecordSources(selectProjectableActivitySessionCountDays({
    currentDate: dateContext.currentDate,
    rows: activityRead.rows,
    spec,
  }));
}

export async function readProjectableHeartRateZoneDays(
  vaultRoot: string,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const window = await readProjectionWindow(vaultRoot, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS, {
    metricKeys: HEART_RATE_ZONE_MINUTES_METRIC_KEYS,
  }, context);
  if (!window) return [];
  const points = uniqueMetricPointsByPublicSource(window.metricPoints(HEART_RATE_ZONE_MINUTES_METRIC_KEYS));
  const rows: HeartRateZoneMetricProjectionRow[] = [];
  for (const metricKey of HEART_RATE_ZONE_MINUTES_METRIC_KEYS) {
    const metricRows = selectPublicSourceMetricSeries({
      cutoffDate: window.cutoffDate,
      metricKey,
      points,
    });
    if (!metricRows) {
      return [];
    }
    rows.push(...metricRows);
  }
  return requireCompleteRecordSources(
    selectProjectableHeartRateZoneDays(rows, window.currentDate),
  );
}

/**
 * Pure selection step: keep the most recent fully-timed nights, capped at the projection
 * window, and drop nights older than the recency cutoff so members with only stale sleep
 * data never offer undeliverable records. Each night maps to one delivery record whose
 * recordKey is the night date and whose occurredAt is the night date at UTC midnight —
 * occurredAt becomes plaintext mailbox metadata on the destination side, so it must
 * disclose nothing beyond the night date the dedupe key already carries; the exact
 * sleep timestamps stay inside the encrypted payload.
 */
export function selectProjectableSleepNights(
  summaries: readonly (
    Pick<ProjectedWearableSleepSummary, "date" | "sleepEndAt" | "sleepStartAt">
    & Partial<Pick<ProjectedWearableSleepSummary, "sleepType" | "sleepState">>
  )[],
  currentDate: string,
  source?: HostedVaultShareDataSource,
): HostedVaultShareDeliveryRecord[] {
  const records: HostedVaultShareDeliveryRecord[] = [];

  for (const summary of summaries) {
    if (
      summary.sleepType === "nap"
      || isShortOrTentativeSleepSession(summary)
      || typeof summary.sleepStartAt !== "string"
      || typeof summary.sleepEndAt !== "string"
    ) {
      continue;
    }

    if (!isDateInProjectionWindow(
      summary.date,
      currentDate,
      HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
    )) {
      continue;
    }

    records.push({
      data: {
        date: summary.date,
        sleepEndAt: summary.sleepEndAt,
        sleepStartAt: summary.sleepStartAt,
      },
      occurredAt: `${summary.date}T00:00:00.000Z`,
      recordKey: source ? `${summary.date}.${source.source}` : summary.date,
      ...(source ? { source } : {}),
    });

  }

  assertCompleteProjectionRecords(records, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS);
  return records;
}

function isProjectableDailyMetricValue(
  value: unknown,
  spec: HostedVaultShareDailyMetricProjectionSpec,
): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && value >= spec.minValue
    && value <= spec.maxValue;
}

export function selectProjectableDailyMetricDays(
  points: readonly DailyMetricProjectionPoint[],
  spec: HostedVaultShareDailyMetricProjectionSpec,
  nowMs: number,
  currentDate: string,
  historyDays: number = HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS,
): HostedVaultShareDeliveryRecord[] {
  const records: HostedVaultShareDeliveryRecord[] = [];

  for (const point of [...points].sort((left, right) =>
    right.date.localeCompare(left.date)
    || (left.source?.source ?? "").localeCompare(right.source?.source ?? "")
  )) {
    if (!isDateInProjectionWindow(point.date, currentDate, historyDays - 1)) {
      continue;
    }
    if (
      point.metricKey !== spec.metricKey
      || point.grain !== "day"
      || point.statistic !== "value"
    ) {
      continue;
    }

    const value = point.value;
    if (!isProjectableDailyMetricValue(value, spec)) {
      continue;
    }

    const source = point.source;
    const sources = !source && spec.sourceMode === "all-public-sleep-sources"
      ? selectProjectableSleepMetricSources(point, value)
      : null;
    if (
      spec.sourceMode === "all-public-sleep-sources"
      && !source
      && !sources
    ) {
      continue;
    }
    const projectedAt = new Date(nowMs).toISOString();
    const sourceTaggedSleepStage = source !== undefined
      && ["deep-sleep-minutes", "rem-sleep-minutes"].includes(spec.metricKey);

    records.push({
      data: {
        date: point.date,
        metricKey: spec.metricKey,
        ...(spec.projectionKind === "activity-days.v0"
          ? {
              metricSemantics:
                HOSTED_VAULT_SHARE_BROAD_ACTIVITY_MINUTES_SEMANTICS,
            }
          : {}),
        ...(sources
          ? {
              projectedAt,
              sources,
              sourcesDisagree: sleepMetricSourcesDisagree(sources),
            }
          : {}),
        ...parseHostedVaultShareSleepClassification(point.context, spec.metricKey),
        ...(point.provisional ? { provisional: true } : {}),
        ...(sourceTaggedSleepStage
          ? { recordedAt: point.recordedAt ?? null }
          : {}),
        unit: sanitizeProjectionUnit(point.unit),
        value,
      },
      occurredAt: `${point.date}T00:00:00.000Z`,
      recordKey: source ? `${point.date}.${source.source}` : point.date,
      ...(source ? { source } : {}),
      ...sourceRevisionField(
        sources
          ? deriveSourceAwareMetricSeriesPointSourceRevision(point, sources)
          : deriveMetricSeriesPointSourceRevision(point),
      ),
    });

  }

  assertCompleteProjectionRecords(records, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records;
}

function selectProjectableSleepMetricSources(
  point: DailyMetricProjectionPoint,
  selectedValue: number,
): HostedVaultShareSleepMetricSource[] | null {
  const sourceRows = point.sources ?? [];
  const wearableSourceCount = sourceRows.filter((source) => source.source !== "manual").length;
  if (
    sourceRows.length === 0
    || sourceRows.length > HOSTED_VAULT_SHARE_SLEEP_METRIC_MAX_SOURCES
    || wearableSourceCount > HOSTED_VAULT_SHARE_SLEEP_METRIC_MAX_WEARABLE_SOURCES
  ) {
    return null;
  }

  const selectedUnit = sanitizeProjectionUnit(point.unit);
  const exactMatches = sourceRows.filter((source) =>
    source.value === selectedValue && source.unit === selectedUnit
  );
  const labelMatches = exactMatches.filter((source) =>
    typeof point.sourceLabel === "string"
    && source.label === point.sourceLabel.trim()
  );
  const selectedSource = labelMatches.length === 1
    ? labelMatches[0]
    : exactMatches.length === 1
      ? exactMatches[0]
      : null;
  if (!selectedSource) {
    return null;
  }

  return sourceRows.map(({ selected: _selected, ...source }) => ({
    ...source,
    ...(source.source === selectedSource.source ? { selected: true as const } : {}),
  }));
}

function sleepMetricSourcesDisagree(
  sources: readonly HostedVaultShareSleepMetricSource[],
): boolean {
  const first = sources[0];
  return first
    ? sources.some((source) =>
        source.unit !== first.unit || source.value !== first.value
      )
    : false;
}

export async function readProjectableMealNutritionDays(
  vaultRoot: string,
  spec: HostedVaultShareDailyMetricProjectionSpec,
  context?: HostedVaultShareProjectionReadContext,
): Promise<HostedVaultShareDeliveryRecord[]> {
  const nowMs = Date.now();
  const dateContext = await readProjectableVaultDateContext(vaultRoot, nowMs);
  if (!dateContext) {
    return [];
  }
  const cutoffDate = projectionCutoffDate(
    dateContext.currentDate,
    HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
  );
  if (!cutoffDate) {
    return [];
  }
  const summary = await readProjectableMealNutritionTotals(vaultRoot, cutoffDate, dateContext.currentDate, context);
  return selectProjectableMealNutritionDays(
    summary.days,
    spec,
    dateContext.currentDate,
  );
}

async function readProjectableMealNutritionTotals(
  vaultRoot: string,
  cutoffDate: string,
  throughDate: string,
  context?: HostedVaultShareProjectionReadContext,
): Promise<MealNutritionTotalsResult> {
  if (context) {
    const cacheKey = `${vaultRoot}\u0000${cutoffDate}\u0000${throughDate}`;
    context.mealNutritionTotalsByVaultAndCutoff ??= new Map();
    const cached = context.mealNutritionTotalsByVaultAndCutoff.get(cacheKey);
    if (cached) {
      return cached;
    }
    const read = readProjectableMealNutritionTotals(vaultRoot, cutoffDate, throughDate);
    context.mealNutritionTotalsByVaultAndCutoff.set(cacheKey, read);
    return read;
  }

  return readMealNutritionTotals(vaultRoot, { from: cutoffDate, to: throughDate });
}

/**
 * Pure selection over per-day meal nutrition totals. Fails closed on partial
 * nutrition: a day is emitted only when every meal on that day contributed the
 * spec's nutrient, so a shared total is never a silent undercount. A complete
 * true-zero day is real data and is still emitted. Day identity is the meal's
 * canonical vault-local date; the UTC-midnight occurredAt is transport identity
 * only and discloses nothing beyond the date the recordKey already carries.
 */
export function selectProjectableMealNutritionDays(
  days: readonly MealNutritionDayTotal[],
  spec: HostedVaultShareDailyMetricProjectionSpec,
  currentDate: string,
): HostedVaultShareDeliveryRecord[] {
  if (spec.source.kind !== "meal-nutrition-total") {
    return [];
  }
  const totalKey = spec.source.totalKey;
  const source = resolveHostedVaultShareDataSource("murph");
  if (!source) {
    return [];
  }
  const records: HostedVaultShareDeliveryRecord[] = [];

  for (const day of [...days].sort((left, right) => right.date.localeCompare(left.date))) {
    if (!isStrictIsoDate(day.date)) {
      continue;
    }
    if (!isDateInProjectionWindow(
      day.date,
      currentDate,
      HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
    )) {
      continue;
    }

    const metric = day.totals[totalKey];
    if (metric.total === null || metric.mealCount !== day.mealCount) {
      continue;
    }

    const value = metric.total;
    if (!Number.isFinite(value) || value < spec.minValue || value > spec.maxValue) {
      continue;
    }

    records.push({
      data: {
        date: day.date,
        metricKey: spec.metricKey,
        unit: spec.expectedUnit ?? null,
        value,
      },
      occurredAt: `${day.date}T00:00:00.000Z`,
      recordKey: `${day.date}.${source.source}`,
      source,
    });

  }

  assertCompleteProjectionRecords(records, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS);
  return records;
}

export function selectProjectableWorkoutDays(
  input: {
    countRows: readonly WorkoutMetricProjectionRow[];
    currentDate: string;
    minuteRows: readonly WorkoutMetricProjectionRow[];
  },
): HostedVaultShareDeliveryRecord[] {
  const records: HostedVaultShareDeliveryRecord[] = [];
  const minuteRowsByDate = new Map(
    input.minuteRows
      .filter((row) =>
        row.metricKey === "workout-minutes"
        && row.grain === "day"
        && row.statistic === "value"
      )
      .map((row) => [sourceDateKey(row.date, row.source), row]),
  );

  for (const countRow of [...input.countRows].sort((left, right) => right.date.localeCompare(left.date))) {
    if (!isDateInProjectionWindow(
      countRow.date,
      input.currentDate,
      (HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS) - 1,
    )) {
      continue;
    }
    if (
      countRow.metricKey !== "workout-count"
      || countRow.grain !== "day"
      || countRow.statistic !== "value"
    ) {
      continue;
    }

    const minuteRow = minuteRowsByDate.get(
      sourceDateKey(countRow.date, countRow.source),
    );
    if (!minuteRow || !canPairWorkoutMetricRows(countRow, minuteRow)) {
      continue;
    }

    const workoutCount = countRow.value;
    const workoutMinutes = minuteRow.value;
    if (
      typeof workoutCount !== "number"
      || typeof workoutMinutes !== "number"
      || !Number.isFinite(workoutCount)
      || !Number.isFinite(workoutMinutes)
      || !Number.isInteger(workoutCount)
      || workoutCount <= 0
      || workoutCount > 100
      || workoutMinutes < 0
      || workoutMinutes > DAY_MAX_MINUTES
    ) {
      continue;
    }

    records.push({
      data: {
        date: countRow.date,
        metricSemantics:
          HOSTED_VAULT_SHARE_CANONICAL_WORKOUT_DAY_SEMANTICS,
        workoutCount,
        workoutMinutes,
      },
      occurredAt: `${countRow.date}T00:00:00.000Z`,
      recordKey: countRow.source
        ? `${countRow.date}.${countRow.source.source}`
        : countRow.date,
      ...(countRow.source ? { source: countRow.source } : {}),
      ...sourceRevisionField(deriveCompositeMetricSeriesSourceRevision([countRow, minuteRow])),
    });

  }

  assertCompleteProjectionRecords(records, (HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS) * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records;
}

function sourceDateKey(
  date: string,
  source: HostedVaultShareDataSource | undefined,
): string {
  return `${date}\u0000${source?.source ?? ""}`;
}

function requireCompleteRecordSources(
  records: HostedVaultShareDeliveryRecord[],
): HostedVaultShareDeliveryRecord[] {
  const sources = new Set<string>();
  for (const record of records) {
    if (!record.source) {
      return [];
    }
    sources.add(record.source.source);
  }
  if (sources.size > HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES) {
    throw new TypeError("Vault share sources exceed the complete projection bound.");
  }
  return records;
}

function requireCompleteWorkoutItemSources(
  records: HostedVaultShareDeliveryRecord[],
): HostedVaultShareDeliveryRecord[] {
  const sources = new Set<string>();
  for (const record of records) {
    if (!("workouts" in record.data)) {
      return [];
    }
    for (const workout of record.data.workouts) {
      if (!workout.source) {
        return [];
      }
      sources.add(workout.source.source);
    }
  }
  if (sources.size > HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES) {
    throw new TypeError("Vault share sources exceed the complete projection bound.");
  }
  return records;
}

export function selectProjectableWorkoutsDays(
  input: {
    nowMs: number;
    rows: readonly ActivitySessionProjectionRow[];
    vaultTimeZone: string | null;
  },
): HostedVaultShareDeliveryRecord[] {
  const vaultTimeZone = normalizeIanaTimeZone(input.vaultTimeZone);
  const incompleteDates = new Set<string>();
  const candidatesByRow = new Map<
    ActivitySessionProjectionRow,
    ProjectableWorkoutCandidate
  >();

  for (const row of input.rows) {
    if (row.sourceKind !== "activity_session" || !row.isWorkout) {
      continue;
    }
    const startedAt = row.startedAt;
    if (typeof startedAt !== "string" || !isStrictIsoDateTime(startedAt)) {
      continue;
    }
    const startedAtMs = Date.parse(startedAt);
    if (!Number.isFinite(startedAtMs) || startedAtMs > input.nowMs) {
      continue;
    }
    const timeZone = normalizeIanaTimeZone(row.timeZone) ?? vaultTimeZone;
    if (!timeZone) {
      return [];
    }

    const localStart = readProjectableWorkoutLocalStart(startedAt, timeZone);
    if (!localStart) {
      continue;
    }

    // A row without a specific activity kind still reached here through
    // positive workout evidence, so it is a real workout carrying only a
    // generic provider label. Keep it non-specific through dedupe: labelling it
    // now would stop it matching a specific copy of the same session, and both
    // copies would be published.
    const kind = normalizeActivityKindToken(row.activityKind ?? "");
    const minutes = row.durationMinutes;
    if (minutes == null) {
      // A missing date leaves scoring unobserved. Keep the rest of the window.
      incompleteDates.add(localStart.date);
      continue;
    }
    if (
      (kind !== null && kind.length > HOSTED_VAULT_SHARE_WORKOUT_KIND_MAX_LENGTH)
      || !Number.isFinite(minutes)
      || minutes <= 0
      || minutes > DAY_MAX_MINUTES
    ) {
      return [];
    }

    const projectionRow: ActivitySessionProjectionRow = {
      ...row,
      activityKind: kind,
      date: localStart.date,
      durationMinutes: minutes,
    };
    candidatesByRow.set(projectionRow, {
      row: projectionRow,
      startedAtMs,
      timeZone,
      workout: {
        // Only a row that survived dedupe without a specific kind is disclosed
        // generically; a specific copy of the same session wins above.
        kind: kind ?? HOSTED_VAULT_SHARE_WORKOUT_GENERIC_KIND,
        minutes,
        ...(row.source ? { source: row.source } : {}),
        startLocalMs: localStart.localMs,
      },
    });
  }

  const dedupedCandidates: ProjectableWorkoutCandidate[] = [];
  for (const row of dedupeActivitySessionRows([...candidatesByRow.keys()])) {
    const candidate = candidatesByRow.get(row);
    if (candidate) {
      dedupedCandidates.push(candidate);
    }
  }

  const window = readProjectableWorkoutWindow(input.nowMs, vaultTimeZone);
  if (!window) return [];
  const { calendarClosedThroughDate } = window;
  const windowDates = window.windowDates.filter((date) => !incompleteDates.has(date));
  const windowDateSet = new Set(windowDates);

  const groups = new Map<string, ProjectableWorkoutCandidate[]>();
  for (const candidate of dedupedCandidates) {
    if (!windowDateSet.has(candidate.row.date)) {
      continue;
    }
    const group = groups.get(candidate.row.date) ?? [];
    group.push(candidate);
    groups.set(candidate.row.date, group);
  }

  for (const candidates of groups.values()) {
    if (!hostedVaultShareWorkoutsFitDailyCapacity(
      candidates.map((candidate) => candidate.workout),
    )) {
      throw new TypeError("Vault share workouts exceed a complete source/date bound.");
    }
  }

  return windowDates.map((date): HostedVaultShareDeliveryRecord => {
    const candidates = groups.get(date) ?? [];
    const workouts = candidates
      .map((candidate) => candidate.workout)
      .sort(compareHostedVaultShareWorkouts);

    return {
      data: {
        calendarClosedThroughDate,
        date,
        timeSemantics: HOSTED_VAULT_SHARE_WORKOUT_TIME_SEMANTICS,
        workouts,
      },
      occurredAt: `${date}T00:00:00.000Z`,
      recordKey: date,
      ...sourceRevisionField(
        deriveWorkoutsSourceRevision({
          calendarClosedThroughDate,
          candidates,
          date,
          workouts,
        }),
      ),
    };
  });
}

function readProjectableWorkoutWindow(nowMs: number, vaultTimeZone: string | null) {
  // A date is complete only after it has ended in UTC-12, the last civil
  // timezone to leave it. This boundary is global and monotonic: changing a
  // member's declared timezone cannot reopen a result that was already final.
  const calendarCurrentDate = readTimeZoneDate(
    nowMs,
    HOSTED_VAULT_SHARE_WORKOUT_CALENDAR_TIME_ZONE,
  );
  if (!calendarCurrentDate) {
    return null;
  }
  const calendarClosedThroughDate = shiftIsoDate(calendarCurrentDate, -1);
  if (!calendarClosedThroughDate) {
    return null;
  }
  const currentDate = vaultTimeZone ? readTimeZoneDate(nowMs, vaultTimeZone) : null;
  if (!currentDate) return null;
  const windowDates = readRecentIsoDates(currentDate, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS);
  if (windowDates.length !== HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS) {
    return null;
  }
  return { calendarClosedThroughDate, windowDates };
}

function readTimeZoneDate(
  timestamp: number | string,
  timeZone: string,
): string | null {
  try {
    const dayKey = formatTimeZoneDateTimeParts(timestamp, timeZone).dayKey;
    return isStrictIsoDate(dayKey) ? dayKey : null;
  } catch {
    return null;
  }
}

function readRecentIsoDates(currentDate: string, count: number): string[] {
  const dates: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const date = shiftIsoDate(currentDate, -offset);
    if (!date) {
      return [];
    }
    dates.push(date);
  }
  return dates;
}

function shiftIsoDate(date: string, offsetDays: number): string | null {
  if (!isStrictIsoDate(date) || !Number.isInteger(offsetDays)) {
    return null;
  }
  const dateMs = Date.parse(`${date}T12:00:00.000Z`);
  if (!Number.isFinite(dateMs)) {
    return null;
  }
  const shiftedDate = new Date(dateMs + offsetDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
  return isStrictIsoDate(shiftedDate) ? shiftedDate : null;
}

function compareHostedVaultShareWorkouts(
  left: HostedVaultShareWorkout,
  right: HostedVaultShareWorkout,
): number {
  return left.startLocalMs - right.startLocalMs
    || (left.source?.source ?? "").localeCompare(right.source?.source ?? "")
    || left.kind.localeCompare(right.kind)
    || left.minutes - right.minutes;
}

function compareHostedVaultShareDeliveryRecords(
  left: HostedVaultShareDeliveryRecord,
  right: HostedVaultShareDeliveryRecord,
): number {
  return right.occurredAt.localeCompare(left.occurredAt)
    || (left.source?.source ?? "").localeCompare(right.source?.source ?? "")
    || left.recordKey.localeCompare(right.recordKey);
}

function readProjectableWorkoutLocalStart(
  startedAt: string,
  timeZone: string,
): { date: string; localMs: number } | null {
  try {
    const parts = formatTimeZoneDateTimeParts(startedAt, timeZone);
    const timestampMs = Date.parse(startedAt);
    if (!Number.isFinite(timestampMs)) {
      return null;
    }
    const millisecond = ((timestampMs % 1_000) + 1_000) % 1_000;
    const localMs = (
      ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1_000
    ) + millisecond;
    return Number.isInteger(localMs) && localMs >= 0 && localMs < DAY_MS
      ? { date: parts.dayKey, localMs }
      : null;
  } catch {
    return null;
  }
}

export function selectProjectableActivityMinutesDays(
  input: {
    currentDate: string;
    rows: readonly ActivitySessionProjectionRow[];
    spec: HostedVaultShareActivityMinutesProjectionSpec;
  },
): HostedVaultShareDeliveryRecord[] {
  const groups = new Map<string, {
    date: string;
    rows: ActivitySessionProjectionRow[];
    sessionCount: number;
    sessionMinutes: number;
    source?: HostedVaultShareDataSource;
  }>();

  const projectableRows = input.rows.filter((row) =>
    isProjectableActivitySessionRow(row, input.spec.activityKind, input.currentDate)
    && isProjectableActivitySessionDurationRow(row)
  );
  for (const row of dedupeActivitySessionRows(projectableRows, input.spec.activityKind)) {
    const durationMinutes = row.durationMinutes ?? null;
    if (durationMinutes === null) {
      continue;
    }
    const groupKey = sourceDateKey(row.date, row.source);
    const group = groups.get(groupKey) ?? {
      date: row.date,
      rows: [],
      sessionCount: 0,
      sessionMinutes: 0,
      ...(row.source ? { source: row.source } : {}),
    };
    group.rows.push(row);
    group.sessionCount += 1;
    group.sessionMinutes += durationMinutes;
    groups.set(groupKey, group);
  }

  const records: HostedVaultShareDeliveryRecord[] = [];
  for (const group of [...groups.values()].sort((left, right) => right.date.localeCompare(left.date))) {
    if (group.sessionCount > DAY_MAX_SESSIONS || group.sessionMinutes > DAY_MAX_MINUTES) {
      throw new TypeError("Vault share activity totals exceed a complete source/date bound.");
    }
    if (group.sessionCount <= 0 || group.sessionMinutes <= 0) {
      continue;
    }

    records.push({
      data: {
        activityKind: input.spec.activityKind,
        date: group.date,
        sessionCount: group.sessionCount,
        sessionMinutes: group.sessionMinutes,
      },
      occurredAt: `${group.date}T00:00:00.000Z`,
      recordKey: group.source
        ? `${group.date}.${group.source.source}`
        : group.date,
      ...(group.source ? { source: group.source } : {}),
      ...sourceRevisionField(deriveCompositeMetricSeriesSourceRevision(group.rows)),
    });
  }

  assertCompleteProjectionRecords(records, (HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS) * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records;
}

export function selectProjectableActivityDistanceDays(
  input: {
    currentDate: string;
    rows: readonly ActivitySessionProjectionRow[];
    spec: HostedVaultShareActivityDistanceProjectionSpec;
  },
): HostedVaultShareDeliveryRecord[] {
  const groups = new Map<string, {
    date: string;
    hasIncompleteDistance: boolean;
    rows: ActivitySessionProjectionRow[];
    sessionCount: number;
    sessionDistanceMeters: number;
    source?: HostedVaultShareDataSource;
  }>();

  const projectableRows = input.rows.filter((row) =>
    isProjectableActivitySessionRow(row, input.spec.activityKind, input.currentDate)
  );
  for (const row of dedupeActivitySessionRows(
    projectableRows,
    input.spec.activityKind,
    choosePreferredActivitySessionDistanceRow,
  )) {
    const hasDistance = isProjectableActivitySessionDistanceRow(row);
    const distanceMeters = hasDistance ? row.distanceMeters ?? 0 : 0;
    const groupKey = sourceDateKey(row.date, row.source);
    const group = groups.get(groupKey) ?? {
      date: row.date,
      hasIncompleteDistance: false,
      rows: [],
      sessionCount: 0,
      sessionDistanceMeters: 0,
      ...(row.source ? { source: row.source } : {}),
    };
    group.rows.push(row);
    group.sessionCount += 1;
    group.hasIncompleteDistance ||= !hasDistance;
    group.sessionDistanceMeters += distanceMeters;
    groups.set(groupKey, group);
  }

  const records: HostedVaultShareDeliveryRecord[] = [];
  for (const group of [...groups.values()].sort((left, right) => right.date.localeCompare(left.date))) {
    if (group.sessionCount > DAY_MAX_SESSIONS || group.sessionDistanceMeters > DAY_MAX_DISTANCE_METERS) {
      throw new TypeError("Vault share activity totals exceed a complete source/date bound.");
    }
    if (group.sessionCount <= 0 || group.hasIncompleteDistance || group.sessionDistanceMeters <= 0) {
      continue;
    }

    records.push({
      data: {
        activityKind: input.spec.activityKind,
        date: group.date,
        sessionCount: group.sessionCount,
        sessionDistanceMeters: group.sessionDistanceMeters,
      },
      occurredAt: `${group.date}T00:00:00.000Z`,
      recordKey: group.source
        ? `${group.date}.${group.source.source}`
        : group.date,
      ...(group.source ? { source: group.source } : {}),
      ...sourceRevisionField(deriveCompositeMetricSeriesSourceRevision(group.rows)),
    });
  }

  assertCompleteProjectionRecords(records, (HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS) * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records;
}

export function selectProjectableActivitySessionCountDays(
  input: {
    currentDate: string;
    rows: readonly ActivitySessionProjectionRow[];
    spec: HostedVaultShareActivitySessionCountProjectionSpec;
  },
): HostedVaultShareDeliveryRecord[] {
  const groups = new Map<string, {
    date: string;
    rows: ActivitySessionProjectionRow[];
    sessionCount: number;
    source?: HostedVaultShareDataSource;
  }>();

  const projectableRows = input.rows.filter((row) =>
    isProjectableActivitySessionRow(row, input.spec.activityKind, input.currentDate)
  );
  for (const row of dedupeActivitySessionRows(projectableRows, input.spec.activityKind)) {
    const groupKey = sourceDateKey(row.date, row.source);
    const group = groups.get(groupKey) ?? {
      date: row.date,
      rows: [],
      sessionCount: 0,
      ...(row.source ? { source: row.source } : {}),
    };
    group.rows.push(row);
    group.sessionCount += 1;
    groups.set(groupKey, group);
  }

  const records: HostedVaultShareDeliveryRecord[] = [];
  for (const group of [...groups.values()].sort((left, right) => right.date.localeCompare(left.date))) {
    if (group.sessionCount > DAY_MAX_SESSIONS) {
      throw new TypeError("Vault share activity totals exceed a complete source/date bound.");
    }
    if (group.sessionCount <= 0) continue;

    records.push({
      data: {
        activityKind: input.spec.activityKind,
        date: group.date,
        sessionCount: group.sessionCount,
      },
      occurredAt: `${group.date}T00:00:00.000Z`,
      recordKey: group.source
        ? `${group.date}.${group.source.source}`
        : group.date,
      ...(group.source ? { source: group.source } : {}),
      ...sourceRevisionField(deriveCompositeMetricSeriesSourceRevision(group.rows)),
    });
  }

  assertCompleteProjectionRecords(records, (HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS) * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records;
}

export function selectProjectableHeartRateZoneDays(
  points: readonly HeartRateZoneMetricProjectionRow[],
  currentDate: string,
): HostedVaultShareDeliveryRecord[] {
  const records: HostedVaultShareDeliveryRecord[] = [];

  const zonesBySourceDay = new Map<string, {
    date: string;
    points: MetricSourceRevisionPoint[];
    source?: HostedVaultShareDataSource;
    sourceOwnerKey: string;
    zones: {
      durationMinutes: number;
      label?: string;
      zone: number;
    }[];
  }>();
  for (const point of points) {
    if (point.grain !== "day" || point.statistic !== "value") {
      continue;
    }
    const zone = parseHeartRateZoneMetricKey(point.metricKey);
    if (zone === null) {
      continue;
    }
    const durationMinutes = point.value;
    if (
      typeof durationMinutes !== "number"
      || !Number.isFinite(durationMinutes)
      || durationMinutes < 0
      || durationMinutes > DAY_MAX_MINUTES
    ) {
      continue;
    }
    const sourceOwnerKey = point.source?.source
      ?? metricSeriesPointSourceOwnerKey(point);
    if (!sourceOwnerKey) {
      continue;
    }
    const rawLabel = readContextString(point.context, "zoneLabel");
    const label = sanitizeProjectionText(
      rawLabel,
      HOSTED_VAULT_SHARE_HEART_RATE_ZONE_LABEL_MAX_LENGTH,
    );
    if (rawLabel !== null && label === undefined) {
      return [];
    }
    const groupKey = `${point.date}\u0000${sourceOwnerKey}`;
    const group = zonesBySourceDay.get(groupKey) ?? {
      date: point.date,
      points: [],
      ...(point.source ? { source: point.source } : {}),
      sourceOwnerKey,
      zones: [],
    };
    group.points.push(point);
    group.zones.push({
      ...(label === undefined ? {} : { label }),
      durationMinutes,
      zone,
    });
    zonesBySourceDay.set(groupKey, group);
  }

  for (const group of [...zonesBySourceDay.values()].sort((left, right) =>
    right.date.localeCompare(left.date) || left.sourceOwnerKey.localeCompare(right.sourceOwnerKey)
  )) {
    const date = group.date;
    if (!isDateInProjectionWindow(
      date,
      currentDate,
      HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
    )) {
      continue;
    }

    const zones = group.zones
      .sort((left, right) => left.zone - right.zone || (left.label ?? "").localeCompare(right.label ?? ""));

    if (
      zones.length > HOSTED_VAULT_SHARE_HEART_RATE_ZONES_MAX_PER_DAY
    ) {
      throw new TypeError("Vault share heart-rate zones exceed a complete date bound.");
    }

    records.push({
      data: {
        date,
        zones,
      },
      occurredAt: `${date}T00:00:00.000Z`,
      recordKey: group.source ? `${date}.${group.source.source}` : date,
      ...(group.source ? { source: group.source } : {}),
      ...sourceRevisionField(deriveCompositeMetricSeriesSourceRevision(group.points)),
    });
  }

  assertCompleteProjectionRecords(records, HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS * HOSTED_VAULT_SHARE_DATA_SOURCE_MAX_SOURCES);
  return records;
}

async function readProjectableActivitySessionRows(
  vaultRoot: string,
  cutoffDate: string,
  throughDate: string,
  context?: HostedVaultShareProjectionReadContext,
): Promise<ActivitySessionProjectionReadResult> {
  if (context) {
    const cacheKey = `${vaultRoot}\u0000${cutoffDate}\u0000${throughDate}`;
    context.activityRowsByVaultAndCutoff ??= new Map();
    const cached = context.activityRowsByVaultAndCutoff.get(cacheKey);
    if (cached) {
      return cached;
    }

    const read = readProjectableActivitySessionRows(vaultRoot, cutoffDate, throughDate);
    context.activityRowsByVaultAndCutoff.set(cacheKey, read);
    return read;
  }

  const rowLimit = ACTIVITY_SESSION_SOURCE_ROW_LIMIT;
  const entities = await listCanonicalEntities(vaultRoot, {
    family: "event",
    from: cutoffDate,
    to: throughDate,
    kinds: ["activity_session", "intervention_session"],
    limit: rowLimit + 1,
  });
  if (entities.length > rowLimit) {
    return { complete: false, rows: [] };
  }

  const rows: ActivitySessionProjectionRow[] = [];

  for (const entity of entities) {
    const row = toActivitySessionProjectionRow(entity);
    if (row) {
      // Each selector applies its own date cutoff. The workouts projection
      // first re-derives the local date from the selected timezone.
      rows.push(row);
    }
  }

  return { complete: true, rows };
}

function toActivitySessionProjectionRow(
  entity: CanonicalEntity,
): ActivitySessionProjectionRow | null {
  if (
    entity.family !== "event"
    || (entity.kind !== "activity_session" && entity.kind !== "intervention_session")
  ) {
    return null;
  }
  if (
    entity.kind === "intervention_session"
    && isNonProjectableInterventionSessionStatus(
      entity.attributes.sessionStatus ?? entity.attributes.status,
    )
  ) {
    return null;
  }

  const rawDurationMinutes = readFiniteNumber(entity.attributes.durationMinutes);
  const durationMinutes =
    rawDurationMinutes !== null
    && rawDurationMinutes > 0
    && rawDurationMinutes <= DAY_MAX_MINUTES
      ? rawDurationMinutes
      : null;
  const timing = readCanonicalWorkoutTiming(entity);
  const date = entity.kind === "intervention_session"
    ? readInterventionSessionDate(entity)
    : readActivitySessionDate(entity, timing.startedAt);
  if (!date) {
    return null;
  }

  const observedAt = readOptionalString(entity.attributes.recordedAt)
    ?? entity.occurredAt
    ?? undefined;
  const distanceMeters = readActivitySessionDistanceMeters(entity);
  const source = resolveActivitySessionPublicSource(entity);

  return {
    activityKind: readActivitySessionKind(entity),
    date,
    ...(distanceMeters === null ? {} : { distanceMeters }),
    ...(durationMinutes === null ? {} : { durationMinutes }),
    endedAt: timing.endedAt,
    isWorkout: entity.kind === "activity_session" && hasPositiveWorkoutEvidence(entity),
    observedAt,
    pointIds: [`event:${entity.entityId}`],
    recordIds: [entity.entityId],
    sourceFamily: "event",
    sourceKind: entity.kind,
    ...(source ? { source } : {}),
    startedAt: timing.startedAt,
    timeZone: readOptionalString(entity.attributes.timeZone),
  };
}

function resolveActivitySessionPublicSource(
  entity: CanonicalEntity,
): HostedVaultShareDataSource | null {
  const sourceType = readOptionalString(entity.attributes.source)?.toLowerCase();
  if (sourceType === "manual") {
    return resolveHostedVaultShareDataSource("manual");
  }
  const externalRef = readRecord(entity.attributes.externalRef);
  const dataOrigin = entity.attributes.dataOrigin;
  if (sourceType === "device" || sourceType === "import") {
    return resolvePublicWearableSource({
      dataOrigin,
      externalRef,
      provider: readOptionalString(externalRef?.system),
    });
  }
  if (sourceType) {
    return resolveHostedVaultShareDataSource("murph");
  }
  if (externalRef || dataOrigin) {
    return resolvePublicWearableSource({
      dataOrigin,
      externalRef,
      provider: readOptionalString(externalRef?.system),
    });
  }
  return resolveHostedVaultShareDataSource("murph");
}

function hasPositiveWorkoutEvidence(entity: CanonicalEntity): boolean {
  if (readOptionalString(entity.attributes.source)?.toLowerCase() !== "device") {
    return true;
  }

  const externalRef = readRecord(entity.attributes.externalRef);
  const system = readOptionalString(externalRef?.system);
  const resourceType = normalizeActivityKindToken(
    readOptionalString(externalRef?.resourceType),
  );
  if (!system || !resourceType) {
    return false;
  }

  return resourceType === "activity"
    || resourceType.endsWith("-activity")
    || resourceType === "activity-session"
    || resourceType.endsWith("-activity-session")
    || resourceType.split("-").some((token) => token === "workout" || token === "workouts");
}

function readCanonicalWorkoutTiming(
  entity: CanonicalEntity,
): { endedAt: string | null; startedAt: string | null } {
  const workout = readRecord(entity.attributes.workout);
  return {
    endedAt: readOptionalString(workout?.endedAt)
      ?? readOptionalString(entity.attributes.endAt),
    startedAt: readOptionalString(workout?.startedAt)
      ?? readOptionalString(entity.attributes.startAt)
      ?? entity.occurredAt
      ?? null,
  };
}

function isNonProjectableInterventionSessionStatus(value: unknown): boolean {
  const status = readOptionalString(value)?.toLowerCase();
  return status === "missed" || status === "skipped";
}

function readActivitySessionDate(
  entity: CanonicalEntity,
  startedAt: string | null,
): string | null {
  for (const value of [
    entity.date,
    readOptionalString(entity.attributes.dayKey),
    readOptionalString(entity.attributes.date),
  ]) {
    if (value && isStrictIsoDate(value)) {
      return value;
    }
  }

  for (const value of [startedAt, entity.occurredAt]) {
    const date = readIsoTimestampDate(value);
    if (date) {
      return date;
    }
  }

  return null;
}

function readInterventionSessionDate(entity: CanonicalEntity): string | null {
  for (const value of [
    readOptionalString(entity.attributes.scheduledLocalDate),
    readOptionalString(entity.attributes.sessionLocalDate),
    entity.date,
    readOptionalString(entity.attributes.date),
  ]) {
    if (value && isStrictIsoDate(value)) {
      return value;
    }
  }

  return readIsoTimestampDate(entity.occurredAt);
}

function readActivitySessionKind(entity: CanonicalEntity): string | null {
  return resolveAdherenceObservationActivityKind({
    attributes: entity.attributes as Record<string, unknown>,
  });
}

function readActivitySessionDistanceMeters(entity: CanonicalEntity): number | null {
  const distanceMeters = readFiniteNumber(entity.attributes.distanceMeters);
  if (distanceMeters !== null) {
    return normalizeActivitySessionDistanceMeters(distanceMeters);
  }

  const distanceKm = readFiniteNumber(entity.attributes.distanceKm);
  if (distanceKm !== null) {
    return normalizeActivitySessionDistanceMeters(distanceKm * 1_000);
  }

  return null;
}

function normalizeActivitySessionDistanceMeters(value: number): number | null {
  const distanceMeters = Math.round(value);
  if (
    !Number.isInteger(distanceMeters)
    || distanceMeters < 0
    || distanceMeters > DAY_MAX_DISTANCE_METERS
  ) {
    return null;
  }
  return distanceMeters;
}

function isProjectableActivitySessionRow(
  row: ActivitySessionProjectionRow,
  activityKind: string,
  currentDate: string,
): boolean {
  return isDateInProjectionWindow(
    row.date,
    currentDate,
    HOSTED_VAULT_SHARE_DEFAULT_HISTORY_DAYS - 1,
  )
    && activityTextMatchesKind(row.activityKind, activityKind);
}

function isProjectableActivitySessionDurationRow(
  row: ActivitySessionProjectionRow,
): boolean {
  return typeof row.durationMinutes === "number"
    && Number.isFinite(row.durationMinutes)
    && row.durationMinutes > 0
    && row.durationMinutes <= DAY_MAX_MINUTES;
}

function isProjectableActivitySessionDistanceRow(
  row: ActivitySessionProjectionRow,
): boolean {
  const distanceMeters = row.distanceMeters;
  return Number.isInteger(distanceMeters)
    && distanceMeters !== null
    && distanceMeters !== undefined
    && distanceMeters > 0
    && distanceMeters <= DAY_MAX_DISTANCE_METERS;
}

function dedupeActivitySessionRows(
  rows: readonly ActivitySessionProjectionRow[],
  activityKind?: string,
  choosePreferred: (
    left: ActivitySessionProjectionRow,
    right: ActivitySessionProjectionRow,
  ) => ActivitySessionProjectionRow = choosePreferredActivitySessionRow,
): ActivitySessionProjectionRow[] {
  const deduped: ActivitySessionProjectionRow[] = [];
  const exactDedupeIndexes = new Map<string, number>();

  for (const row of rows) {
    const key = activitySessionRowDedupeKey(row, activityKind);
    const exactDuplicateIndex = exactDedupeIndexes.get(key);
    if (exactDuplicateIndex !== undefined) {
      deduped[exactDuplicateIndex] = choosePreferred(
        deduped[exactDuplicateIndex],
        row,
      );
      continue;
    }

    const duplicateIndex = deduped.findIndex((existing) =>
      activitySessionRowsOverlap(existing, row, activityKind)
    );
    if (duplicateIndex >= 0) {
      deduped[duplicateIndex] = choosePreferred(
        deduped[duplicateIndex],
        row,
      );
      exactDedupeIndexes.set(key, duplicateIndex);
      continue;
    }

    exactDedupeIndexes.set(key, deduped.length);
    deduped.push(row);
  }

  return deduped;
}

function activitySessionRowDedupeKey(
  row: ActivitySessionProjectionRow,
  activityKind?: string,
): string {
  const dedupeActivityKind = activityKind ?? row.activityKind;
  if (row.startedAt || row.endedAt) {
    return JSON.stringify({
      activityKind: dedupeActivityKind,
      date: row.date,
      endedAt: row.endedAt ?? null,
      source: row.source?.source ?? null,
      startedAt: row.startedAt ?? null,
    });
  }

  return metricSeriesPointSourceOwnerKey(row)
    ?? JSON.stringify({
      activityKind: dedupeActivityKind,
      date: row.date,
      pointIds: sortedStrings(row.pointIds ?? []),
    });
}

function activitySessionRowsOverlap(
  left: ActivitySessionProjectionRow,
  right: ActivitySessionProjectionRow,
  activityKind?: string,
): boolean {
  if (left.date !== right.date) {
    return false;
  }
  if (left.source?.source !== right.source?.source) {
    return false;
  }
  if (
    activityKind === undefined
    && !activitySessionRowsHaveEquivalentKinds(left, right)
  ) {
    return false;
  }

  const leftWindow = activitySessionRowWindow(left);
  const rightWindow = activitySessionRowWindow(right);
  if (!leftWindow || !rightWindow) {
    return false;
  }

  const overlapMs =
    Math.min(leftWindow.endMs, rightWindow.endMs)
    - Math.max(leftWindow.startMs, rightWindow.startMs);
  if (overlapMs <= 0) {
    return false;
  }

  return overlapMs
    / Math.min(leftWindow.durationMs, rightWindow.durationMs)
    >= ACTIVITY_SESSION_DUPLICATE_MIN_OVERLAP_RATIO;
}

function activitySessionRowsHaveEquivalentKinds(
  left: ActivitySessionProjectionRow,
  right: ActivitySessionProjectionRow,
): boolean {
  if (left.activityKind === right.activityKind) {
    return true;
  }
  if (!left.activityKind || !right.activityKind) {
    // A row with no specific kind carries no evidence that it is a *different*
    // activity, so an overlapping specific copy of the same session may still
    // be the same workout. Only the workouts projection supplies such rows;
    // the activity selectors filter to an exact kind before deduping.
    return true;
  }
  return activityTextMatchesKind(left.activityKind, right.activityKind)
    || activityTextMatchesKind(right.activityKind, left.activityKind);
}

function activitySessionRowWindow(
  row: ActivitySessionProjectionRow,
): { durationMs: number; endMs: number; startMs: number } | null {
  const startMs = parseOptionalTimestampMs(row.startedAt);
  if (startMs === null) {
    return null;
  }
  if (typeof row.durationMinutes !== "number") {
    return null;
  }
  const explicitEndMs = parseOptionalTimestampMs(row.endedAt);
  const durationMs = row.durationMinutes * 60 * 1000;
  const endMs = explicitEndMs ?? startMs + durationMs;
  if (
    !Number.isFinite(durationMs)
    || durationMs <= 0
    || !Number.isFinite(endMs)
    || endMs <= startMs
  ) {
    return null;
  }
  return { durationMs: endMs - startMs, endMs, startMs };
}

function choosePreferredActivitySessionRow(
  left: ActivitySessionProjectionRow,
  right: ActivitySessionProjectionRow,
): ActivitySessionProjectionRow {
  // A specific activity kind is stronger evidence than a provider's generic
  // label, so the named copy of a duplicated session wins before any other
  // ranking.
  if (Boolean(left.activityKind) !== Boolean(right.activityKind)) {
    return left.activityKind ? left : right;
  }

  const completenessDifference =
    activitySessionRowCompletenessScore(right)
    - activitySessionRowCompletenessScore(left);
  if (completenessDifference > 0) {
    return right;
  }
  if (completenessDifference < 0) {
    return left;
  }

  const observedDifference =
    (parseOptionalTimestampMs(right.observedAt) ?? 0)
    - (parseOptionalTimestampMs(left.observedAt) ?? 0);
  return observedDifference > 0 ? right : left;
}

function choosePreferredActivitySessionDistanceRow(
  left: ActivitySessionProjectionRow,
  right: ActivitySessionProjectionRow,
): ActivitySessionProjectionRow {
  const leftHasDistance = isProjectableActivitySessionDistanceRow(left);
  const rightHasDistance = isProjectableActivitySessionDistanceRow(right);
  if (leftHasDistance && !rightHasDistance) {
    return left;
  }
  if (rightHasDistance && !leftHasDistance) {
    return right;
  }
  return choosePreferredActivitySessionRow(left, right);
}

function activitySessionRowCompletenessScore(row: ActivitySessionProjectionRow): number {
  return (parseOptionalTimestampMs(row.startedAt) === null ? 0 : 1)
    + (parseOptionalTimestampMs(row.endedAt) === null ? 0 : 1);
}

function canPairWorkoutMetricRows(
  left: WorkoutMetricProjectionRow,
  right: WorkoutMetricProjectionRow,
): boolean {
  if (sameMetricSeriesPointSourceOwner(left, right)) {
    return true;
  }

  // Stored provider activity summaries redact canonical record ids. Their
  // public source/date tuple is the remaining shared owner; manual and Murph
  // points stay under exact-owner matching because they may be authored alone.
  const publicSource = left.source?.source;
  return publicSource !== undefined
    && publicSource === right.source?.source
    && publicSource !== "manual"
    && publicSource !== "murph"
    && left.sourceFamily === "derived"
    && right.sourceFamily === "derived"
    && left.sourceKind === "activity-summary"
    && right.sourceKind === "activity-summary";
}

function sameMetricSeriesPointSourceOwner(
  left: MetricSourceOwnerPoint,
  right: MetricSourceOwnerPoint,
): boolean {
  const leftKey = metricSeriesPointSourceOwnerKey(left);
  return leftKey !== null && leftKey === metricSeriesPointSourceOwnerKey(right);
}

function metricSeriesPointSourceOwnerKey(
  point: MetricSourceOwnerPoint,
): string | null {
  const recordIds = sortedStrings(point.recordIds ?? []);
  if (recordIds.length === 0) {
    return null;
  }

  return JSON.stringify({
    recordIds,
    sourceFamily: point.sourceFamily ?? null,
    sourceKind: point.sourceKind ?? null,
  });
}

function deriveMetricSeriesPointSourceRevision(
  point: MetricSourceRevisionPoint,
): string | undefined {
  const ownerKey = metricSeriesPointSourceOwnerKey(point);
  if (!ownerKey) {
    return undefined;
  }

  return hashOpaqueSourceRevision({
    observedAt: point.observedAt ?? null,
    ownerKey,
    pointIds: sortedStrings(point.pointIds ?? []),
    ...(point.recordedAt === undefined ? {} : { recordedAt: point.recordedAt }),
  });
}

function deriveSourceAwareMetricSeriesPointSourceRevision(
  point: MetricSourceRevisionPoint,
  sources: readonly HostedVaultShareSleepMetricSource[],
): string | undefined {
  const canonicalRevision = deriveMetricSeriesPointSourceRevision(point);
  if (!canonicalRevision) {
    return undefined;
  }
  return hashOpaqueSourceRevision({
    canonicalRevision,
    sources: sources.map((source) => ({
      recordedAt: source.recordedAt,
      source: source.source,
      unit: source.unit,
      value: source.value,
    })),
  });
}

function deriveCompositeMetricSeriesSourceRevision(
  points: readonly MetricSourceRevisionPoint[],
): string | undefined {
  const revisions = points.map(deriveMetricSeriesPointSourceRevision);
  if (revisions.some((revision) => !revision)) {
    return undefined;
  }

  return hashOpaqueSourceRevision({ revisions: revisions.sort() });
}

function deriveWorkoutsSourceRevision(input: {
  calendarClosedThroughDate: string;
  candidates: readonly ProjectableWorkoutCandidate[];
  date: string;
  workouts: readonly HostedVaultShareWorkout[];
}): string | undefined {
  if (input.candidates.length === 0) {
    return undefined;
  }
  const revisions = input.candidates.map((candidate) =>
    deriveMetricSeriesPointSourceRevision(candidate.row)
  );
  if (revisions.some((revision) => !revision)) {
    return undefined;
  }

  return hashOpaqueSourceRevision({
    calendarClosedThroughDate: input.calendarClosedThroughDate,
    date: input.date,
    projectionKind: "workouts.v0",
    revisions: revisions.sort(),
    timeSemantics: HOSTED_VAULT_SHARE_WORKOUT_TIME_SEMANTICS,
    workouts: input.workouts,
  });
}

function sourceRevisionField(sourceRevision: string | undefined): { sourceRevision?: string } {
  return sourceRevision ? { sourceRevision } : {};
}

function hashOpaqueSourceRevision(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("base64url")
    .slice(0, 32);
}

function sortedStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))].sort();
}

function sanitizeProjectionUnit(unit: string | null): string | null {
  if (typeof unit !== "string") {
    return null;
  }
  const trimmed = unit.trim();
  return trimmed.length > 0
    && trimmed.length <= 40
    && !/[\u0000-\u001f\u007f]/u.test(trimmed)
    ? trimmed
    : null;
}

function sanitizeProjectionText(value: string | null | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0
    && trimmed.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(trimmed)
    ? trimmed
    : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readOptionalString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseOptionalTimestampMs(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function readIsoTimestampDate(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString().slice(0, 10)
    : null;
}

function parseHeartRateZoneMetricKey(metricKey: string): number | null {
  const match = HEART_RATE_ZONE_MINUTES_METRIC_KEY_PATTERN.exec(metricKey);
  if (!match) {
    return null;
  }
  const zone = Number(match[1]);
  return Number.isInteger(zone) && zone >= 0 && zone <= 20 ? zone : null;
}

function readContextString(context: MetricSeriesPoint["context"] | undefined, key: string): string | undefined {
  if (!context || typeof context !== "object") {
    return undefined;
  }
  const value = context[key];
  return typeof value === "string" ? value : undefined;
}

function assertCompleteProjectionRecords(
  records: readonly HostedVaultShareDeliveryRecord[],
  maxRecords: number,
): void {
  if (records.length > maxRecords || new Set(records.map((record) => record.recordKey)).size !== records.length) {
    throw new TypeError("Vault share projection exceeds its complete source/date bound.");
  }
}
