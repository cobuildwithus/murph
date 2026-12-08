import type { Factor } from "./contract";
import { clamp } from "./engine/daily";
import { curveAt, interp, lookup, model, refs, type Contribution, type Scalar, type Sex } from "./engine/model";
import zones from "./factor-zones.json";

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
/** `distance` is to the healthy zone, for trends. `nearest` is the healthy value one change of the member's reaches. */
type Position = { at: number; distance: number; nearest: Scalar | null; inRange: boolean | null };
/** What the engine charges a lone reading, behind a bar the target could not draw. */
export interface Priced {
  /** Each value where the cost rounds to a tenth of a year or to a year, and the way from there that costs more. */
  lines: { value: number; years: number; away: 1 | -1 }[];
  /** The engine prices the reading in steps, so its cost jumps over a line instead of climbing through it. */
  stepped: boolean;
}
export interface FactorScale {
  bar: Geometry | null;
  priced?: Priced;
  /** The bar is the member's own lab's range, not the model's. */
  lab?: true;
  read: (row: Contribution, label?: string) => Position | null;
}
/** The member's own lab's range for a reading. A side the lab leaves open is null. */
export interface LabLimits {
  low: number | null;
  high: number | null;
}
/** Healthy from and to, then where a year is lost below and above. Null: not reached on that side. */
type Edges = (number | null)[];
type PricedEdges = { edges: Edges; stepped: boolean };

/**
 * A range decides by position. A single point is healthy on its better side; past it, the member is in
 * Needs work only when that costs them years. A reading the member's own lab flags high or low is never healthy,
 * whatever the model charges for it.
 */
export function factorList(point: Position | null | undefined, costs: boolean, tenths: number, flagged = false) {
  // A row whose years round to nothing and that has nothing to gain asks for no work, wherever its target puts it:
  // what else the member holds can cap its cost or take it away.
  const free = tenths === 0 && !costs;
  const healthy = !flagged && (free || (point ? (point.inRange ?? (point.distance === 0 || !costs)) : tenths <= 0));
  return healthy ? "healthy" : "needsWork";
}

/** The bar is drawn only when its dot says the same thing as the row's list. */
export function barAgrees(bar: Pick<Bar, "zones">, at: number, list: "healthy" | "needsWork") {
  // A dot on the line between two zones belongs to both.
  return bar.zones.some((zone, i) => at >= (bar.zones[i - 1]?.to ?? 0) - 1e-9 && at <= zone.to + 1e-9
    && (zone.tone === "healthy") === (list === "healthy"));
}

/**
 * A bar drawn from what the engine charges also says how much: its dot is in the off zone when the member's
 * own row costs a year or more, and only then. The rest of what a member holds can cap or move a cost, so
 * this is asked of each row.
 */
