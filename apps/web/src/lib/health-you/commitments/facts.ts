import { toLocalDayKey } from "@murphai/contracts";
import { runTotals, type TimedRun } from "./runs";
import { score, targetHeadline } from "../engine";
import { number, offset, rowDay, type FactorSwap, type Observation } from "../engine/model";
import type { YouInputs } from "../evidence";
import { ideaKeys, median, stepUp, type Facts, type Offer, type Spec } from "./catalog";

/** Six months back: the baseline before a commitment and the weeks since. */
const DAYS = 182;

type Score = NonNullable<ReturnType<typeof score>>;

/**
 * One daily series from rows that may come from several devices: the device
 * with the most days wins, and fills only the days it measured.
 */
function series(rows: Observation[] | undefined, field: string, from: string, asOf: string) {
  const bySource = new Map<string, Map<string, number>>();
  for (const r of rows ?? []) {
    const date = rowDay(r),
      value = number(r[field]);
    if (!date || date < from || date > asOf || value === null || value < 0) continue;
    const source = String(r.source ?? r.provider ?? "");
    const days = bySource.get(source) ?? new Map<string, number>();
    days.set(date, value);
    bySource.set(source, days);
  }
  const ranked = [...bySource.values()].sort((a, b) => b.size - a.size);
  return Array.from({ length: DAYS }, (_, n) => {
    const date = offset(from, n);
    for (const days of ranked) if (days.has(date)) return days.get(date)!;
    return null;
  });
}

function dated<T>(rows: T[] | undefined, from: string, asOf: string, pick: (row: T) => [string, number] | null) {
  const days = new Map<string, number>();
  for (const row of rows ?? []) {
    const hit = pick(row);
    if (hit && hit[0] >= from && hit[0] <= asOf) days.set(hit[0], hit[1]);
  }
  return Array.from({ length: DAYS }, (_, n) => days.get(offset(from, n)) ?? null);
}

/** The age with one factor held at a kept dose, or null where the model can't say. */
function ageAt(input: YouInputs, current: Score, swap: FactorSwap) {
  const target = targetHeadline(input.evidence, input.asOf, current.age, current.sex, swap);
  return target && !target.outside ? target.value : null;
}

/**
 * Weeks younger moving one factor from one kept dose to another. Both ends are
 * priced the same way, so a slow-moving row's lag never counts as a gain.
 */
function weeksBetween(input: YouInputs, current: Score, swap: Omit<FactorSwap, "value">, from: number, to: number) {
  const before = ageAt(input, current, { ...swap, value: from }),
    after = ageAt(input, current, { ...swap, value: to });
  if (before === null || after === null) return null;
  const weeks = Math.round((before - after) * 52);
  return weeks >= 1 ? weeks : null;
}

/** Moves a row the age already counts. */
function moved(input: YouInputs, current: Score, key: string, change: (now: number) => number) {
  const row = current.rows[key];
  return row && typeof row.value === "number"
    ? weeksBetween(input, current, { key, unit: row.unit }, row.value, change(row.value))
    : null;
}

const zoneUnit = "recorded moderate-equivalent min/day";

/**
 * Cardio minutes a week from last week's to this week's goal, priced through
 * the row the age counts that cardio in now. With none, a filled zone row.
 */
function cardio(input: YouInputs, current: Score, last: number, goal: number, stepBased: boolean) {
  const { rows } = current,
    extra = goal - last;
  // With steps, the age counts runs only in the day's steps, scored as a median a
  // weekly run doesn't move, and nets them out of zone minutes.
  if (stepBased && rows.steps) return null;
  if (rows.zone_intensity) return moved(input, current, "zone_intensity", (now) => now + extra / 7);
  if (rows.aerobic) return moved(input, current, "aerobic", (now) => now + extra);
  if (rows.activity || rows.hip_minutes) return null;
  return weeksBetween(input, current, { key: "zone_intensity", unit: zoneUnit, fill: true }, last / 7, goal / 7);
}

