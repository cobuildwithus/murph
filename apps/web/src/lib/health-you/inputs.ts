import "server-only";
import { settleHealthReads } from "../health-wins/input-authority";

import { isStrengthSession, isStrictIsoDate, isWritableIsoTimestamp, toLocalDayKey } from "@murphai/contracts";
import {
  normalizeMetricValue,
  normalizeUnit,
  resolveLabResultMetricDefinition,
  resolveWearableProviderDescriptor,
} from "@murphai/health-metrics";
import type {
  BrowserVaultCoreCapableQueryClient,
  BrowserVaultMetricRow,
  BrowserVaultEntity,
} from "@murphai/query/browser-replica-client";
import type { BrowserVaultLabResultRow } from "@murphai/query/browser-replica";
import type { WorkingOnSnapshot } from "./contract";
import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { workingOnSnapshot } from "../health-profile/working-on";
import type { YouReadTiming } from "./read-timing";
import { isRecord } from "../primitives";
import { loadPublishedCompanionMetricReplica } from "../device-sync/companion-numbers";
import { comparableLabSpecimen, resolvedDraws, labDraw, type LabDraw } from "./engine/lab-draws";
import { WEARABLE_FRESH_DAYS } from "./engine/daily";
import { adapt } from "./engine/feeds";
import {
  day,
  distance,
  fields,
  lookup,
  model,
  offset,
  rowDay,
  released,
  type MemberEvidence,
  type Observation,
} from "./engine/model";
import { markerSystem, youLabel } from "./labels";
import { bedtimeProgress } from "./bedtime";
import { assessmentInputs, localPressureTime, pressureInputs, type AcceptedAnswer } from "./checkins";
import { inputState, labFlag, type MarkerInput, type YouInputs } from "./evidence";
import { labReferenceBounds } from "../health-wins/lab-inputs";

