import type { Factor } from "./contract";
import { clamp } from "./engine/daily";
import { curveAt, interp, lookup, model, refs, type Contribution, type Scalar, type Sex } from "./engine/model";

type Bar = NonNullable<Factor["bar"]>;
type Geometry = Pick<Bar, "zones" | "labels" | "stepped">;
type Choice = { value: Scalar | null; text?: string; healthy: boolean };
interface Target {
  role: string;
  edges: (Scalar | null)[];
  engine_edges?: number[];
  bar: number[] | null;
  ticks: Scalar[];
  edge_rule?: { before_60?: number; from_60?: number; male?: number; female?: number };
  better_region?: { above?: Scalar; below?: Scalar };
  choices?: Choice[];
}
const targets: Record<string, Target> = model.targets;
type Position = { at: number; distance: number; nearest: Scalar; inRange: boolean | null };
export interface FactorScale {
  bar: Geometry | null;
  read: (row: Contribution, label?: string) => Position | null;
}

export function factorList(point: Position | null | undefined, gain: number | null, tenths: number) {
  const healthy = point ? (point.inRange ?? gain === null) : tenths <= 0;
  return healthy ? "healthy" : "needsWork";
}

function currentReference(key: string, row: Contribution, age: number, sex: Sex) {
  if ((key === "rdw" && row.target_source === "Contemporary survey median") || (key === "pulse" && row.unit === "bpm asleep"))
    return typeof row.target === "number" ? row.target : null;
  const clinical = lookup(model.clinical_ranks, key)?.[sex];
  if (clinical) {
    const bands = clinical.flatMap((q, i) => q ? [{ age: model.knots[i], median: q[2] }] : []);
    if (bands.length) return interp(age, bands.map(b => b.age), bands.map(b => b.median));
  }
  const native = refs[key];
  if (native) return curveAt(age, native.ref[sex], r => [r.q[2]])?.[0] ?? null;
  const coverage = lookup(model.coverage.factors, key);
  if (coverage && "refs" in coverage) {
    const bands = coverage.refs[sex];
    const center = interp(age, bands.map(b => b[0]), bands.map(b => b[1]));
    return coverage.transform === "log1p" ? Math.expm1(center) : center;
  }
  return null;
}

function choiceScale(key: string, choices: Choice[], labelFor: (value: Scalar) => string): FactorScale {
  const center = (i: number) => (i + 0.5) / choices.length;
  const healthy = choices.flatMap((c, i) => c.healthy ? [i] : []);
  function closest(i: number) {
    return healthy.reduce((best, next) => Math.abs(i - best) <= Math.abs(i - next) ? best : next);
  }
  function index(row: Contribution, label?: string) {
    let value = row.value;
    if (key === "lifting") value = row.lifting_category ?? value;
    if (key === "smoking" && row.quit) value = model.policy.protocol.smoking_codes.former;
    // Older questionnaires split these open-ended top choices more finely.
    if ((key === "home_stairs" && value === "sixteen_plus") || (key === "habitual_nap" && value === "long") ||
      (key === "tea_cups" && typeof value === "number" && value > Number(choices.at(-1)!.value)))
      return choices.length - 1;
    const exact = label && choices.findIndex(c => c.value === value && c.text === label);
    return typeof exact === "number" && exact >= 0 ? exact : choices.findIndex(c => c.value === value);
  }
  return {
    bar: {
      stepped: true,
      zones: choices.map((c, i) => ({ to: (i + 1) / choices.length,
        tone: c.healthy ? "healthy" : Math.abs(closest(i) - i) === 1 ? "near" : "off" })),
      labels: [0, choices.length - 1].map(i => ({
        at: center(i), text: choices[i].text ?? labelFor(choices[i].value!),
      })),
    },
    read(row, label) {
      const i = index(row, label);
      if (i < 0) return null;
      const target = closest(i);
      let nearest = choices[target].value!;
      if (key === "lifting" && typeof row.value === "number") {
        // The model categories start at zero, any activity, then its three frequency cutoffs.
        nearest = model.catalog.lifting.peer_comparison.active_thresholds[target - 2];
      }
      return { at: center(i), distance: Math.abs(i - target), nearest, inRange: choices[i].healthy };
    },
  };
}