function weeksFor(input: YouInputs, current: Score | null, offer: Omit<Offer, "weeks">, facts: Facts) {
  if (!current) return null;
  const last = offer.last ?? 0,
    extra = offer.goal - last;
  const usual = (series: (number | null)[]) => median(series.slice(-15, -1).filter((v): v is number => v !== null));
  switch (offer.idea) {
    case "steps":
      // Five days at the new mark, the other two as usual.
      return moved(input, current, "steps", (now) => now + (5 / 7) * ((offer.threshold ?? now) - usual(facts.steps)));
    case "zone2":
      return cardio(input, current, last, offer.goal, false);
    case "runs":
      // A run as half an hour of moderate effort.
      return cardio(input, current, 30 * last, 30 * offer.goal, true);
    case "strength":
      return current.rows.lifting
        ? moved(input, current, "lifting", () => offer.goal)
        : weeksBetween(input, current, { key: "lifting", unit: "verified days/week", fill: true }, last, offer.goal);
    case "bedtime":
      // The minutes earlier on the nights kept, with the same wake time.
      return moved(input, current, "sleep",
        (now) => now + ((usual(facts.bedtime) - (offer.threshold ?? 0)) / 60) * (extra / 7));
    case "sauna":
      return moved(input, current, "sauna", () => offer.goal);
    default:
      return null;
  }
}

function watchRuns(input: YouInputs, from: string, asOf: string) {
  const inWindow = (day: string) => day >= from && day <= asOf;
  const timed = (input.typedWorkouts ?? []).flatMap((r): (TimedRun & { sourceDay: string })[] => {
    if (r.kind !== "running") return [];
    const start = Date.parse(r.start), end = Date.parse(r.end), day = toLocalDayKey(start, input.timeZone);
    const sourceDay = r.sourceDay ?? r.start.slice(0, 10);
    if (start >= end || !(inWindow(day) || inWindow(sourceDay))) return [];
    return [{ day, sourceDay, interval: [start, end], meters: r.distance_m && r.distance_m > 0 ? r.distance_m : null }];
  });
  const runs = runTotals((input.workouts?.runs ?? []).filter(inWindow), timed);
  runs.runs = runs.runs.filter(inWindow);
  runs.timedRuns = runs.timedRuns.filter(run => inWindow(run.day));
  for (const day of Object.keys(runs.runMeters)) if (!inWindow(day)) delete runs.runMeters[day];
  for (const { date, km } of input.runDistances ?? []) {
    if (inWindow(date) && km > 0 && runs.runs.includes(date)) runs.runMeters[date] ??= km * 1000;
  }
  return runs;
}

/** The daily numbers weekly goals count from, and each idea's step up for this week. */
export function commitmentFacts(input: YouInputs, current: Score | null): Facts {
  const { asOf, evidence } = input;
  const from = offset(asOf, -(DAYS - 1));
  const workouts = input.workouts;
  const facts: Facts = {
    asOf,
    from,
    steps: series(evidence.daily?.filter((r) => "steps" in r), "steps", from, asOf),
    rhr: series(evidence.daily?.filter((r) => "rhr" in r), "rhr", from, asOf),
    hrv: series(evidence.daily?.filter((r) => "rmssd" in r), "rmssd", from, asOf),
    sleep: series(evidence.sleep_sessions?.filter((r) => r.type === "main"), "asleep_min", from, asOf),
    zone2: dated(workouts?.zone2, from, asOf, (r) => [r.date, r.minutes]),
    // Minutes after noon, so a later night is always a larger number.
    bedtime: dated(input.bedtimes, from, asOf, (r) => [r.date, (r.minute + 720) % 1440]),
    ...watchRuns(input, from, asOf),
    lifts: (workouts?.lifts ?? input.lifts ?? []).filter((d) => d >= from && d <= asOf),
    workouts: !!workouts?.recent,
    offers: [],
  };
  facts.offers = ideaKeys.flatMap((key) => {
    const offer = stepUp(key, facts);
    return offer ? [{ ...offer, weeks: weeksFor(input, current, offer, facts) }] : [];
  });
  return facts;
}

export type { Facts, Spec };
