import { isWholeBloodSpecimen } from "@murphai/health-metrics";
import { normalizeStrictIsoTimestamp } from "@murphai/contracts/time";
import { number, rowDay, type Observation } from "./model";

const cellularBloodMarkers = new Set(["rdw", "hemoglobin", "mcv", "platelets", "lymph"]);

export function comparableLabSpecimen(key: string, specimen: unknown) {
  if (specimen == null) return true;
  if (key === "wbc") return isWholeBloodSpecimen(specimen);
  const material = typeof specimen === "string" ? specimen.trim().toLowerCase() : "";
  return !cellularBloodMarkers.has(key) || (material !== "serum" && material !== "plasma");
}

function labInstant(stamp: string) {
  return stamp.includes("T") ? (normalizeStrictIsoTimestamp(stamp) ?? "") : "";
}

/** The app's verdict for a result, behind its High and Low words. Any other value says nothing. */
export type RangeFlag = "high" | "low" | "normal";
function rangeFlag(row: Observation): RangeFlag | null {
  const flag = row.range_flag;
  return flag === "high" || flag === "low" || flag === "normal" ? flag : null;
}

export function labDraw(row: Observation, value: number | null) {
  const raw = String(row.collected_at ?? "");
  const instant = labInstant(raw);
  const date = rowDay(row);
  const reported = String(row.report_timestamp ?? row.reported_at ?? "");
  const collected = instant || raw;
  const sample = String(row.panel_id || row.draw_id || instant);
  return {
    date,
    aliasInstant: date === raw.slice(0, 10) ? instant : "",
    collected,
    instant,
    sample,
    reported: labInstant(reported) || reported,
    revision: number(row.revision) ?? 0,
    value,
    flag: rangeFlag(row),
    /** The model worked this value out from other results, so no record holds it. */
    workedOut: false,
  };
}
export type LabDraw = ReturnType<typeof labDraw>;

export function sameLabSample(a: LabDraw | undefined, b: LabDraw | undefined) {
  if (!a?.sample || a.sample !== b?.sample) return false;
  return a.instant && b.instant ? a.instant === b.instant : a.date === b.date;
}

export function collectedAfter(a: LabDraw, b: LabDraw) {
  return a.instant && b.instant ? a.instant > b.instant : a.date > b.date;
}

// A sample can be exported on two calendar dates when the same instant is rendered with different offsets.
export function labSamples<T extends LabDraw>(rows: T[]): T[][] {
  const parents = new Map<string, string>();
  function root(key: string) {
    let parent = parents.get(key);
    while (parent !== undefined) {
      const next = parents.get(parent) ?? parent;
      parents.set(key, next);
      key = next;
      parent = parents.get(key);
    }
    return key;
  }

  // An amended or withdrawn row still links every spelling of its sample.
  const local = rows.map((row) => JSON.stringify([row.date, row.sample]));
  for (const [i, row] of rows.entries()) {
    if (!row.aliasInstant) continue;
    const clock = root(JSON.stringify([row.sample, row.aliasInstant, "instant"]));
    const day = root(local[i]);
    if (clock !== day) parents.set(clock, day);
  }

  const samples = new Map<string, T[]>();
  for (const [i, row] of rows.entries()) {
    const id = root(local[i]);
    const group = samples.get(id);
    if (group) group.push(row);
    else samples.set(id, [row]);
  }
  return [...samples.values()];
}

export function resolvedSample<T extends LabDraw>(group: T[]): T[] {
  const sorted = [...group].sort((a, b) => b.revision - a.revision || b.reported.localeCompare(a.reported));
  const latest = sorted[0];
  if (!latest || latest.value === null) return [];
  const equal = sorted.filter((row) => row.revision === latest.revision && row.reported === latest.reported);
  return equal.every((row) => row.value === latest.value && row.instant === latest.instant) ? equal : [];
}

export function resolvedDraws<T extends LabDraw>(rows: T[]) {
  return labSamples(rows).flatMap(resolvedSample);
}

function maximum<T extends LabDraw>(rows: T[], field: "date" | "instant") {
  const max = rows.reduce((value, row) => row[field] > value ? row[field] : value, "");
  return rows.filter((row) => row[field] === max);
}

// A date-only draw supersedes a timed draw only on a strictly later recorded day.
export function latestAcquisitions<T extends LabDraw>(rows: T[], requireSameSpecimen = false) {
  const timed = maximum(rows.filter((row) => row.instant), "instant");
  const dated = maximum(rows.filter((row) => !row.instant), "date");
  const timedDay = maximum(timed, "date")[0]?.date ?? "";
  const winners = dated.length && dated[0].date > timedDay ? dated : timed;
  const first = winners[0];
  if (!first) return [];
  return winners.every((row) => row.value === first.value && (!requireSameSpecimen || row.sample === first.sample))
    ? winners
    : [];
}

export function representativeDraw<T extends LabDraw>(rows: T[]) {
  const latestDay = maximum(rows, "date");
  return latestDay.find((row) => row.aliasInstant) ?? latestDay[0] ?? null;
}

export function latestDraw<T extends LabDraw>(rows: T[], requireSameSpecimen = false) {
  return latestReading(rows, requireSameSpecimen).draw;
}

/**
 * What a blood row's own result says to the rule that a flagged result earns no years: the value it holds, whether
 * the app flags it high or low, and whether the model worked it out. A row the model works out is read against
 * `row_ranges` instead.
 */
export type RowReading = { value: number; flagged: boolean } | "workedOut";

/**
 * The newest valid draw and what its tied copies say. The copies that carry a verdict must all carry the same one;
 * a copy that says nothing is ignored.
 */
export function latestReading<T extends LabDraw>(rows: T[], requireSameSpecimen = false) {
  const winners = latestAcquisitions(resolvedDraws(rows), requireSameSpecimen);
  const draw = representativeDraw(winners);
  if (!draw || draw.value === null) return { draw };
  const verdicts = new Set(winners.flatMap((row) => (row.flag ? [row.flag] : [])));
  const reading: RowReading = winners.every((row) => row.workedOut)
    ? "workedOut"
    : { value: draw.value, flagged: verdicts.size === 1 && !verdicts.has("normal") };
  return { draw, reading };
}
