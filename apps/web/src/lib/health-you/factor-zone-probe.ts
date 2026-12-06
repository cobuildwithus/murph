/**
 * Asks the engine where a reading whose target is one value starts to cost years. The answer is written to
 * `factor-zones.json` by `apps/web/scripts/health-you/zones.ts` and checked against the engine by the tests.
 * Nothing at runtime imports this file.
 */
import { MODEL_VERSION, score, targetHeadline } from "./engine";
import { lookup, model, type MemberEvidence, type Sex } from "./engine/model";
import { factorScale } from "./factor-targets";

/**
 * The list calls a row Needs work when it costs a tenth of a year, and a cost rounds to a tenth from half of
 * one. A year or more is far from healthy, and a cost rounds to a year from 0.95.
 */
export const HEALTHY_YEARS = 0.05, OFF_YEARS = 0.95;
/** Healthy from and to, then where a year is lost below and above. Null: not reached on that side. */
export type ZoneEdges = [number | null, number | null, number | null, number | null];
export interface ZoneFile {
  model: string;
  /** The years of cost where healthy ends and where off starts. */
  years: number[];
  ages: number[];
  /** `stepped`: the engine prices the reading in steps, so its edges sit on those steps and nowhere between. */
  keys: Record<string, { span: number[]; stepped?: true; "1": (ZoneEdges | null)[]; "2": (ZoneEdges | null)[] }>;
}
/** A cost that climbs this much over a crossing found to a millionth of the scale is a step, not a slope. */
export const STEP_YEARS = 0.01;

const date = "2030-01-15";
type Seed = (value: number) => Partial<MemberEvidence>;
const lab = (marker: string, unit: string): Seed => value => ({ labs: [{ date, marker, value, unit }] });
/** One synthetic member per reading, holding that reading alone. A key with no seed here draws no new bar. */
const seeds: Record<string, Seed> = {
  ...Object.fromEntries(Object.entries(model.labs).map(([marker, [key, unit]]) => [key, lab(marker, unit)])),
  apob: lab("apob", "mg/dL"),
  iron: lab("iron", "ug/dL"),
  b12: lab("b12", "pg/mL"),
  folate: lab("folate", "ng/mL"),
  triglycerides: lab("triglycerides", "mg/dL"),
  lpa: lab("lpa", "mg/dL"),
  lpa_molar: lab("lpa", "nmol/L"),
  // Filtration is worked out from creatinine, and the probe then moves the filtration row itself.
  egfr: () => lab("creatinine", "mg/dL")(1),
  // Insulin resistance is worked out from a fasting glucose and insulin drawn together, and moved the same way.
  homa_ir: () => ({ labs: [{ date, marker: "glucose", value: 90, unit: "mg/dL", fasting: true, panel_id: "probe" },
    { date, marker: "insulin", value: 9, unit: "uIU/mL", fasting: true, panel_id: "probe" }] }),
  waist: value => ({ body: [{ date, height_cm: 172, waist_cm: value }] }),
  thigh_cm: value => ({ body: [{ date, bmi: 23, waist_cm: 88 }], fitness_tests: [{ date, protocol: "murph-combine-v1",
    tape_method: "right_below_gluteal_fold", test: "thigh_cm", unit: "cm", value, free_of_cvd_and_cancer: true }] }),
  waist_hip_ratio: value => ({ body: [{ date, bmi: 23 }], fitness_tests: [{ date, protocol: "murph-combine-v1",
    tape_method: "standing_midwaist_maxhip", test: "waist_hip_ratio", unit: "cm", hip_cm: 100, waist_cm: 100 * value }] }),
  pta: value => ({ body: [{ date, bmi: 23 }], checkins: [{ date, smoking: "never" }, { date, topic: "pta", unit: "dB HL",
    protocol: "audiometry_better_ear_0.5_1_2_4khz", source: "clinical_report", answer: value, pta: value }] }),
  ahi: value => ({ body: [{ date, bmi: 23 }], checkins: [{ date, smoking: "never" }, { date, topic: "ahi", unit: "events/hour",
    protocol: "diagnostic_psg_4pct", source: "clinical_report", baseline_untreated: true, currently_untreated: true,
    answer: value, ahi: value }] }),
  snellen: value => ({ extensions: [{ date, key: "snellen", protocol: "better_eye_best_corrected_distance",
    source: "clinical_report", unit: "decimal acuity", value }] }),
};

function member(key: string, age: number, sex: Sex, value: number): MemberEvidence {
  return { profile: { age, sex: sex === "1" ? "male" : "female", free_of_cvd_and_cancer: true },
    checkins: [{ date, smoking: "never" }], ...seeds[key](value) } as MemberEvidence;
}