/** All geometry is in the selected instrument's units until the final normalization. */
export function factorScale(key: string, row: Contribution, age: number, sex: Sex,
  labelFor: (value: Scalar) => string): FactorScale | null {
  const spec = targets[key];
  if (!spec || spec.role === "history" || spec.role === "descriptive") return null;
  if (spec.choices) return choiceScale(key, spec.choices, labelFor);
  if (!spec.bar) return null;

  let shift = 0, multiplier = 1;
  if (key === "grip" && row.unit === "kg, mean hand maximum") {
    const median = curveAt(age, model.grip_ref[sex], q => [q[2]])?.[0];
    if (median === undefined) return null;
    shift = median;
  }
  if (spec.engine_edges) multiplier = spec.engine_edges[1] / Number(spec.edges[1]);
  if (key === "steps" && /^\["steps","research_hip["|]/.test(row.series ?? ""))
    multiplier = 1 / model.daily.watch_count_ratio;
  const inUnits = (v: number) => v * multiplier + shift;
  const edge = (v: Scalar | null, open: number) => {
    if (v === null) return open;
    if (typeof v === "number") return inUnits(v);
    if (v === "current reference") return currentReference(key, row, age, sex);
    const rule = spec.edge_rule;
    if (rule?.before_60 !== undefined && rule.from_60 !== undefined)
      return inUnits(age < 60 ? rule.before_60 : rule.from_60);
    return rule?.[sex === "1" ? "male" : "female"] ?? null;
  };
  const low = edge(spec.edges[0], -Infinity), high = edge(spec.edges[1], Infinity);
  if (low === null || high === null) return null;
  return continuousScale(low, high, spec.bar.map(inUnits), spec.ticks.map(Number).map(inUnits), spec.better_region, labelFor);
}

function continuousScale(low: number, high: number, range: number[], ticks: number[], direction: Target["better_region"],
  labelFor: (value: Scalar) => string): FactorScale {
  const [start, end] = range;
  const at = (v: number) => clamp((v - start) / (end - start), 0, 1);
  const point = low === high;
  const band = point ? pointBand(low, start, end, direction) : [low, high];
  return {
    bar: band && continuousBar(band, low, high, range, ticks, at, labelFor),
    read(r) {
      if (typeof r.value !== "number") return null;
      const nearest = clamp(r.value, low, high);
      return { at: at(r.value), distance: Math.abs(r.value - nearest), nearest, inRange: point ? null : r.value === nearest };
    },
  };
}

function pointBand(point: number, start: number, end: number, direction: Target["better_region"]) {
  if (point < start || point > end) return null;
  if (direction?.above !== undefined) return [point, Infinity];
  if (direction?.below !== undefined) return [-Infinity, point];
  const width = 0.06 * (end - start);
  if (point === start) return [start, start + width];
  if (point === end) return [end - width, end];
  return null;
}

function barLabels(edges: number[], nearby: number[], at: (value: number) => number, labelFor: (value: Scalar) => string) {
  const labels: Bar["labels"] = [];
  for (const v of [...edges, ...nearby]) {
    if (!Number.isFinite(v)) continue;
    const position = at(v);
    if (labels.every(label => Math.abs(label.at - position) >= 0.12 - Number.EPSILON))
      labels.push({ at: position, text: labelFor(v) });
    if (labels.length === 3) break;
  }
  return labels.sort((a, b) => a.at - b.at);
}

function continuousBar([low, high]: number[], targetLow: number, targetHigh: number, [start, end]: number[],
  ticks: number[], at: (value: number) => number, labelFor: (value: Scalar) => string): Geometry | null {
  if (at(high) - at(low) < 0.04) return null;
  const nearLow = Number.isFinite(low) ? ticks.filter(t => t < targetLow).at(-1) ?? start : start;
  const nearHigh = Number.isFinite(high) ? ticks.find(t => t > targetHigh) ?? end : end;
  const boundaries = [...new Set([nearLow, low, high, nearHigh, end].map(v => clamp(v, start, end)))]
    .filter(v => v > start).sort((a, b) => a - b);
  let left = start;
  const zones = boundaries.map((right): Bar["zones"][number] => {
    const mid = (left + right) / 2;
    left = right;
    return { to: at(right), tone: mid >= low && mid <= high ? "healthy" : mid >= nearLow && mid <= nearHigh ? "near" : "off" };
  });
  const nearby = [low > start ? nearLow : NaN, high < end ? nearHigh : NaN];
  return { stepped: false, zones, labels: barLabels([targetLow, targetHigh], nearby, at, labelFor) };
}
