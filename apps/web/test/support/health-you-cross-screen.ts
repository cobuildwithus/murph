/**
 * Cross-screen invariants for the Health "You" views: what one screen says about a lab result or a row must not
 * contradict what another screen, or another part of the same screen, says about it. The companion app renders
 * these views and derives a few things itself (which side of the blood sheet a row sits on, how its years are
 * coloured, the result counts); those rules are mirrored here as `ios*` helpers so a contradiction they would
 * draw is caught on the server's output.
 *
 * `crossScreenViolations` reads a built bundle, optionally with the inputs it was built from and the vault's raw
 * lab rows. Each finding names a class; the caller decides which classes are known.
 */
import { normalizeUnit, resolveLabResultMetricDefinition } from "@murphai/health-metrics";
import type { BrowserVaultLabResultRow } from "@murphai/query/browser-replica";
import type { Bundle, Factor } from "../../src/lib/health-you/contract";
import { score } from "../../src/lib/health-you/engine";
import { fields, lookup, model, offset, type Contribution } from "../../src/lib/health-you/engine/model";
import { comparableLabSpecimen } from "../../src/lib/health-you/engine/lab-draws";
import { derivedFrom } from "../../src/lib/health-you/engine/clinical-markers";
import { publicFactorKey } from "../../src/lib/health-you/views";
import { labFlag, type LabBounds, type MarkerInput, type YouInputs } from "../../src/lib/health-you/evidence";

export interface Violation {
  cls: string;
  key: string;
  note?: string;
}

type Bar = NonNullable<Factor["bar"]>;
type Tone = Bar["zones"][number]["tone"];
type Marker = Bundle["markers"][string];

const EPS = 1e-6;

// ---------------------------------------------------------------------------------------------------------------
// Analyte identity: one clinical measurement, whatever key or alias it arrives under. Mirrors `labAliases` and
// `labFactorKey` in inputs.ts (kept in step by hand: a new alias there that is missing here shows up as a
// `results.duplicate-analyte` finding, never as a silent pass).
const aliases: Record<string, string> = {
  ...model.feeds.labs,
  "egfr-ckd-epi": "egfr",
  "ldl-calculated": "ldl",
  "ldl-chol-calc-nih": "ldl",
  "total-globulin": "globulin",
  "carbon-dioxide": "co2",
  "total-bilirubin": "bilirubin_total",
};
const labs: Record<string, string[]> = model.labs;
/** The lab results the engine can work out from others, and what it works them out from. */
const workedFrom: Record<string, string[]> = {
  egfr: ["creatinine", "cystatin_c"], homa_ir: ["glucose", "insulin"], non_hdl: ["total_cholesterol", "hdl"],
};

export function analyteOf(metricKey: string) {
  const key = resolveLabResultMetricDefinition(metricKey)?.key ?? metricKey;
  const marker = lookup(aliases, key) ?? key.replaceAll("-", "_");
  const modelKey = lookup(labs, marker)?.[0] ?? marker;
  // Fasting and unmarked glucose are one analyte; so are the two Lp(a) units.
  return modelKey === "fasting_glucose" ? "glucose" : modelKey === "lpa_molar" ? "lpa" : modelKey;
}

// ---------------------------------------------------------------------------------------------------------------
// Text the member reads.

/** A number as the companion's result page writes it: up to two decimals, grouped. */
export function iosNumber(value: number) {
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}
/** Years to tenths as every screen rounds them. */
export const tenths = (years: number) => Math.round(years * 10);

type Parsed = { kind: "number" | "percent" | "hours" | "text"; value: number; step: number };
/** A value or bar text read back to a number, with half its last written digit as the room rounding leaves. */
export function parseShown(text: string | null | undefined): Parsed | null {
  if (!text) return null;
  const t = text.trim().replace(/^−/, "-");
  const hours = /^(\d+)h(?: (\d+)m)?$/.exec(t);
  if (hours) return { kind: "hours", value: Number(hours[1]) * 60 + Number(hours[2] ?? 0), step: hours[2] ? 0.5 : 30 };
  // "10+" is the open top of a count.
  const m = /^(-?[\d,]*\.?\d+)(k?)(%?)\+?$/.exec(t);
  if (!m) return { kind: "text", value: NaN, step: 0 };
  const digits = m[1].replaceAll(",", "");
  const decimals = digits.includes(".") ? digits.split(".")[1].length : 0;
  const scale = m[2] ? 1000 : 1;
  return { kind: m[3] ? "percent" : "number", value: Number(digits) * scale, step: 0.5 * 10 ** -decimals * scale };
}

