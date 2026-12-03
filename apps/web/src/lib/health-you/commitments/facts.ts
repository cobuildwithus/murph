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

/** The age with one factor changed, or null where the model can't say. */
function ageWith(input: YouInputs, current: Score, swap: FactorSwap) {
  const target = targetHeadline(input.evidence, input.asOf, current.age, current.sex, swap);
  return target && !target.outside ? target.value : null;
}

/**
 * Weeks younger if the member keeps this step, from the same comparison Needs
 * work uses. A factor with no row yet is priced from `filled`: last week's
 * dose against this week's goal, each as if kept.
 */
function price(
  input: YouInputs,
  current: Score,
  key: string,
  change: (now: number) => number,
  filled?: { unit: string; from: number; to: number },
) {
  const row = current.rows[key];
  let before: number | null, after: number | null;
  if (row) {
    if (typeof row.value !== "number") return null;
    before = current.unrounded;
    after = ageWith(input, current, { key, value: change(row.value), unit: row.unit });
  } else {
    if (!filled) return null;
    before = ageWith(input, current, { key, value: filled.from, unit: filled.unit, fill: true });
    after = ageWith(input, current, { key, value: filled.to, unit: filled.unit, fill: true });
  }
  if (before === null || after === null) return null;
  const weeks = Math.round((before - after) * 52);
  return weeks >= 1 ? weeks : null;
}

const zoneUnit = "recorded moderate-equivalent min/day";

function weeksFor(input: YouInputs, current: Score | null, offer: Omit<Offer, "weeks">, facts: Facts) {
  if (!current) return null;
  const last = offer.last ?? 0,
    extra = offer.goal - last;
  const usual = (series: (number | null)[]) => median(series.slice(-15, -1).filter((v): v is number => v !== null));
  switch (offer.idea) {
    case "steps":
      // Five days at the new mark, the other two as usual.
      return price(input, current, "steps", (now) => now + (5 / 7) * ((offer.threshold ?? now) - usual(facts.steps)));
    case "zone2":
      return price(input, current, "zone_intensity", (now) => now + extra / 7,
        { unit: zoneUnit, from: last / 7, to: offer.goal / 7 });
    case "runs":
      // A run as half an hour of moderate effort.
      return price(input, current, "zone_intensity", (now) => now + (30 * extra) / 7,
        { unit: zoneUnit, from: (30 * last) / 7, to: (30 * offer.goal) / 7 });
    case "strength":
      return price(input, current, "lifting", () => offer.goal,
        { unit: "verified days/week", from: last, to: offer.goal });
    case "bedtime":
      // The minutes earlier on the nights kept, with the same wake time.
      return price(input, current, "sleep",
        (now) => now + ((usual(facts.bedtime) - (offer.threshold ?? 0)) / 60) * (extra / 7));
    case "sauna":
      return price(input, current, "sauna", () => offer.goal);
    default:
      return null;
  }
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
    runs: (workouts?.runs ?? []).filter((d) => d >= from && d <= asOf),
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
