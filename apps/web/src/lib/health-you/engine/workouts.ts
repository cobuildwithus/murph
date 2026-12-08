import { liftingFactor } from "./lifting";
import { isStrengthSession } from "@murphai/contracts";
import {
  between,
  device,
  distance,
  eligible,
  interp,
  lookup,
  model,
  native,
  number,
  offset,
  rowDay,
  sumYears,
  validSessionMinutes,
  type Contribution,
  swappedNumber,
  type FactorSwap,
  type MemberEvidence,
  type Observation,
  type Rows,
  type Sex,
} from "./model";
import { factor, releasedGroups, updateLevel, visibleRevisions } from "./daily";
import { restrictions } from "./observations";

const config = model.daily;
const sauna = model.catalog.sauna;
export function saunaPopulation(age: number, sex: Sex) {
  const [lo, hi] = sauna.age_range;
  return sex === "1" && between(age, lo, hi);
}
function saunaLog(value: number) {
  const rows = sauna.curve.rows;
  return interp(value, rows.map(r => r.value), rows.map(r => Math.log(r.ratio)));
}
function sessionDose(r: Observation, age: number, sex: Sex, core: Rows): [string, number] | null {
  if (typeof r.type !== "string" || r.pain_or_stop) return null;
  const kind = r.type.trim().toLowerCase().replaceAll("-", "_");
  const minutes = number(r.minutes);
  if (!validSessionMinutes(minutes)) return null;
  if (isStrengthSession(kind)) return ["lifting", 1];
  if (kind === "sauna") return r.traditional_sauna === true && saunaPopulation(age, sex) ? ["sauna", 1] : null;
  if (core.hip_minutes || core.activity || (core.steps && !config.nonstep.includes(kind))) return null;
  const mod = number(r.moderate_min),
    vig = number(r.vigorous_min);
  if (r.intensity_verified === true && between(mod, 0, minutes) && between(vig, 0, minutes - mod))
    return ["aerobic", mod + 2 * vig];
  const proxy = lookup(config.workout_proxy, kind);
  return proxy === undefined ? null : ["aerobic", minutes * proxy];
}
export function sessionFactor(key: string, measured: number, age: number, sex: Sex, mult: number, swap?: FactorSwap) {
  if (key === "lifting") return liftingFactor(measured, "days/week", age, sex, mult, swap);
  const value = swappedNumber(swap, key, measured);
  if (key === "aerobic")
    return factor(
      key,
      value,
      "estimated moderate-equivalent min/week",
      150,
      mult *
        config.workout_quality *
        interp(
          value,
          config.aerobic_minutes,
          config.aerobic_hr.map((x) => Math.log(x)),
        ),
      config.workout_quality,
    );
  return factor(
    key,
    value,
    "days/week",
    2,
    mult * sauna.shrinkage * saunaLog(value),
    sauna.shrinkage,
    undefined,
    sauna.source,
  );
}
function workoutDoses(data: MemberEvidence, at: string, age: number, sex: Sex, core: Rows) {
  const streams = new Map<string, Map<string, number>>();
  const groups = releasedGroups(data.workouts ?? [], at, (row) => {
    const id = row.id === "" || row.id == null ? row.start : row.id;
    return (typeof id === "string" && id !== "") || Number.isInteger(id)
      ? ["identified", String(row.source || row.provider || ""), String(id)]
      : ["anonymous", row];
  });
  for (const group of groups) {
    if (!group.every((r) => eligible(r, at) && !r.partial && !r.off_body)) continue;
    const row = group[0],
      dose = sessionDose(row, age, sex, core);
    if (!dose || !group.slice(1).every((r) => {
      const other = sessionDose(r, age, sex, core);
      return other?.[0] === dose[0] && other[1] === dose[1];
    })) continue;
    const [key, v] = dose;
    const days = streams.get(key) ?? new Map();
    days.set(rowDay(row), Math.max(v, days.get(rowDay(row)) ?? 0));
    streams.set(key, days);
  }
  return streams;
}
// A repeated four-week dose pattern provides no new directional weekly evidence.
function repeatedAerobicDose(days: Map<string, number>, at: string) {
  for (let lag = 0; lag < 28; lag++) {
    if (days.get(offset(at, -lag)) !== days.get(offset(at, -lag - 28))) return false;
  }
  return true;
}
/**
 * The first day worth replaying. Nothing before a four-week gap can count afterwards. Lifting reads the last
 * 28 days, so it skips only a gap that ended before them.
 */