const pressureKeys = ["systolic-blood-pressure", "diastolic-blood-pressure"];
const metricKeys = ["activity-minutes", ...model.feeds.projectable.filter((k) => !pressureKeys.includes(k))];
const labAliases: Record<string, string> = {
  ...model.feeds.labs,
  "egfr-ckd-epi": "egfr",
  "ldl-calculated": "ldl",
  "ldl-chol-calc-nih": "ldl",
  "total-globulin": "globulin",
  "carbon-dioxide": "co2",
  "total-bilirubin": "bilirubin_total",
};
const labs: Record<string, string[]> = model.labs;
export function projectYouInputs(
  client: BrowserVaultCoreCapableQueryClient,
  clock: Date,
  joinedAt: Date,
  accepted: readonly AcceptedAnswer[] = [],
): YouInputs {
  if (
    !("metrics" in client) ||
    !("labResults" in client) ||
    !client.replica.demographics ||
    !client.replica.meals?.timeZone
  )
    throw new Error("Private projection unavailable");
  const { replica } = client,
    timeZone = client.replica.meals.timeZone,
    asOf = toLocalDayKey(clock, timeZone);
  const from = offset(asOf, -364),
    demo = client.replica.demographics;
  const metrics: Observation[] = [],
    labRows: Observation[] = [];
  const markers: MarkerInput[] = [];
  const minutes = new Map<string, Set<number>>();
  for (const key of [...metricKeys, ...pressureKeys]) {
    if ("metricCoverage" in client && client.metricCoverage.get(key).status === "unloaded")
      throw new Error("Required metric bucket unavailable");
    if (pressureKeys.includes(key)) continue;
    const samples =
      Object.hasOwn(model.feeds.body, key) || key === "estimated-vo2-max"
        ? client.metrics.list({ metricKey: key, from, to: asOf })
        : client.metrics.series({ metricKey: key, from, to: asOf, grain: "day" });
    for (const row of samples) {
      recordMetric(metrics, minutes, row, key, from, asOf, timeZone);
    }
  }
  const labResults = client.labResults.list({ from: offset(asOf, -365), to: asOf });
  const hasRecentLabReport = readLabs(labResults, from, asOf, timeZone, labRows, markers);
  const assessments = assessmentInputs(
    client.entities.list({ families: ["assessment"], to: offset(asOf, 1) }),
    from,
    asOf,
    timeZone,
    accepted,
  );
  const exclusions = model.evidence.attestations.free_of_cvd_and_cancer.exclude_conditions;
  const conditionRows = client.entities.list({ families: ["condition"] });
  const conditions = conditionRows.flatMap(row => {
    const { assertedOn, verificationStatus } = row.attributes;
    const date = day(assertedOn);
    const name = row.title?.trim().toLowerCase().replace(/[ -]+/g, "_");
    if (verificationStatus !== "confirmed" || !date || date !== assertedOn || date > asOf || !name || !exclusions.includes(name)) return [];
    return [{ date, conditions: [name] }];
  });
  const pressureRows = pressureKeys.flatMap((metricKey) =>
    client.metrics.list({ metricKey, from, to: asOf }),
  );
  const bp = pressureInputs(pressureRows, timeZone);
  const activeMinutes = [...minutes].flatMap(([date, values]) =>
    values.size === 1 ? [{ date, value: [...values][0] }] : [],
  );
  const trainingRows = client.entities.list({
    families: ["event"],
    kinds: ["activity_session"],
    from: offset(asOf, -183),
    to: asOf,
  });
  const lifts = completedLifts(trainingRows, asOf);
  const publication = toLocalDayKey(replica.generatedAt, timeZone);
  const { sessions, training } = projectWorkouts(replica, trainingRows, publication, asOf, timeZone);
  const { timing, sleep_sessions } = sleepTimingEvidence(replica, from, asOf);
  const meals = client.replica.meals.days
    .filter((d) => d.date >= from && d.date <= asOf)
    .flatMap((d) =>
      d.meals.map((m) => ({
        id: m.id,
        date: d.date,
        timestamp: m.eatenAt,
        fiber_g: m.fiberGrams,
        calories: m.calories,
        protein_g: m.proteinGrams,
        carbs_g: m.carbsGrams,
        fat_g: m.fatGrams,
      })),
    );
  const evidence = adapt({
    profile: { birth_year: demo.birthYear, biological_sex: demo.biologicalSex },
    joined: toLocalDayKey(joinedAt, timeZone),
    metrics,
    labs: labRows,
    bp,
    workouts: [...sessions, ...training],
    sleep_sessions,
    meals,
    checkins: [...assessments.checkins, ...conditions],
    fitness_tests: assessments.tests,
  });
  evidence.activityRestrictions = conditionRows.flatMap(activityRestriction);
  const availability = inputAvailability(evidence, asOf, markers);
  const bedtime = bedtimeProgress(timing, asOf);
  if (bedtime)
    availability.bedtime = inputState(
      bedtime.map((night) => night.date),
      asOf,
      2,
    );

  const historyFrom = [from, evidence.joined!].sort().at(-1)!;

  const generation = replica.generation ?? 0;
  return {
    asOf,
    timeZone,
    evidence,
    bedtime,
    hasRecentLabReport,
    hasWearableData: hasWearableData(metrics, minutes.size, timing, asOf),
    answers: assessments.choices,
    publishedAnswerIds: assessments.publishedAnswerIds,
    hasPendingAnswers: assessments.hasPendingAnswers,
    hasAnswerProjection: generation >= 21 && Array.isArray(timing),
    hasHabitQuestions: generation >= 22 && Array.isArray(timing),
    ...whoopEligibility(evidence, asOf, Array.isArray(timing)),
    availability,
    markers,
    lifts,
    activeMinutes,
    sourceRevision: replica.source.dataVersion,
    historyFrom,
    ageHistoryFrom: [
      historyFrom,
      ...(sessions.length ? [offset(publication, -62 + 27)] : []),
      ...(training.length ? [offset([publication, asOf].sort().at(-1)!, -183 + 27)] : []),
    ]
      .sort()
      .at(-1)!,
  };
}

const restrictionFlags = new Map([
  ["exercise_restriction", "exercise_restriction"], ["adapted_mobility", "adapted_mobility"],
  ["wheelchair_user", "wheelchair"], ["wheelchair", "wheelchair"],
  ["post_exertional_malaise", "pem"], ["pem", "pem"],
]);

