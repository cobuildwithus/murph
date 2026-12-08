import {
  createCustomMetricDefinition,
  normalizeMetricKey,
  resolveLabResultMetricDefinition,
  resolveMetricDefinition,
} from "./catalog.ts";
import type {
  MetricDefinition,
  MetricPoint,
  MetricSelectionWarning,
  MetricValueNormalization,
} from "./types.ts";

const HOUR_INTENT_DURATION_ALIASES = new Set([
  "sleep-duration-hours",
  "sleep_duration_hours",
  "sleep-hours",
  "sleep_hours",
  "total-sleep-hours",
  "total_sleep_hours",
].map(normalizeMetricKey));

const MMOL_TO_MG_DL_BY_METRIC = new Map<string, number>([
  ["glucose", 18.0182],
  ["ldl-c", 38.67],
  ["hdl-c", 38.67],
  ["triglycerides", 88.57],
  ["calcium", 4],
  ["serum-calcium", 4],
  ["total-calcium", 4],
  ["cholesterol", 38.67],
  ["cholesterol-total", 38.67],
  ["total-cholesterol", 38.67],
  ["non-hdl-cholesterol", 38.67],
  ["serum-uric-acid", 16.812],
  ["urate", 16.812],
  ["uric-acid", 16.812],
]);

type MetricValueNormalizer = (value: number, unit: string | null, label: string) => MetricValueNormalization;

// Exact units come from the catalog; only conversion and source-unit exceptions need routing here.
const METRIC_VALUE_NORMALIZERS = new Map<string, MetricValueNormalizer>([
  ["albumin", normalizeAlbumin],
  ["body-weight", normalizeWeight],
  ["lean-body-mass", normalizeWeight],
  ["waist-circumference", normalizeLengthCentimeters],
  ["bone-mass-percentage", normalizePercent],
  ["body-fat-percentage", normalizePercent],
  ["body-water-percentage", normalizePercent],
  ["muscle-mass-percentage", normalizePercent],
  ["lymphocyte-percentage", normalizePercent],
  ["red-cell-distribution-width", normalizePercent],
  ["creatinine", normalizeCreatinine],
  ["blood-urea-nitrogen", normalizeBloodUreaNitrogen],
  ["bilirubin", normalizeBilirubin],
  ["bilirubin-total", normalizeBilirubin],
  ["total-bilirubin", normalizeBilirubin],
  ["apob", normalizeApoB],
  ["white-blood-cell-count", normalizeWhiteBloodCellCount],
  ["deep-sleep-minutes", normalizeDurationMinutes],
  ["rem-sleep-minutes", normalizeDurationMinutes],
  ["sleep-duration-variability-minutes", normalizeDurationMinutes],
  ["sleep-midpoint-variability-minutes", normalizeDurationMinutes],
  ["total-sleep-minutes", normalizeDurationMinutes],
  ["sleep-score", normalizeHundredPointScore],
  ["readiness-score", normalizeHundredPointScore],
]);

interface MetricValueNormalizationInput {
  metricKey: string;
  unit: string | null;
  value: number | null;
}

export function normalizeMetricValue(input: MetricValueNormalizationInput): MetricValueNormalization {
  return normalizeMetricValueForScope(input, false);
}

/** Applies the expanded lab catalog only to test-result-owned values. */
export function normalizeLabResultMetricValue(input: MetricValueNormalizationInput): MetricValueNormalization {
  return normalizeMetricValueForScope(input, true);
}

function normalizeMetricValueForScope(
  input: MetricValueNormalizationInput,
  labResult: boolean,
): MetricValueNormalization {
  const definition = (labResult
    ? resolveLabResultMetricDefinition(input.metricKey)
    : resolveMetricDefinition(input.metricKey))
    ?? createCustomMetricDefinition(input.metricKey, input.unit);
  const unit = normalizeUnit(input.unit) ?? inferUnitFromMetricAlias(input.metricKey);

  if (input.value === null || !Number.isFinite(input.value)) {
    return { canonicalUnit: null, canonicalValue: null, unit, warnings: [] };
  }

  const mmolToMgDl = MMOL_TO_MG_DL_BY_METRIC.get(definition.key);
  if (mmolToMgDl !== undefined) {
    return normalizeMassConcentration(input.value, unit, "mg/dL", mmolToMgDl, definition.displayName);
  }
  const normalize = METRIC_VALUE_NORMALIZERS.get(definition.key);
  return normalize
    ? normalize(input.value, unit, definition.displayName)
    : normalizeDeclaredMetricUnit(input.value, unit, definition);
}

