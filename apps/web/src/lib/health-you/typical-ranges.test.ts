import { listLabResultMetricDefinitions, normalizeUnit } from "@murphai/health-metrics";
import { describe, expect, it } from "vitest";
import { TYPICAL_RANGES, typicalRange } from "./typical-ranges";

const reading = (value: number, unit: string, flag: string | null = null, fasting = false) => ({ value, unit, flag, fasting });

describe("Murph's typical lab ranges", () => {
  it("give every lab result key a cited range or a reason it has none", () => {
    const keys = listLabResultMetricDefinitions().map((d) => d.key).sort();
    expect(Object.keys(TYPICAL_RANGES).sort()).toEqual(keys);
    for (const def of listLabResultMetricDefinitions()) {
      const entry = TYPICAL_RANGES[def.key];
      if (typeof entry === "string") {
        expect(entry.length, def.key).toBeGreaterThan(20);
        continue;
      }
      expect(entry.length, def.key).toBeGreaterThan(0);
      for (const { unit, range, source } of entry) {
        expect(source, def.key).toMatch(/ABIM|Mayo Clinic|Diabetes|NCEP|KDIGO|Atherosclerosis|AHA\/CDC|Endocrine Society/);
        const sides = "female" in range ? [range.female, range.male] : [range];
        expect(sides.some(Boolean), def.key).toBe(true);
        for (const side of sides) {
          if (!side) continue;
          expect(side.low !== undefined || side.high !== undefined, def.key).toBe(true);
          if (side.low !== undefined && side.high !== undefined) expect(side.low, def.key).toBeLessThan(side.high);
        }
        // A key the catalog fixes a unit for is ranged in that unit.
        if (def.canonicalUnit) expect([unit].flat().map(normalizeUnit), def.key).toContain(normalizeUnit(def.canonicalUnit));
      }
    }
  });

  it("read a value against the range for the member's sex, and give none without a sex", () => {
    expect(typicalRange("hemoglobin", reading(15.5, "g/dL"), "female")).toEqual({ low: 11.6, high: 15 });
    expect(typicalRange("hemoglobin", reading(15.5, "g/dL"), "male")).toEqual({ low: 13.2, high: 16.6 });
    expect(typicalRange("hemoglobin", reading(15.5, "g/dL"), null)).toBeUndefined();
    expect(typicalRange("hdl-c", reading(45, "mg/dL"), "female")).toEqual({ low: 50 });
    expect(typicalRange("hdl-c", reading(45, "mg/dL"), "male")).toEqual({ low: 40 });
    // A woman's estradiol depends on her cycle: only a man's has a range.
    expect(typicalRange("estradiol", reading(40, "pg/mL"), "female")).toBeUndefined();
    expect(typicalRange("estradiol", reading(40, "pg/mL"), "male")).toEqual({ low: 20, high: 50 });
  });

  it("give none in a unit the range isn't in, and pick the range in the result's own unit", () => {
    expect(typicalRange("c-peptide", reading(0.5, "nmol/L"), "male")).toBeUndefined();
    expect(typicalRange("lipoprotein-a", reading(40, "nmol/L"), "male")).toEqual({ high: 75, exclusive: true });
    expect(typicalRange("lipoprotein-a", reading(20, "mg/dL"), "male")).toEqual({ high: 30, exclusive: true });
    expect(typicalRange("iron", reading(90, "µg/dL"), "female")).toEqual({ low: 35, high: 145 });
    expect(typicalRange("insulin", reading(6, "µIU/mL", null, true), "female")).toEqual({ high: 20, exclusive: true });
  });

  it("give glucose and insulin a range only on a fasting draw", () => {
    expect(typicalRange("glucose", reading(92, "mg/dL"), "male")).toBeUndefined();
    expect(typicalRange("glucose", reading(92, "mg/dL", null, true), "male")).toEqual({ low: 70, high: 99 });
    expect(typicalRange("insulin", reading(6, "mIU/L"), "male")).toBeUndefined();
  });

  it("never stand against a flag the lab gave", () => {
    // ALT 52 reads high on 10–40.
    expect(typicalRange("alt", reading(52, "U/L"), "male")).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(52, "U/L", "high"), "male")).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(52, "U/L", "normal"), "male")).toBeUndefined();
    // An abnormal with no side takes the range's side; one the range calls normal keeps no range.
    expect(typicalRange("alt", reading(52, "U/L", "abnormal"), "male")).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(30, "U/L", "critical"), "male")).toBeUndefined();
    // "Below 5.7%": 5.7 itself is outside.
    expect(typicalRange("hba1c", reading(5.7, "percent", "normal"), "male")).toBeUndefined();
    expect(typicalRange("hba1c", reading(5.6, "percent", "normal"), "male")).toEqual({ high: 5.7, exclusive: true });
  });
});