function activityRestriction(row: BrowserVaultEntity) {
  const { assertedOn, resolvedOn, verificationStatus } = row.attributes;
  const flag = restrictionFlags.get(row.title?.trim().toLowerCase().replace(/[ -]+/g, "_") ?? "");
  if (!flag || verificationStatus !== "confirmed" || typeof assertedOn !== "string" || !isStrictIsoDate(assertedOn))
    return [];
  if (typeof resolvedOn === "string" && isStrictIsoDate(resolvedOn) && resolvedOn > assertedOn)
    return [{ from: assertedOn, until: resolvedOn, flag }];
  return row.status === "active" && resolvedOn == null ? [{ from: assertedOn, flag }] : [];
}

function sleepTimingEvidence(
  replica: BrowserVaultCoreCapableQueryClient["replica"],
  from: string,
  asOf: string,
) {
  const timing = "sleepTiming" in replica ? replica.sleepTiming : undefined;
  const providers = "sleepTimingProviders" in replica ? replica.sleepTimingProviders : undefined;
  const sleep_sessions = (timing ?? []).flatMap((night) => {
    const source = measuringDevice(providers?.[night.date]);
    if (!source || night.date < from || night.date > asOf) return [];
    return [
      {
        date: night.date,
        source,
        method: "main_sleep_window",
        type: "main",
        start_at: night.startAt,
        end_at: night.endAt,
        start_offset_min: zoneOffset(night.startAt, night.timeZone),
        end_offset_min: zoneOffset(night.endAt, night.timeZone),
      },
    ];
  });
  return { timing, sleep_sessions };
}
function projectWorkouts(
  replica: BrowserVaultCoreCapableQueryClient["replica"],
  trainingRows: BrowserVaultEntity[],
  publication: string,
  asOf: string,
  timeZone: string,
) {
  const sessions = [
    ...("activitySessions" in replica ? (replica.activitySessions ?? []) : []),
    ...("detailedWorkouts" in replica ? replica.detailedWorkouts ?? [] : []),
  ].flatMap((r, index) => {
    const type = workoutType(r.type);
    if (!type || r.date < offset(publication,-62) || r.date > asOf) return [];
    const z = r.zones;
    return [{date:r.date, minutes:r.minutes, type, id:String(index), ...(z && {
      provider:z.provider, zone_min: z.first === 0 || (z.provider !== "whoop" && z.first===1) ? z.minutes : undefined,
      reported_at:z.reportedAt ? toLocalDayKey(z.reportedAt,timeZone) : undefined,
    })}];
  });
  const training = trainingRows.flatMap((r) => {
    const t = r.attributes.training;
    if (
      !r.date ||
      r.date < offset(publication, -183) ||
      r.date > asOf ||
      !isRecord(t) ||
      t.state !== "completed" ||
      typeof t.durationMinutes !== "number"
    )
      return [];
    const type = workoutType(t.activityType);
    return type ? [{
      date: r.date, type, minutes: t.durationMinutes, id: r.id, source: r.attributes.source,
      start: t.startedAt,
    }] : [];
  });
  const datedStrength = "strengthSessions" in replica ? replica.strengthSessions : undefined;
  const strength = datedStrength === undefined
    ? legacyStrengthWorkouts(training, sessions)
    : datedStrength.flatMap(r => {
        if (r.date < offset(publication, -183) || r.date > asOf ||
          ![r.reportedAt, r.receivedAt].every(value => value === undefined || (typeof value === "string" && isWritableIsoTimestamp(value)))) return [];
        return [{ date: r.date, type: r.type ?? "strength_training", minutes: r.minutes, provider: r.provider,
          id: r.id, reported_at: metricReleaseDay(r.reportedAt, timeZone), received_at: metricReleaseDay(r.receivedAt, timeZone) }];
      });
  return { sessions: sessions.filter(r => r.type !== "strength_training"),
    training: [...training.filter(r => r.type !== "strength_training"), ...strength] };
}

