import type { BrowserVaultLabResultRow as Lab } from "./browser-replica/shared.ts";
import { cell, sectionLimits, summaryDate, type LabSection } from "./medical-summary-model.ts";

function labFlag(raw: string | null): "" | "HIGH" | "LOW" | "ABNORMAL" {
  switch (raw?.toLowerCase().replace(/[ _]/gu, "-")) {
    case "h": case "hh": case "high": case "critical-high": return "HIGH";
    case "l": case "ll": case "low": case "critical-low": return "LOW";
    case "a": case "abnormal": return "ABNORMAL";
    default: return "";
  }
}
function flagged(lab: Lab) {
  // A non-directional critical result needs priority even though its flag cell has no direction to print.
  return Boolean(labFlag(lab.flag)) || lab.flag?.toLowerCase() === "critical";
}
function rangeText(range: Lab["referenceRange"]) {
  if (range?.text) {
    return range.text.replace(/^<\s*(\d+(?:\.\d+)?)$/u, "under $1")
      .replace(/^>\s*(\d+(?:\.\d+)?)$/u, "over $1");
  }
  if (range?.low != null && range.high != null) return `${range.low} to ${range.high}`;
  if (range?.low != null) return `over ${range.low}`;
  if (range?.high != null) return `under ${range.high}`;
  return "";
}
function latestFirst(a: Lab, b: Lab) {
  return Date.parse(b.observedAt || b.date) - Date.parse(a.observedAt || a.date)
    || Number(flagged(b)) - Number(flagged(a)) || a.id.localeCompare(b.id, "en");
}
export function buildLabSection(labs: readonly Lab[]): LabSection | undefined {
  if (!labs.length) return;
  const latest = new Map<string, Lab>();
  for (const lab of labs) {
    const key = JSON.stringify([lab.biomarkerKey ?? lab.metricKey, lab.specimenKind]);
    const prior = latest.get(key);
    if (!prior || latestFirst(lab, prior) < 0) latest.set(key, lab);
  }
  const sorted = [...latest.values()].sort((a, b) => Number(flagged(b)) - Number(flagged(a)) || latestFirst(a, b));
  const visible = Math.min(sectionLimits["Recent lab results"], sorted.filter(flagged).length + 6);
  const hidden = sorted.slice(visible);
  const inRange = hidden.filter(lab => lab.parentResultStatus !== "pending" && /^(?:normal|n)$/iu.test(lab.flag ?? ""));
  const dates = new Set(inRange.map(lab => lab.date));
  return {
    heading: "Recent lab results", omitted: hidden.length, inRangeOmitted: inRange.length,
    ...(dates.size === 1 && { inRangeOmittedDate: summaryDate(inRange[0]!.date) }),
    rows: sorted.slice(0, visible).map(lab => {
      const pending = lab.parentResultStatus === "pending";
      const value = lab.value == null ? lab.textValue ?? "" : `${lab.comparator ?? ""}${lab.value}`;
      return { test: cell(lab.analyte), value: pending ? "Pending" : cell(value), unit: pending ? "" : cell(lab.unit ?? ""),
        range: cell(rangeText(lab.referenceRange)), flag: labFlag(lab.flag), date: summaryDate(lab.date),
        ...(lab.flag?.toLowerCase() === "critical" && { critical: true as const }),
        ...(pending && { pending: true as const }) };
    }),
  };
}