function replayFrom(dates: string[], at: string, lifting: boolean) {
  let first = offset(dates[0], 27);
  for (let i = 1; i < dates.length; i++)
    if (distance(dates[i], dates[i - 1]) >= 28 && (!lifting || distance(at, dates[i]) >= 27)) first = dates[i];
  return first;
}
/** Four weeks of sessions count once they hold enough dates over a long enough span and are still current. */
function windowCounts(dates: string[], left: number, right: number, date: string) {
  return (
    right - left >= config.workout_min_dates &&
    distance(dates[right - 1], dates[left]) >= config.workout_span &&
    distance(date, dates[right - 1]) <= 7
  );
}
/** The later day wins a tie. */
function moreProtective(best: Contribution | null, row: Contribution) {
  return !best || row.years <= best.years ? row : best;
}
function sessionRow(key: string, days: Map<string, number>, at: string, age: number, sex: Sex, mult: number,
  swap?: FactorSwap): Contribution | null {
  const dates = [...days.keys()].sort();
  const lifting = key === "lifting";
  if (!lifting && distance(at, dates.at(-1)!) > 7) return null;
  let left = 0,
    right = 0,
    start = "",
    level: number | null = null,
    rec: Contribution | null = null,
    best: Contribution | null = null;
  for (let date = replayFrom(dates, at, lifting); date <= at; date = offset(date, 1)) {
    while (right < dates.length && dates[right] <= date) right++;
    while (left < right && distance(date, dates[left]) >= 28) left++;
    if (!windowCounts(dates, left, right, date)) {
      level = null;
      continue;
    }
    const sum = sumYears(dates.slice(left, right).map((d) => days.get(d)!));
    rec = sessionFactor(key, sum / config.workout_weeks, age, sex, mult, swap);
    if (!rec) return null;
    if (level === null) start = date;
    // Lifting is a category, so it takes the best four-week frequency of the last 28 days as it stands.
    // A slowed level would give an added session less credit than a gap that restarts the level.
    level = lifting ? rec.years : updateLevel(level, rec.years);
    if (lifting && distance(at, date) < 28) best = moreProtective(best, rec);
  }
  if (lifting) {
    rec = best;
    level = best?.years ?? null;
  }
  return rec && level !== null
    ? { ...rec, years: level, level, confidence: 1, series: JSON.stringify([key, start]) }
    : null;
}
export function workoutFactors(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  core: Rows,
  mult: number,
  swap?: FactorSwap,
) {
  const result: Rows = {};
  if (restrictions(data.profile).restricted) return result;
  for (const [key, days] of workoutDoses(data, at, age, sex, core)) {
    const row = sessionRow(key, days, at, age, sex, mult, swap);
    if (!row) continue;
    result[key] = row;
    if (key === "aerobic" && repeatedAerobicDose(days, at)) row.session_pace = 0;
  }
  return result;
}
function habitFactor(
  key: string,
  values: number[],
  data: MemberEvidence,
  age: number,
  sex: Sex,
  core: Rows,
  mult: number,
  legacy: boolean,
  swap?: FactorSwap,
): [string, Contribution] | null {
  const restricted = restrictions(data.profile).restricted,
    q = config.habit_quality;
  const sum = values.reduce((a, b) => a + b, 0);
  if (
    key === "step_goal" &&
    !restricted &&
    !["steps", "activity", "hip_minutes", "aerobic", "zone_intensity"].some((k) => core[k])
  ) {
    const rec = device("steps", swappedNumber(swap, "steps", sum / config.habit_days), age, sex, legacy);
    if (rec)
      return [
        "steps",
        {
          ...rec,
          years: Math.min(0, rec.years) * q,
          quality: rec.quality * q,
          reference: "verified monthly lower bound",
        },
      ];
  }
  if (key === "no_alcohol" && !core.alcohol && values.length === config.habit_days && values.every(Boolean)) {
    const rec = native("alcohol", 0, age, sex, q);
    if (rec) return ["alcohol", { ...rec, reference: "verified alcohol-free dates" }];
  }
  const measured = sum / 4;
  if (key === "strength_training" && !restricted) {
    if (!measured && values.length < model.catalog.lifting.peer_comparison.complete_negative_days) return null;
    const row = liftingFactor(measured, "verified days/week", age, sex, mult, swap);
    return row && ["lifting", row];
  }
  const v = swappedNumber(swap, key, measured);
  if (key === "sauna" && !core.sauna && !restricted && saunaPopulation(age, sex))
    return [
      "sauna",
      factor(
        key,
        v,
        "verified days/week",
        2,
        mult * q * sauna.shrinkage * saunaLog(v),
        q * sauna.shrinkage,
        undefined,
        sauna.source,
      ),
    ];
  return null;
}
function verifiedHabitDays(data: MemberEvidence, at: string, strengthOnly: boolean) {
  const streams = new Map<string, Map<string, Set<number>>>();
  const records = data.habits?.filter(row => (row.type === "strength_training") === strengthOnly) ?? [];
  for (const r of visibleRevisions(records, at, (r) => r.type)) {
    if (!["wearable", "photo"].includes(String(r.verified_by)) || typeof r.done !== "boolean") continue;
    const key = String(r.type);
    if (
      !["step_goal", "strength_training", "no_alcohol", "sauna"].includes(key) ||
      (key === "sauna" && r.traditional_sauna !== true)
    )
      continue;
    const v = key === "step_goal" ? number(r.goal_steps) : 1;
    if (v === null || (key === "step_goal" && !between(v, 500, 40000))) continue;
    const dates = streams.get(key) ?? new Map<string, Set<number>>();
    const values = dates.get(rowDay(r)) ?? new Set<number>();
    dates.set(rowDay(r), values.add(r.done ? v : 0));
    streams.set(key, dates);
  }
  return streams;
}
/**
 * The same rule as logged sessions: the best of the last 28 days, each weighted by how many of its own 28
 * dates are known.
 */
