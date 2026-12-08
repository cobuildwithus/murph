import { barAgrees, factorList, factorScale, severityAgrees, type FactorScale, type LabLimits, type Priced } from "./factor-targets";
import { habitSpec, type Habit } from "./engine/habit-catalog";
import { lifestyleDetail, isLifestyleFactor, sumYears } from "./lifestyle";
import { offerings } from "./offerings";
import { youLabel } from "./labels";
import { markerCopy } from "./marker-copy";
import { dailyQuestions } from "./questions";
import type { Bundle, Factor, Person, YouView } from "./contract";
import { bpValue, recentSleepNights } from "./engine/observations";
import { finishFactors } from "./engine/report";
import { commitmentFacts } from "./commitments/facts";
import { ageAt, MODEL_VERSION, pauseReason, score, snapshot, targetHeadline, type DateReadings } from "./engine";
import { derivedFrom, unpricedLabs } from "./engine/clinical-markers";
import { WEARABLE_FRESH_DAYS } from "./engine/daily";
import { ambiguousBirthYear, eligible, fields, lookup, model, number, offset, rowDay, YEAR, type Contribution, type MemberEvidence, type Observation, type RowRange } from "./engine/model";
import { labFlag, type LabBounds, type MarkerInput, type SavedChoice, type YouInputs } from "./evidence";
import { normalizeUnit } from "@murphai/health-metrics";

const keys: Record<string, string> = {
  onset_sd: "bedtime",
  meal_fibre: "mealFibre",
  meal_density: "mealFibreDensity",
  alcohol_peak: "mostDrinks",
  caffeine_timing: "caffeineTiming",
  alcohol_timing: "alcoholTiming",
  food_pattern: "foodPattern",
  ldl: "cholesterol",
  lpa_molar: "lpa",
  omega_3_index: "omega3Index",
  lean_change: "leanMassChange",
  whtr: "waistToHeight",
  weight_loss: "weightLoss",
  fasting_glucose: "fastingGlucose",
  homa_ir: "insulinResistance",
  sleep: "sleepTime",
  pulse: "restingHeartRate",
  activity: "activeMinutes",
  hip_minutes: "activeMinutes",
  vo2_peak: "cardioFitness",
  vo2: "cardioFitness",
  sbp: "bloodPressure",
  floor_rise: "sitRise",
  lifting: "lifts",
  sleep_regularity: "bedtime",
  non_hdl: "cholesterol",
  ldl_c: "cholesterol",
  a1c: "bloodSugar",
  crp: "inflammation",
};
export function publicFactorKey(modelKey: string) {
  return keys[modelKey] ?? modelKey;
}
const bloodKeys = new Set([
  "lpa",
  "ldl_c",
  "ldl",
  "lpa_molar",
  "apob",
  "egfr",
  "fasting_glucose",
  "homa_ir",
  "triglycerides",
  "iron",
  "ferritin",
  "folate",
  "b12",
  "omega_3_index",
]);
const food = new Set([
  "coffee_cups",
  "tea_cups",
  "olive_oil",
  ...model.overlap.absolute_log_caps.food.factors,
  "alcohol",
  "meal_fibre",
  "meal_density",
  "alcohol_peak",
  "caffeine_timing",
  "alcohol_timing",
  "food_pattern",
]);
const fitness = new Set([
  "grip",
  "balance",
  "knee",
  "floor_rise",
  "gait",
  "gait_speed",
  "vo2",
  "vo2_peak",
  "fev1",
]);
const activities = new Set([
  "zone_intensity",
  "cycle_commute",
  "usual_pace",
  "steps",
  "hip_minutes",
  "activity",
  "aerobic",
  "running",
  "lifting",
  "vilpa",
  "sedentary",
]);
// Model adjustments, not something a member has or does: the comparison with people who had
// similar tests and the display-range limit. They still count in the age but get no row.
const adjustments = new Set(["panel_reference", "display_limit"]);
// Survey medians describe cohorts. Only publish goals with a member-facing interpretation.
const aims: Record<string, string> = {
  sleep: "Aim for 7h to 9h a night",
  steps: "Aim for 8,000+ steps a day",
  aerobic: "Aim for 150 active minutes a week",
  activity: "Aim for 150 active minutes a week",
  hip_minutes: "Aim for 150 active minutes a week",
  lifting: "Aim for strength training on 2 days a week",
  fasting_glucose: "Aim under 100 mg/dL",
};
const actions: Record<string, string> = {
  ldl: "Try replacing butter with olive oil when cooking.",
  ldl_c: "Try replacing butter with olive oil when cooking.",
  steps: "Add a short walk to a part of your day when you usually sit.",
  sleep: "Set aside enough time for sleep at a regular bedtime.",
  onset_sd: "Try going to bed around the same time each night.",
  meal_fibre: "Add beans, whole grains or fruit to a meal.",
};
const units: Record<string, string> = {
  "K6 points": "points",
  "correct/3": "of 3 words",
  "1–5": "out of 5",
  "1–4": "out of 4",
  "whole cups/day": "cups a day",
  "cups/day": "cups a day",
  "events/hour": "times an hour",
  "yes=1": "",
  category: "",
  "decimal acuity": "",
  Agatston: "points",
  "recorded moderate-equivalent min/day": "active min a day",
  "steps/day": "steps a day",
  "moderate-equivalent min/week": "active min a week",
  "estimated moderate-equivalent min/week": "active min a week",
  "US drinks/sitting": "standard drinks",
  "g/1,000 logged kcal": "g per 1,000 logged calories",
  "hours before main sleep": "hours before sleep",
  "h SD": "min of variation",
  "ms RMSSD": "ms",
  "bpm asleep": "bpm",
  "g/day": "g a day",
  "mean g ethanol/day": "g of alcohol a day",
  "mL/day": "mL a day",
  "days/week": "days a week",
  "verified days/week": "days a week",
  "sessions/week": "sessions a week",
  "partial pattern /100": "out of 100",
  "kg, mean hand maximum": "kg",
  "sitting-rising test points (0–10)": "out of 10",
  "10 s test result": "",
  "ordinal 1–5": "out of 5",
  "SRI points": "points",
  "HEI-2015 cohort quintile": "out of 5",
  "local clock category": "",
  "habitual weightlifting frequency category": "",
  "waking h/day": "hours a day",
  "min/day in vigorous lifestyle bouts lasting ≤2 min": "min a day",
  "% RBC EPA+DHA": "%",
  "kg/m2": "kg/m²",
  "mL/min/1.73m2": "mL/min/1.73 m²",
  "ug/dL": "µg/dL",
  "mcg/dL": "µg/dL",
  "mcg/L": "µg/L",
  "umol/L": "µmol/L",
  "mL/min/1.73m^2": "mL/min/1.73 m²",
  "10^3/uL": "thousand/µL",
  "10^6/uL": "million/µL",
  "Thousand/uL": "thousand/µL",
  "percent": "%",
};
function displayUnit(unit: string) {
  return lookup(units, unit) ?? unit;
}
const fmt = (v: number, decimals = 1) => v.toLocaleString("en-US", { maximumFractionDigits: decimals });
/** A number on a bar is read small, so thousands are cut to one decimal: "6.9k", "10.5k", "11k". */
function short(v: number, decimals = 1) {
  const whole = fmt(v, decimals);
  return Math.abs(Number(whole.replaceAll(",", ""))) < 1000 ? whole : fmt(v / 1000) + "k";
}
/** A lab's limit, written as the row writes its value and whole from 100 like other bar labels: "0.7", "30", "100". */
const limitText = (v: number, decimals = 1) => short(Math.round(v * 10) >= 1000 ? Math.round(v) : v, decimals);
type Write = (v: number, decimals?: number) => string;
/** How many decimals a row writes a value with. */
type Places = (v: number) => number;
const onePlace: Places = () => 1;
/**
 * A lab result is written as precisely as its lab printed it, up to two decimals, and whole from 100. A value
 * converted from other units, or worked out from other results, keeps a row's one decimal. Never fewer than one,
 * so a limit such as 3.8 beside a whole 5 keeps its decimal.
 */
