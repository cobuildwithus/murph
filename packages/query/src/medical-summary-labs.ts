import type { BrowserVaultLabResultRow as Lab } from "./browser-replica/shared.ts";
import { cell, sectionLimits, summaryDate, type LabSection } from "./medical-summary-model.ts";

function labFlag(lab: Lab): LabSection["rows"][number]["flag"] {
  if (lab.value == null && !lab.textValue?.trim()) return "";
  switch (lab.flag) {
    case "high": return "HIGH";
    case "low": return "LOW";
    case "abnormal": return "ABNORMAL";
    case "critical": return "CRITICAL";
    default: return "";
  }
}
function flagged(lab: Lab) { return Boolean(labFlag(lab)); }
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
  const inRange = hidden.filter(lab => lab.parentResultStatus !== "pending" && lab.flag === "normal");
  const dates = new Set(inRange.map(lab => lab.date));
  return {
    heading: "Recent lab results", omitted: hidden.length, inRangeOmitted: inRange.length,
    ...(dates.size === 1 && { inRangeOmittedDate: summaryDate(inRange[0]!.date) }),
    rows: sorted.slice(0, visible).map(lab => {
      const pending = lab.parentResultStatus === "pending";
      const value = lab.value == null ? lab.textValue?.trim() ?? "" : `${lab.comparator ?? ""}${lab.value}`;
      return { test: cell(lab.analyte), value: cell(value || (pending ? "Pending" : "")), unit: value ? cell(lab.unit ?? "") : "",
        range: cell(rangeText(lab.referenceRange)), flag: labFlag(lab), date: summaryDate(lab.date),
        ...(pending && { pending: true as const }) };
    }),
  };
}