function normalizeDeclaredMetricUnit(
  value: number,
  unit: string | null,
  definition: MetricDefinition,
): MetricValueNormalization {
  if (definition.canonicalUnit === "cm") {
    return normalizeLengthCentimeters(value, unit, definition.displayName);
  }
  if (definition.canonicalUnit === null) {
    const commonCustomValue = normalizeCommonCustomValue(value, unit);
    if (commonCustomValue) return commonCustomValue;
  }
  const canonicalUnit = definition.canonicalUnit && (!unit || unitsEquivalent(unit, definition.canonicalUnit))
    ? definition.canonicalUnit
    : null;
  return {
    canonicalUnit,
    canonicalValue: canonicalUnit ? value : null,
    unit: unit ?? definition.displayUnit,
    warnings: canonicalUnit || !definition.canonicalUnit
      ? []
      : [unitWarning(definition.displayName, unit, definition.canonicalUnit)],
  };
}

function normalizeHundredPointScore(
  value: number,
  unit: string | null,
  label: string,
): MetricValueNormalization {
  if (unit === "percent") {
    return { canonicalUnit: "score", canonicalValue: value, unit, warnings: [] };
  }
  return normalizeExactUnit(value, unit, "score", label);
}

export function resolveComparableMetricPointValue(
  point: MetricPoint,
  definition: MetricDefinition,
): { unit: string | null; value: number } | null {
  if (point.source.kind === "test-result" && point.unit === null) {
    return null;
  }

  if (definition.canonicalUnit !== null) {
    const hasCanonicalEvidence = point.canonicalUnit !== null || point.canonicalValue !== null;
    if (hasCanonicalEvidence) {
      if (
        point.canonicalUnit === null
        || !unitsEquivalent(point.canonicalUnit, definition.canonicalUnit)
        || point.canonicalValue === null
        || !Number.isFinite(point.canonicalValue)
      ) {
        return null;
      }
      return { unit: definition.canonicalUnit, value: point.canonicalValue };
    }

    if (point.value !== null && Number.isFinite(point.value) && point.unit !== null) {
      if (unitsEquivalent(point.unit, definition.canonicalUnit)) {
        return { unit: definition.canonicalUnit, value: point.value };
      }
      return point.source.family === "derived"
        ? { unit: point.unit, value: point.value }
        : null;
    }

    // Derived summaries are schema-typed by their producer even when legacy
    // points predate duplicated canonical fields. Raw evidence is not.
    if (point.source.family !== "derived") return null;
  }

  const value = point.canonicalValue ?? point.value;
  if (value === null || !Number.isFinite(value)) return null;
  return {
    unit: point.canonicalUnit ?? point.unit ?? definition.displayUnit,
    value,
  };
}

function inferUnitFromMetricAlias(metricKey: string): string | null {
  return HOUR_INTENT_DURATION_ALIASES.has(normalizeMetricKey(metricKey)) ? "hours" : null;
}

// Units of the body, sleep and activity readings.
const BODY_UNIT_ALIASES: Record<string, string> = {
  beats_per_minute: "bpm",
  bpm: "bpm",
  count: "count",
  counts: "count",
  "breaths/min": "breaths/min",
  "breaths/minute": "breaths/min",
  breaths_per_minute: "breaths/min",
  celsius: "degC",
  degc: "degC",
  "deg c": "degC",
  "degree c": "degC",
  "degrees c": "degC",
  "degrees celsius": "degC",
  kg: "kg",
  h: "hours",
  hr: "hours",
  hrs: "hours",
  hour: "hours",
  hours: "hours",
  kilogram: "kg",
  kilograms: "kg",
  cm: "cm",
  centimeter: "cm",
  centimeters: "cm",
  in: "in",
  inch: "in",
  inches: "in",
  kg_m2: "kg/m^2",
  "kg/m2": "kg/m^2",
  "kg/m^2": "kg/m^2",
  lb: "lb",
  lbs: "lb",
  pound: "lb",
  pounds: "lb",
  mm_hg: "mmHg",
  "mm hg": "mmHg",
  mmhg: "mmHg",
  "ml/kg/min": "mL/kg/min",
  min: "minutes",
  mins: "minutes",
  minute: "minutes",
  minutes: "minutes",
  ms: "ms",
  score: "score",
};

