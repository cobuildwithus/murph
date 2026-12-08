import { listLabResultMetricDefinitions, normalizeUnit } from "@murphai/health-metrics";
import { describe, expect, it } from "vitest";
import { labFlag, type LabBounds } from "./evidence";
import { TYPICAL_RANGES, labVerdict, typicalRange, type PrintedResult, type Typical, type TypicalMember } from "./typical-ranges";

const reading = (value: number, unit: string, flag: string | null = null, fasting: boolean | null = false, name = "Result",
  more: { lab?: string | null } = {}) => ({ value, unit, flag, fasting, name, ...more });
const woman = { sex: "female", age: 40 } as const, man = { sex: "male", age: 40 } as const;
/** Murph's own range for a draw, where one applies: the range `labVerdict` reads any result of it against. */
function rangeInCharge(key: string, draw: Pick<PrintedResult, "unit" | "fasting" | "name" | "lab">, member: TypicalMember, lab?: LabBounds) {
  const verdict = labVerdict(key, { ...draw, value: 0, flag: null, range: lab, unranged: !lab }, member);
  return verdict.rangeSource ? verdict.range : undefined;
}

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
        expect(source, def.key).toMatch(/ABIM|Mayo Clinic|Labcorp|Quest Diagnostics|Diabetes|NCEP|EAS\/EFLM|KDIGO|Atherosclerosis|CDC|Endocrine Society|World Health Organization/);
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
    expect(typicalRange("hematocrit", reading(46, "percent"), woman)).toEqual({ low: 35.5, high: 44.9 });
    expect(typicalRange("hematocrit", reading(46, "percent"), man)).toEqual({ low: 38.3, high: 48.6 });
    expect(typicalRange("hematocrit", reading(46, "percent"), { sex: null, age: 40 })).toBeUndefined();
    expect(typicalRange("ggt", reading(45, "U/L"), woman)).toEqual({ low: 8, high: 40 });
    expect(typicalRange("ggt", reading(45, "U/L"), man)).toEqual({ low: 9, high: 50 });
    expect(typicalRange("creatine-kinase", reading(150, "U/L"), woman)).toEqual({ low: 26, high: 192 });
    expect(typicalRange("creatine-kinase", reading(150, "U/L"), man)).toEqual({ low: 39, high: 308 });
    // A woman's estradiol and FSH depend on her cycle: only a man's have a range.
    expect(typicalRange("estradiol", reading(30, "pg/mL"), woman)).toBeUndefined();
    expect(typicalRange("estradiol", reading(30, "pg/mL"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("follicle-stimulating-hormone", reading(5, "IU/L"), man)).toEqual({ low: 1.2, high: 15.8 });
    // A free testosterone that names no method, and a DHEA-S with no known age, have none.
    expect(typicalRange("free-testosterone", reading(90, "pg/mL"), man)).toBeUndefined();
    expect(typicalRange("dhea-sulfate", reading(200, "mcg/dL"), { sex: "male", age: null })).toBeUndefined();
  });

  it("give none to a member known to be under 18, and apply to one whose age is unknown", () => {
    expect(typicalRange("alt", reading(30, "U/L"), { sex: "male", age: 17 })).toBeUndefined();
    expect(typicalRange("alt", reading(30, "U/L"), { sex: "male", age: 18 })).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(30, "U/L"), { sex: null, age: null })).toEqual({ low: 10, high: 40 });
  });

  it("give none in a unit the range isn't in, and pick the range in the result's own unit", () => {
    expect(typicalRange("c-peptide", reading(0.5, "nmol/L", null, true), man)).toBeUndefined();
    expect(typicalRange("lipoprotein-a", reading(20, "mg/dL"), man)).toEqual({ high: 30, exclusive: true });
    expect(typicalRange("iron", reading(90, "µg/dL"), woman)).toEqual({ low: 35, high: 145 });
    expect(typicalRange("insulin", reading(6, "µIU/mL", null, true), woman)).toEqual({ high: 20, exclusive: true });
    expect(typicalRange("mean-corpuscular-hemoglobin", reading(30, "pg"), woman)).toEqual({ low: 26.6, high: 33 });
  });

  it("give insulin and C-peptide a range only on a fasting draw, and triglycerides the looser one where the draw doesn't say", () => {
    expect(typicalRange("insulin", reading(6, "mIU/L"), man)).toBeUndefined();
    expect(typicalRange("insulin", reading(6, "mIU/L", null, null), man)).toBeUndefined();
    expect(typicalRange("c-peptide", reading(2, "ng/mL"), man)).toBeUndefined();
    expect(typicalRange("c-peptide", reading(2, "ng/mL", null, true), man)).toEqual({ low: 0.8, high: 3.1 });
    // A draw that doesn't say whether it was fasting is read on 175, and only where its lab printed no range.
    expect(typicalRange("triglycerides", reading(160, "mg/dL", null, null), man)).toEqual({ high: 175, exclusive: true });
    expect(rangeInCharge("triglycerides", reading(160, "mg/dL", null, null), man)).toBeUndefined();
  });

  it("never stand against a flag the lab gave", () => {
    // ALT 52 reads high on 10–40.
    expect(typicalRange("alt", reading(52, "U/L"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(52, "U/L", "high"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(52, "U/L", "normal"), man)).toBeUndefined();
    // An abnormal with no side takes the range's side; one the range calls normal keeps no range.
    expect(typicalRange("alt", reading(52, "U/L", "abnormal"), man)).toEqual({ low: 10, high: 40 });
    expect(typicalRange("alt", reading(30, "U/L", "critical"), man)).toBeUndefined();
    // "Below 20 ng/mL": 20 itself is outside.
    expect(typicalRange("prolactin", reading(20, "ng/mL", "normal"), man)).toBeUndefined();
    expect(typicalRange("prolactin", reading(19.9, "ng/mL", "normal"), man)).toEqual({ high: 20, exclusive: true });
  });

  describe("DHEA-S", () => {
    const dheas = (lab: string | null, age: number | null, sex: "female" | "male" | null,
      { exact = true, value = 150, flag = null as string | null, name = "DHEA-Sulfate" } = {}) =>
      typicalRange("dhea-sulfate", reading(value, "mcg/dL", flag, false, name, { lab }), { sex, age, birthYearExact: exact });
    it("reads each laboratory's own band, and none from an unnamed one", () => {
      // A woman turning 26: Quest's 22–30 runs from 14, Labcorp's 25–34 from 84.8, Mayo's 18–30 from 83.
      expect(dheas("Quest Diagnostics", 26, "female")).toEqual({ low: 14, high: 349 });
      expect(dheas("Labcorp", 26, "female")).toEqual({ low: 84.8, high: 378 });
      expect(dheas("Mayo Clinic Laboratories", 26, "female")).toEqual({ low: 83, high: 377 });
      expect(dheas(null, 26, "female")).toBeUndefined();
      expect(dheas("Example Hospital Lab", 26, "female")).toBeUndefined();
      // Quest's Nichols Institute prints its own interval on the report, not the regional table.
      expect(dheas("Quest Diagnostics Nichols Institute", 26, "female")).toBeUndefined();
      // The tables are immunoassays: a mass spectrometry result gets none.
      expect(dheas("Quest Diagnostics", 26, "female", { name: "DHEA Sulfate, LC/MS/MS" })).toBeUndefined();
      // 60 is normal at Quest and low at Labcorp and Mayo: a lab's Normal keeps a range that calls it low out.
      expect(dheas("Quest", 26, "female", { value: 60, flag: "normal" })).toEqual({ low: 14, high: 349 });
      expect(dheas("Labcorp", 26, "female", { value: 60, flag: "normal" })).toBeUndefined();
      expect(dheas("Mayo", 26, "female", { value: 60, flag: "normal" })).toBeUndefined();
      expect(dheas("Labcorp", 26, "female", { value: 60 })).toEqual({ low: 84.8, high: 378 });
      // A man turning 60 at 320: high at Mayo (51–60, to 299), normal at Labcorp (55–64, to 344.2).
      expect(dheas("Labcorp", 60, "male", { value: 320, flag: "normal" })).toEqual({ low: 48.9, high: 344.2 });
      expect(dheas("Mayo", 60, "male", { value: 320, flag: "normal" })).toBeUndefined();
    });
    it("gives none where the draw may fall either side of a band edge", () => {
      // Turning 30 in the draw's year: 29 or 30, both in Mayo's 18–30. Turning 31: 30 or 31, across the edge.
      expect(dheas("Mayo", 30, "male")).toEqual({ low: 105, high: 728 });
      expect(dheas("Mayo", 31, "male")).toBeUndefined();
      expect(dheas("Mayo", 32, "male")).toEqual({ low: 57, high: 522 });
      expect(dheas("Mayo", 71, "female", { value: 100 })).toBeUndefined();
      expect(dheas("Mayo", 72, "female", { value: 100 })).toEqual({ low: 5.3, high: 124 });
      // Quest's 61–70 and 70-and-over rows share 70: turning 70 is 69 or 70, turning 71 is 70 or 71.
      expect(dheas("Quest", 70, "male", { value: 100 })).toEqual({ low: 20, high: 217 });
      expect(dheas("Quest", 71, "male", { value: 100 })).toEqual({ low: 3, high: 225 });
      // Labcorp's 15–19 band holds a member turning 18 whichever side of the birthday; Quest's adult rows start at 18.
      expect(dheas("Labcorp", 18, "male")).toEqual({ low: 115.3, high: 459.6 });
      expect(dheas("Quest", 18, "male")).toBeUndefined();
      expect(dheas("Quest", 19, "male")).toEqual({ low: 20, high: 480 });
      // A birth year worked out from a stated age may be a year early: the member may be a year older still.
      expect(dheas("Mayo", 30, "male", { exact: false })).toBeUndefined();
      expect(dheas("Mayo", 29, "male", { exact: false })).toEqual({ low: 105, high: 728 });
      expect(dheas("Labcorp", 17, "male")).toBeUndefined();
      expect(dheas("Quest", null, "male")).toBeUndefined();
      expect(dheas("Quest", 25, null)).toBeUndefined();
    });
  });

  describe("free testosterone", () => {
    const freeT = (name: string, lab: string | null, member: TypicalMember, value = 100, flag: string | null = null) =>
      typicalRange("free-testosterone", reading(value, "pg/mL", flag, false, name, { lab }), member);
    const adult = (sex: "female" | "male", age: number) => ({ sex, age, birthYearExact: true }) as const;
    it("needs the result to name both its method and its laboratory", () => {
      expect(freeT("Free Testosterone (Calc)", "Quest Diagnostics", adult("male", 40))).toEqual({ low: 46, high: 224 });
      expect(freeT("Free Testosterone (Calc)", "Labcorp", adult("male", 40))).toEqual({ low: 42.3, high: 190 });
      expect(freeT("Free Testosterone, Equilibrium Dialysis", "Labcorp", adult("male", 40))).toEqual({ low: 52, high: 280 });
      expect(freeT("Free Testosterone(Direct)", "Labcorp", adult("male", 45), 12)).toEqual({ low: 6.8, high: 21.5 });
      expect(freeT("Free Testosterone, Analog", "Labcorp", adult("male", 45), 12)).toEqual({ low: 6.8, high: 21.5 });
      // A method named without a laboratory that prints it, or a laboratory with no method named.
      expect(freeT("Free Testosterone (Calc)", null, adult("male", 40))).toBeUndefined();
      expect(freeT("Free Testosterone (Calc)", "Example Hospital Lab", adult("male", 40))).toBeUndefined();
      expect(freeT("Free Testosterone, Equilibrium Dialysis", "Quest Diagnostics", adult("male", 40))).toBeUndefined();
      expect(freeT("Free Testosterone(Direct)", "Quest Diagnostics", adult("male", 45), 12)).toBeUndefined();
      expect(freeT("Testosterone, Free", "Labcorp", adult("male", 40))).toBeUndefined();
      expect(freeT("Free Testosterone, Indirect", "Labcorp", adult("male", 45), 12)).toBeUndefined();
      expect(freeT("Testosterone, Free", "Quest Diagnostics", adult("male", 40))).toBeUndefined();
    });
    it("reads each sex and age band", () => {
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("female", 40), 2)).toEqual({ low: 0.2, high: 5 });
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("male", 75), 40)).toEqual({ low: 6, high: 73 });
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("female", 75), 2)).toEqual({ low: 0.3, high: 5 });
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("male", 70), 40)).toBeUndefined();
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("male", 95), 40)).toBeUndefined();
      expect(freeT("Free Testosterone (Calc)", "Labcorp", adult("female", 25), 2)).toEqual({ low: 1.1, high: 12.9 });
      expect(freeT("Free Testosterone (Calc)", "Labcorp", adult("male", 85), 40)).toEqual({ low: 20.7, high: 97.4 });
      expect(freeT("Free Testosterone, Equilibrium Dialysis", "Labcorp", adult("female", 40), 2)).toEqual({ low: 1.1, high: 6.3 });
      // A woman's direct interval is one for every adult age; a man's turning 30 straddles two bands.
      expect(freeT("Free Testosterone(Direct)", "Labcorp", adult("female", 30), 2)).toEqual({ high: 4.2 });
      expect(freeT("Free Testosterone(Direct)", "Labcorp", adult("male", 30), 12)).toBeUndefined();
      expect(freeT("Free Testosterone(Direct)", "Labcorp", adult("male", 31), 12)).toEqual({ low: 8.7, high: 25.1 });
      expect(freeT("Free Testosterone(Direct)", "Labcorp", adult("male", 80), 12)).toEqual({ low: 6.6, high: 18.1 });
      expect(freeT("Free Testosterone(Direct)", "Labcorp", adult("female", 19), 2)).toBeUndefined();
      expect(freeT("Free Testosterone (Calc)", "Quest", { sex: "male", age: null }, 100)).toBeUndefined();
      expect(freeT("Free Testosterone (Calc)", "Quest", { sex: null, age: 40, birthYearExact: true }, 100)).toBeUndefined();
      // A method's interval in another unit is not that unit's.
      expect(typicalRange("free-testosterone", reading(10, "ng/dL", null, false, "Free Testosterone (Calc)", { lab: "Quest" }),
        adult("male", 40))).toBeUndefined();
    });
    it("stands only with the laboratory's flag", () => {
      // 30 is low on Quest's calculated 46–224: the lab's High or Normal keeps the range out.
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("male", 40), 30, "low")).toEqual({ low: 46, high: 224 });
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("male", 40), 30, "high")).toBeUndefined();
      expect(freeT("Free Testosterone (Calc)", "Quest", adult("male", 40), 30, "normal")).toBeUndefined();
    });
  });

  it("give LDL particle counts a range only for a named method", () => {
    const ldl = (key: string, name: string, value: number, flag: string | null = null) =>
      typicalRange(key, reading(value, "nmol/L", flag, false, name), man);
    expect(ldl("ldl-particle-number", "LDL Particle Number, Ion Mobility", 1000)).toEqual({ high: 1138, exclusive: true });
    expect(ldl("ldl-particle-number", "LDL-P (NMR)", 900)).toEqual({ high: 1000, exclusive: true });
    expect(ldl("ldl-particle-number", "LDL-P, NMR LipoProfile", 1000)).toEqual({ high: 1000, exclusive: true });
    expect(ldl("ldl-small-particles", "LDL Small, Ion Mobility", 100)).toEqual({ high: 142, exclusive: true });
    expect(ldl("ldl-small-particles", "Small LDL-P (NMR)", 527)).toEqual({ high: 527 });
    expect(ldl("ldl-medium-particles", "LDL Medium, Ion Mobility", 300, "high")).toEqual({ high: 215, exclusive: true });
    // NMR reports no medium count; an unnamed method gets nothing.
    expect(ldl("ldl-medium-particles", "Medium LDL-P (NMR)", 300)).toBeUndefined();
    for (const key of ["ldl-particle-number", "ldl-small-particles", "ldl-medium-particles"])
      expect(ldl(key, "LDL particle number", 100), key).toBeUndefined();
    // The ion mobility count of 1200 is high: a lab that called it normal keeps the range out.
    expect(ldl("ldl-particle-number", "LDL Particle Number, Ion Mobility", 1200, "normal")).toBeUndefined();
  });

  it("give red-cell magnesium the reporting laboratory's own interval, and none from an unnamed one", () => {
    const mg = (lab: string | null, value = 5, flag: string | null = null) =>
      typicalRange("magnesium-rbc", reading(value, "mg/dL", flag, false, "Magnesium, RBC", { lab }), woman);
    expect(mg("Quest Diagnostics / Example Clinic")).toEqual({ low: 4, high: 6.4 });
    expect(mg("Labcorp")).toEqual({ low: 3.7, high: 7 });
    expect(mg("Example Health")).toBeUndefined();
    expect(mg(null)).toBeUndefined();
    // 6.6 passes at Labcorp and is high at Quest.
    expect(mg("Labcorp", 6.6, "normal")).toEqual({ low: 3.7, high: 7 });
    expect(mg("Quest", 6.6, "normal")).toBeUndefined();
    expect(mg("Quest", 6.6)).toEqual({ low: 4, high: 6.4 });
  });

  it("give a man's total PSA the 4.0 ng/mL limit the laboratories print, and nothing else from PSA", () => {
    expect(rangeInCharge("psa-total", reading(1.2, "ng/mL"), man)).toEqual({ high: 4 });
    expect(rangeInCharge("psa-total", reading(4.5, "ng/mL"), { sex: "male", age: 25 })).toEqual({ high: 4 });
    expect(rangeInCharge("psa-total", reading(1.2, "ng/mL"), woman)).toBeUndefined();
    expect(rangeInCharge("psa-total", reading(1.2, "ng/mL"), { sex: null, age: 50 })).toBeUndefined();
    for (const member of [man, woman]) expect(typicalRange("psa-total", reading(1.2, "ng/mL"), member)).toBeUndefined();
    expect(typicalRange("psa-free", reading(0.4, "ng/mL"), man)).toBeUndefined();
    expect(rangeInCharge("psa-free", reading(0.4, "ng/mL"), man)).toBeUndefined();
  });

  it("keep none for white-cell shares, a random urine albumin, free PSA and cortisol", () => {
    for (const key of ["neutrophil-percentage", "lymphocyte-percentage", "monocyte-percentage", "eosinophil-percentage",
      "basophil-percentage", "urine-albumin-random-without-creatinine", "psa-free", "psa-percent-free", "cortisol"])
      expect(typeof TYPICAL_RANGES[key], key).toBe("string");
    // A plain morning cortisol may be a dexamethasone suppression sample, where 1 mcg/dL is normal and 6 is not.
    for (const value of [1, 6, 14])
      expect(typicalRange("cortisol", reading(value, "mcg/dL", null, false, "Cortisol, A.M.", { lab: "Quest Diagnostics" }), man))
        .toBeUndefined();
  });

  // Every laboratory interval pinned to the numbers its source prints, so a wrong number in the table fails here.
  describe("each laboratory interval, as its source prints it", () => {
    type Sex = "female" | "male";
    type Pin = [key: string, lab: string | null, name: string, unit: string, sex: Sex, age: number,
      low: number | undefined, high: number | undefined, exclusive: true | undefined];
    const at = (key: string, lab: string | null, name: string, unit: string) =>
      (sex: Sex, age: number, low?: number, high?: number, exclusive?: true): Pin =>
        [key, lab, name, unit, sex, age, low, high, exclusive];
    const dheas = (lab: string) => at("dhea-sulfate", lab, "DHEA-Sulfate", "mcg/dL");
    const quest = dheas("Quest Diagnostics"), labcorp = dheas("Labcorp"), mayo = dheas("Mayo Clinic Laboratories");
    const direct = at("free-testosterone", "Labcorp", "Free Testosterone(Direct)", "pg/mL");
    const labcorpCalc = at("free-testosterone", "Labcorp", "Free Testosterone (Calc)", "pg/mL");
    const questCalc = at("free-testosterone", "Quest", "Free Testosterone (Calc)", "pg/mL");
    const dialysis = at("free-testosterone", "Labcorp", "Free Testosterone, Equilibrium Dialysis", "pg/mL");
    const particles = (key: string, name: string) => at(key, null, name, "nmol/L");
    it.each([
      // Quest, DHEA Sulfate, Immunoassay (402), regional laboratories.
      quest("female", 20, 44, 286), quest("male", 20, 20, 480), quest("female", 26, 14, 349), quest("male", 26, 74, 617),
      quest("female", 36, 19, 237), quest("male", 36, 93, 415), quest("female", 46, 15, 205), quest("male", 46, 61, 442),
      quest("female", 56, 5, 167), quest("male", 56, 32, 279), quest("female", 66, 9, 118), quest("male", 66, 20, 217),
      quest("female", 80, 4, 157), quest("male", 80, 3, 225),
      // Labcorp, DHEA Sulfate (004020).
      labcorp("female", 19, 110, 433.2), labcorp("male", 19, 115.3, 459.6), labcorp("female", 22, 110, 431.7),
      labcorp("male", 22, 164.3, 530.5), labcorp("female", 30, 84.8, 378), labcorp("male", 30, 138.5, 475.2),
      labcorp("female", 40, 57.3, 279.2), labcorp("male", 40, 102.6, 416.3), labcorp("female", 50, 41.2, 243.7),
      labcorp("male", 50, 71.6, 375.4), labcorp("female", 60, 29.4, 220.5), labcorp("male", 60, 48.9, 344.2),
      labcorp("female", 70, 20.4, 186.6), labcorp("male", 70, 30.9, 295.6), labcorp("female", 80, 13.9, 142.8),
      labcorp("male", 80, 20.8, 226.4),
      // Mayo, DHES1.
      mayo("female", 25, 83, 377), mayo("male", 25, 105, 728), mayo("female", 36, 45, 295), mayo("male", 36, 57, 522),
      mayo("female", 46, 27, 240), mayo("male", 46, 34, 395), mayo("female", 56, 16, 195), mayo("male", 56, 20, 299),
      mayo("female", 66, 9.7, 159), mayo("male", 66, 12, 227), mayo("female", 80, 5.3, 124), mayo("male", 80, 6.6, 162),
      // Labcorp, Testosterone, Free, Direct (144980).
      direct("male", 25, 9.3, 26.5), direct("male", 35, 8.7, 25.1), direct("male", 45, 6.8, 21.5),
      direct("male", 55, 7.2, 24), direct("male", 70, 6.6, 18.1), direct("female", 40, undefined, 4.2),
      // Labcorp, Testosterone Free, Profile II, calculated (070130).
      labcorpCalc("female", 25, 1.1, 12.9), labcorpCalc("male", 25, 47.7, 173.9), labcorpCalc("female", 36, 0.7, 7.9),
      labcorpCalc("male", 36, 42.3, 190), labcorpCalc("female", 46, 0.5, 6), labcorpCalc("male", 46, 30.3, 183.2),
      labcorpCalc("female", 56, 0.4, 6.7), labcorpCalc("male", 56, 35.8, 168.2), labcorpCalc("female", 66, 0.4, 7),
      labcorpCalc("male", 66, 34.7, 150.3), labcorpCalc("female", 76, 0.3, 5.7), labcorpCalc("male", 76, 31.7, 120.8),
      labcorpCalc("female", 90, 0.2, 5.6), labcorpCalc("male", 90, 20.7, 97.4),
      // Quest, Testosterone Free, Calculation (18944).
      questCalc("female", 40, 0.2, 5), questCalc("male", 40, 46, 224), questCalc("female", 80, 0.3, 5), questCalc("male", 80, 6, 73),
      // Labcorp, free testosterone by equilibrium dialysis (500726), adults.
      dialysis("female", 40, 1.1, 6.3), dialysis("male", 40, 52, 280),
      // Red-cell magnesium: Quest 623, Labcorp 080283.
      at("magnesium-rbc", "Quest Diagnostics", "Magnesium, RBC", "mg/dL")("female", 40, 4, 6.4),
      at("magnesium-rbc", "Labcorp", "Magnesium, RBC", "mg/dL")("female", 40, 3.7, 7),
      // LDL particles: Quest Cardio IQ ion mobility (91604), Labcorp NMR LipoProfile (884247).
      particles("ldl-particle-number", "LDL Particle Number, Ion Mobility")("male", 40, undefined, 1138, true),
      particles("ldl-particle-number", "LDL-P (NMR)")("male", 40, undefined, 1000, true),
      particles("ldl-small-particles", "LDL Small, Ion Mobility")("male", 40, undefined, 142, true),
      particles("ldl-small-particles", "Small LDL-P (NMR)")("male", 40, undefined, 527),
      particles("ldl-medium-particles", "LDL Medium, Ion Mobility")("male", 40, undefined, 215, true),
    ])("%s at %s, %s in %s: a %s turning %s", (key, lab, name, unit, sex, age, low, high, exclusive) => {
      const inside = low === undefined ? high! / 2 : (low + high!) / 2;
      const expected = { ...(low !== undefined && { low }), ...(high !== undefined && { high }), ...(exclusive && { exclusive }) };
      expect(typicalRange(key, reading(inside, unit, null, false, name, { lab }), { sex, age, birthYearExact: true }))
        .toEqual(expected);
    });
  });

  // Murph's own ranges, pinned to the table the README lists with its sources: a wrong number in the table fails here.
  describe("Murph's own ranges", () => {
    // "below": the upper limit is the guideline's cut-off, and a result on it is past it.
    type Limits = readonly [low: number | null, high: number | null, upper?: "below"];
    const table: [key: string, unit: string, range: Limits | { female: Limits | null; male: Limits | null }][] = [
      ["glucose", "mg/dL", [70, 100, "below"]], ["hba1c", "%", [null, 5.7, "below"]], ["total-cholesterol", "mg/dL", [null, 200, "below"]],
      ["ldl-c", "mg/dL", [null, 100, "below"]], ["hdl-c", "mg/dL", { female: [50, null], male: [40, null] }],
      ["triglycerides", "mg/dL", [null, 150, "below"]], ["non-hdl-cholesterol", "mg/dL", [null, 130, "below"]],
      ["apob", "mg/dL", [null, 90, "below"]],
      ["lipoprotein-a", "nmol/L", [null, 75, "below"]], ["hs-crp", "mg/L", [null, 2]], ["egfr", "mL/min/1.73m2", [60, null]],
      ["vitamin-d", "ng/mL", [20, 50]], ["lead", "ug/dL", [null, 3.5, "below"]], ["mercury", "ug/L", [null, 10]],
      ["hemoglobin", "g/dL", { female: [12, null], male: [13, null] }], ["ferritin", "ng/mL", [30, null]],
      ["sodium", "mmol/L", [135, 145]], ["calcium", "mg/dL", [8.6, 10.2]],
      ["total-testosterone", "ng/dL", { female: null, male: [264, 916] }],
      ["potassium", "mmol/L", [3.5, 5.2]], ["chloride", "mmol/L", [98, 107]], ["carbon-dioxide", "mmol/L", [20, 29]],
      ["phosphate", "mg/dL", [2.5, 4.5]], ["total-bilirubin", "mg/dL", [null, 1.2]],
      ["red-blood-cell-count", "10^6/uL", { female: [3.9, 5.2], male: [4.35, 5.8] }], ["mean-corpuscular-volume", "fL", [80, 98]],
      ["red-cell-distribution-width", "%", [11.7, 15]], ["mean-corpuscular-hemoglobin-concentration", "g/dL", [32, 35]],
      ["total-iron-binding-capacity", "ug/dL", [250, 450]], ["thyroid-stimulating-hormone", "mIU/L", [0.4, 4.5]],
      ["free-t4", "ng/dL", [0.9, 1.7]], ["psa-total", "ng/mL", { female: null, male: [null, 4] }],
    ];
    // The same test under the other keys a report names it by.
    const aliases = ["egfr-ckd-epi", "ldl-calculated", "ldl-chol-calc-nih"];
    const draw = (unit: string, fasting: boolean | null = true, name = "hs-CRP") => ({ unit, fasting, name });
    const limits = (range: Limits | null) => range ? { ...(range[0] !== null && { low: range[0] }),
      ...(range[1] !== null && { high: range[1] }), ...(range[2] && { exclusive: true }) } : undefined;

    it("are these tests and no others", () => {
      const own = Object.entries(TYPICAL_RANGES).filter(([, entries]) => typeof entries !== "string" && entries.some((e) => e.inCharge));
      expect(own.map(([key]) => key).sort()).toEqual([...table.map(([key]) => key), ...aliases].sort());
      expect(rangeInCharge("egfr-ckd-epi", draw("mL/min/1.73m2"), man)).toEqual({ low: 60 });
      for (const key of ["ldl-calculated", "ldl-chol-calc-nih"]) expect(rangeInCharge(key, draw("mg/dL"), man), key).toEqual({ high: 100, exclusive: true });
      // The race-based estimates are tests of their own, read on their lab's range.
      for (const key of ["gfr-mdrd-af-amer", "gfr-mdrd-non-af-amer"]) {
        expect(rangeInCharge(key, draw("mL/min/1.73m2"), man), key).toBeUndefined();
        expect(typicalRange(key, reading(70, "mL/min/1.73m2"), man), key).toEqual({ low: 60 });
      }
    });
    it.each(table)("%s in %s", (key, unit, range) => {
      const sexes = "female" in range ? range : { female: range, male: range };
      expect(rangeInCharge(key, draw(unit), woman)).toEqual(limits(sexes.female));
      expect(rangeInCharge(key, draw(unit), man)).toEqual(limits(sexes.male));
      // A range split by sex needs the member's; any other reads a member of unknown sex or age too.
      expect(rangeInCharge(key, draw(unit), { sex: null, age: null })).toEqual("female" in range ? undefined : limits(range));
      expect(rangeInCharge(key, draw(unit), { sex: "male", age: 17 })).toBeUndefined();
      expect(rangeInCharge(key, draw("kat/L"), man)).toBeUndefined();
    });

    it("read fasting glucose alone, and triglycerides by what the draw says", () => {
      for (const fasting of [false, null]) {
        expect(rangeInCharge("glucose", draw("mg/dL", fasting), man)).toBeUndefined();
        expect(typicalRange("glucose", reading(92, "mg/dL", null, fasting), man)).toBeUndefined();
      }
      expect(rangeInCharge("triglycerides", draw("mg/dL", true), man)).toEqual({ high: 150, exclusive: true });
      expect(rangeInCharge("triglycerides", draw("mg/dL", false), man)).toEqual({ high: 175, exclusive: true });
      expect(rangeInCharge("triglycerides", draw("mg/dL", null), man)).toBeUndefined();
    });

    it("never convert a result: Lp(a) by mass keeps its lab's range, and vitamin D has its range in each unit", () => {
      expect(rangeInCharge("lipoprotein-a", draw("mg/dL"), man)).toBeUndefined();
      expect(labVerdict("lipoprotein-a", { ...reading(40, "mg/dL", "normal"), range: { high: 50 }, unranged: false }, man))
        .toEqual({ flag: "normal", range: { high: 50 } });
      // 20 to 50 ng/mL is 50 to 125 nmol/L: one level reads the same in either unit, whatever floor its lab printed.
      expect(rangeInCharge("vitamin-d", draw("nmol/L"), man)).toEqual({ low: 50, high: 125 });
      const vitaminD = (value: number, unit: string) =>
        labVerdict("vitamin-d", { ...reading(value, unit, "low"), range: { low: 75 }, unranged: false }, man).flag;
      expect([vitaminD(60, "nmol/L"), vitaminD(24, "ng/mL")]).toEqual(["normal", "normal"]);
      expect([vitaminD(45, "nmol/L"), vitaminD(18, "ng/mL")]).toEqual(["low", "low"]);
      expect([vitaminD(130, "nmol/L"), vitaminD(52, "ng/mL")]).toEqual(["high", "high"]);
      expect(typicalRange("vitamin-d", reading(80, "nmol/L"), man)).toBeUndefined();
    });

    it("are for blood: a result named for another specimen is left to its lab", () => {
      const urine = (key: string, value: number, unit: string, name: string, range?: LabBounds, flag: string | null = null) =>
        labVerdict(key, { ...reading(value, unit, flag, null, name), range, unranged: !range }, man);
      for (const name of ["Sodium, Urine", "Sodium, Random Urine", "Urinary sodium", "UA Sodium", "Sodium (24 h urine)"]) {
        expect(rangeInCharge("sodium", draw("mmol/L", null, name), man), name).toBeUndefined();
        expect(urine("sodium", 120, "mmol/L", name, { low: 40, high: 220 }), name).toEqual({ flag: "normal", range: { low: 40, high: 220 } });
      }
      expect(urine("chloride", 100, "mmol/L", "Chloride, sweat", undefined, "high")).toEqual({ flag: "high" });
      expect(urine("calcium", 14, "mg/dL", "Calcium, urine")).toEqual({ flag: null });
      expect(urine("mercury", 14, "mcg/L", "Mercury, Urine", { high: 20, exclusive: true }))
        .toEqual({ flag: "normal", range: { high: 20, exclusive: true } });
      expect(urine("total-testosterone", 20, "ng/dL", "Testosterone, Saliva")).toEqual({ flag: null });
      // The blood test's own name still reads on Murph's range.
      expect(urine("sodium", 120, "mmol/L", "Sodium", { low: 40, high: 220 }))
        .toEqual({ flag: "low", range: { low: 135, high: 145 }, rangeSource: "murph" });
    });

    it("read CRP only on a test named high-sensitivity, and a woman's testosterone on her lab's range", () => {
      for (const name of ["hs-CRP", "HSCRP", "CRP, hs", "C-Reactive Protein, High Sensitivity", "C-Reactive Protein, Cardiac", "Cardio CRP"])
        expect(rangeInCharge("hs-crp", draw("mg/L", null, name), man), name).toEqual({ high: 2 });
      for (const name of ["C-Reactive Protein", "CRP", "C-Reactive Protein, Quantitative"]) {
        expect(rangeInCharge("hs-crp", draw("mg/L", null, name), man), name).toBeUndefined();
        expect(typicalRange("hs-crp", reading(4, "mg/L", null, null, name), man), name).toBeUndefined();
      }
      expect(labVerdict("total-testosterone", { ...reading(60, "ng/dL", "high"), range: { low: 8, high: 48 }, unranged: false }, woman))
        .toEqual({ flag: "high", range: { low: 8, high: 48 } });
      expect(typicalRange("total-testosterone", reading(30, "ng/dL"), woman)).toEqual({ low: 18, high: 54 });
      expect(typicalRange("total-testosterone", reading(300, "ng/dL"), man)).toBeUndefined();
    });

    it("decide only whether hemoglobin and ferritin are low: above Murph's lower limit, high is the lab's to call", () => {
      expect(rangeInCharge("hemoglobin", draw("g/dL"), woman, { low: 11.1, high: 15.9 })).toEqual({ low: 12, high: 15.9 });
      expect(rangeInCharge("hemoglobin", draw("g/dL"), man, { low: 13.5 })).toEqual({ low: 13 });
      expect(rangeInCharge("ferritin", draw("ng/mL"), man, { low: 38, high: 380 })).toEqual({ low: 30, high: 380 });
      expect(rangeInCharge("ferritin", draw("ng/mL"), man)).toEqual({ low: 30 });
      // "<400" leaves 400 itself out. A limit under Murph's own lower limit is no upper limit.
      expect(rangeInCharge("ferritin", draw("ng/mL"), man, { high: 400, exclusive: true })).toEqual({ low: 30, high: 400, exclusive: true });
      expect(rangeInCharge("ferritin", draw("ng/mL"), man, { low: 2, high: 20 })).toEqual({ low: 30 });
      // No other test borrows from the lab.
      expect(rangeInCharge("sodium", draw("mmol/L"), man, { low: 136, high: 146 })).toEqual({ low: 135, high: 145 });
      const murph = (flag: string | null, range: LabBounds, more: { abnormal?: true } = {}) => ({ flag, range, rangeSource: "murph", ...more });
      const ferritin = (value: number, flag: string | null, range?: LabBounds, comparator?: "<" | ">") =>
        labVerdict("ferritin", { ...reading(value, "ng/mL", flag), range, unranged: false, ...(comparator && { comparator }) }, woman);
      // Low is Murph's: 34 is low on the lab's 38–380 and in range on Murph's, and 25 is low whatever the lab called it.
      expect(ferritin(34, "low", { low: 38, high: 380 })).toEqual(murph("normal", { low: 30, high: 380 }));
      expect(ferritin(34, "low")).toEqual(murph("normal", { low: 30 }));
      for (const said of ["normal", "high", "abnormal", null]) expect(ferritin(25, said), String(said)).toEqual(murph("low", { low: 30 }));
      // High by the lab's upper limit, "<400" included: 400 is past it, and 30 is still in range.
      expect(ferritin(400, null, { low: 38, high: 380 })).toEqual(murph("high", { low: 30, high: 380 }));
      expect(ferritin(400, null, { high: 400, exclusive: true })).toEqual(murph("high", { low: 30, high: 400, exclusive: true }));
      expect(ferritin(399, null, { high: 400, exclusive: true }).flag).toBe("normal");
      expect(ferritin(30, null, { high: 400, exclusive: true }).flag).toBe("normal");
      expect(ferritin(1650, null, { low: 38, high: 380 }, ">").flag).toBe("high");
      // With no upper limit Murph can read, the lab's High flag stands, printed past a value or not.
      expect(ferritin(1150, "high")).toEqual(murph("high", { low: 30 }));
      expect(ferritin(1650, "high", undefined, ">")).toEqual(murph("high", { low: 30 }));
      // A flag that says only abnormal or critical is never "In range".
      for (const said of ["abnormal", "critical"]) {
        expect(ferritin(1150, said), said).toEqual(murph(null, { low: 30 }, { abnormal: true }));
        expect(ferritin(200, said, { low: 38, high: 380 }), said).toEqual(murph(null, { low: 30, high: 380 }, { abnormal: true }));
        expect(ferritin(400, said, { low: 38, high: 380 }), said).toEqual(murph("high", { low: 30, high: 380 }, { abnormal: true }));
      }
      // A result the lab called normal, or said nothing of, with no upper limit: in range on "at least 30".
      for (const said of ["normal", null, "unknown"]) expect(ferritin(1150, said), String(said)).toEqual(murph("normal", { low: 30 }));
      const hemoglobin = (value: number, flag: string | null, range?: LabBounds) =>
        labVerdict("hemoglobin", { ...reading(value, "g/dL", flag), range, unranged: false }, man);
      expect(hemoglobin(19, "high")).toEqual(murph("high", { low: 13 }));
      expect(hemoglobin(19, null, { low: 13.2, high: 17.1 })).toEqual(murph("high", { low: 13, high: 17.1 }));
      expect(hemoglobin(12.6, "normal", { low: 12.5, high: 17 })).toEqual(murph("low", { low: 13, high: 17 }));
      // On any other test of Murph's own, the lab's flag is not read.
      expect(labVerdict("egfr", { ...reading(120, "mL/min/1.73m2", "high"), unranged: true }, man)).toEqual(murph("normal", { low: 60 }));
    });

    it("decide against the lab's range and flag, either way, and count a limit in", () => {
      const verdict = (key: string, value: number, unit: string, flag: string | null, range?: LabBounds, comparator?: "<" | ">") =>
        labVerdict(key, { ...reading(value, unit, flag, true, "hs-CRP"), range, unranged: !range, ...(comparator && { comparator }) }, man);
      const murph = (flag: string | null, range: LabBounds) => ({ flag, range, rangeSource: "murph" });
      // The lab says low, Murph says in range; the lab says normal, Murph says high.
      expect(verdict("vitamin-d", 25, "ng/mL", "low", { low: 30, high: 100 })).toEqual(murph("normal", { low: 20, high: 50 }));
      expect(verdict("vitamin-d", 60, "ng/mL", "normal", { low: 30, high: 100 })).toEqual(murph("high", { low: 20, high: 50 }));
      // A flag printed with no range, and one that says only abnormal, are not read either.
      expect(verdict("thyroid-stimulating-hormone", 4.4, "mIU/L", "high")).toEqual(murph("normal", { low: 0.4, high: 4.5 }));
      expect(verdict("potassium", 4.1, "mmol/L", "critical")).toEqual(murph("normal", { low: 3.5, high: 5.2 }));
      // "Below 5.7": 5.6 is in range and 5.7 itself is high, whatever its lab's "up to 5.7" says.
      expect(verdict("hba1c", 5.6, "percent", null).flag).toBe("normal");
      expect(verdict("hba1c", 5.7, "percent", "normal", { high: 5.7 }).flag).toBe("high");
      expect(verdict("ldl-c", 100, "mg/dL", "normal", { high: 100 }).flag).toBe("high");
      // A result printed past a value is read as any range reads one.
      expect(verdict("hs-crp", 0.2, "mg/L", null, undefined, "<")).toEqual(murph("normal", { high: 2 }));
      expect(verdict("vitamin-d", 13, "ng/mL", null, undefined, "<").flag).toBe("low");
      expect(verdict("vitamin-d", 30, "ng/mL", null, undefined, "<").flag).toBeNull();
      expect(verdict("egfr", 60, "mL/min/1.73m2", "low", { low: 90 }, ">").flag).toBe("normal");
    });

    it("cut off at the guideline's number, so a result converted to a value just under it is in range", () => {
      const flags = (key: string, unit: string, fasting: boolean | null, values: number[]) => values.map((value) =>
        labVerdict(key, { ...reading(value, unit, null, fasting, "hs-CRP"), unranged: true }, man).flag);
      // 5.5 mmol/L of glucose is 99.1 mg/dL; 5.15 mmol/L of cholesterol is 199.15; 2.57 mmol/L of LDL is 99.4.
      expect(flags("glucose", "mg/dL", true, [69.9, 70, 99, 99.1001, 100])).toEqual(["low", "normal", "normal", "normal", "high"]);
      expect(flags("total-cholesterol", "mg/dL", null, [199, 199.15, 200])).toEqual(["normal", "normal", "high"]);
      expect(flags("ldl-c", "mg/dL", null, [99, 99.4, 100])).toEqual(["normal", "normal", "high"]);
      expect(flags("non-hdl-cholesterol", "mg/dL", null, [129.6, 130])).toEqual(["normal", "high"]);
      expect(flags("apob", "mg/dL", null, [89.5, 90])).toEqual(["normal", "high"]);
      expect(flags("lipoprotein-a", "nmol/L", null, [74.3, 75])).toEqual(["normal", "high"]);
      expect(flags("triglycerides", "mg/dL", true, [149.5, 150])).toEqual(["normal", "high"]);
      expect(flags("triglycerides", "mg/dL", false, [174.5, 175])).toEqual(["normal", "high"]);
      expect(flags("hba1c", "percent", null, [5.65, 5.7])).toEqual(["normal", "high"]);
      expect(flags("lead", "mcg/dL", null, [3.45, 3.5])).toEqual(["normal", "high"]);
      // "At most": the limit itself is in range.
      expect(flags("hs-crp", "mg/L", null, [2, 2.01])).toEqual(["normal", "high"]);
      expect(flags("mercury", "mcg/L", null, [10, 10.1])).toEqual(["normal", "high"]);
      expect(flags("sodium", "mmol/L", null, [135, 145, 145.1])).toEqual(["normal", "normal", "high"]);
    });

    it("leave a test Murph has no range of its own for to its lab", () => {
      // ALT 44: normal on its lab's 9–46, whatever Murph's typical 10–40 would say.
      expect(labVerdict("alt", { ...reading(44, "U/L", null), range: { low: 9, high: 46 }, unranged: false }, man))
        .toEqual({ flag: "normal", range: { low: 9, high: 46 } });
      expect(labVerdict("alt", { ...reading(44, "U/L", "abnormal"), unranged: true }, man))
        .toEqual({ flag: null, typical: { low: 10, high: 40 }, abnormal: true });
      // Unflagged on a report that flagged others: one its lab passed, so the typical range may only agree.
      expect(labVerdict("alt", { ...reading(44, "U/L", null), unranged: true, passed: true }, man)).toEqual({ flag: null });
      expect(labVerdict("alt", { ...reading(30, "U/L", null), unranged: true, passed: true }, man))
        .toEqual({ flag: null, typical: { low: 10, high: 40 } });
    });
  });

  // Every entry, generated: a value just inside each limit reads normal and one just outside reads past it, and a
  // value the lab flagged the other way never gets the range.
  describe("every entry", () => {
    const names = ["Result", "hs-CRP", "LDL Particle Number, Ion Mobility", "LDL-P (NMR)", "Free Testosterone (Calc)",
      "Free Testosterone(Direct)", "Free Testosterone, Equilibrium Dialysis"];
    const labs = ["Quest Diagnostics", "Labcorp", "Mayo Clinic Laboratories"];
    const cases = Object.entries(TYPICAL_RANGES).flatMap(([key, entries]) => typeof entries === "string" ? [] :
      entries.flatMap((entry, index) => ("female" in entry.range
        ? (["female", "male"] as const).flatMap((sex) => {
          const range = (entry.range as { female: LabBounds | null; male: LabBounds | null })[sex];
          return range ? [{ key, index, entry, sex, range }] : [];
        })
        : [{ key, index, entry, sex: "male" as const, range: entry.range as LabBounds }])));
    const typical = cases.filter((c) => !c.entry.inCharge), own = cases.filter((c) => c.entry.inCharge);
    const setup = ({ entry, sex }: { entry: Typical; sex: "female" | "male" }) => {
      const name = names.find((n) => !entry.named || entry.named.test(n));
      const lab = entry.lab ? labs.find((l) => entry.lab!.test(l)) : null;
      const [from, to] = entry.ages ?? [40, 40];
      // The youngest age certainly inside the band, and an adult's.
      const age = entry.ages ? (to === Infinity ? from + 5 : Math.min(Math.max(from + 1, 19), to)) : 40;
      return { name, lab, member: { sex, age, birthYearExact: true }, unit: [entry.unit].flat()[0]!, fasting: entry.fasting ?? null };
    };
    it("can be reached: every qualifier has a sample that names it", () => {
      expect(cases.length).toBeGreaterThan(100);
      for (const c of cases) {
        const { name, lab } = setup(c);
        expect(name, `${c.key} #${c.index}`).toBeDefined();
        expect(lab, `${c.key} #${c.index}`).not.toBeUndefined();
      }
    });
    it.each(typical.map((c) => [`${c.key} #${c.index} ${c.sex}`, c] as const))("%s", (_, c) => {
      const { name, lab, member, unit, fasting } = setup(c);
      const at = (value: number, flag: string | null = null) =>
        typicalRange(c.key, { value, unit, flag, fasting, name: name!, lab }, member);
      const step = (bound: number) => Math.max(Math.abs(bound), 1) * 1e-6;
      const { low, high, exclusive } = c.range;
      const sides = [...(low === undefined ? [] : [[low, -1, "low"] as const]), ...(high === undefined ? [] : [[high, 1, "high"] as const])];
      expect(sides.length).toBeGreaterThan(0);
      for (const [bound, side, past] of sides) {
        const inside = bound - side * step(bound), outside = bound + side * step(bound);
        // The entry under test is the one the reading reaches.
        expect(at(inside)).toEqual(c.range);
        expect(labFlag(inside, null, c.range)).toBe("normal");
        expect(labFlag(bound, null, c.range)).toBe(exclusive ? past : "normal");
        expect(at(outside)).toEqual(c.range);
        expect(labFlag(outside, null, c.range)).toBe(past);
        // The lab's own word wins: a flag the other way, or Normal on a value past the limit, keeps the range out.
        expect(at(outside, past === "high" ? "low" : "high")).toBeUndefined();
        expect(at(outside, "normal")).toBeUndefined();
        expect(at(inside, past)).toBeUndefined();
        expect(at(outside, past)).toEqual(c.range);
        expect(at(inside, "normal")).toEqual(c.range);
      }
      // A member known to be under 18 never gets it.
      expect(typicalRange(c.key, { value: sides[0]![0], unit, flag: null, fasting, name: name!, lab }, { ...member, age: 17 }))
        .toBeUndefined();
    });
    // Murph's own range decides whatever the lab said: any flag it gave, and any range it printed.
    it.each(own.map((c) => [`${c.key} #${c.index} ${c.sex}, Murph's own`, c] as const))("%s", (_, c) => {
      const { name, lab, member, unit, fasting } = setup(c);
      const draw = { unit, fasting, name: name!, lab };
      const step = (bound: number) => Math.max(Math.abs(bound), 1) * 1e-6;
      const { low, high, exclusive } = c.range;
      const sides = [...(low === undefined ? [] : [[low, -1, "low"] as const]), ...(high === undefined ? [] : [[high, 1, "high"] as const])];
      expect(sides.length).toBeGreaterThan(0);
      expect(rangeInCharge(c.key, draw, member)).toEqual(c.range);
      // A cut-off is an upper limit: the lower limit of a range with both is always in range.
      const cutOff = exclusive ? (high === undefined ? "low" : "high") : null;
      for (const [bound, side, past] of sides) {
        const limit = (at: "low" | "high", bound: number): LabBounds => (at === "low" ? { low: bound } : { high: bound });
        const other = past === "high" ? "low" : "high";
        const on = cutOff === past ? past : "normal";
        for (const [value, flag] of [[bound - side * step(bound), "normal"], [bound, on], [bound + side * step(bound), past]] as const)
          for (const said of [null, "normal", "high", "low", "abnormal", "critical", "unknown"])
            // A lab range that says the opposite: its limit on the far side of the value.
            for (const range of [undefined, limit(other, value - side * 2 * step(bound)), limit(past, value - side * 2 * step(bound))]) {
              const verdict = labVerdict(c.key, { ...draw, value, flag: said, range, unranged: !range, passed: true }, member);
              // Where Murph sets the lower limit alone, a result not low on it takes the lab's word for high: here its
              // flag, as each upper limit it printed sits above the value.
              const printed = c.entry.labHigh ? range?.high : undefined;
              const theirs = c.entry.labHigh && flag !== "low" ? said : null;
              const unsaid = theirs === "abnormal" || theirs === "critical";
              expect(verdict, `${value} ${said} ${JSON.stringify(range)}`).toEqual({
                flag: theirs === "high" ? "high" : unsaid ? null : flag,
                range: { ...c.range, ...(printed !== undefined && { high: printed }) }, rangeSource: "murph", ...(unsaid && { abnormal: true }) });
            }
      }
      // A member known to be under 18 is read as before: the lab's flag, then its range.
      expect(rangeInCharge(c.key, draw, { ...member, age: 17 })).toBeUndefined();
      expect(labVerdict(c.key, { ...draw, value: sides[0]![0], flag: "high", unranged: true }, { ...member, age: 17 })).toEqual({ flag: "high" });
    });
  });
});
