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
/** The thinnest healthy zone a bar draws, as a share of its width. */
const HEALTHY_WIDTH = 0.04;
/** The healthy zone drawn on a point that has no better side. */
const POINT_WIDTH = 0.06;
/** `distance` is to the healthy zone, for trends. `nearest` is the healthy value one change of the member's reaches. */
type Position = { at: number; distance: number; nearest: Scalar | null; inRange: boolean | null };
export interface FactorScale {
  bar: Geometry | null;
  read: (row: Contribution, label?: string) => Position | null;
}

/**
 * A range decides by position. A single point is healthy on its better side; past it, the member is in
 * Needs work only when that costs them years.
 */
export function factorList(point: Position | null | undefined, costs: boolean, tenths: number) {
  const healthy = point ? (point.inRange ?? (point.distance === 0 || !costs)) : tenths <= 0;
  return healthy ? "healthy" : "needsWork";
}

/** The bar is drawn only when its dot says the same thing as the row's list. */
export function barAgrees(bar: Pick<Bar, "zones">, at: number, list: "healthy" | "needsWork") {
  // A dot on the line between two zones belongs to both.
  return bar.zones.some((zone, i) => at >= (bar.zones[i - 1]?.to ?? 0) - 1e-9 && at <= zone.to + 1e-9
    && (zone.tone === "healthy") === (list === "healthy"));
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
  function closest(i: number, options = healthy) {
    return options.reduce((best, next) => Math.abs(i - best) <= Math.abs(i - next) ? best : next);
  }
  // A joint answer ("weekly visits, lives alone") moves by its first question only. The rest has its own row.
  const codes = Object.entries(lookup(model.evidence.derivations, key)?.codes ?? {});
  const rest = (i: number) => codes.find(([, code]) => code === choices[i].value)?.[0].split("|").slice(1).join("|");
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
      const reachable = healthy.filter(h => rest(h) === rest(i));
      let nearest = reachable.length ? choices[closest(i, reachable)].value : null;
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
  // Photo-credited step goals and hip counters score on the research scale, not a wrist's.
  if (key === "steps" && (row.reference === "verified monthly lower bound" || /^\["steps","research_hip["|]/.test(row.series ?? "")))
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
  return continuousScale(low, high, spec.bar.map(inUnits), thresholds(spec).map(inUnits), spec.better_region, labelFor);
}

/**
 * The ticks that say where near ends and off begins. The model lays a current reference's ticks along the
 * axis, not around a reference that moves with age and sex. With no better side to say which way is worse,
 * those set no threshold: both sides of the reference are near.
 */
function thresholds(spec: Target) {
  return spec.edges[0] === "current reference" && !spec.better_region ? [] : spec.ticks.map(Number);
}

function continuousScale(low: number, high: number, range: number[], ticks: number[], direction: Target["better_region"],
  labelFor: (value: Scalar) => string): FactorScale {
  const [start, end] = range;
  const at = (v: number) => clamp((v - start) / (end - start), 0, 1);
  const point = low === high;
  const band = point ? pointBand(low, range, direction) : [low, high];
  return {
    bar: continuousBar(band, low, high, range, ticks, at, labelFor),
    read(r) {
      if (typeof r.value !== "number") return null;
      const nearest = clamp(r.value, low, high);
      // The healthy side of a point is the direction its research names, whether or not the bar can draw it.
      const from = point && direction?.below !== undefined ? -Infinity : low;
      const to = point && direction?.above !== undefined ? Infinity : high;
      return { at: at(r.value), distance: Math.abs(r.value - clamp(r.value, from, to)), nearest,
        inRange: point ? null : r.value === nearest };
    },
  };
}

/**
 * A point's healthy zone. A named better side runs from the point to that end of the bar, and is drawn at
 * the thinnest width a bar draws when it is thinner than that or the point lies past that end. With no
 * better side, the zone sits on the point at its own width, kept inside the bar.
 */
function pointBand(point: number, [start, end]: number[], direction: Target["better_region"]) {
  const thinnest = HEALTHY_WIDTH * (end - start);
  if (direction?.above !== undefined) return [Math.min(point, end - thinnest), Infinity];
  if (direction?.below !== undefined) return [-Infinity, Math.max(point, start + thinnest)];
  const width = POINT_WIDTH * (end - start);
  const low = clamp(point - width / 2, start, end - width);
  return [low, low + width];
}

/** Only where healthy starts and ends: a number anywhere else on the bar means nothing to a member. */
function barLabels(edges: number[], at: (value: number) => number, labelFor: (value: Scalar) => string) {
  const labels: Bar["labels"] = [];
  for (const v of edges) {
    if (!Number.isFinite(v)) continue;
    const position = at(v);
    if (labels.every(label => Math.abs(label.at - position) >= 0.12 - Number.EPSILON))
      labels.push({ at: position, text: labelFor(v) });
  }
  return labels.sort((a, b) => a.at - b.at);
}

function continuousBar([low, high]: number[], targetLow: number, targetHigh: number, [start, end]: number[],
  ticks: number[], at: (value: number) => number, labelFor: (value: Scalar) => string): Geometry | null {
  // The width is a difference of two rounded positions, so it is compared with a hair of slack.
  if (at(high) - at(low) < HEALTHY_WIDTH - 1e-9) return null;
  const nearLow = Number.isFinite(low) ? ticks.filter(t => t < low).at(-1) ?? start : start;
  const nearHigh = Number.isFinite(high) ? ticks.find(t => t > high) ?? end : end;
  const boundaries = [...new Set([nearLow, low, high, nearHigh, end].map(v => clamp(v, start, end)))]
    .filter(v => v > start).sort((a, b) => a - b);
  let left = start;
  const zones = boundaries.map((right): Bar["zones"][number] => {
    const mid = (left + right) / 2;
    left = right;
    return { to: at(right), tone: mid >= low && mid <= high ? "healthy" : mid >= nearLow && mid <= nearHigh ? "near" : "off" };
  });
  return { stepped: false, zones, labels: barLabels([targetLow, targetHigh], at, labelFor) };
}
