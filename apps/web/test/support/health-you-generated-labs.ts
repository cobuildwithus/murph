/**
 * Synthetic inputs for the You tab's cross-screen checks: seeded lab reports in the shape the browser replica
 * publishes them, and the reference personas with made-up lab ranges. Everything here is made up.
 */
import { normalizeLabResultMetricValue, normalizeUnit, resolveLabResultMetricDefinition } from "@murphai/health-metrics";
import type { BrowserVaultReplica, BrowserVaultMetricRow } from "@murphai/query/browser";
import { adapt } from "../../src/lib/health-you/engine/feeds";
import { fields, lookup, model, offset, released, type Observation } from "../../src/lib/health-you/engine/model";
import { labFlag, type LabBounds, type YouInputs } from "../../src/lib/health-you/evidence";
import { markerSystem, youLabel } from "../../src/lib/health-you/labels";
import { labVerdict } from "../../src/lib/health-you/typical-ranges";
import { withLabVerdicts } from "../../src/lib/health-you/views";

type LabRow = BrowserVaultReplica["labResultRows"][number];

// ---------------------------------------------------------------------------------------------------------------
// A seeded generator.
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    pick: <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)],
    between: (low: number, high: number) => low + next() * (high - low),
  };
}
type Rng = ReturnType<typeof prng>;