const placesFor = (lab: Pick<MarkerInput, "decimals"> | null | undefined): Places =>
  lab ? (v) => Math.abs(v) >= 100 ? 0 : Math.max(lab.decimals ?? 1, 1) : onePlace;
/** A row's writers for its value, its bar, its labels and, with `finer`, more decimals than it writes. */
function writers(places: Places) {
  const at = (write: (v: number, decimals: number) => string): Write => (v, decimals = places(v)) => write(v, decimals);
  return { whole: at(fmt), short: at(short), limit: at(limitText), finer: (more: number) => at((v, decimals) => fmt(v, decimals + more)) };
}
const shownComparator = { "<": "<", "<=": "≤", ">": ">", ">=": "≥" } as const;
/** A lab result's value as every screen writes it: "0.85", "250", "<0.2". */
function labValueText(lab: MarkerInput) {
  return (lab.comparator ? shownComparator[lab.comparator] : "") + writers(placesFor(lab)).whole(lab.value);
}
/** Two values that still read alike with this many more decimals are one place on any bar. */
const FINEST = 3;
function signed(v: number) {
  return (v < 0 ? "−" : "+") + Math.abs(v).toFixed(1);
}
function factorFor(k: string, r: Contribution, tenths: number, input: YouInputs, age: number, results: LabResult[],
  write: Write): Omit<Factor, "featured"> {
  // The row opens the one result its readings are listed under, or the result of its own draws.
  const marker = results.find((result) => result.reads === k) ?? results.find((result) => result.group.some((m) => m.modelKey === k));
  const key = publicFactorKey(k);
  const label = youLabel(k)!;
  const group = factorGroup(k);
  const { value, unit } = displayValue(k, r, input.answers?.get(k), write);
  const rank = factorRank(k, r, input, age);
  const targetText = lookup(aims, k);
  return {
    key,
    label,
    icon: key,
    group,
    value,
    unit,
    years: tenths / 10,
    yearsText: signed(tenths / 10),
    whatItIs: r.what_it_is ?? lookup(model.display, k)?.what_it_is,
    whatLowersIt: lookup(actions, k),
    rank,
    target: targetText ? { text: targetText } : null,
    state: "counted",
    grade: r.grade === "A" || r.grade === "B" || r.grade === "C" ? r.grade : null,
    detail: marker
      ? "marker"
      : k === "sbp"
        ? "bloodPressure"
        : group === "activity"
          ? "fitness"
          : group === "sleep" || group === "fitness" || group === "blood" || group === "food"
            ? group
            : "none",
    markerKey: marker?.key,
  };
}
function weekStart(date: string) {
  return offset(date, -((new Date(date).getUTCDay() + 6) % 7));
}
function markerText(last: MarkerInput) {
  const copy = markerCopy(last.key);
  if (copy) return copy;
  const whatItIs = lookup(model.display, last.modelKey)?.what_it_is;
  return whatItIs ? { whatItIs } : {};
}
/**
 * One day's copies of a reading, as one: none when the values differ. Each
 * copy comes with the verdict `labVerdict` gave it, so copies read on Murph's
 * own range agree. Copies that say nothing defer to those that do. One flag
 * stands when every copy that flags agrees and none marked abnormal says
 * normal; one range stands when every copy with a range has the same one, and
 * is Murph's when a copy says so. Otherwise neither. Murph's typical range,
 * and the flag it gives, stand in only when every copy carries the same one:
 * none came with a range of its lab's own or a flag against it.
 */
function sameDay(matches: MarkerInput[]): MarkerInput | null {
  const [first] = matches;
  if (!matches.every((r) => r.value === first.value && r.unit === first.unit && r.comparator === first.comparator)) return null;
  const flags = new Set(matches.flatMap((r) => (r.flag ? [r.flag] : [])));
  const abnormal = matches.some((r) => r.abnormal);
  const [flag = null] = flags.size === 1 && !(abnormal && flags.has("normal")) ? flags : [];
  const ranged = matches.filter((r) => r.range);
  const same = (a: LabBounds, b: LabBounds) => a.low === b.low && a.high === b.high && !a.exclusive === !b.exclusive;
  const range = ranged.every((r) => same(r.range!, ranged[0].range!)) ? ranged[0]?.range : undefined;
  const { typical } = first;
  if (typical && matches.every((r) => r.typical && same(r.typical, typical)))
    return { ...first, flag: labFlag(first.value, null, typical, first.comparator), range: typical, rangeSource: "murph", ...(abnormal && { abnormal: true as const }) };
  const rangeSource = range && ranged.find((r) => r.rangeSource)?.rangeSource;
  return { ...first, flag, range, rangeSource, ...(abnormal && { abnormal: true as const }) };
}
/**
 * Murph's own range, the lab's, or Murph's typical one where the lab printed none, only
 * when the reading's flag agrees with where it sits on it: an unrated result,
 * or one the lab flagged against its own range, draws no "In range" band to
 * contradict it. Both a marker's detail and a row's bar read it.
 */
function labLimits(last: MarkerInput): LabLimits | null {
  const { low, high, exclusive } = last.range ?? {};
  if (!last.flag || labFlag(last.value, null, last.range) !== last.flag) return null;
  if (low === undefined && high === undefined) return null;
  // A value on a limit its lab leaves out ("<5.7" for 5.7) is flagged, but a band would draw it on its green edge.
  if (exclusive && (last.value === low || last.value === high)) return null;
  return { low: low ?? null, high: high ?? null };
}
function labRange(last: MarkerInput) {
  const limits = labLimits(last);
  return limits && { ...limits, unit: displayUnit(last.unit), ...(last.rangeSource && { source: last.rangeSource }) };
}
/** A row that reads only some draws of its analyte opens a result of those alone, which the list leaves out. */
const ownResults: Record<string, string> = { fasting_glucose: "fasting-glucose" };
/**
 * The member's lab results of the last year, one for each analyte whatever catalog key or alias each report gave
 * it, and keyed by its newest draw's. A day's reading is its latest draw under any of those keys; a day whose copies
 * of it disagree says nothing, so the latest day that tells one value stands. A fasting glucose row's result holds
 * the fasting draws alone, under its own key, and is not listed.
 */
