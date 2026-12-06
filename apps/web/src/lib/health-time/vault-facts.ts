import type { DailyAction } from "./types";
import { toLocalDayKey } from "@murphai/contracts";
import { lastSettledStepDay } from "../settled-step-day";
import type { YouInputs } from "../health-you/evidence";
import { ageAt, legacyRiskAnchor, pauseReason, reservedLogs, snapshot, withDatedConditions } from "../health-you/engine";
import { offset, type Observation, type Rows } from "../health-you/engine/model";
import { hasUnknownStepWear, knownSensors, physiologyStream, restrictions } from "../health-you/engine/observations";
import { completeWear, durations, stepWear } from "../health-you/engine/wear-days";
import { occurrenceId, type Candidate } from "./earning-week";
import { wearableWorkout } from "./workout-facts";
import type { PacedPin } from "./types";

export function eligibleDay(input: YouInputs, day: string) {
  return day >= input.historyFrom && day <= input.asOf && !pauseReason(input.evidence, day, input.asOf);
}

/** Admission and quotes share the dated decisions sealed with the publication. */
export function datedClearance(input: YouInputs) {
  const eligible = eligibleDay(input,input.asOf);
  const dates: string[] = [], legacyDates: string[] = [], zones: string[] = [];
  for (let day = input.historyFrom; eligible && day <= input.asOf; day = offset(day,1)) {
    if (!eligibleDay(input,day)) continue;
    const limits = restrictions(withDatedConditions(input.evidence,day).profile);
    if (limits.restricted) continue;
    if (!input.timeRestrictionFrom || day < input.timeRestrictionFrom) legacyDates.push(day);
    if (restrictedOn(input,day,"movement")) continue;
    dates.push(day);
    if (!limits.pulse && !restrictedOn(input,day,"pulse")) zones.push(day);
  }
  return { eligible, dates, legacyDates, zones };
}

function selectedStream(rows: Rows, kind: string) {
  const series = rows[kind]?.series;
  if (!series?.startsWith("[")) return null;
  const stream: unknown = JSON.parse(series);
  if (!Array.isArray(stream) || typeof stream[1] !== "string") return null;
  const provider = stream[1].split("|")[0];
  return knownSensors.includes(provider) ? stream[1] : null;
}

export function canPinWeek(input: YouInputs, week: string) {
  if (offset(week, -1) < (input.ageHistoryFrom ?? input.historyFrom) || !eligibleDay(input, week)) return false;
  const { age } = ageAt(input.evidence, week, input.asOf);
  return !input.evidence.profile.approximate_birth_date || (age >= 20.5 && age < 80.5);
}

function restrictedOn(input: YouInputs, day: string, kind: "movement" | "pulse") {
  return input.timeRestrictions?.some(period => period.kind === kind && period.from <= day && (!period.until || day < period.until));
}

function workoutLane(rows: Rows, stepProvider: string | null, providers: string[]): PacedPin["lane"] {
  return rows.hip_minutes || rows.activity ? "full_day" : stepProvider && rows.steps
    ? providers.length ? "steps_zones" : "steps" : rows.zone_intensity ? "zones" : "sessions";
}

export function buildPin(input: YouInputs, week: string, providers: string[] = [], pace?: string[]): PacedPin | null {
  if (!canPinWeek(input, week)) return null;
  const anchor = offset(week, -1);
  const data = withDatedConditions(input.evidence, anchor);
  const { age } = ageAt(data, week, input.asOf);
  const sex = ["m","male"].includes(String(data.profile.sex).toLowerCase()) ? "1" : "2";
  const rows = snapshot(data, anchor, age, sex);
  const step_stream = selectedStream(rows, "steps");
  const sleep_stream = rows.sleep_regularity ? null : selectedStream(rows, "sleep");
  const step_provider = step_stream?.split("|")[0] ?? null;
  const sleep_provider = sleep_stream?.split("|")[0] ?? null;
  const lane = workoutLane(rows,step_provider,providers);
  const payable = new Set(["lifting"]);
  if (["sessions","steps"].includes(lane)) payable.add("aerobic");
  if (["zones","steps_zones"].includes(lane)) payable.add("zone_intensity");
  if (step_provider) payable.add("steps");
  if (sleep_provider) payable.add("sleep");
  return {
    week, version: "time-5", workout_providers: providers, pace_providers: pace, zone: input.timeZone, eligible: true, age, sex, lane, movement_ok: true, zones_ok: true,
    food_ok: false, step_provider, step_stream, sleep_provider, sleep_stream,
    step_wear: step_provider && !hasUnknownStepWear(rows) ? "full" : "unknown", timing_owner: null,
    setting: "default", history: {}, reserve: reservedLogs(rows, age, payable), ...legacyRiskAnchor(data, anchor, age, sex),
  };
}