/** Years a lone reading of `value` costs against the row's own reference, and that reference. */
export function loneCost(key: string, age: number, sex: Sex) {
  const spec = lookup(model.targets, key);
  if (!spec?.bar || !seeds[key]) return null;
  const evidence = member(key, age, sex, (spec.bar[0] + spec.bar[1]) / 2);
  const now = score(evidence, date), row = now?.rows[key];
  if (!now || !row || typeof row.value !== "number") return null;
  const reference = factorScale(key, row, now.age, now.sex, String)?.read(row)?.nearest;
  if (typeof reference !== "number") return null;
  const headline = (value: number) => targetHeadline(evidence, date, now.age, now.sex,
    value === row.value ? undefined : { key, value, unit: row.unit })?.value ?? NaN;
  const base = headline(reference);
  return { reference, cost: (value: number) => headline(value) - base };
}

/**
 * Walks from the reference towards `end` and answers, for a number of years, the first value where the cost
 * reaches it, and whether the cost steps over the line there. Null: it never does, as far as the engine prices
 * a value at all. Undefined: it does and then falls back, or the engine prices values on both sides of some
 * it does not, so no one zone starts there.
 */
function side(cost: (value: number) => number, reference: number, end: number) {
  const steps = 96, at = (i: number) => reference + (end - reference) * i / steps;
  const costs = Array.from({ length: steps + 1 }, (_, i) => cost(at(i)));
  const priced = costs.findIndex(Number.isNaN), last = priced < 0 ? steps : priced - 1;
  const gap = costs.some((c, i) => i > last && !Number.isNaN(c));
  return (years: number) => {
    if (gap) return undefined;
    const first = costs.findIndex((c, i) => i <= last && c >= years);
    if (first < 0) return null;
    if (costs.some((c, i) => i > first && i <= last && c < years)) return undefined;
    let inside = at(first - 1), outside = at(first), under = costs[first - 1], over = costs[first];
    for (let i = 0; i < 20; i++) {
      const mid = (inside + outside) / 2, here = cost(mid);
      if (here >= years) [outside, over] = [mid, here]; else [inside, under] = [mid, here];
    }
    return { edge: Number(outside.toPrecision(5)), stepped: over - under > STEP_YEARS };
  };
}

/** The span the probe covers: the model's bar, widened to hold the reference with room to draw past it. */
function span(bar: number[], references: number[]) {
  const width = bar[1] - bar[0], low = Math.min(bar[0], ...references), high = Math.max(bar[1], ...references);
  const from = low < bar[0] ? low - 0.25 * width : bar[0], to = high > bar[1] ? high + 0.25 * width : bar[1];
  return [bar[0] >= 0 ? Math.max(0, from) : from, to].map(v => Number(v.toPrecision(6)));
}

function zoneEdges(lone: ReturnType<typeof loneCost>, [from, to]: number[]) {
  if (!lone) return null;
  const none = () => null;
  const below = from === lone.reference ? none : side(lone.cost, lone.reference, from);
  const above = to === lone.reference ? none : side(lone.cost, lone.reference, to);
  const found = [below(HEALTHY_YEARS), above(HEALTHY_YEARS), below(OFF_YEARS), above(OFF_YEARS)];
  if (found.includes(undefined)) return null;
  return { edges: found.map(hit => hit?.edge ?? null) as ZoneEdges, stepped: found.some(hit => hit?.stepped) };
}

export function probeZones(): ZoneFile {
  const sexes: Sex[] = ["1", "2"], { min_age, max_age } = model.policy.protocol;
  // Every second year, on the odd years the model's own age knots fall on, so no straight line between two of
  // them crosses a knot. The first and the last stand for the year past them.
  const ages = Array.from({ length: (max_age - min_age) / 2 }, (_, i) => min_age + 1 + 2 * i);
  const keys: ZoneFile["keys"] = {};
  for (const [key, spec] of Object.entries(model.targets)) {
    if (!seeds[key] || !spec.bar || "choices" in spec || spec.role !== "signal" || spec.edges[0] !== spec.edges[1]) continue;
    // A reading the engine takes only at some ages has an entry at those ages alone.
    const [men, women] = sexes.map(sex => ages.map(age => loneCost(key, age, sex)));
    const references = [...men, ...women].flatMap(lone => lone ? [lone.reference] : []);
    if (!references.length) continue;
    const range = span(spec.bar, references);
    const [his, hers] = [men, women].map(lones => lones.map(lone => zoneEdges(lone, range)));
    const edges = (found: typeof his) => found.map(zone => zone?.edges ?? null);
    keys[key] = { span: range, ...([...his, ...hers].some(zone => zone?.stepped) && { stepped: true as const }),
      1: edges(his), 2: edges(hers) };
  }
  return { model: MODEL_VERSION, years: [HEALTHY_YEARS, OFF_YEARS], ages, keys };
}