function labResults(input: YouInputs) {
  const reading = (day: MarkerInput[]) => {
    const latest = day.map((r) => r.collected ?? "").sort().at(-1);
    return sameDay(day.filter((r) => (r.collected ?? "") === latest));
  };
  const groups = new Map<string, { reads?: string; group: MarkerInput[] }>();
  const add = (id: string, row: MarkerInput, reads?: string) =>
    groups.set(id, { reads, group: [...(groups.get(id)?.group ?? []), row] });
  for (const row of input.markers)
    if (row.date <= input.asOf && row.date >= offset(input.asOf, -364)) {
      add(row.analyte, row);
      const own = row.modelKey !== row.analyte && row.modelKey && lookup(ownResults, row.modelKey);
      if (own) add(own, row, row.modelKey);
    }
  return [...groups].flatMap(([id, { reads, group }]) => {
    const dates = [...new Set(group.map((r) => r.date))].sort();
    const daily = dates.map((date) => reading(group.filter((r) => r.date === date)));
    const last = daily.filter((r): r is MarkerInput => r !== null).at(-1);
    if (!last) return [];
    return [{ key: reads ? id : last.key, reads, last: reads ? { ...last, label: youLabel(reads) ?? last.label } : last, daily, group }];
  }).sort((a, b) => a.key.localeCompare(b.key));
}
type LabResult = ReturnType<typeof labResults>[number];
/** A value the row opening a result worked out from newer results is that result's newest reading too. */
function newestReading(input: YouInputs, current: Score | null, { reads, last, group }: LabResult) {
  const k = reads ? undefined : Object.keys(workedFrom).find((m) => current?.rows[m] && group.some((r) => r.modelKey === m));
  const worked = k ? labReading(k, current!.rows[k], input, input.asOf, current!.workedOut.includes(k)) : null;
  return worked?.workedOut && worked.date >= last.date ? worked : last;
}
function resultSummary(key: string, last: MarkerInput) {
  return {
    key,
    label: last.label,
    value: last.value,
    unit: displayUnit(last.unit),
    flag: last.flag,
    valueText: labValueText(last),
    ...(last.comparator && { comparator: last.comparator }),
    ...(last.workedOut && { workedOut: true as const }),
  };
}
function bloodViews(input: YouInputs, current: Score | null, factors: Factor[], notCounted: YouView["notCounted"]) {
  const markers: Bundle["markers"] = {};
  const all = new Map<string, Bundle["blood"]["all"]["systems"][number]["markers"]>();
  const unchanged: Bundle["blood"]["unchanged"] = [],
    worthALook: typeof unchanged = [];
  let latest: string | undefined,
    inRange = 0;
  for (const result of labResults(input)) {
    const { key, reads, daily } = result;
    const f = factors.find((r) => r.markerKey === key);
    if (reads && !f) continue;
    const last = f ? newestReading(input, current, result) : result.last;
    const summary = resultSummary(key, last);
    if (!reads) {
      latest = !latest || latest < last.date ? last.date : latest;
      if (last.flag === "normal") inRange++;
      const system = all.get(last.system) ?? [];
      system.push(summary);
      all.set(last.system, system);
      if (last.flag === "high" || last.flag === "low") worthALook.push(summary);
      if (!f?.years) unchanged.push(summary);
    }
    markers[key] = {
      ...summary,
      labRange: labRange(last),
      years: f?.years || null,
      target: f?.target,
      history: [...daily.flatMap((r) => (r?.unit === last.unit && r.date < last.date ? [{ date: r.date, value: r.value }] : [])),
        { date: last.date, value: last.value }],
      ...markerText(last),
    };
  }
  const bloodFactors = factors.filter((f) => f.group === "blood" && f.key !== "bloodPressure");
  return {
    markers,
    blood: {
      latest,
      years: sumYears(bloodFactors),
      factors: bloodFactors,
      notCounted: notCounted.filter((n) => n.action === "bloodWork").map(n => ({ ...n, primary: true })),
      unchanged,
      worthALook,
      all: {
        inRange,
        total: [...all.values()].flat().length,
        systems: [...all].map(([name, markers]) => ({ name, markers })),
      },
    },
  };
}
function section(
  input: YouInputs,
  area: "sleep" | "fitness",
  factors: Factor[],
  notCounted: YouView["notCounted"],
): Bundle["sleep"] {
  const rows = factors.filter((f) => f.group === area || (area === "fitness" && f.group === "activity"));
  const weekMinutes = input.activeMinutes?.filter(r => r.date >= offset(input.asOf, -6) && r.date <= input.asOf);
  const observedMinutes = weekMinutes?.length ? {
    key: "activeMinutes", label: "Active minutes", unit: "active min in 7 days",
    value: fmt(weekMinutes.reduce((sum, r) => sum + r.value, 0), 0),
  } : undefined;
  const measurements = area === "fitness" ? [
    ...rows,
    ...(!rows.some(f => f.key === "activeMinutes") && observedMinutes ? [observedMinutes] : []),
  ] : [...rows, ...factors.filter(f => ["hrv", "restingHeartRate"].includes(f.key))];
  const priority = area === "sleep" ? ["sleepTime"] : ["steps", "activeMinutes", "aerobic", "cardioFitness"];
  const hero = priority.map(key => measurements.find(f => f.key === key)).find(Boolean);
  const unit = area === "sleep" ? "h" : "mL/kg/min",
    field = area === "sleep" ? "asleep_min" : "value";
  const points =
    (area === "sleep" ? input.evidence.sleep_sessions : input.evidence.vo2)
      ?.flatMap((r) => {
        const date = rowDay(r),
          v = number(r[field]);
        return date <= input.asOf && date >= input.historyFrom && v !== null
          ? [{ date, value: area === "sleep" ? v / 60 : v }]
          : [];
      })
      .sort((a, b) => a.date.localeCompare(b.date)) ?? [];
  return {
    title: area === "sleep" ? "Sleep" : "Fitness",
    hero: { value: hero?.value ?? "No data", unit: hero?.unit, years: sumYears(rows) },
    chart: points.length ? { kind: "trend", points, unit } : null,
    factors: rows,
    notCounted: notCounted.filter(n => n.action === (area === "sleep" ? "connectWearable" : "combine")).map(n => ({ ...n, primary: true })),
    tiles: measurements
      .filter((f) => f !== hero)
      .map((f) => ({ label: f.label, value: [f.value, f.unit].filter(Boolean).join(" ") })),
  };
}
export function emptyYou(profile: Person, asOf: string): YouView {
  return {
    version: MODEL_VERSION,
    asOf,
    profile,
    state: "unavailable",
    thisWeek: [],
    ideas: [],
    factors: [],
    notCounted: [],
    questions: [],
    lifestyle: null,
  };
}
type Score = NonNullable<ReturnType<typeof score>>;
function supportedWeek(input: YouInputs, current: Score) {
  return (
    !current.outside &&
    !current.flags.includes("chronological_age_extrapolation") &&
    !ambiguousBirthYear(input.evidence.profile, input.asOf)
  );
}
function limitedEvidence(keys: string[], rows: Score["rows"]) {
  return keys.length === 1 && (rows[keys[0]].quality < 1 || model.optional.includes(keys[0]));
}
export function withheld(input: YouInputs, at: string, current: Score | null) {
  if (ambiguousBirthYear(input.evidence.profile, at))
    return { have: 0, need: 1, text: "Add your full date of birth so Murph can check your age." };
  if (!current) return null;
  if (current.outside || current.flags.includes("chronological_age_extrapolation"))
    return { have: 0, need: 1, text: "Your estimate is outside the range Murph can show. Add one new lab report to update it." };
  if (limitedEvidence(Object.keys(current.parts), current.rows))
    return { have: 1, need: 2, text: "Add one more type of measurement, such as a lab result." };
  return null;
}
/** A row compares with Murph's own reading this many weeks back. */
const BEFORE_WEEKS = 26;
/** Never closer than four weeks: a shorter span is noise. */
const BEFORE_MIN_WEEKS = 4;

/**
 * The age chart's weekly scores before today, newest first: from its first complete week, and only when
 * it draws. A row's earlier value reads these first.
 */
function chartWeeks(input: YouInputs) {
  const weeks: (Score | null)[] = [];
  const earliest = input.ageHistoryFrom ?? input.historyFrom;
  for (let i = 1; i <= 52; i++) {
    const date = offset(input.asOf, -7 * i);
    if (date < earliest) break;
    weeks.push(score(input.evidence, date));
  }
  return weeks;
}

/** One week's rows: all a row's earlier value reads. */
type Week = Pick<Score, "rows"> | null;

/**
 * Rows for the weeks before the chart's first one, newest first, back to six months. The chart starts
 * where workout sessions are whole, which can be five weeks back. A lab, a body measure, an answer or a
 * watch stream is right on any date, so these weeks are read without sessions. A row that sessions shape
 * today is left out of them: its earlier value stays inside the chart's weeks. So is a row in a week whose
 * sessions, as far as they are still held, make that row on their own: an answer read there may have been
 * outranked by them at the time.
 */