// Units a lab reports a result in.
const LAB_UNIT_ALIASES: Record<string, string> = {
  "%": "percent",
  "% by wt": "percent",
  pct: "percent",
  percent: "percent",
  percentage: "percent",
  fl: "fL",
  calc: "ratio",
  "(calc)": "ratio",
  ratio: "ratio",
  g_l: "g/L",
  "g/l": "g/L",
  g_dl: "g/dL",
  "g/dl": "g/dL",
  mg_dl: "mg/dL",
  "mg/dl": "mg/dL",
  mg_l: "mg/L",
  "mg/l": "mg/L",
  "mg/g": "mg/g",
  "ml/min/1.73m2": "mL/min/1.73m^2",
  "ml/min/1.73m^2": "mL/min/1.73m^2",
  "ml/min/1.73": "mL/min/1.73m^2",
  "ml/min/1.73 m2": "mL/min/1.73m^2",
  "ml/min/1.73 m^2": "mL/min/1.73m^2",
  "ml/min/1.73sq m": "mL/min/1.73m^2",
  mmol_l: "mmol/L",
  "mmol/l": "mmol/L",
  umol_l: "umol/L",
  "umol/l": "umol/L",
  "nmol/l": "nmol/L",
  "pmol/l": "pmol/L",
  miu_l: "mIU/L",
  "miu/l": "mIU/L",
  uiu_ml: "mIU/L",
  "uiu/ml": "mIU/L",
  "µiu/ml": "mIU/L",
  "μiu/ml": "mIU/L",
  // A thousand times uIU/mL: its own unit, never an alias of mIU/L.
  "miu/ml": "mIU/mL",
  "iu/ml": "IU/mL",
  iu_l: "U/L",
  "iu/l": "U/L",
  u_l: "U/L",
  "u/l": "U/L",
  ng_ml: "ng/mL",
  "ng/ml": "ng/mL",
  "ng/dl": "ng/dL",
  "pg/ml": "pg/mL",
  // Micrograms are printed mcg, ug and µg; one spelling, so two copies of one result compare.
  "mcg/dl": "mcg/dL",
  "ug/dl": "mcg/dL",
  "mcg/l": "mcg/L",
  "ug/l": "mcg/L",
  "10^3/ul": "10^3/uL",
  "10*3/ul": "10^3/uL",
  "10^9/l": "10^3/uL",
  "x10^9/l": "10^3/uL",
  "x10e3/ul": "10^3/uL",
  "x10^3/ul": "10^3/uL",
  "thousand/ul": "10^3/uL",
  "thousands/ul": "10^3/uL",
  k_ul: "10^3/uL",
  "k/ul": "10^3/uL",
  "10^6/ul": "10^6/uL",
  "10*6/ul": "10^6/uL",
  "10^12/l": "10^6/uL",
  "x10^12/l": "10^6/uL",
  "x10e6/ul": "10^6/uL",
  "x10^6/ul": "10^6/uL",
  "million/ul": "10^6/uL",
  "millions/ul": "10^6/uL",
  "cells/ul": "cells/uL",
  angstrom: "Angstrom",
  angstroms: "Angstrom",
};
const UNIT_ALIASES: Record<string, string> = { ...BODY_UNIT_ALIASES, ...LAB_UNIT_ALIASES };
const LAB_UNITS = new Set(Object.values(LAB_UNIT_ALIASES));