/** A result Murph's catalog knows, in its US unit, with a made-up lab range and how members usually spread around it. */
interface Analyte {
  keys: string[];
  unit: string;
  low?: number;
  high?: number;
  mid: number;
  spread: number;
  decimals: number;
  /** Another unit labs report it in, and how many of those make one US unit. */
  si?: { unit: string; per: number };
  /** Other ways labs write the unit. */
  spellings?: string[];
}
export const ANALYTES: Analyte[] = [
  { keys: ["creatinine"], unit: "mg/dL", low: 0.7, high: 1.3, mid: 1, spread: 0.35, decimals: 2, si: { unit: "umol/L", per: 88.4 } },
  { keys: ["egfr", "egfr-ckd-epi"], unit: "mL/min/1.73m2", low: 60, mid: 82, spread: 28, decimals: 0 },
  { keys: ["ldl-c", "ldl-calculated", "ldl-chol-calc-nih"], unit: "mg/dL", high: 100, mid: 112, spread: 38, decimals: 0,
    si: { unit: "mmol/L", per: 0.02586 }, spellings: ["mg/dL (calc)"] },
  { keys: ["non-hdl-cholesterol"], unit: "mg/dL", high: 130, mid: 140, spread: 40, decimals: 0, spellings: ["mg/dL (calc)"] },
  { keys: ["total-cholesterol"], unit: "mg/dL", high: 200, mid: 195, spread: 40, decimals: 0, si: { unit: "mmol/L", per: 0.02586 } },
  { keys: ["hdl-c"], unit: "mg/dL", low: 40, mid: 55, spread: 16, decimals: 0 },
  { keys: ["triglycerides"], unit: "mg/dL", high: 150, mid: 120, spread: 60, decimals: 0 },
  { keys: ["glucose"], unit: "mg/dL", low: 65, high: 99, mid: 94, spread: 14, decimals: 0, si: { unit: "mmol/L", per: 0.0555 } },
  { keys: ["insulin"], unit: "mIU/L", low: 2.6, high: 24.9, mid: 9, spread: 7, decimals: 1 },
  { keys: ["hba1c"], unit: "%", high: 5.7, mid: 5.5, spread: 0.5, decimals: 1 },
  { keys: ["hs-crp"], unit: "mg/L", high: 3, mid: 1.4, spread: 1.6, decimals: 1 },
  { keys: ["albumin"], unit: "g/dL", low: 3.6, high: 5.1, mid: 4.4, spread: 0.45, decimals: 1 },
  { keys: ["total-globulin"], unit: "g/dL", low: 1.9, high: 3.7, mid: 2.6, spread: 0.6, decimals: 1 },
  { keys: ["total-protein"], unit: "g/dL", low: 6.1, high: 8.1, mid: 7, spread: 0.6, decimals: 1 },
  { keys: ["white-blood-cell-count"], unit: "Thousand/uL", low: 3.8, high: 10.8, mid: 6.4, spread: 2.2, decimals: 1,
    spellings: ["10^3/uL", "x10^9/L"] },
  { keys: ["red-blood-cell-count"], unit: "Million/uL", low: 4.2, high: 5.8, mid: 4.8, spread: 0.5, decimals: 2, spellings: ["10^6/uL"] },
  { keys: ["hemoglobin"], unit: "g/dL", low: 13.2, high: 17.1, mid: 14.6, spread: 1.4, decimals: 1 },
  { keys: ["platelet-count"], unit: "Thousand/uL", low: 140, high: 400, mid: 250, spread: 70, decimals: 0 },
  { keys: ["red-cell-distribution-width"], unit: "%", low: 11, high: 15, mid: 13, spread: 1.3, decimals: 1 },
  { keys: ["mean-corpuscular-volume"], unit: "fL", low: 80, high: 100, mid: 90, spread: 6, decimals: 1 },
  { keys: ["lymphocyte-percentage"], unit: "%", low: 20, high: 45, mid: 31, spread: 9, decimals: 1 },
  { keys: ["alkaline-phosphatase"], unit: "U/L", low: 36, high: 130, mid: 75, spread: 30, decimals: 0 },
  { keys: ["alt"], unit: "U/L", low: 9, high: 46, mid: 25, spread: 14, decimals: 0 },
  { keys: ["ast"], unit: "U/L", low: 10, high: 40, mid: 24, spread: 10, decimals: 0 },
  { keys: ["ggt"], unit: "U/L", low: 3, high: 70, mid: 25, spread: 20, decimals: 0 },
  { keys: ["blood-urea-nitrogen"], unit: "mg/dL", low: 7, high: 25, mid: 15, spread: 5, decimals: 0 },
  { keys: ["sodium"], unit: "mmol/L", low: 135, high: 146, mid: 140, spread: 3, decimals: 0 },
  { keys: ["potassium"], unit: "mmol/L", low: 3.5, high: 5.3, mid: 4.3, spread: 0.45, decimals: 1 },
  { keys: ["calcium"], unit: "mg/dL", low: 8.6, high: 10.3, mid: 9.5, spread: 0.5, decimals: 1 },
  { keys: ["apob"], unit: "mg/dL", high: 90, mid: 88, spread: 25, decimals: 0 },
  { keys: ["lipoprotein-a"], unit: "nmol/L", high: 75, mid: 50, spread: 60, decimals: 0 },
  { keys: ["ferritin"], unit: "ng/mL", low: 38, high: 380, mid: 140, spread: 110, decimals: 0 },
  { keys: ["vitamin-d"], unit: "ng/mL", low: 30, high: 100, mid: 36, spread: 14, decimals: 0 },
  { keys: ["uric-acid"], unit: "mg/dL", low: 4, high: 8, mid: 5.8, spread: 1.4, decimals: 1 },
  { keys: ["iron"], unit: "mcg/dL", low: 50, high: 180, mid: 95, spread: 35, decimals: 0 },
  { keys: ["homocysteine"], unit: "umol/L", high: 15, mid: 10, spread: 4, decimals: 1 },
  { keys: ["free-t4"], unit: "ng/dL", low: 0.8, high: 1.8, mid: 1.2, spread: 0.25, decimals: 2 },
  { keys: ["total-testosterone"], unit: "ng/dL", low: 250, high: 1100, mid: 520, spread: 200, decimals: 0 },
];

export const today = "2032-03-01", clock = new Date("2032-03-02T03:15:00Z");

