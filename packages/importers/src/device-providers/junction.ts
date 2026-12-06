import { ContractValidationError } from "@murphai/contracts/validation-error";
import { providerReportedRun, workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  extractIsoDatePrefix,
  formatTimeZoneDateTimeParts,
  ID_PREFIXES,
  isStrictIsoDate,
  JUNCTION_WEARABLE_TAG_EXTERNAL_REF_FACET,
  JUNCTION_WEARABLE_TAG_NOTE_TYPE,
  MEAL_MICRONUTRIENT_KEYS,
  normalizeIanaTimeZone,
  parseCompanionHrvRmssdAdmissionId,
  parseCompanionHrvRmssdObservation,
  resolveFloatingIsoTimestampInTimeZone,
  serializeCompanionHrvRmssdObservation,
  type CompanionHrvRmssdAdmissionId,
  toLocalDayKey,
  type CompanionHrvRmssdObservation,
  type MealMicronutrientKey,
  type MealMicronutrients,
  type MealNutrition,
  type MeasurementQualifiers,
  type WorkoutSession,
  type SleepSessionEventRecord,
} from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";

import { stripUndefined } from "../shared.ts";
import {
  asArray,
  asPlainObject,
  createEvidencePart,
  finiteNumber,
  kilojoulesToKilocalories,
  laterIsoTimestamp,
  laterOptionalIsoTimestamp,
  normalizeProviderTimestamp as normalizeTimestamp,
  makeNormalizedDeviceBatch,
  makeProviderExternalRef,
  minutesBetween,
  pushEvidencePart,
  slugify,
  stringId,
  trimToLength,
  eligibleWorkoutSource,
} from "./shared-normalization.ts";
import {
  JUNCTION_ALLOWED_SUMMARY_RESOURCES,
  JUNCTION_ALLOWED_TIMESERIES_RESOURCES,
  JUNCTION_SLEEP_AVERAGE_HEART_RATE_PATHS,
  JUNCTION_SLEEP_AWAKE_MINUTE_PATHS,
  JUNCTION_SLEEP_AWAKE_SECOND_PATHS,
  JUNCTION_SLEEP_CONSISTENCY_PATHS,
  JUNCTION_SLEEP_DEEP_MINUTE_PATHS,
  JUNCTION_SLEEP_DEEP_SECOND_PATHS,
  JUNCTION_SLEEP_DURATION_MILLISECOND_PATHS,
  JUNCTION_SLEEP_DURATION_MINUTE_PATHS,
  JUNCTION_SLEEP_DURATION_SECOND_PATHS,
  JUNCTION_SLEEP_EFFICIENCY_RATIO_PATHS,
  JUNCTION_SLEEP_END_TIMESTAMP_PATHS,
  JUNCTION_SLEEP_HRV_PATHS,
  JUNCTION_SLEEP_LATENCY_MINUTE_PATHS,
  JUNCTION_SLEEP_LATENCY_SECOND_PATHS,
  JUNCTION_SLEEP_LIGHT_MINUTE_PATHS,
  JUNCTION_SLEEP_LIGHT_SECOND_PATHS,
  JUNCTION_SLEEP_LOWEST_HEART_RATE_PATHS,
  JUNCTION_SLEEP_PERFORMANCE_PATHS,
  JUNCTION_SLEEP_REM_MINUTE_PATHS,
  JUNCTION_SLEEP_REM_SECOND_PATHS,
  JUNCTION_SLEEP_RESPIRATORY_RATE_PATHS,
  JUNCTION_SLEEP_RESTING_HEART_RATE_PATHS,
  JUNCTION_SLEEP_SCORE_PATHS,
  JUNCTION_SLEEP_SPO2_PATHS,
  JUNCTION_SLEEP_STAGE_ARRAY_PATHS,
  JUNCTION_SLEEP_STAGE_DURATION_MILLISECOND_PATHS,
  JUNCTION_SLEEP_STAGE_DURATION_MINUTE_PATHS,
  JUNCTION_SLEEP_STAGE_DURATION_SECOND_PATHS,
  JUNCTION_SLEEP_STAGE_VALUE_PATHS,
  JUNCTION_SLEEP_START_TIMESTAMP_PATHS,
  JUNCTION_SLEEP_TEMPERATURE_DEVIATION_PATHS,
  JUNCTION_SLEEP_TEMPERATURE_PATHS,
  JUNCTION_SLEEP_TIME_IN_BED_MINUTE_PATHS,
  JUNCTION_SLEEP_TIME_IN_BED_SECOND_PATHS,
  JUNCTION_SLEEP_TOTAL_MINUTE_PATHS,
  JUNCTION_SLEEP_TOTAL_SECOND_PATHS,
  JUNCTION_TIMESERIES_RESOURCE_POLICIES,
  isJunctionRawDirectIdentityContainerKey,
  isJunctionRawDirectIdentityKey,
  normalizeJunctionRawIdentityKey,
  normalizeJunctionSleepStageValue,
  normalizeJunctionResourceName,
  resolveJunctionTimeseriesResourcePolicy,
  usesJunctionTimeseriesIntervalStartOwnership,
  type JunctionSleepStageValue,
  type JunctionTimeseriesResource,
} from "./junction-resources.ts";
import {
  assertJunctionTimeseriesResponseBound,
  assertJunctionTimeseriesSourceDayBound,
  assertJunctionTimeseriesOutputBounds,
  deriveJunctionTimeseriesFeatureEnvelope,
  getJunctionDenseFidelityPolicy,
  getJunctionSparseIntervalPolicy,
  isJunctionDenseFidelityResource,
  isJunctionSparseIntervalResource,
  type JunctionDenseFidelityResource,
  type JunctionFidelityResource,
  type JunctionSparseIntervalResource,
  type JunctionTimeseriesFidelityPoint,
} from "./junction-timeseries-fidelity.ts";
import {
  JUNCTION_ECG_VOLTAGE_FEATURE_SCHEMA,
  JUNCTION_WORKOUT_STREAM_FEATURE_SCHEMA,
  JunctionWorkoutStreamTimestampCardinalityError,
  buildJunctionBoundedFeatureIdentity,
  reduceJunctionElectrocardiogramVoltageRecords,
  reduceJunctionWorkoutStreamPayload,
  resolveJunctionBoundedFeatureRecords,
  selectJunctionWorkoutStreamCandidates,
} from "./junction-bounded-features.ts";
import {
  normalizeKnownJunctionSourceProviderSlug,
  normalizeJunctionSourceProviderSlug,
  readJunctionSourceProviderSlug,
  resolveJunctionOrigin,
  attestedJunctionAppId,
  type JunctionOriginFallback,
} from "./junction-origin.ts";
import {
  buildJunctionTemporalFeatures,
  isJunctionTemporalFeatureResource,
  JUNCTION_TEMPORAL_FEATURE_MAX_OBSERVATIONS_PER_DAY,
  JUNCTION_TEMPORAL_FEATURE_MAX_SAMPLES_PER_DAY,
  type JunctionTemporalFeatureObservationQualifiers,
  type JunctionTemporalFeatureResult,
  type JunctionTemporalFeatureSample,
} from "./junction-timeseries-features.ts";

import type {
  DeviceAuthoritativeEventSetPayload,
  DeviceDataOrigin,
  DeviceEventPayload,
  DeviceExternalRefPayload,
  DeviceEvidencePartPayload,
  DeviceSamplePayload,
} from "../core-port.ts";
import type { PlainObject } from "./shared-normalization.ts";
import type {
  DeviceProviderAdapter,
  DeviceProviderNormalizationContext,
  NormalizedDeviceBatch,
} from "./types.ts";
import { JUNCTION_DEVICE_PROVIDER_DESCRIPTOR } from "./provider-descriptors.ts";

export {
  deriveJunctionCanonicalCoverageEvidence,
  type JunctionCanonicalCoverageEvent,
  type JunctionCanonicalCoverageEvidence,
} from "./junction-canonical-coverage.ts";

export {
  JUNCTION_DENSE_FIDELITY_RESOURCES,
} from "./junction-timeseries-fidelity.ts";

export {
  JUNCTION_ALLOWED_SUMMARY_RESOURCES,
  JUNCTION_ALLOWED_TIMESERIES_RESOURCES,
  JUNCTION_DEFAULT_SUMMARY_RESOURCES,
  JUNCTION_DEFAULT_TIMESERIES_RESOURCES,
  JUNCTION_KNOWN_TIMESERIES_RESOURCES,
  JUNCTION_OPT_IN_SUMMARY_RESOURCES,
  JUNCTION_OPT_IN_TIMESERIES_RESOURCES,
  JUNCTION_RAW_ONLY_SUMMARY_RESOURCES,
  normalizeJunctionResourceName,
  type JunctionTimeseriesResource,
} from "./junction-resources.ts";

export {
  JUNCTION_ECG_VOLTAGE_FEATURE_SCHEMA,
  JUNCTION_WORKOUT_STREAM_FEATURE_SCHEMA,
  JunctionWorkoutStreamTimestampCardinalityError,
  buildJunctionBoundedFeatureIdentity,
  reduceJunctionElectrocardiogramVoltageRecords,
  reduceJunctionWorkoutStreamPayload,
  resolveJunctionBoundedFeatureRecords,
  selectJunctionWorkoutStreamCandidates,
};

export interface JunctionCompanionHrvRmssdSnapshotEntry {
  admissionId: CompanionHrvRmssdAdmissionId;
  observation: CompanionHrvRmssdObservation;
}

export interface JunctionSnapshotInput {
  connectionId?: string | null;
  preparedWorkoutEvidence?: boolean;
  accountId?: string | number;
  importedAt?: string | number | Date;
  windowStart?: string | number | Date;
  windowEnd?: string | number | Date;
  timeseriesWindowKind?: JunctionTimeseriesWindowKind;
  strictSparseCalendarRepair?: JunctionSparseCalendarRepairExpectation;
  connections?: unknown[];
  summaries?: Record<string, unknown>;
  timeseries?: Record<string, unknown>;
  companionHrvRmssd?: JunctionCompanionHrvRmssdSnapshotEntry;
}

export type JunctionTimeseriesWindowKind = "calendar_day" | "precise";

export interface JunctionSparseCalendarRepairExpectation {
  dayKey: string;
  resource: JunctionSparseIntervalResource;
  sourceInstanceId?: string | null;
  sourceProviderSlug: string;
  sourceType?: string | null;
}

export type JunctionSummaryResource =
  (typeof JUNCTION_ALLOWED_SUMMARY_RESOURCES)[number];

export interface JunctionSummaryNormalizationEvidence {
  readonly resource: JunctionSummaryResource;
  readonly sourceProviderSlug: string;
}

export interface JunctionSummaryNormalizationEvidenceWindow {
  readonly windowEnd: string;
  readonly windowStart: string;
}

export interface JunctionBloodPressureProviderRecordIdentityEvidence {
  readonly providerRecordCount: number;
  readonly repairStableExternalRefResourceIds: readonly (string | null)[];
}

export interface JunctionDailyTimeseriesAggregateIdentity {
  dayKey: string;
  resource: string;
  sourceInstanceId?: string | null;
  sourceProviderSlug: string;
  sourceType?: string | null;
}

type TimestampSemantics = NonNullable<DeviceDataOrigin["timestampSemantics"]>;
type MealNutritionTotals = NonNullable<MealNutrition["totals"]>;
type MealNutritionTotalKey = keyof MealNutritionTotals;

const junctionWorkoutEvidenceSchema = z.object({
  scopedInstanceId: z.string().regex(/^source-[0-9a-f]{24}$/u).nullish(),
  accountKey: z.string().regex(/^[0-9a-f]{16}$/u).optional(), recorder: z.string().nullish(), revoked: z.boolean(),
});
interface ResourceContext {
  workoutEvidence?: z.infer<typeof junctionWorkoutEvidenceSchema>;
  resource: string;
  resourceSlug: string;
  identityKind: "summary" | "timeseries";
  sourceProviderSlug: string;
  origin: DeviceDataOrigin;
  externalRefResourceType: string;
  artifactRole: string;
  artifactFileName: string;
  evidenceRoles: string[];
  connection?: PlainObject;
  fallbackIdentityDisambiguator?: string;
}

interface NormalizationContext {
  workoutConnectionId?: string;
  workoutAccount?: string;
  preparedWorkoutEvidence?: boolean;
  defaultTimeZone?: string;
  importedAt?: string;
  windowStart?: string;
  windowEnd?: string;
  timeseriesWindowKind?: JunctionTimeseriesWindowKind;
  strictSparseCalendarRepair?: JunctionSparseCalendarRepairExpectation;
  connectionsByKey: ReadonlyMap<string, PlainObject>;
  evidenceParts: DeviceEvidencePartPayload[];
  events: DeviceEventPayload[];
  samples: DeviceSamplePayload[];
  temporalFeatureCurrentFacetsByResource: Map<string, Set<string>>;
  temporalFeatureObservationCountsByDay: Map<string, number>;
  temporalFeatureSourceDay?: NonNullable<DeviceProviderNormalizationContext["completeSourceDay"]>;
  hasZeroBloodOxygenSample?: boolean;
  authoritativeEventSets: DeviceAuthoritativeEventSetPayload[];
}

interface JunctionResourceEntry {
  entry: PlainObject;
  originFallback?: JunctionOriginFallback;
}

interface JunctionResolvedResourceEntry {
  entry: PlainObject;
  resourceContext: ResourceContext;
}

interface MetricDescriptor {
  metric: string;
  unit: string;
  title: string;
  paths: readonly string[];
  nonnegative?: boolean;
  value?: (entry: PlainObject) => unknown;
  metersPaths?: readonly string[];
  percentRatioPaths?: readonly string[];
  secondsPaths?: readonly string[];
}

const junctionSnapshotSchema = z.object({
  connectionId: z.string().nullish(),
  preparedWorkoutEvidence: z.boolean().optional(),
  accountId: z.union([z.string(), z.number()]).optional(),
  importedAt: z.union([z.string(), z.number(), z.date()]).optional(),
  windowStart: z.union([z.string(), z.number(), z.date()]).optional(),
  windowEnd: z.union([z.string(), z.number(), z.date()]).optional(),
  timeseriesWindowKind: z.enum(["calendar_day", "precise"]).optional(),
  strictSparseCalendarRepair: z.object({
    dayKey: z.string(),
    resource: z.enum(["caffeine", "water", "mindfulness_minutes"]),
    sourceInstanceId: z.string().nullable().optional(),
    sourceProviderSlug: z.string(),
    sourceType: z.string().nullable().optional(),
  }).strict().optional(),
  connections: z.array(z.unknown()).optional(),
  summaries: z.record(z.string(), z.unknown()).optional(),
  timeseries: z.record(z.string(), z.unknown()).optional(),
  companionHrvRmssd: z.unknown().optional(),
}).catchall(z.unknown());

const junctionCompanionHrvRmssdSnapshotEntrySchema = z.object({
  admissionId: z.unknown(),
  observation: z.unknown(),
}).strict();

const SUMMARY_RESOURCE_ALLOWLIST = new Set<string>(JUNCTION_ALLOWED_SUMMARY_RESOURCES);
const TIMESERIES_RESOURCE_ALLOWLIST = new Set<string>(JUNCTION_ALLOWED_TIMESERIES_RESOURCES);
const FLOATING_TIMESTAMP_SOURCE_PROVIDER_SLUGS = new Set([
  "abbott-libreview",
  "abbott_libreview",
  "freestyle-libre",
  "freestyle_libre",
]);
const JUNCTION_SPARSE_FLOATING_FALLBACK_NORMALIZER_VERSION =
  "junction-sparse-timeseries.floating-fallback.v2";
const RAW_SOURCE_IDENTIFIER_KEYS = new Set([
  "sourcename",
  "sourcedeviceid",
  "sourceappid",
  "deviceid",
  "appid",
]);
const RAW_SOURCE_NAME_KEYS = new Set([
  "displayname",
  "name",
]);

const RAW_SOURCE_LINKAGE_KEY_PARTS = [
  "connectionid",
  "providerconnectionid",
  "sourceid",
  "sourceinstanceid",
] as const;
const RAW_SOURCE_CONTAINER_LINKAGE_KEY_PARTS = [
  "id",
  "uuid",
] as const;

const ACTIVITY_METRICS: readonly MetricDescriptor[] = [
  {
    metric: "activity-minutes",
    unit: "minutes",
    title: "Junction daily active minutes",
    paths: [],
    value: resolveJunctionDailyActivityMinutes,
  },
  {
    metric: "low-activity-minutes",
    unit: "minutes",
    title: "Junction low activity minutes",
    paths: [],
    value: (entry) => resolveJunctionActivityIntensityMinutes(entry, "low"),
  },
  {
    metric: "medium-activity-minutes",
    unit: "minutes",
    title: "Junction medium activity minutes",
    paths: [],
    value: (entry) => resolveJunctionActivityIntensityMinutes(entry, "medium"),
  },
  {
    metric: "high-activity-minutes",
    unit: "minutes",
    title: "Junction high activity minutes",
    paths: [],
    value: (entry) => resolveJunctionActivityIntensityMinutes(entry, "high"),
  },
  { metric: "daily-steps", unit: "count", title: "Junction activity steps", paths: ["steps", "step_count", "daily_steps"] },
  { metric: "active-calories", unit: "kcal", title: "Junction active calories", paths: ["activeCalories", "active_calories", "calories_active"] },
  { metric: "total-calories", unit: "kcal", title: "Junction total calories", paths: ["calories", "totalCalories", "total_calories", "calories_total"] },
  { metric: "distance-km", unit: "km", title: "Junction distance", paths: ["distanceKm", "distance_km"], metersPaths: ["distance"] },
  { metric: "floors-climbed", unit: "count", title: "Junction floors climbed", paths: ["floorsClimbed", "floors_climbed", "floors", "floorsAscended", "floors_ascended"] },
  { metric: "activity-score", unit: "%", title: "Junction activity score", paths: ["activityScore", "activity_score", "score"] },
  { metric: "estimated-vo2-max", unit: "ml/kg/min", title: "Junction estimated VO2 max", paths: ["estimatedVo2Max", "estimated_vo2_max", "vo2Max", "vo2_max", "vo2max", "cardio_fitness"] },
  { metric: "total-elevation-gain-meters", unit: "meter", title: "Junction activity elevation gain", paths: ["totalElevationGainMeters", "total_elevation_gain_meters", "totalElevationGain", "total_elevation_gain", "elevationGainMeters", "elevation_gain_meters"] },
  { metric: "altitude-change-meters", unit: "meter", title: "Junction activity altitude change", paths: ["altitudeChangeMeters", "altitude_change_meters", "altitudeChange", "altitude_change", "elevationChangeMeters", "elevation_change_meters", "elevationChange", "elevation_change"] },
  { metric: "percent-recorded", unit: "%", title: "Junction activity recording coverage", paths: [], percentRatioPaths: ["percentRecorded", "percent_recorded", "recordingCoverage", "recording_coverage", "recordedRatio", "recorded_ratio", "percentRecordedRatio", "percent_recorded_ratio"] },
  { metric: "workout-strain", unit: "score", title: "Junction workout strain", paths: ["workoutStrain", "workout_strain"] },
  { metric: "day-strain", unit: "score", title: "Junction day strain", paths: ["dayStrain", "day_strain", "strain"] },
  { metric: "activity-average-heart-rate", unit: "bpm", title: "Junction activity average heart rate", paths: ["averageHeartRate", "average_heart_rate", "average_hr", "avg_hr", "heart_rate.avg_bpm"], nonnegative: true },
  { metric: "walking-average-heart-rate", unit: "bpm", title: "Junction activity walking average heart rate", paths: ["walkingAverageHeartRate", "walking_average_heart_rate", "walking_average_hr", "heart_rate.avg_walking_bpm"], nonnegative: true },
  { metric: "max-heart-rate", unit: "bpm", title: "Junction activity max heart rate", paths: ["maxHeartRate", "max_heart_rate", "max_hr", "heart_rate.max_bpm"], nonnegative: true },
  { metric: "minimum-heart-rate", unit: "bpm", title: "Junction activity minimum heart rate", paths: ["minimumHeartRate", "minimum_heart_rate", "minimum_hr", "min_hr", "heart_rate.min_bpm"], nonnegative: true },
  { metric: "resting-heart-rate", unit: "bpm", title: "Junction activity resting heart rate", paths: ["restingHeartRate", "resting_heart_rate", "resting_hr", "rhr", "heart_rate.resting_bpm"], nonnegative: true },
];

const BODY_METRICS: readonly MetricDescriptor[] = [
  { metric: "weight", unit: "kg", title: "Junction body weight", paths: ["weightKg", "weight_kg", "weight"] },
  { metric: "bmi", unit: "kg/m^2", title: "Junction BMI", paths: ["bmi", "body_mass_index"] },
  { metric: "body-fat-percentage", unit: "%", title: "Junction body fat", paths: ["bodyFatPercentage", "body_fat_percentage", "body_fat_percent", "bodyFat", "body_fat", "fat"] },
  { metric: "lean-body-mass", unit: "kg", title: "Junction lean body mass", paths: ["leanBodyMassKg", "lean_body_mass_kg", "leanBodyMassKilogram", "lean_body_mass_kilogram", "leanMassKg", "lean_mass_kg"] },
  { metric: "waist-circumference", unit: "cm", title: "Junction waist circumference", paths: ["waistCircumference", "waist_circumference", "waistCircumferenceCentimeter", "waist_circumference_centimeter", "waistCircumferenceCm", "waist_circumference_cm"] },
  {
    metric: "bone-mass-percentage",
    unit: "%",
    title: "Junction bone mass percentage",
    paths: [],
    value: (entry) => normalizeBodyCompositionPercent(firstNumberFromPaths(entry, ["boneMassPercentage", "bone_mass_percentage"])),
  },
  {
    metric: "muscle-mass-percentage",
    unit: "%",
    title: "Junction muscle mass percentage",
    paths: [],
    value: (entry) => normalizeBodyCompositionPercent(firstNumberFromPaths(entry, ["muscleMassPercentage", "muscle_mass_percentage"])),
  },
  {
    metric: "visceral-fat-index",
    unit: "index",
    title: "Junction visceral fat index",
    paths: [],
    value: (entry) => normalizeNonNegativeBodyIndex(firstNumberFromPaths(entry, ["visceralFatIndex", "visceral_fat_index"])),
  },
  {
    metric: "body-water-percentage",
    unit: "%",
    title: "Junction body water percentage",
    paths: [],
    value: (entry) => normalizeBodyCompositionPercent(firstNumberFromPaths(entry, ["waterPercentage", "water_percentage"])),
  },
  { metric: "temperature", unit: "celsius", title: "Junction body temperature", paths: ["temperature", "bodyTemperature", "body_temperature", "temperatureCelsius", "temperature_celsius", "skin_temperature"] },
];

const SLEEP_METRICS: readonly MetricDescriptor[] = [
  { metric: "sleep-score", unit: "%", title: "Junction sleep score", paths: JUNCTION_SLEEP_SCORE_PATHS },
  {
    metric: "sleep-total-minutes",
    unit: "minutes",
    title: "Junction total sleep",
    paths: JUNCTION_SLEEP_TOTAL_MINUTE_PATHS,
    secondsPaths: JUNCTION_SLEEP_TOTAL_SECOND_PATHS,
  },
  { metric: "sleep-deep-minutes", unit: "minutes", title: "Junction deep sleep", paths: JUNCTION_SLEEP_DEEP_MINUTE_PATHS, secondsPaths: JUNCTION_SLEEP_DEEP_SECOND_PATHS },
  { metric: "sleep-rem-minutes", unit: "minutes", title: "Junction REM sleep", paths: JUNCTION_SLEEP_REM_MINUTE_PATHS, secondsPaths: JUNCTION_SLEEP_REM_SECOND_PATHS },
  { metric: "sleep-light-minutes", unit: "minutes", title: "Junction light sleep", paths: JUNCTION_SLEEP_LIGHT_MINUTE_PATHS, secondsPaths: JUNCTION_SLEEP_LIGHT_SECOND_PATHS },
  { metric: "sleep-awake-minutes", unit: "minutes", title: "Junction awake time", paths: JUNCTION_SLEEP_AWAKE_MINUTE_PATHS, secondsPaths: JUNCTION_SLEEP_AWAKE_SECOND_PATHS },
  { metric: "time-in-bed-minutes", unit: "minutes", title: "Junction time in bed", paths: JUNCTION_SLEEP_TIME_IN_BED_MINUTE_PATHS, secondsPaths: JUNCTION_SLEEP_TIME_IN_BED_SECOND_PATHS },
  { metric: "sleep-efficiency", unit: "%", title: "Junction sleep efficiency", paths: [], percentRatioPaths: JUNCTION_SLEEP_EFFICIENCY_RATIO_PATHS },
  {
    metric: "sleep-latency-minutes",
    unit: "minutes",
    title: "Junction sleep latency",
    paths: [],
    value: resolveJunctionSleepLatencyMinutes,
    nonnegative: true,
  },
  { metric: "sleep-consistency", unit: "%", title: "Junction sleep consistency", paths: JUNCTION_SLEEP_CONSISTENCY_PATHS },
  { metric: "sleep-performance", unit: "%", title: "Junction sleep performance", paths: JUNCTION_SLEEP_PERFORMANCE_PATHS },
  { metric: "hrv", unit: "ms", title: "Junction sleep HRV", paths: JUNCTION_SLEEP_HRV_PATHS },
  { metric: "average-heart-rate", unit: "bpm", title: "Junction sleep average heart rate", paths: JUNCTION_SLEEP_AVERAGE_HEART_RATE_PATHS },
  { metric: "lowest-heart-rate", unit: "bpm", title: "Junction sleep lowest heart rate", paths: JUNCTION_SLEEP_LOWEST_HEART_RATE_PATHS },
  { metric: "resting-heart-rate", unit: "bpm", title: "Junction resting heart rate", paths: JUNCTION_SLEEP_RESTING_HEART_RATE_PATHS },
  { metric: "respiratory-rate", unit: "breaths_per_minute", title: "Junction respiratory rate", paths: JUNCTION_SLEEP_RESPIRATORY_RATE_PATHS },
  { metric: "spo2", unit: "%", title: "Junction blood oxygen", paths: JUNCTION_SLEEP_SPO2_PATHS },
  { metric: "temperature", unit: "celsius", title: "Junction sleep skin temperature", paths: JUNCTION_SLEEP_TEMPERATURE_PATHS },
  { metric: "temperature-deviation", unit: "celsius", title: "Junction sleep temperature delta", paths: JUNCTION_SLEEP_TEMPERATURE_DEVIATION_PATHS },
];
const SLEEP_STAGE_METRIC_NAMES = new Set([
  "sleep-awake-minutes",
  "sleep-light-minutes",
  "sleep-deep-minutes",
  "sleep-rem-minutes",
]);
const SLEEP_STAGE_METRICS = SLEEP_METRICS.filter((metric) => SLEEP_STAGE_METRIC_NAMES.has(metric.metric));
const SLEEP_NON_STAGE_METRICS = SLEEP_METRICS.filter((metric) => !SLEEP_STAGE_METRIC_NAMES.has(metric.metric));
const SLEEP_SUMMARY_OWNER_METRICS = SLEEP_METRICS.filter((metric) =>
  metric.metric === "sleep-total-minutes" || SLEEP_STAGE_METRIC_NAMES.has(metric.metric)
);

type WorkoutSessionMetrics = NonNullable<WorkoutSession["metrics"]>;
type WorkoutHeartRateZone = NonNullable<WorkoutSession["heartRateZones"]>[number];
type WorkoutRouteMetadata = NonNullable<WorkoutSession["route"]>;

const WORKOUT_SESSION_METRICS: readonly {
  key: keyof WorkoutSessionMetrics;
  nonnegative?: boolean;
  paths: readonly string[];
}[] = [
  { key: "activeCalories", nonnegative: true, paths: ["activeCalories", "active_calories", "calories"] },
  { key: "totalCalories", nonnegative: true, paths: ["totalCalories", "total_calories"] },
  { key: "averageHeartRate", nonnegative: true, paths: ["averageHeartRate", "average_heart_rate", "average_hr", "avg_hr"] },
  { key: "maxHeartRate", nonnegative: true, paths: ["maxHeartRate", "max_heart_rate", "max_hr"] },
  { key: "totalElevationGainMeters", nonnegative: true, paths: ["totalElevationGainMeters", "total_elevation_gain_meters", "totalElevationGain", "total_elevation_gain", "elevationGainMeters", "elevation_gain_meters"] },
  { key: "altitudeChangeMeters", paths: ["altitudeChangeMeters", "altitude_change_meters", "altitudeChange", "altitude_change", "elevationChangeMeters", "elevation_change_meters", "elevationChange", "elevation_change"] },
  { key: "elevationHighMeters", paths: ["elevationHighMeters", "elevation_high_meters", "elevationHigh", "elevation_high", "elevHigh", "elev_high", "maxElevationMeters", "max_elevation_meters", "highestElevationMeters", "highest_elevation_meters"] },
  { key: "elevationLowMeters", paths: ["elevationLowMeters", "elevation_low_meters", "elevationLow", "elevation_low", "elevLow", "elev_low", "minElevationMeters", "min_elevation_meters", "lowestElevationMeters", "lowest_elevation_meters"] },
  { key: "averageSpeedMps", nonnegative: true, paths: ["averageSpeedMps", "average_speed_mps", "averageSpeed", "average_speed", "avgSpeed", "avg_speed"] },
  { key: "maxSpeedMps", nonnegative: true, paths: ["maxSpeedMps", "max_speed_mps", "maxSpeed", "max_speed"] },
  { key: "averagePowerWatts", nonnegative: true, paths: ["averagePowerWatts", "average_power_watts", "averagePower", "average_power", "averageWatts", "average_watts", "avgWatts", "avg_watts", "power.average_watts"] },
  { key: "maxPowerWatts", nonnegative: true, paths: ["maxPowerWatts", "max_power_watts", "maxPower", "max_power", "maxWatts", "max_watts", "power.max_watts"] },
  { key: "normalizedPowerWatts", nonnegative: true, paths: ["normalizedPowerWatts", "normalized_power_watts", "normalizedPower", "normalized_power", "np", "power.normalized_watts"] },
  { key: "weightedAveragePowerWatts", nonnegative: true, paths: ["weightedAveragePowerWatts", "weighted_average_power_watts", "weightedAveragePower", "weighted_average_power", "weightedAverageWatts", "weighted_average_watts", "power.weighted_average_watts"] },
  { key: "kilojoules", nonnegative: true, paths: ["kilojoules", "kilojoule", "kj", "power.kilojoules"] },
];
const JUNCTION_WORKOUT_ID_PATHS = [
  "providerWorkoutId",
  "provider_workout_id",
  "providerId",
  "provider_id",
  "activityId",
  "activity_id",
  "id",
  "workoutId",
  "workout_id",
] as const;
const JUNCTION_GENERIC_SUMMARY_ID_PATHS = [
  "id",
  "resourceId",
  "resource_id",
  "externalId",
  "external_id",
  "providerId",
  "provider_id",
] as const;
const JUNCTION_SLEEP_CYCLE_SLEEP_ID_PATHS = ["sleep_id", "sleepId"] as const;
const JUNCTION_RECORD_POINT_TIMESTAMP_PATHS = [
  "observedAtRaw",
  "observed_at_raw",
  "observedAt",
  "observed_at",
  "timestamp",
  "time",
  "date",
  "day",
] as const;
const JUNCTION_RECORD_INTERVAL_END_TIMESTAMP_PATHS = [
  "end",
  "endAt",
  "end_at",
  "timeEnd",
  "time_end",
  "bedtimeStop",
  "bedtime_stop",
] as const;
const JUNCTION_RECORD_INTERVAL_START_TIMESTAMP_PATHS = [
  "start",
  "startAt",
  "start_at",
  "timeStart",
  "time_start",
  "bedtimeStart",
  "bedtime_start",
] as const;
const JUNCTION_TIMESERIES_RECORD_ID_PATHS = [
  "id",
  "resourceId",
  "resource_id",
  "externalId",
  "external_id",
  "providerId",
  "provider_id",
  "recordId",
  "record_id",
  "sampleId",
  "sample_id",
] as const;
const JUNCTION_INTERVAL_START_TIMESTAMP_PATHS = [
  "start",
  "startAt",
  "start_at",
  "timeStart",
  "time_start",
] as const;
const JUNCTION_INTERVAL_END_TIMESTAMP_PATHS = [
  "end",
  "endAt",
  "end_at",
  "timeEnd",
  "time_end",
] as const;
const JUNCTION_INTERVAL_UNIT_PATHS = [
  "unit",
  "valueUnit",
  "value_unit",
] as const;
const JUNCTION_RECORD_TIMESTAMP_PATHS = [
  ...JUNCTION_RECORD_POINT_TIMESTAMP_PATHS,
  ...JUNCTION_RECORD_INTERVAL_END_TIMESTAMP_PATHS,
  ...JUNCTION_RECORD_INTERVAL_START_TIMESTAMP_PATHS,
] as const;
const JUNCTION_INTERVAL_START_OWNED_TIMESTAMP_PATHS = [
  ...JUNCTION_RECORD_POINT_TIMESTAMP_PATHS,
  ...JUNCTION_RECORD_INTERVAL_START_TIMESTAMP_PATHS,
  ...JUNCTION_RECORD_INTERVAL_END_TIMESTAMP_PATHS,
] as const;
const JUNCTION_MEAL_PROVIDER_ID_PATHS = [
  "mealId",
  "meal_id",
  "providerMealId",
  "provider_meal_id",
  "providerId",
  "provider_id",
] as const;
const JUNCTION_MEAL_STABLE_ID_PATHS = [
  "id",
  "resourceId",
  "resource_id",
  "externalId",
  "external_id",
  ...JUNCTION_MEAL_PROVIDER_ID_PATHS,
] as const;
const JUNCTION_MEAL_TITLE_PATHS = [
  "name",
  "mealName",
  "meal_name",
  "mealType",
  "meal_type",
  "title",
  "description",
] as const;
const JUNCTION_MEAL_CALENDAR_DATE_PATHS = [
  "calendarDate",
  "calendar_date",
  "localDate",
  "local_date",
  "date",
  "day",
] as const;
const JUNCTION_LOCAL_CALENDAR_DATE_PATHS = [
  "calendarDate",
  "calendar_date",
  "localDate",
  "local_date",
  "date",
  "day",
] as const;
const JUNCTION_MEAL_ITEM_CONTAINER_PATHS = [
  "data",
  "foods",
  "foodItems",
  "food_items",
  "items",
  "ingredients",
  "nutrients",
] as const;
const JUNCTION_MEAL_ITEM_NAME_PATHS = [
  "name",
  "foodName",
  "food_name",
  "itemName",
  "item_name",
  "title",
  "description",
] as const;
const JUNCTION_MEAL_INGREDIENT_LIST_PATHS = [
  "ingredients",
  "ingredientNames",
  "ingredient_names",
  "foods",
  "foodNames",
  "food_names",
] as const;
const JUNCTION_MEAL_CALORIE_PATHS = [
  "calories",
  "caloriesKcal",
  "calories_kcal",
  "energyKcal",
  "energy_kcal",
  "kcal",
  "nutrition.calories",
  "nutrition.totals.calories",
  "totals.calories",
] as const;
const JUNCTION_MEAL_ENERGY_VALUE_PATHS = [
  "energy.value",
  "nutrition.energy.value",
  "nutrition.totals.energy.value",
  "totals.energy.value",
] as const;
const JUNCTION_MEAL_ENERGY_UNIT_PATHS = [
  "energy.unit",
  "energyUnit",
  "energy_unit",
  "nutrition.energy.unit",
  "nutrition.totals.energy.unit",
  "totals.energy.unit",
] as const;
const JUNCTION_MEAL_PROTEIN_GRAM_PATHS = [
  "protein",
  "proteinGrams",
  "protein_grams",
  "protein_g",
  "macros.protein",
  "macros.proteinGrams",
  "macros.protein_grams",
  "nutrition.totals.proteinGrams",
  "totals.proteinGrams",
] as const;
const JUNCTION_MEAL_CARBS_GRAM_PATHS = [
  "carbs",
  "carbohydrates",
  "carbsGrams",
  "carbs_grams",
  "carbohydrateGrams",
  "carbohydrate_grams",
  "carbohydrate_g",
  "macros.carbs",
  "macros.carbohydrates",
  "nutrition.totals.carbsGrams",
  "totals.carbsGrams",
] as const;
const JUNCTION_MEAL_FAT_GRAM_PATHS = [
  "fat",
  "fatGrams",
  "fat_grams",
  "fat_g",
  "macros.fat",
  "macros.fats",
  "macros.fats.total",
  "macros.totalFat",
  "macros.total_fat",
  "nutrition.totals.fatGrams",
  "totals.fatGrams",
] as const;
const JUNCTION_MEAL_FIBER_GRAM_PATHS = [
  // Junction documents the British spelling: macros.fibre.
  "fibre",
  "fiber",
  "fiberGrams",
  "fiber_grams",
  "fiber_g",
  "dietaryFiber",
  "dietary_fiber",
  "macros.fibre",
  "macros.fiber",
  "macros.fiberGrams",
  "macros.fiber_grams",
  "nutrition.totals.fiberGrams",
  "totals.fiberGrams",
] as const;
const JUNCTION_MEAL_WATER_GRAM_PATHS = [
  "water",
  "waterGrams",
  "water_grams",
  "water_g",
  "macros.water",
  "nutrition.totals.waterGrams",
  "totals.waterGrams",
] as const;
// Junction's documented meal `micros` maps (minerals / trace_elements /
// vitamins) keyed by the provider enum values, mapped onto the bounded
// contract micronutrient keys. Units follow the Junction docs: sodium and
// potassium in grams, copper/manganese and most vitamins in milligrams,
// vitamin A/B12/D/K plus trace elements in micrograms. The `satisfies`
// constraint keeps every contract micronutrient key mapped here.
const JUNCTION_MEAL_MICRO_PATHS = {
  sodiumGrams: "micros.minerals.sodium",
  potassiumGrams: "micros.minerals.potassium",
  calciumMg: "micros.minerals.calcium",
  phosphorusMg: "micros.minerals.phosphorus",
  magnesiumMg: "micros.minerals.magnesium",
  ironMg: "micros.minerals.iron",
  zincMg: "micros.minerals.zinc",
  fluorideMg: "micros.minerals.fluoride",
  chlorideMg: "micros.minerals.chloride",
  chromiumMcg: "micros.trace_elements.chromium",
  copperMg: "micros.trace_elements.copper",
  iodineMcg: "micros.trace_elements.iodine",
  manganeseMg: "micros.trace_elements.manganese",
  molybdenumMcg: "micros.trace_elements.molybdenum",
  seleniumMcg: "micros.trace_elements.selenium",
  vitaminAMcg: "micros.vitamins.vitamin_a",
  vitaminB1Mg: "micros.vitamins.vitamin_b1",
  riboflavinMg: "micros.vitamins.riboflavin",
  niacinMg: "micros.vitamins.niacin",
  pantothenicAcidMg: "micros.vitamins.pantothenic_acid",
  vitaminB6Mg: "micros.vitamins.vitamin_b6",
  biotinMcg: "micros.vitamins.biotin",
  vitaminB12Mcg: "micros.vitamins.vitamin_b12",
  vitaminCMg: "micros.vitamins.vitamin_c",
  vitaminDMcg: "micros.vitamins.vitamin_d",
  vitaminEMg: "micros.vitamins.vitamin_e",
  vitaminKMcg: "micros.vitamins.vitamin_k",
  folicAcidMg: "micros.vitamins.folic_acid",
} as const satisfies Record<MealMicronutrientKey, string>;
const JUNCTION_NESTED_RESOURCE_ENTRY_KEYS = ["data", "results", "items", "records"] as const;
const JUNCTION_MEAL_NESTED_RESOURCE_ENTRY_KEYS = ["meal", "meals", "results", "records"] as const;
const JUNCTION_MENSTRUAL_CYCLE_NESTED_RESOURCE_ENTRY_KEYS = [
  "menstrual_cycle",
  ...JUNCTION_NESTED_RESOURCE_ENTRY_KEYS,
] as const;
const JUNCTION_ELECTROCARDIOGRAM_NESTED_RESOURCE_ENTRY_KEYS = [
  "electrocardiogram",
  ...JUNCTION_NESTED_RESOURCE_ENTRY_KEYS,
] as const;
const JUNCTION_MEAL_NUTRITION_TOTAL_KEYS = [
  "calories",
  "proteinGrams",
  "carbsGrams",
  "fatGrams",
  "fiberGrams",
  "waterGrams",
] as const satisfies readonly MealNutritionTotalKey[];
const JUNCTION_WORKOUT_STABLE_ID_PATHS = [
  ...JUNCTION_WORKOUT_ID_PATHS,
  ...JUNCTION_GENERIC_SUMMARY_ID_PATHS,
] as const;
const JUNCTION_BLOOD_OXYGEN_VALUE_PATHS = [
  "value",
  "spo2",
  "spO2",
  "bloodOxygen",
  "blood_oxygen",
  "oxygenSaturation",
  "oxygen_saturation",
] as const;
const JUNCTION_STRESS_LEVEL_VALUE_PATHS = [
  "value",
  "stressLevel",
  "stress_level",
  "averageStressLevel",
  "average_stress_level",
  "stress.average",
  "stressLevelValue",
  "stress_level_value",
  "score",
] as const;
// Junction's generic hrv timeseries is RMSSD-defined for wearable providers,
// while HealthKit's HRV quantity is SDNN. Source-aware metric selection below
// keeps Apple Health observations out of the RMSSD series.
const JUNCTION_HRV_VALUE_PATHS = [
  "value",
  "hrv",
  "rmssd",
  "hrvRmssd",
  "hrv_rmssd",
] as const;
const JUNCTION_RESPIRATORY_RATE_VALUE_PATHS = [
  "value",
  "respiratoryRate",
  "respiratory_rate",
  "respirationRate",
  "respiration_rate",
] as const;
const JUNCTION_VO2_MAX_VALUE_PATHS = [
  "value",
  "vo2Max",
  "vo2_max",
  "vo2max",
  "estimatedVo2Max",
  "estimated_vo2_max",
] as const;
const JUNCTION_BODY_TEMPERATURE_DELTA_VALUE_PATHS = [
  "value",
  "temperatureDelta",
  "temperature_delta",
  "temperatureDeviation",
  "temperature_deviation",
] as const;
const JUNCTION_BODY_TEMPERATURE_VALUE_PATHS = [
  "value",
  "temperature",
  "bodyTemperature",
  "body_temperature",
] as const;
const JUNCTION_BASAL_BODY_TEMPERATURE_VALUE_PATHS = [
  "value",
  "basalBodyTemperature",
  "basal_body_temperature",
] as const;
const JUNCTION_CAFFEINE_VALUE_PATHS = [
  "value",
  "caffeine",
] as const;
const JUNCTION_WATER_VALUE_PATHS = [
  "value",
  "water",
] as const;
const JUNCTION_MINDFULNESS_MINUTES_VALUE_PATHS = [
  "value",
  "mindfulnessMinutes",
  "mindfulness_minutes",
] as const;
const JUNCTION_HEART_RATE_RECOVERY_VALUE_PATHS = [
  "value",
  "heartRateRecoveryOneMinute",
  "heart_rate_recovery_one_minute",
] as const;
const JUNCTION_SLEEP_BREATHING_DISTURBANCE_VALUE_PATHS = [
  "value",
] as const;
const JUNCTION_AFIB_BURDEN_VALUE_PATHS = [
  "value",
  "afibBurden",
  "afib_burden",
] as const;
const JUNCTION_GLUCOSE_VALUE_PATHS = [
  "value",
  "glucose",
  "bloodGlucose",
  "blood_glucose",
] as const;
const JUNCTION_STEPS_VALUE_PATHS = [
  "value",
  "steps",
  "stepCount",
  "step_count",
] as const;
const JUNCTION_DISTANCE_VALUE_PATHS = [
  "value",
  "distance",
  "distanceMeters",
  "distance_meters",
  "distanceKm",
  "distance_km",
] as const;
const JUNCTION_ACTIVE_CALORIES_VALUE_PATHS = [
  "value",
  "calories",
  "activeCalories",
  "active_calories",
  "caloriesActive",
  "calories_active",
] as const;
const JUNCTION_HEARTRATE_VALUE_PATHS = [
  "value",
  "heartrate",
  "heartRate",
  "heart_rate",
  "bpm",
] as const;
const JUNCTION_WEIGHT_VALUE_PATHS = [
  "value",
  "weight",
  "bodyWeight",
  "body_weight",
  "weightKg",
  "weight_kg",
] as const;
const JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS = ["value"] as const;
const JUNCTION_READING_STABLE_ID_PATHS = [
  "id",
  "resourceId",
  "resource_id",
  "externalId",
  "external_id",
  "providerId",
  "provider_id",
] as const;

const JUNCTION_BLOOD_PRESSURE_SYSTOLIC_PATHS = [
  "systolic",
] as const;
const JUNCTION_BLOOD_PRESSURE_DIASTOLIC_PATHS = [
  "diastolic",
] as const;
const JUNCTION_TIME_ZONE_OFFSET_MINUTE_PATHS = [
  "timeZoneOffsetMinutes",
  "time_zone_offset_minutes",
  "timezoneOffsetMinutes",
  "timezone_offset_minutes",
  "utcOffsetMinutes",
  "utc_offset_minutes",
] as const;
const JUNCTION_TIME_ZONE_OFFSET_SECOND_PATHS = [
  "timezone_offset",
  "timezoneOffset",
  "timeZoneOffset",
  "time_zone_offset",
  "timezoneOffsetSeconds",
  "timezone_offset_seconds",
  "timeZoneOffsetSeconds",
  "time_zone_offset_seconds",
  "utcOffsetSeconds",
  "utc_offset_seconds",
] as const;
const JUNCTION_SLEEP_STAGE_START_OFFSET_SECOND_PATHS = [
  "stageStartOffsetSecond",
  "stage_start_offset_second",
  "stageStartOffsetSeconds",
  "stage_start_offset_seconds",
] as const;
const JUNCTION_SLEEP_STAGE_END_OFFSET_SECOND_PATHS = [
  "stageEndOffsetSecond",
  "stage_end_offset_second",
  "stageEndOffsetSeconds",
  "stage_end_offset_seconds",
] as const;
const JUNCTION_SLEEP_STAGE_TYPE_ARRAY_PATHS = [
  "stageType",
  "stage_type",
  "sleepStageType",
  "sleep_stage_type",
] as const;
const JUNCTION_SLEEP_COVERAGE_START_TIMESTAMP_PATHS = [
  ...JUNCTION_SLEEP_START_TIMESTAMP_PATHS,
  "sessionStart",
  "session_start",
] as const;
const JUNCTION_SLEEP_COVERAGE_END_TIMESTAMP_PATHS = [
  ...JUNCTION_SLEEP_END_TIMESTAMP_PATHS,
  "sessionEnd",
  "session_end",
] as const;
const SLEEP_STAGE_COVERAGE_TOLERANCE_MS = 1000;
const JUNCTION_CONTRACT_ID_CROCKFORD_BASE32_ALPHABET =
  "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const JUNCTION_SLEEP_STAGES: readonly JunctionSleepStage[] = ["awake", "light", "deep", "rem"];
const APPLE_HEALTH_KIT_SOURCE_PROVIDER_SLUG = "apple-health-kit";
const HRV_SDNN_METRIC = "hrv-sdnn";
const WHOOP_BLE_OVERNIGHT_PRV_RMSSD_METRIC = "whoop-ble-overnight-prv-rmssd";
const SLEEP_ZEROED_SUMMARY_SUPPRESSED_METRIC_NAMES = new Set([
  "sleep-total-minutes",
  "sleep-efficiency",
  "sleep-light-minutes",
  "sleep-deep-minutes",
  "sleep-rem-minutes",
]);
const SLEEP_ASLEEP_STAGE_METRIC_NAMES = new Set([
  "sleep-light-minutes",
  "sleep-deep-minutes",
  "sleep-rem-minutes",
]);
const JUNCTION_SLEEP_STAGE_SUMMARY_NORMALIZER_VERSION = "junction-sleep-stage-summary.v1";
const JUNCTION_SLEEP_STAGE_CYCLE_FALLBACK_NORMALIZER_VERSION = "junction-sleep-stage-cycle-fallback.v1";
const JUNCTION_SLEEP_UNSPECIFIED_TOTAL_NORMALIZER_VERSION = "junction-sleep-unspecified-total.v1";
const JUNCTION_NO_ID_PROFILE_NORMALIZER_VERSION = "junction-no-id-profile.v1";
const JUNCTION_STABLE_PROFILE_CREATED_AT_NORMALIZER_VERSION =
  "junction-stable-profile-created-at.v1";

type JunctionSleepStage = Exclude<JunctionSleepStageValue, "asleep_unspecified">;

interface JunctionDailyTimeseriesAggregate {
  authoritativeEmptyCalendarSet: boolean;
  dayKey: string;
  duplicateSampleCount: number;
  entry: PlainObject;
  fidelitySamples: JunctionTimeseriesFidelityPoint[];
  firstSampleAt: string;
  lastRecordedAt?: string;
  lastSampleAt: string;
  legacyDayKeys: Set<string>;
  maxValue: number;
  minValue: number;
  evidencePartRole: string;
  resourceContext: ResourceContext;
  sampleCount: number;
  sum: number;
  sumSquares: number;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  temporalFeatureInputSuppressed?: boolean;
  temporalFeatureResult?: JunctionTemporalFeatureResult;
  temporalFeatureSamples?: JunctionTemporalFeatureSample[];
  timeZone?: string;
}

interface JunctionSparseIntervalReading {
  contentFingerprint: string;
  dayKey: string;
  durationSeconds: number;
  endAt: string;
  externalIdentityHash: string;
  providerUnit?: string;
  providerValue: number;
  recordedAt?: string;
  resourceContext: ResourceContext;
  startAt: string;
  sourceVersion?: string;
  stableIdentity: boolean;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  timeZone?: string;
  value: number;
  entry: PlainObject;
  fidelityRecordKey: string;
}

interface JunctionFeatureTimeseriesAggregate {
  bucketEndAt: string;
  bucketIdentity: string;
  bucketKind: "hour";
  bucketStartAt: string;
  dayKey: string;
  entry: PlainObject;
  evidencePartRole: string;
  firstSampleAt: string;
  lastRecordedAt?: string;
  lastSampleAt: string;
  maxValue: number;
  minValue: number;
  resourceContext: ResourceContext;
  sampleCount: number;
  sum: number;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  timeZone?: string;
}

interface JunctionSleepStageAggregate {
  coverageEndAt: string;
  coverageStartAt: string;
  dataOriginEntry: PlainObject;
  durationMinutes: number;
  endAt: string;
  parentResourceId: string;
  recordedAt?: string;
  resourceContext: ResourceContext;
  sleepId?: string;
  stage: JunctionSleepStage;
  startAt: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  timeZone?: string;
}

interface JunctionSleepTotalAggregate {
  coverageEndAt: string;
  coverageStartAt: string;
  dataOriginEntry: PlainObject;
  durationMinutes: number;
  endAt: string;
  parentResourceId: string;
  recordedAt?: string;
  resourceContext: ResourceContext;
  sleepId?: string;
  startAt: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  timeZone?: string;
}

interface JunctionSleepStageInterval {
  dataOriginEntry: PlainObject;
  durationMinutes: number;
  endAt: string;
  intervalEntry: PlainObject;
  recordedAt?: string;
  stage: JunctionSleepStageValue;
  startAt: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  timeZone?: string;
}

interface JunctionSleepStageCoverageWindow {
  endAt: string;
  startAt: string;
}

interface JunctionCoveredSleepStageIntervals {
  coverageWindow: JunctionSleepStageCoverageWindow;
  intervals: JunctionSleepStageInterval[];
}

interface JunctionSleepStageAggregateBucket {
  coverageEndAt: string;
  coverageStartAt: string;
  dataOriginEntry: PlainObject;
  endAt: string;
  parentResourceId: string;
  recordedAt?: string;
  resourceContext: ResourceContext;
  sleepId?: string;
  startAt: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  timeZone?: string;
}

interface JunctionSleepSummaryStageMetricOwner {
  endAt: string;
  metric: string;
  sleepId?: string;
  sourceInstanceId?: string;
  sourceProviderSlug: string;
  sourceType?: string;
  startAt: string;
}

function parseJunctionSnapshot(snapshot: unknown): JunctionSnapshotInput {
  const parsed = junctionSnapshotSchema.parse(snapshot);
  return {
    ...parsed,
    companionHrvRmssd: parsed.companionHrvRmssd === undefined
      ? undefined
      : parseJunctionCompanionHrvRmssdSnapshotEntry(parsed.companionHrvRmssd),
  };
}

function parseJunctionCompanionHrvRmssdSnapshotEntry(
  value: unknown,
): JunctionCompanionHrvRmssdSnapshotEntry {
  const parsed = junctionCompanionHrvRmssdSnapshotEntrySchema.parse(value);
  const admissionId = parseCompanionHrvRmssdAdmissionId(parsed.admissionId);
  const observation = parseCompanionHrvRmssdObservation(parsed.observation);
  const expectedAdmissionId = createHash("sha256")
    .update(serializeCompanionHrvRmssdObservation(observation))
    .digest("hex");
  if (admissionId !== expectedAdmissionId) {
    throw new ContractValidationError("Companion HRV admission identity did not match its observation.");
  }

  return { admissionId, observation };
}

export function normalizeJunctionSnapshot(
  snapshot: JunctionSnapshotInput,
  providerContext: DeviceProviderNormalizationContext = {},
): NormalizedDeviceBatch {
  const importedAt = normalizeTimestamp(snapshot.importedAt);
  const windowStart = normalizeTimestamp(snapshot.windowStart);
  const windowEnd = normalizeTimestamp(snapshot.windowEnd);
  const evidenceParts: DeviceEvidencePartPayload[] = [];
  const accountId = stringId(snapshot.accountId);
  const events: DeviceEventPayload[] = [];
  const samples: DeviceSamplePayload[] = [];
  const companionHrvRmssd = snapshot.companionHrvRmssd === undefined
    ? undefined
    : parseJunctionCompanionHrvRmssdSnapshotEntry(snapshot.companionHrvRmssd);
  const connections = asArray(snapshot.connections).flatMap((connection) => {
    const normalized = asPlainObject(connection);
    return normalized ? [normalized] : [];
  });
  const connectionId = providerContext.connectionId ?? snapshot.connectionId ?? undefined;
  const context: NormalizationContext = {
    workoutConnectionId: connectionId,
    workoutAccount: accountId ? shortHash(["account", accountId]) : connectionId && shortHash(["connection", connectionId]),
    preparedWorkoutEvidence: snapshot.preparedWorkoutEvidence,
    defaultTimeZone: providerContext.defaultTimeZone,
    importedAt,
    windowStart,
    windowEnd,
    timeseriesWindowKind: snapshot.timeseriesWindowKind,
    strictSparseCalendarRepair: snapshot.strictSparseCalendarRepair,
    connectionsByKey: buildConnectionsByKey(connections),
    evidenceParts,
    events,
    samples,
    temporalFeatureCurrentFacetsByResource: new Map(),
    temporalFeatureObservationCountsByDay: new Map(),
    temporalFeatureSourceDay: providerContext.completeSourceDay,
    authoritativeEventSets: [],
  };

  normalizeSummaries(snapshot.summaries, context);
  normalizeTimeseries(snapshot.timeseries, context);
  normalizeCompanionHrvRmssd(companionHrvRmssd, context);
  finalizeJunctionTemporalAuthoritativeSets(context);
  assertJunctionTimeseriesOutputBounds({
    eventCount: events.length,
    evidencePartCount: evidenceParts.length,
  });

  return makeNormalizedDeviceBatch({
    provider: "junction",
    accountId,
    importedAt,
    events,
    samples: samples.length > 0 ? samples : undefined,
    evidenceParts,
    authoritativeEventSets: context.authoritativeEventSets.length > 0
      ? context.authoritativeEventSets
      : undefined,
    provenance: stripUndefined({
      schema: "junction.snapshot.v1",
      normalizerVersion: "junction-normalizer.v1",
      windowStart,
      windowEnd,
      timeseriesWindowKind: snapshot.timeseriesWindowKind,
      connections: connections.length,
      summaryResources: listAllowedResourceKeys(snapshot.summaries, SUMMARY_RESOURCE_ALLOWLIST),
      timeseriesResources: listAllowedResourceKeys(snapshot.timeseries, TIMESERIES_RESOURCE_ALLOWLIST),
      companionHrvRmssdObservations: companionHrvRmssd ? 1 : 0,
    }),
  });
}

/**
 * Derives provider cutover coverage only from the canonical events returned by
 * the committed vault import. This deliberately does not replay raw Junction
 * normalization: the stored event owns the canonical provider day or interval.
 * Daily coverage becomes final only when a provider pull performed after its
 * local day closed accepts that day. Inline payloads can advance the fence but
 * cannot finalize it. Interval coverage remains anchored to its accepted end.
 */
export function classifyJunctionSummaryNormalizationEvidence(
  snapshot: Pick<
    JunctionSnapshotInput,
    "connections" | "importedAt" | "summaries" | "windowEnd" | "windowStart"
  >,
  evidenceWindow?: JunctionSummaryNormalizationEvidenceWindow,
): readonly JunctionSummaryNormalizationEvidence[] {
  const evidenceRange = evidenceWindow
    ? {
        endMs: Date.parse(evidenceWindow.windowEnd),
        startMs: Date.parse(evidenceWindow.windowStart),
      }
    : null;
  if (
    evidenceRange
    && (
      !Number.isFinite(evidenceRange.startMs)
      || !Number.isFinite(evidenceRange.endMs)
      || evidenceRange.startMs >= evidenceRange.endMs
    )
  ) {
    return [];
  }

  const evidenceByKey = new Map<string, JunctionSummaryNormalizationEvidence>();

  for (const [resource, payload] of allowedResourceEntries(
    snapshot.summaries,
    SUMMARY_RESOURCE_ALLOWLIST,
  )) {
    const normalized = normalizeJunctionSnapshot({
      connections: snapshot.connections,
      importedAt: snapshot.importedAt,
      summaries: { [resource]: payload },
      windowEnd: snapshot.windowEnd,
      windowStart: snapshot.windowStart,
    });

    for (const event of normalized.events ?? []) {
      if (
        evidenceRange
        && !isJunctionSummaryEvidenceEventInRange(event, evidenceRange)
      ) {
        continue;
      }
      const sourceProviderSlug = normalizeJunctionSourceProviderSlug(
        event.dataOrigin?.sourceProviderSlug,
      );
      if (!sourceProviderSlug) {
        continue;
      }

      const summaryResource = resource as JunctionSummaryResource;
      const key = `${summaryResource}\u0000${sourceProviderSlug}`;
      evidenceByKey.set(key, {
        resource: summaryResource,
        sourceProviderSlug,
      });
    }
  }

  return [...evidenceByKey.values()].sort((left, right) =>
    left.resource.localeCompare(right.resource)
    || left.sourceProviderSlug.localeCompare(right.sourceProviderSlug)
  );
}

export function identifyJunctionBloodPressureProviderRecords(
  snapshot: Pick<
    JunctionSnapshotInput,
    "connections" | "importedAt" | "timeseries" | "windowEnd" | "windowStart"
  >,
): JunctionBloodPressureProviderRecordIdentityEvidence {
  const connections = asArray(snapshot.connections).flatMap((connection) => {
    const normalized = asPlainObject(connection);
    return normalized ? [normalized] : [];
  });
  const context: NormalizationContext = {
    importedAt: normalizeTimestamp(snapshot.importedAt),
    windowStart: normalizeTimestamp(snapshot.windowStart),
    windowEnd: normalizeTimestamp(snapshot.windowEnd),
    connectionsByKey: buildConnectionsByKey(connections),
    evidenceParts: [],
    events: [],
    samples: [],
    temporalFeatureCurrentFacetsByResource: new Map(),
    temporalFeatureObservationCountsByDay: new Map(),
    authoritativeEventSets: [],
  };
  const repairStableExternalRefResourceIds: Array<string | null> = [];

  for (const [resource, payload] of allowedResourceEntries(
    snapshot.timeseries,
    TIMESERIES_RESOURCE_ALLOWLIST,
  )) {
    if (resource !== JUNCTION_BLOOD_PRESSURE_RESOURCE) {
      continue;
    }

    const resourceSlug = slugify(resource, "timeseries");
    const baseArtifactRole = `junction-timeseries-reading-${resourceSlug}`;
    for (const [index, { entry, originFallback }] of timeseriesResourceEntries(payload).entries()) {
      const resourceContext = buildResourceContext({
        entry,
        originFallback,
        resource,
        resourceSlug,
        identityKind: "timeseries",
        index,
        fallbackArtifactRole: baseArtifactRole,
        context,
      });
      repairStableExternalRefResourceIds.push(
        resourceContext
          ? buildJunctionBloodPressureRepairStableExternalRefResourceId(
              entry,
              resourceContext,
            )
          : null,
      );
    }
  }

  return {
    providerRecordCount: repairStableExternalRefResourceIds.length,
    repairStableExternalRefResourceIds,
  };
}

/** Count provider rows accepted by the canonical daily-aggregate parser. */
export function countAcceptedJunctionDailyTimeseriesProviderRecords(
  snapshot: Pick<
    JunctionSnapshotInput,
    "connections" | "importedAt" | "timeseries" | "windowEnd" | "windowStart"
  >,
): number {
  const connections = asArray(snapshot.connections).flatMap((connection) => {
    const normalized = asPlainObject(connection);
    return normalized ? [normalized] : [];
  });
  const context: NormalizationContext = {
    importedAt: normalizeTimestamp(snapshot.importedAt),
    windowStart: normalizeTimestamp(snapshot.windowStart),
    windowEnd: normalizeTimestamp(snapshot.windowEnd),
    connectionsByKey: buildConnectionsByKey(connections),
    evidenceParts: [],
    events: [],
    samples: [],
    temporalFeatureCurrentFacetsByResource: new Map(),
    temporalFeatureObservationCountsByDay: new Map(),
    authoritativeEventSets: [],
  };

  let acceptedProviderRecordCount = 0;
  for (const [resource, payload] of allowedResourceEntries(
    snapshot.timeseries,
    TIMESERIES_RESOURCE_ALLOWLIST,
  )) {
    const descriptor = JUNCTION_DAILY_TIMESERIES_DESCRIPTORS.get(resource);
    if (!descriptor) {
      continue;
    }
    acceptedProviderRecordCount += buildJunctionDailyTimeseriesAggregates({
      context,
      normalizeValue: descriptor.normalizeValue,
      payload,
      requireExplicitTimestamp: descriptor.requireExplicitTimestamp === true,
      resource,
      resourceSlug: slugify(resource, "timeseries"),
      valuePaths: descriptor.valuePaths,
    }).reduce((count, aggregate) => count + aggregate.sampleCount, 0);
  }

  return acceptedProviderRecordCount;
}

function isJunctionSummaryEvidenceEventInRange(
  event: Pick<DeviceEventPayload, "dayKey" | "occurredAt">,
  evidenceRange: { endMs: number; startMs: number },
): boolean {
  const occurredAtMs = Date.parse(event.occurredAt);
  if (
    Number.isFinite(occurredAtMs)
    && occurredAtMs >= evidenceRange.startMs
    && occurredAtMs < evidenceRange.endMs
  ) {
    return true;
  }

  // Daily summaries and overnight sessions can canonically occur at or after
  // the UTC window end while still belonging to its final calendar day. The
  // importer-owned dayKey is the stable ownership signal for that case; a
  // connection-day record has the next dayKey and remains outside the window.
  if (typeof event.dayKey !== "string" || !isDateOnlyJunctionTimestamp(event.dayKey)) {
    return false;
  }
  const dayStartMs = Date.parse(`${event.dayKey}T00:00:00.000Z`);
  return Number.isFinite(dayStartMs)
    && dayStartMs >= evidenceRange.startMs
    && dayStartMs < evidenceRange.endMs;
}

function normalizeCompanionHrvRmssd(
  entry: JunctionCompanionHrvRmssdSnapshotEntry | undefined,
  context: NormalizationContext,
): void {
  if (!entry) {
    return;
  }

  const { admissionId, observation } = entry;
  const occurredAt = `${observation.nightDate}T12:00:00.000Z`;
  const contentVersion = `${observation.methodVersion}:${admissionId}`;
  const identity = createHash("sha256")
    .update(admissionId)
    .digest("hex")
    .slice(0, 16);
  const evidenceRole = `companion-hrv-rmssd:${identity}`;

  pushEvidencePart(
    context.evidenceParts,
    createEvidencePart(
      evidenceRole,
      `companion-hrv-rmssd-${identity}.json`,
      observation,
    ),
  );
  context.events.push({
    kind: "observation",
    occurredAt,
    dayKey: observation.nightDate,
    source: "device",
    title: "Estimated WHOOP BLE scheduled overnight PRV (RMSSD)",
    evidenceRoles: [evidenceRole],
    externalRef: makeProviderExternalRef(
      "whoop",
      "companion-overnight-hrv-rmssd",
      observation.nightDate,
      contentVersion,
      WHOOP_BLE_OVERNIGHT_PRV_RMSSD_METRIC,
    ),
    externalRefUpdatePolicy: "immutable",
    dataOrigin: {
      version: 1,
      aggregatorProvider: "murph-companion",
      sourceProviderSlug: "whoop",
      sourceType: "ble-pulse-interval",
      observedAtRaw: observation.nightDate,
      timestampSemantics: "floating",
      originConfidence: "medium",
      normalizerVersion: "companion-overnight-hrv-rmssd-normalizer.v1",
    },
    fields: {
      metric: WHOOP_BLE_OVERNIGHT_PRV_RMSSD_METRIC,
      observationGrain: "summary",
      value: observation.rmssdMs,
      unit: "ms",
    },
  });
}

export function canNormalizeJunctionSleepCycleRecordToCompactStages(
  record: Record<string, unknown>,
  sourceProviderSlug: string,
): boolean {
  const entries = resourceEntries(record, "sleep_cycle");
  return entries.length > 0 && entries.every(({ entry }) => {
    if (!hasSleepCycleCompactParentIdentity(entry, sourceProviderSlug)) {
      return false;
    }

    const coverageWindow = resolveSleepStageCoverageWindow(entry, sourceProviderSlug);
    return coverageWindow
      ? sleepStageCoverageIntervalsCoverWindow(
        collectSleepStageCoverageIntervals(entry, sourceProviderSlug),
        coverageWindow,
      )
      : false;
  });
}

function normalizeSummaries(
  summaries: Record<string, unknown> | undefined,
  context: NormalizationContext,
): void {
  const summaryEntries = allowedResourceEntries(summaries, SUMMARY_RESOURCE_ALLOWLIST);
  const sleepSummaryMetricOwners = collectJunctionSleepSummaryMetricOwners(summaryEntries, context);

  for (const [resource, payload] of summaryEntries) {
    const preparedMenstrualCycle = resource === "menstrual_cycle"
      ? prepareJunctionMenstrualCycleSummary(payload, context.connectionsByKey)
      : undefined;
    const entries = preparedMenstrualCycle ? [] : resourceEntries(payload, resource);
    const resourceSlug = slugify(resource, "summary");
    const evidencePartRole = `junction-summary-${resourceSlug}`;
    const fallbackIdentityDisambiguators = resource === "meal"
      ? buildJunctionMealFallbackIdentityDisambiguators({
          context,
          entries,
          fallbackArtifactRole: evidencePartRole,
          resource,
          resourceSlug,
        })
      : new Map<number, string>();
    if (resource !== "activity") {
      pushEvidencePart(
        context.evidenceParts,
        createEvidencePart(
          evidencePartRole,
          `${evidencePartRole}.json`,
          preparedMenstrualCycle?.evidence
            ?? buildRawResourcePayload(resource, payload, context.connectionsByKey),
        ),
      );
    }

    if (preparedMenstrualCycle) {
      preparedMenstrualCycle.cycles.forEach((cycle, index) => {
        const resourceContext = buildResourceContext({
          entry: cycle.entry,
          originFallback: cycle.originFallback,
          resource,
          resourceSlug,
          identityKind: "summary",
          index,
          fallbackArtifactRole: evidencePartRole,
          context,
        });
        if (!resourceContext) {
          return;
        }

        const firstEventIndex = context.events.length;
        pushMenstrualCycleSummary(cycle, resourceContext, context);
        pushJunctionAuthoritativeSummaryEventSet(
          cycle.entry,
          resourceContext,
          context,
          context.events.slice(firstEventIndex),
        );
      });
      continue;
    }

    // One part per activity record identity; repeats of one identity share it.
    const activityRecordsByRole = new Map<string, PlainObject[]>();
    const unattributedActivityRecords: PlainObject[] = [];
    const resolvedEntries = entries.flatMap(({ entry, originFallback }, index): JunctionResolvedResourceEntry[] => {
      const resourceContext = buildResourceContext({
        entry,
        originFallback,
        resource,
        resourceSlug,
        identityKind: "summary",
        index,
        fallbackArtifactRole: evidencePartRole,
        fallbackIdentityDisambiguator: fallbackIdentityDisambiguators.get(index),
        context,
      });

      if (!resourceContext) {
        if (resource === "activity") {
          unattributedActivityRecords.push(withoutCollectionWrappers(entry));
        }
        return [];
      }

      if (resource === "activity") {
        const timestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
        const role = `${evidencePartRole}:${buildStableSummaryResourceId(resourceContext, entry, timestamp)}`;
        resourceContext.evidenceRoles = [role];
        const record = buildRawActivitySummaryRecord(entry, resourceContext);
        const records = activityRecordsByRole.get(role) ?? [];
        if (!records.some((existing) => isDeepStrictEqual(existing, record))) {
          records.push(record);
        }
        activityRecordsByRole.set(role, records);
      }

      return [{ entry, resourceContext }];
    });
    for (const [role, records] of activityRecordsByRole) {
      pushEvidencePart(
        context.evidenceParts,
        createEvidencePart(role, `${role}.json`, records.length === 1 ? records[0] : records),
      );
    }
    if (unattributedActivityRecords.length > 0) {
      // Records without source attribution produce no events; keep their raw evidence.
      pushEvidencePart(
        context.evidenceParts,
        createEvidencePart(
          evidencePartRole,
          `${evidencePartRole}.json`,
          buildRawResourcePayload(resource, unattributedActivityRecords, context.connectionsByKey),
        ),
      );
    }

    if (resource === "sleep_cycle") {
      pushSleepCycleEntries(resolvedEntries, context, sleepSummaryMetricOwners);
      continue;
    }

    resolvedEntries.forEach(({ entry, resourceContext }) => {
      const firstEventIndex = context.events.length;
      switch (resource) {
        case "activity":
          pushObservationMetrics(entry, resourceContext, context, ACTIVITY_METRICS);
          break;
        case "body":
          pushObservationMetrics(entry, resourceContext, context, BODY_METRICS);
          break;
        case "sleep":
          pushSleepSummary(entry, resourceContext, context);
          break;
        case "workouts":
          pushWorkoutSummary(entry, resourceContext, context);
          break;
        case "meal":
          pushMealSummary(entry, resourceContext, context);
          break;
        case "profile":
          pushProfileSummary(entry, resourceContext, context);
          break;
        case "electrocardiogram":
          pushElectrocardiogramSummary(entry, resourceContext, context);
          break;
      }
      pushJunctionAuthoritativeSummaryEventSet(
        entry,
        resourceContext,
        context,
        context.events.slice(firstEventIndex),
      );
    });
  }
}

function collectJunctionSleepSummaryMetricOwners(
  summaryEntries: readonly [string, unknown][],
  context: NormalizationContext,
): JunctionSleepSummaryStageMetricOwner[] {
  const sleepEntry = summaryEntries.find(([resource]) => resource === "sleep");
  if (!sleepEntry) {
    return [];
  }

  const [resource, payload] = sleepEntry;
  const resourceSlug = slugify(resource, "summary");
  const evidencePartRole = `junction-summary-${resourceSlug}`;
  const owners: JunctionSleepSummaryStageMetricOwner[] = [];

  resourceEntries(payload, resource).forEach(({ entry, originFallback }, index) => {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource,
      resourceSlug,
      identityKind: "summary",
      index,
      fallbackArtifactRole: evidencePartRole,
      context,
    });
    if (!resourceContext) {
      return;
    }

    const startAt = resolveSafeTimestamp(
      firstValueFromPaths(entry, JUNCTION_SLEEP_START_TIMESTAMP_PATHS),
      resourceContext.sourceProviderSlug,
    );
    const endAt = resolveSafeTimestamp(
      firstValueFromPaths(entry, JUNCTION_SLEEP_END_TIMESTAMP_PATHS),
      resourceContext.sourceProviderSlug,
    );
    if (!startAt || !endAt) {
      return;
    }
    const durationMinutes = resolveSleepSummaryDurationMinutes(entry, startAt, endAt);
    const zeroedSummary = isZeroedAppleHealthKitSleepSummary(entry, resourceContext, durationMinutes);

    for (const metric of SLEEP_SUMMARY_OWNER_METRICS) {
      if (zeroedSummary && SLEEP_ZEROED_SUMMARY_SUPPRESSED_METRIC_NAMES.has(metric.metric)) {
        continue;
      }
      if (!resolveMetricDescriptorValue(entry, metric)) {
        continue;
      }

      owners.push(stripUndefined({
        endAt,
        metric: metric.metric,
        sleepId: firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS),
        sourceInstanceId: resourceContext.origin.sourceInstanceId ?? undefined,
        sourceProviderSlug: resourceContext.sourceProviderSlug,
        sourceType: resourceContext.origin.sourceType,
        startAt,
      }));
    }
  });

  return owners;
}

function buildJunctionMealFallbackIdentityDisambiguators(input: {
  context: NormalizationContext;
  entries: readonly JunctionResourceEntry[];
  fallbackArtifactRole: string;
  resource: string;
  resourceSlug: string;
}): ReadonlyMap<number, string> {
  const fallbackRecords: Array<{ index: number; key: string }> = [];

  input.entries.forEach(({ entry, originFallback }, index) => {
    if (firstStringFromPaths(entry, JUNCTION_MEAL_STABLE_ID_PATHS)) {
      return;
    }

    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource: input.resource,
      resourceSlug: input.resourceSlug,
      identityKind: "summary",
      index,
      fallbackArtifactRole: input.fallbackArtifactRole,
      context: input.context,
    });
    if (!resourceContext) {
      return;
    }

    const resolvedTimestamp = resolveJunctionMealTimestamp(
      entry,
      input.context,
      resourceContext.sourceProviderSlug,
    );
    if (!resolvedTimestamp) {
      return;
    }

    fallbackRecords.push({
      index,
      key: JSON.stringify(buildJunctionMealFallbackIdentityParts(
        resourceContext,
        entry,
        resolvedTimestamp.timestamp,
        { includeDisambiguator: false },
      )),
    });
  });

  const countsByKey = new Map<string, number>();
  for (const record of fallbackRecords) {
    countsByKey.set(record.key, (countsByKey.get(record.key) ?? 0) + 1);
  }

  const nextOrdinalByKey = new Map<string, number>();
  const disambiguators = new Map<number, string>();
  for (const record of fallbackRecords) {
    if ((countsByKey.get(record.key) ?? 0) <= 1) {
      continue;
    }

    const ordinal = (nextOrdinalByKey.get(record.key) ?? 0) + 1;
    nextOrdinalByKey.set(record.key, ordinal);
    disambiguators.set(record.index, `duplicate-${ordinal}`);
  }

  return disambiguators;
}

interface JunctionDailyTimeseriesObservationDescriptor {
  metric: string;
  statistic: "coefficient_of_variation" | "max" | "mean" | "min" | "standard_deviation" | "sum";
  title: string;
  unit?: string;
}

interface JunctionDailyTimeseriesDescriptor {
  normalizeValue: (value: unknown, entry: PlainObject) => number | undefined;
  observations: readonly JunctionDailyTimeseriesObservationDescriptor[];
  requireExplicitTimestamp?: boolean;
  retainSumValue?: boolean;
  unit: string;
  valuePaths: readonly string[];
}

interface JunctionFeatureTimeseriesObservationDescriptor {
  metric: string;
  statistic: "mean" | "min" | "max" | "sum";
  title: string;
}

interface JunctionFeatureTimeseriesDescriptor {
  normalizeValue: (value: unknown, entry: PlainObject) => number | undefined;
  observations: readonly JunctionFeatureTimeseriesObservationDescriptor[];
  unit: string;
  valuePaths: readonly string[];
}

// Every daily-aggregate timeseries resource must appear here. `steps` and
// `distance` use the scheduler's complete UTC-day owner; the other daily
// resources keep their established bounded mapping. Paired/sparse and
// feature-shaped resources use dedicated handlers below. Raw evidence stays
// one compact ~430 B `junction.timeseries_daily_aggregate.v1` artifact per
// day per resource (~160 KB/member-year/resource) no matter how dense the
// provider stream is: glucose CGM streams (288 samples/day, ~10-15 MB/yr raw) reduce
// to the same one artifact per day. Resource classifications and payload
// field names are verified against docs.junction.com
// (wearables/providers/resources; api-reference/data/timeseries/*): hrv,
// respiratory_rate, blood_oxygen, glucose, and stress_level are discrete
// timeseries; vo2_max, body_temperature(_delta), basal_body_temperature,
// caffeine, water, mindfulness_minutes, heart_rate_recovery_one_minute,
// sleep_breathing_disturbance, and afib_burden are interval timeseries.
const JUNCTION_DAILY_TIMESERIES_DESCRIPTOR_ENTRIES: readonly (readonly [
  JunctionTimeseriesResource,
  JunctionDailyTimeseriesDescriptor,
])[] = [
  ["steps", {
    normalizeValue: normalizeStepCount,
    observations: [
      { metric: "daily-steps", statistic: "sum", title: "Junction steps" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "count",
    valuePaths: JUNCTION_STEPS_VALUE_PATHS,
  }],
  ["distance", {
    normalizeValue: normalizeDistanceKilometers,
    observations: [
      { metric: "distance-km", statistic: "sum", title: "Junction distance" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "km",
    valuePaths: JUNCTION_DISTANCE_VALUE_PATHS,
  }],
  ["blood_oxygen", {
    normalizeValue: normalizeBloodOxygenPercent,
    observations: [
      { metric: "spo2", statistic: "mean", title: "Junction blood oxygen average" },
      { metric: "lowest-spo2", statistic: "min", title: "Junction blood oxygen minimum" },
    ],
    unit: "%",
    valuePaths: JUNCTION_BLOOD_OXYGEN_VALUE_PATHS,
  }],
  ["stress_level", {
    normalizeValue: normalizeStressLevelScore,
    observations: [
      { metric: "stress-level", statistic: "mean", title: "Junction stress level average" },
    ],
    unit: "score",
    valuePaths: JUNCTION_STRESS_LEVEL_VALUE_PATHS,
  }],
  ["hrv", {
    normalizeValue: normalizeHrvMilliseconds,
    observations: [
      { metric: "hrv", statistic: "mean", title: "Junction HRV average" },
    ],
    unit: "ms",
    valuePaths: JUNCTION_HRV_VALUE_PATHS,
  }],
  ["respiratory_rate", {
    normalizeValue: normalizeRespiratoryRateBreathsPerMinute,
    observations: [
      { metric: "respiratory-rate", statistic: "mean", title: "Junction respiratory rate average" },
    ],
    unit: "breaths_per_minute",
    valuePaths: JUNCTION_RESPIRATORY_RATE_VALUE_PATHS,
  }],
  ["vo2_max", {
    normalizeValue: normalizeVo2Max,
    observations: [
      { metric: "estimated-vo2-max", statistic: "mean", title: "Junction estimated VO2 max" },
    ],
    unit: "ml/kg/min",
    valuePaths: JUNCTION_VO2_MAX_VALUE_PATHS,
  }],
  ["body_temperature_delta", {
    normalizeValue: normalizeBodyTemperatureDeltaCelsius,
    observations: [
      { metric: "temperature-deviation", statistic: "mean", title: "Junction body temperature deviation" },
    ],
    unit: "celsius",
    valuePaths: JUNCTION_BODY_TEMPERATURE_DELTA_VALUE_PATHS,
  }],
  ["body_temperature", {
    normalizeValue: normalizeBodyTemperatureCelsius,
    observations: [
      { metric: "temperature", statistic: "mean", title: "Junction body temperature average" },
    ],
    unit: "celsius",
    valuePaths: JUNCTION_BODY_TEMPERATURE_VALUE_PATHS,
  }],
  ["basal_body_temperature", {
    normalizeValue: normalizeBodyTemperatureCelsius,
    observations: [
      { metric: "basal-body-temperature", statistic: "mean", title: "Junction basal body temperature average" },
    ],
    unit: "celsius",
    valuePaths: JUNCTION_BASAL_BODY_TEMPERATURE_VALUE_PATHS,
  }],
  ["caffeine", {
    normalizeValue: normalizeCaffeineMilligrams,
    observations: [
      { metric: "caffeine", statistic: "sum", title: "Junction caffeine intake" },
    ],
    unit: "mg",
    valuePaths: JUNCTION_CAFFEINE_VALUE_PATHS,
  }],
  ["water", {
    normalizeValue: normalizeWaterMilliliters,
    observations: [
      { metric: "water", statistic: "sum", title: "Junction water intake" },
    ],
    unit: "ml",
    valuePaths: JUNCTION_WATER_VALUE_PATHS,
  }],
  ["mindfulness_minutes", {
    normalizeValue: normalizeMindfulnessMinutesValue,
    observations: [
      { metric: "mindfulness-minutes", statistic: "sum", title: "Junction mindful minutes" },
    ],
    unit: "minutes",
    valuePaths: JUNCTION_MINDFULNESS_MINUTES_VALUE_PATHS,
  }],
  ["heart_rate_recovery_one_minute", {
    normalizeValue: normalizeHeartRateRecoveryBeats,
    observations: [
      { metric: "heart-rate-recovery-one-minute", statistic: "mean", title: "Junction heart rate recovery (1 min) average" },
    ],
    unit: "bpm",
    valuePaths: JUNCTION_HEART_RATE_RECOVERY_VALUE_PATHS,
  }],
  ["sleep_breathing_disturbance", {
    normalizeValue: normalizeSleepBreathingDisturbanceValue,
    observations: [
      { metric: "sleep-breathing-disturbance", statistic: "mean", title: "Junction sleep breathing disturbances" },
    ],
    unit: "count",
    valuePaths: JUNCTION_SLEEP_BREATHING_DISTURBANCE_VALUE_PATHS,
  }],
  // Apple computes AFib burden roughly weekly; the daily-aggregate seam still
  // bounds it to at most one artifact per day with data.
  ["afib_burden", {
    normalizeValue: normalizeAfibBurdenPercent,
    observations: [
      { metric: "afib-burden", statistic: "mean", title: "Junction AFib burden" },
    ],
    unit: "%",
    valuePaths: JUNCTION_AFIB_BURDEN_VALUE_PATHS,
  }],
  ["glucose", {
    normalizeValue: normalizeGlucoseMilligramsPerDeciliter,
    observations: [
      { metric: "glucose", statistic: "mean", title: "Junction glucose average" },
      { metric: "lowest-glucose", statistic: "min", title: "Junction glucose minimum" },
      { metric: "highest-glucose", statistic: "max", title: "Junction glucose maximum" },
      { metric: "glucose-standard-deviation", statistic: "standard_deviation", title: "Junction glucose standard deviation" },
      { metric: "glucose-coefficient-of-variation", statistic: "coefficient_of_variation", title: "Junction glucose coefficient of variation", unit: "%" },
    ],
    unit: "mg/dL",
    valuePaths: JUNCTION_GLUCOSE_VALUE_PATHS,
  }],
  ["calories_basal", {
    normalizeValue: normalizeBasalCaloriesKilocalories,
    observations: [
      { metric: "basal-calories", statistic: "sum", title: "Junction basal calories" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "kcal",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["daylight_exposure", {
    normalizeValue: normalizeDaylightExposureMinutes,
    observations: [
      { metric: "daylight-exposure-minutes", statistic: "sum", title: "Junction daylight exposure" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "minutes",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["floors_climbed", {
    normalizeValue: normalizeFloorsClimbedCount,
    observations: [
      { metric: "floors-climbed", statistic: "sum", title: "Junction floors climbed" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "count",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["stand_duration", {
    normalizeValue: normalizeStandDurationMinutes,
    observations: [
      { metric: "stand-duration-minutes", statistic: "sum", title: "Junction stand duration" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "minutes",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["stand_hour", {
    normalizeValue: normalizeStandHourCount,
    observations: [
      { metric: "stand-hours", statistic: "sum", title: "Junction stand hours" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "count",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["wheelchair_push", {
    normalizeValue: normalizeWheelchairPushCount,
    observations: [
      { metric: "wheelchair-push-count", statistic: "sum", title: "Junction wheelchair pushes" },
    ],
    requireExplicitTimestamp: true,
    retainSumValue: true,
    unit: "count",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
];

const JUNCTION_DAILY_TIMESERIES_DESCRIPTORS: ReadonlyMap<string, JunctionDailyTimeseriesDescriptor> =
  new Map(JUNCTION_DAILY_TIMESERIES_DESCRIPTOR_ENTRIES);

const JUNCTION_FEATURE_TIMESERIES_DESCRIPTOR_ENTRIES: readonly (readonly [
  JunctionTimeseriesResource,
  JunctionFeatureTimeseriesDescriptor,
])[] = [
  ["calories_active", {
    normalizeValue: normalizeActiveCaloriesKilocalories,
    observations: [
      { metric: "active-calories", statistic: "sum", title: "Junction active calories" },
    ],
    unit: "kcal",
    valuePaths: JUNCTION_ACTIVE_CALORIES_VALUE_PATHS,
  }],
  ["heartrate", {
    normalizeValue: normalizeHeartRateBpm,
    observations: [
      { metric: "average-heart-rate", statistic: "mean", title: "Junction heart rate average" },
      { metric: "lowest-heart-rate", statistic: "min", title: "Junction heart rate minimum" },
      { metric: "max-heart-rate", statistic: "max", title: "Junction heart rate maximum" },
    ],
    unit: "bpm",
    valuePaths: JUNCTION_HEARTRATE_VALUE_PATHS,
  }],
  ["handwashing", {
    normalizeValue: normalizeHandwashingCount,
    observations: [
      { metric: "handwashing-count", statistic: "sum", title: "Junction handwashing" },
    ],
    unit: "count",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["uv_exposure", {
    normalizeValue: normalizeUvExposureIndex,
    observations: [
      { metric: "uv-exposure-index", statistic: "mean", title: "Junction UV exposure" },
    ],
    unit: "index",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["workout_distance", {
    normalizeValue: normalizeDistanceKilometers,
    observations: [
      { metric: "workout-distance-km", statistic: "sum", title: "Junction workout distance" },
    ],
    unit: "km",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["workout_duration", {
    normalizeValue: normalizeWorkoutDurationMinutes,
    observations: [
      { metric: "workout-minutes", statistic: "sum", title: "Junction workout duration" },
    ],
    unit: "minutes",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
  ["workout_swimming_stroke", {
    normalizeValue: normalizeWorkoutSwimmingStrokeCount,
    observations: [
      { metric: "swimming-stroke-count", statistic: "sum", title: "Junction swimming strokes" },
    ],
    unit: "count",
    valuePaths: JUNCTION_GENERIC_TIMESERIES_VALUE_PATHS,
  }],
];

const JUNCTION_FEATURE_TIMESERIES_DESCRIPTORS: ReadonlyMap<string, JunctionFeatureTimeseriesDescriptor> =
  new Map(JUNCTION_FEATURE_TIMESERIES_DESCRIPTOR_ENTRIES);

// Junction's blood-pressure timeseries pairs `systolic`/`diastolic` per
// reading (docs.junction.com/api-reference/data/timeseries/blood-pressure),
// so it cannot reduce through the single-value daily-aggregate descriptors.
// Readings are sparse (10s-100s per member-year): each one lands as a paired
// `measurement` event plus one compact per-reading evidence part.
const JUNCTION_BLOOD_PRESSURE_RESOURCE = "blood_pressure";
const JUNCTION_NOTE_RESOURCE = "note";
const JUNCTION_WEIGHT_RESOURCE = "weight";
const JUNCTION_INSTANT_BODY_TIMESERIES_RESOURCES = new Set([
  "fat",
]);
const JUNCTION_INTERVAL_BODY_TIMESERIES_RESOURCES = new Set([
  "body_mass_index",
  "lean_body_mass",
  "waist_circumference",
]);
const JUNCTION_CANONICAL_BODY_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):?(\d{2}))$/iu;

type JunctionSparseTimeseriesKind = "alert" | "insulin" | "observation";

interface JunctionSparseTimeseriesDescriptor {
  readonly canonicalUnit: string;
  readonly kind: JunctionSparseTimeseriesKind;
  readonly maximum: number;
  readonly metric?: string;
  readonly minimum: number;
  readonly requireInteger?: boolean;
  readonly title: string;
  readonly upstreamUnit: string;
}

interface JunctionSparseTimeseriesRecord {
  readonly alertType?: string;
  readonly bolusPurpose?: string;
  readonly deliveryForm?: string;
  readonly deliveryMode?: string;
  readonly endAt?: string;
  readonly insulinType?: string;
  readonly observedAtRaw: string;
  readonly providerRowId?: string;
  readonly startAt?: string;
  readonly unit: string;
  readonly upstreamUnit: string;
  readonly value: number;
}

const JUNCTION_SPARSE_TIMESERIES_DESCRIPTORS: ReadonlyMap<string, JunctionSparseTimeseriesDescriptor> =
  new Map([
    ["body_mass_index", { canonicalUnit: "kg_m2", kind: "observation", maximum: 100, metric: "bmi", minimum: 5, title: "Junction BMI", upstreamUnit: "index" }],
    ["carbohydrates", { canonicalUnit: "g", kind: "observation", maximum: 2_000, metric: "carbohydrates", minimum: 0, title: "Junction carbohydrates", upstreamUnit: "g" }],
    ["fat", { canonicalUnit: "%", kind: "observation", maximum: 100, metric: "body-fat-percentage", minimum: 0, title: "Junction body fat", upstreamUnit: "%" }],
    ["forced_expiratory_volume_1", { canonicalUnit: "L", kind: "observation", maximum: 15, metric: "forced-expiratory-volume-1", minimum: 0.05, title: "Junction FEV1", upstreamUnit: "L" }],
    ["forced_vital_capacity", { canonicalUnit: "L", kind: "observation", maximum: 20, metric: "forced-vital-capacity", minimum: 0.05, title: "Junction forced vital capacity", upstreamUnit: "L" }],
    ["heart_rate_alert", { canonicalUnit: "count", kind: "alert", maximum: 10_000, metric: "heart-rate-alert", minimum: 1, requireInteger: true, title: "Junction heart-rate alert", upstreamUnit: "count" }],
    ["inhaler_usage", { canonicalUnit: "count", kind: "observation", maximum: 1_000, metric: "inhaler-usage", minimum: 1, requireInteger: true, title: "Junction inhaler usage", upstreamUnit: "count" }],
    ["insulin_injection", { canonicalUnit: "unit", kind: "insulin", maximum: 1_000, minimum: 0.01, title: "Junction insulin injection", upstreamUnit: "unit" }],
    ["lean_body_mass", { canonicalUnit: "kg", kind: "observation", maximum: 500, metric: "lean-body-mass", minimum: 1, title: "Junction lean body mass", upstreamUnit: "kg" }],
    ["peak_expiratory_flow_rate", { canonicalUnit: "L/min", kind: "observation", maximum: 2_000, metric: "peak-expiratory-flow-rate", minimum: 1, title: "Junction peak expiratory flow rate", upstreamUnit: "L/min" }],
    ["sleep_apnea_alert", { canonicalUnit: "count", kind: "alert", maximum: 10_000, metric: "sleep-apnea-alert", minimum: 1, requireInteger: true, title: "Junction sleep-apnea alert", upstreamUnit: "count" }],
    ["waist_circumference", { canonicalUnit: "cm", kind: "observation", maximum: 300, metric: "waist-circumference", minimum: 20, title: "Junction waist circumference", upstreamUnit: "cm" }],
    ["fall", { canonicalUnit: "count", kind: "alert", maximum: 1_000, metric: "fall-count", minimum: 1, requireInteger: true, title: "Junction fall", upstreamUnit: "count" }],
  ] satisfies readonly (readonly [string, JunctionSparseTimeseriesDescriptor])[]);

const JUNCTION_HEART_ALERT_TYPES = new Set([
  "high",
  "high_heart_rate",
  "high_heart_rate_alert",
  "irregular_rhythm",
  "low",
  "low_heart_rate",
  "low_heart_rate_alert",
]);

// Derived from the contracts-owned storage policy so admitting a new name
// cannot silently make the raw-snapshot sanitizer retain an unsupported shape.
const COMPACT_TIMESERIES_RESOURCE_ALLOWLIST: ReadonlySet<string> = new Set(
  JUNCTION_TIMESERIES_RESOURCE_POLICIES.map((policy) => policy.resource),
);

function normalizeTimeseries(
  timeseries: Record<string, unknown> | undefined,
  context: NormalizationContext,
): void {
  const resources = allowedResourceEntries(timeseries, TIMESERIES_RESOURCE_ALLOWLIST)
    .sort(([left], [right]) => left.localeCompare(right));
  for (const [resource, payload] of resources) {
    if (resource === JUNCTION_NOTE_RESOURCE) {
      pushJunctionNoteTags(payload, resource, slugify(resource, "timeseries"), context);
      continue;
    }

    if (resource === "electrocardiogram_voltage" || resource === "workout_stream") {
      pushJunctionBoundedTimeseriesFeatures(payload, resource, context);
      continue;
    }

    if (resource === JUNCTION_BLOOD_PRESSURE_RESOURCE) {
      pushJunctionBloodPressureReadings(payload, resource, slugify(resource, "timeseries"), context);
      continue;
    }

    if (resource === JUNCTION_WEIGHT_RESOURCE) {
      pushJunctionWeightReadings(payload, resource, slugify(resource, "timeseries"), context);
      continue;
    }

    const sparseDescriptor = JUNCTION_SPARSE_TIMESERIES_DESCRIPTORS.get(resource);
    if (sparseDescriptor) {
      pushJunctionSparseTimeseriesRecords(
        payload,
        resource,
        slugify(resource, "timeseries"),
        context,
        sparseDescriptor,
      );
      continue;
    }

    const dailyDescriptor = JUNCTION_DAILY_TIMESERIES_DESCRIPTORS.get(resource);
    if (dailyDescriptor) {
      let selectedSparseRecords: ReadonlyMap<string, JunctionSparseIntervalReading> | undefined;
      if (isJunctionSparseIntervalResource(resource)) {
        assertJunctionSparseCalendarRepairRowsValid({
          context,
          descriptor: dailyDescriptor,
          payload,
          resource,
          resourceSlug: slugify(resource, "timeseries"),
        });
        selectedSparseRecords = pushJunctionSparseIntervalReadings(
          payload,
          resource,
          slugify(resource, "timeseries"),
          context,
          dailyDescriptor,
        );
      }
      if (
        !isJunctionSparseIntervalResource(resource)
        || context.timeseriesWindowKind !== "precise"
      ) {
        pushJunctionDailyTimeseriesObservations(
          payload,
          resource,
          slugify(resource, "timeseries"),
          context,
          dailyDescriptor,
          selectedSparseRecords,
        );
      }
      continue;
    }

    const featureDescriptor = JUNCTION_FEATURE_TIMESERIES_DESCRIPTORS.get(resource);
    if (featureDescriptor) {
      pushJunctionFeatureTimeseriesObservations(
        payload,
        resource,
        slugify(resource, "timeseries"),
        context,
        featureDescriptor,
      );
    }
  }
}

/** Select only after the provider has collected the adjacent UTC days completely.
 * Keep malformed intervals for the strict repair validator; never turn them
 * into an authoritative empty day by filtering them out here. */
export function selectJunctionSparseCalendarDayRecords(
  records: readonly unknown[],
  input: { dayKey: string; sourceProviderSlug: string; defaultTimeZone?: string },
): unknown[] {
  return records.filter((record) => {
    const entry = asPlainObject(record);
    if (!entry) return true;
    // The SDK decodes endpoints as Dates before snapshot sanitization. Resolve
    // them here too so valid adjacent rows cannot bypass day selection.
    const startRaw = firstJunctionCalendarSelectionTimestamp(entry, JUNCTION_INTERVAL_START_TIMESTAMP_PATHS);
    const startAt = resolveSafeTimestamp(startRaw);
    const endRaw = firstJunctionCalendarSelectionTimestamp(entry, JUNCTION_INTERVAL_END_TIMESTAMP_PATHS);
    const endAt = resolveSafeTimestamp(endRaw);
    if (!startRaw || !startAt || !endAt || Date.parse(endAt) < Date.parse(startAt)) return true;
    const timestamp = resolveJunctionSparseIntervalTimestamp(entry, startRaw, {}, input.sourceProviderSlug);
    const { dayKey } = resolveJunctionTimeseriesAggregateDay(entry, timestamp, startAt, input.defaultTimeZone);
    // Only a neighboring calendar day is covered by the collected envelope.
    // Contradictory distant calendar metadata must still fail strict validation.
    const calendarShift = dayKey ? Math.abs(Date.parse(dayKey) - Date.parse(startAt.slice(0, 10))) : Number.NaN;
    return !dayKey || calendarShift > 86_400_000 || dayKey === input.dayKey;
  });
}

function firstJunctionCalendarSelectionTimestamp(entry: PlainObject, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const value = readPath(entry, path);
    const raw = value instanceof Date ? normalizeTimestamp(value) : stringId(value);
    if (raw) return raw;
  }
  return undefined;
}

function assertJunctionSparseCalendarRepairRowsValid(input: {
  context: NormalizationContext;
  descriptor: JunctionDailyTimeseriesDescriptor;
  payload: unknown;
  resource: JunctionSparseIntervalResource;
  resourceSlug: string;
}): void {
  const expectation = input.context.strictSparseCalendarRepair;
  if (!expectation || expectation.resource !== input.resource) {
    return;
  }

  const entries = timeseriesResourceEntries(input.payload);
  assertJunctionTimeseriesResponseBound(input.resource, entries.length);
  if (
    entries.length === 1
    && entries[0]?.entry.authoritativeEmptyCalendarSet === true
  ) {
    return;
  }

  const skippedValues = new Map<string, {
    reason: string;
    sourceProvider?: string;
    sourceTypeKind: string;
    unitKind?: string;
    valueRange?: string;
    count: number;
  }>();
  for (const [index, { entry, originFallback }] of entries.entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource: input.resource,
      resourceSlug: input.resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: `junction-timeseries-reading-${input.resourceSlug}`,
      context: input.context,
    });
    const providerRawValue = firstValueFromPaths(entry, input.descriptor.valuePaths);
    const providerValue = finiteNumber(providerRawValue);
    const valueDiagnostic = junctionSparseIntervalValueDiagnostic(
      entry, input.descriptor, providerRawValue, providerValue,
    );
    const startRaw = firstStringFromPaths(entry, JUNCTION_INTERVAL_START_TIMESTAMP_PATHS);
    const endRaw = firstStringFromPaths(entry, JUNCTION_INTERVAL_END_TIMESTAMP_PATHS);
    const startAt = resolveSafeTimestamp(startRaw);
    const endAt = resolveSafeTimestamp(endRaw);
    const timestamp = resourceContext && startRaw
      ? resolveJunctionSparseIntervalTimestamp(
          entry,
          startRaw,
          input.context,
          resourceContext.sourceProviderSlug,
        )
      : null;
    const calendarDay = timestamp && startAt
      ? resolveJunctionTimeseriesAggregateDay(
          entry,
          timestamp,
          startAt,
          input.context.defaultTimeZone,
        )
      : { dayKey: undefined, basis: "missing" as const };
    const { dayKey } = calendarDay;
    const reason = junctionSparseCalendarRowFailureReason({
      resourceContext, startRaw, endRaw, startAt, endAt, dayKey, expectation,
      valueReason: valueDiagnostic.reason,
    });
    if (reason?.startsWith("sparse_interval.value_")) {
      // The ordinary sparse reader already omits values it cannot normalize.
      // Count those omissions here so a single bad value cannot retain a whole
      // calendar job indefinitely or disappear without an operational trace.
      const sourceType = resourceContext?.origin.sourceType;
      const sourceTypeKind = sourceType === "app" || sourceType === "watch" || sourceType === "ring"
        ? sourceType : "other";
      const diagnostic = {
        reason,
        sourceProvider: normalizeKnownJunctionSourceProviderSlug(resourceContext?.sourceProviderSlug),
        sourceTypeKind,
        unitKind: valueDiagnostic.unitKind,
        valueRange: valueDiagnostic.valueRange,
      };
      const key = JSON.stringify(diagnostic);
      const previous = skippedValues.get(key);
      skippedValues.set(key, { ...diagnostic, count: (previous?.count ?? 0) + 1 });
      continue;
    }
    if (reason) {
      throw junctionCalendarRefreshNormalizationError(
        reason,
        {
          ...valueDiagnostic,
          rowOrdinal: index + 1,
          recordExpanded: Boolean(originFallback),
          sourceProvider: normalizeKnownJunctionSourceProviderSlug(
            resourceContext?.sourceProviderSlug,
          ),
          timestampKind: classifyJunctionNormalizationTimestampKind(startRaw),
          timestampSemantics: timestamp?.timestampSemantics,
          ...junctionCalendarDayDiagnostic(reason, calendarDay, startRaw, startAt, expectation.dayKey),
        },
      );
    }
  }
  for (const diagnostic of skippedValues.values()) {
    console.warn("Junction sparse calendar values skipped after validation.", diagnostic);
  }
}

function junctionSparseCalendarRowFailureReason(input: {
  resourceContext: ResourceContext | null;
  startRaw?: string;
  endRaw?: string;
  startAt?: string;
  endAt?: string;
  dayKey?: string;
  expectation: JunctionSparseCalendarRepairExpectation;
  valueReason?: JunctionCalendarRefreshNormalizationFailureReason;
}): JunctionCalendarRefreshNormalizationFailureReason | undefined {
  const { resourceContext, startRaw, endRaw, startAt, endAt, dayKey, expectation, valueReason } = input;
  // Establish source and day authority before allowing the sparse reader to
  // skip a bad value. Report only the first failed predicate.
  return resourceContext === null ? "sparse_interval.source_context_missing"
    : startRaw === undefined ? "sparse_interval.start_missing"
    : endRaw === undefined ? "sparse_interval.end_missing"
    : startAt === undefined ? "sparse_interval.start_invalid"
    : endAt === undefined ? "sparse_interval.end_invalid"
    : Date.parse(endAt) < Date.parse(startAt) ? "sparse_interval.end_before_start"
    : dayKey !== expectation.dayKey ? "sparse_interval.day_mismatch"
    : resourceContext.sourceProviderSlug !== expectation.sourceProviderSlug ? "sparse_interval.provider_mismatch"
    : expectation.sourceType != null && resourceContext.origin.sourceType !== expectation.sourceType
      ? "sparse_interval.source_type_mismatch"
    : expectation.sourceInstanceId != null && resourceContext.origin.sourceInstanceId !== expectation.sourceInstanceId
      ? "sparse_interval.source_instance_mismatch"
    : valueReason;
}

function junctionSparseIntervalValueDiagnostic(
  entry: PlainObject,
  descriptor: JunctionDailyTimeseriesDescriptor,
  rawValue: unknown,
  numeric: number | undefined,
): Partial<Pick<JunctionCalendarRefreshNormalizationDiagnostic, "reason" | "valueKind" | "valueRange" | "unitKind">> {
  const value = descriptor.normalizeValue(numeric, entry);
  if (numeric !== undefined && value !== undefined) return {};
  const unit = firstValueFromPaths(entry, ["unit", "units", "valueUnit", "value_unit"]);
  const normalizedUnit = typeof unit === "string" ? unit.trim().toLowerCase() : "";
  return {
    reason: rawValue == null ? "sparse_interval.value_missing"
      : typeof rawValue === "number" && !Number.isFinite(rawValue) ? "sparse_interval.value_not_finite"
        : numeric === undefined ? "sparse_interval.value_non_numeric" : "sparse_interval.value_out_of_range",
    valueKind: rawValue == null ? "missing"
      : typeof rawValue === "number" && !Number.isFinite(rawValue) ? "non_finite"
        : numeric === undefined ? "non_numeric"
          : typeof rawValue === "string" ? "numeric_string" : "number",
    // All three sparse interval validators accept 0..max. Reuse them to bucket
    // rejected values without duplicating their bounds or changing admission.
    valueRange: numeric === undefined ? undefined
      : numeric < 0 ? "below_range"
        : descriptor.normalizeValue(numeric / 10, entry) !== undefined ? "above_range_up_to_10x"
          : descriptor.normalizeValue(numeric / 1000, entry) !== undefined ? "above_range_10x_to_1000x"
            : "above_range_over_1000x",
    unitKind: unit == null ? "missing"
      : (["g", "mg", "ml", "l", "min", "s"] as const).find((known) => known === normalizedUnit) ?? "other",
  };
}

export type JunctionCalendarRefreshNormalizationFailureReason =
  | "daily.timestamp_or_day_unresolved"
  | "daily.value_missing"
  | "daily.value_non_numeric"
  | "daily.value_out_of_range"
  | "source_context.unresolved"
  | "source_day.outside_authorized_day"
  | "sparse_interval.row_incomplete"
  | "sparse_interval.source_context_missing"
  | "sparse_interval.value_missing"
  | "sparse_interval.value_non_numeric"
  | "sparse_interval.value_not_finite"
  | "sparse_interval.value_out_of_range"
  | "sparse_interval.start_missing"
  | "sparse_interval.end_missing"
  | "sparse_interval.start_invalid"
  | "sparse_interval.end_invalid"
  | "sparse_interval.end_before_start"
  | "sparse_interval.day_mismatch"
  | "sparse_interval.provider_mismatch"
  | "sparse_interval.source_type_mismatch"
  | "sparse_interval.source_instance_mismatch"
  | "temporal.local_time_ambiguous_or_nonexistent"
  | "temporal.timestamp_invalid"
  | "temporal.timestamp_missing_or_non_string"
  | "temporal.timestamp_semantics_mismatch";

export type JunctionNormalizationTimestampKind =
  | "absolute"
  | "date_only"
  | "floating"
  | "invalid"
  | "missing";

export interface JunctionCalendarRefreshNormalizationDiagnostic {
  reason: JunctionCalendarRefreshNormalizationFailureReason;
  rowOrdinal?: number;
  recordExpanded?: boolean;
  sourceProvider?: string;
  timestampKind?: JunctionNormalizationTimestampKind;
  timestampSemantics?: TimestampSemantics;
  dayBasis?: "explicit_calendar" | "timestamp_calendar" | "source_offset" | "vault_timezone" | "utc" | "missing";
  utcDayRelation?: "before" | "equal" | "after" | "missing";
  resolvedDayRelation?: "before" | "equal" | "after" | "missing";
  valueKind?: "missing" | "non_numeric" | "non_finite" | "numeric_string" | "number";
  valueRange?: "negative" | "zero" | "fraction" | "percentage" | "above_percentage"
    | "below_range" | "above_range_up_to_10x" | "above_range_10x_to_1000x" | "above_range_over_1000x";
  unitKind?: "missing" | "percent" | "ratio" | "other" | "g" | "mg" | "ml" | "l" | "min" | "s";
}

export class JunctionSparseCalendarRepairNormalizationError extends Error {
  readonly code = "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION";
  readonly diagnostic: Readonly<JunctionCalendarRefreshNormalizationDiagnostic>;
  readonly retryable = true;

  constructor(diagnostic: JunctionCalendarRefreshNormalizationDiagnostic) {
    super("Junction calendar refresh contained a row that could not be applied completely.");
    this.name = "JunctionSparseCalendarRepairNormalizationError";
    this.diagnostic = diagnostic;
  }
}

function junctionCalendarRefreshNormalizationError(
  reason: JunctionCalendarRefreshNormalizationFailureReason,
  diagnostic: Omit<JunctionCalendarRefreshNormalizationDiagnostic, "reason">,
): JunctionSparseCalendarRepairNormalizationError {
  return new JunctionSparseCalendarRepairNormalizationError({ ...diagnostic, reason });
}

function pushJunctionBoundedTimeseriesFeatures(
  payload: unknown,
  resource: "electrocardiogram_voltage" | "workout_stream",
  context: NormalizationContext,
): void {
  const features = normalizeJunctionBoundedTimeseriesFeatures(resource, payload);
  const featureResourceSlug = slugify(resource, "timeseries");

  features.forEach((entry, index) => {
    const identity = buildJunctionBoundedFeatureIdentity(resource, entry);
    const evidenceRole = `junction-timeseries-feature-${featureResourceSlug}:${shortHash([
      resource,
      identity,
    ])}`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(evidenceRole, `${evidenceRole}.json`, entry),
        "timeseries_feature_aggregate",
      ),
    );

    const resourceContext = buildResourceContext({
      entry,
      resource,
      resourceSlug: featureResourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: evidenceRole,
      fallbackIdentityDisambiguator: identity,
      context,
    });
    if (!resourceContext) {
      return;
    }

    if (resource === "electrocardiogram_voltage") {
      pushElectrocardiogramSummary(entry, resourceContext, context);
    } else {
      pushJunctionWorkoutStreamFeature(entry, resourceContext, context);
    }
  });
}

function pushJunctionWorkoutStreamFeature(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
): void {
  const startRaw = firstValueFromPaths(entry, ["startAt"]);
  const occurredAt = resolveSafeTimestamp(startRaw, resourceContext.sourceProviderSlug);
  if (!occurredAt) {
    return;
  }

  const baseTimestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const workoutDayKey = firstStringFromPaths(entry, ["workoutDayKey"]);
  const timestamp = {
    ...baseTimestamp,
    occurredAt,
    dayKey: workoutDayKey,
    observedAtRaw: stringId(startRaw) ?? occurredAt,
  };
  const durationSeconds = firstNonNegativeNumberFromPaths(entry, ["durationSeconds"]);
  const distanceMeters = firstNonNegativeNumberFromPaths(entry, ["distanceMeters"]);
  const averageHeartRate = firstNonNegativeNumberFromPaths(entry, ["averageHeartRate"]);
  const maxHeartRate = firstNonNegativeNumberFromPaths(entry, ["maxHeartRate"]);
  const firstHalfAverageHeartRate = firstNonNegativeNumberFromPaths(
    entry,
    ["firstHalfAverageHeartRate"],
  );
  const secondHalfAverageHeartRate = firstNonNegativeNumberFromPaths(
    entry,
    ["secondHalfAverageHeartRate"],
  );
  const averageCadence = firstNonNegativeNumberFromPaths(entry, ["averageCadence"]);
  const maxCadence = firstNonNegativeNumberFromPaths(entry, ["maxCadence"]);
  const cadenceUnit = firstStringFromPaths(entry, ["cadenceUnit"]);
  const averagePower = firstNonNegativeNumberFromPaths(entry, ["averagePower"]);
  const maxPower = firstNonNegativeNumberFromPaths(entry, ["maxPower"]);
  const averageSpeed = firstNonNegativeNumberFromPaths(entry, ["averageSpeed"]);
  const maxSpeed = firstNonNegativeNumberFromPaths(entry, ["maxSpeed"]);
  const sport = firstStringFromPaths(entry, ["sport"]);
  const workoutTags = sport
    ? [`workout-sport-${trimSlugToLength(slugify(sport, "workout"), 60)}`]
    : undefined;
  const measurements = [
    ...(durationSeconds === undefined
      ? []
      : [{ metric: "workout-minutes", value: durationSeconds / 60, unit: "minutes" }]),
    ...(distanceMeters === undefined
      ? []
      : [{ metric: "workout-distance-km", value: distanceMeters / 1_000, unit: "km" }]),
    ...(averageHeartRate === undefined
      ? []
      : [{ metric: "average-heart-rate", value: averageHeartRate, unit: "bpm" }]),
    ...(maxHeartRate === undefined
      ? []
      : [{ metric: "max-heart-rate", value: maxHeartRate, unit: "bpm" }]),
    ...(firstHalfAverageHeartRate === undefined
      ? []
      : [{
          metric: "first-half-average-workout-heart-rate",
          value: firstHalfAverageHeartRate,
          unit: "bpm",
        }]),
    ...(secondHalfAverageHeartRate === undefined
      ? []
      : [{
          metric: "second-half-average-workout-heart-rate",
          value: secondHalfAverageHeartRate,
          unit: "bpm",
        }]),
    ...(averageCadence === undefined || !cadenceUnit
      ? []
      : [{ metric: "average-workout-cadence", value: averageCadence, unit: cadenceUnit }]),
    ...(maxCadence === undefined || !cadenceUnit
      ? []
      : [{ metric: "max-workout-cadence", value: maxCadence, unit: cadenceUnit }]),
    ...(averagePower === undefined
      ? []
      : [{ metric: "average-workout-power", value: averagePower, unit: "watt" }]),
    ...(maxPower === undefined
      ? []
      : [{ metric: "max-workout-power", value: maxPower, unit: "watt" }]),
    ...(averageSpeed === undefined
      ? []
      : [{ metric: "average-workout-speed", value: averageSpeed, unit: "mps" }]),
    ...(maxSpeed === undefined
      ? []
      : [{ metric: "max-workout-speed", value: maxSpeed, unit: "mps" }]),
  ];
  if (measurements.length === 0) {
    return;
  }

  const emittedEvents: DeviceEventPayload[] = [];
  emittedEvents.push(stripUndefined({
    kind: "measurement",
    occurredAt,
    recordedAt: timestamp.recordedAt,
    dayKey: timestamp.dayKey,
    source: "device",
    title: "Junction workout stream features",
    tags: workoutTags,
    evidenceRoles: resourceContext.evidenceRoles,
    externalRef: makeJunctionExternalRef(
      resourceContext,
      entry,
      timestamp,
      "workout-stream-feature",
    ),
    dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
    fields: { measurements },
  }));

  const splits = Array.isArray(entry.splits)
    ? entry.splits.flatMap((value) => {
        const split = asPlainObject(value);
        return split ? [split] : [];
      })
    : [];
  for (const split of splits) {
    const splitIndex = finiteNumber(split.index);
    const splitEndedAt = normalizeTimestamp(firstValueFromPaths(split, ["endedAt"]));
    const splitDistance = firstNonNegativeNumberFromPaths(split, ["distanceMeters"]);
    const splitDuration = firstNonNegativeNumberFromPaths(split, ["durationSeconds"]);
    if (
      splitIndex === undefined
      || !Number.isSafeInteger(splitIndex)
      || !splitEndedAt
      || splitDistance === undefined
      || splitDuration === undefined
    ) {
      continue;
    }
    const splitCadence = firstNonNegativeNumberFromPaths(split, ["averageCadence"]);
    const splitCadenceUnit = firstStringFromPaths(split, ["cadenceUnit"]);
    const splitHeartRate = firstNonNegativeNumberFromPaths(split, ["averageHeartRate"]);
    const splitPower = firstNonNegativeNumberFromPaths(split, ["averagePower"]);
    const splitMeasurements = [
      { metric: "workout-split-duration", value: splitDuration, unit: "seconds" },
      { metric: "workout-split-distance", value: splitDistance, unit: "meter" },
      ...(splitHeartRate === undefined
        ? []
        : [{ metric: "average-workout-split-heart-rate", value: splitHeartRate, unit: "bpm" }]),
      ...(splitCadence === undefined || !splitCadenceUnit
        ? []
        : [{
            metric: "average-workout-split-cadence",
            value: splitCadence,
            unit: splitCadenceUnit,
          }]),
      ...(splitPower === undefined
        ? []
        : [{ metric: "average-workout-split-power", value: splitPower, unit: "watt" }]),
    ];
    emittedEvents.push(stripUndefined({
      kind: "measurement",
      occurredAt: splitEndedAt,
      recordedAt: timestamp.recordedAt,
      dayKey: timestamp.dayKey,
      source: "device",
      title: `Junction workout split ${splitIndex}`,
      tags: workoutTags,
      evidenceRoles: resourceContext.evidenceRoles,
      externalRef: makeJunctionExternalRef(
        resourceContext,
        entry,
        timestamp,
        `workout-stream-split-${splitIndex}`,
      ),
      dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
      fields: { measurements: splitMeasurements },
    }));
  }

  context.events.push(...emittedEvents);
  const version = junctionExternalRefVersion(resourceContext, entry);
  const identity = emittedEvents[0]?.externalRef;
  if (version && identity) {
    context.authoritativeEventSets.push({
      system: identity.system,
      resourceType: identity.resourceType,
      resourceId: identity.resourceId,
      version,
      facetPrefixes: ["workout-stream-feature", "workout-stream-split"],
      currentFacets: emittedEvents.flatMap((event) =>
        event.externalRef?.facet ? [event.externalRef.facet] : []
      ),
    });
  }
}

function normalizeJunctionBoundedTimeseriesFeatures(
  resource: "electrocardiogram_voltage" | "workout_stream",
  payload: unknown,
): PlainObject[] {
  const records = timeseriesResourceEntries(payload).map(({ entry }) => entry);
  return resolveJunctionBoundedFeatureRecords(resource, records);
}

function pushJunctionSparseTimeseriesRecords(
  payload: unknown,
  resource: string,
  resourceSlug: string,
  context: NormalizationContext,
  descriptor: JunctionSparseTimeseriesDescriptor,
): void {
  const baseArtifactRole = `junction-timeseries-reading-${resourceSlug}`;
  const candidates: Array<{
    dayKey: string;
    entry: PlainObject;
    identityHash: string;
    occurredAt: string;
    record: JunctionSparseTimeseriesRecord;
    resourceContext: ResourceContext;
    semanticContentKey: string;
    timeZone?: string;
    timestamp: ReturnType<typeof resolveRecordTimestamp>;
  }> = [];

  for (const [index, { entry, originFallback }] of timeseriesResourceEntries(payload).entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource,
      resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: baseArtifactRole,
      context,
    });
    if (!resourceContext) {
      continue;
    }

    const parsedRecord = parseJunctionSparseTimeseriesRecord(entry, resource, descriptor);
    if (!parsedRecord) {
      continue;
    }

    const resolvedTimestamp = resolveJunctionSparseTimeseriesTimestamp({
      context,
      entry,
      record: parsedRecord,
      resource,
      sourceProviderSlug: resourceContext.sourceProviderSlug,
    });
    if (!resolvedTimestamp) {
      continue;
    }
    const { dayKey, occurredAt, record, timeZone, timestamp } = resolvedTimestamp;

    candidates.push({
      dayKey,
      entry,
      identityHash: buildJunctionSparseTimeseriesIdentityHash({
        record: parsedRecord,
        resource,
        resourceContext,
        resourceSlug,
      }),
      occurredAt,
      record,
      resourceContext,
      semanticContentKey: buildJunctionSparseTimeseriesSemanticContentKey({
        dayKey,
        entry,
        occurredAt,
        record,
        resource,
        resourceContext,
        resourceSlug,
        timestamp,
      }),
      timeZone,
      timestamp,
    });
  }

  const semanticContentKeysByProviderIdentity = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (
      !candidate.record.providerRowId
      && !isJunctionBodyTimeseriesResource(resource)
    ) {
      continue;
    }

    const contentKeys = semanticContentKeysByProviderIdentity.get(candidate.identityHash)
      ?? new Set<string>();
    contentKeys.add(candidate.semanticContentKey);
    semanticContentKeysByProviderIdentity.set(candidate.identityHash, contentKeys);
  }
  const conflictingProviderIdentityHashes = new Set(
    [...semanticContentKeysByProviderIdentity.entries()]
      .filter(([, contentKeys]) => contentKeys.size > 1)
      .map(([identityHash]) => identityHash),
  );
  const seenRecordIdentityHashes = new Set<string>();
  const uniqueCandidates = candidates.filter((candidate) => {
    if (
      conflictingProviderIdentityHashes.has(candidate.identityHash)
      || seenRecordIdentityHashes.has(candidate.identityHash)
    ) {
      return false;
    }
    seenRecordIdentityHashes.add(candidate.identityHash);
    return true;
  });
  const maximumRecords = resolveJunctionTimeseriesResourcePolicy(resource)
    ?.maxCanonicalRecordsPerWindow;
  const retainedCandidates = maximumRecords === undefined
    ? uniqueCandidates
    : [...uniqueCandidates]
        .sort((left, right) =>
          left.occurredAt.localeCompare(right.occurredAt)
          || left.identityHash.localeCompare(right.identityHash)
          || left.semanticContentKey.localeCompare(right.semanticContentKey)
        )
        .slice(0, maximumRecords);

  if (maximumRecords !== undefined && uniqueCandidates.length > maximumRecords) {
    const role = `${baseArtifactRole}:bounded-overflow`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          {
            schema: "junction.sparse_timeseries_overflow.v1",
            provider: "junction",
            resource,
            validatedRecordCount: uniqueCandidates.length,
            retainedRecordCount: retainedCandidates.length,
            droppedRecordCount: uniqueCandidates.length - retainedCandidates.length,
            status: "bounded_overflow",
          },
        ),
        "timeseries_reading",
      ),
    );
  }

  for (const candidate of retainedCandidates) {
    const {
      dayKey,
      entry,
      identityHash,
      occurredAt,
      record,
      resourceContext,
      timeZone,
      timestamp,
    } = candidate;
    const usesFloatingFallbackTimeZone = isJunctionSparseFloatingFallbackTimeZone({
      entry,
      resource,
      timestamp,
    });
    const role = `${baseArtifactRole}:${dayKey}:${identityHash}`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          stripUndefined({
            schema: "junction.sparse_timeseries_record.v1",
            provider: "junction",
            resource,
            dayKey,
            sourceProviderSlug: resourceContext.sourceProviderSlug,
            sourceType: resourceContext.origin.sourceType,
            sourceInstanceId: resourceContext.origin.sourceInstanceId,
            observedAtRaw: record.observedAtRaw,
            occurredAt: usesFloatingFallbackTimeZone ? undefined : occurredAt,
            recordedAt: timestamp.recordedAt,
            startAt: usesFloatingFallbackTimeZone ? undefined : record.startAt,
            endAt: usesFloatingFallbackTimeZone ? undefined : record.endAt,
            startAtRaw: usesFloatingFallbackTimeZone ? stringId(entry.start) : undefined,
            endAtRaw: usesFloatingFallbackTimeZone ? stringId(entry.end) : undefined,
            value: record.value,
            unit: record.unit,
            upstreamUnit: record.upstreamUnit,
            alertType: record.alertType,
            bolusPurpose: record.bolusPurpose,
            deliveryForm: record.deliveryForm,
            deliveryMode: record.deliveryMode,
            insulinType: record.insulinType,
          }),
        ),
        "timeseries_reading",
      ),
    );

    const externalRef = makeProviderExternalRef(
      "junction",
      resourceContext.externalRefResourceType,
      `${resourceSlug}-${identityHash}`,
      undefined,
      descriptor.metric ?? resourceSlug,
    );
    const dataOrigin = buildDataOrigin(
      entry,
      resourceContext,
      withTimestampOverride(timestamp, {
        occurredAt,
        dayKey,
        observedAtRaw: record.observedAtRaw,
      }),
      {
        normalizerVersion: usesFloatingFallbackTimeZone
          ? JUNCTION_SPARSE_FLOATING_FALLBACK_NORMALIZER_VERSION
          : "junction-sparse-timeseries.v1",
      },
    );

    if (descriptor.kind === "insulin") {
      const insulinTags = [
        record.bolusPurpose,
        record.deliveryForm,
        record.deliveryMode,
        record.insulinType,
      ].flatMap((value) => value ? [slugify(value, "insulin")] : []);
      context.events.push(stripUndefined({
        kind: "intervention_session",
        occurredAt,
        recordedAt: timestamp.recordedAt,
        dayKey,
        timeZone,
        source: "device",
        title: descriptor.title,
        tags: insulinTags.length > 0 ? [...new Set(insulinTags)] : undefined,
        evidenceRoles: [role],
        externalRef,
        dataOrigin,
        fields: {
          interventionType: "insulin-injection",
          sessionStatus: "completed",
          fields: stripUndefined({
            "dose-amount": record.value,
            "dose-unit": record.unit,
            "start-at": record.startAt,
            "end-at": record.endAt,
            "bolus-purpose": record.bolusPurpose,
            "delivery-form": record.deliveryForm,
            "delivery-mode": record.deliveryMode,
            "insulin-type": record.insulinType,
          }),
        },
      }));
      continue;
    }

    if (!descriptor.metric) {
      continue;
    }
    const alertTag = record.alertType
      ? slugify(`${resource}-${record.alertType}`, "alert")
      : undefined;
    context.events.push(stripUndefined({
      kind: "observation",
      occurredAt,
      recordedAt: timestamp.recordedAt,
      dayKey,
      timeZone,
      source: "device",
      title: descriptor.title,
      tags: alertTag ? [alertTag] : undefined,
      evidenceRoles: [role],
      externalRef,
      dataOrigin,
      fields: {
        metric: descriptor.metric,
        observationGrain: "sample",
        value: record.value,
        unit: descriptor.canonicalUnit,
      },
    }));
  }
}

function resolveJunctionSparseTimeseriesTimestamp(input: {
  context: NormalizationContext;
  entry: PlainObject;
  record: JunctionSparseTimeseriesRecord;
  resource: string;
  sourceProviderSlug: string;
}): {
  dayKey: string;
  occurredAt: string;
  record: JunctionSparseTimeseriesRecord;
  timeZone?: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
} | null {
  const timestamp = resolveRecordTimestamp(
    { ...input.entry, observedAtRaw: input.record.observedAtRaw },
    input.context,
    input.sourceProviderSlug,
  );
  const metabolicInterval = input.resource === "carbohydrates"
    || input.resource === "insulin_injection";
  const startRaw = metabolicInterval ? stringId(input.entry.start) : undefined;
  const endRaw = metabolicInterval ? stringId(input.entry.end) : undefined;
  const startIsFloating = startRaw
    ? isJunctionSourceLocalFloatingTimestamp(startRaw, input.sourceProviderSlug)
    : false;
  const endIsFloating = endRaw
    ? isJunctionSourceLocalFloatingTimestamp(endRaw, input.sourceProviderSlug)
    : false;

  if (metabolicInterval && (startIsFloating || endIsFloating)) {
    if (startIsFloating !== endIsFloating) {
      return null;
    }
    const explicitTimeZone = normalizeIanaTimeZone(
      firstStringFromPaths(input.entry, ["timeZone", "timezone", "time_zone"]),
    );
    const timeZone = resolveJunctionFloatingTimestampTimeZone(
      input.entry,
      input.context.defaultTimeZone,
    );
    const usesFallbackTimeZone = explicitTimeZone === null;
    const floatingStart = startRaw && startIsFloating && timeZone
      ? resolveFloatingIsoTimestampInTimeZone(startRaw, timeZone)
      : null;
    const floatingEnd = endRaw && endIsFloating && timeZone
      ? resolveFloatingIsoTimestampInTimeZone(endRaw, timeZone)
      : null;
    const startAt = startIsFloating
      ? usesFallbackTimeZone
        ? normalizeTimestamp(startRaw)
        : floatingStart?.timestamp
      : resolveSafeTimestamp(startRaw, input.sourceProviderSlug);
    const endAt = endIsFloating
      ? usesFallbackTimeZone
        ? normalizeTimestamp(endRaw)
        : floatingEnd?.timestamp
      : resolveSafeTimestamp(endRaw, input.sourceProviderSlug);
    if (!startAt || !endAt || Date.parse(endAt) < Date.parse(startAt)) {
      return null;
    }
    const dayKey = usesFallbackTimeZone
      ? extractIsoDatePrefix(startRaw)
      : floatingStart?.dayKey ?? resolveJunctionTimeseriesAggregateDayKey(
          input.entry,
          timestamp,
          startAt,
          input.context.defaultTimeZone,
        );
    if (!dayKey) {
      return null;
    }
    return stripUndefined({
      dayKey,
      occurredAt: startAt,
      record: { ...input.record, startAt, endAt },
      timeZone,
      timestamp: withTimestampOverride(timestamp, {
        occurredAt: startAt,
        dayKey,
        observedAtRaw: startRaw,
      }),
    });
  }

  const occurredAt = timestamp.occurredAt ?? timestamp.recordedAt;
  const dayKey = resolveJunctionTimeseriesAggregateDayKey(
    input.entry,
    timestamp,
    occurredAt,
    input.context.defaultTimeZone,
  );
  if (!occurredAt || !dayKey) {
    return null;
  }
  return stripUndefined({
    dayKey,
    occurredAt,
    record: input.record,
    timeZone: firstStringFromPaths(input.entry, ["timeZone", "timezone", "time_zone"]),
    timestamp,
  });
}

function isJunctionSparseFloatingFallbackTimeZone(input: {
  entry: PlainObject;
  resource: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
}): boolean {
  return (input.resource === "carbohydrates" || input.resource === "insulin_injection")
    && input.timestamp.timestampSemantics === "floating"
    && normalizeIanaTimeZone(
      firstStringFromPaths(input.entry, ["timeZone", "timezone", "time_zone"]),
    ) === null;
}

function parseJunctionSparseTimeseriesRecord(
  entry: PlainObject,
  resource: string,
  descriptor: JunctionSparseTimeseriesDescriptor,
): JunctionSparseTimeseriesRecord | null {
  const value = finiteNumber(entry.value);
  const unit = stringId(entry.unit);
  if (
    value === undefined
    || unit !== descriptor.upstreamUnit
    || value < descriptor.minimum
    || value > descriptor.maximum
    || (descriptor.requireInteger === true && !Number.isSafeInteger(value))
  ) {
    return null;
  }

  const timestampRaw = stringId(entry.timestamp);
  const startRaw = stringId(entry.start);
  const endRaw = stringId(entry.end);
  const instantBodyResource = JUNCTION_INSTANT_BODY_TIMESERIES_RESOURCES.has(resource);
  const intervalBodyResource = JUNCTION_INTERVAL_BODY_TIMESERIES_RESOURCES.has(resource);
  if (instantBodyResource) {
    const timestamp = normalizeJunctionCanonicalBodyTimestamp(timestampRaw);
    if (!timestampRaw || !timestamp) {
      return null;
    }
    return buildJunctionSparseTimeseriesRecord({
      descriptor,
      entry,
      observedAtRaw: timestampRaw,
      resource,
      value,
    });
  }
  if (intervalBodyResource) {
    const startAt = normalizeJunctionCanonicalBodyTimestamp(startRaw);
    const endAt = normalizeJunctionCanonicalBodyTimestamp(endRaw);
    if (
      !startRaw
      || !endRaw
      || !startAt
      || !endAt
      || Date.parse(endAt) <= Date.parse(startAt)
    ) {
      return null;
    }
    return buildJunctionSparseTimeseriesRecord({
      descriptor,
      endAt,
      entry,
      observedAtRaw: startRaw,
      resource,
      startAt,
      value,
    });
  }
  const requiresTimestamp = resource !== "carbohydrates"
    && resource !== "heart_rate_alert"
    && resource !== "insulin_injection";
  if ((requiresTimestamp && !timestampRaw) || !startRaw || !endRaw) {
    return null;
  }

  const timestamp = timestampRaw ? normalizeTimestamp(timestampRaw) : undefined;
  const startAt = normalizeTimestamp(startRaw);
  const endAt = normalizeTimestamp(endRaw);
  if (
    (timestampRaw && !timestamp)
    || !startAt
    || !endAt
    || Date.parse(endAt) < Date.parse(startAt)
  ) {
    return null;
  }

  return buildJunctionSparseTimeseriesRecord({
    descriptor,
    endAt,
    entry,
    observedAtRaw: timestampRaw ?? startRaw,
    resource,
    startAt,
    value,
  });
}

export function normalizeJunctionCanonicalBodyTimestamp(value: unknown): string | undefined {
  const normalized = stringId(value);
  const match = normalized
    ? JUNCTION_CANONICAL_BODY_TIMESTAMP_PATTERN.exec(normalized)
    : null;
  if (!match) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = Number(match[7] ?? 0);
  const offsetMinute = Number(match[8] ?? 0);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    [month - 1] ?? 0;
  if (
    day < 1
    || day > daysInMonth
    || hour > 23
    || minute > 59
    || second > 59
    || offsetHour > 23
    || offsetMinute > 59
  ) {
    return undefined;
  }
  return normalizeTimestamp(normalized);
}

function isJunctionBodyTimeseriesResource(resource: string): boolean {
  return JUNCTION_INSTANT_BODY_TIMESERIES_RESOURCES.has(resource)
    || JUNCTION_INTERVAL_BODY_TIMESERIES_RESOURCES.has(resource);
}

function buildJunctionSparseTimeseriesRecord(input: {
  descriptor: JunctionSparseTimeseriesDescriptor;
  endAt?: string;
  entry: PlainObject;
  observedAtRaw: string;
  resource: string;
  startAt?: string;
  value: number;
}): JunctionSparseTimeseriesRecord | null {
  const { descriptor, endAt, entry, observedAtRaw, resource, startAt, value } = input;

  const alertType = descriptor.kind === "alert" && resource === "heart_rate_alert"
    ? normalizeJunctionSemanticToken(entry.type)
    : undefined;
  if (resource === "heart_rate_alert" && (!alertType || !JUNCTION_HEART_ALERT_TYPES.has(alertType))) {
    return null;
  }

  return stripUndefined({
    alertType,
    bolusPurpose: descriptor.kind === "insulin"
      ? normalizeJunctionSemanticToken(entry.bolus_purpose ?? entry.bolusPurpose)
      : undefined,
    deliveryForm: descriptor.kind === "insulin"
      ? normalizeJunctionSemanticToken(entry.delivery_form ?? entry.deliveryForm)
      : undefined,
    deliveryMode: descriptor.kind === "insulin"
      ? normalizeJunctionSemanticToken(entry.delivery_mode ?? entry.deliveryMode)
      : undefined,
    insulinType: descriptor.kind === "insulin"
      ? normalizeJunctionSemanticToken(entry.type)
      : undefined,
    endAt,
    observedAtRaw,
    providerRowId: trimOptionalToLength(
      firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS),
      200,
    ),
    startAt,
    unit: descriptor.canonicalUnit,
    upstreamUnit: descriptor.upstreamUnit,
    value,
  });
}

function normalizeJunctionSemanticToken(value: unknown): string | undefined {
  const normalized = stringId(value)
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 80)
    .replace(/_+$/u, "");
  return normalized || undefined;
}

function buildJunctionSparseTimeseriesIdentityHash(input: {
  record: JunctionSparseTimeseriesRecord;
  resource: string;
  resourceContext: ResourceContext;
  resourceSlug: string;
}): string {
  if (input.record.providerRowId) {
    return shortHash([
      input.resourceSlug,
      input.resourceContext.sourceProviderSlug,
      input.resourceContext.origin.sourceType ?? "",
      input.resourceContext.origin.sourceInstanceId ?? "",
      input.record.providerRowId,
    ]);
  }

  return buildJunctionSparseTimeseriesSemanticIdentityHash(input);
}

function buildJunctionSparseTimeseriesSemanticIdentityHash(input: {
  record: JunctionSparseTimeseriesRecord;
  resource: string;
  resourceContext: ResourceContext;
  resourceSlug: string;
}): string {
  return shortHash(junctionSparseTimeseriesSemanticIdentityParts(input));
}

function junctionSparseTimeseriesSemanticIdentityParts(input: {
  record: JunctionSparseTimeseriesRecord;
  resource: string;
  resourceContext: ResourceContext;
  resourceSlug: string;
}): readonly unknown[] {
  const stableIdentity = [
    input.resourceSlug,
    input.resourceContext.sourceProviderSlug,
    input.resourceContext.origin.sourceType ?? "",
    input.resourceContext.origin.sourceInstanceId ?? "",
    input.record.providerRowId ?? "",
    isJunctionBodyTimeseriesResource(input.resource)
      ? normalizeTimestamp(input.record.observedAtRaw) ?? input.record.observedAtRaw
      : input.record.observedAtRaw,
  ];
  return isJunctionBodyTimeseriesResource(input.resource)
    ? stableIdentity
    : [
        ...stableIdentity,
        input.record.startAt ?? "",
        input.record.endAt ?? "",
        input.record.value,
        input.record.unit,
        input.record.upstreamUnit,
        input.record.alertType ?? "",
        input.record.bolusPurpose ?? "",
        input.record.deliveryForm ?? "",
        input.record.deliveryMode ?? "",
        input.record.insulinType ?? "",
      ];
}

function buildJunctionSparseTimeseriesSemanticContentKey(input: {
  dayKey: string;
  entry: PlainObject;
  occurredAt: string;
  record: JunctionSparseTimeseriesRecord;
  resource: string;
  resourceContext: ResourceContext;
  resourceSlug: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
}): string {
  return JSON.stringify([
    ...junctionSparseTimeseriesSemanticIdentityParts(input),
    ...(isJunctionBodyTimeseriesResource(input.resource)
      ? [
          input.record.startAt ?? "",
          input.record.endAt ?? "",
          input.record.value,
          input.record.unit,
          input.record.upstreamUnit,
        ]
      : []),
    input.occurredAt,
    input.timestamp.recordedAt ?? "",
    input.dayKey,
    input.timestamp.timestampSemantics ?? "",
    readJunctionTimeZoneOffsetMinutes(input.entry) ?? "",
    input.resourceContext.origin.originConfidence ?? "",
  ]);
}

function pushJunctionNoteTags(
  payload: unknown,
  resource: string,
  resourceSlug: string,
  context: NormalizationContext,
): void {
  const baseArtifactRole = `junction-timeseries-reading-${resourceSlug}`;
  type JunctionNoteSpine = {
    entry: PlainObject;
    resourceContext: ResourceContext;
    resourceId: string;
    tags: Set<string>;
    timestamp: ReturnType<typeof resolveRecordTimestamp>;
  };
  const noteSpines = new Map<string, JunctionNoteSpine>();

  for (const [index, { entry, originFallback }] of timeseriesResourceEntries(payload).entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource,
      resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: baseArtifactRole,
      context,
    });
    if (!resourceContext) continue;

    // A missing tag field is still a free-text-only provider note and stays
    // canonical-no-op. An explicit empty tag set is retained so a later replay
    // can clear the tag state on an existing neutral note spine.
    if (!Object.hasOwn(entry, "tags")) continue;
    const tags = normalizeJunctionNoteTags(entry.tags);
    const start = firstStringFromPaths(entry, ["start", "startAt", "start_at"]);
    const baseTimestamp = resolveRecordTimestamp(
      start ? { ...entry, observedAtRaw: start } : entry,
      context,
      resourceContext.sourceProviderSlug,
    );
    const timestamp = withTimestampOverride(baseTimestamp, {
      dayKey: baseTimestamp.dayKey ?? extractIsoDatePrefix(start) ?? undefined,
    });
    if (!timestamp.occurredAt || !timestamp.dayKey) continue;

    const stableId = firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);
    const resourceId = buildJunctionNoteResourceId(resourceContext, stableId, timestamp);
    const spineKey = `${resourceContext.externalRefResourceType}:${resourceId}`;
    const existing = noteSpines.get(spineKey);
    if (existing) {
      if (stableId) {
        // Duplicate rows with an explicit provider identity describe one note.
        // Keep the final row's current tag state rather than unioning revisions.
        existing.entry = entry;
        existing.resourceContext = resourceContext;
        existing.tags = new Set(tags);
        existing.timestamp = timestamp;
      } else {
        // Without an upstream id, source + timestamp is the narrowest stable
        // spine available. Preserve every same-time tag while allowing a later
        // replay to revise or clear that timestamp's aggregate tag state.
        for (const tag of tags) existing.tags.add(tag);
      }
      continue;
    }

    noteSpines.set(spineKey, {
      entry,
      resourceContext,
      resourceId,
      tags: new Set(tags),
      timestamp,
    });
  }

  for (const spine of noteSpines.values()) {
    const tags = [...spine.tags].sort();
    const dayKey = spine.timestamp.dayKey;
    const occurredAt = spine.timestamp.occurredAt;
    if (!dayKey || !occurredAt) continue;

    const role = `${baseArtifactRole}:${dayKey}:${spine.resourceId}`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          stripUndefined({
            schema: "junction.note_tags.v1",
            provider: "junction",
            resource,
            dayKey,
            sourceProviderSlug: spine.resourceContext.sourceProviderSlug,
            sourceType: spine.resourceContext.origin.sourceType,
            sourceInstanceId: spine.resourceContext.origin.sourceInstanceId,
            occurredAt,
            recordedAt: spine.timestamp.recordedAt,
            tags,
          }),
        ),
        "timeseries_reading",
      ),
    );

    context.events.push(stripUndefined({
      kind: "note",
      occurredAt,
      recordedAt: spine.timestamp.recordedAt,
      dayKey,
      source: "device",
      title: "Wearable tags",
      // The canonical note body is a product-owned marker. Provider free text
      // never crosses the sanitizer; normalized tag facts live only in `tags`.
      note: "Wearable tags",
      tags,
      evidenceRoles: [role],
      // This facet is intentionally distinct from the legacy `tag-*`
      // intervention facets. Core event spines are kind-stable, so any repair
      // of already-persisted legacy rows must remain explicit.
      externalRef: makeProviderExternalRef(
        "junction",
        spine.resourceContext.externalRefResourceType,
        spine.resourceId,
        undefined,
        JUNCTION_WEARABLE_TAG_EXTERNAL_REF_FACET,
      ),
      dataOrigin: buildDataOrigin(spine.entry, spine.resourceContext, spine.timestamp),
      fields: {
        noteType: JUNCTION_WEARABLE_TAG_NOTE_TYPE,
      },
    }));
  }
}

function buildJunctionNoteResourceId(
  resourceContext: ResourceContext,
  stableId: string | undefined,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): string {
  if (stableId) {
    // Junction ids are provider-local, not globally unique across two devices
    // or accounts of the same provider. Preserve edit/clear stability while
    // keeping each source instance on its own kind-stable note spine.
    return shortHash([
      resourceContext.externalRefResourceType,
      resourceContext.origin.sourceType,
      resourceContext.origin.sourceInstanceId,
      stableId,
    ]);
  }

  return buildStableTimeseriesResourceId(resourceContext, timestamp);
}

function normalizeJunctionNoteTags(value: unknown): string[] {
  return [...new Set(
    asArray(value).flatMap((entry) => {
      const label = stringId(entry);
      if (!label) return [];
      const tag = slugify(label, "").slice(0, 80).replace(/-+$/u, "");
      return tag ? [tag] : [];
    }),
  )].sort();
}

function pushJunctionDailyTimeseriesObservations(
  payload: unknown,
  resource: string,
  resourceSlug: string,
  context: NormalizationContext,
  descriptor: JunctionDailyTimeseriesDescriptor,
  selectedSparseRecords?: ReadonlyMap<string, JunctionSparseIntervalReading>,
): void {
  for (const aggregate of buildJunctionDailyTimeseriesAggregates({
    payload,
    resource,
    resourceSlug,
    context,
    valuePaths: descriptor.valuePaths,
    normalizeValue: descriptor.normalizeValue,
    selectedSparseRecords,
    requireExplicitTimestamp: descriptor.requireExplicitTimestamp === true,
  })) {
    for (const observation of descriptor.observations) {
      pushJunctionDailyTimeseriesObservation(context, aggregate, {
        metric: observation.metric,
        title: observation.title,
        unit: observation.unit ?? descriptor.unit,
        value: junctionDailyTimeseriesStatisticValue(aggregate, observation.statistic),
      });
    }
    // Keep the complete feature identity present even when the provider supplied
    // only date precision, so an empty temporal view clears older clocked facts.
    if (isJunctionDenseFidelityResource(resource) && resource !== "blood_oxygen") {
      pushJunctionTimeseriesFeatureEnvelope(context, aggregate, resource);
    }
  }
}

function junctionDailyTimeseriesStatisticValue(
  aggregate: JunctionDailyTimeseriesAggregate,
  statistic: JunctionDailyTimeseriesObservationDescriptor["statistic"],
): number {
  switch (statistic) {
    case "min":
      return aggregate.minValue;
    case "max":
      return aggregate.maxValue;
    case "sum":
      return aggregate.sum;
    case "mean":
      return aggregate.sum / aggregate.sampleCount;
    case "standard_deviation":
      return junctionDailyTimeseriesStandardDeviation(aggregate);
    case "coefficient_of_variation":
      return junctionDailyTimeseriesCoefficientOfVariation(aggregate);
  }
}

function junctionDailyTimeseriesStandardDeviation(
  aggregate: JunctionDailyTimeseriesAggregate,
): number {
  const mean = aggregate.sum / aggregate.sampleCount;
  return Math.sqrt(Math.max(
    0,
    aggregate.sumSquares / aggregate.sampleCount - mean * mean,
  ));
}

function junctionDailyTimeseriesCoefficientOfVariation(
  aggregate: JunctionDailyTimeseriesAggregate,
): number {
  const mean = aggregate.sum / aggregate.sampleCount;
  return mean === 0 ? 0 : junctionDailyTimeseriesStandardDeviation(aggregate) / mean * 100;
}

function buildJunctionTimeseriesFidelityRecordKey(input: {
  entry: PlainObject;
  providerUnit?: string;
  providerValue: unknown;
  resource: string;
  resourceContext: ResourceContext;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
}): string {
  const stableId = firstStringFromPaths(input.entry, JUNCTION_TIMESERIES_RECORD_ID_PATHS);
  const shared = [
    input.resource,
    input.resourceContext.sourceProviderSlug,
    input.resourceContext.origin.sourceType ?? "",
    input.resourceContext.origin.sourceInstanceId ?? "",
    stableId ?? "",
    input.timestamp.dayKey ?? "",
    input.timestamp.timestampSemantics ?? "",
    firstStringFromPaths(input.entry, ["timeZone", "timezone", "time_zone"]) ?? "",
    readJunctionTimeZoneOffsetSeconds(input.entry) ?? "",
  ];
  if (isJunctionSparseIntervalResource(input.resource)) {
    return JSON.stringify([
      ...shared,
      firstStringFromPaths(input.entry, JUNCTION_INTERVAL_START_TIMESTAMP_PATHS) ?? "",
      firstStringFromPaths(input.entry, JUNCTION_INTERVAL_END_TIMESTAMP_PATHS) ?? "",
      input.providerUnit ?? "",
      input.providerValue,
    ]);
  }
  return JSON.stringify([
    ...shared,
    input.timestamp.observedAtRaw ?? "",
    input.providerUnit ?? "",
    input.providerValue,
  ]);
}

function buildJunctionDenseFidelityStableIdentity(
  resource: JunctionDenseFidelityResource,
  entry: PlainObject,
  resourceContext: ResourceContext,
): string | undefined {
  const stableId = firstStringFromPaths(entry, JUNCTION_TIMESERIES_RECORD_ID_PATHS);
  return stableId
    ? JSON.stringify([
        resource,
        resourceContext.sourceProviderSlug,
        resourceContext.origin.sourceType ?? "",
        resourceContext.origin.sourceInstanceId ?? "",
        stableId,
      ])
    : undefined;
}

interface JunctionFidelityRecordSelection {
  contentFingerprint: string;
  recordKey: string;
  sourceVersion?: string;
}

function resolveJunctionExplicitSourceVersion(
  entry: PlainObject,
  sourceProviderSlug: string,
): string | undefined {
  return resolveSafeTimestamp(
    firstValueFromPaths(entry, ["recordedAt", "recorded_at", "updatedAt", "updated_at"]),
    sourceProviderSlug,
  );
}

function selectJunctionAuthoritativeRevision<T extends {
  contentFingerprint: string;
  sourceVersion?: string;
}>(
  resource: JunctionFidelityResource,
  existing: T,
  candidate: T,
): T {
  if (existing.contentFingerprint === candidate.contentFingerprint) {
    if (!existing.sourceVersion) return candidate.sourceVersion ? candidate : existing;
    if (!candidate.sourceVersion) return existing;
    return candidate.sourceVersion > existing.sourceVersion ? candidate : existing;
  }

  if (
    !existing.sourceVersion
    || !candidate.sourceVersion
    || existing.sourceVersion === candidate.sourceVersion
  ) {
    throw new RangeError(
      `Junction ${resource} stable-id records with different bodies require distinct explicit provider revisions.`,
    );
  }

  return candidate.sourceVersion > existing.sourceVersion ? candidate : existing;
}

function selectJunctionDenseFidelityRecordKeys(input: {
  context: NormalizationContext;
  entries: readonly JunctionResourceEntry[];
  normalizeValue: (value: unknown, entry: PlainObject) => number | undefined;
  resource: JunctionDenseFidelityResource;
  resourceSlug: string;
  valuePaths: readonly string[];
}): ReadonlyMap<string, JunctionFidelityRecordSelection> {
  const selected = new Map<string, JunctionFidelityRecordSelection>();
  const fallbackArtifactRole = `junction-timeseries-daily-${input.resourceSlug}`;

  for (const [index, { entry, originFallback }] of input.entries.entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource: input.resource,
      resourceSlug: input.resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole,
      context: input.context,
    });
    if (!resourceContext) continue;

    const stableIdentity = buildJunctionDenseFidelityStableIdentity(
      input.resource,
      entry,
      resourceContext,
    );
    if (!stableIdentity) continue;

    const providerValue = firstValueFromPaths(entry, input.valuePaths);
    const value = input.normalizeValue(
      firstNumberFromPaths(entry, input.valuePaths),
      entry,
    );
    const timestamp = resolveRecordTimestamp(entry, input.context, resourceContext.sourceProviderSlug);
    const sampleAt = resolveJunctionDailyAggregateSampleAt(timestamp, false);
    if (value === undefined || !sampleAt) continue;

    const providerUnit = trimOptionalToLength(
      firstStringFromPaths(entry, JUNCTION_INTERVAL_UNIT_PATHS),
      160,
    );
    const recordKey = buildJunctionTimeseriesFidelityRecordKey({
      entry,
      providerUnit,
      providerValue,
      resource: input.resource,
      resourceContext,
      timestamp,
    });
    const candidate: JunctionFidelityRecordSelection = {
      contentFingerprint: recordKey,
      recordKey,
      sourceVersion: resolveJunctionExplicitSourceVersion(
        entry,
        resourceContext.sourceProviderSlug,
      ),
    };
    const existing = selected.get(stableIdentity);
    selected.set(
      stableIdentity,
      existing
        ? selectJunctionAuthoritativeRevision(input.resource, existing, candidate)
        : candidate,
    );
  }

  return selected;
}

function buildJunctionTimeseriesFidelityPoint(input: {
  defaultTimeZone?: string;
  entry: PlainObject;
  resource: JunctionDenseFidelityResource;
  sampleAt: string;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  value: number;
}): JunctionTimeseriesFidelityPoint | undefined {
  if (
    !input.timestamp.observedAtRaw
    || isDateOnlyJunctionTimestamp(input.timestamp.observedAtRaw)
  ) {
    // Calendar precision belongs in the established daily aggregate only.
    return undefined;
  }
  const observedAtMs = resolveJunctionFidelityObservedAtMs(input.timestamp);
  const localMinute = resolveJunctionFidelityLocalMinute(
    input.entry,
    input.timestamp,
    input.sampleAt,
    input.defaultTimeZone,
  );
  if (observedAtMs === undefined || localMinute === undefined) return undefined;
  return { localMinute, observedAtMs, value: input.value };
}

function resolveJunctionFidelityObservedAtMs(
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): number | undefined {
  const raw = timestamp.observedAtRaw;
  if (raw && timestamp.timestampSemantics === "floating") {
    const floating = parseJunctionFloatingDateTime(raw);
    if (floating) {
      return Date.UTC(
        floating.year,
        floating.month - 1,
        floating.day,
        floating.hour,
        floating.minute,
        floating.second,
        floating.millisecond,
      );
    }
  }
  const rawMs = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(rawMs) ? rawMs : undefined;
}

function resolveJunctionFidelityLocalMinute(
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  sampleAt: string,
  defaultTimeZone: string | undefined,
): number | undefined {
  const rawParts = timestamp.observedAtRaw
    ? parseJunctionFloatingDateTime(timestamp.observedAtRaw)
    : undefined;
  const rawHasNumericOffset = timestamp.observedAtRaw
    ? /[+-]\d{2}:?\d{2}$/u.test(timestamp.observedAtRaw.trim())
    : false;
  if (
    rawParts
    && (timestamp.timestampSemantics === "floating" || rawHasNumericOffset)
  ) {
    return rawParts.hour * 60
      + rawParts.minute
      + rawParts.second / 60
      + rawParts.millisecond / 60_000;
  }

  const sampleMs = Date.parse(sampleAt);
  if (!Number.isFinite(sampleMs)) return undefined;
  const offsetSeconds = readJunctionTimeZoneOffsetSeconds(entry);
  if (offsetSeconds !== null && offsetSeconds !== undefined) {
    const shifted = new Date(sampleMs + offsetSeconds * 1000);
    return shifted.getUTCHours() * 60
      + shifted.getUTCMinutes()
      + shifted.getUTCSeconds() / 60
      + shifted.getUTCMilliseconds() / 60_000;
  }

  const timeZone = firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"])
    ?? defaultTimeZone;
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(sampleMs));
      const hour = Number(parts.find((part) => part.type === "hour")?.value);
      const minute = Number(parts.find((part) => part.type === "minute")?.value);
      const second = Number(parts.find((part) => part.type === "second")?.value);
      if (Number.isFinite(hour) && Number.isFinite(minute) && Number.isFinite(second)) {
        return (hour % 24) * 60 + minute + second / 60;
      }
    } catch {
      // Fall through to UTC when a provider/vault timezone label is invalid.
    }
  }

  const utc = new Date(sampleMs);
  return utc.getUTCHours() * 60
    + utc.getUTCMinutes()
    + utc.getUTCSeconds() / 60
    + utc.getUTCMilliseconds() / 60_000;
}

function parseJunctionFloatingDateTime(value: string): {
  day: number;
  hour: number;
  millisecond: number;
  minute: number;
  month: number;
  second: number;
  year: number;
} | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?/u.exec(
    value.trim(),
  );
  if (!match) return undefined;
  const [year, month, day, hour = "0", minute = "0", second = "0"] = match.slice(1, 7);
  const fraction = match[7] ?? "";
  const parsed = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    millisecond: Number(fraction.padEnd(3, "0").slice(0, 3)),
  };
  return Object.values(parsed).every(Number.isFinite) ? parsed : undefined;
}

interface JunctionDailyTimeseriesInput {
  context: NormalizationContext;
  normalizeValue: (value: unknown, entry: PlainObject) => number | undefined;
  payload: unknown;
  requireExplicitTimestamp: boolean;
  resource: string;
  resourceSlug: string;
  valuePaths: readonly string[];
  selectedSparseRecords?: ReadonlyMap<string, JunctionSparseIntervalReading>;
}

function junctionDailyTimeseriesEntries(
  input: JunctionDailyTimeseriesInput,
  ownsTemporalFeatures: boolean,
): JunctionResourceEntry[] {
  // A complete-source-day payload is always grouped; its rows are exactly the
  // grouped rows, so an empty grouped envelope or an explicitly empty group
  // data array is a valid authoritative empty rather than a lossy row.
  return ownsTemporalFeatures && asPlainObject(asPlainObject(input.payload)?.groups)
    ? groupedTimeseriesResourceEntries(input.payload).filter(({ entry }) =>
        !Array.isArray(entry.data) || entry.data.length > 0)
    : timeseriesResourceEntries(input.payload);
}

function validateJunctionDailyTimeseriesRowOmission(
  input: JunctionDailyTimeseriesInput,
  { ownsTemporalFeatures, providerValue, numericProviderValue, value, timestamp, resolvedRowDiagnostic }: {
    ownsTemporalFeatures: boolean;
    providerValue: unknown;
    numericProviderValue: number | undefined;
    value: number | undefined;
    timestamp: ReturnType<typeof resolveRecordTimestamp>;
    resolvedRowDiagnostic: Omit<JunctionCalendarRefreshNormalizationDiagnostic, "reason">;
  },
): void {
  if (!ownsTemporalFeatures) return;
  if (input.resource === "blood_oxygen" && numericProviderValue === 0) {
    const sourceDay = input.context.temporalFeatureSourceDay;
    if (sourceDay) {
      // Zero is unusable SpO2, not an exception to source/day validation.
      resolveJunctionTemporalSourceDayInstant(sourceDay, timestamp, resolvedRowDiagnostic);
      input.context.hasZeroBloodOxygenSample = true;
    }
    return;
  }
  const reason = numericProviderValue === undefined
    ? providerValue === undefined || providerValue === null
      ? "daily.value_missing"
      : "daily.value_non_numeric"
    : value === undefined
      ? "daily.value_out_of_range"
      : "daily.timestamp_or_day_unresolved";
  throw junctionCalendarRefreshNormalizationError(reason, resolvedRowDiagnostic);
}

function junctionBloodOxygenValueDiagnostic(
  entry: PlainObject,
  numeric: number | undefined,
): Pick<JunctionCalendarRefreshNormalizationDiagnostic, "valueKind" | "valueRange" | "unitKind"> {
  // Classify the same alias that supplied the numeric value, when one parsed.
  const value = JUNCTION_BLOOD_OXYGEN_VALUE_PATHS
    .map((path) => readPath(entry, path))
    .find((candidate) => finiteNumber(candidate) !== undefined)
    ?? firstValueFromPaths(entry, JUNCTION_BLOOD_OXYGEN_VALUE_PATHS);
  const unit = firstValueFromPaths(entry, ["unit", "units", "valueUnit", "value_unit"]);
  const normalizedUnit = typeof unit === "string" ? unit.trim().toLowerCase() : "";
  return {
    valueKind: value === undefined || value === null ? "missing"
      : typeof value === "number" && !Number.isFinite(value) ? "non_finite"
        : numeric === undefined ? "non_numeric"
          : typeof value === "string" ? "numeric_string" : "number",
    valueRange: numeric === undefined ? undefined
      : numeric < 0 ? "negative" : numeric === 0 ? "zero"
        : numeric <= 1 ? "fraction" : numeric <= 100 ? "percentage" : "above_percentage",
    unitKind: unit === undefined || unit === null ? "missing"
      : ["%", "percent", "percentage"].includes(normalizedUnit) ? "percent"
        : ["ratio", "fraction"].includes(normalizedUnit) ? "ratio" : "other",
  };
}

function resolveJunctionDailyTimeseriesRow(
  input: JunctionDailyTimeseriesInput,
  { entry, originFallback }: JunctionResourceEntry,
  index: number,
  { evidencePartRole, ownsTemporalFeatures, sparseResource, timestampPaths }: {
    evidencePartRole: string;
    ownsTemporalFeatures: boolean;
    sparseResource: JunctionSparseIntervalResource | undefined;
    timestampPaths: readonly string[];
  },
) {
  const providerTimestamp = firstStringFromPaths(entry, timestampPaths)
    ?? firstValueFromPaths(entry, timestampPaths);
  const rowDiagnostic = {
    rowOrdinal: index + 1,
    timestampKind: classifyJunctionNormalizationTimestampKind(providerTimestamp),
  };
  const resourceContext = buildResourceContext({
    entry,
    originFallback,
    resource: input.resource,
    resourceSlug: input.resourceSlug,
    identityKind: "timeseries",
    index,
    fallbackArtifactRole: evidencePartRole,
    context: input.context,
  });

  if (!resourceContext) {
    // A complete-source-day replacement may not silently drop a delivered
    // row; an unowned row invalidates the day's replacement authority.
    if (ownsTemporalFeatures) {
      throw junctionCalendarRefreshNormalizationError(
        "source_context.unresolved",
        {
          ...rowDiagnostic,
          timestampSemantics: typeof providerTimestamp === "string"
            ? inferTimestampSemantics(providerTimestamp)
            : undefined,
        },
      );
    }
    return undefined;
  }

  const providerValue = firstValueFromPaths(entry, input.valuePaths);
  const numericProviderValue = firstNumberFromPaths(entry, input.valuePaths);
  const value = input.normalizeValue(numericProviderValue, entry);
  const sparseStartRaw = sparseResource
    ? firstStringFromPaths(entry, JUNCTION_INTERVAL_START_TIMESTAMP_PATHS)
    : undefined;
  const timestamp = sparseStartRaw
    ? resolveJunctionSparseIntervalTimestamp(
        entry,
        sparseStartRaw,
        input.context,
        resourceContext.sourceProviderSlug,
      )
    : resolveRecordTimestamp(
        entry,
        input.context,
        resourceContext.sourceProviderSlug,
        JUNCTION_INTERVAL_START_OWNED_TIMESTAMP_PATHS,
      );
  const resolvedRowDiagnostic = {
    ...rowDiagnostic,
    ...(input.resource === "blood_oxygen"
      ? junctionBloodOxygenValueDiagnostic(entry, numericProviderValue)
      : {}),
    sourceProvider: normalizeKnownJunctionSourceProviderSlug(resourceContext.sourceProviderSlug),
    timestampKind: classifyJunctionNormalizationTimestampKind(
      timestamp.observedAtRaw ?? providerTimestamp,
    ),
    timestampSemantics: timestamp.timestampSemantics,
  };
  const sampleAt = resolveJunctionDailyAggregateSampleAt(
    timestamp,
    input.requireExplicitTimestamp,
  );
  const dayKey = input.requireExplicitTimestamp
    ? timestamp.timestampSemantics === "floating" && timestamp.dayKey
      ? timestamp.dayKey
      : extractIsoDatePrefix(sampleAt) ?? undefined
    : resolveJunctionTimeseriesAggregateDayKey(
        entry,
        timestamp,
        sampleAt,
        input.context.defaultTimeZone,
      );
  const legacyDayKey = input.requireExplicitTimestamp
    ? dayKey
    : resolveLegacyJunctionTimeseriesAggregateDayKey(entry, timestamp, sampleAt);

  if (
    value === undefined
    || (
      input.requireExplicitTimestamp
      && !hasValidJunctionExplicitTimeseriesTimestamp(timestamp)
    )
    || !sampleAt
    || !dayKey
  ) {
    // Ordinary imports may omit unusable rows. Complete days must validate
    // the omission before they can contribute any replacement authority.
    validateJunctionDailyTimeseriesRowOmission(input, {
      ownsTemporalFeatures, providerValue, numericProviderValue, value, timestamp, resolvedRowDiagnostic,
    });
    return undefined;
  }

  return {
    entry, resourceContext, providerValue, value, timestamp,
    resolvedRowDiagnostic, sampleAt, dayKey, legacyDayKey,
  };
}

type JunctionDailyTimeseriesRow = NonNullable<ReturnType<typeof resolveJunctionDailyTimeseriesRow>>;

function acceptJunctionDailyFidelityRecord(
  input: JunctionDailyTimeseriesInput,
  { entry, providerValue, resourceContext, timestamp }: JunctionDailyTimeseriesRow,
  existing: JunctionDailyTimeseriesAggregate | undefined,
  { denseResource, sparseResource, fidelityResource, selectedDenseRecordKeys, seenFidelityRecords }: {
    denseResource: JunctionDenseFidelityResource | undefined;
    sparseResource: JunctionSparseIntervalResource | undefined;
    fidelityResource: JunctionFidelityResource | undefined;
    selectedDenseRecordKeys: ReadonlyMap<string, JunctionFidelityRecordSelection> | undefined;
    seenFidelityRecords: Set<string>;
  },
): boolean {
  const providerUnit = trimOptionalToLength(
    firstStringFromPaths(entry, JUNCTION_INTERVAL_UNIT_PATHS),
    160,
  );
  const fidelityRecordKey = fidelityResource
    ? buildJunctionTimeseriesFidelityRecordKey({
        entry,
        providerUnit,
        providerValue,
        resource: input.resource,
        resourceContext,
        timestamp,
      })
    : undefined;
  const denseStableIdentity = denseResource
    ? buildJunctionDenseFidelityStableIdentity(denseResource, entry, resourceContext)
    : undefined;
  const denseSelection = denseStableIdentity
    ? selectedDenseRecordKeys?.get(denseStableIdentity)
    : undefined;
  if (
    denseStableIdentity
    && fidelityRecordKey
    && denseSelection?.recordKey !== fidelityRecordKey
  ) {
    return false;
  }
  const sparseSelection = fidelityRecordKey
    ? input.selectedSparseRecords?.get(fidelityRecordKey)
    : undefined;
  if (
    sparseResource
    && entry.authoritativeEmptyCalendarSet !== true
    && fidelityRecordKey
    && input.selectedSparseRecords
    && !sparseSelection
  ) {
    return false;
  }
  if (fidelityRecordKey && seenFidelityRecords.has(fidelityRecordKey)) {
    if (existing) {
      existing.duplicateSampleCount += 1;
    }
    return false;
  }
  if (fidelityRecordKey) {
    seenFidelityRecords.add(fidelityRecordKey);
  }
  return true;
}

function appendJunctionDailyTimeseriesAggregate({
  aggregates, key, existing, sample, row, evidencePartRole, timeZone, fidelitySample, fidelityResource,
}: {
  aggregates: Map<string, JunctionDailyTimeseriesAggregate>;
  key: string;
  existing: JunctionDailyTimeseriesAggregate | undefined;
  sample: JunctionDailyTimeseriesSample;
  row: JunctionDailyTimeseriesRow;
  evidencePartRole: string;
  timeZone: string | undefined;
  fidelitySample: JunctionTimeseriesFidelityPoint | undefined;
  fidelityResource: JunctionFidelityResource | undefined;
}): void {
  const { entry, value, dayKey, sampleAt, legacyDayKey } = row;
  const legacyDayKeys = existing?.legacyDayKeys ?? new Set<string>();
  if (legacyDayKey && legacyDayKey !== dayKey) {
    legacyDayKeys.add(legacyDayKey);
  }

  if (!existing) {
    const aggregate = createJunctionTimeseriesAggregate(
      sample, dayKey, sampleAt, evidencePartRole, timeZone,
    );
    aggregate.authoritativeEmptyCalendarSet = entry.authoritativeEmptyCalendarSet === true;
    aggregate.fidelitySamples = fidelitySample ? [fidelitySample] : [];
    aggregate.legacyDayKeys = legacyDayKeys;
    aggregate.sampleCount = 1;
    aggregate.sum = value;
    aggregate.sumSquares = value * value;
    aggregates.set(key, aggregate);
    if (fidelityResource) {
      assertJunctionTimeseriesSourceDayBound(fidelityResource, 1);
    }
  } else {
    appendJunctionTimeseriesSample(existing, sample, sampleAt);
    existing.authoritativeEmptyCalendarSet ||= entry.authoritativeEmptyCalendarSet === true;
    if (fidelitySample) {
      existing.fidelitySamples.push(fidelitySample);
    }
    if (fidelityResource) {
      assertJunctionTimeseriesSourceDayBound(fidelityResource, existing.sampleCount);
    }
    existing.sumSquares += value * value;
    if (value < existing.minValue) {
      existing.minValue = value;
    }

    if (value > existing.maxValue) {
      existing.maxValue = value;
    }
  }
}

function buildJunctionDailyTimeseriesAggregates(
  input: JunctionDailyTimeseriesInput,
): JunctionDailyTimeseriesAggregate[] {
  const evidencePartRole = `junction-timeseries-daily-${input.resourceSlug}`;
  const aggregates = new Map<string, JunctionDailyTimeseriesAggregate>();
  const temporalAggregates = new Map<string, JunctionDailyTimeseriesAggregate>();
  const temporalFeatureResource = isJunctionTemporalFeatureResource(input.resource)
    ? input.resource
    : undefined;
  const ownsTemporalFeatures = temporalFeatureResource !== undefined
    && input.context.temporalFeatureSourceDay?.resources.includes(input.resource) === true;
  const entries = junctionDailyTimeseriesEntries(input, ownsTemporalFeatures);
  const denseResource = isJunctionDenseFidelityResource(input.resource) ? input.resource : undefined;
  const sparseResource = isJunctionSparseIntervalResource(input.resource) ? input.resource : undefined;
  const fidelityResource = denseResource ?? sparseResource;
  const timestampPaths = sparseResource
    ? JUNCTION_INTERVAL_START_TIMESTAMP_PATHS
    : JUNCTION_INTERVAL_START_OWNED_TIMESTAMP_PATHS;
  if (fidelityResource) {
    assertJunctionTimeseriesResponseBound(fidelityResource, entries.length);
  }
  const selectedDenseRecordKeys = denseResource
    ? selectJunctionDenseFidelityRecordKeys({
        context: input.context,
        entries,
        normalizeValue: input.normalizeValue,
        resource: denseResource,
        resourceSlug: input.resourceSlug,
        valuePaths: input.valuePaths,
      })
    : undefined;
  const seenFidelityRecords = new Set<string>();
  const rowSettings = { evidencePartRole, ownsTemporalFeatures, sparseResource, timestampPaths };
  const fidelitySelection = {
    denseResource, sparseResource, fidelityResource, selectedDenseRecordKeys, seenFidelityRecords,
  };

  for (const [index, resourceEntry] of entries.entries()) {
    const row = resolveJunctionDailyTimeseriesRow(input, resourceEntry, index, rowSettings);
    if (!row) {
      continue;
    }
    const {
      entry, resourceContext, value, timestamp, resolvedRowDiagnostic, sampleAt, dayKey,
    } = row;

    const key = junctionTimeseriesSourceDayKey(resourceContext, dayKey);
    const existing = aggregates.get(key);
    const recordedAt = timestamp.recordedAt ?? sampleAt;
    const sample: JunctionDailyTimeseriesSample = { entry, resourceContext, timestamp, recordedAt, value };
    const timeZone = input.requireExplicitTimestamp
      ? "UTC"
      : firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]);
    if (!acceptJunctionDailyFidelityRecord(input, row, existing, fidelitySelection)) {
      continue;
    }
    const fidelitySample = denseResource
      ? buildJunctionTimeseriesFidelityPoint({
          defaultTimeZone: input.context.defaultTimeZone,
          entry,
          resource: denseResource,
          sampleAt,
          timestamp,
          value,
      })
      : undefined;
    appendJunctionDailyTimeseriesAggregate({
      aggregates, key, existing, sample, row, evidencePartRole, timeZone, fidelitySample, fidelityResource,
    });

    const temporalSourceDay = ownsTemporalFeatures
      ? input.context.temporalFeatureSourceDay
      : undefined;
    if (temporalSourceDay) {
      appendJunctionTemporalSourceDaySample(
        temporalAggregates, temporalSourceDay, sample, input.resourceSlug, resolvedRowDiagnostic,
      );
    }
  }

  if (ownsTemporalFeatures) {
    publishJunctionTemporalAggregates(
      input.context, input.resource, temporalFeatureResource, temporalAggregates,
    );

    // A complete-source-day import owns only temporal facets. Its vault-window
    // samples cover partial provider days, so emitting ordinary observations,
    // aggregate artifacts, or dense envelopes would supersede the calendar-day
    // owner's full-day facts with partial revisions.
    return [];
  }

  const sortedAggregates = [...aggregates.values()].sort(compareJunctionDailyTimeseriesAggregates);
  if (sortedAggregates.length === 0) {
    pushJunctionEmptyDailyTimeseriesAggregateArtifact(input.context, input.resource, input.resourceSlug);
    return sortedAggregates;
  }

  pushJunctionDailyTimeseriesAggregateArtifacts(input.context, input.resource, sortedAggregates);
  return sortedAggregates;
}

interface JunctionDailyTimeseriesSample {
  entry: PlainObject;
  resourceContext: ResourceContext;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
  recordedAt: string;
  value: number;
}

function junctionTimeseriesSourceDayKey(resourceContext: ResourceContext, dayKey: string): string {
  return [
    resourceContext.externalRefResourceType,
    resourceContext.origin.sourceType ?? "",
    resourceContext.origin.sourceInstanceId ?? "",
    dayKey,
  ].join("\u0000");
}

function createJunctionTimeseriesAggregate(
  sample: JunctionDailyTimeseriesSample,
  dayKey: string,
  sampleAt: string,
  evidencePartRole: string,
  timeZone: string | undefined,
): JunctionDailyTimeseriesAggregate {
  return {
    authoritativeEmptyCalendarSet: false,
    dayKey,
    duplicateSampleCount: 0,
    entry: sample.entry,
    fidelitySamples: [],
    firstSampleAt: sampleAt,
    lastRecordedAt: sample.recordedAt,
    lastSampleAt: sampleAt,
    legacyDayKeys: new Set(),
    maxValue: sample.value,
    minValue: sample.value,
    evidencePartRole,
    resourceContext: sample.resourceContext,
    sampleCount: 0,
    sum: 0,
    sumSquares: 0,
    timestamp: sample.timestamp,
    timeZone,
  };
}

function appendJunctionTimeseriesSample(
  aggregate: JunctionDailyTimeseriesAggregate,
  sample: JunctionDailyTimeseriesSample,
  sampleAt: string,
): void {
  aggregate.sampleCount += 1;
  aggregate.sum += sample.value;
  if (sampleAt < aggregate.firstSampleAt) {
    aggregate.firstSampleAt = sampleAt;
  }
  if (sampleAt >= aggregate.lastSampleAt) {
    aggregate.lastSampleAt = sampleAt;
    aggregate.lastRecordedAt = sample.recordedAt;
    aggregate.timestamp = sample.timestamp;
  }
}

function resolveJunctionTemporalSourceDayInstant(
  sourceDay: NonNullable<NormalizationContext["temporalFeatureSourceDay"]>,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  resolvedRowDiagnostic: Omit<JunctionCalendarRefreshNormalizationDiagnostic, "reason">,
): string | null {
  const temporalSampleAt = resolveJunctionTemporalFeatureInstant(
    timestamp, sourceDay.timeZone, resolvedRowDiagnostic,
  );
  if (temporalSampleAt === null) return null;
  const vaultDayKey = toLocalDayKey(temporalSampleAt, sourceDay.timeZone);
  if (vaultDayKey !== sourceDay.dayKey) {
    // The provider fetched the exact authorized window, so a row that
    // normalizes outside the target vault day (for example a fallback
    // timestamp) is a lossy normalization, not out-of-scope data.
    throw junctionCalendarRefreshNormalizationError(
      "source_day.outside_authorized_day",
      resolvedRowDiagnostic,
    );
  }
  return temporalSampleAt;
}

function appendJunctionTemporalSourceDaySample(
  temporalAggregates: Map<string, JunctionDailyTimeseriesAggregate>,
  sourceDay: NonNullable<NormalizationContext["temporalFeatureSourceDay"]>,
  sample: JunctionDailyTimeseriesSample,
  resourceSlug: string,
  resolvedRowDiagnostic: Omit<JunctionCalendarRefreshNormalizationDiagnostic, "reason">,
): void {
  const { resourceContext, timestamp, value } = sample;
  const temporalSampleAt = resolveJunctionTemporalSourceDayInstant(
    sourceDay, timestamp, resolvedRowDiagnostic,
  );
  if (temporalSampleAt === null) return;
  const temporalKey = junctionTimeseriesSourceDayKey(resourceContext, sourceDay.dayKey);
  let temporalAggregate = temporalAggregates.get(temporalKey);
  if (!temporalAggregate) {
    const sourceFacet = shortHash([
      resourceContext.sourceProviderSlug,
      resourceContext.origin.sourceType ?? "",
      resourceContext.origin.sourceInstanceId ?? "",
    ]);
    temporalAggregate = createJunctionTimeseriesAggregate(
      sample,
      sourceDay.dayKey,
      temporalSampleAt,
      `junction-timeseries-temporal-${resourceSlug}:${sourceDay.dayKey}:${sourceFacet}`,
      sourceDay.timeZone,
    );
    temporalAggregates.set(temporalKey, temporalAggregate);
  }
  appendJunctionTimeseriesSample(temporalAggregate, sample, temporalSampleAt);
  temporalAggregate.minValue = Math.min(temporalAggregate.minValue, value);
  temporalAggregate.maxValue = Math.max(temporalAggregate.maxValue, value);
  const temporalFeatureSamples = temporalAggregate.temporalFeatureSamples ?? [];
  if (temporalFeatureSamples.length >= JUNCTION_TEMPORAL_FEATURE_MAX_SAMPLES_PER_DAY) {
    temporalAggregate.temporalFeatureInputSuppressed = true;
    delete temporalAggregate.temporalFeatureSamples;
  } else {
    temporalFeatureSamples.push(stripUndefined({
      recordedAt: temporalSampleAt,
      value,
      localMinuteOfDay: resolveJunctionTemporalFeatureVaultLocalMinuteOfDay(
        temporalSampleAt,
        sourceDay.timeZone,
      ),
    }));
    temporalAggregate.temporalFeatureSamples = temporalFeatureSamples;
  }
}

function publishJunctionTemporalAggregates(
  context: NormalizationContext,
  resource: string,
  temporalFeatureResource: Parameters<typeof buildJunctionTemporalFeatures>[0]["resource"],
  temporalAggregates: ReadonlyMap<string, JunctionDailyTimeseriesAggregate>,
): void {
  // Every row has been validated; never publish a filtered replacement day.
  if (resource === "blood_oxygen" && context.hasZeroBloodOxygenSample) return;
  for (const aggregate of [...temporalAggregates.values()].sort(
    compareJunctionDailyTimeseriesAggregates,
  )) {
    const result: JunctionTemporalFeatureResult =
      aggregate.temporalFeatureInputSuppressed
        ? { observations: [], status: "suppressed_input_cap" }
        : buildJunctionTemporalFeatures({
          resource: temporalFeatureResource,
          samples: aggregate.temporalFeatureSamples ?? [],
        });
    const existingObservationCount = context.temporalFeatureObservationCountsByDay.get(
      aggregate.dayKey,
    ) ?? 0;
    if (
      result.status === "complete"
      && existingObservationCount + result.observations.length
        > JUNCTION_TEMPORAL_FEATURE_MAX_OBSERVATIONS_PER_DAY
    ) {
      aggregate.temporalFeatureResult = {
        observations: [],
        status: "suppressed_output_cap",
      };
    } else {
      aggregate.temporalFeatureResult = result;
      context.temporalFeatureObservationCountsByDay.set(
        aggregate.dayKey,
        existingObservationCount + result.observations.length,
      );
    }
    pushJunctionTemporalFeatureArtifact(context, resource, aggregate);
    if (aggregate.temporalFeatureResult?.status === "complete") {
      for (const observation of aggregate.temporalFeatureResult.observations) {
        pushJunctionDailyTimeseriesObservation(context, aggregate, observation);
      }
    }
    delete aggregate.temporalFeatureSamples;
  }
}

function pushJunctionEmptyDailyTimeseriesAggregateArtifact(
  context: NormalizationContext,
  resource: string,
  resourceSlug: string,
): void {
  const role = `junction-timeseries-daily-${resourceSlug}:no-valid-samples`;
  pushEvidencePart(
    context.evidenceParts,
    withJunctionCompactTimeseriesMetadata(
      resource,
      createEvidencePart(
        role,
        `${role}.json`,
        {
          schema: "junction.timeseries_daily_aggregate.v1",
          provider: "junction",
          resource,
          sampleCount: 0,
          status: "no_valid_samples",
        },
      ),
    ),
  );
}

function pushJunctionDailyTimeseriesAggregateArtifacts(
  context: NormalizationContext,
  resource: string,
  aggregates: readonly JunctionDailyTimeseriesAggregate[],
): void {
  for (const aggregate of aggregates) {
    // The role derives only from the aggregate's stable grouping identity
    // (resource role + day + source); a sorted-position index here would
    // churn artifact roles across replays and differently-windowed payloads.
    const role = `${aggregate.evidencePartRole}:${aggregate.dayKey}:${shortHash([
      aggregate.resourceContext.sourceProviderSlug,
      aggregate.resourceContext.origin.sourceType ?? "",
      aggregate.resourceContext.origin.sourceInstanceId ?? "",
    ])}`;

    aggregate.evidencePartRole = role;

    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          stripUndefined({
            schema: aggregate.temporalFeatureResult
              ? "junction.timeseries_daily_aggregate.v2"
              : "junction.timeseries_daily_aggregate.v1",
            provider: "junction",
            resource,
            dayKey: aggregate.dayKey,
            sourceProviderSlug: aggregate.resourceContext.sourceProviderSlug,
            sourceType: aggregate.resourceContext.origin.sourceType,
            sourceInstanceId: aggregate.resourceContext.origin.sourceInstanceId,
            status: aggregate.authoritativeEmptyCalendarSet
              ? "authoritative_empty_calendar_set"
              : undefined,
            sampleCount: aggregate.authoritativeEmptyCalendarSet ? 0 : aggregate.sampleCount,
            duplicateSampleCount: aggregate.duplicateSampleCount > 0
              ? aggregate.duplicateSampleCount
              : undefined,
            firstSampleAt: aggregate.firstSampleAt,
            lastSampleAt: aggregate.lastSampleAt,
            lastRecordedAt: aggregate.lastRecordedAt,
            legacyDayKeys: aggregate.legacyDayKeys.size > 0
              ? [...aggregate.legacyDayKeys].sort()
              : undefined,
            meanValue: aggregate.authoritativeEmptyCalendarSet
              ? undefined
              : roundJunctionTimeseriesAggregateValue(resource, aggregate.sum / aggregate.sampleCount),
            minValue: aggregate.authoritativeEmptyCalendarSet
              ? undefined
              : roundJunctionTimeseriesAggregateValue(resource, aggregate.minValue),
            maxValue: aggregate.authoritativeEmptyCalendarSet
              ? undefined
              : roundJunctionTimeseriesAggregateValue(resource, aggregate.maxValue),
            standardDeviationValue: resource === "glucose"
                && !aggregate.authoritativeEmptyCalendarSet
              ? roundJunctionDailyAggregateValue(
                  junctionDailyTimeseriesStandardDeviation(aggregate),
                )
              : undefined,
            coefficientOfVariationPercent: resource === "glucose"
                && !aggregate.authoritativeEmptyCalendarSet
              ? roundJunctionDailyAggregateValue(
                  junctionDailyTimeseriesCoefficientOfVariation(aggregate),
                )
              : undefined,
            sumValue: JUNCTION_DAILY_TIMESERIES_DESCRIPTORS.get(resource)?.retainSumValue === true
              && !aggregate.authoritativeEmptyCalendarSet
              ? roundJunctionTimeseriesAggregateValue(resource, aggregate.sum)
              : undefined,
            unit: junctionDailyTimeseriesAggregateUnit(resource),
            temporalFeatureStatus: aggregate.temporalFeatureResult?.status,
            temporalFeatures: aggregate.temporalFeatureResult?.status === "complete"
              ? aggregate.temporalFeatureResult.envelope
              : undefined,
          }),
        ),
      ),
    );
  }
}

function pushJunctionTemporalFeatureArtifact(
  context: NormalizationContext,
  resource: string,
  aggregate: JunctionDailyTimeseriesAggregate,
): void {
  pushEvidencePart(
    context.evidenceParts,
    withJunctionCompactTimeseriesMetadata(
      resource,
      createEvidencePart(
        aggregate.evidencePartRole,
        `${aggregate.evidencePartRole}.json`,
        stripUndefined({
          schema: "junction.timeseries_temporal_features.v2",
          provider: "junction",
          resource,
          dayKey: aggregate.dayKey,
          timeZone: aggregate.timeZone,
          sourceProviderSlug: aggregate.resourceContext.sourceProviderSlug,
          sourceType: aggregate.resourceContext.origin.sourceType,
          sourceInstanceId: aggregate.resourceContext.origin.sourceInstanceId,
          sampleCount: aggregate.sampleCount,
          firstSampleAt: aggregate.firstSampleAt,
          lastSampleAt: aggregate.lastSampleAt,
          status: aggregate.temporalFeatureResult?.status,
          features: aggregate.temporalFeatureResult?.status === "complete"
            ? aggregate.temporalFeatureResult.envelope
            : undefined,
        }),
      ),
    ),
  );
}

function roundJunctionTimeseriesAggregateValue(resource: string, value: number): number {
  return JUNCTION_DAILY_TIMESERIES_DESCRIPTORS.has(resource)
    ? roundJunctionDailyAggregateValue(value)
    : value;
}

function junctionDailyTimeseriesAggregateUnit(resource: string): string | undefined {
  return JUNCTION_DAILY_TIMESERIES_DESCRIPTORS.get(resource)?.unit;
}

function resolveJunctionTemporalFeatureVaultLocalMinuteOfDay(
  sampleAt: string,
  timeZone: string,
): number | undefined {
  const sampleEpochMs = Date.parse(sampleAt);
  if (!Number.isFinite(sampleEpochMs)) {
    return undefined;
  }

  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      timeZone,
    }).formatToParts(sampleEpochMs);
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    const minute = Number(parts.find((part) => part.type === "minute")?.value);
    return Number.isInteger(hour) && Number.isInteger(minute)
      ? hour * 60 + minute
      : undefined;
  } catch {
    return undefined;
  }
}

// Temporal samples require a genuine provider clock. Date-only rows prove raw
// source-day membership for ordinary daily facts but return null here so they
// never become temporal observations. A supplied clock that cannot resolve in
// the retained authority timezone (a daylight-saving gap or malformed clock)
// fails the complete-day import retryably instead of inventing an instant.
// The single accepted timestamp language for complete-source-day authority.
// Every pattern is anchored: the full raw value must be consumed, so a valid
// prefix followed by unsupported text can never certify a temporal instant or
// day membership.
const JUNCTION_COMPLETE_DAY_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const JUNCTION_COMPLETE_DAY_FLOATING_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/u;
const JUNCTION_COMPLETE_DAY_ABSOLUTE_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/u;

export type JunctionCompleteDayTimestamp =
  | { kind: "date-only"; dayKey: string }
  | {
      kind: "floating";
      dayKey: string;
      hour: number;
      minute: number;
      second: number;
      millisecond: number;
    }
  | { kind: "absolute"; instant: string };

function readJunctionCompleteDayClock(
  match: RegExpMatchArray,
): { hour: number; minute: number; second: number; millisecond: number } | null {
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = match[4] === undefined ? 0 : Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const fraction = match[5];
  const millisecond = fraction === undefined
    ? 0
    : Number(fraction.slice(0, 3).padEnd(3, "0"));
  return { hour, minute, second, millisecond };
}

// The one strict acceptance parse for the complete-source-day timestamp
// language. It consumes the entire raw value, proves the actual Gregorian
// calendar date and clock/offset field ranges, and preserves fractional
// seconds, so a lexically plausible but impossible value (a non-leap
// February 29, an April 31, a 24:00 clock) can never be normalized onto a
// neighboring valid day. Both the importing owner and the provider's
// authorized-day filter consume this one result; a value this parse rejects
// must be retained for the importer to fail closed, never reinterpreted.
export function parseJunctionCompleteDayTimestamp(
  value: string,
): JunctionCompleteDayTimestamp | null {
  const raw = value.trim();
  if (JUNCTION_COMPLETE_DAY_DATE_ONLY_PATTERN.test(raw)) {
    return isStrictIsoDate(raw) ? { kind: "date-only", dayKey: raw } : null;
  }
  const floatingMatch = raw.match(JUNCTION_COMPLETE_DAY_FLOATING_PATTERN);
  if (floatingMatch) {
    const dayKey = floatingMatch[1] ?? "";
    const clock = readJunctionCompleteDayClock(floatingMatch);
    if (!clock || !isStrictIsoDate(dayKey)) {
      return null;
    }
    return { kind: "floating", dayKey, ...clock };
  }
  const absoluteMatch = raw.match(JUNCTION_COMPLETE_DAY_ABSOLUTE_PATTERN);
  if (!absoluteMatch) {
    return null;
  }
  const dayKey = absoluteMatch[1] ?? "";
  const clock = readJunctionCompleteDayClock(absoluteMatch);
  if (!clock || !isStrictIsoDate(dayKey)) {
    return null;
  }
  const offsetHours = absoluteMatch[7] === undefined ? 0 : Number(absoluteMatch[7]);
  const offsetMinutesPart = absoluteMatch[8] === undefined ? 0 : Number(absoluteMatch[8]);
  if (offsetHours > 23 || offsetMinutesPart > 59) {
    return null;
  }
  const offsetMinutes =
    (absoluteMatch[6] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutesPart);
  const [year, month, day] = dayKey.split("-").map(Number) as [number, number, number];
  const local = new Date(Date.UTC(
    year,
    month - 1,
    day,
    clock.hour,
    clock.minute,
    clock.second,
    clock.millisecond,
  ));
  local.setUTCFullYear(year);
  return {
    kind: "absolute",
    instant: new Date(local.getTime() - offsetMinutes * 60_000).toISOString(),
  };
}

function classifyJunctionNormalizationTimestampKind(
  value: unknown,
): JunctionNormalizationTimestampKind {
  if (value === undefined || value === null || value === "") {
    return "missing";
  }
  if (typeof value !== "string") {
    return "invalid";
  }

  const parsed = parseJunctionCompleteDayTimestamp(value);
  if (!parsed) {
    return value.trim() ? "invalid" : "missing";
  }
  return parsed.kind === "date-only" ? "date_only" : parsed.kind;
}

// The importer's complete-day boundary is the one acceptance owner: the
// single strict parse above yields semantics agreement, day membership, and
// temporal-instant eligibility together. Date-only rows return null (day
// membership, zero temporal coverage); floating clocks resolve in the
// retained authority timezone with omitted seconds as zero and fractional
// seconds preserved; absolute forms use the exact instant derived from their
// validated parts, never from permissive runtime normalization. Anything
// else — trailing unsupported text, an impossible calendar or clock value,
// or semantics that contradict the raw shape — fails the import retryably
// before any canonical write.
function resolveJunctionTemporalFeatureInstant(
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  timeZone: string,
  diagnostic: Omit<
    JunctionCalendarRefreshNormalizationDiagnostic,
    "reason"
  >,
): string | null {
  const raw = timestamp.observedAtRaw?.trim();
  if (!raw) {
    throw junctionCalendarRefreshNormalizationError(
      "temporal.timestamp_missing_or_non_string",
      diagnostic,
    );
  }
  const parsed = parseJunctionCompleteDayTimestamp(raw);
  if (!parsed) {
    throw junctionCalendarRefreshNormalizationError("temporal.timestamp_invalid", diagnostic);
  }
  if (parsed.kind === "date-only") {
    if (timestamp.timestampSemantics !== "floating") {
      throw junctionCalendarRefreshNormalizationError(
        "temporal.timestamp_semantics_mismatch",
        diagnostic,
      );
    }
    return null;
  }
  if (parsed.kind === "absolute") {
    if (timestamp.timestampSemantics === "floating") {
      throw junctionCalendarRefreshNormalizationError(
        "temporal.timestamp_semantics_mismatch",
        diagnostic,
      );
    }
    return parsed.instant;
  }
  if (timestamp.timestampSemantics !== "floating") {
    throw junctionCalendarRefreshNormalizationError(
      "temporal.timestamp_semantics_mismatch",
      diagnostic,
    );
  }
  const [year, month, day] = parsed.dayKey.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const { hour, minute, second } = parsed;
  const targetPseudoMs = Date.UTC(year, month - 1, day, hour, minute, second);
  // Enumerate the bounded candidate instants implied by the zone's offsets
  // around the target wall clock and require exactly one to display it: a
  // spring-forward gap yields zero matches and a fall-back overlap yields
  // two, and both fail retryably instead of silently picking one DST fold.
  const candidateOffsets = new Set<number>();
  for (const probeMs of [targetPseudoMs - 86_400_000, targetPseudoMs, targetPseudoMs + 86_400_000]) {
    const parts = formatTimeZoneDateTimeParts(probeMs, timeZone);
    candidateOffsets.add(
      Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
        - probeMs,
    );
  }
  const matches = [...candidateOffsets]
    .map((offsetMs) => targetPseudoMs - offsetMs)
    .filter((candidateMs) => {
      const resolved = formatTimeZoneDateTimeParts(candidateMs, timeZone);
      return resolved.year === year
        && resolved.month === month
        && resolved.day === day
        && resolved.hour === hour
        && resolved.minute === minute
        && resolved.second === second;
    });
  if (matches.length !== 1 || matches[0] === undefined) {
    throw junctionCalendarRefreshNormalizationError(
      "temporal.local_time_ambiguous_or_nonexistent",
      diagnostic,
    );
  }
  return new Date(matches[0] + parsed.millisecond).toISOString();
}

function withJunctionCompactTimeseriesMetadata(
  resource: string,
  artifact: DeviceEvidencePartPayload | null,
  resourceCategory:
    | "timeseries_daily_aggregate"
    | "timeseries_feature_envelope"
    | "timeseries_feature_aggregate"
    | "timeseries_reading" = "timeseries_daily_aggregate",
): DeviceEvidencePartPayload | null {
  if (!artifact) {
    return null;
  }

  return {
    ...artifact,
    metadata: {
      artifactClass: resourceCategory === "timeseries_reading"
        ? "compact_provider_timeseries_reading"
        : resourceCategory === "timeseries_feature_envelope"
          ? "compact_provider_timeseries_feature_envelope"
          : "compact_provider_timeseries_aggregate",
      provider: "junction",
      resource,
      resourceCategory,
      retentionClass: "provider_evidence",
    },
  };
}

function pushJunctionDailyTimeseriesObservation(
  context: NormalizationContext,
  aggregate: JunctionDailyTimeseriesAggregate,
  observation: {
    confidence?: "low" | "medium";
    metric: string;
    qualifiers?: JunctionTemporalFeatureObservationQualifiers;
    title: string;
    unit: string;
    value: number;
  },
): void {
  const metric = resolveJunctionHrvMetric(
    observation.metric,
    aggregate.resourceContext.sourceProviderSlug,
  );
  const timestamp = withTimestampOverride(aggregate.timestamp, {
    occurredAt: aggregate.lastSampleAt,
    recordedAt: aggregate.lastRecordedAt,
    dayKey: aggregate.dayKey,
    observedAtRaw: `${aggregate.dayKey}:${aggregate.resourceContext.resource}:daily`,
  });
  const legacyExternalRefs = legacyJunctionDailyTimeseriesAggregateExternalRefs(
    aggregate,
    observation.metric,
  );
  const dataOrigin = buildDataOrigin(aggregate.entry, aggregate.resourceContext, timestamp);

  context.events.push(stripUndefined({
    kind: "observation",
    occurredAt: aggregate.lastSampleAt,
    recordedAt: aggregate.lastRecordedAt,
    dayKey: aggregate.dayKey,
    timeZone: aggregate.timeZone,
    source: "device",
    title: resolveJunctionHrvTitle(metric, observation.title),
    evidenceRoles: [aggregate.evidencePartRole],
    externalRef: observation.qualifiers
      ? buildJunctionTemporalFeatureExternalRef(context, aggregate, observation.metric)
      : makeJunctionExternalRef(
          aggregate.resourceContext,
          aggregate.entry,
          timestamp,
          observation.metric,
        ),
    legacyExternalRefs: legacyExternalRefs.length > 0 ? legacyExternalRefs : undefined,
    dataOrigin: observation.confidence
      ? { ...dataOrigin, originConfidence: observation.confidence }
      : dataOrigin,
    fields: {
      metric,
      observationGrain: "summary",
      ...(observation.qualifiers ? { qualifiers: observation.qualifiers } : {}),
      value: roundJunctionDailyAggregateValue(observation.value),
      unit: observation.unit,
    },
  }));
}

function buildJunctionTemporalFeatureExternalRef(
  context: NormalizationContext,
  aggregate: JunctionDailyTimeseriesAggregate,
  metric: string,
): DeviceExternalRefPayload {
  const sourceDay = context.temporalFeatureSourceDay;
  if (!sourceDay) {
    throw new TypeError("Junction temporal feature authority is missing.");
  }
  const resource = aggregate.resourceContext.resource;
  const sourceFacet = shortHash([
    aggregate.resourceContext.sourceProviderSlug,
    aggregate.resourceContext.origin.sourceType ?? "",
    aggregate.resourceContext.origin.sourceInstanceId ?? "",
  ]);
  const facet = `temporal-${sourceFacet}-${metric}`;
  const currentFacets = context.temporalFeatureCurrentFacetsByResource.get(resource)
    ?? new Set<string>();
  currentFacets.add(facet);
  context.temporalFeatureCurrentFacetsByResource.set(resource, currentFacets);
  // Temporal facets follow the repository's unversioned complete-set
  // reconciliation: the import wall clock is not a source version, so an
  // unchanged replacement set collapses as a no-op on the canonical event
  // spine while growth, change, removal, and reassertion reconcile through
  // the serialized authoritative-set seam in arrival order.
  return {
    system: "junction",
    resourceType: "junction-timeseries-temporal-day",
    resourceId: junctionTemporalFeatureResourceId(context, resource, sourceDay.dayKey),
    facet,
  };
}

function finalizeJunctionTemporalAuthoritativeSets(context: NormalizationContext): void {
  const sourceDay = context.temporalFeatureSourceDay;
  if (!sourceDay) {
    return;
  }
  for (const resource of [...new Set(sourceDay.resources)].sort()) {
    if (
      !isJunctionTemporalFeatureResource(resource)
      || (resource === "blood_oxygen" && context.hasZeroBloodOxygenSample)
    ) {
      continue;
    }
    context.authoritativeEventSets.push({
      system: "junction",
      resourceType: "junction-timeseries-temporal-day",
      resourceId: junctionTemporalFeatureResourceId(context, resource, sourceDay.dayKey),
      version: sourceDay.revisionAt,
      facetPrefixes: ["temporal"],
      currentFacets: [...(context.temporalFeatureCurrentFacetsByResource.get(resource) ?? [])]
        .sort(),
    });
  }
}

function junctionTemporalFeatureResourceId(
  context: NormalizationContext,
  resource: string,
  dayKey: string,
): string {
  const connectionId = context.temporalFeatureSourceDay?.connectionId;
  if (!connectionId) {
    throw new TypeError("Junction temporal feature connection identity is missing.");
  }
  return shortHash([connectionId, resource, dayKey]);
}

function legacyJunctionDailyTimeseriesAggregateExternalRefs(
  aggregate: JunctionDailyTimeseriesAggregate,
  metric: string,
): DeviceExternalRefPayload[] {
  if (aggregate.legacyDayKeys.size === 0) {
    return [];
  }

  return [...aggregate.legacyDayKeys].sort().map((legacyDayKey) =>
    makeJunctionExternalRef(
      aggregate.resourceContext,
      aggregate.entry,
      withTimestampOverride(aggregate.timestamp, {
        occurredAt: aggregate.lastSampleAt,
        recordedAt: aggregate.lastRecordedAt,
        dayKey: legacyDayKey,
        observedAtRaw: `${legacyDayKey}:${aggregate.resourceContext.resource}:daily`,
      }),
      metric,
    )
  );
}

function pushJunctionTimeseriesFeatureEnvelope(
  context: NormalizationContext,
  aggregate: JunctionDailyTimeseriesAggregate,
  resource: Exclude<JunctionDenseFidelityResource, "blood_oxygen">,
): void {
  const policy = getJunctionDenseFidelityPolicy(resource);
  const { envelope, facts } = deriveJunctionTimeseriesFeatureEnvelope(
    resource,
    aggregate.fidelitySamples,
  );
  const featureSampleTimes = aggregate.fidelitySamples
    .map((sample) => sample.observedAtMs)
    .sort((left, right) => left - right);
  const firstFeatureSampleAt = featureSampleTimes[0];
  const lastFeatureSampleAt = featureSampleTimes[featureSampleTimes.length - 1];
  const identityHash = shortHash([
    policy.identityVersion,
    aggregate.resourceContext.resourceSlug,
    aggregate.resourceContext.sourceProviderSlug,
    aggregate.resourceContext.origin.sourceType ?? "",
    aggregate.resourceContext.origin.sourceInstanceId ?? "",
    aggregate.dayKey,
  ]);
  const resourceId = `${aggregate.resourceContext.resourceSlug}-${identityHash}`;
  const role = [
    `junction-timeseries-features-${aggregate.resourceContext.resourceSlug}`,
    aggregate.dayKey,
    identityHash,
  ].join(":");

  pushEvidencePart(
    context.evidenceParts,
    withJunctionCompactTimeseriesMetadata(
      resource,
      createEvidencePart(
        role,
        `${role}.json`,
        stripUndefined({
          ...envelope,
          provider: "junction",
          resource,
          dayKey: aggregate.dayKey,
          sourceProviderSlug: aggregate.resourceContext.sourceProviderSlug,
          sourceType: aggregate.resourceContext.origin.sourceType,
          sourceInstanceId: aggregate.resourceContext.origin.sourceInstanceId,
          firstSampleAt: firstFeatureSampleAt === undefined
            ? undefined
            : new Date(firstFeatureSampleAt).toISOString(),
          lastSampleAt: lastFeatureSampleAt === undefined
            ? undefined
            : new Date(lastFeatureSampleAt).toISOString(),
          duplicateSampleCount: aggregate.duplicateSampleCount > 0
            ? aggregate.duplicateSampleCount
            : undefined,
        }),
      ),
      "timeseries_feature_envelope",
    ),
  );

  const timestamp = withTimestampOverride(aggregate.timestamp, {
    occurredAt: aggregate.lastSampleAt,
    recordedAt: aggregate.lastRecordedAt,
    dayKey: aggregate.dayKey,
    observedAtRaw: `${aggregate.dayKey}:${resource}:features:${policy.policyVersion}`,
  });
  context.events.push(stripUndefined({
    kind: "measurement",
    occurredAt: aggregate.lastSampleAt,
    recordedAt: aggregate.lastRecordedAt,
    dayKey: aggregate.dayKey,
    timeZone: aggregate.timeZone,
    source: "device",
    title: `Junction ${resource.replaceAll("_", " ")} temporal features`,
    evidenceRoles: [role],
    externalRef: makeProviderExternalRef(
      "junction",
      aggregate.resourceContext.externalRefResourceType,
      resourceId,
      undefined,
      "features",
    ),
    dataOrigin: buildDataOrigin(
      aggregate.entry,
      aggregate.resourceContext,
      timestamp,
      { normalizerVersion: policy.policyVersion },
    ),
    fields: {
      measurements: facts.map((fact) => ({
        metric: fact.metric,
        value: fact.value,
        unit: fact.unit,
        qualifiers: {
          "feature-policy-version": policy.policyVersion,
        },
      })),
    },
  }));
}

// Dense timeseries streams never retain provider rows. They collapse into one
// provider-partitioned feature artifact per UTC hour. The import owner commits
// closed UTC-day snapshots, so an hour is the broadest feature bucket whose
// completeness is provable without persisted cross-window aggregation state.
function pushJunctionFeatureTimeseriesObservations(
  payload: unknown,
  resource: string,
  resourceSlug: string,
  context: NormalizationContext,
  descriptor: JunctionFeatureTimeseriesDescriptor,
): void {
  const aggregates = buildJunctionFeatureTimeseriesAggregates({
    context,
    descriptor,
    payload,
    resource,
    resourceSlug,
  });

  if (aggregates.length === 0) {
    const role = `junction-timeseries-feature-${resourceSlug}:no-valid-samples`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          {
            schema: "junction.timeseries_feature_aggregate.v1",
            provider: "junction",
            resource,
            sampleCount: 0,
            status: "no_valid_samples",
          },
        ),
        "timeseries_feature_aggregate",
      ),
    );
    return;
  }

  for (const aggregate of aggregates) {
    const role = `${aggregate.evidencePartRole}:${aggregate.bucketKind}:${shortHash([
      aggregate.resourceContext.externalRefResourceType,
      aggregate.resourceContext.origin.sourceType ?? "",
      aggregate.resourceContext.origin.sourceInstanceId ?? "",
      aggregate.bucketIdentity,
    ])}`;
    aggregate.evidencePartRole = role;

    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          stripUndefined({
            schema: "junction.timeseries_feature_aggregate.v1",
            provider: "junction",
            resource,
            bucketKind: aggregate.bucketKind,
            bucketStartAt: aggregate.bucketStartAt,
            bucketEndAt: aggregate.bucketEndAt,
            dayKey: aggregate.dayKey,
            sourceProviderSlug: aggregate.resourceContext.sourceProviderSlug,
            sourceType: aggregate.resourceContext.origin.sourceType,
            sourceInstanceId: aggregate.resourceContext.origin.sourceInstanceId,
            sampleCount: aggregate.sampleCount,
            firstSampleAt: aggregate.firstSampleAt,
            lastSampleAt: aggregate.lastSampleAt,
            lastRecordedAt: aggregate.lastRecordedAt,
            sumValue: roundJunctionDailyAggregateValue(aggregate.sum),
            meanValue: roundJunctionDailyAggregateValue(aggregate.sum / aggregate.sampleCount),
            minValue: roundJunctionDailyAggregateValue(aggregate.minValue),
            maxValue: roundJunctionDailyAggregateValue(aggregate.maxValue),
            unit: descriptor.unit,
          }),
        ),
        "timeseries_feature_aggregate",
      ),
    );

    for (const observation of descriptor.observations) {
      pushJunctionFeatureTimeseriesObservation(
        context,
        aggregate,
        observation,
        descriptor.unit,
      );
    }
  }
}

function buildJunctionFeatureTimeseriesAggregates(input: {
  context: NormalizationContext;
  descriptor: JunctionFeatureTimeseriesDescriptor;
  payload: unknown;
  resource: string;
  resourceSlug: string;
}): JunctionFeatureTimeseriesAggregate[] {
  const evidencePartRole = `junction-timeseries-feature-${input.resourceSlug}`;
  const aggregates = new Map<string, JunctionFeatureTimeseriesAggregate>();
  const timestampPaths = usesJunctionTimeseriesIntervalStartOwnership(
    resolveJunctionTimeseriesResourcePolicy(input.resource),
  )
    ? JUNCTION_INTERVAL_START_OWNED_TIMESTAMP_PATHS
    : JUNCTION_RECORD_TIMESTAMP_PATHS;

  for (const [index, { entry, originFallback }] of timeseriesResourceEntries(input.payload).entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource: input.resource,
      resourceSlug: input.resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: evidencePartRole,
      context: input.context,
    });
    if (!resourceContext) {
      continue;
    }

    const value = input.descriptor.normalizeValue(
      firstNumberFromPaths(entry, input.descriptor.valuePaths),
      entry,
    );
    const rawSampleAt = firstValueFromPaths(entry, timestampPaths);
    const sampleAt = resolveSafeTimestamp(rawSampleAt, resourceContext.sourceProviderSlug);
    if (value === undefined || !sampleAt) {
      continue;
    }

    const timestamp = resolveRecordTimestamp(
      entry,
      input.context,
      resourceContext.sourceProviderSlug,
      timestampPaths,
    );
    const dayKey = extractIsoDatePrefix(sampleAt) ?? undefined;
    if (!dayKey) {
      continue;
    }

    const bucket = resolveJunctionFeatureTimeseriesBucket(sampleAt);
    const key = [
      resourceContext.externalRefResourceType,
      resourceContext.origin.sourceType ?? "",
      resourceContext.origin.sourceInstanceId ?? "",
      bucket.kind,
      bucket.identity,
    ].join("\u0000");
    const existing = aggregates.get(key);
    const recordedAt = timestamp.recordedAt ?? sampleAt;
    const timeZone = "UTC";

    if (!existing) {
      aggregates.set(key, {
        bucketEndAt: bucket.endAt,
        bucketIdentity: bucket.identity,
        bucketKind: bucket.kind,
        bucketStartAt: bucket.startAt,
        dayKey,
        entry,
        evidencePartRole,
        firstSampleAt: sampleAt,
        lastRecordedAt: recordedAt,
        lastSampleAt: sampleAt,
        maxValue: value,
        minValue: value,
        resourceContext,
        sampleCount: 1,
        sum: value,
        timestamp,
        timeZone,
      });
      continue;
    }

    existing.sampleCount += 1;
    existing.sum += value;
    existing.bucketStartAt = earlierIsoTimestamp(existing.bucketStartAt, bucket.startAt);
    existing.bucketEndAt = laterIsoTimestamp(existing.bucketEndAt, bucket.endAt);
    if (value < existing.minValue) {
      existing.minValue = value;
    }
    if (value > existing.maxValue) {
      existing.maxValue = value;
    }
    if (sampleAt < existing.firstSampleAt) {
      existing.firstSampleAt = sampleAt;
    }
    if (sampleAt >= existing.lastSampleAt) {
      existing.dayKey = dayKey;
      existing.entry = entry;
      existing.lastRecordedAt = recordedAt;
      existing.lastSampleAt = sampleAt;
      existing.timestamp = timestamp;
      existing.timeZone = timeZone;
    }
  }

  return [...aggregates.values()].sort(compareJunctionFeatureTimeseriesAggregates);
}

function resolveJunctionFeatureTimeseriesBucket(
  sampleAt: string,
): {
  endAt: string;
  identity: string;
  kind: "hour";
  startAt: string;
} {
  const hourStartMs = Math.floor(Date.parse(sampleAt) / 3_600_000) * 3_600_000;
  const startAt = new Date(hourStartMs).toISOString();
  return {
    endAt: new Date(hourStartMs + 3_600_000).toISOString(),
    identity: startAt,
    kind: "hour",
    startAt,
  };
}

function pushJunctionFeatureTimeseriesObservation(
  context: NormalizationContext,
  aggregate: JunctionFeatureTimeseriesAggregate,
  observation: JunctionFeatureTimeseriesObservationDescriptor,
  unit: string,
): void {
  const value = junctionFeatureTimeseriesStatisticValue(aggregate, observation.statistic);
  const resourceId = `${aggregate.resourceContext.resourceSlug}-${shortHash([
    aggregate.resourceContext.externalRefResourceType,
    aggregate.resourceContext.origin.sourceType ?? "",
    aggregate.resourceContext.origin.sourceInstanceId ?? "",
    aggregate.bucketKind,
    aggregate.bucketIdentity,
  ])}`;
  const timestamp = withTimestampOverride(aggregate.timestamp, {
    occurredAt: aggregate.lastSampleAt,
    recordedAt: aggregate.lastRecordedAt,
    dayKey: aggregate.dayKey,
  });

  context.events.push(stripUndefined({
    kind: "observation",
    occurredAt: aggregate.lastSampleAt,
    recordedAt: aggregate.lastRecordedAt,
    dayKey: aggregate.dayKey,
    timeZone: aggregate.timeZone,
    source: "device",
    title: observation.title,
    evidenceRoles: [aggregate.evidencePartRole],
    externalRef: makeProviderExternalRef(
      "junction",
      aggregate.resourceContext.externalRefResourceType,
      resourceId,
      undefined,
      observation.metric,
    ),
    dataOrigin: buildDataOrigin(aggregate.entry, aggregate.resourceContext, timestamp),
    fields: {
      metric: observation.metric,
      // Hour aggregates are compact derived features, not competing
      // representations of one provider day. Keeping them non-summary stops
      // daily and sleep selectors from promoting a single bucket as a day fact.
      observationGrain: "derived_fact",
      value: roundJunctionDailyAggregateValue(value),
      unit,
    },
  }));
}

function pushJunctionSparseIntervalReadings(
  payload: unknown,
  resource: JunctionSparseIntervalResource,
  resourceSlug: string,
  context: NormalizationContext,
  descriptor: JunctionDailyTimeseriesDescriptor,
): ReadonlyMap<string, JunctionSparseIntervalReading> {
  const policy = getJunctionSparseIntervalPolicy(resource);
  const entries = timeseriesResourceEntries(payload);
  assertJunctionTimeseriesResponseBound(resource, entries.length);
  const readingsByIdentity = new Map<string, JunctionSparseIntervalReading>();

  for (const [index, { entry, originFallback }] of entries.entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource,
      resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: `junction-timeseries-reading-${resourceSlug}`,
      context,
    });
    if (!resourceContext) continue;

    const providerValue = finiteNumber(firstValueFromPaths(entry, descriptor.valuePaths));
    const value = descriptor.normalizeValue(providerValue, entry);
    const startRaw = firstStringFromPaths(entry, JUNCTION_INTERVAL_START_TIMESTAMP_PATHS);
    const endRaw = firstStringFromPaths(entry, JUNCTION_INTERVAL_END_TIMESTAMP_PATHS);
    const startAt = resolveSafeTimestamp(startRaw);
    const endAt = resolveSafeTimestamp(endRaw);
    if (
      providerValue === undefined
      || value === undefined
      || !startRaw
      || !endRaw
      || !startAt
      || !endAt
      || Date.parse(endAt) < Date.parse(startAt)
    ) {
      continue;
    }

    const timestamp = resolveJunctionSparseIntervalTimestamp(
      entry,
      startRaw,
      context,
      resourceContext.sourceProviderSlug,
    );
    const dayKey = resolveJunctionTimeseriesAggregateDayKey(
      entry,
      timestamp,
      startAt,
      context.defaultTimeZone,
    );
    if (!dayKey) continue;

    const providerUnit = trimOptionalToLength(
      firstStringFromPaths(entry, JUNCTION_INTERVAL_UNIT_PATHS),
      160,
    );
    const explicitId = firstStringFromPaths(entry, JUNCTION_TIMESERIES_RECORD_ID_PATHS);
    const externalIdentityHash = shortHash(explicitId
      ? [
          policy.identityVersion,
          resourceSlug,
          resourceContext.sourceProviderSlug,
          resourceContext.origin.sourceType ?? "",
          resourceContext.origin.sourceInstanceId ?? "",
          explicitId,
        ]
      : [
          policy.identityVersion,
          resourceSlug,
          resourceContext.sourceProviderSlug,
          resourceContext.origin.sourceType ?? "",
          resourceContext.origin.sourceInstanceId ?? "",
          startAt,
          endAt,
          providerValue,
          providerUnit ?? "",
        ]);
    const fidelityRecordKey = buildJunctionTimeseriesFidelityRecordKey({
      entry,
      providerUnit,
      providerValue,
      resource,
      resourceContext,
      timestamp,
    });
    const durationSeconds = Number(((Date.parse(endAt) - Date.parse(startAt)) / 1000).toFixed(3));
    const candidate: JunctionSparseIntervalReading = {
      contentFingerprint: fidelityRecordKey,
      dayKey,
      durationSeconds,
      endAt,
      entry,
      fidelityRecordKey,
      externalIdentityHash,
      providerUnit,
      providerValue,
      recordedAt: timestamp.recordedAt,
      resourceContext,
      startAt,
      sourceVersion: explicitId
        ? resolveJunctionExplicitSourceVersion(entry, resourceContext.sourceProviderSlug)
        : undefined,
      stableIdentity: explicitId !== undefined,
      timestamp,
      timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
      value,
    };
    const existing = readingsByIdentity.get(externalIdentityHash);
    readingsByIdentity.set(
      externalIdentityHash,
      existing && explicitId
        ? selectJunctionAuthoritativeRevision(resource, existing, candidate)
        : existing ?? candidate,
    );
  }

  const readings = [...readingsByIdentity.values()].sort(compareJunctionSparseIntervalReadingOrder);
  const sourceDayCounts = new Map<string, number>();
  for (const reading of readings) {
    const sourceDayKey = [
      reading.resourceContext.externalRefResourceType,
      reading.resourceContext.origin.sourceType ?? "",
      reading.resourceContext.origin.sourceInstanceId ?? "",
      reading.dayKey,
    ].join("\u0000");
    const sourceDayCount = (sourceDayCounts.get(sourceDayKey) ?? 0) + 1;
    assertJunctionTimeseriesSourceDayBound(resource, sourceDayCount);
    sourceDayCounts.set(sourceDayKey, sourceDayCount);
    pushJunctionSparseIntervalReading(context, resource, resourceSlug, reading);
  }
  return new Map(readings.map((reading) => [reading.fidelityRecordKey, reading]));
}

function resolveJunctionSparseIntervalTimestamp(
  entry: PlainObject,
  startRaw: string,
  context: Pick<NormalizationContext, "importedAt" | "windowEnd" | "windowStart">,
  sourceProviderSlug: string,
): ReturnType<typeof resolveRecordTimestamp> {
  const startAt = resolveSafeTimestamp(startRaw);
  const timestamp = resolveRecordTimestamp(
    { ...entry, observedAtRaw: startRaw },
    context,
    sourceProviderSlug,
  );
  return startAt
    ? withTimestampOverride(timestamp, {
        occurredAt: startAt,
        recordedAt: timestamp.recordedAt ?? startAt,
        observedAtRaw: startRaw,
        timestampSemantics: inferTimestampSemantics(startRaw),
      })
    : timestamp;
}

function compareJunctionSparseIntervalReadingOrder(
  left: JunctionSparseIntervalReading,
  right: JunctionSparseIntervalReading,
): number {
  return left.startAt.localeCompare(right.startAt)
    || left.endAt.localeCompare(right.endAt)
    || left.resourceContext.sourceProviderSlug.localeCompare(right.resourceContext.sourceProviderSlug)
    || left.externalIdentityHash.localeCompare(right.externalIdentityHash);
}

function pushJunctionSparseIntervalReading(
  context: NormalizationContext,
  resource: JunctionSparseIntervalResource,
  resourceSlug: string,
  reading: JunctionSparseIntervalReading,
): void {
  const policy = getJunctionSparseIntervalPolicy(resource);
  const role = `junction-timeseries-reading-${resourceSlug}:${reading.dayKey}:${reading.externalIdentityHash}`;
  const externalRefUpdatePolicy: DeviceEventPayload["externalRefUpdatePolicy"] =
    reading.sourceVersion ? undefined : "immutable";

  pushEvidencePart(
    context.evidenceParts,
    withJunctionCompactTimeseriesMetadata(
      resource,
      createEvidencePart(
        role,
        `${role}.json`,
        stripUndefined({
          schema: "junction.interval_reading.v1",
          policyVersion: policy.policyVersion,
          provider: "junction",
          resource,
          dayKey: reading.dayKey,
          sourceProviderSlug: reading.resourceContext.sourceProviderSlug,
          sourceType: reading.resourceContext.origin.sourceType,
          sourceInstanceId: reading.resourceContext.origin.sourceInstanceId,
          startAt: reading.startAt,
          endAt: reading.endAt,
          durationSeconds: reading.durationSeconds,
          providerValue: reading.providerValue,
          providerUnit: reading.providerUnit,
          value: reading.value,
          unit: policy.unit,
          recordedAt: reading.recordedAt,
        }),
      ),
      "timeseries_reading",
    ),
  );

  context.events.push(stripUndefined({
    kind: "measurement",
    occurredAt: reading.startAt,
    recordedAt: reading.recordedAt,
    dayKey: reading.dayKey,
    timeZone: reading.timeZone,
    source: "device",
    title: policy.title,
    evidenceRoles: [role],
    externalRef: makeProviderExternalRef(
      "junction",
      reading.resourceContext.externalRefResourceType,
      `${resourceSlug}-${reading.externalIdentityHash}`,
      reading.sourceVersion,
      "interval",
    ),
    externalRefUpdatePolicy,
    dataOrigin: buildDataOrigin(
      reading.entry,
      reading.resourceContext,
      reading.timestamp,
      { normalizerVersion: policy.policyVersion },
    ),
    fields: {
      measurements: [{
        metric: policy.metric,
        value: reading.value,
        unit: policy.unit,
        qualifiers: stripUndefined({
          "interval-start-at": reading.startAt,
          "interval-end-at": reading.endAt,
          "interval-duration-seconds": reading.durationSeconds,
          "provider-unit": reading.providerUnit,
        }),
      }],
    },
  }));
}

function junctionFeatureTimeseriesStatisticValue(
  aggregate: JunctionFeatureTimeseriesAggregate,
  statistic: JunctionFeatureTimeseriesObservationDescriptor["statistic"],
): number {
  switch (statistic) {
    case "min":
      return aggregate.minValue;
    case "max":
      return aggregate.maxValue;
    case "sum":
      return aggregate.sum;
    case "mean":
      return aggregate.sum / aggregate.sampleCount;
  }
}

function compareJunctionFeatureTimeseriesAggregates(
  left: JunctionFeatureTimeseriesAggregate,
  right: JunctionFeatureTimeseriesAggregate,
): number {
  return left.bucketStartAt.localeCompare(right.bucketStartAt)
    || left.resourceContext.sourceProviderSlug.localeCompare(right.resourceContext.sourceProviderSlug)
    || (left.resourceContext.origin.sourceType ?? "").localeCompare(right.resourceContext.origin.sourceType ?? "")
    || (left.resourceContext.origin.sourceInstanceId ?? "").localeCompare(right.resourceContext.origin.sourceInstanceId ?? "")
    || left.bucketKind.localeCompare(right.bucketKind)
    || left.bucketIdentity.localeCompare(right.bucketIdentity);
}

// Sparse paired blood-pressure readings land as-is: one canonical
// `measurement` event (systolic + diastolic mmHg entries, so both flow into
// the existing blood-pressure catalog metrics) plus one compact per-reading
// evidence part (~350 B; readings arrive 10s-100s per member-year).
function pushJunctionBloodPressureReadings(
  payload: unknown,
  resource: string,
  resourceSlug: string,
  context: NormalizationContext,
): void {
  const baseArtifactRole = `junction-timeseries-reading-${resourceSlug}`;
  let readingCount = 0;
  const seenReadingIdentityHashes = new Set<string>();

  for (const [index, { entry, originFallback }] of timeseriesResourceEntries(payload).entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource,
      resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: baseArtifactRole,
      context,
    });

    if (!resourceContext) {
      continue;
    }

    const systolic = normalizeSystolicMmHg(firstNumberFromPaths(entry, JUNCTION_BLOOD_PRESSURE_SYSTOLIC_PATHS));
    const diastolic = normalizeDiastolicMmHg(firstNumberFromPaths(entry, JUNCTION_BLOOD_PRESSURE_DIASTOLIC_PATHS));
    const timestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
    const occurredAt = timestamp.occurredAt ?? timestamp.recordedAt;
    const dayKey = resolveJunctionTimeseriesAggregateDayKey(entry, timestamp, occurredAt, context.defaultTimeZone);

    if (systolic === undefined || diastolic === undefined || systolic <= diastolic || !occurredAt || !dayKey) {
      continue;
    }

    // A stable provider row id is the primary reading identity (mirroring
    // the fetch-side dedupe key): two distinct readings with the same
    // timestamp AND the same values must not collapse when the provider
    // distinguishes them. Without an id, the identity includes the paired
    // values so same-second readings from coarse-timestamp providers never
    // collapse, while true duplicate deliveries still merge via externalRef.
    const readingIdentityHash = buildJunctionBloodPressureReadingIdentityHash({
      diastolic,
      entry,
      occurredAt,
      resourceContext,
      resourceSlug,
      systolic,
      timestamp,
    });
    // Exact in-payload duplicates are skipped and the raw role is derived
    // from the same stable identity as the event externalRef (never the
    // payload index), so replays and reorderings stage identical evidence
    // instead of minting new artifacts for an event core already dedupes.
    if (seenReadingIdentityHashes.has(readingIdentityHash)) {
      continue;
    }
    seenReadingIdentityHashes.add(readingIdentityHash);
    readingCount += 1;
    const role = `${baseArtifactRole}:${dayKey}:${readingIdentityHash}`;

    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          stripUndefined({
            schema: "junction.blood_pressure_reading.v1",
            provider: "junction",
            resource,
            dayKey,
            sourceProviderSlug: resourceContext.sourceProviderSlug,
            sourceType: resourceContext.origin.sourceType,
            sourceInstanceId: resourceContext.origin.sourceInstanceId,
            occurredAt,
            recordedAt: timestamp.recordedAt,
            systolic,
            diastolic,
            unit: "mmHg",
          }),
        ),
        "timeseries_reading",
      ),
    );

    context.events.push(stripUndefined({
      kind: "measurement",
      occurredAt,
      recordedAt: timestamp.recordedAt,
      dayKey,
      timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
      source: "device",
      title: "Junction blood pressure",
      evidenceRoles: [role],
      externalRef: makeProviderExternalRef(
        "junction",
        resourceContext.externalRefResourceType,
        `${resourceSlug}-${readingIdentityHash}`,
        undefined,
        "blood-pressure",
      ),
      dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
      fields: {
        measurements: [
          { metric: "systolic-blood-pressure", value: systolic, unit: "mmHg" },
          { metric: "diastolic-blood-pressure", value: diastolic, unit: "mmHg" },
        ],
      },
    }));
  }

  if (readingCount === 0) {
    const role = `${baseArtifactRole}:no-valid-samples`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          {
            schema: "junction.blood_pressure_reading.v1",
            provider: "junction",
            resource,
            readingCount: 0,
            status: "no_valid_samples",
          },
        ),
        "timeseries_reading",
      ),
    );
  }
}

// Sparse weight readings use the same canonical measurement path as
// other queryable body measurements. Each accepted reading retains only one
// compact evidence record and a replay-stable external reference.
function pushJunctionWeightReadings(
  payload: unknown,
  resource: string,
  resourceSlug: string,
  context: NormalizationContext,
): void {
  const baseArtifactRole = `junction-timeseries-reading-${resourceSlug}`;
  const seenReadingIdentityHashes = new Set<string>();
  let readingCount = 0;

  for (const [index, { entry, originFallback }] of timeseriesResourceEntries(payload).entries()) {
    const resourceContext = buildResourceContext({
      entry,
      originFallback,
      resource,
      resourceSlug,
      identityKind: "timeseries",
      index,
      fallbackArtifactRole: baseArtifactRole,
      context,
    });
    if (!resourceContext) {
      continue;
    }

    const { providerReadingId, weightKilograms } =
      resolveJunctionWeightProviderRecordIdentity(entry);
    const rawOccurredAt = firstStringFromPaths(entry, ["timestamp"]);
    const timestampSemantics = inferTimestampSemantics(rawOccurredAt);
    const occurredAt = resolveSafeTimestamp(rawOccurredAt, resourceContext.sourceProviderSlug);
    if (
      weightKilograms === undefined
      || !occurredAt
      || (timestampSemantics !== "utc" && timestampSemantics !== "offset")
    ) {
      continue;
    }

    const timestamp = withTimestampOverride(
      resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug),
      {
        occurredAt,
        dayKey: resolveJunctionLocalDayKey(
          entry,
          rawOccurredAt,
          occurredAt,
          timestampSemantics,
        ),
        observedAtRaw: rawOccurredAt,
        timestampSemantics,
      },
    );
    const dayKey = resolveJunctionTimeseriesAggregateDayKey(
      entry,
      timestamp,
      occurredAt,
      context.defaultTimeZone,
    );
    if (!dayKey) {
      continue;
    }

    const readingIdentityHash = providerReadingId
      ? shortHash([
          resourceSlug,
          resourceContext.sourceProviderSlug,
          resourceContext.origin.sourceType ?? "",
          resourceContext.origin.sourceInstanceId ?? "",
          providerReadingId,
        ])
      : shortHash([
          resourceSlug,
          resourceContext.sourceProviderSlug,
          resourceContext.origin.sourceType ?? "",
          resourceContext.origin.sourceInstanceId ?? "",
          occurredAt,
        ]);
    if (seenReadingIdentityHashes.has(readingIdentityHash)) {
      continue;
    }
    seenReadingIdentityHashes.add(readingIdentityHash);
    readingCount += 1;

    const role = `${baseArtifactRole}:${dayKey}:${readingIdentityHash}`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          stripUndefined({
            schema: "junction.weight_reading.v1",
            provider: "junction",
            resource,
            dayKey,
            sourceProviderSlug: resourceContext.sourceProviderSlug,
            sourceType: resourceContext.origin.sourceType,
            sourceInstanceId: resourceContext.origin.sourceInstanceId,
            providerReadingId,
            occurredAt,
            recordedAt: timestamp.recordedAt,
            weightKilograms,
            unit: "kg",
          }),
        ),
        "timeseries_reading",
      ),
    );

    context.events.push(stripUndefined({
      kind: "measurement",
      occurredAt,
      recordedAt: timestamp.recordedAt,
      dayKey,
      timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
      source: "device",
      title: "Junction body weight",
      evidenceRoles: [role],
      externalRef: makeProviderExternalRef(
        "junction",
        resourceContext.externalRefResourceType,
        `${resourceSlug}-${readingIdentityHash}`,
        undefined,
        "weight",
      ),
      dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
      fields: {
        measurements: [
          { metric: "weight", value: weightKilograms, unit: "kg" },
        ],
      },
    }));
  }

  if (readingCount === 0) {
    const role = `${baseArtifactRole}:no-valid-samples`;
    pushEvidencePart(
      context.evidenceParts,
      withJunctionCompactTimeseriesMetadata(
        resource,
        createEvidencePart(
          role,
          `${role}.json`,
          {
            schema: "junction.weight_reading.v1",
            provider: "junction",
            resource,
            readingCount: 0,
            status: "no_valid_samples",
          },
        ),
        "timeseries_reading",
      ),
    );
  }
}

function buildJunctionBloodPressureRepairStableExternalRefResourceId(
  entry: PlainObject,
  resourceContext: ResourceContext,
): string | null {
  const readingRowId = firstStringFromPaths(
    entry,
    ["id", "resourceId", "resource_id", "externalId", "external_id"],
  );
  if (!readingRowId) {
    return null;
  }

  return `${resourceContext.resourceSlug}-${shortHash([
    resourceContext.resourceSlug,
    resourceContext.sourceProviderSlug,
    resourceContext.origin.sourceType ?? "",
    resourceContext.origin.sourceInstanceId ?? "",
    readingRowId,
  ])}`;
}

function buildJunctionBloodPressureReadingIdentityHash(input: {
  diastolic: number;
  entry: PlainObject;
  occurredAt: string;
  resourceContext: ResourceContext;
  resourceSlug: string;
  systolic: number;
  timestamp: ReturnType<typeof resolveRecordTimestamp>;
}): string {
  const repairStableResourceId =
    buildJunctionBloodPressureRepairStableExternalRefResourceId(
      input.entry,
      input.resourceContext,
    );
  if (repairStableResourceId) {
    return repairStableResourceId.slice(`${input.resourceSlug}-`.length);
  }

  return shortHash([
    input.resourceSlug,
    input.resourceContext.sourceProviderSlug,
    input.resourceContext.origin.sourceType ?? "",
    input.resourceContext.origin.sourceInstanceId ?? "",
    input.timestamp.observedAtRaw ?? input.occurredAt,
    input.systolic,
    input.diastolic,
  ]);
}

// Expanded entries inherit collection wrappers; retaining those would copy the whole window.
function withoutCollectionWrappers(entry: PlainObject): PlainObject {
  const record = { ...entry };
  for (const key of JUNCTION_NESTED_RESOURCE_ENTRY_KEYS) {
    delete record[key];
  }
  return record;
}

function buildRawActivitySummaryRecord(entry: PlainObject, resourceContext: ResourceContext): PlainObject {
  return stripUndefined({
    ...asPlainObject(buildRawResourcePayload("activity", withoutCollectionWrappers(entry))),
    sourceProviderSlug: resourceContext.sourceProviderSlug,
    sourceType: resourceContext.origin.sourceType,
    sourceInstanceId: resourceContext.origin.sourceInstanceId,
  });
}

function buildRawResourcePayload(
  resource: string,
  payload: unknown,
  connectionsByKey?: ReadonlyMap<string, PlainObject>,
): unknown {
  if (resource === "menstrual_cycle") {
    return prepareJunctionMenstrualCycleSummary(payload, connectionsByKey).evidence;
  }

  if (resource === JUNCTION_NOTE_RESOURCE) {
    return sanitizeJunctionNoteRawValue(sanitizeJunctionRawPayload(payload));
  }

  const policy = resolveJunctionTimeseriesResourcePolicy(resource);
  if (resource === "electrocardiogram_voltage" || resource === "workout_stream") {
    return normalizeJunctionBoundedTimeseriesFeatures(resource, payload);
  }
  const sparseDescriptor = JUNCTION_SPARSE_TIMESERIES_DESCRIPTORS.get(resource);
  if (
    policy
    && (
      policy.normalizationMode === "sparse_alert"
      || policy.normalizationMode === "sparse_intervention"
      || policy.normalizationMode === "sparse_observation"
    )
  ) {
    return sparseDescriptor
      ? sanitizeJunctionSparseTimeseriesRawPayload(resource, payload, sparseDescriptor)
      : undefined;
  }
  if (
    policy?.normalizationMode === "daily_aggregate"
    && !JUNCTION_DAILY_TIMESERIES_DESCRIPTORS.has(resource)
  ) {
    return undefined;
  }
  if (
    policy?.normalizationMode === "hourly_or_session_feature"
    && !JUNCTION_FEATURE_TIMESERIES_DESCRIPTORS.has(resource)
  ) {
    return undefined;
  }
  if (
    policy?.normalizationMode === "sparse_reading"
    && resource !== JUNCTION_BLOOD_PRESSURE_RESOURCE
    && resource !== JUNCTION_WEIGHT_RESOURCE
  ) {
    return undefined;
  }
  if (policy?.normalizationMode === "note_tags" && resource !== JUNCTION_NOTE_RESOURCE) {
    return undefined;
  }

  if (resource !== "profile") {
    return sanitizeJunctionRawPayload(payload);
  }

  if (Array.isArray(payload)) {
    return payload.flatMap((entry) => {
      const profile = asPlainObject(entry);
      const sanitized = sanitizeProfilePayload(
        entry,
        profile && connectionsByKey ? resolveEntryConnection(profile, connectionsByKey) : undefined,
      );
      return sanitized ? [sanitized] : [];
    });
  }

  const profile = asPlainObject(payload);
  return sanitizeProfilePayload(
    payload,
    profile && connectionsByKey ? resolveEntryConnection(profile, connectionsByKey) : undefined,
  );
}

function sanitizeJunctionSparseTimeseriesRawPayload(
  resource: string,
  payload: unknown,
  descriptor: JunctionSparseTimeseriesDescriptor,
): PlainObject | undefined {
  const recordDigests = new Set<string>();

  for (const { entry, originFallback } of timeseriesResourceEntries(payload)) {
    const record = parseJunctionSparseTimeseriesRecord(entry, resource, descriptor);
    if (!record) {
      continue;
    }
    const origin = resolveJunctionOrigin(entry, originFallback);
    const sourceProviderSlug = readJunctionSourceProviderSlug(entry, originFallback)
      ?? origin.sourceProviderSlug;
    if (!sourceProviderSlug) {
      continue;
    }

    recordDigests.add(shortHash([
      resource,
      sourceProviderSlug,
      origin.sourceType ?? "",
      origin.sourceInstanceId ?? "",
      record.providerRowId ?? "",
      record.observedAtRaw,
      record.startAt ?? "",
      record.endAt ?? "",
      record.value,
      record.unit,
      record.upstreamUnit,
      record.alertType ?? "",
      record.bolusPurpose ?? "",
      record.deliveryForm ?? "",
      record.deliveryMode ?? "",
      record.insulinType ?? "",
    ]));
  }

  const digests = [...recordDigests].sort();
  return digests.length > 0
    ? {
        schema: "junction.sparse_timeseries_digest.v1",
        resource,
        recordCount: digests.length,
        recordsDigest: shortHash([resource, ...digests]),
      }
    : undefined;
}

function sanitizeJunctionNoteRawValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJunctionNoteRawValue);
  }
  if (!isPlainRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => normalizeJunctionRawIdentityKey(key) !== "value")
      .map(([key, entry]) => [key, sanitizeJunctionNoteRawValue(entry)]),
  );
}

function sanitizeJunctionRawSnapshot(snapshot: JunctionSnapshotInput): unknown {
  const sanitized = asPlainObject(sanitizeJunctionRawPayload(snapshot));
  if (!sanitized) {
    return sanitized;
  }
  const connections = asArray(snapshot.connections).flatMap((connection) => {
    const normalized = asPlainObject(connection);
    return normalized ? [normalized] : [];
  });
  const connectionsByKey = buildConnectionsByKey(connections);
  const summaries = sanitizeJunctionRawResourceMap(
    snapshot.summaries,
    SUMMARY_RESOURCE_ALLOWLIST,
    connectionsByKey,
  );
  const timeseries = sanitizeJunctionRawResourceMap(
    snapshot.timeseries,
    COMPACT_TIMESERIES_RESOURCE_ALLOWLIST,
    connectionsByKey,
  );

  if (!summaries && !timeseries) {
    return {};
  }

  const onlyEmptyCollections = [
    ...Object.values(snapshot.summaries ?? {}),
    ...Object.values(snapshot.timeseries ?? {}),
  ].every((records) => Array.isArray(records) && records.length === 0);

  const {
    strictSparseCalendarRepair: _strictSparseCalendarRepair,
    ...sanitizedSnapshot
  } = sanitized;
  void _strictSparseCalendarRepair;

  return stripUndefined({
    ...sanitizedSnapshot,
    // Empty collection evidence is independent of poll timing. Complete-set
    // authority remains in normalization; retain all other provider evidence.
    ...(onlyEmptyCollections
      ? { importedAt: undefined, windowStart: undefined, windowEnd: undefined }
      : {}),
    connections: sanitizeJunctionRawConnections(snapshot.connections),
    summaries,
    timeseries,
  });
}

function sanitizeJunctionRawPayload(payload: unknown): unknown {
  return sanitizeJunctionRawValue(payload, false);
}

function sanitizeJunctionRawConnections(connections: unknown[] | undefined): unknown[] | undefined {
  if (!connections) {
    return undefined;
  }

  return connections.flatMap((connection) => {
    const sanitized = sanitizeProfilePayload(connection);
    return sanitized ? [sanitized] : [];
  });
}

function sanitizeJunctionRawResourceMap(
  resources: Record<string, unknown> | undefined,
  allowlist: ReadonlySet<string>,
  connectionsByKey?: ReadonlyMap<string, PlainObject>,
): Record<string, unknown> | undefined {
  if (!resources) {
    return undefined;
  }

  const entries = allowedResourceEntries(resources, allowlist)
    .map(([resource, payload]) => [resource, buildRawResourcePayload(resource, payload, connectionsByKey)] as const)
    .filter(([, payload]) => payload !== undefined);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function sanitizeJunctionRawValue(value: unknown, inSourceObject: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeJunctionRawValue(entry, inSourceObject));
  }

  if (!isPlainRecord(value)) {
    return value;
  }

  const sanitized: PlainObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (shouldDropJunctionRawSourceKey(key, inSourceObject)) {
      continue;
    }

    sanitized[key] = sanitizeJunctionRawValue(entry, inSourceObject || key === "source" || key === "provider");
  }

  return stripUndefined(sanitized);
}

function shouldDropJunctionRawSourceKey(key: string, inSourceObject: boolean): boolean {
  const normalized = normalizeJunctionRawIdentityKey(key);
  return isJunctionRawDirectIdentityKey(key)
    || isJunctionRawDirectIdentityContainerKey(key)
    || RAW_SOURCE_IDENTIFIER_KEYS.has(normalized)
    || RAW_SOURCE_LINKAGE_KEY_PARTS.some((part) => normalized === part)
    || (inSourceObject && RAW_SOURCE_CONTAINER_LINKAGE_KEY_PARTS.some((part) => normalized === part))
    || (inSourceObject && RAW_SOURCE_NAME_KEYS.has(normalized));
}

function isPlainRecord(value: unknown): value is PlainObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeProfilePayload(payload: unknown, connection?: PlainObject): PlainObject | undefined {
  const profile = asPlainObject(payload);
  if (!profile) {
    return undefined;
  }

  const origin = resolveJunctionOrigin(profile, connection);
  const gender = firstStringFromPaths(profile, JUNCTION_PROFILE_GENDER_PATHS);
  const sourceProviderSlug = readJunctionSourceProviderSlug(profile, connection)
    ?? origin.sourceProviderSlug;
  const createdAt = resolveSafeTimestamp(
    firstValueFromPaths(profile, ["createdAt", "created_at", "updatedAt", "updated_at"]),
    origin.sourceProviderSlug,
  );
  const updatedAt = resolveSafeTimestamp(
    firstValueFromPaths(profile, ["updatedAt", "updated_at", "createdAt", "created_at"]),
    origin.sourceProviderSlug,
  );
  const sanitized = stripUndefined({
    createdAt,
    gender: gender ? trimToLength(gender, 80) : undefined,
    stableResourceId: buildStableProfileResourceId(
      profile,
      sourceProviderSlug,
      origin.sourceType,
      origin.sourceInstanceId,
      createdAt ?? updatedAt,
    ),
    sourceProviderSlug,
    sourceInstanceId: origin.sourceInstanceId,
    sourceType: origin.sourceType,
    updatedAt,
  });

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function pushSleepSummary(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
): void {
  const timestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const startAt = resolveSafeTimestamp(
    firstValueFromPaths(entry, JUNCTION_SLEEP_START_TIMESTAMP_PATHS),
    resourceContext.sourceProviderSlug,
  );
  const endAt = resolveSafeTimestamp(
    firstValueFromPaths(entry, JUNCTION_SLEEP_END_TIMESTAMP_PATHS),
    resourceContext.sourceProviderSlug,
  );
  const durationMinutes = resolveSleepSummaryDurationMinutes(entry, startAt, endAt);
  const sleepType = resolveJunctionSleepType(firstStringFromPaths(entry, ["type"]));
  const sleepState = firstStringFromPaths(entry, ["state"]);
  const sleepTimestamp = withTimestampOverride(timestamp, {
    occurredAt: endAt ?? startAt ?? timestamp.occurredAt,
  });
  const zeroedSummary = isZeroedAppleHealthKitSleepSummary(entry, resourceContext, durationMinutes);

  if (startAt && endAt && durationMinutes !== undefined) {
    const occurredAt = sleepTimestamp.occurredAt ?? startAt;
    context.events.push(stripUndefined({
      kind: "sleep_session",
      occurredAt,
      recordedAt: sleepTimestamp.recordedAt,
      dayKey: sleepTimestamp.dayKey,
      timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
      source: "device",
      title: "Junction sleep",
      evidenceRoles: resourceContext.evidenceRoles,
      externalRef: makeJunctionExternalRef(resourceContext, entry, sleepTimestamp, "session"),
      dataOrigin: buildDataOrigin(entry, resourceContext, sleepTimestamp),
      fields: stripUndefined({
        startAt,
        endAt,
        durationMinutes,
        sleepType,
        sleepState: sleepState === "tentative" || sleepState === "confirmed" ? sleepState : undefined,
      }),
    }));
  }

  pushObservationMetrics(
    entry,
    resourceContext,
    context,
    zeroedSummary
      ? SLEEP_NON_STAGE_METRICS.filter((metric) => !SLEEP_ZEROED_SUMMARY_SUPPRESSED_METRIC_NAMES.has(metric.metric))
      : SLEEP_NON_STAGE_METRICS,
    sleepTimestamp,
  );
  pushSleepSummaryStageMetrics(entry, resourceContext, context, sleepTimestamp, startAt, endAt, zeroedSummary);
  pushJunctionRecoveryReadinessScore(entry, resourceContext, context, sleepTimestamp);
}

function resolveJunctionSleepType(value: string | undefined): SleepSessionEventRecord["sleepType"] {
  const normalized = value?.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  if (!normalized) {
    return undefined;
  }

  if (normalized.includes("nap")) {
    return "nap";
  }

  if (normalized === "short_sleep" || normalized === "unknown") return normalized;
  return normalized === "sleep" || normalized === "long_sleep" ? "main_sleep" : undefined;
}

function resolveSleepSummaryDurationMinutes(
  entry: PlainObject,
  startAt: string | undefined,
  endAt: string | undefined,
): number | undefined {
  return normalizePositiveIntegerMinutes(
    firstNumberFromPaths(entry, JUNCTION_SLEEP_DURATION_MINUTE_PATHS),
  ) ??
    normalizePositiveIntegerMinutes(
      secondsToMinutes(firstNumberFromPaths(entry, JUNCTION_SLEEP_DURATION_SECOND_PATHS)),
    ) ??
    normalizePositiveIntegerMinutes(
      millisecondsToMinutes(firstNumberFromPaths(entry, JUNCTION_SLEEP_DURATION_MILLISECOND_PATHS)),
    ) ??
    normalizePositiveIntegerMinutes(minutesBetween(startAt, endAt));
}

function isZeroedAppleHealthKitSleepSummary(
  entry: PlainObject,
  resourceContext: ResourceContext,
  durationMinutes: number | undefined,
): boolean {
  if (normalizeJunctionSourceProviderSlug(resourceContext.sourceProviderSlug) !== APPLE_HEALTH_KIT_SOURCE_PROVIDER_SLUG) {
    return false;
  }

  const totalMinutes = resolveSleepSummaryMetricValue(entry, "sleep-total-minutes");
  const awakeMinutes = resolveSleepSummaryMetricValue(entry, "sleep-awake-minutes");
  if (
    durationMinutes === undefined ||
    totalMinutes !== 0 ||
    awakeMinutes === undefined ||
    awakeMinutes <= 0 ||
    awakeMinutes >= durationMinutes - 1
  ) {
    return false;
  }

  return isSleepSummaryMetricMissingOrZero(entry, "sleep-efficiency") &&
    isSleepSummaryMetricMissingOrZero(entry, "sleep-light-minutes") &&
    isSleepSummaryMetricMissingOrZero(entry, "sleep-deep-minutes") &&
    isSleepSummaryMetricMissingOrZero(entry, "sleep-rem-minutes");
}

function isSleepSummaryMetricMissingOrZero(entry: PlainObject, metricName: string): boolean {
  const value = resolveSleepSummaryMetricValue(entry, metricName);
  return value === undefined || value === 0;
}

function resolveSleepSummaryMetricValue(entry: PlainObject, metricName: string): number | undefined {
  const metric = SLEEP_METRICS.find((candidate) => candidate.metric === metricName);
  const resolved = metric ? resolveMetricDescriptorValue(entry, metric) : null;
  return resolved?.value;
}

function pushSleepSummaryStageMetrics(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  startAt: string | undefined,
  endAt: string | undefined,
  zeroedSummary = false,
): void {
  const occurredAt = timestamp.occurredAt;
  if (!occurredAt) {
    return;
  }

  const timeZone = resolveSleepStageCanonicalTimeZone(entry);
  const dayKey = startAt && endAt
    ? resolveSleepStageAnchorDayKey(endAt, timeZone, timestamp)
    : timestamp.dayKey ?? extractIsoDatePrefix(occurredAt) ?? undefined;
  const sleepId = firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);
  for (const metric of SLEEP_STAGE_METRICS) {
    if (zeroedSummary && SLEEP_ASLEEP_STAGE_METRIC_NAMES.has(metric.metric)) {
      continue;
    }
    const resolved = resolveMetricDescriptorValue(entry, metric);
    if (!resolved) {
      continue;
    }
    const sleepStageRefs = startAt && endAt
      ? makeJunctionSleepStageExternalRefs(resourceContext, {
          coverageEndAt: endAt,
          coverageStartAt: startAt,
          metric: metric.metric,
          sleepId,
        })
      : undefined;
    const externalRef = sleepStageRefs?.externalRef
      ?? makeJunctionExternalRef(resourceContext, entry, timestamp, metric.metric);
    const legacyExternalRefs = sleepStageRefs
      ? [
          ...sleepStageRefs.legacyExternalRefs,
          makeJunctionExternalRef(resourceContext, entry, timestamp, metric.metric),
        ]
      : undefined;

    context.events.push(stripUndefined({
      kind: "observation",
      occurredAt,
      recordedAt: timestamp.recordedAt,
      dayKey,
      timeZone,
      source: "device",
      title: metric.title,
      evidenceRoles: resourceContext.evidenceRoles,
      externalRef,
      legacyExternalRefs,
      dataOrigin: buildDataOrigin(entry, resourceContext, timestamp, {
        normalizerVersion: JUNCTION_SLEEP_STAGE_SUMMARY_NORMALIZER_VERSION,
      }),
      fields: {
        metric: metric.metric,
        observationGrain: "summary",
        value: resolved.value,
        unit: resolved.unit,
      },
    }));
  }
}

function resolveSleepStageCanonicalTimeZone(...entries: readonly PlainObject[]): string | undefined {
  const explicitTimeZone = entries
    .map((entry) => firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]))
    .find((timeZone) => timeZone !== undefined);
  if (explicitTimeZone) {
    return explicitTimeZone;
  }

  const hasOffsetOnlyEvidence = entries.some((entry) => {
    const offsetSeconds = readJunctionTimeZoneOffsetSeconds(entry);
    return offsetSeconds !== null && offsetSeconds !== undefined;
  });
  if (hasOffsetOnlyEvidence) {
    return undefined;
  }

  return entries.some(hasUtcSleepStageWindow)
    ? "UTC"
    : undefined;
}

function hasUtcSleepStageWindow(entry: PlainObject): boolean {
  const rawStartAt = firstStringFromPaths(entry, JUNCTION_SLEEP_COVERAGE_START_TIMESTAMP_PATHS);
  const rawEndAt = firstStringFromPaths(entry, JUNCTION_SLEEP_COVERAGE_END_TIMESTAMP_PATHS);
  return inferTimestampSemantics(rawStartAt) === "utc" && inferTimestampSemantics(rawEndAt) === "utc";
}

function pushSleepCycleEntries(
  entries: readonly JunctionResolvedResourceEntry[],
  context: NormalizationContext,
  sleepSummaryStageMetricOwners: readonly JunctionSleepSummaryStageMetricOwner[],
): void {
  const aggregates = new Map<string, JunctionSleepStageAggregate>();
  const totalAggregates = new Map<string, JunctionSleepTotalAggregate>();

  for (const { entry, resourceContext } of entries) {
    collectJunctionSleepStageAggregates(entry, resourceContext, context, aggregates, totalAggregates);
  }

  for (const aggregate of totalAggregates.values()) {
    if (isSleepMetricOwnedBySleepSummary(aggregate, "sleep-total-minutes", sleepSummaryStageMetricOwners)) {
      continue;
    }

    context.events.push(stripUndefined({
      kind: "observation",
      occurredAt: aggregate.endAt,
      recordedAt: aggregate.recordedAt,
      dayKey: aggregate.timestamp.dayKey,
      timeZone: aggregate.timeZone,
      source: "device",
      title: "Junction total sleep",
      evidenceRoles: aggregate.resourceContext.evidenceRoles,
      ...makeJunctionSleepAggregateExternalRefs(aggregate, "sleep-total-minutes"),
      dataOrigin: buildDataOrigin(aggregate.dataOriginEntry, aggregate.resourceContext, aggregate.timestamp, {
        normalizerVersion: JUNCTION_SLEEP_UNSPECIFIED_TOTAL_NORMALIZER_VERSION,
      }),
      fields: {
        metric: "sleep-total-minutes",
        observationGrain: "summary",
        value: Number(aggregate.durationMinutes.toFixed(4)),
        unit: "minutes",
      },
    }));
  }

  for (const aggregate of aggregates.values()) {
    const metric = sleepStageMetricDescriptor(aggregate.stage);
    if (isSleepMetricOwnedBySleepSummary(aggregate, metric.metric, sleepSummaryStageMetricOwners)) {
      continue;
    }

    context.events.push(stripUndefined({
      kind: "observation",
      occurredAt: aggregate.endAt,
      recordedAt: aggregate.recordedAt,
      dayKey: aggregate.timestamp.dayKey,
      timeZone: aggregate.timeZone,
      source: "device",
      title: metric.title,
      evidenceRoles: aggregate.resourceContext.evidenceRoles,
      ...makeJunctionSleepAggregateExternalRefs(aggregate, metric.metric),
      dataOrigin: buildDataOrigin(aggregate.dataOriginEntry, aggregate.resourceContext, aggregate.timestamp, {
        normalizerVersion: JUNCTION_SLEEP_STAGE_CYCLE_FALLBACK_NORMALIZER_VERSION,
      }),
      fields: {
        metric: metric.metric,
        observationGrain: "summary",
        value: Number(aggregate.durationMinutes.toFixed(4)),
        unit: "minutes",
      },
    }));
  }
}

function isSleepMetricOwnedBySleepSummary(
  aggregate: JunctionSleepStageAggregate | JunctionSleepTotalAggregate,
  metric: string,
  sleepSummaryStageMetricOwners: readonly JunctionSleepSummaryStageMetricOwner[],
): boolean {
  return sleepSummaryStageMetricOwners.some((owner) =>
    owner.metric === metric &&
    sleepStageOwnerSourceMatchesAggregate(owner, aggregate) &&
    (
      sleepStageOwnerWindowMatchesAggregate(owner, aggregate)
      // The provider can move a session's start or end between the summary
      // and its stages; the session id still names one owner.
      || (owner.sleepId !== undefined && owner.sleepId === aggregate.sleepId)
    )
  );
}

function sleepStageOwnerSourceMatchesAggregate(
  owner: JunctionSleepSummaryStageMetricOwner,
  aggregate: JunctionSleepStageAggregate | JunctionSleepTotalAggregate,
): boolean {
  if (owner.sourceProviderSlug !== aggregate.resourceContext.sourceProviderSlug) {
    return false;
  }

  const aggregateSourceType = aggregate.resourceContext.origin.sourceType;
  if (owner.sourceType !== aggregateSourceType) {
    return false;
  }

  const aggregateSourceInstanceId = aggregate.resourceContext.origin.sourceInstanceId;
  return owner.sourceInstanceId === aggregateSourceInstanceId;
}

function sleepStageOwnerWindowMatchesAggregate(
  owner: JunctionSleepSummaryStageMetricOwner,
  aggregate: JunctionSleepStageAggregate | JunctionSleepTotalAggregate,
): boolean {
  return owner.startAt === aggregate.coverageStartAt &&
    owner.endAt === aggregate.coverageEndAt;
}

function collectJunctionSleepStageAggregates(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  aggregates: Map<string, JunctionSleepStageAggregate>,
  totalAggregates: Map<string, JunctionSleepTotalAggregate>,
): void {
  const parentTimestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const intervals = collectJunctionSleepStageIntervals(entry, resourceContext, context, parentTimestamp);
  const parentResourceId = resolveSleepCycleParentResourceId(resourceContext, entry, parentTimestamp);
  const covered = collectCoveredSleepStageIntervals(entry, resourceContext, intervals);
  if (!parentResourceId || !covered) {
    return;
  }
  // The cycle names the sleep session its stages belong to.
  const sleepId = firstStringFromPaths(entry, JUNCTION_SLEEP_CYCLE_SLEEP_ID_PATHS);

  const buckets = new Map<string, JunctionSleepStageAggregateBucket>();
  const entryAggregates = new Map<string, JunctionSleepStageAggregate>();
  const entryTotalAggregates = new Map<string, JunctionSleepTotalAggregate>();
  const hasGenericAsleepStage = covered.intervals.some((interval) => interval.stage === "asleep_unspecified");
  const hasDetailedAsleepStage = covered.intervals.some((interval) => isDetailedAsleepStage(interval.stage));
  for (const interval of covered.intervals) {
    const stageTimestamp = withTimestampOverride(interval.timestamp, {
      occurredAt: covered.coverageWindow.endAt,
      dayKey: resolveSleepStageAnchorDayKey(
        covered.coverageWindow.endAt,
        interval.timeZone,
        interval.timestamp,
        parentTimestamp,
      ),
    });
    const bucketKey = sleepStageBucketKey(
      resourceContext,
      covered.coverageWindow.startAt,
      covered.coverageWindow.endAt,
    );
    const totalAggregateKey = sleepTotalAggregateKey(
      resourceContext,
      covered.coverageWindow.startAt,
      covered.coverageWindow.endAt,
    );
    if (hasGenericAsleepStage && isSleepTotalStage(interval.stage)) {
      addSleepTotalAggregateDuration(entryTotalAggregates, totalAggregateKey, {
        coverageEndAt: covered.coverageWindow.endAt,
        coverageStartAt: covered.coverageWindow.startAt,
        dataOriginEntry: interval.dataOriginEntry,
        durationMinutes: interval.durationMinutes,
        endAt: covered.coverageWindow.endAt,
        parentResourceId,
        recordedAt: stageTimestamp.recordedAt,
        resourceContext,
        sleepId,
        startAt: covered.coverageWindow.startAt,
        timestamp: stageTimestamp,
        timeZone: interval.timeZone,
      });
    }

    if (interval.stage === "asleep_unspecified") {
      continue;
    }

    const aggregateKey = sleepStageAggregateKey(
      resourceContext,
      interval.stage,
      covered.coverageWindow.startAt,
      covered.coverageWindow.endAt,
    );
    if (hasDetailedAsleepStage) {
      const bucketCandidate = {
        coverageEndAt: covered.coverageWindow.endAt,
        coverageStartAt: covered.coverageWindow.startAt,
        dataOriginEntry: interval.dataOriginEntry,
        endAt: covered.coverageWindow.endAt,
        parentResourceId,
        recordedAt: stageTimestamp.recordedAt,
        resourceContext,
        sleepId,
        startAt: covered.coverageWindow.startAt,
        timestamp: stageTimestamp,
        timeZone: interval.timeZone,
      };
      const existingBucket = buckets.get(bucketKey);
      if (existingBucket) {
        existingBucket.recordedAt = laterOptionalIsoTimestamp(existingBucket.recordedAt, stageTimestamp.recordedAt);
        const preferredBucket = compareSleepStageBucketPreference(bucketCandidate, existingBucket) > 0
          ? { ...bucketCandidate, recordedAt: existingBucket.recordedAt }
          : existingBucket;
        buckets.set(bucketKey, {
          ...preferredBucket,
          recordedAt: existingBucket.recordedAt,
          timestamp: withTimestampOverride(preferredBucket.timestamp, {
            recordedAt: existingBucket.recordedAt,
          }),
        });
      } else {
        buckets.set(bucketKey, bucketCandidate);
      }
    }

    addSleepStageAggregateDuration(entryAggregates, aggregateKey, {
      coverageEndAt: covered.coverageWindow.endAt,
      coverageStartAt: covered.coverageWindow.startAt,
      dataOriginEntry: interval.dataOriginEntry,
      durationMinutes: interval.durationMinutes,
      endAt: covered.coverageWindow.endAt,
      parentResourceId,
      recordedAt: stageTimestamp.recordedAt,
      resourceContext,
      sleepId,
      stage: interval.stage,
      startAt: covered.coverageWindow.startAt,
      timestamp: stageTimestamp,
      timeZone: interval.timeZone,
    });
  }

  for (const bucket of buckets.values()) {
    for (const stage of JUNCTION_SLEEP_STAGES) {
      const aggregateKey = sleepStageAggregateKey(
        bucket.resourceContext,
        stage,
        bucket.coverageStartAt,
        bucket.coverageEndAt,
      );
      if (entryAggregates.has(aggregateKey)) {
        continue;
      }

      entryAggregates.set(aggregateKey, {
        coverageEndAt: bucket.coverageEndAt,
        coverageStartAt: bucket.coverageStartAt,
        dataOriginEntry: bucket.dataOriginEntry,
        durationMinutes: 0,
        endAt: bucket.endAt,
        parentResourceId: bucket.parentResourceId,
        recordedAt: bucket.recordedAt,
        resourceContext: bucket.resourceContext,
        sleepId: bucket.sleepId,
        stage,
        startAt: bucket.startAt,
        timestamp: bucket.timestamp,
        timeZone: bucket.timeZone,
      });
    }
  }

  for (const aggregate of entryAggregates.values()) {
    mergeSleepStageAggregateCandidate(aggregates, aggregate);
  }
  for (const aggregate of entryTotalAggregates.values()) {
    mergeSleepTotalAggregateCandidate(totalAggregates, aggregate);
  }
}

function sleepStageBucketKey(
  resourceContext: ResourceContext,
  coverageStartAt: string,
  coverageEndAt: string,
): string {
  return [
    resourceContext.externalRefResourceType,
    resourceContext.sourceProviderSlug,
    resourceContext.origin.sourceType,
    resourceContext.origin.sourceInstanceId,
    coverageStartAt,
    coverageEndAt,
  ].join("|");
}

function sleepStageAggregateKey(
  resourceContext: ResourceContext,
  stage: JunctionSleepStage,
  coverageStartAt: string,
  coverageEndAt: string,
): string {
  return [
    resourceContext.externalRefResourceType,
    resourceContext.sourceProviderSlug,
    resourceContext.origin.sourceType,
    resourceContext.origin.sourceInstanceId,
    coverageStartAt,
    coverageEndAt,
    stage,
  ].join("|");
}

function sleepTotalAggregateKey(
  resourceContext: ResourceContext,
  coverageStartAt: string,
  coverageEndAt: string,
): string {
  return [
    resourceContext.externalRefResourceType,
    resourceContext.sourceProviderSlug,
    resourceContext.origin.sourceType,
    resourceContext.origin.sourceInstanceId,
    coverageStartAt,
    coverageEndAt,
    "sleep-total-minutes",
  ].join("|");
}

function addSleepStageAggregateDuration(
  aggregates: Map<string, JunctionSleepStageAggregate>,
  aggregateKey: string,
  candidate: JunctionSleepStageAggregate,
): void {
  const existing = aggregates.get(aggregateKey);
  if (!existing) {
    aggregates.set(aggregateKey, candidate);
    return;
  }

  const recordedAt = laterOptionalIsoTimestamp(existing.recordedAt, candidate.recordedAt);
  const preferred = compareSleepStageAggregatePreference(candidate, existing) > 0 ? candidate : existing;
  aggregates.set(aggregateKey, {
    ...preferred,
    durationMinutes: existing.durationMinutes + candidate.durationMinutes,
    recordedAt,
    timestamp: withTimestampOverride(preferred.timestamp, { recordedAt }),
  });
}

function addSleepTotalAggregateDuration(
  aggregates: Map<string, JunctionSleepTotalAggregate>,
  aggregateKey: string,
  candidate: JunctionSleepTotalAggregate,
): void {
  const existing = aggregates.get(aggregateKey);
  if (!existing) {
    aggregates.set(aggregateKey, candidate);
    return;
  }

  const recordedAt = laterOptionalIsoTimestamp(existing.recordedAt, candidate.recordedAt);
  const preferred = compareSleepAggregatePreference(candidate, existing) > 0 ? candidate : existing;
  aggregates.set(aggregateKey, {
    ...preferred,
    durationMinutes: existing.durationMinutes + candidate.durationMinutes,
    recordedAt,
    timestamp: withTimestampOverride(preferred.timestamp, { recordedAt }),
  });
}

function mergeSleepStageAggregateCandidate(
  aggregates: Map<string, JunctionSleepStageAggregate>,
  candidate: JunctionSleepStageAggregate,
): void {
  const aggregateKey = sleepStageAggregateKey(
    candidate.resourceContext,
    candidate.stage,
    candidate.coverageStartAt,
    candidate.coverageEndAt,
  );
  const existing = aggregates.get(aggregateKey);
  if (!existing) {
    aggregates.set(aggregateKey, candidate);
    return;
  }

  const recordedAt = laterOptionalIsoTimestamp(existing.recordedAt, candidate.recordedAt);
  const preferred = compareSleepStageAggregatePreference(candidate, existing) > 0 ? candidate : existing;
  aggregates.set(aggregateKey, {
    ...preferred,
    recordedAt,
    // Two records covering one window keep a session id only when they agree.
    sleepId: existing.sleepId === candidate.sleepId ? preferred.sleepId : undefined,
    timestamp: withTimestampOverride(preferred.timestamp, { recordedAt }),
  });
}

function mergeSleepTotalAggregateCandidate(
  aggregates: Map<string, JunctionSleepTotalAggregate>,
  candidate: JunctionSleepTotalAggregate,
): void {
  const aggregateKey = sleepTotalAggregateKey(
    candidate.resourceContext,
    candidate.coverageStartAt,
    candidate.coverageEndAt,
  );
  const existing = aggregates.get(aggregateKey);
  if (!existing) {
    aggregates.set(aggregateKey, candidate);
    return;
  }

  const recordedAt = laterOptionalIsoTimestamp(existing.recordedAt, candidate.recordedAt);
  const preferred = compareSleepAggregatePreference(candidate, existing) > 0 ? candidate : existing;
  aggregates.set(aggregateKey, {
    ...preferred,
    recordedAt,
    // Two records covering one window keep a session id only when they agree.
    sleepId: existing.sleepId === candidate.sleepId ? preferred.sleepId : undefined,
    timestamp: withTimestampOverride(preferred.timestamp, { recordedAt }),
  });
}

function compareSleepStageBucketPreference(
  left: JunctionSleepStageAggregateBucket,
  right: JunctionSleepStageAggregateBucket,
): number {
  return compareSleepStageDisplayPreference(
    {
      dayKey: left.timestamp.dayKey,
      parentResourceId: left.parentResourceId,
      timeZone: left.timeZone,
    },
    {
      dayKey: right.timestamp.dayKey,
      parentResourceId: right.parentResourceId,
      timeZone: right.timeZone,
    },
  );
}

function compareSleepStageAggregatePreference(
  left: JunctionSleepStageAggregate,
  right: JunctionSleepStageAggregate,
): number {
  return compareSleepAggregatePreference(left, right);
}

function compareSleepAggregatePreference(
  left: JunctionSleepStageAggregate | JunctionSleepTotalAggregate,
  right: JunctionSleepStageAggregate | JunctionSleepTotalAggregate,
): number {
  const durationPreference = Number(left.durationMinutes > 0) - Number(right.durationMinutes > 0);
  if (durationPreference !== 0) {
    return durationPreference;
  }

  return compareSleepStageDisplayPreference(
    {
      dayKey: left.timestamp.dayKey,
      parentResourceId: left.parentResourceId,
      timeZone: left.timeZone,
    },
    {
      dayKey: right.timestamp.dayKey,
      parentResourceId: right.parentResourceId,
      timeZone: right.timeZone,
    },
  );
}

function compareSleepStageDisplayPreference(
  left: { dayKey?: string; parentResourceId: string; timeZone?: string },
  right: { dayKey?: string; parentResourceId: string; timeZone?: string },
): number {
  const timeZonePreference = sleepStageTimeZonePreference(left.timeZone) -
    sleepStageTimeZonePreference(right.timeZone);
  if (timeZonePreference !== 0) {
    return timeZonePreference;
  }

  const timeZoneOrder = compareOptionalSleepStageDisplayValue(left.timeZone, right.timeZone);
  if (timeZoneOrder !== 0) {
    return timeZoneOrder;
  }

  const dayKeyOrder = compareOptionalSleepStageDisplayValue(left.dayKey, right.dayKey);
  if (dayKeyOrder !== 0) {
    return dayKeyOrder;
  }

  return compareOptionalSleepStageDisplayValue(left.parentResourceId, right.parentResourceId);
}

function isDetailedAsleepStage(stage: JunctionSleepStageValue): stage is Exclude<JunctionSleepStage, "awake"> {
  return stage === "light" || stage === "deep" || stage === "rem";
}

function isSleepTotalStage(stage: JunctionSleepStageValue): boolean {
  return stage !== "awake";
}

function sleepStageTimeZonePreference(timeZone: string | undefined): number {
  if (!timeZone) {
    return 0;
  }

  return timeZone === "UTC" ? 1 : 2;
}

function compareOptionalSleepStageDisplayValue(left: string | undefined, right: string | undefined): number {
  const leftValue = left ?? "";
  const rightValue = right ?? "";
  if (leftValue === rightValue) {
    return 0;
  }

  return leftValue < rightValue ? 1 : -1;
}

function collectCoveredSleepStageIntervals(
  entry: PlainObject,
  resourceContext: ResourceContext,
  intervals: readonly JunctionSleepStageInterval[],
): JunctionCoveredSleepStageIntervals | undefined {
  const coverageWindow = resolveSleepStageCoverageWindow(entry, resourceContext.sourceProviderSlug);
  if (!coverageWindow || intervals.length === 0) {
    return undefined;
  }

  const coveredIntervals = clipSleepStageIntervalsToWindow(intervals, coverageWindow);
  return coveredIntervals ? { coverageWindow, intervals: coveredIntervals } : undefined;
}

function resolveSleepStageCoverageWindow(
  entry: PlainObject,
  sourceProviderSlug: string | undefined,
): JunctionSleepStageCoverageWindow | undefined {
  const startAt = resolveSafeTimestamp(
    firstValueFromPaths(entry, JUNCTION_SLEEP_COVERAGE_START_TIMESTAMP_PATHS),
    sourceProviderSlug,
  );
  const endAt = resolveSafeTimestamp(
    firstValueFromPaths(entry, JUNCTION_SLEEP_COVERAGE_END_TIMESTAMP_PATHS),
    sourceProviderSlug,
  );

  if (!startAt || !endAt || Date.parse(endAt) <= Date.parse(startAt)) {
    return undefined;
  }

  return { endAt, startAt };
}

function collectSleepStageCoverageIntervals(
  entry: PlainObject,
  sourceProviderSlug: string,
): Array<Pick<JunctionSleepStageInterval, "endAt" | "startAt">> {
  return sleepStageIntervalEntries(entry, sourceProviderSlug).flatMap((intervalEntry) => {
    const stage = firstSleepStageFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_VALUE_PATHS, sourceProviderSlug);
    if (!stage) {
      return [];
    }

    const startAt = resolveSafeTimestamp(
      firstValueFromPaths(intervalEntry, JUNCTION_SLEEP_START_TIMESTAMP_PATHS),
      sourceProviderSlug,
    );
    const endAt = resolveSafeTimestamp(
      firstValueFromPaths(intervalEntry, JUNCTION_SLEEP_END_TIMESTAMP_PATHS),
      sourceProviderSlug,
    );
    const durationMinutes =
      normalizePositiveMinutes(
        firstNumberFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_DURATION_MINUTE_PATHS),
      ) ??
      normalizePositiveMinutes(
        secondsToMinutes(firstNumberFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_DURATION_SECOND_PATHS)),
      ) ??
      normalizePositiveMinutes(
        millisecondsToMinutes(firstNumberFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_DURATION_MILLISECOND_PATHS)),
      ) ??
      exactPositiveMinutesBetween(startAt, endAt);
    const resolvedStartAt = startAt ?? subtractMinutes(endAt, durationMinutes);
    const resolvedEndAt = endAt ?? addMinutes(startAt, durationMinutes);

    return resolvedStartAt && resolvedEndAt && durationMinutes !== undefined
      ? [{ endAt: resolvedEndAt, startAt: resolvedStartAt }]
      : [];
  });
}

function sleepStageCoverageIntervalsCoverWindow(
  intervals: ReadonlyArray<Pick<JunctionSleepStageInterval, "endAt" | "startAt">>,
  coverageWindow: JunctionSleepStageCoverageWindow,
): boolean {
  const windowStartMs = Date.parse(coverageWindow.startAt);
  const windowEndMs = Date.parse(coverageWindow.endAt);
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs <= windowStartMs) {
    return false;
  }

  let coveredUntilMs = windowStartMs;
  const orderedIntervals = [...intervals].sort((left, right) => Date.parse(left.startAt) - Date.parse(right.startAt));
  for (const interval of orderedIntervals) {
    const rawStartMs = Date.parse(interval.startAt);
    const rawEndMs = Date.parse(interval.endAt);
    if (!Number.isFinite(rawStartMs) || !Number.isFinite(rawEndMs)) {
      continue;
    }

    const intervalStartMs = Math.max(rawStartMs, windowStartMs);
    const intervalEndMs = Math.min(rawEndMs, windowEndMs);
    if (intervalEndMs <= intervalStartMs) {
      continue;
    }

    if (intervalStartMs - coveredUntilMs > SLEEP_STAGE_COVERAGE_TOLERANCE_MS) {
      return false;
    }

    if (intervalStartMs < coveredUntilMs - SLEEP_STAGE_COVERAGE_TOLERANCE_MS) {
      return false;
    }

    const clippedStartMs = Math.max(intervalStartMs, coveredUntilMs);
    if (intervalEndMs <= clippedStartMs) {
      continue;
    }

    coveredUntilMs = intervalEndMs;
  }

  return windowEndMs - coveredUntilMs <= SLEEP_STAGE_COVERAGE_TOLERANCE_MS;
}

function clipSleepStageIntervalsToWindow(
  intervals: readonly JunctionSleepStageInterval[],
  coverageWindow: JunctionSleepStageCoverageWindow,
): JunctionSleepStageInterval[] | undefined {
  const windowStartMs = Date.parse(coverageWindow.startAt);
  const windowEndMs = Date.parse(coverageWindow.endAt);
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs <= windowStartMs) {
    return undefined;
  }

  let coveredUntilMs = windowStartMs;
  const coveredIntervals: JunctionSleepStageInterval[] = [];
  const orderedIntervals = [...intervals].sort((left, right) => Date.parse(left.startAt) - Date.parse(right.startAt));
  for (const interval of orderedIntervals) {
    const rawStartMs = Date.parse(interval.startAt);
    const rawEndMs = Date.parse(interval.endAt);
    if (!Number.isFinite(rawStartMs) || !Number.isFinite(rawEndMs)) {
      continue;
    }

    const intervalStartMs = Math.max(rawStartMs, windowStartMs);
    const intervalEndMs = Math.min(rawEndMs, windowEndMs);
    if (intervalEndMs <= intervalStartMs) {
      continue;
    }

    if (intervalStartMs - coveredUntilMs > SLEEP_STAGE_COVERAGE_TOLERANCE_MS) {
      return undefined;
    }

    if (intervalStartMs < coveredUntilMs - SLEEP_STAGE_COVERAGE_TOLERANCE_MS) {
      return undefined;
    }

    const clippedStartMs = Math.max(intervalStartMs, coveredUntilMs);
    const clippedEndMs = intervalEndMs;
    if (clippedEndMs <= clippedStartMs) {
      continue;
    }

    coveredIntervals.push({
      ...interval,
      durationMinutes: (clippedEndMs - clippedStartMs) / 60000,
      endAt: new Date(clippedEndMs).toISOString(),
      startAt: new Date(clippedStartMs).toISOString(),
    });
    coveredUntilMs = clippedEndMs;
  }

  return windowEndMs - coveredUntilMs <= SLEEP_STAGE_COVERAGE_TOLERANCE_MS
    ? coveredIntervals
    : undefined;
}

function collectJunctionSleepStageIntervals(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  parentTimestamp: ReturnType<typeof resolveRecordTimestamp>,
): JunctionSleepStageInterval[] {
  const intervals: JunctionSleepStageInterval[] = [];

  for (const intervalEntry of sleepStageIntervalEntries(entry, resourceContext.sourceProviderSlug)) {
    const stage = firstSleepStageFromPaths(
      intervalEntry,
      JUNCTION_SLEEP_STAGE_VALUE_PATHS,
      resourceContext.sourceProviderSlug,
    );
    if (!stage) {
      continue;
    }

    const startAtRaw = firstValueFromPaths(intervalEntry, JUNCTION_SLEEP_START_TIMESTAMP_PATHS);
    const endAtRaw = firstValueFromPaths(intervalEntry, JUNCTION_SLEEP_END_TIMESTAMP_PATHS);
    const startAt = resolveSafeTimestamp(startAtRaw, resourceContext.sourceProviderSlug);
    const endAt = resolveSafeTimestamp(endAtRaw, resourceContext.sourceProviderSlug);
    const durationMinutes =
      normalizePositiveMinutes(
        firstNumberFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_DURATION_MINUTE_PATHS),
      ) ??
      normalizePositiveMinutes(
        secondsToMinutes(firstNumberFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_DURATION_SECOND_PATHS)),
      ) ??
      normalizePositiveMinutes(
        millisecondsToMinutes(firstNumberFromPaths(intervalEntry, JUNCTION_SLEEP_STAGE_DURATION_MILLISECOND_PATHS)),
      ) ??
      exactPositiveMinutesBetween(startAt, endAt);
    const resolvedStartAt = startAt ?? subtractMinutes(endAt, durationMinutes);
    const resolvedEndAt = endAt ?? addMinutes(startAt, durationMinutes);

    if (!resolvedStartAt || !resolvedEndAt || durationMinutes === undefined) {
      continue;
    }

    const intervalTimestamp = resolveRecordTimestamp(intervalEntry, context, resourceContext.sourceProviderSlug);
    const originEntry: PlainObject = { ...entry, ...intervalEntry };
    const timeZone = resolveSleepStageCanonicalTimeZone(intervalEntry, entry);
    const stageTimestamp = withTimestampOverride(intervalTimestamp, {
      recordedAt: intervalTimestamp.recordedAt ?? parentTimestamp.recordedAt ?? resolvedStartAt,
      observedAtRaw: stringId(startAtRaw) ?? intervalTimestamp.observedAtRaw ?? parentTimestamp.observedAtRaw ?? resolvedStartAt,
      timestampSemantics: intervalTimestamp.timestampSemantics ?? parentTimestamp.timestampSemantics,
    });

    intervals.push({
      dataOriginEntry: originEntry,
      durationMinutes,
      endAt: resolvedEndAt,
      recordedAt: stageTimestamp.recordedAt,
      stage,
      startAt: resolvedStartAt,
      intervalEntry,
      timestamp: stageTimestamp,
      timeZone,
    });
  }

  return intervals;
}

function resolveSleepCycleParentResourceId(
  resourceContext: ResourceContext,
  entry: PlainObject,
  parentTimestamp: ReturnType<typeof resolveRecordTimestamp>,
): string | undefined {
  const explicitParentId = firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);
  if (
    (parentTimestamp.observedAtRaw || explicitParentId) &&
    !isDirectSleepStageIntervalEntry(entry, resourceContext.sourceProviderSlug)
  ) {
    return buildStableResourceId(resourceContext, entry, parentTimestamp);
  }

  return undefined;
}

function hasSleepCycleCompactParentIdentity(entry: PlainObject, sourceProviderSlug: string | undefined): boolean {
  return !isDirectSleepStageIntervalEntry(entry, sourceProviderSlug) &&
    Boolean(
      firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS) ||
        firstStringFromPaths(entry, JUNCTION_RECORD_TIMESTAMP_PATHS),
    );
}

function makeJunctionSleepAggregateExternalRefs(
  aggregate: JunctionSleepStageAggregate | JunctionSleepTotalAggregate,
  metric: string,
): { externalRef: DeviceExternalRefPayload; legacyExternalRefs?: DeviceExternalRefPayload[] } {
  const refs = makeJunctionSleepStageExternalRefs(aggregate.resourceContext, {
    coverageEndAt: aggregate.coverageEndAt,
    coverageStartAt: aggregate.coverageStartAt,
    metric,
    sleepId: aggregate.sleepId,
  });
  return refs.legacyExternalRefs.length > 0
    ? refs
    : { externalRef: refs.externalRef };
}

/**
 * One owner for a sleep session's total and stage minutes, shared by the sleep
 * summary and its sleep cycle. The provider's session id names it, so a
 * session whose start or end is later rewritten revises the same records. The
 * coverage window named it before, and still does when no session id came
 * with the record; it stays as a legacy ref so stored records move across.
 */
function makeJunctionSleepStageExternalRefs(
  resourceContext: ResourceContext,
  input: {
    coverageEndAt: string;
    coverageStartAt: string;
    metric: string;
    sleepId?: string;
  },
): { externalRef: DeviceExternalRefPayload; legacyExternalRefs: DeviceExternalRefPayload[] } {
  const makeRef = (prefix: string, identity: readonly string[]) => makeProviderExternalRef(
    "junction",
    buildJunctionResourceType(resourceContext.sourceProviderSlug, "sleep"),
    `${prefix}-${shortHash([
      resourceContext.sourceProviderSlug,
      resourceContext.origin.sourceType,
      resourceContext.origin.sourceInstanceId,
      ...identity,
    ])}`,
    undefined,
    slugify(input.metric, "value"),
  );
  const windowRef = makeRef("sleep-stage", [input.coverageStartAt, input.coverageEndAt]);
  // Core reads these two prefixes to tell a session ref from the window ref
  // it supersedes.
  return input.sleepId
    ? { externalRef: makeRef("sleep-session", [input.sleepId]), legacyExternalRefs: [windowRef] }
    : { externalRef: windowRef, legacyExternalRefs: [] };
}

function sleepStageMetricDescriptor(stage: JunctionSleepStage): Pick<MetricDescriptor, "metric" | "title"> {
  switch (stage) {
    case "awake":
      return { metric: "sleep-awake-minutes", title: "Junction awake time" };
    case "light":
      return { metric: "sleep-light-minutes", title: "Junction light sleep" };
    case "deep":
      return { metric: "sleep-deep-minutes", title: "Junction deep sleep" };
    case "rem":
      return { metric: "sleep-rem-minutes", title: "Junction REM sleep" };
  }

  const exhaustive: never = stage;
  return exhaustive;
}

function earlierIsoTimestamp(left: string, right: string): string {
  return Date.parse(right) < Date.parse(left) ? right : left;
}

function resolveSleepStageAnchorDayKey(
  coverageEndAt: string,
  timeZone: string | undefined,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  parentTimestamp?: ReturnType<typeof resolveRecordTimestamp>,
): string | undefined {
  const coverageEndMs = Date.parse(coverageEndAt);
  const localDayKey = Number.isFinite(coverageEndMs) && timeZone
    ? localDayKeyAtMs(coverageEndMs, timeZone)
    : undefined;

  return localDayKey ?? timestamp.dayKey ?? parentTimestamp?.dayKey ?? extractIsoDatePrefix(coverageEndAt) ?? undefined;
}

function resolveSleepStageBucketTimeZone(
  intervalEntry: PlainObject,
  parentEntry: PlainObject,
  _defaultTimeZone: string | undefined,
): string | undefined {
  // Only provider-supplied zones (or explicit UTC timestamps) can define
  // durable stage buckets. The vault default timezone is mutable profile
  // state, so missing/null provider zones keep stable UTC-day identity.
  return resolveSleepStageCanonicalTimeZone(intervalEntry, parentEntry);
}

function localDayKeyAtMs(timestampMs: number, timeZone: string): string | undefined {
  try {
    return toLocalDayKey(new Date(timestampMs), timeZone);
  } catch {
    return undefined;
  }
}

const appleWorkoutApp = /^com\.apple\.health\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const workoutConnectionPaths = ["connectionId", "connection_id", "providerConnectionId", "provider_connection_id"];

export function junctionWorkoutId(entry: PlainObject) {
  return firstStringFromPaths(entry,JUNCTION_WORKOUT_STABLE_ID_PATHS);
}

function hasWorkoutHardware(entry: PlainObject, type: string | undefined, family: ReturnType<typeof workoutProviderFamily>) {
  const device = firstStringFromPaths(entry, ["source.device_id", "source.deviceId"]);
  return ["watch", "ring", "fitness_tracker", "fitness-tracker", "band", "strap", "chest_strap"].includes(type ?? "") ||
    (type === "wearable" && firstStringFromPaths(entry, ["source.device_id", "source.deviceId", "sourceDeviceId", "source_device_id", "device_id", "deviceId"])) ||
    (family === "polar" && device && (!type || type === "unknown"));
}

function manualFitbitWorkout(entry: PlainObject, provider: string | undefined) {
  if (workoutProviderFamily(provider) !== "fitbit") return false;
  const manualValues = asPlainObject(entry.manualValuesSpecified ?? entry.manual_values_specified);
  return (entry.logType ?? entry.log_type) === "manual" || Object.values(manualValues ?? {}).includes(true);
}

/** Evaluated at the hosted ingestion boundary before raw device and app fields are removed. */
export function junctionWorkoutEvidence(entry: PlainObject, ingestionConnection?: string) {
  const origin = resolveJunctionOrigin(entry);
  const family = workoutProviderFamily(origin.sourceProviderSlug);
  const type = origin.sourceType;
  const id = junctionWorkoutId(entry);
  const app = attestedJunctionAppId(entry);
  const firstParty = appleWorkoutApp.test(app ?? "");
  const revoked = !eligibleWorkoutSource(entry) || manualFitbitWorkout(entry, origin.sourceProviderSlug) || (family === "apple" && app !== undefined && !firstParty);
  const recorder = !revoked && hasWorkoutHardware(entry,type,family) && (family !== "apple" || (type === "watch" && firstParty)) ? origin.sourceProviderSlug : null;
  const connection = firstStringFromPaths(entry, workoutConnectionPaths);
  const scopedInstanceId = id && ingestionConnection && !connection
    ? resolveJunctionOrigin({ ...entry, connectionId: ingestionConnection }).sourceInstanceId : undefined;
  return { revoked: Boolean(id && revoked), recorder, scopedInstanceId,
    accountKey: connection && shortHash(["connection", connection]) };
}

function junctionWorkoutTiming(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
) {
  const timestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const startAtRaw = firstValueFromPaths(entry, ["startAt", "start_at", "start", "timeStart", "time_start"]);
  const startAt = resolveSafeTimestamp(
    startAtRaw,
    resourceContext.sourceProviderSlug,
  );
  const endAtRaw = firstValueFromPaths(entry, ["endAt", "end_at", "end", "timeEnd", "time_end"]);
  const endAt = resolveSafeTimestamp(
    endAtRaw,
    resourceContext.sourceProviderSlug,
  );
  const movingTimeMinutes = resolveWorkoutMovingTimeMinutes(entry);
  const explicitDurationMinutes =
    normalizePositiveIntegerMinutes(
      firstNumberFromPaths(entry, ["durationMinutes", "duration_minutes"]),
    ) ??
    normalizePositiveIntegerMinutes(
      secondsToMinutes(firstNumberFromPaths(entry, ["durationSeconds", "duration_seconds", "duration"])),
    ) ??
    normalizePositiveIntegerMinutes(
      millisecondsToMinutes(firstNumberFromPaths(entry, ["durationMillis", "duration_millis"])),
    );
  const elapsedDurationMinutes = normalizePositiveIntegerMinutes(minutesBetween(startAt, endAt));
  const durationMinutes = explicitDurationMinutes ?? elapsedDurationMinutes ?? normalizePositiveIntegerMinutes(movingTimeMinutes);
  // Queued webhooks can carry evidence prepared before Fitbit manual fields were checked.
  const revoked = resourceContext.workoutEvidence?.revoked === true ||
    Boolean(junctionWorkoutId(entry) && manualFitbitWorkout(entry, resourceContext.sourceProviderSlug));
  const occurredAt = startAt ?? subtractMinutes(endAt, durationMinutes) ?? timestamp.occurredAt ?? (revoked ? context.importedAt ?? new Date().toISOString() : undefined);

  const workoutTimestamp = occurredAt
    ? withTimestampOverride(timestamp, {
      occurredAt,
      dayKey: resolveJunctionWorkoutDayKey(entry, startAtRaw, endAtRaw, occurredAt, timestamp),
      observedAtRaw: stringId(startAtRaw) ?? occurredAt,
    })
    : timestamp;
  if (!occurredAt || (durationMinutes === undefined && !revoked)) {
    return;
  }

  return { occurredAt, workoutTimestamp, startAt, endAt, durationMinutes, movingTimeMinutes, revoked };
}

function reportedRunMinutes(entry: PlainObject, timing: NonNullable<ReturnType<typeof junctionWorkoutTiming>>) {
  if (timing.movingTimeMinutes !== undefined) return timing.movingTimeMinutes;
  const supplied = ["movingTimeMinutes", "moving_time_minutes", "movingTime", "moving_time", "movingTimeMillis", "moving_time_millis"]
    .some(key => Object.hasOwn(entry, key));
  return supplied ? 0 : exactPositiveMinutesBetween(timing.startAt, timing.endAt);
}

function junctionWorkoutAccount(resource: ResourceContext, context: NormalizationContext) {
  return context.workoutAccount ? shortHash([context.workoutAccount, resource.sourceProviderSlug]) : resource.workoutEvidence?.accountKey;
}

// Main may already own the reference made before the ingestion connection was filled in.
function junctionWorkoutRefs(entry: PlainObject, resource: ResourceContext, timestamp: ReturnType<typeof resolveRecordTimestamp>) {
  const original = makeJunctionExternalRef(resource, entry, timestamp, "session");
  const sourceInstanceId = resource.workoutEvidence?.scopedInstanceId;
  if (!sourceInstanceId || sourceInstanceId === resource.origin.sourceInstanceId) return { externalRef: original };
  const scoped = { ...resource, origin: { ...resource.origin, sourceInstanceId } };
  return { externalRef: makeJunctionExternalRef(scoped, entry, timestamp, "session"), legacyExternalRefs: [original] };
}

function pushWorkoutSummary(entry: PlainObject, resourceContext: ResourceContext, context: NormalizationContext): void {
  const timing = junctionWorkoutTiming(entry,resourceContext,context);
  if (!timing) return;
  const { occurredAt, workoutTimestamp, startAt, endAt, durationMinutes, movingTimeMinutes, revoked } = timing;
  const dayKey = workoutTimestamp.dayKey;
  const rawSport = resolveJunctionWorkoutSport([
    firstStringFromPaths(entry, ["sport.slug", "sportSlug", "sport_slug"]),
    firstStringFromPaths(entry, ["sport.type", "sportType", "sport_type"]),
    firstStringFromPaths(entry, ["sport.name", "sportName", "sport_name"]),
    firstStringFromPaths(entry, ["sport"]),
  ]);
  const sportName = trimOptionalToLength(
    firstStringFromPaths(entry, ["sport.name", "sportName", "sport_name", "sport.type", "sportType", "sport_type", "sport"]),
    160,
  );
  const sport = rawSport ? trimSlugToLength(slugify(rawSport, "workout"), 80) : undefined;
  const rawTitle = firstStringFromPaths(entry, ["title", "name"]);
  const rawActivityType = firstStringFromPaths(entry, ["activityType", "activity_type", "sportType", "sport_type", "type"]) ?? rawSport;
  const activityType = resolveJunctionWorkoutActivityType([
    rawActivityType,
    rawSport,
    rawTitle,
  ]);
  const title = trimToLength(
    rawTitle ?? firstStringFromPaths(entry, ["sport.name", "sportName", "sport_name", "sport.type", "sportType", "sport_type", "sport", "activityType", "activity_type"]) ?? "Junction workout",
    160,
  );
  const sourceWorkoutId = trimOptionalToLength(
    junctionWorkoutId(entry),
    200,
  );
  const distanceKm =
    firstNumberFromPaths(entry, ["distanceKm", "distance_km"]) ??
    metersToKilometers(firstNumberFromPaths(entry, ["distanceMeters", "distance_meters", "distance"]));
  const workoutMetrics = buildWorkoutSessionMetrics(entry);

  const origin = buildDataOrigin(entry, resourceContext, workoutTimestamp);
  const evidence = resourceContext.workoutEvidence;
  const reportedRun = providerReportedRun(workoutProviderFamily(resourceContext.sourceProviderSlug), sport);
  if (startAt && endAt && sourceWorkoutId && sport && evidence && !revoked &&
      (reportedRun || evidence.recorder === resourceContext.sourceProviderSlug)) {
    origin.normalizerVersion = "junction-workout.v2";
  }
  context.events.push(stripUndefined({
    kind: "activity_session",
    occurredAt,
    recordedAt: workoutTimestamp.recordedAt,
    dayKey,
    timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
    source: "device",
    title,
    evidenceRoles: resourceContext.evidenceRoles,
    ...junctionWorkoutRefs(entry, resourceContext, workoutTimestamp),
    dataOrigin: origin,
    fields: stripUndefined({
      durationMinutes,
      activityType,
      distanceKm,
      workout: stripUndefined({
        sourceApp: resourceContext.sourceProviderSlug,
        sourceWorkoutId,
        deviceWorkoutRevoked: revoked || undefined,
        workoutAccountKey: junctionWorkoutAccount(resourceContext,context),
        sport,
        sportName,
        startedAt: startAt ?? (revoked ? undefined : occurredAt),
        endedAt: endAt,
        movingTimeMinutes: reportedRun ? reportedRunMinutes(entry, timing) : movingTimeMinutes,
        sessionNote: title,
        metrics: workoutMetrics,
        heartRateZones: buildWorkoutHeartRateZones(entry),
        route: buildWorkoutRouteMetadata(entry),
        exercises: [],
      }),
    }),
  }));
}

const GENERIC_JUNCTION_WORKOUT_ACTIVITY_TYPES = new Set([
  "activity",
  "activity-session",
  "cardio",
  "exercise",
  "fitness",
  "general",
  "other",
  "session",
  "training",
  "unknown",
  "workout",
  "workouts",
]);

function resolveJunctionWorkoutSport(
  candidates: readonly (string | undefined)[],
): string | undefined {
  return candidates.find(
    (candidate) =>
      candidate !== undefined
      && !GENERIC_JUNCTION_WORKOUT_ACTIVITY_TYPES.has(slugify(candidate, "workout")),
  ) ?? candidates.find((candidate) => candidate !== undefined);
}

function resolveJunctionWorkoutActivityType(
  candidates: readonly (string | undefined)[],
): string {
  const normalizedCandidates = candidates.flatMap((candidate) =>
    candidate === undefined ? [] : [slugify(candidate, "workout")]
  );
  return normalizedCandidates.find(
    (candidate) => !GENERIC_JUNCTION_WORKOUT_ACTIVITY_TYPES.has(candidate),
  ) ?? normalizedCandidates[0] ?? "workout";
}

function resolveJunctionWorkoutDayKey(
  entry: PlainObject,
  startAtRaw: unknown,
  endAtRaw: unknown,
  occurredAt: string,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): string | undefined {
  const calendarDayKey = firstIsoDateFromPaths(entry, JUNCTION_LOCAL_CALENDAR_DATE_PATHS);
  if (calendarDayKey) {
    return calendarDayKey;
  }

  const startDayKey = resolveJunctionLocalDayKey(entry, startAtRaw, occurredAt);
  if (stringId(startAtRaw) !== undefined) {
    return startDayKey ?? timestamp.dayKey;
  }

  const endOffsetSeconds = readEmbeddedTimestampOffsetSeconds(endAtRaw);
  if (endOffsetSeconds !== undefined) {
    const endOffsetDayKey = extractLocalDayKeyFromUtcOffset(occurredAt, endOffsetSeconds);
    if (endOffsetDayKey) {
      return endOffsetDayKey;
    }
  }

  const computedOccurredDayKey = resolveJunctionLocalDayKey(entry, occurredAt, occurredAt, "utc");
  if (computedOccurredDayKey) {
    return computedOccurredDayKey;
  }

  if (
    timestamp.observedAtRaw
    && (timestamp.timestampSemantics === "floating" || isDateOnlyJunctionTimestamp(timestamp.observedAtRaw))
  ) {
    return timestamp.dayKey;
  }

  return undefined;
}

function readEmbeddedTimestampOffsetSeconds(value: unknown): number | undefined {
  const rawTimestamp = stringId(value)?.trim();
  const offset = rawTimestamp ? /([+-]\d{2}:?\d{2})$/u.exec(rawTimestamp)?.[1] : undefined;
  const offsetMinutes = offset ? parseJunctionTimeZoneOffsetMinutes(offset) : undefined;
  return offsetMinutes === undefined ? undefined : offsetMinutes * 60;
}

function pushMealSummary(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
): void {
  const resolvedTimestamp = resolveJunctionMealTimestamp(entry, context, resourceContext.sourceProviderSlug);
  if (!resolvedTimestamp) {
    return;
  }

  const { occurredAt, timestamp: mealTimestamp } = resolvedTimestamp;
  const foodItems = listJunctionMealFoodItems(entry);
  const ingredients = buildJunctionMealIngredients(entry, foodItems);
  const nutrition = buildJunctionMealNutrition(entry, resourceContext, foodItems);

  context.events.push(stripUndefined({
    kind: "meal",
    occurredAt,
    recordedAt: mealTimestamp.recordedAt,
    dayKey: mealTimestamp.dayKey,
    timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
    source: "device",
    title: resolveJunctionMealTitle(entry),
    evidenceRoles: resourceContext.evidenceRoles,
    externalRef: makeJunctionExternalRef(resourceContext, entry, mealTimestamp, "meal"),
    dataOrigin: buildDataOrigin(entry, resourceContext, mealTimestamp),
    fields: stripUndefined({
      mealId: buildJunctionMealId(resourceContext, entry, mealTimestamp),
      ingredients,
      nutrition,
    }),
  }));
}

// Junction profile summaries report height as an integer in centimeters
// (docs.junction.com/api-reference/data/profile/get-summary).
const JUNCTION_PROFILE_METRICS: readonly MetricDescriptor[] = [
  {
    metric: "height",
    unit: "cm",
    title: "Junction height",
    paths: ["height", "heightCm", "height_cm", "heightCentimeters", "height_centimeters"],
  },
];
const JUNCTION_PROFILE_BIRTH_DATE_PATHS = [
  "birthDate",
  "birth_date",
  "dateOfBirth",
  "date_of_birth",
  "dob",
] as const;
const JUNCTION_PROFILE_GENDER_PATHS = ["gender", "reportedGender"] as const;
// `gender` is deliberately not a fallback: Junction documents it as a
// distinct enum from biological sex, so each lands under its own label and
// the reported gender also receives its own typed canonical field.
const JUNCTION_PROFILE_SEX_PATHS = [
  "sex",
  "biologicalSex",
  "biological_sex",
] as const;
const JUNCTION_PROFILE_AUTHORITATIVE_FACET_PREFIXES = [
  "height",
  "gender",
  "profile-demographics",
] as const;
const JUNCTION_MENSTRUAL_AUTHORITATIVE_FACET_PREFIXES = [
  "period-length-days",
  "cycle-length-days",
  "menstrual-flow",
  "ovulation-test",
  "pregnancy-test",
  "cervical-mucus",
  "intermenstrual-bleeding",
  "home-progesterone-test",
  "progesterone-test",
  "contraceptive",
  "sexual-activity",
  "menstrual-cycle-deviation",
] as const;

function pushJunctionAuthoritativeSummaryEventSet(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  emittedEvents: readonly DeviceEventPayload[],
): void {
  const facetPrefixes = resourceContext.resource === "profile"
    ? JUNCTION_PROFILE_AUTHORITATIVE_FACET_PREFIXES
    : resourceContext.resource === "menstrual_cycle"
      && firstValueFromPaths(entry, ["isPredicted", "is_predicted"]) !== true
      ? JUNCTION_MENSTRUAL_AUTHORITATIVE_FACET_PREFIXES
      : undefined;
  const explicitId = firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);
  const version = junctionAuthoritativeSummaryVersion(resourceContext, entry);
  if (!facetPrefixes || !explicitId || !version) {
    return;
  }

  const timestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const identity = makeJunctionExternalRef(
    resourceContext,
    entry,
    timestamp,
    facetPrefixes[0],
  );
  const currentFacets = emittedEvents.flatMap((event) => {
    const externalRef = event.externalRef;
    return externalRef?.system === identity.system
      && externalRef.resourceType === identity.resourceType
      && externalRef.resourceId === identity.resourceId
      && externalRef.version === version
      && externalRef.facet
      ? [externalRef.facet]
      : [];
  });

  context.authoritativeEventSets.push({
    system: identity.system,
    resourceType: identity.resourceType,
    resourceId: identity.resourceId,
    version,
    facetPrefixes: [...facetPrefixes],
    currentFacets: [...new Set(currentFacets)].sort(),
  });
}

// Junction profile is a single current-state snapshot per source. Height
// follows the body-summary observation pattern; gender is a distinct
// categorical measurement, while birth date, biological sex, and wheelchair
// use remain one structured note. Gender must never be folded into or labeled
// as biological sex.
function pushProfileSummary(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
): void {
  const baseTimestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  // Profile entries carry no observed-at timestamp, so the generic resolver
  // falls back to the sync window. Pin the FULL event time (occurredAt,
  // recordedAt, dayKey) plus the identity-bearing observedAtRaw to the
  // provider's stable creation timestamp (falling back to updated-at for
  // legacy rows that omit it): a window-drifting or mutable updated-at
  // occurredAt would revise the event spine on every reconcile and duplicate
  // the profile across month shards. Version ordering remains updated-at-first
  // in junctionAuthoritativeSummaryVersion below.
  // Junction documents created_at/updated_at as REQUIRED on
  // ClientFacingProfile, so a row without them is malformed input and
  // deliberately stays raw-only rather than getting an invented time.
  const providerTimestampRaw = firstValueFromPaths(entry, ["createdAt", "created_at", "updatedAt", "updated_at"]);
  const providerTimestamp = resolveSafeTimestamp(providerTimestampRaw, resourceContext.sourceProviderSlug);
  const pinnedOccurredAt = baseTimestamp.observedAtRaw ? baseTimestamp.occurredAt : providerTimestamp;
  if (!pinnedOccurredAt) {
    return;
  }
  const timestamp = withTimestampOverride(baseTimestamp, {
    occurredAt: pinnedOccurredAt,
    recordedAt: baseTimestamp.observedAtRaw ? baseTimestamp.recordedAt : providerTimestamp,
    dayKey: extractIsoDatePrefix(pinnedOccurredAt) ?? baseTimestamp.dayKey,
    observedAtRaw: pinnedOccurredAt,
  });
  const profileNormalizerVersion = firstStringFromPaths(entry, ["stableResourceId"])
      || firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS)
    ? JUNCTION_STABLE_PROFILE_CREATED_AT_NORMALIZER_VERSION
    : JUNCTION_NO_ID_PROFILE_NORMALIZER_VERSION;

  pushObservationMetrics(
    entry,
    resourceContext,
    context,
    JUNCTION_PROFILE_METRICS,
    timestamp,
    { normalizerVersion: profileNormalizerVersion },
  );

  if (!timestamp.occurredAt) {
    return;
  }

  const reportedGender = readJunctionProfileGender(entry);
  if (reportedGender) {
    context.events.push(stripUndefined({
      kind: "measurement",
      occurredAt: timestamp.occurredAt,
      recordedAt: timestamp.recordedAt,
      dayKey: timestamp.dayKey,
      source: "device",
      title: "Junction gender",
      evidenceRoles: resourceContext.evidenceRoles,
      externalRef: makeJunctionExternalRef(resourceContext, entry, timestamp, "gender"),
      dataOrigin: buildDataOrigin(entry, resourceContext, timestamp, {
        normalizerVersion: profileNormalizerVersion,
      }),
      fields: {
        measurements: [{
          metric: "gender",
          value: 1,
          unit: "recording",
          qualifiers: { gender: reportedGender },
        }],
      },
    }));
  }

  const birthDate = firstIsoDateFromPaths(entry, JUNCTION_PROFILE_BIRTH_DATE_PATHS);
  const sex = readJunctionProfileSex(entry);
  const wheelchairUse = firstValueFromPaths(entry, ["wheelchairUse", "wheelchair_use"]);
  const segments = [
    birthDate ? `Birth date: ${birthDate}.` : undefined,
    sex ? `Biological sex: ${sex}.` : undefined,
    typeof wheelchairUse === "boolean" ? `Wheelchair use: ${wheelchairUse ? "yes" : "no"}.` : undefined,
  ].filter((segment): segment is string => segment !== undefined);

  if (segments.length === 0) {
    return;
  }

  context.events.push(stripUndefined({
    kind: "note",
    occurredAt: timestamp.occurredAt,
    recordedAt: timestamp.recordedAt,
    dayKey: timestamp.dayKey,
    source: "device",
    title: "Junction profile",
    note: trimToLength(segments.join(" "), 4000),
    evidenceRoles: resourceContext.evidenceRoles,
    externalRef: makeJunctionExternalRef(resourceContext, entry, timestamp, "profile-demographics"),
    dataOrigin: buildDataOrigin(entry, resourceContext, timestamp, {
      normalizerVersion: profileNormalizerVersion,
    }),
  }));
}

function readJunctionProfileGender(entry: PlainObject): "female" | "male" | "other" | undefined {
  const value = firstStringFromPaths(entry, JUNCTION_PROFILE_GENDER_PATHS)?.trim().toLowerCase();
  return value === "female" || value === "male" || value === "other"
    ? value
    : undefined;
}

function readJunctionProfileSex(entry: PlainObject): string | undefined {
  const value = firstStringFromPaths(entry, JUNCTION_PROFILE_SEX_PATHS);
  if (!value || value.trim().toLowerCase() === "unknown") {
    return undefined;
  }

  return trimToLength(value, 40);
}

// Flow categories are a real ordinal intensity scale; the provider label is
// preserved as a measurement qualifier.
const JUNCTION_MENSTRUAL_FLOW_ORDINALS: Readonly<Record<string, number>> = Object.freeze({
  none: 0,
  light: 1,
  medium: 2,
  heavy: 3,
});
const JUNCTION_CERVICAL_MUCUS_QUALITIES = new Set([
  "dry",
  "sticky",
  "creamy",
  "watery",
  "egg_white",
]);
const JUNCTION_CONTRACEPTIVE_TYPES = new Set([
  "implant",
  "injection",
  "iud",
  "intravaginal_ring",
  "oral",
  "patch",
]);
const JUNCTION_MENSTRUAL_DEVIATIONS = new Set([
  "persistent_intermenstrual_bleeding",
  "prolonged_menstrual_periods",
  "irregular_menstrual_cycles",
  "infrequent_menstrual_cycles",
]);
const JUNCTION_OVULATION_TEST_RESULT_VALUES: Readonly<Record<string, number>> = Object.freeze({
  negative: 0,
  positive: 1,
  luteinizing_hormone_surge: 1,
  estrogen_surge: 1,
});
const JUNCTION_PREGNANCY_TEST_RESULT_VALUES: Readonly<Record<string, number>> = Object.freeze({
  negative: 0,
  positive: 1,
});
const JUNCTION_PROGESTERONE_TEST_RESULT_VALUES: Readonly<Record<string, number>> = Object.freeze({
  negative: 0,
  positive: 1,
});
const JUNCTION_MENSTRUAL_CYCLE_LIMIT = 64;
const JUNCTION_MENSTRUAL_FACT_LIMIT = 512;

type JunctionMenstrualFactKind =
  | "basal_body_temperature"
  | "cervical_mucus"
  | "contraceptive"
  | "detected_deviation"
  | "home_pregnancy_test"
  | "home_progesterone_test"
  | "intermenstrual_bleeding"
  | "menstrual_flow"
  | "ovulation_test"
  | "sexual_activity";

interface JunctionMenstrualFactDraft {
  canonical: boolean;
  date: string;
  kind: JunctionMenstrualFactKind;
  value?: string | number | boolean;
}

interface JunctionMenstrualEvidenceFact extends Omit<JunctionMenstrualFactDraft, "canonical"> {
  cycleRecordHash: string;
}

interface JunctionPreparedMenstrualFact extends JunctionMenstrualEvidenceFact {
  canonical: boolean;
  isPredicted: boolean;
}

interface JunctionPreparedMenstrualCycle {
  entry: PlainObject;
  evidence: PlainObject;
  facts: JunctionPreparedMenstrualFact[];
  isPredicted: boolean;
  originFallback: JunctionOriginFallback;
  recordHash: string;
  sortDate?: string;
}

interface JunctionPreparedMenstrualCycleSummary {
  cycles: JunctionPreparedMenstrualCycle[];
  evidence: PlainObject;
}

function prepareJunctionMenstrualCycleSummary(
  payload: unknown,
  connectionsByKey?: ReadonlyMap<string, PlainObject>,
): JunctionPreparedMenstrualCycleSummary {
  const sortedSourceCycles = resourceEntries(payload, "menstrual_cycle")
    .map(({ entry, originFallback }) => {
      const connection = connectionsByKey
        ? resolveEntryConnection(entry, connectionsByKey)
        : undefined;
      return prepareJunctionMenstrualCycle(
        entry,
        buildJunctionOriginFallback(connection, originFallback),
      );
    })
    .sort(comparePreparedJunctionMenstrualCycles);
  const sourceCyclesByHash = new Map<string, JunctionPreparedMenstrualCycle>();
  for (const cycle of sortedSourceCycles) {
    const existing = sourceCyclesByHash.get(cycle.recordHash);
    if (!existing) {
      sourceCyclesByHash.set(cycle.recordHash, cycle);
      continue;
    }
    existing.facts.push(...cycle.facts);
  }
  const sourceCycles = [...sourceCyclesByHash.values()];
  const admittedCycles = sourceCycles.slice(0, JUNCTION_MENSTRUAL_CYCLE_LIMIT);
  const uniqueFacts = new Map<string, JunctionPreparedMenstrualFact>();

  for (const fact of admittedCycles.flatMap((cycle) => cycle.facts).sort(compareJunctionMenstrualFacts)) {
    const key = junctionMenstrualFactSortKey(fact);
    if (!uniqueFacts.has(key)) {
      uniqueFacts.set(key, fact);
    }
  }

  const allFacts = [...uniqueFacts.values()];
  const admittedFacts = allFacts.slice(0, JUNCTION_MENSTRUAL_FACT_LIMIT);
  const factsByCycle = new Map<string, JunctionPreparedMenstrualFact[]>();
  for (const fact of admittedFacts) {
    const facts = factsByCycle.get(fact.cycleRecordHash) ?? [];
    facts.push(fact);
    factsByCycle.set(fact.cycleRecordHash, facts);
  }

  return {
    cycles: admittedCycles.map((cycle) => ({
      ...cycle,
      facts: factsByCycle.get(cycle.recordHash) ?? [],
    })),
    evidence: {
      schema: "junction.menstrual_cycle_evidence.v1",
      provider: "junction",
      resource: "menstrual_cycle",
      cycleCount: admittedCycles.length,
      factCount: admittedFacts.length,
      omittedCycleCount: Math.max(0, sourceCycles.length - admittedCycles.length),
      omittedFactCount: Math.max(0, allFacts.length - admittedFacts.length),
      cycles: admittedCycles.map((cycle) => ({
        ...cycle.evidence,
        factCount: factsByCycle.get(cycle.recordHash)?.length ?? 0,
      })),
      facts: admittedFacts.map(({ canonical: _canonical, isPredicted: _isPredicted, ...fact }) => fact),
    },
  };
}

function prepareJunctionMenstrualCycle(
  entry: PlainObject,
  originFallback: JunctionOriginFallback,
): JunctionPreparedMenstrualCycle {
  const isPredicted = firstValueFromPaths(entry, ["isPredicted", "is_predicted"]) === true;
  const drafts = collectJunctionMenstrualFactDrafts(entry);
  const origin = resolveJunctionOrigin(entry, originFallback);
  const sourceProviderSlug = origin.sourceProviderSlug;
  const sourceType = origin.sourceType;
  const explicitId = firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);
  const periodStart = firstIsoDateFromPaths(entry, ["periodStart", "period_start"]);
  const periodEnd = firstIsoDateFromPaths(entry, ["periodEnd", "period_end"]);
  const cycleEnd = firstIsoDateFromPaths(entry, ["cycleEnd", "cycle_end"]);
  const createdAt = trimOptionalToLength(firstStringFromPaths(entry, ["createdAt", "created_at"]), 80);
  const updatedAt = trimOptionalToLength(firstStringFromPaths(entry, ["updatedAt", "updated_at"]), 80);
  const legacyCycleStart = firstIsoDateFromPaths(entry, ["cycleStart", "cycle_start"]);
  const legacyCycleDay = firstNumberFromPaths(entry, ["cycleDay", "cycle_day"]);
  const legacyPeriodLengthDays = firstNumberFromPaths(entry, ["periodLengthDays", "period_length_days"]);
  const legacyCycleLengthDays = firstNumberFromPaths(entry, ["cycleLengthDays", "cycle_length_days"]);
  const recordHash = shortHash([
    "menstrual-cycle",
    sourceProviderSlug,
    sourceType,
    origin.sourceInstanceId,
    explicitId,
    periodStart,
    periodEnd,
    cycleEnd,
    createdAt,
    updatedAt,
    isPredicted,
    legacyCycleStart,
    legacyCycleDay,
    legacyPeriodLengthDays,
    legacyCycleLengthDays,
  ]);
  const facts = drafts.map((fact) => ({
    ...fact,
    cycleRecordHash: recordHash,
    isPredicted,
  }));
  const evidence = stripUndefined({
    recordHash,
    sourceProviderSlug,
    sourceType,
    isPredicted,
    periodStart,
    periodEnd,
    cycleEnd,
    createdAt,
    updatedAt,
    legacyCycleStart,
    legacyCycleDay,
    legacyPeriodLengthDays,
    legacyCycleLengthDays,
  });
  const scalarEntry = stripUndefined({
    id: explicitId,
    period_start: periodStart,
    period_end: periodEnd,
    cycle_end: cycleEnd,
    created_at: createdAt,
    updated_at: updatedAt,
    is_predicted: isPredicted,
  });

  return {
    entry: scalarEntry,
    evidence,
    facts,
    isPredicted,
    originFallback: { ...origin },
    recordHash,
    sortDate: firstStrictIsoDateFromPaths(entry, [
      "periodStart",
      "period_start",
      "cycleEnd",
      "cycle_end",
      "periodEnd",
      "period_end",
    ]),
  };
}

function collectJunctionMenstrualFactDrafts(entry: PlainObject): JunctionMenstrualFactDraft[] {
  const facts: JunctionMenstrualFactDraft[] = [];
  const pushEnumFacts = (
    paths: readonly string[],
    kind: JunctionMenstrualFactKind,
    valuePaths: readonly string[],
    isCanonical: (value: string) => boolean,
  ): void => {
    for (const sub of junctionDatedEvidenceSubEntries(entry, paths)) {
      const value = normalizeJunctionMenstrualEvidenceLabel(
        firstStringFromPaths(sub.entry, valuePaths),
      );
      if (value) {
        facts.push({
          canonical: isStrictIsoDate(sub.date) && isCanonical(value),
          date: sub.date,
          kind,
          value,
        });
      }
    }
  };

  pushEnumFacts(
    ["menstrualFlow", "menstrual_flow"],
    "menstrual_flow",
    ["flow"],
    (value) => Object.hasOwn(JUNCTION_MENSTRUAL_FLOW_ORDINALS, value),
  );
  pushEnumFacts(
    ["cervicalMucus", "cervical_mucus"],
    "cervical_mucus",
    ["quality"],
    (value) => JUNCTION_CERVICAL_MUCUS_QUALITIES.has(value),
  );
  pushEnumFacts(
    ["contraceptive"],
    "contraceptive",
    ["type"],
    (value) => JUNCTION_CONTRACEPTIVE_TYPES.has(value),
  );
  pushEnumFacts(
    ["detectedDeviations", "detected_deviations"],
    "detected_deviation",
    ["deviation"],
    (value) => JUNCTION_MENSTRUAL_DEVIATIONS.has(value),
  );
  pushEnumFacts(
    ["ovulationTest", "ovulation_test"],
    "ovulation_test",
    ["testResult", "test_result"],
    (value) => Object.hasOwn(JUNCTION_OVULATION_TEST_RESULT_VALUES, value),
  );
  pushEnumFacts(
    ["homePregnancyTest", "home_pregnancy_test"],
    "home_pregnancy_test",
    ["testResult", "test_result"],
    (value) => Object.hasOwn(JUNCTION_PREGNANCY_TEST_RESULT_VALUES, value),
  );
  pushEnumFacts(
    ["homeProgesteroneTest", "home_progesterone_test"],
    "home_progesterone_test",
    ["testResult", "test_result"],
    (value) => Object.hasOwn(JUNCTION_PROGESTERONE_TEST_RESULT_VALUES, value),
  );

  for (const sub of junctionDatedEvidenceSubEntries(entry, ["intermenstrualBleeding", "intermenstrual_bleeding"])) {
    facts.push({
      canonical: isStrictIsoDate(sub.date),
      date: sub.date,
      kind: "intermenstrual_bleeding",
    });
  }
  for (const sub of junctionDatedEvidenceSubEntries(entry, ["basalBodyTemperature", "basal_body_temperature"])) {
    const value = finiteNumber(firstValueFromPaths(sub.entry, ["value"]));
    if (value !== undefined) {
      facts.push({ canonical: false, date: sub.date, kind: "basal_body_temperature", value });
    }
  }
  for (const sub of junctionDatedEvidenceSubEntries(entry, ["sexualActivity", "sexual_activity"])) {
    const rawProtectionUsed = firstValueFromPaths(sub.entry, ["protectionUsed", "protection_used"]);
    if (rawProtectionUsed === undefined || rawProtectionUsed === null || typeof rawProtectionUsed === "boolean") {
      facts.push(stripUndefined({
        canonical: isStrictIsoDate(sub.date),
        date: sub.date,
        kind: "sexual_activity" as const,
        value: typeof rawProtectionUsed === "boolean" ? rawProtectionUsed : undefined,
      }));
      continue;
    }

    const invalidValue = normalizeJunctionMenstrualEvidenceLabel(String(rawProtectionUsed));
    if (invalidValue) {
      facts.push({
        canonical: false,
        date: sub.date,
        kind: "sexual_activity",
        value: invalidValue,
      });
    }
  }

  return facts;
}

function comparePreparedJunctionMenstrualCycles(
  left: JunctionPreparedMenstrualCycle,
  right: JunctionPreparedMenstrualCycle,
): number {
  return Number(left.isPredicted) - Number(right.isPredicted)
    || compareNewestOptionalIsoDates(left.sortDate, right.sortDate)
    || left.recordHash.localeCompare(right.recordHash);
}

function compareJunctionMenstrualFacts(
  left: JunctionPreparedMenstrualFact,
  right: JunctionPreparedMenstrualFact,
): number {
  return Number(left.isPredicted) - Number(right.isPredicted)
    || Number(!left.canonical) - Number(!right.canonical)
    || compareNewestOptionalIsoDates(
      isStrictIsoDate(left.date) ? left.date : undefined,
      isStrictIsoDate(right.date) ? right.date : undefined,
    )
    || junctionMenstrualFactSortKey(left).localeCompare(junctionMenstrualFactSortKey(right));
}

function compareNewestOptionalIsoDates(
  left: string | undefined,
  right: string | undefined,
): number {
  if (left && right) {
    return right.localeCompare(left);
  }
  return left ? -1 : right ? 1 : 0;
}

function junctionMenstrualFactSortKey(fact: JunctionMenstrualEvidenceFact): string {
  return JSON.stringify([
    fact.cycleRecordHash,
    fact.date,
    fact.kind,
    fact.value ?? null,
  ]);
}

function normalizeJunctionMenstrualEvidenceLabel(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized ? trimToLength(normalized, 80) : undefined;
}

// One Junction menstrual cycle summary per cycle (~13/year). The caller has
// already selected the deterministic admitted flat fact set. Predicted cycles
// are upstream forecasts, not canonical facts.
function pushMenstrualCycleSummary(
  cycle: JunctionPreparedMenstrualCycle,
  resourceContext: ResourceContext,
  context: NormalizationContext,
): void {
  if (cycle.isPredicted) {
    return;
  }

  const entry = cycle.entry;
  const baseTimestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const periodStart = firstStrictIsoDateFromPaths(entry, ["periodStart", "period_start"]);
  const periodEnd = firstStrictIsoDateFromPaths(entry, ["periodEnd", "period_end"]);
  const cycleEnd = firstStrictIsoDateFromPaths(entry, ["cycleEnd", "cycle_end"]);
  const dailyFactFacet = (
    prefix: string,
    fact: JunctionMenstrualEvidenceFact,
  ): string => `${prefix}-${fact.date}-${shortHash([
    "menstrual-fact",
    prefix,
    fact.date,
    fact.kind,
    fact.value ?? null,
  ])}`;

  if (periodStart) {
    const cycleTimestamp = junctionDateOnlyTimestamp(baseTimestamp, periodStart);
    // Junction currently documents period_start, period_end, and cycle_end.
    // Legacy cycle_start and scalar length aliases remain evidence-only.
    const cycleObservations = [
      {
        metric: "period-length-days",
        title: "Junction period length",
        value: inclusiveDaysBetween(periodStart, periodEnd),
      },
      {
        metric: "cycle-length-days",
        title: "Junction cycle length",
        value: inclusiveDaysBetween(periodStart, cycleEnd),
      },
    ];

    for (const observation of cycleObservations) {
      if (observation.value === undefined) {
        continue;
      }

      context.events.push(stripUndefined({
        kind: "observation",
        occurredAt: cycleTimestamp.occurredAt,
        recordedAt: cycleTimestamp.recordedAt,
        dayKey: cycleTimestamp.dayKey,
        source: "device",
        title: observation.title,
        evidenceRoles: resourceContext.evidenceRoles,
        externalRef: makeJunctionExternalRef(resourceContext, entry, cycleTimestamp, observation.metric),
        dataOrigin: buildDataOrigin(entry, resourceContext, cycleTimestamp),
        fields: {
          metric: observation.metric,
          observationGrain: "summary",
          value: observation.value,
          unit: "days",
        },
      }));
    }
  }

  // Basal temperature stays evidence-only here because the dedicated sparse
  // daily resource is its canonical owner. Every other event is emitted from
  // the same admitted fact used by bounded evidence and receipt hashing.
  for (const fact of cycle.facts) {
    if (!fact.canonical || fact.kind === "basal_body_temperature") {
      continue;
    }

    const value = typeof fact.value === "string" ? fact.value : undefined;
    let input: Parameters<typeof pushJunctionCycleDailyMeasurement>[4] | undefined;
    switch (fact.kind) {
      case "menstrual_flow": {
        const ordinal = value ? JUNCTION_MENSTRUAL_FLOW_ORDINALS[value] : undefined;
        if (value && ordinal !== undefined) {
          input = {
            date: fact.date,
            facet: dailyFactFacet("menstrual-flow", fact),
            measurement: { metric: "menstrual-flow", value: ordinal, unit: "score", qualifiers: { flow: value } },
            title: "Junction menstrual flow",
          };
        }
        break;
      }
      case "ovulation_test":
      case "home_pregnancy_test":
      case "home_progesterone_test": {
        const definition = fact.kind === "ovulation_test"
          ? { metric: "ovulation-test", title: "Junction ovulation test", values: JUNCTION_OVULATION_TEST_RESULT_VALUES }
          : fact.kind === "home_pregnancy_test"
            ? { metric: "pregnancy-test", title: "Junction pregnancy test", values: JUNCTION_PREGNANCY_TEST_RESULT_VALUES }
            : { metric: "progesterone-test", title: "Junction progesterone test", values: JUNCTION_PROGESTERONE_TEST_RESULT_VALUES };
        const ordinal = value ? definition.values[value] : undefined;
        if (value && ordinal !== undefined) {
          input = {
            date: fact.date,
            facet: dailyFactFacet(definition.metric, fact),
            measurement: { metric: definition.metric, value: ordinal, unit: "result", qualifiers: { result: value } },
            title: definition.title,
          };
        }
        break;
      }
      case "cervical_mucus":
        if (value) {
          input = {
            date: fact.date,
            facet: dailyFactFacet("cervical-mucus", fact),
            measurement: { metric: "cervical-mucus", value: 1, unit: "observation", qualifiers: { quality: value } },
            title: "Junction cervical mucus",
          };
        }
        break;
      case "intermenstrual_bleeding":
        input = {
          date: fact.date,
          facet: dailyFactFacet("intermenstrual-bleeding", fact),
          measurement: { metric: "intermenstrual-bleeding", value: 1, unit: "event", qualifiers: { bleeding: "intermenstrual" } },
          title: "Junction intermenstrual bleeding",
        };
        break;
      case "contraceptive":
        if (value) {
          input = {
            date: fact.date,
            facet: dailyFactFacet("contraceptive", fact),
            measurement: { metric: "contraceptive-use", value: 1, unit: "event", qualifiers: { type: value } },
            title: "Junction contraceptive use",
          };
        }
        break;
      case "sexual_activity":
        input = {
          date: fact.date,
          facet: dailyFactFacet("sexual-activity", fact),
          measurement: {
            metric: "sexual-activity",
            value: 1,
            unit: "event",
            qualifiers: typeof fact.value === "boolean" ? { "protection-used": fact.value } : {},
          },
          title: "Junction sexual activity",
        };
        break;
      case "detected_deviation":
        if (value) {
          input = {
            date: fact.date,
            facet: dailyFactFacet("menstrual-cycle-deviation", fact),
            measurement: { metric: "menstrual-cycle-deviation", value: 1, unit: "flag", qualifiers: { deviation: value } },
            title: "Junction cycle deviation",
          };
        }
        break;
    }

    if (input) {
      pushJunctionCycleDailyMeasurement(entry, resourceContext, context, baseTimestamp, input);
    }
  }
}

interface JunctionDatedSubEntry {
  date: string;
  entry: PlainObject;
}

function junctionDatedSubEntries(entry: PlainObject, paths: readonly string[]): JunctionDatedSubEntry[] {
  return junctionDatedEvidenceSubEntries(entry, paths).filter((subEntry) =>
    isStrictIsoDate(subEntry.date)
  );
}

function junctionDatedEvidenceSubEntries(
  entry: PlainObject,
  paths: readonly string[],
): JunctionDatedSubEntry[] {
  const subEntries: JunctionDatedSubEntry[] = [];

  for (const value of asArray(firstValueFromPaths(entry, paths))) {
    const subEntry = asPlainObject(value);
    const date = trimOptionalToLength(
      subEntry ? firstStringFromPaths(subEntry, ["date"]) : undefined,
      40,
    );
    if (subEntry && date) {
      subEntries.push({ date, entry: subEntry });
    }
  }

  return subEntries;
}

function pushJunctionCycleDailyMeasurement(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  baseTimestamp: ReturnType<typeof resolveRecordTimestamp>,
  input: {
    date: string;
    facet: string;
    measurement: {
      metric: string;
      value: number;
      unit: string;
      qualifiers?: MeasurementQualifiers;
    };
    title: string;
  },
): void {
  const timestamp = junctionDateOnlyTimestamp(baseTimestamp, input.date);

  context.events.push(stripUndefined({
    kind: "measurement",
    occurredAt: timestamp.occurredAt,
    recordedAt: timestamp.recordedAt,
    dayKey: timestamp.dayKey,
    source: "device",
    title: input.title,
    evidenceRoles: resourceContext.evidenceRoles,
    externalRef: makeJunctionExternalRef(resourceContext, entry, timestamp, input.facet),
    dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
    fields: {
      measurements: [stripUndefined(input.measurement)],
    },
  }));
}

function junctionDateOnlyTimestamp(
  baseTimestamp: ReturnType<typeof resolveRecordTimestamp>,
  date: string,
): ReturnType<typeof resolveRecordTimestamp> {
  return withTimestampOverride(baseTimestamp, {
    occurredAt: `${date}T00:00:00.000Z`,
    recordedAt: baseTimestamp.recordedAt ?? `${date}T00:00:00.000Z`,
    dayKey: date,
    observedAtRaw: date,
  });
}

function inclusiveDaysBetween(startDate: string, endDate: string | undefined): number | undefined {
  if (!endDate) {
    return undefined;
  }

  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return undefined;
  }

  const days = Math.round((end - start) / 86_400_000) + 1;
  return days >= 1 && days <= 120 ? days : undefined;
}

// Summary and voltage-feature contexts deliberately use different resource
// identities. Core revisions are whole-record replacements, so sharing an
// owner here would let a compact voltage feature erase summary classification.
function pushElectrocardiogramSummary(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
): void {
  const baseTimestamp = resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const sessionStartRaw = firstValueFromPaths(entry, ["sessionStart", "session_start"]);
  const sessionStart = resolveSafeTimestamp(sessionStartRaw, resourceContext.sourceProviderSlug);
  // A recording is a point-in-time clinical fact: without a valid
  // session_start the row stays raw-only rather than inheriting a
  // sync-window/import-time fallback that would invent the recording
  // moment (and let the externalRef drift with the fetch window).
  const occurredAt = sessionStart;

  if (!occurredAt) {
    return;
  }

  const timestamp = withTimestampOverride(baseTimestamp, {
    occurredAt,
    dayKey: extractIsoDatePrefix(occurredAt) ?? baseTimestamp.dayKey,
    observedAtRaw: stringId(sessionStartRaw) ?? baseTimestamp.observedAtRaw ?? occurredAt,
  });
  const classification = trimOptionalToLength(firstStringFromPaths(entry, ["classification"]), 80);
  const inconclusiveCause = trimOptionalToLength(
    firstStringFromPaths(entry, ["inconclusiveCause", "inconclusive_cause"]),
    80,
  );
  const heartRateMeanRaw = firstNonNegativeNumberFromPaths(entry, ["heartRateMean", "heart_rate_mean"]);
  // Plausibility window matching the other vitals in this stack: ECG mean HR
  // outside 20-300 bpm is sensor noise, not a reading.
  const heartRateMean = heartRateMeanRaw !== undefined && heartRateMeanRaw >= 20 && heartRateMeanRaw <= 300
    ? heartRateMeanRaw
    : undefined;
  const sampleCount = firstNonNegativeNumberFromPaths(entry, ["voltageSampleCount", "voltage_sample_count"]);
  const qualifiers = stripUndefined({
    classification,
    "inconclusive-cause": inconclusiveCause,
  });
  const measurementBase = Object.keys(qualifiers).length > 0 ? { qualifiers } : {};
  const numericMeasurements = [
    ...(heartRateMean !== undefined
      ? [{ metric: "ecg-heart-rate-mean", value: heartRateMean, unit: "bpm", ...measurementBase }]
      : []),
    ...(sampleCount !== undefined
      ? [{ metric: "ecg-voltage-sample-count", value: sampleCount, unit: "count", ...measurementBase }]
      : []),
  ];
  // A classification with no surviving numeric metrics is still the
  // clinically meaningful fact of the recording (the backfill completion
  // predicate already treats classification as useful evidence): land it as
  // a categorical recording flag (menstrual deviation pattern) instead of
  // silently leaving the record raw-only.
  const measurements = numericMeasurements.length > 0
    ? numericMeasurements
    : classification !== undefined
      ? [{ metric: "ecg-recording", value: 1, unit: "recording", ...measurementBase }]
      : [];

  if (measurements.length === 0) {
    return;
  }

  context.events.push(stripUndefined({
    kind: "measurement",
    occurredAt,
    recordedAt: timestamp.recordedAt,
    dayKey: timestamp.dayKey,
    timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
    source: "device",
    title: classification ? `Junction ECG (${classification.replaceAll("_", " ")})` : "Junction ECG",
    evidenceRoles: resourceContext.evidenceRoles,
    externalRef: makeJunctionExternalRef(resourceContext, entry, timestamp, "ecg-recording"),
    dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
    fields: {
      measurements,
    },
  }));
}

function resolveJunctionMealTimestamp(
  entry: PlainObject,
  context: Pick<NormalizationContext, "importedAt" | "windowEnd" | "windowStart">,
  sourceProviderSlug: string | undefined,
): { occurredAt: string; timestamp: ReturnType<typeof resolveRecordTimestamp> } | null {
  const timestamp = resolveRecordTimestamp(entry, context, sourceProviderSlug);
  const calendarDayKey = firstIsoDateFromPaths(entry, JUNCTION_MEAL_CALENDAR_DATE_PATHS);
  const calendarOccurredAt = calendarDayKey ? `${calendarDayKey}T00:00:00.000Z` : undefined;
  const shouldUseCalendarOccurredAt = Boolean(
    calendarOccurredAt
      && (
        !timestamp.observedAtRaw
        || timestamp.timestampSemantics === "floating"
        || isDateOnlyJunctionTimestamp(timestamp.observedAtRaw)
      ),
  );
  const occurredAt = shouldUseCalendarOccurredAt
    ? calendarOccurredAt
    : timestamp.occurredAt ?? calendarOccurredAt;

  if (!occurredAt) {
    return null;
  }

  return {
    occurredAt,
    timestamp: withTimestampOverride(timestamp, {
      occurredAt,
      dayKey: calendarDayKey ?? timestamp.dayKey,
      observedAtRaw: timestamp.observedAtRaw ?? calendarDayKey ?? occurredAt,
    }),
  };
}

function resolveJunctionMealTitle(entry: PlainObject): string {
  const title = trimOptionalToLength(
    firstStringFromPaths(entry, JUNCTION_MEAL_TITLE_PATHS),
    160,
  );
  return title || "Junction meal";
}

function buildJunctionMealId(
  resourceContext: ResourceContext,
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): string {
  const explicitId = firstStringFromPaths(entry, JUNCTION_MEAL_STABLE_ID_PATHS);
  const identity = explicitId
    ? [
        "junction-meal",
        resourceContext.sourceProviderSlug,
        resourceContext.origin.sourceType ?? null,
        resourceContext.origin.sourceInstanceId ?? null,
        explicitId,
      ]
    : buildJunctionMealFallbackIdentityParts(resourceContext, entry, timestamp);

  return buildJunctionDeterministicContractId(
    ID_PREFIXES.meal,
    JSON.stringify(identity),
  );
}

function buildJunctionDeterministicContractId(prefix: string, seed: string): string {
  const bytes = createHash("sha256").update(seed).digest();
  let output = "";
  let buffer = 0;
  let bits = 0;

  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;

    while (bits >= 5 && output.length < 26) {
      bits -= 5;
      output += JUNCTION_CONTRACT_ID_CROCKFORD_BASE32_ALPHABET[(buffer >> bits) & 31];
    }
  }

  if (bits > 0 && output.length < 26) {
    output += JUNCTION_CONTRACT_ID_CROCKFORD_BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }

  return `${prefix}_${output.padEnd(26, "0").slice(0, 26)}`;
}

function buildJunctionMealFallbackIdentityParts(
  resourceContext: ResourceContext,
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  options: { includeDisambiguator?: boolean } = {},
): unknown[] {
  return [
    "junction-meal",
    resourceContext.sourceProviderSlug,
    resourceContext.origin.sourceType ?? null,
    resourceContext.origin.sourceInstanceId ?? null,
    timestamp.observedAtRaw ?? timestamp.occurredAt ?? null,
    resolveJunctionMealTitle(entry),
    ...(
      options.includeDisambiguator === false || !resourceContext.fallbackIdentityDisambiguator
        ? []
        : [resourceContext.fallbackIdentityDisambiguator]
    ),
  ];
}

function buildJunctionMealNutrition(
  entry: PlainObject,
  resourceContext: ResourceContext,
  foodItems: readonly JunctionMealFoodItem[],
): MealNutrition | undefined {
  const itemEntries = foodItems.map((item) => item.entry);
  const itemTotals = sumJunctionMealNutritionTotals(itemEntries);
  const directTotals = readJunctionMealNutritionData(entry);
  const totals = mergeJunctionMealNutritionTotals(itemTotals, directTotals);
  const micros = mergeJunctionMealMicros(
    sumJunctionMealMicros(itemEntries),
    readJunctionMealMicros(entry),
  );

  if (!totals && !micros) {
    return undefined;
  }

  const provenance: MealNutrition["provenance"] = {
    source: "database",
    confidence: "high",
    sourceDetail: trimToLength(`junction:${resourceContext.sourceProviderSlug}:meal`, 240),
  };

  return stripUndefined({
    totals,
    micros,
    provenance,
  });
}

// Micronutrients land bounded and compactly: only the documented Junction
// micro keys are read. Preserve an explicit finite zero so downstream coverage
// can distinguish a recorded zero from an absent provider field.
function readJunctionMealMicros(entry: PlainObject): Partial<MealMicronutrients> | undefined {
  const micros: Partial<MealMicronutrients> = {};

  for (const key of MEAL_MICRONUTRIENT_KEYS) {
    const value = roundMealNutritionValue(finiteNumber(readPath(entry, JUNCTION_MEAL_MICRO_PATHS[key])));
    if (value !== undefined && value >= 0) {
      micros[key] = value;
    }
  }

  return Object.keys(micros).length > 0 ? micros : undefined;
}

function sumJunctionMealMicros(
  entries: readonly PlainObject[],
): Partial<MealMicronutrients> | undefined {
  const totals: Partial<MealMicronutrients> = {};

  for (const entry of entries) {
    const micros = readJunctionMealMicros(entry);
    for (const [key, value] of Object.entries(micros ?? {}) as Array<[MealMicronutrientKey, number]>) {
      totals[key] = roundMealNutritionValue((totals[key] ?? 0) + value) ?? value;
    }
  }

  return Object.keys(totals).length > 0 ? totals : undefined;
}

function mergeJunctionMealMicros(
  itemMicros: Partial<MealMicronutrients> | undefined,
  directMicros: Partial<MealMicronutrients> | undefined,
): MealMicronutrients | undefined {
  const micros: Partial<MealMicronutrients> = {};

  for (const key of MEAL_MICRONUTRIENT_KEYS) {
    const value = directMicros?.[key] ?? itemMicros?.[key];
    if (value !== undefined) {
      micros[key] = value;
    }
  }

  return Object.keys(micros).length > 0 ? micros : undefined;
}

interface JunctionMealFoodItem {
  readonly entry: PlainObject;
  readonly name?: string;
}

function listJunctionMealFoodItems(entry: PlainObject): JunctionMealFoodItem[] {
  for (const path of JUNCTION_MEAL_ITEM_CONTAINER_PATHS) {
    const value = readPath(entry, path);
    const items = value === undefined || value === entry ? [] : collectJunctionMealFoodItems(value);
    if (items.length > 0) {
      return items;
    }
  }

  return [];
}

function collectJunctionMealFoodItems(
  value: unknown,
  fallbackName?: string,
): JunctionMealFoodItem[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectJunctionMealFoodItems(entry, fallbackName));
  }

  const entry = asPlainObject(value);
  if (!entry) {
    return [];
  }

  const name = firstStringFromPaths(entry, JUNCTION_MEAL_ITEM_NAME_PATHS) ?? fallbackName;
  if (isJunctionMealNutritionItem(entry)) {
    return [stripUndefined({ entry, name }) as JunctionMealFoodItem];
  }

  return Object.entries(entry).flatMap(([key, nested]) => collectJunctionMealFoodItems(nested, key));
}

function isJunctionMealNutritionItem(entry: PlainObject): boolean {
  return Boolean(
    asPlainObject(readPath(entry, "energy"))
    || asPlainObject(readPath(entry, "macros"))
    || asPlainObject(readPath(entry, "micros"))
    || readJunctionMealNutritionData(entry),
  );
}

function buildJunctionMealIngredients(
  entry: PlainObject,
  foodItems: readonly JunctionMealFoodItem[],
): string[] | undefined {
  const candidates = [
    ...foodItems.map((item) => item.name ?? firstStringFromPaths(item.entry, JUNCTION_MEAL_ITEM_NAME_PATHS)),
    ...listJunctionMealIngredientNames(entry),
    ...firstStringArrayFromPaths(entry, JUNCTION_MEAL_INGREDIENT_LIST_PATHS),
  ];
  const ingredients: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const ingredient = trimOptionalToLength(candidate, 4000);
    const dedupeKey = ingredient?.toLowerCase();
    if (!ingredient || !dedupeKey || seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    ingredients.push(ingredient);
    if (ingredients.length >= 100) {
      break;
    }
  }

  return ingredients.length > 0 ? ingredients : undefined;
}

function listJunctionMealIngredientNames(entry: PlainObject): string[] {
  const names: string[] = [];

  for (const path of JUNCTION_MEAL_ITEM_CONTAINER_PATHS) {
    const value = readPath(entry, path);
    if (value === undefined || value === entry) {
      continue;
    }

    names.push(...collectJunctionMealIngredientNames(value));
  }

  return names;
}

function collectJunctionMealIngredientNames(value: unknown, fallbackName?: string): string[] {
  const valueId = typeof value === "string" ? stringId(value) : undefined;
  if (valueId) {
    return [valueId];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectJunctionMealIngredientNames(entry, fallbackName));
  }

  const entry = asPlainObject(value);
  if (!entry) {
    return [];
  }

  const name = firstStringFromPaths(entry, JUNCTION_MEAL_ITEM_NAME_PATHS);
  if (name) {
    return [name];
  }

  if (fallbackName && isJunctionMealNutritionItem(entry)) {
    return [fallbackName];
  }

  return Object.entries(entry).flatMap(([key, nested]) => {
    if (!Array.isArray(nested) && !asPlainObject(nested)) {
      return [];
    }

    return collectJunctionMealIngredientNames(nested, key);
  });
}

function sumJunctionMealNutritionTotals(
  entries: readonly PlainObject[],
): MealNutritionTotals | undefined {
  const totals: Partial<MealNutritionTotals> = {};

  for (const entry of entries) {
    const nutrition = readJunctionMealNutritionData(entry);
    if (!nutrition) {
      continue;
    }

    for (const key of JUNCTION_MEAL_NUTRITION_TOTAL_KEYS) {
      addJunctionMealNutritionValue(totals, key, nutrition[key]);
    }
  }

  return mealNutritionTotalsOrUndefined(totals);
}

function readJunctionMealNutritionData(entry: PlainObject): MealNutritionTotals | undefined {
  const totals: Partial<MealNutritionTotals> = {};

  addJunctionMealNutritionValue(totals, "calories", readJunctionMealCalories(entry));
  addJunctionMealNutritionValue(totals, "proteinGrams", firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_PROTEIN_GRAM_PATHS));
  addJunctionMealNutritionValue(totals, "carbsGrams", firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_CARBS_GRAM_PATHS));
  addJunctionMealNutritionValue(totals, "fatGrams", firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_FAT_GRAM_PATHS));
  addJunctionMealNutritionValue(totals, "fiberGrams", firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_FIBER_GRAM_PATHS));
  addJunctionMealNutritionValue(totals, "waterGrams", firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_WATER_GRAM_PATHS));

  return mealNutritionTotalsOrUndefined(totals);
}

function mergeJunctionMealNutritionTotals(
  itemTotals: MealNutritionTotals | undefined,
  directTotals: MealNutritionTotals | undefined,
): MealNutritionTotals | undefined {
  const totals: Partial<MealNutritionTotals> = {};

  for (const key of JUNCTION_MEAL_NUTRITION_TOTAL_KEYS) {
    addJunctionMealNutritionValue(totals, key, directTotals?.[key] ?? itemTotals?.[key]);
  }

  return mealNutritionTotalsOrUndefined(totals);
}

function mealNutritionTotalsOrUndefined(
  totals: Partial<MealNutritionTotals>,
): MealNutritionTotals | undefined {
  return Object.keys(totals).length > 0 ? totals : undefined;
}

function addJunctionMealNutritionValue(
  totals: Partial<MealNutritionTotals>,
  key: MealNutritionTotalKey,
  value: number | undefined,
): void {
  if (value === undefined) {
    return;
  }

  totals[key] = roundMealNutritionValue((totals[key] ?? 0) + value);
}

function readJunctionMealCalories(entry: PlainObject): number | undefined {
  const directCalories = firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_CALORIE_PATHS);
  if (directCalories !== undefined) {
    return roundMealNutritionValue(directCalories);
  }

  const energyValue = firstNonNegativeNumberFromPaths(entry, JUNCTION_MEAL_ENERGY_VALUE_PATHS);
  if (energyValue === undefined) {
    return undefined;
  }

  const unit = firstStringFromPaths(entry, JUNCTION_MEAL_ENERGY_UNIT_PATHS);
  if (!unit || isJunctionKilocalorieUnit(unit)) {
    return roundMealNutritionValue(energyValue);
  }

  if (isJunctionKilojouleUnit(unit)) {
    return roundMealNutritionValue(kilojoulesToKilocalories(energyValue));
  }

  return undefined;
}

function buildWorkoutSessionMetrics(entry: PlainObject): WorkoutSessionMetrics | undefined {
  const metrics: WorkoutSessionMetrics = {};

  for (const { key, nonnegative, paths } of WORKOUT_SESSION_METRICS) {
    const rawValue = firstNumberFromPaths(entry, paths);
    const value = nonnegative ? normalizeNonNegativeNumber(rawValue) : rawValue;
    if (value !== undefined) {
      metrics[key] = value;
    }
  }

  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function resolveWorkoutMovingTimeMinutes(entry: PlainObject): number | undefined {
  return normalizePositiveMinutes(
    firstNumberFromPaths(entry, ["movingTimeMinutes", "moving_time_minutes"]),
  ) ??
    normalizePositiveMinutes(
      secondsToMinutes(firstNumberFromPaths(entry, ["movingTime", "moving_time"])),
    ) ??
    normalizePositiveMinutes(
      millisecondsToMinutes(firstNumberFromPaths(entry, ["movingTimeMillis", "moving_time_millis"])),
    );
}

function buildWorkoutHeartRateZones(entry: PlainObject): WorkoutHeartRateZone[] | undefined {
  const source = firstValueFromPaths(entry, [
    "heartRateZones",
    "heart_rate_zones",
    "hrZones",
    "hr_zones",
    "heart_rate.zones",
    "zones.heart_rate",
  ]);
  const zones = normalizeWorkoutHeartRateZoneSource(source);
  const boundedZones = zones.slice(0, 20);

  return boundedZones.length > 0 ? boundedZones : undefined;
}

function normalizeWorkoutHeartRateZoneSource(source: unknown): WorkoutHeartRateZone[] {
  if (Array.isArray(source)) {
    return source.flatMap((entry, index) => {
      const numeric = finiteNumber(entry);
      const zone = asPlainObject(entry) ?? (numeric !== undefined ? { zone: index, duration: entry } : null);
      const normalized = zone ? normalizeWorkoutHeartRateZone(zone, index) : undefined;
      return normalized ? [normalized] : [];
    });
  }

  const record = asPlainObject(source);
  if (!record) {
    return [];
  }

  return Object.entries(record).flatMap(([label, value], index) => {
    const zoneRecord = asPlainObject(value) ?? { duration: value };
    const normalized = normalizeWorkoutHeartRateZone(zoneRecord, index, label);
    return normalized ? [normalized] : [];
  });
}

function normalizeWorkoutHeartRateZone(
  entry: PlainObject,
  index: number,
  fallbackLabel?: string,
): WorkoutHeartRateZone | undefined {
  const label = trimOptionalToLength(
    firstStringFromPaths(entry, ["label", "name", "zoneName", "zone_name"]) ?? fallbackLabel,
    80,
  );
  const minHeartRate = normalizeNonNegativeNumber(
    firstNumberFromPaths(entry, ["minHeartRate", "min_heart_rate", "minBpm", "min_bpm", "min"]),
  );
  const maxHeartRate = normalizeNonNegativeNumber(
    firstNumberFromPaths(entry, ["maxHeartRate", "max_heart_rate", "maxBpm", "max_bpm", "max"]),
  );
  const durationMinutes = firstNonNegativeMinutesFromPaths(entry, {
    minutePaths: ["durationMinutes", "duration_minutes", "minutes", "timeMinutes", "time_minutes"],
    secondPaths: ["durationSeconds", "duration_seconds", "seconds", "time", "duration"],
    millisecondPaths: ["durationMillis", "duration_millis", "milliseconds"],
  });

  if (label === undefined && minHeartRate === undefined && maxHeartRate === undefined && durationMinutes === undefined) {
    return undefined;
  }

  return stripUndefined({
    zone: readWorkoutHeartRateZoneNumber(entry, fallbackLabel, index),
    label,
    minHeartRate,
    maxHeartRate,
    durationMinutes,
  });
}

function readWorkoutHeartRateZoneNumber(
  entry: PlainObject,
  fallbackLabel: string | undefined,
  index: number,
): number | undefined {
  const explicit = firstNumberFromPaths(entry, ["zone", "zoneIndex", "zone_index", "index"]);
  if (explicit !== undefined && Number.isInteger(explicit) && explicit >= 0 && explicit <= 20) {
    return explicit;
  }

  const zoneLabel = firstStringFromPaths(entry, ["zone", "zoneName", "zone_name", "label", "name"]) ?? fallbackLabel;
  const labelMatch = zoneLabel ? /(\d+)/u.exec(zoneLabel) : null;
  const parsedLabel = labelMatch ? Number(labelMatch[1]) : undefined;
  if (parsedLabel !== undefined && Number.isInteger(parsedLabel) && parsedLabel >= 0 && parsedLabel <= 20) {
    return parsedLabel;
  }

  return Math.min(index + 1, 20);
}

function buildWorkoutRouteMetadata(entry: PlainObject): WorkoutRouteMetadata | undefined {
  const route = stripUndefined({
    routeId: trimOptionalToLength(
      firstStringFromPaths(entry, ["routeId", "route_id", "route.id", "route.providerId", "route.provider_id"]),
      200,
    ),
    routeName: trimOptionalToLength(
      firstStringFromPaths(entry, ["routeName", "route_name", "route.name"]),
      160,
    ),
    mapId: trimOptionalToLength(
      firstStringFromPaths(entry, ["mapId", "map_id", "map.id", "map.providerId", "map.provider_id"]),
      200,
    ),
  });

  return Object.keys(route).length > 0 ? route : undefined;
}

function pushObservationMetrics(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  metrics: readonly MetricDescriptor[],
  timestampOverride?: ReturnType<typeof resolveRecordTimestamp>,
  options: { normalizerVersion?: string } = {},
): void {
  const timestamp = timestampOverride ?? resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  const occurredAt = timestamp.occurredAt;

  if (!occurredAt) {
    return;
  }

  for (const metric of metrics) {
    const resolved = resolveMetricDescriptorValue(entry, metric);
    if (!resolved) {
      continue;
    }

    const metricKey = resolveJunctionHrvMetric(
      metric.metric,
      resourceContext.sourceProviderSlug,
    );
    context.events.push(stripUndefined({
      kind: "observation",
      occurredAt,
      recordedAt: timestamp.recordedAt,
      dayKey: timestamp.dayKey,
      timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
      source: "device",
      title: resolveJunctionHrvTitle(metricKey, metric.title),
      evidenceRoles: resourceContext.evidenceRoles,
      // Keep the pre-separation provider identity facet so a re-import
      // supersedes an existing generic Apple HRV event instead of duplicating
      // it under the corrected SDNN metric.
      externalRef: makeJunctionExternalRef(resourceContext, entry, timestamp, metric.metric),
      dataOrigin: buildDataOrigin(entry, resourceContext, timestamp, options),
      fields: {
        metric: metricKey,
        observationGrain: "summary",
        value: resolved.value,
        unit: resolved.unit,
      },
    }));
  }
}

function resolveJunctionHrvMetric(metric: string, sourceProviderSlug: string): string {
  if (metric !== "hrv") {
    return metric;
  }

  return normalizeJunctionSourceProviderSlug(sourceProviderSlug)
      === APPLE_HEALTH_KIT_SOURCE_PROVIDER_SLUG
    ? HRV_SDNN_METRIC
    : metric;
}

function resolveJunctionHrvTitle(metric: string, fallback: string): string {
  return metric === HRV_SDNN_METRIC ? "Apple Health HRV (SDNN)" : fallback;
}

function pushJunctionRecoveryReadinessScore(
  entry: PlainObject,
  resourceContext: ResourceContext,
  context: NormalizationContext,
  timestampOverride?: ReturnType<typeof resolveRecordTimestamp>,
): void {
  const value = firstNumberFromPaths(entry, ["recoveryReadinessScore", "recovery_readiness_score"]);
  if (value === undefined) {
    return;
  }

  const timestamp = timestampOverride ?? resolveRecordTimestamp(entry, context, resourceContext.sourceProviderSlug);
  if (!timestamp.occurredAt) {
    return;
  }

  const metric = resourceContext.sourceProviderSlug === "oura" ? "readiness-score" : "recovery-score";
  context.events.push(stripUndefined({
    kind: "observation",
    occurredAt: timestamp.occurredAt,
    recordedAt: timestamp.recordedAt,
    dayKey: timestamp.dayKey,
    timeZone: firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
    source: "device",
    title: "Junction recovery readiness score",
    evidenceRoles: resourceContext.evidenceRoles,
    externalRef: makeJunctionExternalRef(resourceContext, entry, timestamp, metric),
    dataOrigin: buildDataOrigin(entry, resourceContext, timestamp),
    fields: {
      metric,
      observationGrain: "summary",
      value,
      unit: "%",
    },
  }));
}

function resolveMetricDescriptorValue(
  entry: PlainObject,
  metric: MetricDescriptor,
): { value: number; unit: string } | null {
  const computedValue = metric.value ? finiteNumber(metric.value(entry)) : undefined;
  if (computedValue !== undefined && (!metric.nonnegative || computedValue >= 0)) {
    return { value: computedValue, unit: metric.unit };
  }

  const directValue = firstNumberFromPaths(entry, metric.paths);
  if (directValue !== undefined && (!metric.nonnegative || directValue >= 0)) {
    return {
      value: directValue,
      unit: firstStringFromPaths(entry, ["unit"]) ?? metric.unit,
    };
  }

  const secondsValue = secondsToMinutes(firstNumberFromPaths(entry, metric.secondsPaths ?? []));
  if (secondsValue !== undefined && (!metric.nonnegative || secondsValue >= 0)) {
    return { value: secondsValue, unit: metric.unit };
  }

  const metersValue = metersToKilometers(firstNumberFromPaths(entry, metric.metersPaths ?? []));
  if (metersValue !== undefined) {
    return { value: metersValue, unit: metric.unit };
  }

  const percentRatioValue = normalizePercentRatio(firstNumberFromPaths(entry, metric.percentRatioPaths ?? []));
  if (percentRatioValue !== undefined) {
    return { value: percentRatioValue, unit: metric.unit };
  }

  return null;
}

function resolveJunctionSleepLatencyMinutes(entry: PlainObject): number | undefined {
  const explicitlyNamedMinutes = firstNumberFromPaths(
    entry,
    JUNCTION_SLEEP_LATENCY_MINUTE_PATHS,
  );
  if (explicitlyNamedMinutes !== undefined) {
    return explicitlyNamedMinutes;
  }

  return secondsToMinutes(firstNumberFromPaths(
    entry,
    JUNCTION_SLEEP_LATENCY_SECOND_PATHS,
  ));
}

function resolveJunctionDailyActivityMinutes(entry: PlainObject): number | undefined {
  // Junction activity summary intensity buckets are already minutes. Keeping
  // the shared resolver here also applies the same per-bucket and daily caps.
  const lowActivityMinutes = resolveJunctionActivityIntensityMinutes(entry, "low");
  const mediumActivityMinutes = resolveJunctionActivityIntensityMinutes(entry, "medium");
  const highActivityMinutes = resolveJunctionActivityIntensityMinutes(entry, "high");

  if (
    lowActivityMinutes === undefined
    || mediumActivityMinutes === undefined
    || highActivityMinutes === undefined
  ) {
    return undefined;
  }

  const totalActivityMinutes =
    lowActivityMinutes + mediumActivityMinutes + highActivityMinutes;

  return totalActivityMinutes <= 24 * 60
    ? totalActivityMinutes
    : undefined;
}

function resolveJunctionActivityIntensityMinutes(
  entry: PlainObject,
  intensity: "low" | "medium" | "high",
): number | undefined {
  const minutes = firstNumberFromPaths(entry, [intensity]);
  return minutes !== undefined && minutes >= 0 && minutes <= 24 * 60
    ? minutes
    : undefined;
}

function buildResourceContext(input: {
  entry: PlainObject;
  originFallback?: JunctionOriginFallback;
  resource: string;
  resourceSlug: string;
  identityKind: "summary" | "timeseries";
  index: number;
  fallbackArtifactRole: string;
  fallbackIdentityDisambiguator?: string;
  context: NormalizationContext;
}): ResourceContext | null {
  const entry = input.entry;
  const connection = resolveEntryConnection(entry, input.context.connectionsByKey);
  const originFallback = buildJunctionOriginFallback(connection, input.originFallback);
  const origin = resolveJunctionOrigin(entry, originFallback);
  const sourceProviderSlug = readJunctionSourceProviderSlug(entry, originFallback)
    ?? origin.sourceProviderSlug;

  if (!sourceProviderSlug) {
    return null;
  }

  const resourceType = buildJunctionResourceType(sourceProviderSlug, input.resourceSlug);
  return {
    resource: input.resource,
    resourceSlug: input.resourceSlug,
    ...(input.resource === "workouts" && { workoutEvidence: input.context.preparedWorkoutEvidence
      ? junctionWorkoutEvidenceSchema.safeParse(input.entry.workoutEvidence).data
      : junctionWorkoutEvidence(entry, input.context.workoutConnectionId) }),
    identityKind: input.identityKind,
    sourceProviderSlug,
    origin,
    externalRefResourceType: resourceType,
    artifactRole: input.fallbackArtifactRole,
    artifactFileName: `${input.fallbackArtifactRole}.json`,
    evidenceRoles: [input.fallbackArtifactRole],
    connection,
    fallbackIdentityDisambiguator: input.fallbackIdentityDisambiguator,
  };
}

function buildJunctionOriginFallback(
  connection: PlainObject | undefined,
  originFallback: JunctionOriginFallback | undefined,
): JunctionOriginFallback {
  if (!connection) {
    return withGroupedSourceProviderFallback(originFallback ?? {});
  }

  if (!originFallback) {
    return connection;
  }

  const groupedFallback = withGroupedSourceProviderFallback(originFallback);
  return stripUndefined({
    ...connection,
    ...groupedFallback,
    groupedSourceSlug: groupedFallback.groupedSourceSlug,
  });
}

function withGroupedSourceProviderFallback(
  originFallback: JunctionOriginFallback,
): JunctionOriginFallback {
  const groupedSourceProviderSlug = readJunctionSourceProviderSlug(undefined, originFallback)
    ?? normalizeJunctionSourceProviderSlug(originFallback.groupedSourceSlug);
  const groupedSourceType = firstStringFromPaths(originFallback, ["sourceType", "source_type", "source.type"]);

  return stripUndefined({
    ...originFallback,
    sourceProviderSlug: groupedSourceProviderSlug,
    sourceType: groupedSourceType,
  });
}

function buildDataOrigin(
  entry: PlainObject,
  resourceContext: ResourceContext,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  options: { normalizerVersion?: string } = {},
): DeviceDataOrigin {
  return stripUndefined({
    ...resourceContext.origin,
    observedAtRaw: timestamp.observedAtRaw,
    timeZoneOffsetMinutes: readJunctionTimeZoneOffsetMinutes(entry),
    timestampSemantics: timestamp.timestampSemantics,
    normalizerVersion: options.normalizerVersion ?? "junction-normalizer.v1",
  });
}

function withTimestampOverride(
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  override: Partial<ReturnType<typeof resolveRecordTimestamp>>,
): ReturnType<typeof resolveRecordTimestamp> {
  return {
    occurredAt: override.occurredAt ?? timestamp.occurredAt,
    recordedAt: override.recordedAt ?? timestamp.recordedAt,
    dayKey: override.dayKey ?? timestamp.dayKey,
    observedAtRaw: override.observedAtRaw ?? timestamp.observedAtRaw,
    timestampSemantics: override.timestampSemantics ?? timestamp.timestampSemantics,
  };
}

function makeJunctionExternalRef(
  resourceContext: ResourceContext,
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  facet: string,
  sourceVersion?: string,
): DeviceExternalRefPayload {
  return makeProviderExternalRef(
    "junction",
    resourceContext.externalRefResourceType,
    buildStableResourceId(resourceContext, entry, timestamp),
    sourceVersion ?? junctionExternalRefVersion(resourceContext, entry),
    slugify(facet, "value"),
  );
}

function junctionExternalRefVersion(
  resourceContext: ResourceContext,
  entry: PlainObject,
): string | undefined {
  if (
    resourceContext.identityKind === "timeseries"
    && resourceContext.resource === "workout_stream"
    && entry.schema === JUNCTION_WORKOUT_STREAM_FEATURE_SCHEMA
  ) {
    return normalizeTimestamp(firstValueFromPaths(entry, ["version"]));
  }
  if (
    resourceContext.sourceProviderSlug !== "apple-health-kit"
    || resourceContext.origin.sourceType !== "companion-whoop-metadata-unverified"
  ) {
    return junctionAuthoritativeSummaryVersion(resourceContext, entry);
  }

  const version = entry.companionSyncVersion;
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 0
    ? String(version)
    : undefined;
}

function junctionAuthoritativeSummaryVersion(
  resourceContext: ResourceContext,
  entry: PlainObject,
): string | undefined {
  if (
    resourceContext.identityKind !== "summary"
    || (resourceContext.resource !== "profile" && resourceContext.resource !== "menstrual_cycle")
  ) {
    return undefined;
  }
  return resolveSafeTimestamp(
    firstValueFromPaths(entry, ["updatedAt", "updated_at", "createdAt", "created_at"]),
    resourceContext.sourceProviderSlug,
  );
}

function buildJunctionResourceType(sourceProviderSlug: string, resourceSlug: string): string {
  return `junction-${slugify(sourceProviderSlug, "source")}-${slugify(resourceSlug, "resource")}`;
}

function buildStableResourceId(
  resourceContext: ResourceContext,
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): string {
  if (resourceContext.identityKind === "timeseries") {
    return buildStableTimeseriesResourceId(resourceContext, timestamp);
  }

  return buildStableSummaryResourceId(resourceContext, entry, timestamp);
}

function buildStableSummaryResourceId(
  resourceContext: ResourceContext,
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): string {
  if (resourceContext.resource === "profile") {
    const profileResourceId = buildStableProfileResourceId(
      entry,
      resourceContext.sourceProviderSlug,
      resourceContext.origin.sourceType,
      resourceContext.origin.sourceInstanceId,
      timestamp.occurredAt,
    );
    if (profileResourceId) {
      return profileResourceId;
    }
  }

  const explicitId = resourceContext.resource === "workouts"
    ? junctionWorkoutId(entry)
    : resourceContext.resource === "meal"
      ? firstStringFromPaths(entry, JUNCTION_MEAL_STABLE_ID_PATHS)
    : firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);

  if (explicitId) {
    return `${resourceContext.resourceSlug}-${shortHash([
      resourceContext.sourceProviderSlug,
      resourceContext.origin.sourceType,
      resourceContext.origin.sourceInstanceId,
      explicitId,
    ])}`;
  }

  return `${resourceContext.resourceSlug}-${shortHash([
    resourceContext.resourceSlug,
    resourceContext.sourceProviderSlug,
    resourceContext.origin.sourceType,
    resourceContext.origin.sourceInstanceId,
    timestamp.observedAtRaw ?? timestamp.occurredAt,
    ...(resourceContext.resource === "meal" ? [resolveJunctionMealTitle(entry)] : []),
    ...(resourceContext.fallbackIdentityDisambiguator
      ? [resourceContext.fallbackIdentityDisambiguator]
      : []),
  ])}`;
}

function buildStableProfileResourceId(
  entry: PlainObject,
  sourceProviderSlug: string | null | undefined,
  sourceType: string | null | undefined,
  sourceInstanceId: string | null | undefined,
  identityTimestamp: string | undefined,
): string | undefined {
  const retainedResourceId = firstStringFromPaths(entry, ["stableResourceId"]);
  if (retainedResourceId && /^profile-[a-f0-9]{16}$/u.test(retainedResourceId)) {
    return retainedResourceId;
  }

  const explicitId = firstStringFromPaths(entry, JUNCTION_GENERIC_SUMMARY_ID_PATHS);
  if (explicitId) {
    return `profile-${shortHash([
      sourceProviderSlug,
      sourceType,
      sourceInstanceId,
      explicitId,
    ])}`;
  }

  return identityTimestamp
    ? `profile-${shortHash([
        "profile",
        sourceProviderSlug,
        sourceType,
        sourceInstanceId,
        identityTimestamp,
      ])}`
    : undefined;
}

function buildStableTimeseriesResourceId(
  resourceContext: ResourceContext,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): string {
  if (resourceContext.fallbackIdentityDisambiguator) {
    return `${resourceContext.resourceSlug}-${shortHash([
      resourceContext.fallbackIdentityDisambiguator,
    ])}`;
  }

  return buildJunctionTimeseriesResourceId({
    observedAtRaw: timestamp.observedAtRaw ?? timestamp.occurredAt,
    resourceSlug: resourceContext.resourceSlug,
    sourceInstanceId: resourceContext.origin.sourceInstanceId,
    sourceProviderSlug: resourceContext.sourceProviderSlug,
    sourceType: resourceContext.origin.sourceType,
  });
}

function buildJunctionTimeseriesResourceId(input: {
  observedAtRaw?: string;
  resourceSlug: string;
  sourceInstanceId?: string | null;
  sourceProviderSlug: string;
  sourceType?: string | null;
}): string {
  return `${input.resourceSlug}-${shortHash([
    input.resourceSlug,
    input.sourceProviderSlug,
    input.sourceType,
    input.sourceInstanceId,
    input.observedAtRaw,
  ])}`;
}

export function buildJunctionDailyTimeseriesAggregateResourceId(
  input: JunctionDailyTimeseriesAggregateIdentity,
): string {
  const resourceSlug = slugify(input.resource, "timeseries");
  return buildJunctionTimeseriesResourceId({
    observedAtRaw: `${input.dayKey}:${input.resource}:daily`,
    resourceSlug,
    sourceInstanceId: input.sourceInstanceId,
    sourceProviderSlug: normalizeJunctionSourceProviderSlug(input.sourceProviderSlug)
      ?? input.sourceProviderSlug,
    sourceType: input.sourceType,
  });
}

function shortHash(parts: readonly unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 16);
}

function resolveRecordTimestamp(
  entry: PlainObject,
  context: Pick<NormalizationContext, "importedAt" | "windowEnd" | "windowStart">,
  sourceProviderSlug: string | undefined,
  timestampPaths: readonly string[] = JUNCTION_RECORD_TIMESTAMP_PATHS,
): {
  occurredAt?: string;
  recordedAt?: string;
  dayKey?: string;
  observedAtRaw?: string;
  timestampSemantics?: TimestampSemantics;
} {
  const rawObservedAt = firstStringFromPaths(entry, timestampPaths);
  const localCalendarDayKey = firstIsoDateFromPaths(entry, JUNCTION_LOCAL_CALENDAR_DATE_PATHS);
  const explicitSemantics = firstTimestampSemantics(entry);
  const hasSourceSpecificFloatingTime = rawObservedAt
    ? isJunctionSourceLocalFloatingTimestamp(rawObservedAt, sourceProviderSlug)
    : hasFloatingTimestampSourceProvider(sourceProviderSlug);
  const timestampSemantics = hasSourceSpecificFloatingTime
    ? "floating"
    : explicitSemantics ?? inferTimestampSemantics(rawObservedAt);
  const fallbackOccurredAt = context.windowEnd ?? context.windowStart ?? context.importedAt;
  const occurredAt = hasSourceSpecificFloatingTime
    ? undefined
    : timestampSemantics === "floating"
      ? fallbackOccurredAt
      : resolveSafeTimestamp(rawObservedAt, sourceProviderSlug) ?? fallbackOccurredAt;
  const recordedAt = hasSourceSpecificFloatingTime
    ? undefined
    : resolveSafeTimestamp(
      firstValueFromPaths(entry, ["recordedAt", "recorded_at", "updatedAt", "updated_at"]),
      sourceProviderSlug,
    )
      ?? occurredAt;

  return stripUndefined({
    occurredAt,
    recordedAt,
    dayKey: localCalendarDayKey ?? resolveJunctionLocalDayKey(entry, rawObservedAt, occurredAt, timestampSemantics),
    observedAtRaw: rawObservedAt,
    timestampSemantics,
  });
}

function resolveJunctionLocalDayKey(
  entry: PlainObject,
  rawTimestampValue: unknown,
  resolvedTimestamp: string | undefined,
  timestampSemanticsOverride?: TimestampSemantics,
): string | undefined {
  const rawTimestamp = stringId(rawTimestampValue);
  const rawDayKey = extractIsoDatePrefix(rawTimestamp) ?? undefined;
  if (!rawTimestamp) {
    return undefined;
  }

  const timestampSemantics = timestampSemanticsOverride
    ?? firstTimestampSemantics(entry)
    ?? inferTimestampSemantics(rawTimestamp);

  if (timestampSemantics === "floating" || isDateOnlyJunctionTimestamp(rawTimestamp)) {
    return rawDayKey;
  }

  if (timestampSemantics === "offset") {
    return rawDayKey;
  }

  const offsetSeconds = readJunctionTimeZoneOffsetSeconds(entry);
  if (offsetSeconds !== null && offsetSeconds !== undefined && resolvedTimestamp) {
    const offsetDayKey = extractLocalDayKeyFromUtcOffset(resolvedTimestamp, offsetSeconds);
    if (offsetDayKey) {
      return offsetDayKey;
    }
  }

  return undefined;
}

function buildConnectionsByKey(connections: readonly PlainObject[]): ReadonlyMap<string, PlainObject> {
  const entries: Array<[string, PlainObject]> = [];

  for (const connection of connections) {
    for (const keyPath of ["id", "connectionId", "connection_id", "sourceId", "source_id"]) {
      const key = firstStringFromPaths(connection, [keyPath]);
      if (key) {
        entries.push([key, connection]);
      }
    }
  }

  return new Map(entries);
}

function resolveEntryConnection(
  entry: PlainObject,
  connectionsByKey: ReadonlyMap<string, PlainObject>,
): PlainObject | undefined {
  const keys = [
    firstStringFromPaths(entry, ["connectionId", "connection_id"]),
    firstStringFromPaths(entry, ["sourceId", "source_id"]),
  ];

  for (const key of keys) {
    const connection = key ? connectionsByKey.get(key) : undefined;
    if (connection) {
      return connection;
    }
  }

  return undefined;
}

function allowedResourceEntries(
  resources: Record<string, unknown> | undefined,
  allowlist: ReadonlySet<string>,
): Array<[string, unknown]> {
  if (!resources) {
    return [];
  }

  const mergedEntries = new Map<string, unknown>();
  for (const [resource, payload] of Object.entries(resources)) {
    const normalized = normalizeJunctionResourceName(resource);
    if (!normalized || !allowlist.has(normalized)) {
      continue;
    }
    mergedEntries.set(
      normalized,
      mergeJunctionResourcePayloads(mergedEntries.get(normalized), payload, normalized),
    );
  }

  return [...mergedEntries.entries()];
}

function mergeJunctionResourcePayloads(existing: unknown, next: unknown, resource?: string): unknown {
  if (existing === undefined) {
    return next;
  }

  const grouped = mergeJunctionGroupedPayloads(existing, next);
  if (grouped) {
    return grouped;
  }

  const nested = mergeJunctionNestedEnvelopePayloads(existing, next, resource);
  if (nested) {
    return nested;
  }

  return [...toMergedJunctionPayloadItems(existing), ...toMergedJunctionPayloadItems(next)];
}

function mergeJunctionGroupedPayloads(left: unknown, right: unknown): PlainObject | null {
  const leftRecord = asPlainObject(left);
  const rightRecord = asPlainObject(right);
  const leftGroups = asPlainObject(leftRecord?.groups);
  const rightGroups = asPlainObject(rightRecord?.groups);

  if (!leftRecord || !rightRecord || !leftGroups || !rightGroups) {
    return null;
  }

  const groups: Record<string, unknown[]> = {};
  for (const [source, entries] of Object.entries(leftGroups)) {
    groups[source] = toMergedJunctionPayloadItems(entries);
  }
  for (const [source, entries] of Object.entries(rightGroups)) {
    groups[source] = [
      ...(groups[source] ?? []),
      ...toMergedJunctionPayloadItems(entries),
    ];
  }

  return {
    ...leftRecord,
    ...rightRecord,
    groups,
  };
}

function mergeJunctionNestedEnvelopePayloads(
  left: unknown,
  right: unknown,
  resource?: string,
): PlainObject | null {
  const leftRecord = asPlainObject(left);
  const rightRecord = asPlainObject(right);

  if (!leftRecord || !rightRecord) {
    return null;
  }

  for (const key of nestedResourceEntryKeys(resource)) {
    if (Array.isArray(leftRecord[key]) && Array.isArray(rightRecord[key])) {
      return {
        ...leftRecord,
        ...rightRecord,
        [key]: [
          ...asArray(leftRecord[key]),
          ...asArray(rightRecord[key]),
        ],
      };
    }
  }

  return null;
}

function toMergedJunctionPayloadItems(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function resourceEntries(payload: unknown, resource?: string): JunctionResourceEntry[] {
  if (Array.isArray(payload)) {
    return payload.flatMap((entry) => expandResourceEntry(entry, resource));
  }

  const normalized = asPlainObject(payload);
  return normalized ? expandResourceEntry(normalized, resource) : [];
}

function timeseriesResourceEntries(payload: unknown): JunctionResourceEntry[] {
  const groupedEntries = groupedTimeseriesResourceEntries(payload);
  return groupedEntries.length > 0 ? groupedEntries : resourceEntries(payload);
}

function groupedTimeseriesResourceEntries(payload: unknown): JunctionResourceEntry[] {
  const envelope = asPlainObject(payload);
  const groups = asPlainObject(envelope?.groups);

  if (!groups) {
    return [];
  }

  return Object.entries(groups).flatMap(([groupedSourceSlug, groupPayload]) =>
    asArray(groupPayload).flatMap((groupEntry) => {
      const groupRecord = asPlainObject(groupEntry);
      if (!groupRecord) {
        return [];
      }

      const originFallback = stripUndefined({
        ...groupRecord,
        groupedSourceSlug,
      });
      const nestedEntries = readNestedResourceEntries(groupRecord);

      if (!nestedEntries) {
        return [{
          entry: {
            ...groupRecord,
            groupedSourceSlug,
          },
          originFallback,
        }];
      }

      return nestedEntries.map((nestedEntry) => ({
        entry: mergeNestedResourceEntry(groupRecord, nestedEntry),
        originFallback,
      }));
    })
  );
}

function sleepStageIntervalEntries(
  entry: PlainObject,
  sourceProviderSlug: string | undefined,
): PlainObject[] {
  const seen = new Set<PlainObject>();

  return [
    ...collectSleepStageIntervalEntries(entry, seen, sourceProviderSlug),
    ...parallelSleepStageIntervalEntries(entry, sourceProviderSlug),
  ];
}

function collectSleepStageIntervalEntries(
  value: unknown,
  seen: Set<PlainObject>,
  sourceProviderSlug: string | undefined,
): PlainObject[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectSleepStageIntervalEntries(entry, seen, sourceProviderSlug));
  }

  const entry = asPlainObject(value);
  if (!entry) {
    return [];
  }
  if (seen.has(entry)) {
    return [];
  }
  seen.add(entry);

  if (firstSleepStageFromPaths(entry, JUNCTION_SLEEP_STAGE_VALUE_PATHS, sourceProviderSlug)) {
    return [entry];
  }

  return JUNCTION_SLEEP_STAGE_ARRAY_PATHS.flatMap((path) => {
    const nested = readPath(entry, path);
    if (nested === value) {
      return [];
    }

    return collectSleepStageIntervalEntries(nested, seen, sourceProviderSlug);
  });
}

function parallelSleepStageIntervalEntries(
  entry: PlainObject,
  sourceProviderSlug: string | undefined,
): PlainObject[] {
  const sessionStartRaw = firstValueFromPaths(entry, [
    "sessionStart",
    "session_start",
    ...JUNCTION_SLEEP_START_TIMESTAMP_PATHS,
  ]);
  const sessionStartAt = normalizeTimestamp(sessionStartRaw);
  if (!sessionStartAt) {
    return [];
  }

  const startOffsets = firstNumberArrayFromPaths(entry, JUNCTION_SLEEP_STAGE_START_OFFSET_SECOND_PATHS);
  const endOffsets = firstNumberArrayFromPaths(entry, JUNCTION_SLEEP_STAGE_END_OFFSET_SECOND_PATHS);
  const stageValues = firstArrayFromPaths(entry, JUNCTION_SLEEP_STAGE_TYPE_ARRAY_PATHS);
  if (startOffsets.length === 0 || endOffsets.length === 0 || stageValues.length === 0) {
    return [];
  }

  const timeZone = firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]);

  return stageValues.flatMap((stageValue, index) => {
    const stage = normalizeJunctionSleepStageValueForSource(stageValue, sourceProviderSlug);
    const startOffsetSeconds = startOffsets[index];
    const endOffsetSeconds = endOffsets[index];
    if (!stage || startOffsetSeconds === undefined || endOffsetSeconds === undefined) {
      return [];
    }

    const startAt = addMinutes(sessionStartAt, startOffsetSeconds / 60);
    const endAt = addMinutes(sessionStartAt, endOffsetSeconds / 60);
    if (!startAt || !endAt || Date.parse(endAt) <= Date.parse(startAt)) {
      return [];
    }

    return [stripUndefined({
      start: startAt,
      end: endAt,
      stage,
      localDate: resolveVaultLocalDayKey(startAt, timeZone),
      stageStartOffsetSecond: startOffsetSeconds,
      stageEndOffsetSecond: endOffsetSeconds,
      stageIndex: index,
    })];
  });
}

function expandResourceEntry(value: unknown, resource?: string): JunctionResourceEntry[] {
  const entry = asPlainObject(value);
  if (!entry) {
    return [];
  }

  const nestedEntries = readNestedResourceEntries(entry, resource);
  if (!nestedEntries) {
    return [{ entry }];
  }

  return nestedEntries.map((nestedEntry) => ({
    entry: mergeNestedResourceEntry(entry, nestedEntry),
    originFallback: entry,
  }));
}

function readNestedResourceEntries(envelope: PlainObject, resource?: string): PlainObject[] | null {
  const sourceProviderSlug = resource === "sleep_cycle"
    ? readJunctionSourceProviderSlug(envelope, undefined)
    : undefined;

  for (const key of nestedResourceEntryKeys(resource)) {
    const directEntry = asPlainObject(envelope[key]);
    const entries = directEntry
      ? [directEntry]
      : asArray(envelope[key]).flatMap((entry) => {
          const normalized = asPlainObject(entry);
          return normalized ? [normalized] : [];
        });
    if (entries.length > 0) {
      if (
        resource === "sleep_cycle" &&
        entries.some((entry) =>
          isDirectSleepStageIntervalEntry(
            entry,
            readJunctionSourceProviderSlug(entry, envelope) ?? sourceProviderSlug,
          )
        )
      ) {
        return null;
      }

      return entries;
    }
  }

  return null;
}

function isDirectSleepStageIntervalEntry(
  entry: PlainObject,
  sourceProviderSlug: string | undefined,
): boolean {
  return firstSleepStageFromPaths(entry, JUNCTION_SLEEP_STAGE_VALUE_PATHS, sourceProviderSlug) !== undefined;
}

function nestedResourceEntryKeys(resource: string | undefined): readonly string[] {
  switch (resource) {
    case "meal":
      return JUNCTION_MEAL_NESTED_RESOURCE_ENTRY_KEYS;
    case "menstrual_cycle":
      return JUNCTION_MENSTRUAL_CYCLE_NESTED_RESOURCE_ENTRY_KEYS;
    case "electrocardiogram":
      return JUNCTION_ELECTROCARDIOGRAM_NESTED_RESOURCE_ENTRY_KEYS;
    default:
      return JUNCTION_NESTED_RESOURCE_ENTRY_KEYS;
  }
}

function mergeNestedResourceEntry(envelope: PlainObject, nestedEntry: PlainObject): PlainObject {
  return {
    ...envelope,
    ...nestedEntry,
  };
}

function listAllowedResourceKeys(
  resources: Record<string, unknown> | undefined,
  allowlist: ReadonlySet<string>,
): string[] {
  return allowedResourceEntries(resources, allowlist).map(([resource]) => resource);
}

function firstSleepStageFromPaths(
  source: PlainObject | undefined,
  paths: readonly string[],
  sourceProviderSlug?: string,
): JunctionSleepStageValue | undefined {
  for (const path of paths) {
    const stage = normalizeJunctionSleepStageValueForSource(readPath(source, path), sourceProviderSlug);
    if (stage) {
      return stage;
    }
  }

  return undefined;
}

function normalizeJunctionSleepStageValueForSource(
  value: unknown,
  sourceProviderSlug: string | undefined,
): JunctionSleepStageValue | null {
  const normalized = normalizeJunctionSleepStageValue(value);
  if (normalized) {
    return normalized;
  }

  return isAppleHealthKitSourceProvider(sourceProviderSlug) && isJunctionAppleGenericAsleepStageValue(value)
    ? "asleep_unspecified"
    : null;
}

function isAppleHealthKitSourceProvider(sourceProviderSlug: string | undefined): boolean {
  return normalizeJunctionSourceProviderSlug(sourceProviderSlug) === APPLE_HEALTH_KIT_SOURCE_PROVIDER_SLUG;
}

function isJunctionAppleGenericAsleepStageValue(value: unknown): boolean {
  return value === -1 || (typeof value === "string" && value.trim() === "-1");
}

function resolveJunctionFloatingTimestampTimeZone(
  entry: PlainObject,
  defaultTimeZone: string | undefined,
): string | undefined {
  return normalizeIanaTimeZone(
    firstStringFromPaths(entry, ["timeZone", "timezone", "time_zone"]),
  ) ?? normalizeIanaTimeZone(defaultTimeZone) ?? undefined;
}

function resolveSafeTimestamp(value: unknown, sourceProviderSlug?: string): string | undefined {
  const raw = typeof value === "string" ? value.trim() : value;

  if (
    typeof raw === "string"
    && isJunctionSourceLocalFloatingTimestamp(raw, sourceProviderSlug)
  ) {
    return undefined;
  }

  if (typeof raw === "string" && inferTimestampSemantics(raw) === "floating") {
    return undefined;
  }

  return normalizeTimestamp(raw);
}

function hasFloatingTimestampSourceProvider(sourceProviderSlug: string | undefined): boolean {
  const normalized = normalizeJunctionSourceProviderSlug(sourceProviderSlug);
  return normalized ? FLOATING_TIMESTAMP_SOURCE_PROVIDER_SLUGS.has(normalized) : false;
}

function isJunctionSourceLocalFloatingTimestamp(
  value: string,
  sourceProviderSlug: string | undefined,
): boolean {
  if (!hasFloatingTimestampSourceProvider(sourceProviderSlug)) {
    return false;
  }
  const semantics = inferTimestampSemantics(value);
  return semantics === "floating" || /(?:z|[+-]00:?00)$/iu.test(value.trim());
}

function inferTimestampSemantics(value: string | undefined): TimestampSemantics | undefined {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  if (/z$/iu.test(trimmed)) {
    return "utc";
  }

  if (/[+-]\d{2}:?\d{2}$/u.test(trimmed)) {
    return "offset";
  }

  if (/^\d{4}-\d{2}-\d{2}(?:$|[ t]\d{2}:\d{2})/iu.test(trimmed)) {
    return "floating";
  }

  return "unknown";
}

function firstTimestampSemantics(entry: PlainObject): TimestampSemantics | undefined {
  const value = firstStringFromPaths(entry, ["timestampSemantics", "timestamp_semantics"]);
  return value === "utc" || value === "offset" || value === "floating" || value === "unknown"
    ? value
    : undefined;
}

function isImplicitJunctionCanonicalUtcTimestamp(
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): boolean {
  return firstTimestampSemantics(entry) === undefined
    && timestamp.timestampSemantics !== "floating"
    && /\+00:?00$/u.test(timestamp.observedAtRaw?.trim() ?? "");
}

function resolveJunctionTimeseriesAggregateDayKey(
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  sampleAt: string | undefined,
  defaultTimeZone: string | undefined,
): string | undefined {
  return resolveJunctionTimeseriesAggregateDay(entry, timestamp, sampleAt, defaultTimeZone).dayKey;
}

function junctionCalendarDayRelation(
  dayKey: string | undefined,
  expectedDay: string,
): NonNullable<JunctionCalendarRefreshNormalizationDiagnostic["utcDayRelation"]> {
  return !dayKey ? "missing" : dayKey === expectedDay ? "equal" : dayKey < expectedDay ? "before" : "after";
}

function junctionCalendarDayDiagnostic(
  reason: JunctionCalendarRefreshNormalizationFailureReason,
  calendarDay: ReturnType<typeof resolveJunctionTimeseriesAggregateDay>,
  startRaw: string | undefined,
  startAt: string | undefined,
  expectedDay: string,
): Pick<JunctionCalendarRefreshNormalizationDiagnostic, "dayBasis" | "utcDayRelation" | "resolvedDayRelation"> {
  if (reason !== "sparse_interval.day_mismatch") return {};
  const utcDay = classifyJunctionNormalizationTimestampKind(startRaw) === "absolute"
    ? startAt?.slice(0, 10) : undefined;
  return {
    dayBasis: calendarDay.basis,
    utcDayRelation: junctionCalendarDayRelation(utcDay, expectedDay),
    resolvedDayRelation: junctionCalendarDayRelation(calendarDay.dayKey, expectedDay),
  };
}

function resolveJunctionTimeseriesAggregateDay(
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  sampleAt: string | undefined,
  defaultTimeZone: string | undefined,
): { dayKey: string | undefined; basis: JunctionCalendarRefreshNormalizationDiagnostic["dayBasis"] } {
  const timestampBasis = firstIsoDateFromPaths(entry, JUNCTION_LOCAL_CALENDAR_DATE_PATHS)
    ? "explicit_calendar" : "timestamp_calendar";
  if (timestamp.timestampSemantics === "offset") {
    return timestamp.dayKey
      ? { dayKey: timestamp.dayKey, basis: timestampBasis }
      : { dayKey: extractIsoDatePrefix(sampleAt) ?? undefined, basis: sampleAt ? "utc" : "missing" };
  }

  const offsetSeconds = readJunctionTimeZoneOffsetSeconds(entry);
  if (
    offsetSeconds !== null
    && offsetSeconds !== undefined
    && sampleAt
    && timestamp.observedAtRaw
    && timestamp.timestampSemantics !== "floating"
    && !isDateOnlyJunctionTimestamp(timestamp.observedAtRaw)
  ) {
    const offsetDayKey = extractLocalDayKeyFromUtcOffset(sampleAt, offsetSeconds);
    if (offsetDayKey) {
      return { dayKey: offsetDayKey, basis: "source_offset" };
    }
  }

  const vaultDayKey = sampleAt
    ? resolveVaultLocalDayKey(sampleAt, defaultTimeZone)
    : undefined;
  if (timestamp.dayKey) return { dayKey: timestamp.dayKey, basis: timestampBasis };
  if (vaultDayKey) return { dayKey: vaultDayKey, basis: "vault_timezone" };
  const dayKey = extractIsoDatePrefix(sampleAt) ?? undefined;
  return { dayKey, basis: dayKey ? "utc" : "missing" };
}

function hasValidJunctionExplicitTimeseriesTimestamp(
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
): boolean {
  if (!timestamp.observedAtRaw) {
    return false;
  }

  if (timestamp.timestampSemantics === "floating") {
    return Boolean(timestamp.dayKey);
  }

  return normalizeTimestamp(timestamp.observedAtRaw) !== undefined;
}

function resolveJunctionDailyAggregateSampleAt(
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  preserveFloatingDay: boolean,
): string | undefined {
  if (
    preserveFloatingDay
    && timestamp.timestampSemantics === "floating"
    && timestamp.dayKey
  ) {
    return `${timestamp.dayKey}T23:59:59.999Z`;
  }

  return timestamp.occurredAt ?? timestamp.recordedAt ?? (
    timestamp.timestampSemantics === "floating" && timestamp.dayKey
      ? `${timestamp.dayKey}T00:00:00.000Z`
      : undefined
  );
}

function resolveVaultLocalDayKey(timestamp: string, defaultTimeZone: string | undefined): string | undefined {
  if (!defaultTimeZone) {
    return undefined;
  }

  try {
    return toLocalDayKey(timestamp, defaultTimeZone);
  } catch {
    return undefined;
  }
}

function resolveLegacyJunctionTimeseriesAggregateDayKey(
  entry: PlainObject,
  timestamp: ReturnType<typeof resolveRecordTimestamp>,
  sampleAt: string | undefined,
): string | undefined {
  // Before canonical +00:00 timestamps were recognized as UTC, the importer
  // treated their raw calendar date as authoritative. Keep that old day as a
  // replay alias when the corrected source-local day crosses midnight.
  if (
    timestamp.timestampSemantics === "utc"
    && isImplicitJunctionCanonicalUtcTimestamp(entry, timestamp)
  ) {
    return extractIsoDatePrefix(timestamp.observedAtRaw) ?? undefined;
  }

  const offsetSeconds = readJunctionTimeZoneOffsetSeconds(entry);
  if (
    offsetSeconds !== null
    && offsetSeconds !== undefined
    && sampleAt
    && timestamp.observedAtRaw
    && timestamp.timestampSemantics !== "floating"
    && !isDateOnlyJunctionTimestamp(timestamp.observedAtRaw)
  ) {
    const offsetDayKey = extractLocalDayKeyFromUtcOffset(sampleAt, offsetSeconds);
    if (offsetDayKey) {
      return offsetDayKey;
    }
  }

  return extractIsoDatePrefix(timestamp.observedAtRaw) ?? extractIsoDatePrefix(sampleAt) ?? undefined;
}

function isDateOnlyJunctionTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value.trim());
}

function extractLocalDayKeyFromUtcOffset(timestamp: string, offsetSeconds: number): string | undefined {
  if (!Number.isFinite(offsetSeconds) || Math.abs(offsetSeconds) > 24 * 60 * 60) {
    return undefined;
  }

  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) {
    return undefined;
  }

  return new Date(timestampMs + offsetSeconds * 1000).toISOString().slice(0, 10);
}

function readJunctionTimeZoneOffsetMinutes(entry: PlainObject): number | null | undefined {
  const minuteValue = firstNullableJunctionTimeZoneOffsetValueFromPaths(
    entry,
    JUNCTION_TIME_ZONE_OFFSET_MINUTE_PATHS,
    "minutes",
  );
  if (minuteValue !== undefined) {
    return minuteValue;
  }

  const secondValue = firstNullableJunctionTimeZoneOffsetValueFromPaths(
    entry,
    JUNCTION_TIME_ZONE_OFFSET_SECOND_PATHS,
    "seconds",
  );

  return secondValue === undefined || secondValue === null ? secondValue : secondValue / 60;
}

function readJunctionTimeZoneOffsetSeconds(entry: PlainObject): number | null | undefined {
  const minuteValue = firstNullableJunctionTimeZoneOffsetValueFromPaths(
    entry,
    JUNCTION_TIME_ZONE_OFFSET_MINUTE_PATHS,
    "minutes",
  );
  if (minuteValue !== undefined) {
    return minuteValue === null ? null : minuteValue * 60;
  }

  return firstNullableJunctionTimeZoneOffsetValueFromPaths(entry, JUNCTION_TIME_ZONE_OFFSET_SECOND_PATHS, "seconds");
}

function firstNullableJunctionTimeZoneOffsetValueFromPaths(
  source: PlainObject,
  paths: readonly string[],
  unit: "minutes" | "seconds",
): number | null | undefined {
  for (const path of paths) {
    const value = readPath(source, path);

    if (value === undefined) {
      continue;
    }

    if (value === null) {
      return null;
    }

    const numeric = finiteNumber(value);
    if (numeric !== undefined) {
      return numeric;
    }

    if (typeof value !== "string") {
      continue;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      continue;
    }

    const offsetMinutes = parseJunctionTimeZoneOffsetMinutes(trimmed);
    if (offsetMinutes !== undefined) {
      return unit === "minutes" ? offsetMinutes : offsetMinutes * 60;
    }

    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

function parseJunctionTimeZoneOffsetMinutes(value: string): number | undefined {
  if (value.toUpperCase() === "Z") {
    return 0;
  }

  const match = /^([+-])(\d{2}):?(\d{2})$/u.exec(value);
  if (!match) {
    return undefined;
  }

  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 24 || minutes > 59) {
    return undefined;
  }

  const sign = match[1] === "-" ? -1 : 1;
  return sign * (hours * 60 + minutes);
}

function firstNumberFromPaths(source: PlainObject | undefined, paths: readonly string[]): number | undefined {
  for (const path of paths) {
    const value = finiteNumber(readPath(source, path));
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function firstNumberArrayFromPaths(source: PlainObject | undefined, paths: readonly string[]): Array<number | undefined> {
  for (const path of paths) {
    const values = numberArrayFromValue(readPath(source, path));
    if (values.length > 0) {
      return values;
    }
  }

  return [];
}

function numberArrayFromValue(value: unknown): Array<number | undefined> {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map((entry) => finiteNumber(entry));
}

function firstNonNegativeNumberFromPaths(source: PlainObject | undefined, paths: readonly string[]): number | undefined {
  return normalizeNonNegativeNumber(firstNumberFromPaths(source, paths));
}

function firstNullableNumberFromPaths(source: PlainObject | undefined, paths: readonly string[]): number | null | undefined {
  for (const path of paths) {
    const value = readPath(source, path);
    if (value === null) {
      return null;
    }

    const numeric = finiteNumber(value);
    if (numeric !== undefined) {
      return numeric;
    }
  }

  return undefined;
}

function firstNonNegativeMinutesFromPaths(
  source: PlainObject | undefined,
  paths: {
    minutePaths: readonly string[];
    secondPaths?: readonly string[];
    millisecondPaths?: readonly string[];
  },
): number | undefined {
  return normalizeNonNegativeNumber(firstNumberFromPaths(source, paths.minutePaths)) ??
    normalizeNonNegativeNumber(secondsToMinutes(firstNumberFromPaths(source, paths.secondPaths ?? []))) ??
    normalizeNonNegativeNumber(millisecondsToMinutes(firstNumberFromPaths(source, paths.millisecondPaths ?? [])));
}

function normalizeNonNegativeNumber(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  return numeric !== undefined && numeric >= 0 ? numeric : undefined;
}

function normalizePositiveIntegerMinutes(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric <= 0) {
    return undefined;
  }

  return Math.max(1, Math.round(numeric));
}

function normalizePositiveMinutes(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  return numeric !== undefined && numeric > 0 ? numeric : undefined;
}

function exactPositiveMinutesBetween(startAt: string | undefined, endAt: string | undefined): number | undefined {
  if (!startAt || !endAt) {
    return undefined;
  }

  const durationMs = Date.parse(endAt) - Date.parse(startAt);

  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 60000 : undefined;
}

function secondsToMinutes(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined) {
    return undefined;
  }

  return numeric / 60;
}

function millisecondsToMinutes(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined) {
    return undefined;
  }

  return numeric / 60000;
}

function addMinutes(timestamp: string | undefined, minutes: number | undefined): string | undefined {
  if (!timestamp || minutes === undefined) {
    return undefined;
  }

  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) {
    return undefined;
  }

  return new Date(time + minutes * 60000).toISOString();
}

function subtractMinutes(timestamp: string | undefined, minutes: number | undefined): string | undefined {
  if (!timestamp || minutes === undefined) {
    return undefined;
  }

  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) {
    return undefined;
  }

  return new Date(time - minutes * 60000).toISOString();
}

function metersToKilometers(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0) {
    return undefined;
  }

  return numeric / 1000;
}


function normalizeStepCount(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  if (
    numeric === undefined
    || !Number.isSafeInteger(numeric)
    || numeric < 0
    || numeric > 1_000_000
  ) {
    return undefined;
  }

  return numeric;
}

function normalizeDistanceKilometers(value: unknown, entry: PlainObject): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric < 0) {
    return undefined;
  }

  const unit = readJunctionTimeseriesUnit(entry);
  let kilometers: number | undefined;
  switch (unit) {
    case undefined: {
      const kilometerField = firstNumberFromPaths(entry, ["distanceKm", "distance_km"]);
      const meterField = firstNumberFromPaths(
        entry,
        ["value", "distance", "distanceMeters", "distance_meters"],
      );
      kilometers = kilometerField !== undefined && meterField === undefined
        ? numeric
        : numeric / 1000;
      break;
    }
    case "m":
    case "meter":
    case "meters":
    case "metre":
    case "metres":
      kilometers = numeric / 1000;
      break;
    case "km":
    case "kilometer":
    case "kilometers":
    case "kilometre":
    case "kilometres":
      kilometers = numeric;
      break;
    case "mi":
    case "mile":
    case "miles":
      kilometers = numeric * 1.609344;
      break;
    default:
      return undefined;
  }

  if (
    kilometers === undefined
    || !Number.isFinite(kilometers)
    || kilometers < 0
    || kilometers > 1000
  ) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(kilometers);
}

function normalizeActiveCaloriesKilocalories(value: unknown, entry: PlainObject): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric < 0) {
    return undefined;
  }

  const unit = readJunctionTimeseriesUnit(entry);
  const kilocalories = unit === undefined || isJunctionKilocalorieUnit(unit)
    ? numeric
    : isJunctionKilojouleUnit(unit)
      ? kilojoulesToKilocalories(numeric)
      : undefined;
  if (kilocalories === undefined || kilocalories < 0 || kilocalories > 20_000) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(kilocalories);
}

function normalizeBasalCaloriesKilocalories(value: unknown, entry: PlainObject): number | undefined {
  return normalizeActiveCaloriesKilocalories(value, entry);
}

function normalizeDaylightExposureMinutes(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionDurationMinutes(value, entry, 1440);
}

function normalizeStandDurationMinutes(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionDurationMinutes(value, entry, 1440);
}

function normalizeWorkoutDurationMinutes(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionDurationMinutes(value, entry, 7 * 24 * 60);
}

function normalizeJunctionDurationMinutes(
  value: unknown,
  entry: PlainObject,
  maximum: number,
): number | undefined {
  const numeric = finiteNumber(value);
  const unit = readJunctionTimeseriesUnit(entry);
  if (numeric === undefined || numeric < 0) {
    return undefined;
  }

  let minutes: number;
  switch (unit) {
    case undefined:
    case "min":
    case "mins":
    case "minute":
    case "minutes":
      minutes = numeric;
      break;
    case "s":
    case "sec":
    case "secs":
    case "second":
    case "seconds":
      minutes = numeric / 60;
      break;
    case "ms":
    case "millisecond":
    case "milliseconds":
      minutes = numeric / 60_000;
      break;
    default:
      return undefined;
  }

  return minutes <= maximum
    ? roundJunctionDailyAggregateValue(minutes)
    : undefined;
}

function normalizeFloorsClimbedCount(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionIntegerCount(value, entry, 0, 10_000);
}

function normalizeStandHourCount(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionIntegerCount(value, entry, 0, 24);
}

function normalizeWheelchairPushCount(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionIntegerCount(value, entry, 0, 10_000_000);
}

function normalizeHandwashingCount(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionIntegerCount(value, entry, 1, 1_000);
}

function normalizeWorkoutSwimmingStrokeCount(value: unknown, entry: PlainObject): number | undefined {
  return normalizeJunctionIntegerCount(value, entry, 0, 1_000_000);
}

function normalizeJunctionIntegerCount(
  value: unknown,
  entry: PlainObject,
  minimum: number,
  maximum: number,
): number | undefined {
  const numeric = finiteNumber(value);
  const unit = readJunctionTimeseriesUnit(entry);
  if (
    numeric === undefined
    || !Number.isSafeInteger(numeric)
    || numeric < minimum
    || numeric > maximum
    || (unit !== undefined && unit !== "count" && unit !== "counts")
  ) {
    return undefined;
  }

  return numeric;
}

function normalizeUvExposureIndex(value: unknown, entry: PlainObject): number | undefined {
  const numeric = finiteNumber(value);
  const unit = readJunctionTimeseriesUnit(entry);
  if (
    numeric === undefined
    || numeric < 0
    || numeric > 100
    || (unit !== undefined && unit !== "index")
  ) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeHeartRateBpm(value: unknown, entry: PlainObject): number | undefined {
  const numeric = finiteNumber(value);
  const unit = readJunctionTimeseriesUnit(entry);
  if (
    numeric === undefined
    || numeric < 20
    || numeric > 300
    || (unit !== undefined && !["bpm", "beatperminute", "beatsperminute"].includes(unit))
  ) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

export function resolveJunctionWeightProviderRecordIdentity(
  entry: Record<string, unknown>,
): {
  providerReadingId: string | undefined;
  weightKilograms: number | undefined;
} {
  return {
    providerReadingId: trimOptionalToLength(
      firstStringFromPaths(entry, JUNCTION_READING_STABLE_ID_PATHS),
      160,
    ),
    weightKilograms: normalizeWeightKilograms(
      firstNumberFromPaths(entry, JUNCTION_WEIGHT_VALUE_PATHS),
      entry,
    ),
  };
}

function normalizeWeightKilograms(value: unknown, entry: PlainObject): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric <= 0) {
    return undefined;
  }

  const unit = readJunctionTimeseriesUnit(entry);
  let kilograms: number | undefined;
  switch (unit) {
    case undefined:
    case "kg":
    case "kilogram":
    case "kilograms":
      kilograms = numeric;
      break;
    case "g":
    case "gram":
    case "grams":
      kilograms = numeric / 1000;
      break;
    case "lb":
    case "lbs":
    case "pound":
    case "pounds":
      kilograms = numeric / 2.2046226218;
      break;
    default:
      return undefined;
  }

  if (
    kilograms === undefined
    || !Number.isFinite(kilograms)
    || kilograms <= 0
    || kilograms > 500
  ) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(kilograms);
}

function readJunctionTimeseriesUnit(entry: PlainObject): string | undefined {
  const unit = firstStringFromPaths(entry, ["unit", "units", "valueUnit", "value_unit"]);
  return unit ? normalizeNutritionUnit(unit) : undefined;
}

function normalizePercentRatio(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined) {
    return undefined;
  }

  return numeric >= 0 && numeric <= 1 ? numeric * 100 : numeric;
}

function normalizeBodyCompositionPercent(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  return numeric !== undefined && numeric >= 0 && numeric <= 100
    ? roundJunctionDailyAggregateValue(numeric)
    : undefined;
}

function normalizeNonNegativeBodyIndex(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  return numeric !== undefined && numeric >= 0
    ? roundJunctionDailyAggregateValue(numeric)
    : undefined;
}

function normalizeBloodOxygenPercent(value: unknown): number | undefined {
  const numeric = normalizePercentRatio(value);

  if (numeric === undefined || numeric <= 0 || numeric > 100) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeStressLevelScore(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0 || numeric > 100) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeHrvMilliseconds(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric <= 0 || numeric > 1000) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeRespiratoryRateBreathsPerMinute(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric <= 0 || numeric > 100) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeVo2Max(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric <= 0 || numeric > 120) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

// Apple Watch wrist-temperature deviation is a nightly delta in °C
// (docs.junction.com/api-reference/data/timeseries/body-temperature-delta);
// negative deltas are valid and a swing beyond ±5 °C is implausible.
function normalizeBodyTemperatureDeltaCelsius(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < -5 || numeric > 5) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeBodyTemperatureCelsius(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 30 || numeric > 45) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

// Junction labels caffeine in grams, while its Apple Health uploader sends
// milligrams. A single intake above 2 g is implausible, so values above 2 and
// through 2000 are already milligrams. The 0..2 band is ambiguous and keeps
// its existing grams-to-milligrams conversion.
function normalizeCaffeineMilligrams(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0 || numeric > 2000) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric <= 2 ? numeric * 1000 : numeric);
}

function normalizeWaterMilliliters(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0 || numeric > 10_000) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeMindfulnessMinutesValue(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0 || numeric > 1440) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeHeartRateRecoveryBeats(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric <= 0 || numeric > 120) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

// A zero-disturbance night is a meaningful fact, so zero stays valid.
function normalizeSleepBreathingDisturbanceValue(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0 || numeric > 200) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeAfibBurdenPercent(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 0 || numeric > 100) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

// Junction normalizes glucose timeseries to mmol/L
// (docs.junction.com/api-reference/data/timeseries/glucose); the plausibility
// window is therefore mmol/L-shaped (1-35 covers meter and CGM extremes, and
// mg/dL-scale values fail closed instead of corrupting the metric). Convert
// to mg/dL to match the `glucose` metric-catalog canonical unit.
function normalizeGlucoseMilligramsPerDeciliter(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 1 || numeric > 35) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric * 18.0182);
}

function normalizeSystolicMmHg(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 60 || numeric > 260) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function normalizeDiastolicMmHg(value: unknown): number | undefined {
  const numeric = finiteNumber(value);

  if (numeric === undefined || numeric < 30 || numeric > 160) {
    return undefined;
  }

  return roundJunctionDailyAggregateValue(numeric);
}

function roundJunctionDailyAggregateValue(value: number): number {
  return Number(value.toFixed(4));
}

function roundMealNutritionValue(value: unknown): number | undefined {
  const numeric = normalizeNonNegativeNumber(value);
  return numeric === undefined ? undefined : Number(numeric.toFixed(4));
}

function isJunctionKilocalorieUnit(value: string): boolean {
  const unit = normalizeNutritionUnit(value);
  return unit === "kcal" || unit === "kilocalorie" || unit === "kilocalories"
    || unit === "cal" || unit === "calorie" || unit === "calories";
}

function isJunctionKilojouleUnit(value: string): boolean {
  const unit = normalizeNutritionUnit(value);
  return unit === "kj" || unit === "kilojoule" || unit === "kilojoules";
}

function normalizeNutritionUnit(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z]/gu, "");
}

function compareJunctionDailyTimeseriesAggregates(
  left: JunctionDailyTimeseriesAggregate,
  right: JunctionDailyTimeseriesAggregate,
): number {
  return left.dayKey.localeCompare(right.dayKey)
    || left.resourceContext.sourceProviderSlug.localeCompare(right.resourceContext.sourceProviderSlug)
    || (left.resourceContext.origin.sourceType ?? "").localeCompare(right.resourceContext.origin.sourceType ?? "")
    || (left.resourceContext.origin.sourceInstanceId ?? "").localeCompare(right.resourceContext.origin.sourceInstanceId ?? "");
}

function firstStringFromPaths(source: PlainObject | undefined, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const value = readPath(source, path);
    const id = stringId(value);
    if (id) {
      return id;
    }
  }

  return undefined;
}

function firstStringArrayFromPaths(source: PlainObject | undefined, paths: readonly string[]): string[] {
  for (const path of paths) {
    const values = stringArrayFromValue(readPath(source, path));
    if (values.length > 0) {
      return values;
    }
  }

  return [];
}

function firstArrayFromPaths(source: PlainObject | undefined, paths: readonly string[]): unknown[] {
  for (const path of paths) {
    const value = readPath(source, path);
    if (Array.isArray(value) && value.length > 0) {
      return value;
    }
  }

  return [];
}

function stringArrayFromValue(value: unknown): string[] {
  if (typeof value === "string") {
    return value.trim() ? [value.trim()] : [];
  }

  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    const id = stringId(entry);
    return id ? [id] : [];
  });
}

function firstIsoDateFromPaths(source: PlainObject | undefined, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const date = extractIsoDatePrefix(stringId(readPath(source, path)) ?? "");
    if (date) {
      return date;
    }
  }

  return undefined;
}

function firstStrictIsoDateFromPaths(
  source: PlainObject | undefined,
  paths: readonly string[],
): string | undefined {
  const date = firstIsoDateFromPaths(source, paths);
  return date && isStrictIsoDate(date) ? date : undefined;
}

function trimOptionalToLength(value: string | undefined, maxLength: number): string | undefined {
  return value ? trimToLength(value, maxLength) : undefined;
}

function trimSlugToLength(value: string, maxLength: number): string {
  return value.slice(0, maxLength).replace(/-+$/u, "") || "workout";
}

function firstValueFromPaths(source: PlainObject | undefined, paths: readonly string[]): unknown {
  for (const path of paths) {
    const value = readPath(source, path);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function readPath(source: PlainObject | undefined, path: string): unknown {
  if (!source) {
    return undefined;
  }

  return path.split(".").reduce<unknown>((current, key) => {
    const record = asPlainObject(current);
    return record ? record[key] : undefined;
  }, source);
}

export const junctionProviderAdapter: DeviceProviderAdapter<JunctionSnapshotInput> = {
  ...JUNCTION_DEVICE_PROVIDER_DESCRIPTOR,
  parseSnapshot: parseJunctionSnapshot,
  sanitizeRawSnapshot: sanitizeJunctionRawSnapshot,
  normalizeSnapshot: normalizeJunctionSnapshot,
};