export function normalizeUnit(value: string | null): string | null {
  if (!value) return null;
  // A lab marks a calculated result "(calc)"; the unit is the one it prints before the mark.
  const normalized = value.trim().replace(/(?<=\S)\s*\(calc\)$/iu, "");
  const lower = normalized.toLowerCase().replaceAll("µ", "u").replaceAll("μ", "u");
  return Object.hasOwn(UNIT_ALIASES, lower) ? UNIT_ALIASES[lower] : normalized;
}

/** A unit labs report results in that this normalisation names, whichever of its spellings the lab printed. */
export function isKnownLabUnit(value: string | null): boolean {
  const unit = normalizeUnit(value);
  return unit !== null && LAB_UNITS.has(unit);
}

export function unitsEquivalent(left: string | null, right: string | null): boolean {
  const normalizedLeft = normalizeUnit(left);
  const normalizedRight = normalizeUnit(right);
  return normalizedLeft !== null && normalizedRight !== null && normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
}

function normalizeWeight(value: number, unit: string | null): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "kg")) {
    return { canonicalUnit: "kg", canonicalValue: value, unit: unit ?? "kg", warnings: [] };
  }
  if (unitsEquivalent(unit, "lb")) {
    return { canonicalUnit: "kg", canonicalValue: Number((value * 0.45359237).toFixed(4)), unit, warnings: [] };
  }
  if (unitsEquivalent(unit, "g")) {
    return { canonicalUnit: "kg", canonicalValue: value / 1000, unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning("Body weight", unit, "kg")] };
}

function normalizeLengthCentimeters(value: number, unit: string | null, label: string): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "cm")) {
    return { canonicalUnit: "cm", canonicalValue: value, unit: unit ?? "cm", warnings: [] };
  }
  if (unitsEquivalent(unit, "in")) {
    return { canonicalUnit: "cm", canonicalValue: Number((value * 2.54).toFixed(4)), unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, "cm")] };
}

function normalizeDurationMinutes(value: number, unit: string | null, label: string): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "minutes")) {
    return { canonicalUnit: "minutes", canonicalValue: value, unit: unit ?? "minutes", warnings: [] };
  }
  if (unitsEquivalent(unit, "hours")) {
    return { canonicalUnit: "minutes", canonicalValue: Number((value * 60).toFixed(4)), unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, "minutes")] };
}

function normalizeCommonCustomValue(
  value: number,
  unit: string | null,
): MetricValueNormalization | null {
  if (unitsEquivalent(unit, "g/dL")) {
    return { canonicalUnit: "g/dL", canonicalValue: value, unit, warnings: [] };
  }
  if (unitsEquivalent(unit, "g/L")) {
    return {
      canonicalUnit: "g/dL",
      canonicalValue: Number((value / 10).toFixed(4)),
      unit,
      warnings: [],
    };
  }
  if (unitsEquivalent(unit, "10^3/uL")) {
    return normalizeCellCount(value, unit, "Lab result");
  }
  if (unitsEquivalent(unit, "cells/uL")) {
    return normalizeCellCount(value, unit, "Lab result");
  }
  return null;
}

const bloodSpecimens = new Set([
  "blood", "whole blood", "venous blood", "capillary blood", "blood venous", "arterial blood",
  "peripheral blood", "venous whole blood", "edta whole blood", "whole blood edta", "bld", "wb",
]);
export function isWholeBloodSpecimen(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return bloodSpecimens.has(value.toLowerCase().replace(/[\s_,()-]+/g, " ").trim());
}

function normalizeWhiteBloodCellCount(value: number, unit: string | null, label: string): MetricValueNormalization {
  const token = unit?.toLowerCase().replace(/[µμ]/g, "u").replaceAll(" ", "");
  if (token === "10*9/l") return normalizeCellCount(value, "10^3/uL", label);
  if (token === "{cells}/ul" || token === "/ul") return normalizeCellCount(value, "cells/uL", label);
  return normalizeCellCount(value, unit, label);
}

function normalizeCellCount(
  value: number,
  unit: string | null,
  label: string,
): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "10^3/uL")) {
    return {
      canonicalUnit: "10^3/uL",
      canonicalValue: value,
      unit: unit ?? "10^3/uL",
      warnings: [],
    };
  }
  if (unitsEquivalent(unit, "cells/uL")) {
    return {
      canonicalUnit: "10^3/uL",
      canonicalValue: Number((value / 1_000).toFixed(4)),
      unit,
      warnings: [],
    };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, "10^3/uL")] };
}