// Legacy summary types were inferred from broad activity titles. Use the structured
// source type for classification and the matching detailed copy for release time.
function legacyStrengthWorkouts(
  training: { date: string; type: string; minutes: number; id: string; source: unknown; start: unknown }[],
  summaries: { date: string; type: string; minutes: number; reported_at?: string; provider?: string }[],
) {
  const byDay = new Map<string, typeof summaries>();
  for (const row of summaries) {
    if (row.type !== "strength_training") continue;
    const day = byDay.get(row.date);
    if (day) day.push(row);
    else byDay.set(row.date, [row]);
  }
  return training.filter(row => row.type === "strength_training").map(row => {
    const day = byDay.get(row.date) ?? [];
    const sameDuration = day.filter(summary => summary.minutes === row.minutes);
    // Merged legacy summaries can have a different duration. If no exact copy
    // survives, every same-day summary is a possible match.
    const copies = sameDuration.length ? sameDuration : day;
    const reported_at = copies.flatMap(copy => copy.reported_at ?? []).sort().at(-1);
    const providers = new Set(copies.map(copy => copy.provider));
    return { ...row, reported_at, provider: providers.size === 1 ? copies[0]?.provider : undefined };
  });
}
function workoutType(value: unknown) {
  if (typeof value !== "string") return null;
  if (isStrengthSession(value)) return "strength_training";
  const type = value === "walk" ? "walking" : value.toLowerCase().replaceAll("-", "_");
  return Object.hasOwn(model.daily.workout_proxy, type) ? type : null;
}
function zoneOffset(instant: string, timeZone: string) {
  const stamp = new Date(instant);
  return (
    (Date.parse(localPressureTime(stamp, timeZone) + "Z") - Math.floor(stamp.valueOf() / 60_000) * 60_000) /
    60_000
  );
}

function whoopEligibility(evidence: MemberEvidence, asOf: string, supportsTiming: boolean) {
  const hasRecentWhoop = supportsTiming && [...(evidence.daily ?? []), ...(evidence.sleep_sessions ?? []), ...(evidence.workouts ?? [])].some(
    (row) => (row.source === "whoop" || row.provider === "whoop") && distance(asOf, rowDay(row)) <= 42,
  );
  const needsWhoopAnswer = hasRecentWhoop && !evidence.checkins?.some(row =>
    (row.answerKey === "whoopZones" || row.whoop_standard_zones != null) && rowDay(row) <= asOf);
  return { hasRecentWhoop, needsWhoopAnswer };
}

export async function readYouInputs(
  memberId: string,
  signal: AbortSignal,
  clock: Date,
  joinedAt: Date,
  replicaState: Parameters<typeof loadPublishedCompanionMetricReplica>[0]["replicaState"],
  options: { timing?: YouReadTiming; accepted?: readonly AcceptedAnswer[]; allowStale?: boolean } = {},
): Promise<YouInputs & { workingOn?: WorkingOnSnapshot; publishedInputs?: (habits: MemberEvidence["habits"]) => YouInputs }> {
  const { timing, accepted = [], allowStale = false } = options;
  const saved = await loadPublishedCompanionMetricReplica({
    memberId,
    signal,
    replicaState,
    metricKeys: [...metricKeys, ...pressureKeys],
    requestedShards: ["core", "metricsIndex", "labs"],
    timeoutMs: 6000,
    measure: timing?.measure.bind(timing),
  });
  if (saved.state !== "ready" || (saved.freshness !== "fresh" && !allowStale))
    throw new Error("Private projection unavailable");
  // A cold Health summary also needs its canonical headline and daily card.
  // Reuse this exact client without fetching the replica a second time.
  const withPublished = (inputs: YouInputs) => {
    if (!inputs.hasPendingAnswers) return inputs;
    const publishedInputs = (habits: MemberEvidence["habits"]) => {
      const published = projectYouInputs(saved.client, clock, joinedAt);
      published.evidence.habits = habits;
      return published;
    };
    return { ...inputs, publishedInputs };
  };
  const project = () => withPublished(projectYouInputs(saved.client, clock, joinedAt, accepted));
  if (!timing) return project(); // Check-in validation needs only the dated inputs.
  const preview = async () => {
    try {
      return await workingOnSnapshot(memberId, clock, { client: saved.client });
    } catch (error) {
      if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
      // Optional preview. A selection outside the loaded buckets uses the independent live reader.
      signal.throwIfAborted();
      return undefined;
    }
  };
  const [inputs, workingOn] = await settleHealthReads([
    timing.measure("projectInputs", project),
    timing.measure("workingPreview", preview),
  ]);
  return { ...inputs, workingOn };
}