function olderRows(input: YouInputs, current: Score, charted: number): Week[] {
  const dates: string[] = [];
  for (let i = charted + 1; i <= BEFORE_WEEKS && offset(input.asOf, -7 * i) >= input.historyFrom; i++)
    dates.push(offset(input.asOf, -7 * i));
  if (!dates.length) return [];
  const { profile, joined, workouts } = input.evidence;
  const evidence = { ...input.evidence, workouts: [] };
  const read = (date: string, from: YouInputs["evidence"] = evidence) => pauseReason(evidence, date, date) ? null
    : snapshot(from, date, ageAt(evidence, date, date).age, current.sex);
  const reading = (row?: Contribution) => row && JSON.stringify([row.value, row.unit, row.source, row.reference, row.series]);
  const today = read(input.asOf);
  const own = Object.keys(current.rows).filter(k => reading(current.rows[k]) === reading(today?.[k]));
  return dates.map(date => {
    const rows = read(date), sessions = read(date, { profile, joined, workouts }) ?? {};
    return rows && { rows: Object.fromEntries(own.flatMap(k => rows[k] && !sessions[k] ? [[k, rows[k]]] : [])) };
  });
}

/** Several of today's wordings share this answer's code ("Rarely or never" and "Sometimes"). */
function ambiguousAnswer(k: string, code: Contribution["value"]) {
  return typeof code !== "number" && Object.values(habitSpec(k)?.options ?? {}).filter((c) => c === code).length > 1;
}

/**
 * A row's stream without the day its level started, which the engine writes last. That day moves when a
 * provider fills in older days or wear resumes after a gap, and the device and method are still the same.
 */
function stream(series?: string) {
  return series?.startsWith("[") ? JSON.stringify(JSON.parse(series).slice(0, -1)) : series;
}

/**
 * A wearable row's value is read from the days its stream holds among the last nine up to its latest day,
 * and three are enough for a row. A move is read only when they are a full week. The engine cuts the row's
 * confidence by the share of a week those days make and by the age of the latest one, so a row at full
 * confidence for its age holds a week. On its last day before going stale a row has no confidence left to
 * read, and waits.
 */
function settled(row: Contribution) {
  if (row.wear_confidence === undefined) return true;
  const aged = 1 - (row.wear_age_days ?? 0) / WEARABLE_FRESH_DAYS;
  return aged > 0 && row.wear_confidence >= aged;
}

/** An earlier reading of today's measurement (unit, source, reference, stream and instrument) whose wording is known. */
function comparable(k: string, now: Contribution, before: Contribution) {
  return now.unit === before.unit && now.source === before.source && now.reference === before.reference
    && stream(now.series) === stream(before.series) && now.instrument === before.instrument
    && settled(now) && settled(before) && !ambiguousAnswer(k, before.value);
}

/**
 * "down from 142": the row's value six months back, or in the oldest week at least four weeks back,
 * and whether it went up or down. Nothing when the number moved under a
 * tenth, the measurement differs (unit, source, reference or stream), a wearable stream holds under a week
 * of days, or the earlier wording is unknown.
 */
export function factorChange(k: string, now: Contribution, before: Contribution | undefined, write: Write = fmt): Factor["change"] {
  if (!before || !comparable(k, now, before)) return null;
  const was = displayValue(k, before, undefined, write).value;
  if (was === displayValue(k, now, undefined, write).value) return null;
  // An answer (a habit, smoking, a diagnosis) reads "from never"; only a measured number goes up or down.
  const answer = answerLabel(k, now) !== undefined || ["yes=1", "category", "binary"].includes(now.unit);
  const numeric = !answer && typeof now.value === "number" && typeof before.value === "number";
  if (numeric) {
    const rise = Number(now.value) - Number(before.value);
    if (Math.abs(rise) < 0.1 * Math.abs(Number(before.value)) - 1e-9) return null;
  }
  return {
    from: numeric ? was : was.charAt(0).toLowerCase() + was.slice(1),
    direction: numeric ? (Number(now.value) > Number(before.value) ? "up" : "down") : null,
    // Whether the move was for the better is read off the row's scale, by `listFields`.
    better: null,
  };
}

/**
 * The oldest reading in range that compares with today's. A reading from another device, method, unit or
 * reference is passed over, and so is a watch week that holds under a week of days.
 */
function earlierReading(k: string, now: Contribution, weeks: Week[]) {
  for (let i = Math.min(BEFORE_WEEKS, weeks.length); i >= BEFORE_MIN_WEEKS; i--) {
    const row = weeks[i - 1]?.rows[k];
    if (row && comparable(k, now, row)) return { row, weeks: i };
  }
}

function gainAtTarget(input: YouInputs, current: Score, key: string, value: Contribution["value"], kept: DateReadings) {
  const row = current.rows[key];
  // At the exact point, the comparison keeps the member's actual dated doses.
  const swap = row.value === value ? undefined : { key, value, unit: row.unit };
  const target = targetHeadline(input.evidence, input.asOf, current.age, current.sex, swap, kept);
  if (!target || target.outside || !target.keys.length || limitedEvidence(target.keys, target.rows)) return null;
  // What the row costs, to a tenth, as its years are: the same every day, wherever the age shown rounds, so it
  // can differ by a tenth from how far that age would move.
  const tenths = Math.round((current.unrounded - target.value) * 10 + 1e-9);
  return tenths > 0 ? tenths / 10 : null;
}

/** Closer to healthy is better. A move inside healthy is neither. */
function movedCloser(now?: { distance: number } | null, past?: { distance: number } | null) {
  return now && past && now.distance !== past.distance ? now.distance < past.distance : null;
}

/**
 * Whether a move was for the better on a bar drawn from what the engine charges. Its healthy zone is the
 * engine's, and can run past a side the target names, so the engine is asked: a move is for the better when
 * the age shown today would be older with the earlier value, and neither when it would be the same. Only the
 * direction is shown, so an earlier age past the range the model can show still counts.
 */
function pricedMove(k: string, input: YouInputs, current: Score, before: Contribution, kept: DateReadings) {
  const then = targetHeadline(input.evidence, input.asOf, current.age, current.sex,
    { key: k, value: before.value, unit: current.rows[k].unit }, kept);
  const older = then ? then.tenths - Math.round(current.value * 10) : 0;
  return older === 0 ? null : older > 0;
}

/**
 * The first question's answer in a joint answer, in that question's own words: "Every day" for daily visits,
 * living alone. The bar moves by the first question alone, and the model's derivation names it. `steps` are
 * the joint answers that share it, each a step of the bar.
 */
function firstAnswer(k: string, value: Contribution["value"]) {
  const joint = lookup(model.evidence.derivations, k), codes = Object.entries(joint?.codes ?? {});
  const [answer, rest] = codes.find(([, code]) => code === value)?.[0].split("|") ?? [];
  if (!joint || rest === undefined) return undefined;
  return { text: Object.entries(habitSpec(joint.inputs[0])?.options ?? {}).find(([, code]) => code === answer)?.[0],
    steps: codes.filter(([answers]) => answers.split("|")[0] === answer).map(([, code]) => code) };
}

/**
 * A value as its bar writes it. The row's own value and unit stay whole. Bar text is read small, so it is
 * short: thousands are cut, a percent carries its sign, a whole hour drops its minutes, and a joint answer
 * is its first question's when `first` asks for it. With the row's whole writer the number and the answer are
 * written as the row writes them, and with its finer one the number has more decimals.
 */
function barText(k: string, row: Contribution, saved: SavedChoice | undefined, write: Write, first = false) {
  const shown = displayValue(k, row, saved, write);
  if (shown.unit === "%") return shown.value + "%";
  return (first ? firstAnswer(k, row.value)?.text : undefined) ?? shown.value.replace(/h 0m$/, "h");
}