/** The replica's lab row for a result, normalized as the replica normalizes it (browser-replica/lab-results.ts). */
function labRow(metricKey: string, unit: string, value: number | null, extra: Partial<LabRow>): LabRow {
  const def = resolveLabResultMetricDefinition(metricKey);
  const normalized = value === null ? null : normalizeLabResultMetricValue({ metricKey: def?.key ?? metricKey, unit, value });
  const raw = def === null || def.canonicalUnit === null;
  const comparable = value === null ? null : (normalized?.canonicalValue ?? (raw ? value : null));
  const comparableUnit = comparable === null ? null : (normalized?.canonicalUnit ?? (raw ? normalizeUnit(unit) : null));
  const specimenKind = extra.specimenKind ?? null;
  // A white count from anything but whole blood keeps its reading but no comparable value.
  const incompatible = def?.key === "white-blood-cell-count" && extra.specimenKind !== undefined && specimenKind !== "whole_blood";
  return {
    rowSchema: "murph.browser-vault.lab-result-row.v1", id: "", date: today, observedAt: today + "T09:00:00Z", metricKey,
    biomarkerKey: null, analyte: def?.displayName ?? metricKey, sourceLabel: null, labName: null, textValue: null,
    comparator: null, drawId: null, fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, referenceRange: null,
    unit, value, ...extra, specimenKind: incompatible ? null : specimenKind,
    normalizedValue: incompatible ? null : comparable, normalizedUnit: incompatible || comparable === null ? null : comparableUnit,
  };
}

function replica(birthYear: number | null, sex: "male" | "female" | null, nights: boolean): BrowserVaultReplica {
  const metricRows: BrowserVaultMetricRow[] = !nights ? [] : Array.from({ length: 15 }, (_, i) => {
    const date = offset(today, -i);
    return {
      metricKey: "total-sleep-minutes", value: 445, unit: "minutes", date, sourceLabel: "Garmin", grain: "day",
      id: "night-" + i, statistic: "value", confidence: "high", context: { sleepType: "main_sleep" }, biomarkerKey: null,
      observedAt: date + "T08:00:00Z", pointIds: [], recordIds: [], rowSchema: "murph.browser-vault.metric-row.v1",
      sourceFamily: "derived", sourceKind: null, valueLabel: null,
    };
  });
  return {
    schema: "murph.browser-vault-replica", assistantSummary: { highlights: [], latestDate: null }, entities: [],
    generatedAt: clock.toISOString(), metricRows, metricGoalProgressRows: [], metricSelectionRows: [], labResultRows: [],
    policy: { id: "health-vault-browser", bodyPreviewChars: 0, excludedFamilies: [], includedFamilies: [], metricLookbackDays: 365 },
    demographics: { birthYear, birthYearPrecision: "approximate", biologicalSex: sex, status: "resolved", revision: "d".repeat(64) },
    meals: { schemaVersion: 1, timeZone: "UTC", days: [] },
    source: { sourceBundleHash: "a".repeat(64), dataVersion: "synthetic" },
    searchRows: [], sourceHealthRows: [], timelineRows: [], weeklySampleSummaries: [],
  };
}

const round = (v: number, decimals: number) => Math.round(v * 10 ** decimals) / 10 ** decimals;