export function currentStepCounts(input: YouInputs) {
  const wear = durations(input.evidence, input.asOf);
  return (input.evidence.daily ?? []).flatMap(r => {
    if (r.date !== input.asOf || r.key !== "steps" || r.timeSummary !== true || r.partial || r.off_body ||
      typeof r.source !== "string" || typeof r.timeCountAt !== "string" || !Number.isFinite(Date.parse(r.timeCountAt)) ||
      typeof r.steps !== "number" || !Number.isInteger(r.steps) || r.steps < 0 || r.steps > 65000) return [];
    const sample = stepWear(r, wear, false);
    const stream = [r.source, r.series_method, sample.instrument && r.device_id].filter(Boolean).join("|");
    return [{ stream, day: input.asOf, count: r.steps, at: new Date(r.timeCountAt).toISOString(), full: completeWear(sample.row) }];
  });
}

function measuredTotal(r: Observation, pin: PacedPin, stepsThrough: string, movement: Set<string>, wear: ReturnType<typeof durations>) {
  if (typeof r.date !== "string" || r.partial || r.off_body || r.nap || r.timeSummary !== true) return null;
  if (typeof r.source !== "string") return null;
  const sample = stepWear(r,wear,false);
  const stepStream = [r.source,r.series_method,sample.instrument && r.device_id].filter(Boolean).join("|");
  if (r.key === "steps" && stepStream === pin.step_stream && r.source === pin.step_provider && movement.has(r.date) && r.date <= stepsThrough &&
    typeof r.steps === "number") return { kind: "steps_day", dose: r.steps, full_wear: completeWear(sample.row) };
  if (r.key === "total-sleep-minutes" && physiologyStream(r.source, r.series_method, r.device_id) === pin.sleep_stream && typeof r.asleep_min === "number")
    return { kind: "sleep_duration", dose: r.asleep_min / 60 };
  return null;
}

/** Vault evidence remains payable until the week seals. Its measurement day is the kernel receipt day. */
export function dailyVaultFacts(input: YouInputs, pin: PacedPin, clock: Date, movement: Set<string>): Candidate<DailyAction>[] {
  if (!pin.zone || !input.timeObservedAt || !eligibleDay(input,input.asOf)) return [];
  const observed = new Date(input.timeObservedAt);
  if (observed > clock) return [];
  const settled = lastSettledStepDay(observed, input.timeZone);
  const wear = durations(input.evidence, input.asOf);
  const seen = new Map<string, Candidate<DailyAction> | null>();
  const metrics = [...input.evidence.daily ?? [], ...input.evidence.sleep_sessions ?? []];
  for (const r of metrics) {
    if (typeof r.date !== "string" || r.date < pin.week || r.date > offset(pin.week, 6) || !eligibleDay(input,r.date)) continue;
    const total = measuredTotal(r, pin, settled, movement, wear);
    if (!total || typeof r.timeSourceId !== "string") continue;
    const id = occurrenceId(total.kind, r.date);
    const action = { ...total, id, day: r.date, received: r.date, provider: r.source, proof: "device",
      main: total.kind === "sleep_duration", complete: true, original: true, eligible_on_day: true, identity_resolved: true };
    seen.set(id, seen.has(id) ? null : { action, observedAt: observed.toISOString(), sourceId: r.timeSourceId, sourceKind: "vault", revision: input.sourceRevision });
  }
  return [...seen.values()].filter(candidate => candidate !== null);
}

/** Frozen time-3 projection, also used to reconstruct pre-ledger history. */
export function legacyVaultFacts(input: YouInputs, pin: PacedPin, clock: Date, movement: Set<string>): Candidate<DailyAction>[] {
  const daily = dailyVaultFacts(input,pin,clock,movement);
  if (!pin.zone || !input.timeObservedAt || !eligibleDay(input,input.asOf)) return daily;
  const observed = new Date(input.timeObservedAt);
  if (observed > clock) return daily;
  const publishedDay = toLocalDayKey(observed,pin.zone);
  for (const row of input.evidence.workouts ?? []) {
    if (typeof row.date !== "string" || row.date < pin.week || row.date > offset(pin.week,6) || !movement.has(row.date)) continue;
    const candidate = wearableWorkout(row,row.date,observed.toISOString(),input.sourceRevision,publishedDay);
    if (candidate) daily.push(candidate);
  }
  return daily;
}