function validMetric(row: BrowserVaultMetricRow, from: string, asOf: string) {
  if (
    (row.metricKey === "total-sleep-minutes" &&
      (row.context.sleepType === "short_sleep" || row.context.sleepState === "tentative")) ||
    !day(row.date) ||
    row.date < from ||
    row.date > asOf ||
    row.statistic !== "value" ||
    row.comparator != null ||
    !row.unit ||
    row.value === null
  )
    return null;
  const normalized = normalizeMetricValue({ metricKey: row.metricKey, unit: row.unit, value: row.value });
  const value = normalized.canonicalValue;
  return value !== null && Number.isFinite(value) ? normalized : null;
}
function hasWearableData(
  metrics: Observation[],
  activeMinuteDays: number,
  timing: readonly { date: string }[] | undefined,
  asOf: string,
) {
  return (
    activeMinuteDays > 0 ||
    Boolean(timing?.some((night) => night.date <= asOf)) ||
    metrics.some(
      (row) => row.provider && Object.hasOwn(model.feeds.daily, String(row.key)) && released(row, asOf),
    )
  );
}

// Only an identified original measuring device can establish a wearable series.
function measuringDevice(label: unknown) {
  if (typeof label !== "string") return undefined;
  const key = label
    .trim()
    .toLowerCase()
    .replace(/[-_ ]+/g, "_");
  if (
    [
      "apple_health",
      "apple_healthkit",
      "apple_health_kit",
      "healthkit",
      "junction",
      "health_connect",
      "google_fit",
    ].includes(key)
  )
    return undefined;
  const aliases: Record<string, string> = model.feeds.provider_aliases;
  const provider = Object.hasOwn(aliases, key) ? aliases[key] : key;
  return ["apple", "garmin", "oura", "whoop", "fitbit"].includes(provider) ||
    resolveWearableProviderDescriptor(provider)
    ? provider
    : undefined;
}
function metricReleaseDay(value: unknown, timeZone: string) {
  if (typeof value !== "string") return undefined;
  if (day(value) === value) return value;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? toLocalDayKey(instant, timeZone) : undefined;
}
function recordMetric(
  metrics: Observation[],
  minutes: Map<string, Set<number>>,
  row: BrowserVaultMetricRow,
  key: string,
  from: string,
  asOf: string,
  timeZone: string,
) {
  const normalized = validMetric(row, from, asOf);
  if (!normalized || normalized.canonicalValue === null) return;
  const value = normalized.canonicalValue;
  const date = row.date,
    ctx = row.context;
  const qualifiers = isRecord(ctx.qualifiers) ? ctx.qualifiers : {};
  const provider = measuringDevice(ctx.provider ?? row.sourceLabel);
  if (key === "activity-minutes") {
    if (!provider || model.feeds.excluded_providers.includes(provider) || value < 0 || value > 1440) return;
    const values = minutes.get(date) ?? new Set<number>();
    values.add(value);
    minutes.set(date, values);
    return;
  }
  const reported = metricReleaseDay(ctx.recordedAt, timeZone);
  metrics.push({
    ...(reported && { reported_at: reported }),
    date,
    key,
    value,
    provider,
    unit: normalized.canonicalUnit === "kg/m^2" ? "kg/m2" : normalized.canonicalUnit,
    method: ctx.measurementMethodKey ?? ctx.method,
    nap: ctx.sleepType === "nap" || ctx.isNap === true,
    partial: ctx.partial ?? qualifiers.partial,
    off_body: ctx.offBody ?? qualifiers.off_body,
  });
}

