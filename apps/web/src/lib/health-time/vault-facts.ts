import { toLocalDayKey } from "@murphai/contracts";
import { lastSettledStepDay } from "../settled-step-day";
import type { YouInputs } from "../health-you/evidence";
import { ageAt, legacyRiskAnchor, pauseReason, reservedLogs, snapshot, withDatedConditions } from "../health-you/engine";
import { offset, type MemberEvidence, type Observation, type Rows } from "../health-you/engine/model";
import { hasUnknownStepWear, knownSensors, physiologyStream, restrictions } from "../health-you/engine/observations";
import { completeWear, durations, stepWear } from "../health-you/engine/wear-days";
import { occurrenceId, type Candidate } from "./earning-week";
import { wearableWorkout } from "./workout-facts";
import type { Time3Pin } from "./types";

export function eligibleDay(input: YouInputs, day: string) {
  return day >= input.historyFrom && day <= input.asOf && !pauseReason(input.evidence, day, input.asOf);
}

function movementAllowed(input: YouInputs, day: string) {
  const { profile } = withDatedConditions(input.evidence, day);
  return !(input.timeRestrictionFrom && input.timeRestrictionFrom <= day) && !restrictions(profile).restricted;
}

/** Cache only the dated decisions needed by a later photo. Never run the scorer on that path. */
export function movementDays(input: YouInputs) {
  if (!eligibleDay(input, input.asOf)) return [];
  const dates = [];
  for (let day = input.historyFrom; day <= input.asOf; day = offset(day, 1)) {
    if (eligibleDay(input, day) && movementAllowed(input, day)) dates.push(day);
  }
  return dates;
}

function selectedStream(rows: Rows, kind: string) {
  const series = rows[kind]?.series;
  if (!series?.startsWith("[")) return null;
  const stream: unknown = JSON.parse(series);
  if (!Array.isArray(stream) || typeof stream[1] !== "string") return null;
  const provider = stream[1].split("|")[0];
  return knownSensors.includes(provider) ? stream[1] : null;
}

function movementLane(rows: Rows): Time3Pin["lane"] {
  if (rows.hip_minutes || rows.activity) return "full_day";
  if (rows.zone_intensity) return rows.steps ? "steps_zones" : "zones";
  return rows.steps ? "steps" : "sessions";
}

export function canPinWeek(input: YouInputs, week: string) {
  if (offset(week, -1) < (input.ageHistoryFrom ?? input.historyFrom) || !eligibleDay(input, week)) return false;
  const { age } = ageAt(input.evidence, week, input.asOf);
  return !input.evidence.profile.approximate_birth_date || (age >= 20.5 && age < 80.5);
}

function zoneClearance({ profile }: MemberEvidence) {
  return ["wheelchair", "adapted_mobility", "exercise_restriction", "pem", "rate_limiting_medication", "arrhythmia"]
    .every(k => profile[k] === false) && !restrictions(profile).pulse;
}

export function buildPin(input: YouInputs, week: string): Time3Pin | null {
  if (!canPinWeek(input, week)) return null;
  const anchor = offset(week, -1);
  const data = withDatedConditions(input.evidence, anchor);
  const { age } = ageAt(data, week, input.asOf);
  const sex = ["m","male"].includes(String(data.profile.sex).toLowerCase()) ? "1" : "2";
  const rows = snapshot(data, anchor, age, sex);
  const lane = movementLane(rows);
  const step_stream = selectedStream(rows, "steps");
  const sleep_stream = rows.sleep_regularity ? null : selectedStream(rows, "sleep");
  const step_provider = step_stream?.split("|")[0] ?? null;
  const sleep_provider = sleep_stream?.split("|")[0] ?? null;
  const movement_ok = movementAllowed(input, week);
  const zones_ok = movement_ok && zoneClearance(data);
  const payable = new Set<string>();
  if (movement_ok) payable.add("lifting");
  if (movement_ok && ["sessions","steps"].includes(lane)) payable.add("aerobic");
  if (zones_ok && ["zones","steps_zones"].includes(lane)) payable.add("zone_intensity");
  if (movement_ok && step_provider) payable.add("steps");
  if (sleep_provider && !rows.sleep_regularity) payable.add("sleep");
  return {
    week, version: "time-3", zone: input.timeZone, eligible: true, age, sex, lane, movement_ok,
    zones_ok,
    food_ok: false, step_provider, step_stream, sleep_provider, sleep_stream,
    step_wear: step_provider && !hasUnknownStepWear(rows) ? "full" : "unknown", timing_owner: null,
    setting: "default", history: {}, reserve: reservedLogs(rows, age, payable), ...legacyRiskAnchor(data, anchor, age, sex),
  };
}

function measuredTotal(r: Observation, pin: Time3Pin, stepsThrough: string, movement: Set<string>, wear: ReturnType<typeof durations>) {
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
export function vaultFacts(input: YouInputs, pin: Time3Pin, clock: Date, movement: Set<string>): Candidate[] {
  if (!pin.zone || !input.timeObservedAt || !eligibleDay(input,input.asOf)) return [];
  const observed = new Date(input.timeObservedAt);
  if (observed > clock) return [];
  const received = toLocalDayKey(observed, pin.zone);
  const settled = lastSettledStepDay(observed, input.timeZone);
  const wear = durations(input.evidence, input.asOf);
  const seen = new Map<string, Candidate | null>();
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
  const workouts = (input.evidence.workouts ?? []).flatMap(row => {
    if (typeof row.date !== "string" || row.date < pin.week || row.date > offset(pin.week, 6) || !movement.has(row.date)) return [];
    const candidate = wearableWorkout(row, row.date, observed.toISOString(), input.sourceRevision, received);
    return candidate ? [candidate] : [];
  });
  return [...seen.values()].filter(v => v !== null).concat(workouts);
}