/**
 * The texts of one row's bar. The same text never stands at two places for two values:
 * - a number cut to the text of a label it does not equal is written whole ("10,960" beside "11k");
 * - two numbers that round to one text are both written with as many more decimals as tell them apart
 *   ("4.23" beside "4.21", "4.214" beside "4.21"), so the two texts also read in the order they sit;
 * - a joint answer is written whole under its dot ("Every day, living alone"), so a member never reads an end
 *   label's words for another step.
 */
function barTexts(k: string, now: Contribution, saved: SavedChoice | undefined, places = onePlace) {
  const w = writers(places);
  const own = barText(k, now, saved, w.short, true), whole = barText(k, now, saved, w.whole);
  // What a label asked of the member's own text: more decimals, or the whole number.
  let decimals = 0, cut = false;
  return {
    /** The row's value, and a lab's limit, written as this row writes them. */
    value: w.whole,
    limit: w.limit,
    /** `write` writes the label. A label cut to the member's text whole is told apart from it by decimals instead. */
    label(value: Contribution["value"], write = w.short) {
      const edge = { ...now, value, quit: undefined }, text = barText(k, edge, undefined, write, write === w.short);
      if (text !== own || value === now.value || typeof value !== "number") return text;
      if (text !== barText(k, edge, undefined, w.whole) && text !== whole) {
        cut = true;
        return text;
      }
      for (let more = 1; more <= FINEST; more++) {
        const fine = barText(k, edge, undefined, w.finer(more));
        if (fine === barText(k, now, saved, w.finer(more))) continue;
        decimals = Math.max(decimals, more);
        return fine;
      }
      return text;
    },
    you() {
      // A joint answer is written whole, so the member never reads an end label's words for another step.
      if (firstAnswer(k, now.value)) return whole;
      return decimals ? barText(k, now, saved, w.finer(decimals)) : cut ? whole : own;
    },
  };
}

/** The lab readings the engine works a value out from, by the markers the member's evidence names them. */
const workedFrom: Record<string, string[]> = {
  egfr: ["creatinine", "cystatin_c"], homa_ir: ["glucose", "insulin"], non_hdl: ["total_cholesterol", "hdl"],
};

/**
 * The member's own lab report of the reading a row reads up to a day: the latest draw of the row's marker that
 * holds the row's own value. Both read the value the vault normalized, so a draw holds it exactly. A value Murph
 * can work out (eGFR from creatinine, insulin resistance, non-HDL) takes a lab's report of it only when none of the
 * readings it is worked out from was drawn later, so a value worked out from a newer draw never takes the flag an
 * older report of the same marker gave a number that happens to match. Otherwise it is read as worked out. For
 * today's row the engine says which it did (`worked`), so the flag shown is the one the age read.
 */
function labReading(k: string, row: Contribution, input: YouInputs, at: string, worked?: boolean) {
  const date = input.markers.filter((m) => reports(m, k, row.value) && m.date <= at).map((m) => m.date).sort().at(-1);
  const parts = lookup(workedFrom, k) ?? [];
  if (worked === false) return date ? reportOn(input.markers, k, date, row.value) : null;
  // A part drawn later means the engine may have worked the row's value out from it.
  const later = (r: Observation) => parts.includes(String(r.marker)) && rowDay(r) > String(date) && rowDay(r) <= at;
  if (!worked && date && !(input.evidence.labs ?? []).some(later)) return reportOn(input.markers, k, date, row.value);
  return parts.length ? workedOut(k, parts, row, input, at) : null;
}
/** Whether a lab report holds the value a row reads. The engine never reads a result printed past a value ("<0.2"). */
const reports = (m: MarkerInput, k: string, value: Contribution["value"]) => m.modelKey === k && !m.comparator && m.value === value;
/** A day's lab report of a value a row reads: that day's copies of it, as one. */
function reportOn(markers: MarkerInput[], k: string, date: string, value: Contribution["value"]) {
  const copies = markers.filter((m) => reports(m, k, value) && m.date === date);
  return copies.length ? sameDay(copies) : null;
}
/** The lab reports of a test in one unit, oldest first. The latest one's range is that test's range. */
function testReports(markers: MarkerInput[], k: string, unit: string) {
  return markers.filter((m) => m.modelKey === k && displayUnit(m.unit) === displayUnit(unit)).sort((a, b) => a.date.localeCompare(b.date));
}
const testRange = (report: MarkerInput) => report.range ?? report.typical;

/**
 * A value Murph worked out from other results, as a reading of its own: dated by the newest of them, and read
 * against the range of the latest lab report of the same test in the same unit, which is that test's range (Murph's
 * own for eGFR and non-HDL). None without such a report to show it beside.
 */
function workedOut(k: string, parts: string[], row: Contribution, { markers, evidence }: YouInputs, at: string): MarkerInput | null {
  const date = (evidence.labs ?? []).filter((r) => parts.includes(String(r.marker)) && r.status !== "pending" && rowDay(r) <= at)
    .map(rowDay).sort().at(-1);
  const report = testReports(markers, k, row.unit).filter((m) => m.date <= at).at(-1);
  if (typeof row.value !== "number" || !date || !report) return null;
  const { key, analyte, label, unit, system } = report, range = testRange(report);
  const rangeSource = report.range ? report.rangeSource : range && ("murph" as const);
  return { date, key, analyte, label, unit, system, modelKey: k, value: row.value, flag: labFlag(row.value, null, range),
    ...(range && { range }), ...(rangeSource && { rangeSource }), workedOut: true };
}
/** The row a lab record is read by. Fasting glucose and Lp(a) in nmol/L have rows of their own. */
export function labFactorKey(marker: string, unit: string | null, fasting: boolean) {
  return lookup(model.labs, marker)?.[0]
    ?? (marker === "lpa" && unit === normalizeUnit("nmol/L") ? "lpa_molar" : marker === "glucose" && fasting ? "fasting_glucose" : marker);
}
/**
 * The member's evidence, carrying what these screens say of each lab result. The age reads it, so a result shown
 * High or Low earns no years. Each lab record takes the flag of its reading as `range_flag`: the one `labReading`
 * gives a row that holds the record's value from its day, on every record of that test, day and value. Each row
 * Murph can work out takes `row_ranges`: every lab report of its test, with the range `workedOut` reads against.
 */
export function withLabVerdicts(evidence: MemberEvidence, markers: MarkerInput[]): MemberEvidence {
  const labs = evidence.labs?.map((r) => {
    const value = number(r.value);
    const k = labFactorKey(String(r.marker), normalizeUnit(typeof r.unit === "string" ? r.unit : null), r.fasting === true);
    return { ...r, range_flag: value === null ? undefined : reportOn(markers, k, rowDay(r), value)?.flag ?? undefined };
  });
  const ranges = Object.keys(workedFrom).map((k) => [k, testReports(markers, k, lookup(model.candidates, k)?.unit ?? "mg/dL")
    .map((report): RowRange => {
      const range = testRange(report);
      return [report.date, range?.low ?? null, range?.high ?? null, range?.exclusive === true];
    })] as const);
  return { ...evidence, labs, row_ranges: Object.fromEntries(ranges) };
}
const flagged = (lab: Pick<MarkerInput, "flag"> | null | undefined) => lab?.flag === "high" || lab?.flag === "low";
/** A row's lab flag, for the app to keep a flagged reading out of what keeps a member young. */
const flagOf = (lab: MarkerInput | null) => lab?.flag === "high" || lab?.flag === "low" ? { labFlag: lab.flag } : {};

/** A comparable earlier reading, and how many weeks back the row read it. */
type Earlier = NonNullable<ReturnType<typeof earlierReading>>;