function bestStrengthDay(dates: string[], at: string, score: (known: string[]) => Contribution | undefined) {
  let best: { years: number; row: Contribution; weight: number } | null = null;
  for (let lag = 0; lag < config.habit_days; lag++) {
    const day = offset(at, -lag);
    const known = dates.filter((d) => d <= day && distance(day, d) < config.habit_days);
    if (known.length < config.habit_min_days) continue;
    const row = score(known);
    if (!row) continue;
    // No lifting is a claim about today's 28 dates. Credit may come from any of the last 28 days.
    const today = lag === 0 && known.length >= model.catalog.lifting.peer_comparison.complete_negative_days;
    if (row.lifting_category === "never" && !today) continue;
    const weight = known.length / config.habit_days;
    if (!best || row.years * weight < best.years) best = { years: row.years * weight, row, weight };
  }
  return best;
}
export function verifiedHabits(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  core: Rows,
  mult: number,
  options: { legacy?: boolean; strengthOnly?: boolean; swap?: FactorSwap } = {},
) {
  const result: Rows = {};
  const streams = verifiedHabitDays(data, at, options.strengthOnly === true);
  for (const [key, stream] of streams) {
    const dates = [...stream.keys()].filter((d) => stream.get(d)!.size === 1).sort();
    if (!dates.length || distance(at, dates.at(-1)!) > 3) continue;
    const score = (known: string[]) =>
      habitFactor(key, known.map((d) => [...stream.get(d)!][0]), data, age, sex, core, mult, options.legacy === true,
        options.swap);
    let last = "",
      start = "",
      level: number | null = null,
      rec: [string, Contribution] | null = null;
    let left = 0;
    for (const [i, date] of dates.entries()) {
      while (distance(date, dates[left]) >= config.habit_days) left++;
      if (distance(date, dates[0]) < config.habit_days - 1 || i - left + 1 < config.habit_min_days) continue;
      rec = score(dates.slice(left, i + 1));
      if (!rec) {
        level = null;
        continue;
      }
      if (level === null || distance(date, last) > 3) {
        level = null;
        start = date;
      }
      level = updateLevel(level, rec[1].years);
      last = date;
    }
    const n = dates.filter((d) => distance(at, d) < config.habit_days).length;
    if (
      !rec ||
      level === null ||
      n < config.habit_min_days ||
      (key === "no_alcohol" && n !== config.habit_days)
    )
      continue;
    const name = rec[0];
    let row = rec[1],
      confidence = n / config.habit_days;
    if (key === "strength_training") {
      const best = bestStrengthDay(dates, at, (known) => score(known)?.[1]);
      if (!best) continue;
      ({ row, weight: confidence } = best);
      level = row.years;
    }
    result[name] = {
      ...row,
      years: level * confidence,
      level,
      confidence,
      quality: row.quality * confidence,
      series: JSON.stringify(["habit", key, start]),
    };
  }
  return result;
}