/** One result on one report, with the range, flag and spelling a lab might print. */
function result(rng: Rng, a: Analyte, date: string, drawId: string, status: LabRow["parentResultStatus"], value?: number): LabRow[] {
  // Never below a quarter of the low end: a lab never reports a count of nothing.
  const floor = (a.low ?? a.mid) / 4;
  const us = value ?? Math.max(round(floor, a.decimals) || 10 ** -a.decimals,
    round(a.mid + (rng.next() + rng.next() + rng.next() - 1.5) * a.spread * 1.4, a.decimals));
  const metricKey = rng.chance(0.4) ? rng.pick(a.keys) : a.keys[0];
  const si = a.si && rng.chance(0.2) ? a.si : null;
  const unit = si ? si.unit : a.spellings && rng.chance(0.25) ? rng.pick(a.spellings) : a.unit;
  const per = si?.per ?? 1, decimals = si ? Math.max(a.decimals, 2) : a.decimals;
  const shown = round(us * per, decimals);
  const low = a.low === undefined ? undefined : round(a.low * per, decimals), high = a.high === undefined ? undefined : round(a.high * per, decimals);
  // The range as the lab printed it.
  const style = rng.next();
  const referenceRange: LabRow["referenceRange"] =
    style < 0.4 ? { ...(low !== undefined && { low }), ...(high !== undefined && { high }) }
    : style < 0.55 ? { text: low !== undefined && high !== undefined ? `${low}-${high}` : high !== undefined ? `<${high}` : `>${low}` }
    : style < 0.62 ? { text: "see lab note" }
    : null;
  const bounds: LabBounds = { ...(low !== undefined && { low }), ...(high !== undefined && { high }),
    ...(style >= 0.4 && style < 0.55 && (low === undefined || high === undefined) && { exclusive: true }) };
  const truth = labFlag(shown, null, bounds);
  const f = rng.next();
  const flag = f < 0.55 ? truth
    : f < 0.72 ? null
    : f < 0.8 ? rng.pick(["high", "low", "normal"].filter((x) => x !== truth))
    : f < 0.87 ? "abnormal"
    : f < 0.93 ? "unknown"
    : f < 0.96 ? "critical"
    : truth;
  const specimenKind = a.keys[0] === "white-blood-cell-count" && rng.chance(0.4)
    ? rng.pick(["whole_blood", "serum", "plasma"] as const) : undefined;
  const comparator = rng.chance(0.03) ? rng.pick(["<", ">"] as const) : null;
  const base = labRow(metricKey, unit, shown, {
    id: `${drawId}:${metricKey}`, date, observedAt: date + "T09:00:00Z", drawId, parentResultStatus: status, flag, referenceRange,
    comparator, analyte: metricKey, ...(specimenKind && { specimenKind }),
    fastingStatus: rng.pick(["fasting", "fasting", "non_fasting", "unknown"] as const),
  });
  const rows = [base];
  // A second copy of the same reading the same day: with or without the range or flag, or a different value.
  if (rng.chance(0.1)) {
    const copy = rng.next();
    rows.push({ ...base, id: base.id + ":copy", drawId: drawId + "-copy",
      ...(copy < 0.4 ? { referenceRange: null } : copy < 0.7 ? { flag: null } : copy < 0.85 ? { flag: "abnormal" }
        : { value: base.value! + 1, normalizedValue: base.normalizedValue === null ? null : base.normalizedValue + 1 * per }) });
  }
  return rows;
}

/** A member's reports over the year: some panels whole, a newer one sometimes holding only the parts of a worked-out value. */
function reports(rng: Rng) {
  const dates = [...new Set(Array.from({ length: 1 + Math.floor(rng.next() * 4) }, () => offset(today, -Math.floor(rng.next() * 400))))].sort();
  const rows: LabRow[] = [];
  dates.forEach((date, i) => {
    const status = rng.chance(0.04) ? "pending" : rng.pick(["normal", "abnormal", "mixed", "unknown"] as const);
    const drawId = `draw-${i}`;
    const parts = i === dates.length - 1 && dates.length > 1 && rng.chance(0.35);
    for (const a of ANALYTES) {
      if (parts) {
        // Only the parts: creatinine without eGFR, cholesterol and HDL without non-HDL, fasting glucose and insulin.
        if (!["creatinine", "total-cholesterol", "hdl-c", "glucose", "insulin"].includes(a.keys[0])) continue;
      } else if (!rng.chance(0.75)) continue;
      rows.push(...result(rng, a, date, drawId, status));
    }
  });
  return rows;
}

/** Lp(a) by mass, a unit Murph's own range (a particle count) isn't in and nothing converts to. */
const LPA_BY_MASS: Analyte = { keys: ["lipoprotein-a"], unit: "mg/dL", high: 30, mid: 22, spread: 20, decimals: 0 };
/** For one member in three, on their latest report where it holds no Lp(a) already. */
function byMass(rng: Rng, rows: LabRow[]) {
  const date = rows.at(-1)?.date;
  if (!date || !rng.chance(0.35) || rows.some((row) => row.date === date && row.metricKey === "lipoprotein-a")) return [];
  return result(rng, LPA_BY_MASS, date, "draw-mass", "normal");
}