/**
 * The range the draw a row reads is read against, as the row's bar: Murph's own, or the member's lab's. It is sent
 * whatever the row's list says: the bar shows where that range puts the reading, the list and years what the model
 * charges for it, and the two can disagree.
 */
function labBar(k: string, input: YouInputs, current: Score, lab: MarkerInput | null) {
  const now = current.rows[k], limits = lab && labLimits(lab), texts = barTexts(k, now, input.answers?.get(k), placesFor(lab));
  const scale = limits && factorScale(k, now, current.age, current.sex, (v) => texts.label(v, texts.limit), limits);
  if (!scale?.lab || !scale.bar) return null;
  return { scale, bar: { ...scale.bar, you: scale.read(now)!.at, youText: texts.you() },
    better: (before: Earlier) => labMove(k, input, scale, now, before, lab!) };
}

/**
 * Whether a move was for the better on a lab's own range. Out of what its lab flagged is better and into it worse,
 * whatever range each lab gave. Otherwise closer to this lab's range is better, and a move inside it is neither.
 */
function labMove(k: string, input: YouInputs, scale: FactorScale, now: Contribution, before: Earlier, lab: MarkerInput) {
  const was = labReading(k, before.row, input, offset(input.asOf, -7 * before.weeks));
  if (was?.flag === "normal" && flagged(lab)) return false;
  if (flagged(was) && lab.flag === "normal") return true;
  return movedCloser(scale.read(now), scale.read(before.row));
}

/** Compare against the same model ID before any rows acquire shared public keys. */
function listFields(k: string, input: YouInputs, current: Score, tenths: number, weeks: Week[], showAge: boolean,
  kept: DateReadings, lab: MarkerInput | null) {
  const now = current.rows[k];
  const saved = input.answers?.get(k), texts = barTexts(k, now, saved, placesFor(lab));
  const scale = factorScale(k, now, current.age, current.sex, texts.label);
  const point = scale?.read(now, displayValue(k, now, saved, texts.value).value);
  const gain = showAge && point && !point.inRange && point.distance > 0 && point.nearest !== null
    ? gainAtTarget(input, current, k, point.nearest, kept) : null;
  // With no age to compare, the row's own years stand in. A reading its lab flags lists Needs work whatever it costs.
  const list = factorList(point, showAge ? gain !== null : tenths > 0, tenths, flagged(lab));
  const better = ({ row }: Earlier) => scale!.priced ? pricedMove(k, input, current, row, kept) : movedCloser(point, scale!.read(row));
  const shown = labBar(k, input, current, lab) ?? { scale, better, bar: drawnBar(scale, point?.at, list, gain ?? tenths / 10, texts,
    priced => ownLines(k, input, current, priced, Number(point!.nearest), kept), flagged(lab)) };
  const bar: Factor["bar"] = shown.bar;
  const fields: Pick<Factor, "list" | "labFlag" | "bar" | "gain" | "change"> = { list, ...flagOf(lab), bar, gain };
  // A row says how it moved only beside the bar that shows where healthy is.
  const before = bar && earlierReading(k, now, weeks);
  if (!bar || !shown.scale || !before) return fields;
  const past = shown.scale.read(before.row), change = factorChange(k, now, before.row, texts.value);
  fields.change = change && { ...change, better: shown.better(before) };
  // The bar shows where a comparable earlier reading sat, however small the move. The words need a tenth.
  if (past && past.at !== bar.you) bar.from = past.at;
  return fields;
}

/**
 * The bar is sent only when its dot says what the row's list says. A bar drawn from what the engine charges
 * a lone reading is sent only when its dot also says how much the row costs and its lines are this member's.
 * A reading its lab flags is never drawn on Healthy, not even on its edge.
 */
function drawnBar(scale: FactorScale | null, at: number | undefined, list: "healthy" | "needsWork", years: number,
  texts: ReturnType<typeof barTexts>, own: (priced: Priced) => boolean, labFlagged: boolean): Factor["bar"] {
  if (!scale?.bar || at === undefined || !barAgrees(scale.bar, at, list)) return null;
  if (labFlagged && barAgrees(scale.bar, at, "healthy")) return null;
  const { priced } = scale;
  if (priced && ((list === "needsWork" && !severityAgrees(scale.bar, at, years)) || !own(priced))) return null;
  return { ...scale.bar, you: at, youText: texts.you() };
}

/**
 * What else a member holds can cap a reading's cost or take it away: a waist beside a body mass index costs
 * nothing. So each line of a lone reading's bar is asked of the member's own evidence, and the lines are
 * theirs only when their cost crosses every one where the bar draws it: within fifteen percent of the line on
 * a slope, and from under it to over it across a step.
 */
function ownLines(k: string, input: YouInputs, current: Score, { lines, stepped }: Priced, reference: number, kept: DateReadings) {
  const row = current.rows[k];
  const headline = (value: number) => targetHeadline(input.evidence, input.asOf, current.age, current.sex,
    value === row.value ? undefined : { key: k, value, unit: row.unit }, kept)?.value ?? NaN;
  const base = headline(reference), cost = (value: number) => headline(value) - base;
  return lines.every(({ value, years, away }) => {
    const step = away * 1e-6 * Math.max(1, Math.abs(value));
    return stepped ? cost(value - step) < years && cost(value + step) >= years
      : Math.abs(cost(value) - years) <= 0.15 * years + 0.005;
  });
}

function viewFactors(input: YouInputs, current: Score | null, weeks: Week[], state: YouView["state"] | "lifestyle") {
  if (!current) return [];
  const measured = finishFactors(current.rows, current.parts, current.age, current.sex);
  // Every row's comparison is against the same member and date.
  const kept: DateReadings = {};
  const shown = Object.entries(measured).filter(([k]) => {
    // A lab the age never prices adds nothing, so it stays on the blood page alone.
    if (adjustments.has(k) || unpricedLabs.has(k)) return false;
    const floor = k === "lifting" ? habitSpec("lifting_frequency")?.ages?.[0]
      : lookup(model.evidence.factors, k)?.ages[0] ?? lookup(model.coverage.factors, k)?.min_age;
    return floor === undefined || !ambiguousBirthYear(input.evidence.profile, input.asOf, floor);
  });
  const labs = new Map(shown.map(([k]) => [k, labReading(k, current.rows[k], input, input.asOf, current.workedOut.includes(k))]));
  const listed = new Map(state === "lifestyle" ? [] : shown.map(([k, r]) =>
    [k, listFields(k, input, current, r.contribution_tenths, weeks, state === "ready", kept, labs.get(k) ?? null)]));
  // A reading's years include what its worked-out value adds, so the pair shows the larger number once.
  for (const [k, reading] of Object.entries(derivedFrom)) {
    const worked = listed.get(k), read = listed.get(reading);
    if (worked?.gain != null && read?.gain != null) (worked.gain > read.gain ? read : worked).gain = null;
  }
  const results = labResults(input);
  const factors = shown
    .map(([k, r]) => ({
      ...factorFor(k, { ...r, grade: r.evidence_grade, quit: current.rows[k].quit }, r.contribution_tenths, input, current.real, results,
        writers(placesFor(labs.get(k))).whole),
      ...listed.get(k),
      ...(isLifestyleFactor(k, input, current.rows[k]) && { lifestyle: true as const }),
    }))
    .sort((a, b) => Math.abs(b.years) - Math.abs(a.years) || a.key.localeCompare(b.key));
  return featureFactors(factors);
}