export function severityAgrees(bar: Pick<Bar, "zones">, at: number, years: number) {
  return bar.zones.some((zone, i) => at >= (bar.zones[i - 1]?.to ?? 0) - 1e-9 && at <= zone.to + 1e-9
    && zone.tone !== "healthy" && (zone.tone === "off") === (years >= zones.years[1]));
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

/**
 * All geometry is in the selected instrument's units until the final normalization. With `lab`, the bar is the
 * member's own lab's range for the reading.
 */
export function factorScale(key: string, row: Contribution, age: number, sex: Sex,
  labelFor: (value: Scalar) => string, lab?: LabLimits): FactorScale | null {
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
  // The engine was asked about a lone reading in the model's own units.
  const priced = low === high && shift === 0 && multiplier === 1 ? pricedEdges(key, age, sex) : null;
  return continuousScale(low, high, spec.bar.map(inUnits), spec.ticks.map(Number).map(inUnits), spec.better_region, labelFor, priced,
    lab, row.value);
}

/**
 * Where a lone reading starts to cost, for this age and sex. `factor-zones.json` holds the engine's answer
 * every second year of age. Between two of them an edge is read off a straight line. The nearer year stands
 * instead where the engine prices the reading in steps, since its edges sit only on those steps, and where an
 * edge is there at one age and not the other.
 */
function pricedEdges(key: string, age: number, sex: Sex): PricedEdges | null {
  const zone = lookup(zones.keys as Record<string, { stepped?: boolean; "1": (Edges | null)[]; "2": (Edges | null)[] }>, key);
  if (!zone) return null;
  const years = clamp((age - zones.ages[0]) / (zones.ages[1] - zones.ages[0]), 0, zones.ages.length - 1);
  const before = zone[sex][Math.floor(years)], after = zone[sex][Math.ceil(years)], share = years - Math.floor(years);
  const stepped = zone.stepped === true;
  // At the first or last age the engine takes a reading, the one year that has it stands.
  const edges = !before || !after ? before ?? after : before.map((a, i) => {
    const b = after[i];
    return stepped || a === null || b === null ? (share < 0.5 ? a : b) : a + (b - a) * share;
  });
  return edges && { edges, stepped };
}

function pricedLines({ edges: [from, to, offBelow, offAbove], stepped }: PricedEdges): Priced {
  const [healthy, off] = zones.years;
  const line = (value: number | null, years: number, away: 1 | -1) => value === null ? [] : [{ value, years, away }];
  return { stepped,
    lines: [...line(offBelow, off, -1), ...line(from, healthy, -1), ...line(to, healthy, 1), ...line(offAbove, off, 1)] };
}

function continuousScale(low: number, high: number, range: number[], ticks: number[], direction: Target["better_region"],
  labelFor: (value: Scalar) => string, priced: PricedEdges | null, lab?: LabLimits, value?: Scalar): FactorScale {
  const point = low === high;
  const band = point ? pointBand(low, range[0], range[1], direction) : [low, high];
  // A healthy band under four percent of the bar is not drawn.
  const drawn = band && position(range)(band[1]) - position(range)(band[0]) >= 0.04 ? band : null;
  // A year or more is lost past the target's near zones, or where the engine's cost rounds to a year.
  if (lab) return labScale({ ...lab, value: Number(value) }, drawn ? offEdges(drawn, low, high, range, ticks)
    : priced?.edges.slice(2) ?? [null, null], range, labelFor);
  const listed = drawn && continuousBar(drawn, low, high, range, ticks, position(range), labelFor);
  // A bar the target cannot draw is drawn from what the engine charges, on a range grown to show its healthy side.
  const grown = listed ? null : priced && pricedRange(priced.edges, range);
  const at = position(grown ?? range);
  return {
    bar: listed ?? (grown && pricedBar(priced!.edges, grown, at, labelFor)),
    ...(grown && { priced: pricedLines(priced!) }),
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

function position([start, end]: number[]) {
  return (v: number) => clamp((v - start) / (end - start), 0, 1);
}

/** The share of a priced bar its end zones get: main's four percent, and a hair so it still measures that. */
const ROOM = 0.04 + 1e-9;

/**
 * The range a priced bar is drawn on: the target's own, grown at an end whose zone would be under four
 * percent of the bar. It never grows past zero, and a healthy band with a cost on both sides keeps four
 * percent of what is drawn. Null: nothing honest to draw.
 */
function pricedRange([from, to, offBelow, offAbove]: Edges, [start, end]: number[]) {
  if (!onScale(from, to, start, end)) return null;
  // Each end zone runs to the first edge from that end.
  const [low, high] = withRoom(offBelow ?? from ?? to!, offAbove ?? to ?? from!, start, end);
  if (low < 0 && start >= 0) return null;
  return from !== null && to !== null && to - from < 0.04 * (high - low) ? null : [low, high];
}

/** A healthy edge is labelled, so it has to sit on the scale with something on its other side. */
function onScale(from: number | null, to: number | null, start: number, end: number) {
  if (from === null) return to !== null && to < end;
  if (to === null) return from > start;
  return from >= start && to <= end;
}

/** Moves an end out until the zone that runs to `first`, or from `last`, has its share of the range. */
function withRoom(first: number, last: number, start: number, end: number) {
  let low = start, high = end;
  const short = (zone: number) => zone < 0.04 * (high - low);
  if (short(first - low)) low = (first - ROOM * high) / (1 - ROOM);
  if (short(high - last)) high = (last - ROOM * low) / (1 - ROOM);
  // Moving the far end can leave the near one short again. Then each takes its share of the whole.
  if (short(first - low)) {
    const room = ROOM * (last - first) / (1 - 2 * ROOM);
    [low, high] = [first - room, last + room];
  }
  return [low, high];
}

/** Healthy where a lone reading's cost rounds to no tenth, off where it rounds to a year or more, near between. */
function pricedBar(edges: Edges, [start, end]: number[], at: (value: number) => number,
  labelFor: (value: Scalar) => string): Geometry {
  const [from, to, offBelow, offAbove] = edges.map((edge, i) => edge ?? (i % 2 ? Infinity : -Infinity));
  const cuts = [...new Set([offBelow, from, to, offAbove, end].map(v => clamp(v, start, end)))]
    .filter(v => v > start).sort((a, b) => a - b);
  let left = start;
  const zones = cuts.map((right): Bar["zones"][number] => {
    const mid = (left + right) / 2;
    left = right;
    return { to: at(right), tone: mid >= from && mid <= to ? "healthy" : mid >= offBelow && mid <= offAbove ? "near" : "off" };
  });
  // From 100 a decimal means nothing to a member, so a label that would read 100 or more is a whole number inside
  // the healthy band, where that number sits.
  const whole = (v: number, round: (v: number) => number) => Math.round(v * 10) >= 1000 ? round(v) : v;
  const marks = [whole(from, Math.ceil), whole(to, Math.floor)].filter(Number.isFinite);
  // A band with room for two labels where they sit reads as a range. A narrower one is marked once, at its middle.
  const labels = marks.length === 2 && at(marks[1]) - at(marks[0]) < 0.12 ? [whole((from + to) / 2, Math.round)] : marks;
  return { stepped: false, zones, labels: barLabels(labels, at, labelFor) };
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

/** Where a target's near zones end on each side. Off lies past them. */
function nearEdges([low, high]: number[], targetLow: number, targetHigh: number, [start, end]: number[], ticks: number[]) {
  return [Number.isFinite(low) ? ticks.filter(t => t < targetLow).at(-1) ?? start : start,
    Number.isFinite(high) ? ticks.find(t => t > targetHigh) ?? end : end];
}

/** Where a target's bar turns off on each side, or null where it has no off zone. */
function offEdges(band: number[], targetLow: number, targetHigh: number, range: number[], ticks: number[]) {
  const [nearLow, nearHigh] = nearEdges(band, targetLow, targetHigh, range, ticks);
  return [nearLow > range[0] ? nearLow : null, nearHigh < range[1] ? nearHigh : null];
}

/**
 * A lab result's bar where the member's own lab gives a range. Healthy is exactly that range, open to the bar's end
 * on a side the lab leaves open. Outside it is near, and off only past the model's own line for a year or more where
 * that lies on or past the lab's limit on its side. The bar spans the target's range, grown to hold the reading and to give
 * each end zone four percent of it, and never below zero. Its labels are the lab's limits, placed at them. Where the
 * two would crowd, the one nearer the reading stays.
 */
function labScale({ low, high, value }: LabLimits & { value: number }, [offBelow, offAbove]: (number | null)[],
  span: number[], labelFor: (value: Scalar) => string): FactorScale {
  const off = [low !== null && offBelow !== null && offBelow <= low ? offBelow : null,
    high !== null && offAbove !== null && offAbove >= high ? offAbove : null];
  const cuts = [off[0], low, high, off[1]].filter((v): v is number => v !== null);
  const [grown, end] = withRoom(Math.min(...cuts), Math.max(...cuts), Math.min(span[0], value), Math.max(span[1], value));
  const start = span[0] >= 0 ? Math.max(grown, 0) : grown;
  const at = position([start, end]), [from, to] = [low ?? -Infinity, high ?? Infinity];
  let left = start;
  const zones = [...new Set([...cuts, end].map(v => clamp(v, start, end)))].filter(v => v > start).sort((a, b) => a - b)
    .map((right): Bar["zones"][number] => {
      const mid = (left + right) / 2;
      left = right;
      return { to: at(right), tone: mid >= from && mid <= to ? "healthy" : mid < (off[0] ?? -Infinity) || mid > (off[1] ?? Infinity) ? "off" : "near" };
    });
  return {
    lab: true,
    bar: { stepped: false, zones, labels: barLabels(value - from > to - value ? [to, from] : [from, to], at, labelFor) },
    read(r) {
      if (typeof r.value !== "number") return null;
      const nearest = clamp(r.value, from, to);
      return { at: at(r.value), distance: Math.abs(r.value - nearest), nearest, inRange: r.value === nearest };
    },
  };
}

function continuousBar([low, high]: number[], targetLow: number, targetHigh: number, [start, end]: number[],
  ticks: number[], at: (value: number) => number, labelFor: (value: Scalar) => string): Geometry {
  const [nearLow, nearHigh] = nearEdges([low, high], targetLow, targetHigh, [start, end], ticks);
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
