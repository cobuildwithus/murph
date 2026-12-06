import { listLabResultMetricDefinitions, normalizeUnit } from "@murphai/health-metrics";
import { describe, expect, it } from "vitest";
import { TYPICAL_RANGES, typicalRange } from "./typical-ranges";

const reading = (value: number, unit: string, flag: string | null = null, fasting = false, name = "Result") =>
  ({ value, unit, flag, fasting, name });
const woman = { sex: "female", age: 40 } as const, man = { sex: "male", age: 40 } as const;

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
        expect(source, def.key).toMatch(/ABIM|Mayo Clinic|Labcorp|Diabetes|NCEP|EAS\/EFLM|KDIGO|Atherosclerosis|AHA\/CDC|Endocrine Society/);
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
    expect(typicalRange("hemoglobin", reading(15.5, "g/dL"), woman)).toEqual({ low: 11.6, high: 15 });
    expect(typicalRange("hemoglobin", reading(15.5, "g/dL"), man)).toEqual({ low: 13.2, high: 16.6 });
    expect(typicalRange("hemoglobin", reading(15.5, "g/dL"), { sex: null, age: 40 })).toBeUndefined();
    expect(typicalRange("hdl-c", reading(45, "mg/dL"), woman)).toEqual({ low: 50 });
    expect(typicalRange("hdl-c", reading(45, "mg/dL"), man)).toEqual({ low: 40 });
    expect(typicalRange("creatine-kinase", reading(150, "U/L"), woman)).toEqual({ low: 26, high: 192 });
    expect(typicalRange("creatine-kinase", reading(150, "U/L"), man)).toEqual({ low: 39, high: 308 });
    // A woman's estradiol and FSH depend on her cycle: only a man's have a range.
    expect(typicalRange("estradiol", reading(30, "pg/mL"), woman)).toBeUndefined();
    expect(typicalRange("estradiol", reading(30, "pg/mL"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("follicle-stimulating-hormone", reading(5, "IU/L"), man)).toEqual({ low: 1.2, high: 15.8 });
    // Assay-dependent and age-banded hormones have none.
    expect(typicalRange("free-testosterone", reading(90, "pg/mL"), man)).toBeUndefined();
    expect(typicalRange("dhea-sulfate", reading(200, "mcg/dL"), man)).toBeUndefined();
  });

  it("give none to a member known to be under 18, and apply to one whose age is unknown", () => {
    expect(typicalRange("alt", reading(30, "U/L"), { sex: "male", age: 17 })).toBeUndefined();
    expect(typicalRange("alt", reading(30, "U/L"), { sex: "male", age: 18 })).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(30, "U/L"), { sex: null, age: null })).toEqual({ low: 10, high: 40 });
  });

  it("give none in a unit the range isn't in, and pick the range in the result's own unit", () => {
    expect(typicalRange("c-peptide", reading(0.5, "nmol/L", null, true), man)).toBeUndefined();
    expect(typicalRange("lipoprotein-a", reading(40, "nmol/L"), man)).toEqual({ high: 75, exclusive: true });
    expect(typicalRange("lipoprotein-a", reading(20, "mg/dL"), man)).toEqual({ high: 30, exclusive: true });
    expect(typicalRange("iron", reading(90, "µg/dL"), woman)).toEqual({ low: 35, high: 145 });
    expect(typicalRange("insulin", reading(6, "µIU/mL", null, true), woman)).toEqual({ high: 20, exclusive: true });
    expect(typicalRange("mean-corpuscular-hemoglobin", reading(30, "pg"), woman)).toEqual({ low: 26.6, high: 33 });
  });

  it("give glucose, insulin and C-peptide a range only on a fasting draw, and triglycerides the looser one otherwise", () => {
    expect(typicalRange("glucose", reading(92, "mg/dL"), man)).toBeUndefined();
    expect(typicalRange("glucose", reading(92, "mg/dL", null, true), man)).toEqual({ low: 70, high: 99 });
    expect(typicalRange("insulin", reading(6, "mIU/L"), man)).toBeUndefined();
    expect(typicalRange("c-peptide", reading(2, "ng/mL"), man)).toBeUndefined();
    expect(typicalRange("c-peptide", reading(2, "ng/mL", null, true), man)).toEqual({ low: 0.8, high: 3.1 });
    expect(typicalRange("triglycerides", reading(120, "mg/dL", null, true), man)).toEqual({ high: 150, exclusive: true });
    // 160 is high fasting, but a draw not known to be fasting is read on 175 and passes.
    expect(typicalRange("triglycerides", reading(160, "mg/dL", null, true), man)).toEqual({ high: 150, exclusive: true });
    expect(typicalRange("triglycerides", reading(160, "mg/dL"), man)).toEqual({ high: 175, exclusive: true });
  });

  it("give the heart-risk CRP range only to a test named high-sensitivity", () => {
    const crp = (name: string) => typicalRange("hs-crp", reading(4, "mg/L", null, false, name), man);
    for (const name of ["hs-CRP", "HSCRP", "CRP, hs", "C-Reactive Protein, High Sensitivity", "C-Reactive Protein, Cardiac", "Cardio CRP"])
      expect(crp(name), name).toEqual({ high: 3 });
    for (const name of ["C-Reactive Protein", "CRP", "C-Reactive Protein, Quantitative"]) expect(crp(name), name).toBeUndefined();
  });

  it("never stand against a flag the lab gave", () => {
    // ALT 52 reads high on 10–40.
    expect(typicalRange("alt", reading(52, "U/L"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(52, "U/L", "high"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(52, "U/L", "normal"), man)).toBeUndefined();
    // An abnormal with no side takes the range's side; one the range calls normal keeps no range.
    expect(typicalRange("alt", reading(52, "U/L", "abnormal"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(30, "U/L", "critical"), man)).toBeUndefined();
    // "Below 5.7%": 5.7 itself is outside.
    expect(typicalRange("hba1c", reading(5.7, "percent", "normal"), man)).toBeUndefined();
    expect(typicalRange("hba1c", reading(5.6, "percent", "normal"), man)).toEqual({ high: 5.7, exclusive: true });
  });
});