function normalizeAlbumin(value: number, unit: string | null): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "g/dL")) {
    return { canonicalUnit: "g/dL", canonicalValue: value, unit: unit ?? "g/dL", warnings: [] };
  }
  if (unitsEquivalent(unit, "g/L")) {
    return { canonicalUnit: "g/dL", canonicalValue: Number((value / 10).toFixed(4)), unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning("Albumin", unit, "g/dL")] };
}

function normalizePercent(value: number, unit: string | null, label: string): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "percent")) {
    return { canonicalUnit: "percent", canonicalValue: value, unit: unit ?? "percent", warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, "percent")] };
}

function normalizeApoB(value: number, unit: string | null): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "mg/dL")) {
    return { canonicalUnit: "mg/dL", canonicalValue: value, unit: unit ?? "mg/dL", warnings: [] };
  }
  if (unitsEquivalent(unit, "g/L")) {
    return { canonicalUnit: "mg/dL", canonicalValue: Number((value * 100).toFixed(4)), unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning("ApoB", unit, "mg/dL")] };
}

function normalizeCreatinine(value: number, unit: string | null): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "mg/dL")) {
    return { canonicalUnit: "mg/dL", canonicalValue: value, unit: unit ?? "mg/dL", warnings: [] };
  }
  if (unitsEquivalent(unit, "umol/L")) {
    return { canonicalUnit: "mg/dL", canonicalValue: Number((value / 88.42).toFixed(4)), unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning("Creatinine", unit, "mg/dL")] };
}

function normalizeBloodUreaNitrogen(value: number, unit: string | null): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "mg/dL")) {
    return { canonicalUnit: "mg/dL", canonicalValue: value, unit: unit ?? "mg/dL", warnings: [] };
  }
  if (unitsEquivalent(unit, "mmol/L")) {
    return { canonicalUnit: "mg/dL", canonicalValue: Number((value / 0.357).toFixed(4)), unit, warnings: [] };
  }
  return {
    canonicalUnit: null,
    canonicalValue: null,
    unit,
    warnings: [unitWarning("Blood urea nitrogen", unit, "mg/dL")],
  };
}

function normalizeMassConcentration(
  value: number,
  unit: string | null,
  canonicalUnit: "mg/dL",
  mmolToMgDl: number,
  label: string,
): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, canonicalUnit)) {
    return { canonicalUnit, canonicalValue: value, unit: unit ?? canonicalUnit, warnings: [] };
  }
  if (unitsEquivalent(unit, "mmol/L")) {
    return { canonicalUnit, canonicalValue: Number((value * mmolToMgDl).toFixed(4)), unit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, canonicalUnit)] };
}

function normalizeBilirubin(
  value: number,
  unit: string | null,
  label: string,
): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, "mg/dL")) {
    return { canonicalUnit: "mg/dL", canonicalValue: value, unit: unit ?? "mg/dL", warnings: [] };
  }
  if (unitsEquivalent(unit, "umol/L")) {
    return {
      canonicalUnit: "mg/dL",
      canonicalValue: Number((value / 17.1).toFixed(4)),
      unit,
      warnings: [],
    };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, "mg/dL")] };
}

function normalizeExactUnit(value: number, unit: string | null, expectedUnit: string, label: string): MetricValueNormalization {
  if (!unit || unitsEquivalent(unit, expectedUnit)) {
    return { canonicalUnit: expectedUnit, canonicalValue: value, unit: unit ?? expectedUnit, warnings: [] };
  }
  return { canonicalUnit: null, canonicalValue: null, unit, warnings: [unitWarning(label, unit, expectedUnit)] };
}

function unitWarning(label: string, unit: string | null, expectedUnit: string): MetricSelectionWarning {
  return {
    code: "UNIT_NOT_NORMALIZED",
    message: `${label} uses ${unit ?? "an unknown unit"}; expected ${expectedUnit}.`,
  };
}