// Source-unit catalog entries may retain an arbitrary reporting unit. Only publish known physical units.
const sourceLabUnits = new Set([
  ...Object.values(fields)
    .filter((f) => f.group === "blood")
    .map((f) => normalizeUnit(f.unit)),
  ...[
    "mg/dL",
    "nmol/L",
    "ng/mL",
    "mg/L",
    "mcg/dL",
    "µg/dL",
    "pg/mL",
    "mIU/L",
    "µIU/mL",
    "µmol/L",
    "mmol/L",
    "%",
    "g/L",
    "U/L",
    "IU/L",
    "10^9/L",
    "10^3/uL",
    "mL/min/1.73m2",
  ].map(normalizeUnit),
]);
function markerReading(row: BrowserVaultLabResultRow, unit: string | null, canonical: string | null) {
  if (
    row.comparator !== null ||
    row.normalizedValue === null ||
    !Number.isFinite(row.normalizedValue) ||
    !unit
  )
    return null;
  if (!sourceLabUnits.has(unit) && normalizeUnit(canonical) !== unit) return null;
  // An unreadable range is no range: the lab's own flag still counts.
  const range = labReferenceBounds(row) ?? undefined;
  return {
    value: row.normalizedValue,
    unit: unit === "percent" ? "%" : unit,
    flag: labFlag(row.normalizedValue, row.flag, range),
    ...(range && { range }),
    ...((row.flag === "abnormal" || row.flag === "critical") && { abnormal: true as const }),
  };
}

function labFactorKey(marker: string, unit: string | null, row: BrowserVaultLabResultRow) {
  return (
    labs[marker]?.[0] ??
    (marker === "lpa" && unit === normalizeUnit("nmol/L")
      ? "lpa_molar"
      : marker === "glucose" && row.fastingStatus === "fasting"
        ? "fasting_glucose"
        : marker)
  );
}
function labObservation(
  row: BrowserVaultLabResultRow,
  marker: string,
  unit: string | null,
  timeZone: string,
) {
  const researchUnit = labs[marker]?.[1] ?? lookup(model.candidates, marker)?.unit;
  const pending = row.parentResultStatus === "pending";
  const release = row.reportedAt;
  const instant = release && /(?:Z|[+-]\d\d:\d\d)$/i.test(release) ? Date.parse(release) : NaN;
  const releaseDate = Number.isFinite(instant) ? toLocalDayKey(instant, timeZone) : release;
  const observation = {
    date: row.date,
    marker,
    value: row.normalizedValue,
    ...(row.specimenKind && { specimen: row.specimenKind }),
    unit: researchUnit && normalizeUnit(researchUnit) === unit ? researchUnit : unit,
    draw_id: row.drawId,
    collected_at: row.collectedAt,
    reported_at: releaseDate,
    report_timestamp: Number.isFinite(instant) ? new Date(instant).toISOString() : release,
    status: pending ? "pending" : "final",
    fasting: row.fastingStatus === "fasting" ? true : row.fastingStatus === "non_fasting" ? false : undefined,
    comparator: row.comparator,
    source: "normalized-lab",
  };
  return observation;
}

function displayReading(
  row: BrowserVaultLabResultRow,
  modelKey: string,
  unit: string | null,
  canonical: string | null,
) {
  const bounds = fields[modelKey] ?? lookup(model.candidates, modelKey) ?? lookup(model.lipids, modelKey);
  const reading = row.parentResultStatus !== "pending" && markerReading(row, unit, canonical);
  const valid =
    reading &&
    !(
      bounds &&
      normalizeUnit("unit" in bounds ? bounds.unit : "mg/dL") === unit &&
      (reading.value < bounds.min || reading.value > bounds.max)
    );
  return valid ? reading : null;
}

