import assert from "node:assert/strict";
import { test } from "vitest";
import {
  isKnownLabUnit,
  normalizeLabResultMetricValue,
  normalizeMetricValue,
  normalizeUnit,
  unitsEquivalent,
} from "../src/normalize.ts";

test("preserves declared exact units, missing-unit defaults, and mismatch warnings", () => {
  const metrics = [
    ["hba1c", "percent", "HbA1c"],
    ["egfr", "mL/min/1.73m^2", "eGFR"],
    ["hs-crp", "mg/L", "hs-CRP"],
    ["ferritin", "ng/mL", "Ferritin"],
    ["mean-corpuscular-hemoglobin", "pg", "Mean corpuscular hemoglobin"],
    ["mean-corpuscular-hemoglobin-concentration", "g/dL", "Mean corpuscular hemoglobin concentration"],
    ["mean-corpuscular-volume", "fL", "Mean corpuscular volume"],
    ["thyroid-stimulating-hormone", "mIU/L", "Thyroid-stimulating hormone"],
    ["alkaline-phosphatase", "U/L", "Alkaline phosphatase"],
    ["alt", "U/L", "ALT"],
    ["ast", "U/L", "AST"],
    ["ggt", "U/L", "GGT"],
  ] as const;

  for (const normalize of [normalizeMetricValue, normalizeLabResultMetricValue]) {
    for (const [metricKey, canonicalUnit, label] of metrics) {
      for (const unit of [null, canonicalUnit]) {
        assert.deepEqual(normalize({ metricKey, unit, value: 12.5 }), {
          canonicalUnit,
          canonicalValue: 12.5,
          unit: canonicalUnit,
          warnings: [],
        }, metricKey);
      }
      assert.deepEqual(normalize({ metricKey, unit: "unsupported", value: 12.5 }), {
        canonicalUnit: null,
        canonicalValue: null,
        unit: "unsupported",
        warnings: [{
          code: "UNIT_NOT_NORMALIZED",
          message: `${label} uses unsupported; expected ${canonicalUnit}.`,
        }],
      }, metricKey);
    }
  }
});

test("keeps canonical percentage defaults when the lab display unit is a percent symbol", () => {
  for (const normalize of [normalizeMetricValue, normalizeLabResultMetricValue]) {
    for (const metricKey of ["lymphocyte-percentage", "red-cell-distribution-width"]) {
      assert.deepEqual(normalize({ metricKey, unit: null, value: 12.5 }), {
        canonicalUnit: "percent",
        canonicalValue: 12.5,
        unit: "percent",
        warnings: [],
      });
    }
  }
});

test("normalizes body percentage keys even when they are custom lab-result metrics", () => {
  for (const metricKey of ["bone-mass-percentage", "body-fat-percentage", "body-water-percentage", "muscle-mass-percentage"]) {
    assert.deepEqual(normalizeLabResultMetricValue({ metricKey, unit: null, value: 12.5 }), {
      canonicalUnit: "percent",
      canonicalValue: 12.5,
      unit: "percent",
      warnings: [],
    });
  }
  assert.deepEqual(normalizeLabResultMetricValue({ metricKey: "body-fat-percentage", unit: "unsupported", value: 12.5 }), {
    canonicalUnit: null,
    canonicalValue: null,
    unit: "unsupported",
    warnings: [{ code: "UNIT_NOT_NORMALIZED", message: "Body Fat Percentage uses unsupported; expected percent." }],
  });
});

test("ignores missing and nonfinite values before conversion routing while retaining source units", () => {
  for (const normalize of [normalizeMetricValue, normalizeLabResultMetricValue]) {
    for (const metricKey of ["body-weight", "glucose", "bilirubin", "hba1c", "custom-metric"]) {
      for (const value of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        assert.deepEqual(normalize({ metricKey, unit: "mmol_l", value }), {
          canonicalUnit: null,
          canonicalValue: null,
          unit: "mmol/L",
          warnings: [],
        });
      }
    }
    assert.deepEqual(normalize({ metricKey: "sleep_duration_hours", unit: null, value: null }), {
      canonicalUnit: null,
      canonicalValue: null,
      unit: "hours",
      warnings: [],
    });
  }
});