// ---------------------------------------------------------------------------------------------------------------
// The companion's own rules, as read from its source (YouStore.swift, YouDetailSheets.swift, GameWireYou.swift).

/** `YouFactorSide.split`: by the sign of the rounded years, then rows on target. It never reads `list`. */
export function iosSide(f: Pick<Factor, "years" | "inTarget">): "aging" | "young" | "neither" {
  const t = tenths(f.years);
  return t > 0 ? "aging" : t < 0 || (f.inTarget === true && t === 0) ? "young" : "neither";
}
/** `youYears`: the colour of a signed years text, from the raw sign. */
export function iosYearsColour(years: number) {
  return years < 0 ? "sage" : years > 0 ? "sienna" : "muted";
}

// ---------------------------------------------------------------------------------------------------------------
// Bars.

function zoneAt(bar: Bar, at: number): Tone[] {
  // A dot on the line between two zones belongs to both.
  return bar.zones.flatMap((zone, i) =>
    at >= (bar.zones[i - 1]?.to ?? 0) - 1e-9 && at <= zone.to + 1e-9 ? [zone.tone] : []);
}
function strictlyHealthy(bar: Bar, at: number) {
  return bar.zones.some((zone, i) => zone.tone === "healthy" && at > (bar.zones[i - 1]?.to ?? 0) + 1e-9 && at < zone.to - 1e-9);
}
function healthySpans(bar: Bar) {
  const spans: [number, number][] = [];
  bar.zones.forEach((zone, i) => {
    if (zone.tone !== "healthy") return;
    const from = bar.zones[i - 1]?.to ?? 0, last = spans.at(-1);
    if (last && Math.abs(last[1] - from) < 1e-9) last[1] = zone.to;
    else spans.push([from, zone.to]);
  });
  return spans;
}

function checkBarGeometry(f: Factor, bar: Bar, out: Violation[]) {
  const add = (cls: string, note?: string) => out.push({ cls, key: f.key, note });
  let prev = 0;
  for (const zone of bar.zones) {
    if (!(zone.to > prev + 1e-12) || zone.to > 1 + 1e-9) add("bar.zones-order", JSON.stringify(bar.zones));
    prev = zone.to;
  }
  if (bar.zones.length && Math.abs(bar.zones.at(-1)!.to - 1) > 1e-9) add("bar.zones-short", String(bar.zones.at(-1)!.to));
  // A choice bar gives each answer its own zone; a continuous one never draws two zones of one tone side by side.
  for (let i = 1; i < bar.zones.length && !bar.stepped; i++)
    if (bar.zones[i].tone === bar.zones[i - 1].tone) add("bar.zones-repeat-tone", bar.zones.map((z) => z.tone).join(","));
  if (bar.you < -1e-9 || bar.you > 1 + 1e-9) add("bar.you-range", String(bar.you));
  if (bar.from !== undefined && (bar.from < -1e-9 || bar.from > 1 + 1e-9)) add("bar.from-range", String(bar.from));
  for (let i = 0; i < bar.labels.length; i++) {
    const label = bar.labels[i];
    if (label.at < -1e-9 || label.at > 1 + 1e-9) add("bar.labels-range", String(label.at));
    if (i && label.at < bar.labels[i - 1].at - 1e-9) add("bar.labels-order", bar.labels.map((l) => l.at).join(","));
  }
  if (new Set(bar.labels.map((l) => l.text)).size !== bar.labels.length) add("bar.labels-repeat", bar.labels.map((l) => l.text).join("|"));
}