// Input is ordered by magnitude, so negative tenths precede the on-target zeros.
export function featureFactors(factors: Omit<Factor, "featured">[]): Factor[] {
  let aging = 0, young = 0;
  return factors.map(factor => {
    const tenths = Math.sign(factor.years) * Math.round(Math.abs(factor.years) * 10);
    if (tenths > 0) return { ...factor, featured: ++aging <= 3 };
    if (tenths < 0 || factor.inTarget === true) return { ...factor, featured: ++young <= 3 };
    return { ...factor, featured: false };
  });
}
function sleepProgress(input: YouInputs) {
  const have = recentSleepNights(input.evidence, input.asOf);
  const need = model.daily.minimum;
  const left = need - have;
  const text = have
    ? `Wear your band for ${left} more ${left === 1 ? "night" : "nights"}.`
    : `Add a lab report or wear your band for ${need} nights.`;
  return { have, need, text };
}
function headlineState(input: YouInputs, current: Score | null, pause: ReturnType<typeof pauseReason>): Pick<YouView, "state" | "building" | "paused"> {
  if (pause && !(pause === "age" && ambiguousBirthYear(input.evidence.profile, input.asOf))) {
    const text = {
      pregnant: "Paused while you're pregnant",
      postpartum: "Paused for now after having a baby",
      age: "Murph works out ages 20 to 80",
      birthDate: "Add your date of birth in About you to see your age",
      sex: "Add your sex in About you to see your age",
      beforeJoining: "Your age history starts when you join Murph",
    }[pause];
    return { state: "paused", paused: { text } };
  }
  const reason = withheld(input, input.asOf, current);
  if (reason) return { state: "building", building: reason };
  if (!current || !Object.keys(current.parts).length)
    return { state: "building", building: sleepProgress(input) };
  return { state: "ready" };
}
function currentLifestyle(input: YouInputs, factors: Factor[], rows: Score["rows"], pause: ReturnType<typeof pauseReason>) {
  const eligibility = input.answers?.get("ageEligibility");
  const pregnancyUpdate = (pause === "pregnant" || pause === "postpartum") && !eligibility?.expired
    && (eligibility?.value === "pregnant" || eligibility?.value === "postpartum");
  return (!pause || pregnancyUpdate) && !ambiguousBirthYear(input.evidence.profile, input.asOf)
    ? lifestyleDetail(input, factors, rows, !!pregnancyUpdate) : null;
}

function currentHealth(input: YouInputs, previous: Bundle | undefined, mode: "history" | "you" | "lifestyle") {
  // Pin an undated reported age to this refresh across every historical snapshot.
  const p = input.evidence.profile;
  if (p.age != null && !p.age_as_of)
    input = { ...input, evidence: { ...input.evidence, profile: { ...p, age_as_of: input.asOf } } };
  const { asOf, evidence } = input;
  const you = emptyYou({ memberId: "", firstName: "" }, asOf);
  const current = score(evidence, asOf);
  const rows = current?.rows ?? {};
  const pause = current ? null : pauseReason(evidence, asOf, asOf);
  Object.assign(you, headlineState(input, current, pause));
  const charted = mode === "history" && current && you.state === "ready";
  const pasts = charted ? chartWeeks(input) : [];
  const weeks = charted ? [...pasts, ...olderRows(input, current, pasts.length)] : pasts;
  const factors = viewFactors(input, current, weeks, mode === "lifestyle" ? mode : you.state);
  you.factors = factors;
  if (current || pause === "age")
    you.notCounted = offerings(input, rows, you.state, current?.age);
  const cards = dailyQuestions(input, rows, you.state === "paused", previous);
  you.questions = cards.questions;
  if (you.state === "ready" && current) {
    const { value, real, gap, low, high } = current;
    you.age = { value, real, gap, low, high };
  }
  const lifestyle = currentLifestyle(input, factors, rows, pause);
  const week = currentWeek(input, current);
  if (week) you.week = week.summary;
  if (lifestyle) {
    const { years, answered, total, toUpdate } = lifestyle;
    you.lifestyle = { years, answered, total, toUpdate };
  }
  return { input, current, pasts, week, views: { you, lifestyle, optionQuestions: cards.optionQuestions } };
}

export function buildCurrentViews(input: YouInputs, previous?: Bundle, mode: "you" | "lifestyle" = "you") {
  // The preview scores no history, so its rows carry no earlier value.
  return currentHealth(input, previous, mode).views;
}

export function buildViews(raw: YouInputs, previous?: Bundle): Bundle {
  const { input, current, pasts, week, views } = currentHealth(raw, previous, "history");
  const { you } = views;
  const factors = you.factors;
  return {
    ...views,
    age: current && you.age ? ageHistory(input, current, you.age, pasts) : null,
    week: week && { ...week.detail, days: weekDays(input) },
    ...bloodViews(input, current, factors, you.notCounted),
    sleep: section(input, "sleep", factors, you.notCounted),
    fitness: section(input, "fitness", factors, you.notCounted),
    commitments: commitmentFacts(input, you.state === "ready" ? current : null),
  };
}

function factorGroup(k: string): Factor["group"] {
  const family = lookup(model.evidence.factors, k)?.family;
  if (family === "motion") return "activity";
  if (family === "food") return "food";
  if (["sleep_initiation","early_waking","nonrestorative_sleep","daytime_sleepiness","habitual_nap"].includes(k)) return "sleep";
  if (k==="pushups_max") return "fitness";
  if (k==="thigh_cm" || k==="waist_hip_ratio") return "body";
  return fields[k]?.group === "blood" || bloodKeys.has(k) || k === "sbp"
    ? "blood"
    : ["sleep", "onset_sd", "sleep_regularity", "l5_midpoint", "ahi"].includes(k)
      ? "sleep"
      : fitness.has(k)
        ? "fitness"
        : activities.has(k)
          ? "activity"
          : ["bmi", "waist", "lean_change", "weight_loss", "whtr"].includes(k)
            ? "body"
            : food.has(k)
              ? "food"
              : "habits";
}

function categoryValue(r: Contribution, value: string) {
  if (r.unit === "yes=1") value = r.value ? "Yes" : "No";
  if (typeof r.value === "string" && r.unit === "category") {
    const choices: Record<string, string> = {
      daily_shared: "Daily, living with others",
      daily_alone: "Daily, living alone",
      never_shared: "Never, living with others",
      never_alone: "Never, living alone",
      never_tobacco: "Never used tobacco",
      current_exclusive_smokeless: "Smokeless tobacco only",
      current_daily_exclusive_cigar: "Cigars only, every day",
      never_or_rare: "Rarely or never",
      above_7_g_day: "More than 7 g a day",
      car_or_public_transport: "Car or public transit",
      cycle_only: "Bicycle",
      brisk_or_fast: "Brisk or fast",
      slow: "Slow",
      average: "Average",
    };
    value = lookup(choices, r.value) ?? value;
  }
  return value;
}

function answerLabel(k: string, row: Contribution, saved?: SavedChoice) {
  const { value, quit } = row;
  if (k === "smoking") {
    const codes = model.policy.protocol.smoking_codes;
    return quit || value === codes.former ? "Former" : value === codes.current ? "Current" : "Never";
  }
  if (k === "disease" || k === "diabetes") return value ? "Yes" : "No";
  const question = habitSpec(k === "lifting" && typeof value === "string" ? "lifting_frequency" : k);
  if (!question) return undefined;
  if (saved && !saved.expired && typeof saved.value === "string") {
    const code = lookup(question.legacy ?? {}, saved.value)
      ?? lookup(question.legacy_interpretation ?? {}, saved.value)
      ?? lookup(question.options, saved.value);
    if (code === value) return saved.value;
  }
  return habitLabel(k, value, question);
}