test("retains custom metric fallback for names that resemble object properties", () => {
  for (const normalize of [normalizeMetricValue, normalizeLabResultMetricValue]) {
    for (const metricKey of ["constructor", "__proto__", "hasOwnProperty"]) {
      assert.deepEqual(normalize({ metricKey, unit: "points", value: 4 }), {
        canonicalUnit: null,
        canonicalValue: null,
        unit: "points",
        warnings: [],
      });
      assert.deepEqual(normalize({ metricKey, unit: "g/L", value: 40 }), {
        canonicalUnit: "g/dL",
        canonicalValue: 4,
        unit: "g/L",
        warnings: [],
      });
    }
  }
});

test("reads the unit a lab prints before its calculated mark, and names each lab unit it can convert", () => {
  for (const [printed, unit] of [
    ["mg/dL (calc)", "mg/dL"], ["mg/dL(calc)", "mg/dL"], ["% (calc)", "percent"], ["mcg/dL (CALC)", "mcg/dL"],
    ["g/dL (calc)", "g/dL"], ["(calc)", "ratio"], ["calc", "ratio"],
    ["x10E3/uL", "10^3/uL"], ["Thousand/uL", "10^3/uL"], ["K/uL", "10^3/uL"], ["cells/µL", "cells/uL"],
    ["Million/uL", "10^6/uL"], ["x10E6/uL", "10^6/uL"], ["10*6/µL", "10^6/uL"],
    ["% by wt", "percent"], ["uIU/mL", "mIU/L"], ["mIU/mL", "mIU/mL"], ["IU/mL", "IU/mL"],
    ["ng/dL", "ng/dL"], ["NMOL/L", "nmol/L"], ["pg/mL", "pg/mL"], ["µg/dL", "mcg/dL"], ["ug/dL", "mcg/dL"],
    ["mcg/L", "mcg/L"], ["µg/L", "mcg/L"], ["Angstrom", "Angstrom"],
  ] as const) {
    assert.equal(normalizeUnit(printed), unit, printed);
    // The replica stores the normalized unit and the reader normalizes it again.
    assert.equal(normalizeUnit(unit), unit, unit);
    assert.equal(isKnownLabUnit(printed), true, printed);
  }
  // A unit no lab conversion names stays as printed and is not a lab unit.
  for (const printed of ["score (0–100)", "/HPF", "CFU", "mmol/mol", "mEq/L", "Index", "titer", "-5", "/68", "calc)"]) {
    assert.equal(normalizeUnit(printed), printed);
    assert.equal(isKnownLabUnit(printed), false, printed);
  }
  // Body, sleep and activity units are named but are not lab units: a lab result printed in them stays off Health.
  for (const printed of ["score", "count", "kg", "hours", "bpm", "cm", "mmHg", "minutes"]) {
    assert.equal(isKnownLabUnit(printed), false, printed);
  }
  assert.equal(isKnownLabUnit(null), false);
  // mIU/mL is a thousand times uIU/mL, so it is never mIU/L.
  assert.equal(unitsEquivalent("mIU/mL", "uIU/mL"), false);
  assert.equal(unitsEquivalent("mIU/mL", "mIU/L"), false);
  assert.equal(unitsEquivalent("uIU/mL", "mIU/L"), true);
  assert.equal(unitsEquivalent("µg/dL", "mcg/dL"), true);
});

test("converts a calculated cholesterol in its printed unit and a non-HDL cholesterol in mmol/L", () => {
  assert.deepEqual(normalizeLabResultMetricValue({ metricKey: "ldl-c", unit: "mg/dL (calc)", value: 88 }), {
    canonicalUnit: "mg/dL",
    canonicalValue: 88,
    unit: "mg/dL",
    warnings: [],
  });
  assert.equal(normalizeLabResultMetricValue({ metricKey: "non-hdl-cholesterol", unit: "mmol/L", value: 3 }).canonicalValue, 116.01);
  assert.equal(normalizeLabResultMetricValue({ metricKey: "non-hdl-cholesterol", unit: "mg/dL (calc)", value: 124 }).canonicalValue, 124);
  assert.equal(normalizeLabResultMetricValue({ metricKey: "ldl-c", unit: "mg/dL (est)", value: 88 }).canonicalValue, null);
});