function checkBarText(f: Factor, bar: Bar, out: Violation[]) {
  const add = (cls: string, note?: string) => out.push({ cls, key: f.key, note });
  const value = parseShown(f.value);
  const you = parseShown(bar.youText ?? f.value);
  // youText is the row's value as the bar writes it.
  if (value && you) {
    // An answer's bar text may be its first question's answer alone, so only numbers are compared.
    if (value.kind === "text" || you.kind === "text") {
      // Nothing to compare.
    } else if (Math.abs(value.value - you.value) > value.step + you.step + EPS) {
      add("bar.youtext", `${bar.youText} / ${f.value}`);
    } else if ((value.kind === "percent" || f.unit === "%") !== (you.kind === "percent") && value.kind !== "hours") {
      add("bar.youtext-unit", `${bar.youText} / ${f.value} ${f.unit ?? ""}`);
    }
  }
  const youKind = you?.kind === "percent" || you?.kind === "number" ? "number" : you?.kind;
  for (const label of bar.labels) {
    const l = parseShown(label.text);
    if (!l || !you) continue;
    const kind = l.kind === "percent" || l.kind === "number" ? "number" : l.kind;
    if (kind !== youKind && !(bar.stepped && kind === "text")) add("bar.label-kind", `${label.text} / ${bar.youText ?? f.value}`);
    if (l.kind !== you.kind && kind === "number" && youKind === "number") add("bar.label-unit", `${label.text} / ${bar.youText ?? f.value}`);
    // The same text never stands at two places.
    if (label.text === (bar.youText ?? f.value) && Math.abs(label.at - bar.you) > 0.02)
      add("bar.same-text-two-places", `${label.text} at ${label.at.toFixed(3)} and ${bar.you.toFixed(3)}`);
    // The dot sits on the side of each labelled limit its value is on.
    if (!bar.stepped && kind === "number" && youKind === "number" && l.kind === you.kind) {
      const room = l.step + you.step + EPS;
      if ((you.value < l.value - room && bar.you > label.at + EPS) || (you.value > l.value + room && bar.you < label.at - EPS))
        add("bar.dot-vs-label", `${bar.youText ?? f.value} at ${bar.you.toFixed(3)}, ${label.text} at ${label.at.toFixed(3)}`);
    }
  }
  // Two labels bounding one green span: the dot is green exactly when its value is between them.
  const numeric = bar.labels.map((l) => ({ ...l, n: parseShown(l.text) })).filter((l) => l.n && l.n.kind !== "text" && l.n.kind === you?.kind);
  const spans = healthySpans(bar);
  if (!bar.stepped && you && numeric.length === 2 && spans.length === 1) {
    const [a, b] = numeric;
    const onEdges = Math.abs(spans[0][0] - a.at) < 1e-6 && Math.abs(spans[0][1] - b.at) < 1e-6;
    if (onEdges) {
      const room = you.step + Math.max(a.n!.step, b.n!.step) + EPS;
      const inside = you.value > a.n!.value + room && you.value < b.n!.value - room;
      const outside = you.value < a.n!.value - room || you.value > b.n!.value + room;
      const green = strictlyHealthy(bar, bar.you);
      if ((inside && !zoneAt(bar, bar.you).includes("healthy")) || (outside && green))
        add("bar.dot-zone-vs-labels", `${bar.youText ?? f.value} between ${a.text}-${b.text}: ${zoneAt(bar, bar.you).join("/")}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The lab draw a row reads, as `labReading` in views.ts picks it.

function sameDayFlag(copies: MarkerInput[]) {
  const [first] = copies;
  if (!copies.every((r) => r.value === first.value && r.unit === first.unit)) return null;
  const flags = new Set(copies.flatMap((r) => (r.flag ? [r.flag] : [])));
  const abnormal = copies.some((r) => r.abnormal);
  const same = (a: LabBounds, b: LabBounds) => a.low === b.low && a.high === b.high && !a.exclusive === !b.exclusive;
  const { typical } = first;
  if (typical && copies.every((r) => r.typical && same(r.typical, typical)))
    return { ...first, flag: labFlag(first.value, null, typical), range: typical };
  const ranged = copies.flatMap((r) => (r.range ? [r.range] : []));
  const [flag = null] = flags.size === 1 && !(abnormal && flags.has("normal")) ? flags : [];
  return { ...first, flag, range: ranged.every((r) => same(r, ranged[0])) ? ranged[0] : undefined };
}
function rowDraw(k: string, row: Contribution, input: YouInputs, workedOut: boolean) {
  // A result printed past a value is never priced, so the row cannot be reading it.
  const draws = input.markers.filter((m) => m.modelKey === k && !m.comparator && m.date <= input.asOf && m.value === row.value);
  const date = draws.map((m) => m.date).sort().at(-1);
  // The newest displayed draw holding the row's value, whether or not `labReading` takes its report.
  const match = date ? sameDayFlag(draws.filter((m) => m.date === date)) ?? draws.find((m) => m.date === date)! : null;
  // The engine says whether it worked today's value out. A value it worked out is no report's own, whatever number
  // an older report holds; one it read is the report's, whatever was drawn since.
  return { draw: date && !workedOut ? sameDayFlag(draws.filter((m) => m.date === date)) : null, match, workedOut };
}

// ---------------------------------------------------------------------------------------------------------------
// Why a raw lab row never reaches the results list. Mirrors `markerReading`/`displayReading` in inputs.ts.

const displayUnits = new Set([
  ...Object.values(fields).filter((f) => f.group === "blood").map((f) => normalizeUnit(f.unit)),
  ...["mg/dL", "nmol/L", "ng/mL", "mg/L", "mcg/dL", "µg/dL", "pg/mL", "mIU/L", "µIU/mL", "µmol/L", "mmol/L", "%", "g/L",
    "U/L", "IU/L", "10^9/L", "10^3/uL", "mL/min/1.73m2"].map(normalizeUnit),
]);
export function hiddenReason(row: BrowserVaultLabResultRow): { code: string; text: string } | null {
  const def = resolveLabResultMetricDefinition(row.metricKey);
  if (!def) return { code: "uncatalogued", text: "not a catalogued lab result" };
  if (row.parentResultStatus === "pending") return { code: "pending", text: "pending" };
  if (row.normalizedValue === null)
    return row.value === null ? { code: "text", text: "text result" }
      : row.unit === null ? { code: "no-unit", text: "printed with no unit" }
      : { code: "no-comparable-value", text: `no comparable value in unit "${row.unit}" (specimen ${row.specimenKind})` };
  const unit = normalizeUnit(row.normalizedUnit);
  if (!unit || (!displayUnits.has(unit) && normalizeUnit(def.canonicalUnit ?? null) !== unit))
    return { code: "unit-not-listed", text: `unit "${row.normalizedUnit}" is not one the list shows` };
  const marker = lookup(aliases, def.key) ?? def.key.replaceAll("-", "_");
  const modelKey = lookup(labs, marker)?.[0] ?? marker;
  if (!comparableLabSpecimen(modelKey, row.specimenKind)) return { code: "specimen", text: `specimen ${row.specimenKind}` };
  const bounds = fields[modelKey] ?? lookup(model.candidates, modelKey) ?? lookup(model.lipids, modelKey);
  if (bounds && normalizeUnit("unit" in bounds ? String(bounds.unit) : "mg/dL") === unit
    && (row.normalizedValue < bounds.min || row.normalizedValue > bounds.max))
    return { code: "implausible", text: "outside the model's plausible bounds" };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------

export interface CrossScreenInput {
  bundle: Bundle;
  /** The inputs the bundle was built from: needed for row-to-draw checks. */
  input?: YouInputs;
  /** The vault's lab rows: needed for freshness checks. */
  labRows?: readonly BrowserVaultLabResultRow[];
}

export function crossScreenViolations({ bundle, input, labRows }: CrossScreenInput): Violation[] {
  const out: Violation[] = [];
  const add = (cls: string, key: string, note?: string) => out.push({ cls, key, ...(note !== undefined && { note }) });
  const { markers, blood } = bundle;
  const factors = bundle.you.factors;
  // A reading and the value worked out from it show their gain once, on the larger (views.ts viewFactors).
  const gainOnPartner = (key: string) => Object.entries(derivedFrom).some(([worked, read]) => {
    const pair = [publicFactorKey(worked), publicFactorKey(read)];
    return pair.includes(key) && factors.some((g) => g.key !== key && pair.includes(g.key) && !!g.gain);
  });
  // With no age shown, a row's own years stand in for its gain.
  const gainOf = (f: Factor) => !!f.gain || gainOnPartner(f.key) || (bundle.you.state !== "ready" && tenths(f.years) > 0);
  const shownDate = (key: string) => markers[key]?.history.at(-1)?.date;

  // ---- The blood results list and its result pages -----------------------------------------------------------
  const listed = blood.all.systems.flatMap((s) => s.markers);
  const flagged = (m: { flag: Marker["flag"] }) => m.flag === "high" || m.flag === "low";
  if (blood.all.total !== listed.length) add("results.counts", "total", `${blood.all.total} vs ${listed.length} listed`);
  // A result page the list leaves out is one a row opens for its own draws alone (fasting glucose).
  for (const key of Object.keys(markers))
    if (!listed.some((m) => m.key === key) && !factors.some((f) => f.markerKey === key)) add("results.page-unlisted", key);
  const iosInRange = listed.filter((m) => m.flag === "normal").length;
  if (blood.all.inRange !== iosInRange) add("results.counts", "inRange", `${blood.all.inRange} vs ${iosInRange}`);
  if (new Set(listed.map((m) => m.key)).size !== listed.length) add("results.system-duplicate", "systems");
  const worth = new Set(blood.worthALook.map((m) => m.key));
  for (const m of listed) if (flagged(m) !== worth.has(m.key)) add("results.worth-a-look", m.key);
  for (const m of [...listed, ...blood.worthALook, ...blood.unchanged]) {
    const page = markers[m.key];
    if (!page) add("results.no-page", m.key);
    else if (page.value !== m.value || page.valueText !== m.valueText || page.unit !== m.unit || page.flag !== m.flag
      || page.label !== m.label)
      add("results.list-vs-page", m.key);
  }
  const byLabel = new Map<string, string[]>();
  for (const m of listed) byLabel.set(m.label, [...(byLabel.get(m.label) ?? []), m.key]);
  for (const [label, keys] of byLabel) if (keys.length > 1) add("results.duplicate-label", keys.join("+"), label);

  for (const [key, page] of Object.entries(markers)) {
    const last = page.history.at(-1);
    if (!last || last.value !== page.value) add("page.history-last", key);
    // The text the server writes reads back as the value, past its comparator.
    const written = page.valueText === undefined ? null : parseShown(page.valueText.replace(/^[<>≤≥]/, ""));
    if (page.valueText !== undefined && (written?.kind !== "number" || Math.abs(written.value - page.value) > written.step + EPS))
      add("page.value-text", key, page.valueText);
    const range = page.labRange;
    if (range) {
      if (range.unit !== page.unit) add("page.range-unit", key, `${range.unit} / ${page.unit}`);
      if (!page.flag) add("page.range-without-flag", key);
      const below = range.low !== null && page.value < range.low, above = range.high !== null && page.value > range.high;
      const onEdge = page.value === range.low || page.value === range.high;
      if (page.flag === "normal" && (below || above)) add("page.normal-outside-range", key);
      if (flagged(page) && !below && !above)
        add(onEdge ? "page.flagged-on-limit" : "page.flagged-inside-range", key, range.source ?? "lab");
      if ((page.flag === "high" && below) || (page.flag === "low" && above)) add("page.flag-wrong-side", key);
    }
  }

  // One analyte, several results.
  const byAnalyte = new Map<string, string[]>();
  for (const { key } of listed) {
    const analyte = analyteOf(key);
    byAnalyte.set(analyte, [...(byAnalyte.get(analyte) ?? []), key]);
  }
  const newestOf = (analyte: string) => (byAnalyte.get(analyte) ?? []).map(shownDate).filter(Boolean).sort().at(-1);
  for (const [analyte, keys] of byAnalyte) {
    if (keys.length < 2) continue;
    const newest = newestOf(analyte)!;
    for (const key of keys) {
      if (shownDate(key)! < newest) {
        add("results.duplicate-analyte", key, `older than ${keys.filter((k) => shownDate(k) === newest).join("+")} (${analyte})`);
        if (flagged(markers[key])) add("results.stale-flag-in-worth-a-look", key, analyte);
      } else if (keys.some((k) => k !== key && shownDate(k) === newest)) {
        add("results.duplicate-analyte-same-day", key, analyte);
      }
    }
  }

  // Freshness against the vault's own rows.
  if (labRows && input) {
    const from = offset(input.asOf, -364);
    const newest = new Map<string, BrowserVaultLabResultRow[]>();
    for (const row of labRows) {
      if (row.date > input.asOf || row.date < from || !resolveLabResultMetricDefinition(row.metricKey)) continue;
      if (row.parentResultStatus === "pending" || (row.value === null && row.textValue === null)) continue;
      const analyte = analyteOf(row.metricKey);
      const best = newest.get(analyte);
      if (!best || best[0].date < row.date) newest.set(analyte, [row]);
      else if (best[0].date === row.date) best.push(row);
    }
    for (const [analyte, rows] of newest) {
      const date = rows[0].date, shown = newestOf(analyte);
      // A value worked out from newer results can be newer than any lab report of it.
      if (shown && shown >= date) continue;
      const reasons = rows.map((row) => {
        const hidden = hiddenReason(row);
        if (hidden) return hidden;
        const kept = input.markers.filter((m) => m.key === resolveLabResultMetricDefinition(row.metricKey)!.key && m.date === row.date);
        if (!kept.length) return { code: "resolver", text: "dropped by the draw resolver (amended, superseded or conflicting copy)" };
        return sameDayFlag(kept) ? { code: "other-key", text: "shown under another key" } : { code: "same-day-conflict", text: "same-day copies disagree" };
      });
      // A result the list never shows because none of its rows can show is one class; one whose newest is hidden, another.
      const code = [...new Set(reasons.map((r) => r.code))].sort().join("+");
      add(`${shown ? "results.stale" : "results.missing"}:${code}`, rows.map((r) => r.metricKey).filter((k, i, a) => a.indexOf(k) === i).join("+"),
        `${analyte}: ${[...new Set(reasons.map((r) => r.text))].join("; ")}`);
    }
  }

  // ---- Rows ------------------------------------------------------------------------------------------------
  const current = input && score(pinned(input), input.asOf);
  for (const f of factors) {
    const t = tenths(f.years);
    if (!f.list) add("rows.no-list", f.key);
    if (Math.abs(f.years * 10 - t) > 1e-9) add("rows.years-not-tenths", f.key, String(f.years));
    if (f.bar) {
      checkBarGeometry(f, f.bar, out);
      checkBarText(f, f.bar, out);
    }
    const dot = f.bar ? zoneAt(f.bar, f.bar.you) : [];
    const dotGreen = !!f.bar && strictlyHealthy(f.bar, f.bar.you);
    const dotOff = dot.length > 0 && dot.every((z) => z === "off");
    // What the companion shows on its sheets that read years.
    const side = iosSide(f);

    // ---- A lab row against its result page.
    let labFlaggedRow = false;
    const page = f.markerKey ? markers[f.markerKey] : undefined;
    if ((f.detail === "marker" || f.markerKey) && !page) add("row.link-missing", f.key, f.markerKey ?? "no markerKey");
    if (page) {
      const analyte = analyteOf(f.markerKey!);
      // A page of the row's own draws alone (fasting glucose) can be older than its analyte's newest.
      const ownPage = !listed.some((m) => m.key === f.markerKey);
      if (!ownPage && shownDate(f.markerKey!)! < newestOf(analyte)!) add("row.links-older-alias", f.key, `${f.markerKey} (${analyte})`);
      const k = current && Object.keys(current.rows).find((m) => publicFactorKey(m) === f.key);
      const row = k ? current?.rows[k] : undefined;
      const pageDate = shownDate(f.markerKey!);
      // A value Murph worked out is the page's newest reading, the one the row reads.
      const worked = !!page.workedOut && !!row && page.value === row.value;
      // The text the server writes the result in; a view without it is written as the app writes a number.
      const pageText = page.valueText ?? iosNumber(page.value);
      const read = k && row ? rowDraw(k, row, input!, current!.workedOut.includes(k)) : null;
      const own = worked ? { key: f.markerKey!, date: pageDate!, flag: page.flag } : null;
      const draw = own ?? read?.draw ?? null, match = own ?? read?.match ?? null;
      if (page.workedOut && !worked) add("row.worked-out-differs", f.key, `row ${f.value}, page ${pageText}`);
      if (read && !match) {
        // The row's value is on no result page: worked out from other results, or read from a draw the list hides.
        add(k && workedFrom[k] ? "row.value-worked-out" : "row.value-not-on-page", f.key,
          `row ${f.value} ${f.unit ?? ""} (${row?.source}), page ${pageText} ${page.unit}${flagged(page) ? " " + page.flag : ""}`);
      } else if (match && (analyteOf(match.key) !== analyte || match.date !== pageDate)) {
        // The engine never prices a result printed past a value, so a row reads the draw before it.
        add(analyteOf(match.key) !== analyte ? "row.links-other-key" : "row.reads-older-draw" + (page.comparator ? ":comparator" : ""), f.key,
          `row ${match.key}@${match.date}${match.flag ? " " + match.flag : ""}, page ${f.markerKey}@${pageDate}${page.flag ? " " + page.flag : ""}`);
      }
      if (read?.workedOut && match && !worked) add("row.lab-report-set-aside", f.key, `${match.key}@${match.date}: the model worked the value out`);
      const sameDraw = !!match && analyteOf(match.key) === analyte && match.date === pageDate;
      if (sameDraw && draw && draw.flag !== page.flag) add("row.flag-differs-from-page", f.key, `${draw.flag} / ${page.flag}`);
      if (sameDraw && pageText !== f.value) add("row.value-text-differs", f.key, `row "${f.value}", page "${pageText}"`);
      if (sameDraw && (f.unit ?? "") !== page.unit) add("row.unit-text-differs", f.key, `row "${f.unit}", page "${page.unit}"`);
      if (!sameDraw && input && pageText !== f.value)
        add("row.shows-other-value" + (page.comparator ? ":comparator" : ""), f.key, `row "${f.value}", page "${pageText}"`);

      const rowFlag = draw?.flag ?? null;
      const labFlagged = rowFlag === "high" || rowFlag === "low";
      labFlaggedRow = labFlagged;
      if (labFlagged && f.list !== "needsWork") add("row.flagged-listed-healthy", f.key);
      // The row says its lab flags it, so the app can keep it out of what keeps the member young.
      if ((f.labFlag ?? null) !== (labFlagged ? rowFlag : null)) add("row.lab-flag-field", f.key, `${f.labFlag} / ${rowFlag}`);
      if (flagged(page) && !labFlagged && f.list === "healthy") add("row.page-flagged-row-healthy", f.key, `${page.flag}`);
      if (labFlagged && dotGreen) add("row.flagged-dot-in-green", f.key);
      if (labFlagged && f.bar && !dotGreen && dot.includes("healthy")) add("row.flagged-dot-on-green-edge", f.key);
      // With `labFlag` the app keeps the row out of Keeping you young and mutes its years. A page flagged past the
      // draw the row reads gives the row none.
      const unflaggedRow = labFlagged ? "" : ":older-draw";
      if ((labFlagged || flagged(page)) && !f.labFlag && side === "young")
        add("ios.flagged-keeping-you-young" + unflaggedRow, f.key, `${page.flag}, years ${f.yearsText}`);
      if ((labFlagged || flagged(page)) && !f.labFlag && f.years < 0 && iosYearsColour(f.years) === "sage")
        add("ios.flagged-years-green" + unflaggedRow, f.key, f.yearsText);
      // A lab-normal result with a range: green is the lab's range and the dot is in it.
      if (sameDraw && rowFlag === "normal" && page.labRange) {
        if (!f.bar) add("row.lab-range-no-bar", f.key, page.labRange.source ?? "lab");
        else {
          if (!dot.includes("healthy")) add("row.lab-normal-dot-outside-green", f.key, page.labRange.source ?? "lab");
          const limits = [page.labRange.low, page.labRange.high].filter((v): v is number => v !== null);
          const labelled = f.bar.labels.map((l) => parseShown(l.text)).filter((l): l is Parsed => !!l && l.kind !== "text");
          const matches = labelled.every((l) => limits.some((v) => Math.abs(v - l.value) <= l.step + EPS));
          if (!matches || !labelled.length) add("row.bar-not-lab-range", f.key, `${f.bar.labels.map((l) => l.text).join("-")} vs ${limits.join("-")}`);
        }
      }
      // A lab-normal draw in green on its lab's range. The number a Needs work row shows is its gain: with one, the
      // model charges a little (accepted); without, the row asks for work that buys nothing.
      if (rowFlag === "normal" && f.bar && f.list === "needsWork" && dot.includes("healthy"))
        add(gainOf(f) ? "known.lab-normal-needs-work" : "row.lab-normal-needs-work-no-gain", f.key, `${f.yearsText}, gain ${f.gain}`);
      if (sameDraw && !rowFlag && f.list === "needsWork" && dotGreen) add("row.unrated-needs-work-green-dot", f.key);
    }

    // ---- Any row: its list, its dot and its years.
    if (f.bar) {
      const healthy = f.list === "healthy";
      const agrees = dot.some((z) => (z === "healthy") === healthy);
      // Lab-normal results on their lab's range that the model still charges are counted above.
      const knownLab = !healthy && dot.includes("healthy") && out.some((v) => v.key === f.key && v.cls.includes("lab-normal-needs-work"));
      if (!agrees && !knownLab) add("bar.dot-vs-list", f.key, `${f.list}, dot ${dot.join("/")}`);
      if (dotOff && t === 0 && !gainOf(f))
        add("rows.off-dot-costs-nothing" + (labFlaggedRow ? ":lab-flagged" : f.markerKey ? ":lab" : ""), f.key, `${f.list}, ${f.yearsText}`);
      if (dotGreen && t > 0 && healthy) add("rows.green-dot-costs-years", f.key, f.yearsText);
    }
    // A result shown High or Low earns no years: the age reads the same flag the row carries.
    if (f.labFlag && f.years < 0) add("row.flagged-earns-years", f.key, `${f.labFlag}, years ${f.yearsText}`);
    // A row its lab flags lists Needs work whatever the model charges, by design; the rest list by the bar.
    const why = labFlaggedRow ? ":lab-flagged" : f.markerKey ? ":lab" : "";
    if (f.list === "needsWork" && t < 0) add("rows.needs-work-but-young" + why, f.key, `${f.yearsText}, dot ${dot.join("/") || "no bar"}`);
    if (f.list === "healthy" && t > 0) add("rows.healthy-but-aging" + why, f.key, `${f.yearsText}, dot ${dot.join("/") || "no bar"}`);
    if (f.list === "needsWork" && t === 0 && !gainOf(f)) add("rows.needs-work-costs-nothing" + why, f.key, `dot ${dot.join("/") || "no bar"}`);
    if (f.list === "needsWork" && f.gain === undefined) add("rows.needs-work-no-gain-field", f.key);
  }

  // Two rows sharing one result page: the page shows only the first row's years.
  const linked = new Map<string, string[]>();
  for (const f of factors) if (f.markerKey) linked.set(f.markerKey, [...(linked.get(f.markerKey) ?? []), f.key]);
  for (const [key, rows] of linked) if (rows.length > 1) add("row.shared-page", key, rows.join("+"));
  for (const [key, page] of Object.entries(markers)) {
    const row = factors.find((f) => f.markerKey === key);
    if ((row?.years || null) !== (page.years ?? null)) add("page.years-vs-row", key, `${page.years} / ${row?.years}`);
  }
  // Duplicate public keys among rows (several model keys share one, such as cholesterol).
  const keys = new Map<string, number>();
  for (const f of factors) keys.set(f.key, (keys.get(f.key) ?? 0) + 1);
  for (const [key, n] of keys) if (n > 1) add("rows.duplicate-key", key, String(n));

  // ---- What the companion adds up -----------------------------------------------------------------------------
  // The age sheet's "Blood work" part sums rows that open a blood or marker sheet; the blood sheet's total is
  // `blood.years`, the sum of blood-group rows without blood pressure.
  const ageSheetBlood = factors.filter((f) => f.detail === "blood" || f.detail === "marker");
  const ageTenths = ageSheetBlood.reduce((s, f) => s + tenths(f.years), 0);
  if (ageSheetBlood.length > 1 && ageTenths !== tenths(blood.years))
    add("ios.blood-total-differs", "blood", `age sheet ${ageTenths / 10}, blood sheet ${blood.years}`);
  const sheet = blood.factors;
  const sideTenths = sheet.reduce((s, f) => s + (iosSide(f) === "neither" ? 0 : tenths(f.years)), 0);
  if (sideTenths !== tenths(blood.years)) add("ios.blood-sides-differ-from-total", "blood", `${sideTenths / 10} vs ${blood.years}`);
  for (const f of sheet) {
    if (f.list === "needsWork" && !f.labFlag && iosSide(f) === "young") add("ios.needs-work-keeping-you-young", f.key, f.yearsText);
    if (f.list === "healthy" && iosSide(f) === "aging") add("ios.healthy-aging-you", f.key, f.yearsText);
  }
  return out;
}

function pinned(input: YouInputs) {
  const p = input.evidence.profile;
  return p.age != null && !p.age_as_of ? { ...input.evidence, profile: { ...p, age_as_of: input.asOf } } : input.evidence;
}

/** Counts per class, and up to `examples` keys each. */
export function summarize(all: Violation[], examples = 6) {
  const by = new Map<string, { count: number; keys: Map<string, number>; notes: string[] }>();
  for (const v of all) {
    const entry = by.get(v.cls) ?? { count: 0, keys: new Map<string, number>(), notes: [] as string[] };
    entry.count++;
    entry.keys.set(v.key, (entry.keys.get(v.key) ?? 0) + 1);
    if (v.note && entry.notes.length < examples) entry.notes.push(`${v.key}: ${v.note}`);
    by.set(v.cls, entry);
  }
  return Object.fromEntries([...by].sort(([a], [b]) => a.localeCompare(b)).map(([cls, e]) => [cls, {
    count: e.count,
    keys: Object.fromEntries([...e.keys].sort((a, b) => b[1] - a[1]).slice(0, examples)),
    notes: e.notes,
  }]));
}