function appendLatestMarkers(
  byMarker: Map<string, LabDraw[]>,
  display: Map<LabDraw, MarkerInput>,
  markers: MarkerInput[],
) {
  for (const group of byMarker.values()) {
    const days = new Map<string, LabDraw[]>();
    for (const draw of resolvedDraws(group)) {
      const sameDay = days.get(draw.date) ?? [];
      sameDay.push(draw);
      days.set(draw.date, sameDay);
    }
    for (const draws of days.values()) {
      const latest = draws
        .map((r) => r.collected)
        .sort()
        .at(-1);
      for (const draw of draws) if (draw.collected === latest) markers.push(display.get(draw)!);
    }
  }
}

function readLabs(
  rows: BrowserVaultLabResultRow[],
  from: string,
  asOf: string,
  timeZone: string,
  labRows: Observation[],
  markers: MarkerInput[],
) {
  const byMarker = new Map<string, LabDraw[]>();
  const display = new Map<LabDraw, MarkerInput>();
  let hasRecentLabReport = false;
  for (const row of rows) {
    if (!day(row.date) || row.date > asOf) continue;
    const def = resolveLabResultMetricDefinition(row.metricKey);
    const key = def?.key ?? row.metricKey;
    const marker = labAliases[key] ?? key.replaceAll("-", "_");
    const unit = normalizeUnit(row.normalizedUnit);
    const observation = labObservation(row, marker, unit, timeZone);
    if (!released(observation, asOf)) continue;
    if (observation.status !== "pending") hasRecentLabReport = true;
    // Keep the existing scoring and marker horizon, independently of report recency.
    if (!def || row.date < from) continue;
    labRows.push(observation);
    const modelKey = labFactorKey(marker, unit, row);
    const reading = comparableLabSpecimen(modelKey, row.specimenKind)
      ? displayReading(row, modelKey, unit, def.canonicalUnit ?? null)
      : null;
    const draw = labDraw({ ...observation, panel_id: row.drawId }, reading ? reading.value : null);
    const group = byMarker.get(def.key) ?? [];
    group.push(draw);
    byMarker.set(def.key, group);
    if (!reading) continue;
    display.set(draw, {
      date: row.date,
      key: def.key,
      label: youLabel(marker) ?? youLabel(def.key)!,
      ...reading,
      system: markerSystem(marker),
      modelKey,
    });
  }
  appendLatestMarkers(byMarker, display, markers);
  return hasRecentLabReport;
}

function inputAvailability(evidence: MemberEvidence, asOf: string, markers: MarkerInput[]) {
  const availability: YouInputs["availability"] = Object.fromEntries(
    [...Object.keys(model.coef), ...model.optional, "bedtime", "hip_minutes", "steps"].map((k) => [
      k,
      "unavailable",
    ]),
  );
  for (const [k, field] of [
    ["sleep", "asleep_min"],
    ["pulse", "rhr"],
    ["steps", "steps"],
    ["vo2_peak", "value"],
    ["bmi", "weight_kg"],
    ["waist", "waist_cm"],
  ]) {
    const rows =
      k === "sleep"
        ? evidence.sleep_sessions
        : k === "pulse" || k === "steps"
          ? evidence.daily
          : k === "vo2_peak"
            ? evidence.vo2
            : evidence.body;
    availability[k] = inputState(
      (rows ?? []).filter((r) => r[field] != null).map(rowDay),
      asOf,
      k === "vo2_peak" ? 42 : ["bmi", "waist"].includes(k) ? 180 : WEARABLE_FRESH_DAYS,
    );
  }
  for (const [k, f] of Object.entries(fields))
    if (f.group === "blood")
      availability[k] = inputState(
        markers.filter((m) => m.modelKey === k).map((m) => m.date),
        asOf,
        365,
      );
  if (evidence.bp?.length) availability.sbp = inputState(evidence.bp.map(rowDay), asOf, 28);
  return availability;
}

function completedLifts(rows: BrowserVaultEntity[], asOf: string) {
  const lifts: string[] = [];
  for (const entity of rows) {
    const training = entity.attributes.training,
      date = entity.date;
    if (
      date &&
      date <= asOf &&
      distance(asOf, date) <= 183 &&
      isRecord(training) &&
      training.state === "completed" &&
      isStrengthSession(training.activityType)
    )
      lifts.push(date);
  }
  return lifts;
}