export function generated(seed: number) {
  const rng = prng(seed);
  const age = rng.chance(0.08) ? Math.floor(rng.between(14, 18)) : Math.floor(rng.between(20, 82));
  const sex = rng.chance(0.08) ? null : rng.pick(["male", "female"] as const);
  const r = replica(Number(today.slice(0, 4)) - age, sex, rng.chance(0.6));
  const rows = reports(rng);
  // On a stream of its own, so every other result of a seed stays as it was.
  r.labResultRows = [...rows, ...byMass(prng(seed + 7_000_000), rows)].map((row, i) => ({ ...row, id: `lab-${i}` }));
  return r;
}

// ---------------------------------------------------------------------------------------------------------------
// Personas: the reference cases with made-up lab ranges, as the goldens are built (scripts/health-you/views.ts).
const personaRanges: Record<string, LabBounds> = Object.fromEntries(ANALYTES.flatMap((a) => a.keys.map((k) =>
  [k, { ...(a.low !== undefined && { low: a.low }), ...(a.high !== undefined && { high: a.high }) }])));
export type Case = { case: string; member: Observation; history: Observation; as_of: string };
export function personaInput(row: Case, rng: Rng, history = true): YouInputs {
  const adapted = adapt(row.member, row.history);
  // As the projection reads them: a year of labs, and only final, exact results.
  const from = offset(row.as_of, -364);
  const evidence = { ...adapted, labs: (adapted.labs ?? []).filter((r) => String(r.date) >= from && String(r.date) <= row.as_of) };
  const { sex, age } = evidence.profile ?? {};
  const member = { sex: sex === "female" || sex === "male" ? (sex as "female" | "male") : null, age: typeof age === "number" ? age : null };
  // Only released results, and of a draw's amendments only the latest, as the projection's draw resolver keeps them.
  const out = evidence.labs.filter((r) => released(r, row.as_of));
  const draw = (r: Observation) => `${r.marker}|${r.date}|${r.draw_id ?? ""}`;
  const latest = new Map<string, number>();
  for (const r of out) latest.set(draw(r), Math.max(latest.get(draw(r)) ?? 0, Number(r.revision ?? 0)));
  const shown = out.filter((r) => Number(r.revision ?? 0) === latest.get(draw(r)));
  const markers: YouInputs["markers"] = shown.flatMap((r) => {
    const key = resolveLabResultMetricDefinition(String(r.marker))?.key;
    const value = Number(r.value), modelKey = lookup(model.labs, r.marker)?.[0] ?? String(r.marker);
    if (!key || r.value === null || r.value === undefined || !Number.isFinite(value) || r.status === "pending" || r.comparator) return [];
    // A value outside what the model can read never shows, as `displayReading` drops it.
    const bounds = fields[modelKey];
    if (bounds && normalizeUnit(bounds.unit) === normalizeUnit(String(r.unit)) && (value < bounds.min || value > bounds.max)) return [];
    // Half the personas' labs print a range; the rest stand on Murph's typical one where it has one. Murph's own
    // range decides either way, where it has one.
    const range = rng.chance(0.5) ? lookup(personaRanges, key) : undefined;
    return [{
      date: String(r.date), key, label: youLabel(String(r.marker)) ?? key, unit: String(r.unit), value,
      system: markerSystem(String(r.marker)), modelKey, analyte: modelKey,
      ...labVerdict(key, { value, unit: String(r.unit), flag: null, range, unranged: !range,
        fasting: typeof r.fasting === "boolean" ? r.fasting : null, name: String(r.marker) }, member),
    }];
  });
  // Without history the views read no earlier weeks: much faster, and nothing these checks read depends on them.
  // As the projection does, the age reads each result with the flag these made-up ranges give it on screen, in
  // place of any verdict the reference case carries.
  return { asOf: row.as_of, timeZone: "UTC", evidence: withLabVerdicts(evidence, markers), sourceRevision: "synthetic",
    historyFrom: history ? evidence.joined ?? row.as_of : row.as_of,
    markers, hasRecentLabReport: true, hasWearableData: true, hasAnswerProjection: true, hasHabitQuestions: true };
}