function habitLabel(k: string, value: Contribution["value"], question: Habit) {
  if (k === "visits_household" && typeof value === "string") {
    const [frequency, household] = value.split("_");
    if (household === "alone" || household === "shared") {
      const visit = Object.entries(habitSpec("visit_frequency")!.options).find(([, code]) => code === frequency);
      if (visit) return visit[0] + (household === "alone" ? ", living alone" : ", living with others");
    }
  }
  const labels = k === "smokeless" || k === "daily_cigar" ? habitSpec("other_tobacco")!.options : question.options;
  return Object.entries(labels).find(([, code]) => code === value)?.[0]
    ?? Object.entries(question.legacy ?? {}).find(([, code]) => code === value)?.[0];
}

function displayValue(k: string, r: Contribution, saved?: SavedChoice, write: Write = fmt) {
  const label = answerLabel(k, r, saved);
  if (label !== undefined) return { value: label, unit: null };
  let value = typeof r.value === "number" ? write(r.value) : r.value,
    unit: string | null = displayUnit(r.unit) || null;
  if (k === "vo2" || k === "vo2_peak") {
    value = write(Number(r.value) * (k === "vo2_peak" ? 3.5 : 1), 0);
    unit = "VO2 max";
  }
  if (r.unit === "HEI-2015 cohort quintile") value = String(r.value).replace(/^Q/, "");
  if (r.unit === "habitual weightlifting frequency category") value = value.replace("/week", " a week").replace("/month", " a month");
  if (r.unit === "h SD") value = write(Number(r.value) * 60, 0);
  // The median of an even number of days can be half a step.
  if (r.unit === "steps/day") value = write(Number(r.value), 0);
  if (["moderate-equivalent min/day", "recorded moderate-equivalent min/day"].includes(r.unit)) {
    value = write(Number(r.value) * 7, 0);
    unit = "active min a week";
  }
  const sleep = k === "sleep" && typeof r.value === "number" ? Math.round(r.value * 60) : null;
  if (sleep !== null) {
    value = Math.floor(sleep / 60) + "h " + (sleep % 60) + "m";
    unit = null;
  }
  return { value: categoryValue(r, value), unit };
}

// Only directional, age/sex-matched norms can support a favorable rank.
export function favorableRank(key: string, raw: number | null) {
  if (raw === null) return null;
  const higher = [
    "steps",
    "hip_minutes",
    "activity",
    "grip",
    "vo2",
    "vo2_peak",
    "gait",
    "gait_speed",
    "knee",
    "fev1",
  ];
  const lower = ["non_hdl", "ldl_c", "lpa", "rdw", "acr"];
  const percentile = higher.includes(key) ? raw : lower.includes(key) ? 100 - raw : null;
  if (percentile === null || percentile < 60) return null;
  return { percentile, label: `Top ${Math.max(1, 100 - percentile)}%` };
}

function factorRank(key: string, r: Contribution, input: YouInputs, age: number) {
  const rank = favorableRank(key, r.percentile);
  if (!rank) return null;
  const sex = String(input.evidence.profile.sex).toLowerCase();
  return {
    ...rank,
    cohort: (sex === "female" || sex === "f" ? "Women" : "Men") + " near age " + Math.floor(age),
  };
}

function ageEvents(input: YouInputs) {
  const { evidence, asOf } = input;
  const events: NonNullable<Bundle["age"]>["events"] = [];
  const datesOf = (records: Observation[] = []) =>
    [...new Set(records.filter((row) => eligible(row, asOf)).map(rowDay))].sort();
  const pressureDates = datesOf([...(evidence.bp ?? []), ...(evidence.pressure_components ?? [])]);
  const firstSeries = pressureDates.find((date) => bpValue(evidence, date));
  for (const [dates, kind, label] of [
    [datesOf(evidence.labs?.filter((r) => r.status !== "pending")), "bloodWork", "Blood work"],
    [firstSeries ? [firstSeries] : [], "bloodPressure", "Blood pressure"],
    [
      datesOf(
        evidence.fitness_tests?.filter(
          (row) => row.protocol === "murph-combine-v1" && !row.skipped && !row.pain_or_stop,
        ),
      ),
      "combine",
      "Fitness Combine",
    ],
    [datesOf(evidence.food_weeks?.filter((row) => row.complete === true)), "foodWeek", "Food week"],
  ] as const) {
    const seen = new Set<string>();
    for (const date of dates) {
      const monday = weekStart(date);
      if (date < input.historyFrom || seen.has(monday)) continue;
      seen.add(monday);
      events.push({ date, kind, label });
    }
  }
  return events.sort((a, b) => a.date.localeCompare(b.date));
}

function ageHistory(
  input: YouInputs,
  current: NonNullable<ReturnType<typeof score>>,
  headline: NonNullable<YouView["age"]>,
  pasts: (Score | null)[],
): NonNullable<Bundle["age"]> {
  const { asOf } = input;
  const history: NonNullable<Bundle["age"]>["history"] = [],
    weeks: NonNullable<Bundle["age"]>["weeks"] = [];
  const earliest = input.ageHistoryFrom ?? input.historyFrom;
  for (let i = 0; i <= 52; i++) {
    const date = offset(asOf, -7 * i);
    if (date < earliest) break;
    const past = i === 0 ? current : pasts[i - 1];
    if (!past || withheld(input, date, past) || !Object.keys(past.parts).length) continue;
    history.unshift({ date, age: past.value, real: past.real });
    if (i < 12 && past.days !== null && offset(date, -7) >= earliest)
      weeks.unshift({
        weekStart: offset(date, -6),
        daysAged: past.days,
        basis: Object.keys(past.changes).length ? "observed" : "referenceOnly",
      });
  }
  return {
    ...headline,
    history,
    weeks,
    historyLabel: "Reconstructed using the current model and available dated measurements.",
    events: ageEvents(input),
  };
}

function weekDays(input: YouInputs) {
  const { asOf, evidence } = input;
  const days: NonNullable<Bundle["week"]>["days"] = [];
  for (let i = 6; i >= 0; i--) {
    const date = offset(asOf, -i),
      daily = score(evidence, date, 1);
    if (daily?.days != null && date >= input.historyFrom)
      days.push({
        date,
        label: new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(
          new Date(date),
        ),
        aged: daily.days,
      });
  }
  return days;
}

function currentWeek(input: YouInputs, current: Score | null) {
  if (!current || current.days === null || !supportedWeek(input, current)) return null;
  const { asOf, evidence } = input;
  const delta = Object.entries(current.changes).flatMap(([k, v]) => {
    const days = v * YEAR;
    if (Math.abs(days) < 0.05 || adjustments.has(k)) return [];
    // A weekly change can name a factor the headline snapshot no longer has, so read no row here.
    const key = publicFactorKey(k);
    const label = k === "steps" && current.weeklyStepsWearUnknown ? "Recorded steps (wear time unknown)" : youLabel(k)!;
    return [{ key, label, icon: key, days: Math.round(days * 100) / 100 }];
  });
  const saved = Math.round((7 - current.days) * 100) / 100;
  const observedDays = new Set(
    [
      ...(evidence.daily ?? []),
      ...(evidence.sleep_sessions ?? []),
      ...(evidence.checkins ?? []),
      ...(evidence.workouts ?? []),
      ...(current.changes.meal_density !== undefined ? evidence.meals ?? [] : []),
    ]
      .map(rowDay)
      .filter((d) => d >= offset(asOf, -6) && d <= asOf),
  );
  const summary: NonNullable<YouView["week"]> = {
    daysAged: current.days,
    saved,
    partial:
      !Object.keys(current.changes).length ||
      observedDays.size < 7 ||
      (current.weeklyStepsWearUnknown && delta.some((row) => row.key === "steps")),
    basis: Object.keys(current.changes).length ? "observed" : "referenceOnly",
  };
  return {
    summary,
    detail: { daysAged: current.days, saved, helped: delta.filter(x => x.days < 0), cost: delta.filter(x => x.days > 0) },
  };
}
