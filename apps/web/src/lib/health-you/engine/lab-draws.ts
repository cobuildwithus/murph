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

export function labDraw(row: Observation, value: number | null) {
  const raw = String(row.collected_at ?? "");
  const instant = labInstant(raw);
  const reported = String(row.report_timestamp ?? row.reported_at ?? "");
  const collected = instant || raw;
  // Revision grouping accepts date-only legacy identifiers. Pairing two analytes needs a draw or an instant.
  const sample = String(row.panel_id || row.draw_id || instant);
  return {
    date: rowDay(row),
    collected,
    instant,
    sample,
    specimen: sample || collected,
    reported: labInstant(reported) || reported,
    revision: number(row.revision) ?? 0,
    value,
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

// Resolve corrections within each specimen before choosing an acquisition date.
export function resolvedDraws(rows: LabDraw[]) {
  const groups = new Map<string, LabDraw[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.date, row.specimen || row.date]);
    const group = groups.get(key);
    const order = group
      ? row.revision - group[0].revision || row.reported.localeCompare(group[0].reported)
      : 1;
    if (order > 0) groups.set(key, [row]);
    else if (order === 0) group!.push(row);
  }
  return [...groups.values()].flatMap((group) => {
    const row = group[0];
    return row.value !== null && group.every((r) => r.value === row.value && r.collected === row.collected)
      ? group
      : [];
  });
}
export function latestDraw(rows: LabDraw[], requireSameSpecimen = false) {
  const sorted = resolvedDraws(rows).sort(
    (a, b) => b.date.localeCompare(a.date) || b.collected.localeCompare(a.collected),
  );
  const first = sorted[0];
  if (!first) return null;
  const tied = sorted.filter((r) => r.date === first.date && r.collected === first.collected);
  return tied.every((r) => r.value === first.value && (!requireSameSpecimen || r.specimen === first.specimen))
    ? first
    : null;
}
