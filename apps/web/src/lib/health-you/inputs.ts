import "server-only";

import { isStrengthSession, toLocalDayKey } from "@murphai/contracts";
import {
  isKnownLabUnit,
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
import type { YouReadTiming } from "./read-timing";
import { isRecord } from "../primitives";
import { loadPublishedCompanionMetricReplica } from "../device-sync/companion-numbers";
import { comparableLabSpecimen, resolvedDraws, labDraw, type LabDraw } from "./engine/lab-draws";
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
import { localBedtime } from "./bedtime";
import { assessmentInputs, localPressureTime, pressureInputs, type AcceptedAnswer } from "./checkins";
import { projectedWorkout } from "../health-time/workout-source";
import { overlayPendingDemographics } from "../member-actions/pending";
import type { AcceptedDemographicsPatch, ProjectedDemographics } from "./accepted-answers";
import { labFlag, printedDecimals, type MarkerInput, type YouInputs } from "./evidence";
import { labReferenceBounds } from "../health-wins/lab-inputs";
import { typicalRange } from "./typical-ranges";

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

function readPublishedDemographics(
  demographics: NonNullable<BrowserVaultCoreCapableQueryClient["replica"]["demographics"]>,
): ProjectedDemographics {
  return {
    birthYear: demographics.birthYear,
    birthYearPrecision: demographics.birthYearPrecision,
    ...(demographics.birthYearSource === undefined ? {} : { birthYearSource: demographics.birthYearSource }),
    biologicalSex: demographics.biologicalSex,
    status: demographics.status,
  };
}

export function projectYouInputs(
  client: BrowserVaultCoreCapableQueryClient,
  clock: Date,
  joinedAt: Date,
  accepted: readonly AcceptedAnswer[] = [],
  acceptedDemographics: readonly AcceptedDemographicsPatch[] = [],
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
  const from = offset(asOf, -364);
  const publishedDemographics = readPublishedDemographics(client.replica.demographics);
  const { demographics: demo, changed: hasPendingDemographics } = overlayPendingDemographics(
    publishedDemographics,
    acceptedDemographics,
  );
  const sleepIds = mainSleepRecordIds(client, from, asOf);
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
      recordMetric(metrics, minutes, row, key, from, asOf, timeZone, sleepIds);
    }
  }
  const labResults = client.labResults.list({ from: offset(asOf, -365), to: asOf });
  const hasRecentLabReport = readLabs(labResults, from, asOf, timeZone, labRows, markers, demo);
  const assessments = assessmentInputs(
    client.entities.list({ families: ["assessment"], to: offset(asOf, 1) }),
    from,
    asOf,
    timeZone,
    accepted,
  );
  const exclusions = model.evidence.attestations.free_of_cvd_and_cancer.exclude_conditions;
  const conditionRows = client.entities.list({ families: ["condition"] });
  const timeRestrictions = workoutRestrictions(conditionRows, client.entities.list({ families: ["regimen"] }));
  let timeRestrictionFrom: string | undefined;
  const conditions = conditionRows.flatMap(row => {
    const { assertedOn, verificationStatus } = row.attributes;
    const date = day(assertedOn);
    const name = row.title?.trim().toLowerCase().replace(/[ -]+/g, "_");
    if (verificationStatus !== "confirmed" || !date || date !== assertedOn || date > asOf || !name) return [];
    if (movementRestrictions.has(name) && (!timeRestrictionFrom || date < timeRestrictionFrom)) timeRestrictionFrom = date;
    if (!exclusions.includes(name)) return [];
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
  const workouts = workoutDays(sessions, training, lifts, asOf);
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
  const historyFrom = [from, evidence.joined!].sort().at(-1)!;

  const hasTiming = Array.isArray(timing);
  const timingGeneration = hasTiming ? replica.generation ?? 0 : 0;
  return {
    asOf,
    timeZone,
    evidence,
    hasRecentLabReport,
    hasWearableData: hasWearableData(metrics, minutes.size, timing, asOf),
    answers: assessments.choices,
    publishedAnswerIds: assessments.publishedAnswerIds,
    hasPendingAnswers: assessments.hasPendingAnswers,
    publishedDemographics,
    hasPendingDemographics,
    hasAnswerProjection: timingGeneration >= 21,
    hasHabitQuestions: timingGeneration >= 22,
    ...whoopEligibility(evidence, asOf, hasTiming),
    markers,
    lifts,
    activeMinutes,
    workouts,
    runDistances: replica.runs?.days,
    bedtimes: bedtimeNights(timing),
    sourceRevision: replica.source.dataVersion,
    timeObservedAt: replica.generatedAt,
    timeRestrictions, timeRestrictionFrom,
    typedWorkouts: client.entities.list({families:["event"], kinds:["activity_session"]}).flatMap(row => {
      const parsed = projectedWorkout.safeParse(row.attributes.typedWorkout);
      return parsed.success ? [{ ...parsed.data, sourceDay: row.date ?? undefined }] : [];
    }),
    historyFrom,
    ageHistoryFrom: completeWorkoutHistory(historyFrom, publication, asOf, sessions.length, training.length),
  };
}

function completeWorkoutHistory(from: string, publication: string, asOf: string, sessions: number, training: number) {
  const starts = [from];
  if (sessions) starts.push(offset(publication, -62 + 27));
  if (training) starts.push(offset([publication, asOf].sort().at(-1)!, -183 + 27));
  return starts.sort().at(-1)!;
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
      zone2_min: z.minutes[2 - z.first],
      reported_at: type !== "strength_training" && z.reportedAt ? toLocalDayKey(z.reportedAt, timeZone) : undefined,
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
  if (datedStrength === undefined) return { sessions, training };
  const strength = datedStrength
    .filter(r => r.date >= offset(publication, -183) && r.date <= asOf)
    .map(r => ({ ...r, type: "strength_training" }));
  return {
    sessions: sessions.filter(r => r.type !== "strength_training"),
    training: [...training.filter(r => r.type !== "strength_training"), ...strength],
  };
}
/** Runs, zone 2 minutes and lifting days, for weekly goals. A run in both lists counts once. */
function workoutDays(sessions: { date: string; type: string; zone2_min?: number }[], training: { date: string; type: string }[],
  lifts: string[], asOf: string) {
  const runs = new Map<string, number[]>(), zone2 = new Map<string, number>(), lifted = new Set(lifts);
  for (const [i, list] of [sessions, training].entries()) {
    for (const r of list) {
      if (r.type === "running" || r.type === "run") {
        const counts = runs.get(r.date) ?? [0, 0];
        counts[i]++;
        runs.set(r.date, counts);
      }
      if (r.type === "strength_training") lifted.add(r.date);
      const minutes = "zone2_min" in r ? r.zone2_min : undefined;
      if (typeof minutes === "number" && minutes >= 0 && minutes <= model.policy.protocol.session_minutes[1]) zone2.set(r.date, (zone2.get(r.date) ?? 0) + minutes);
    }
  }
  return {
    runs: [...runs].flatMap(([date, counts]) => Array<string>(Math.max(...counts)).fill(date)),
    lifts: [...lifted].sort(),
    zone2: [...zone2].map(([date, minutes]) => ({ date, minutes })),
    recent: [...sessions, ...training].some(r => r.date >= offset(asOf, -28)),
  };
}
/** Each night's local bedtime; a night with two different ones has none. */
function bedtimeNights(timing: unknown) {
  if (!Array.isArray(timing)) return undefined;
  const nights = new Map<string, number | null>();
  for (const row of timing) {
    const t = localBedtime(row);
    if (t) nights.set(t.date, nights.has(t.date) && nights.get(t.date) !== t.minute ? null : t.minute);
  }
  return [...nights].flatMap(([date, minute]) => (minute === null ? [] : [{ date, minute }]));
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
  options: {
    timing?: YouReadTiming;
    accepted?: readonly AcceptedAnswer[];
    acceptedDemographics?: readonly AcceptedDemographicsPatch[];
    allowStale?: boolean;
  } = {},
): Promise<YouInputs & { publishedInputs?: (habits: MemberEvidence["habits"]) => YouInputs }> {
  const { timing, accepted = [], acceptedDemographics = [], allowStale = false } = options;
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
    if (!inputs.hasPendingAnswers && !inputs.hasPendingDemographics) return inputs;
    const publishedInputs = (habits: MemberEvidence["habits"]) => {
      const published = projectYouInputs(saved.client, clock, joinedAt, [], acceptedDemographics);
      published.evidence.habits = habits;
      return published;
    };
    return { ...inputs, publishedInputs };
  };
  const project = () =>
    withPublished(projectYouInputs(saved.client, clock, joinedAt, accepted, acceptedDemographics));
  return timing ? timing.measure("projectInputs", project) : project();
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
// Age accepts additional context and estimates. Time needs the selected device total and its provenance.
type MainSleepRecords = Map<string, { day: string; provider: string }>;

function mainSleepRecordIds(client: BrowserVaultCoreCapableQueryClient, from: string, through: string) {
  const replica = client.replica;
  const nights = "sleepTiming" in replica ? replica.sleepTiming ?? [] : [];
  const providers = "sleepTimingProviders" in replica ? replica.sleepTimingProviders : undefined;
  const sessions = new Map<number, string | null>();
  for (const e of client.entities.list({ families: ["event"], kinds: ["sleep_session"], from, to: through })) {
    const instant = Date.parse(e.occurredAt ?? "");
    if (Number.isFinite(instant)) sessions.set(instant, sessions.has(instant) ? null : e.id);
  }
  const ids: MainSleepRecords = new Map();
  for (const n of nights) {
    const id = sessions.get(Date.parse(n.startAt));
    const provider = measuringDevice(providers?.[n.date]);
    if (id && provider) ids.set(id, { day: n.date, provider });
  }
  return ids;
}

function certifiedDailyTotal(row: BrowserVaultMetricRow, provider: string | undefined, sleepIds: MainSleepRecords) {
  const c = row.context;
  if (!provider || !Array.isArray(c.conflictingProviders) || c.conflictingProviders.length ||
    !Array.isArray(c.contributingRecordIds) || !c.contributingRecordIds.length) return false;
  if (row.metricKey === "steps") return row.sourceKind === "activity-summary" &&
    (c.sourceFamily === "sample" || c.sourceFamily === "event") && c.sourceKind !== "activity_session" &&
    ["garmin", "whoop", "fitbit", "apple"].includes(provider);
  return row.metricKey === "total-sleep-minutes" && row.sourceKind === "sleep-summary" &&
    c.sleepType === "main_sleep" && c.sleepState === "confirmed" &&
    c.contributingRecordIds.some(id => {
      const night = typeof id === "string" ? sleepIds.get(id) : undefined;
      return night?.provider === provider && night.day === row.date;
    });
}
const movementRestrictions = new Set(["exercise_restriction", "wheelchair", "wheelchair_user", "adapted_mobility", "pem", "post_exertional_malaise"]);
const pulseRestrictions = new Set(["arrhythmia", "rate_limiting_medication", "beta_blocker", "rate_limiting"]);
const restrictionName = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase().replace(/[ -]+/gu, "_") : "";

function workoutRestrictions(conditions: BrowserVaultEntity[], regimens: BrowserVaultEntity[]) {
  const periods: NonNullable<YouInputs["timeRestrictions"]> = [];
  for (const row of [...conditions, ...regimens]) {
    const a = row.attributes;
    const condition = row.family === "condition";
    if (condition && a.verificationStatus !== "confirmed") continue;
    const names = (condition ? [row.title] : [row.title, a.substance]).map(restrictionName);
    const kind = condition && names.some(name => movementRestrictions.has(name)) ? "movement"
      : names.some(name => pulseRestrictions.has(name)) ? "pulse" : null;
    if (!kind) continue;
    const status = condition ? a.clinicalStatus ?? row.status : a.status ?? row.status;
    const until = day(condition ? a.resolvedOn : a.stoppedOn);
    if (status !== "active" && !until) continue;
    const from = day(condition ? a.assertedOn : a.startedOn) || "0001-01-01";
    if (!until || from < until) periods.push({ kind, from, ...(until && { until }) });
  }
  return periods;
}

function stepCountAt(row: BrowserVaultMetricRow, timeZone: string) {
  if (row.metricKey !== "steps") return undefined;
  const raw = row.context.stepCountAt;
  if (typeof raw !== "string" || !/T.*(?:Z|[+-]\d{2}:\d{2})$/iu.test(raw) || !Number.isFinite(Date.parse(raw))) return undefined;
  return toLocalDayKey(raw,timeZone) === row.date ? raw : undefined;
}

function recordMetric(
  metrics: Observation[],
  minutes: Map<string, Set<number>>,
  row: BrowserVaultMetricRow,
  key: string,
  from: string,
  asOf: string,
  timeZone: string,
  sleepIds: MainSleepRecords,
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
    ...(certifiedDailyTotal(row, provider, sleepIds) && { timeSummary: true, timeSourceId: row.id, timeCountAt: stepCountAt(row,timeZone) }),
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

// Source-unit catalog entries may retain an arbitrary reporting unit. Only publish a unit the catalog can name.
function markerReading(row: BrowserVaultLabResultRow, unit: string | null, canonical: string | null) {
  if (row.normalizedValue === null || !Number.isFinite(row.normalizedValue) || !unit) return null;
  if (!isKnownLabUnit(unit) && normalizeUnit(canonical) !== unit) return null;
  // An unreadable range is no range: the lab's own flag still counts.
  const range = labReferenceBounds(row) ?? undefined;
  const { comparator } = row;
  return {
    value: row.normalizedValue,
    // A value the vault converted from other units carries no printed precision.
    ...(row.value === row.normalizedValue && { decimals: printedDecimals(row.value) }),
    unit: unit === "percent" ? "%" : unit,
    flag: labFlag(row.normalizedValue, row.flag, range, comparator ?? undefined),
    ...(range && { range }),
    ...(comparator && { comparator }),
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
  const reading =
    row.parentResultStatus !== "pending" &&
    comparableLabSpecimen(modelKey, row.specimenKind) &&
    markerReading(row, unit, canonical);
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

/** Blood tests a urinalysis also reports, often under the same name on a report that covers both specimens. */
const urinalysisNamesakes = new Set([
  "albumin", "creatinine", "glucose", "hemoglobin", "red-blood-cell-count", "total-bilirubin", "total-protein",
  "white-blood-cell-count",
]);
// A printed range only urine has: creatinine reaching past 10 mg/dL, glucose topping out under 50 mg/dL.
const urineRanges: Record<string, (high: number) => boolean> = { creatinine: (high) => high > 10, glucose: (high) => high < 50 };
/**
 * A row of a blood test a urinalysis also reports stands for the blood test only as a reading Murph can read whose
 * name doesn't say urine and whose printed range isn't one only urine has. A row it can't read (a dipstick word, a
 * count per microscope field, a count its report's specimen rules out) stays off the test, so it never cancels the
 * blood result filed beside it on the same report.
 */
function urinalysisRow(row: BrowserVaultLabResultRow, key: string, readable: boolean) {
  if (!urinalysisNamesakes.has(key)) return false;
  if (!readable || /\b(?:urine|urinary|urinalysis|ua|microalbumin)\b/iu.test(row.analyte)) return true;
  const high = labReferenceBounds(row)?.high;
  return high != null && (urineRanges[key]?.(high) ?? false);
}

type LabCandidate = { row: BrowserVaultLabResultRow; key: string; reading: ReturnType<typeof displayReading> };
/**
 * One day's reading a lab printed in two units, one of them the unit Murph reads it in: the copy converted from the
 * other unit goes when it agrees to within 1% with a printed copy Murph can read (released, final, exact or past the
 * same limit as it, in a unit it reads and from a specimen that counts), so its rounding never contradicts the
 * printed copy.
 */
function convertedCopies(candidates: LabCandidate[]) {
  const slot = ({ row, key }: LabCandidate) => [key, row.date, row.normalizedUnit, row.comparator ?? ""].join("|");
  const converted = (row: BrowserVaultLabResultRow) =>
    row.unit !== null && normalizeUnit(row.unit) !== normalizeUnit(row.normalizedUnit);
  const printed = new Map<string, number[]>();
  for (const candidate of candidates) {
    if (!candidate.reading || converted(candidate.row)) continue;
    const values = printed.get(slot(candidate)) ?? [];
    values.push(candidate.reading.value);
    printed.set(slot(candidate), values);
  }
  return new Set(candidates.filter((candidate) => {
    const value = candidate.row.normalizedValue;
    return value !== null && converted(candidate.row)
      && (printed.get(slot(candidate)) ?? []).some((v) => Math.abs(v - value) <= Math.abs(v) / 100);
  }));
}

type Member = Pick<ProjectedDemographics, "biologicalSex" | "birthYear" | "birthYearPrecision">;
/**
 * Murph's typical range for a result, only where its lab printed no range at all, readable or not. A result the lab
 * left unflagged on a report where it flagged others is one it passed, so the range may only agree with that. The
 * member's age at the draw is the age they turn that year.
 */
function typicalFor(row: BrowserVaultLabResultRow, key: string, value: number, unit: string | null, member: Member) {
  if (row.referenceRange) return undefined;
  const unflagged = !row.flag || row.flag === "unknown";
  const passed = unflagged && ["normal", "abnormal", "mixed"].includes(row.parentResultStatus);
  const { biologicalSex: sex, birthYear, birthYearPrecision } = member;
  return typicalRange(key, { value, unit, flag: passed ? "normal" : row.flag, fasting: row.fastingStatus === "fasting",
    name: row.analyte, lab: row.labName },
  { sex, age: birthYear === null ? null : Number(row.date.slice(0, 4)) - birthYear, birthYearExact: birthYearPrecision === "exact" });
}

type LabEntry = LabCandidate & { marker: string; unit: string | null; observation: Observation; modelKey: string };
/** A result's draw for its marker, and what the Blood page shows of it when Murph can read it. */
function addLabDraw(entry: LabEntry, byMarker: Map<string, LabDraw[]>, display: Map<LabDraw, MarkerInput>, member: Member) {
  const { row, key, reading, marker, unit, observation, modelKey } = entry;
  const draw = labDraw({ ...observation, panel_id: row.drawId }, reading ? reading.value : null);
  const group = byMarker.get(key) ?? [];
  group.push(draw);
  byMarker.set(key, group);
  if (!reading) return;
  const typical = typicalFor(row, key, reading.value, unit, member);
  display.set(draw, {
    date: row.date,
    key,
    analyte: labs[marker]?.[0] ?? marker,
    label: youLabel(marker) ?? youLabel(key)!,
    ...reading,
    ...(typical && { typical }),
    ...(draw.collected && { collected: draw.collected }),
    system: markerSystem(marker),
    modelKey,
  });
}

function readLabs(
  rows: BrowserVaultLabResultRow[],
  from: string,
  asOf: string,
  timeZone: string,
  labRows: Observation[],
  markers: MarkerInput[],
  member: Member,
) {
  const byMarker = new Map<string, LabDraw[]>();
  const display = new Map<LabDraw, MarkerInput>();
  const candidates: LabEntry[] = [];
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
    const modelKey = labFactorKey(marker, unit, row);
    const reading = displayReading(row, modelKey, unit, def.canonicalUnit ?? null);
    if (!urinalysisRow(row, def.key, reading !== null))
      candidates.push({ row, key: def.key, reading, marker, unit, observation, modelKey });
  }
  const copies = convertedCopies(candidates);
  for (const entry of candidates) {
    if (copies.has(entry)) continue;
    labRows.push(entry.observation);
    addLabDraw(entry, byMarker, display, member);
  }
  appendLatestMarkers(byMarker, display, markers);
  return hasRecentLabReport;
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
