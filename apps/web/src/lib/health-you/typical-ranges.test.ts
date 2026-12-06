import { listLabResultMetricDefinitions, normalizeUnit } from "@murphai/health-metrics";
import { describe, expect, it } from "vitest";
import { labFlag, type LabBounds } from "./evidence";
import { morningDraw, TYPICAL_RANGES, typicalRange, type Typical, type TypicalMember } from "./typical-ranges";

const reading = (value: number, unit: string, flag: string | null = null, fasting = false, name = "Result",
  more: { lab?: string | null } = {}) => ({ value, unit, flag, fasting, name, ...more });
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
        expect(source, def.key).toMatch(/ABIM|Mayo Clinic|Labcorp|Quest Diagnostics|Diabetes|NCEP|EAS\/EFLM|KDIGO|Atherosclerosis|AHA\/CDC|Endocrine Society/);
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

  describe("cortisol", () => {
    const cortisol = (lab: string | null, name = "Cortisol, AM", value = 12, flag: string | null = null) =>
      typicalRange("cortisol", reading(value, "mcg/dL", flag, false, name, { lab }), man);
    it("calls a draw morning only by its test name", () => {
      for (const name of ["Cortisol, AM", "Cortisol - A.M.", "CORTISOL AM", "Cortisol (8 a.m.)", "Morning cortisol"])
        expect(morningDraw(name), name).toBe(true);
      for (const name of ["Cortisol", "Cortisol, PM", "Cortisol p.m.", "Cortisol, Evening", "Cortisol, Midnight",
        "Cortisol AM/PM", "Cortisol, Total"])
        expect(morningDraw(name), name).toBe(false);
      // A word that only contains "am" is no time.
      expect(morningDraw("Cortisol, Amplified")).toBe(false);
      expect(cortisol("Quest Diagnostics", "Cortisol")).toBeUndefined();
      expect(cortisol("Quest Diagnostics", "Cortisol, PM")).toBeUndefined();
    });
    it("reads a morning test on its own laboratory's interval for its method, and gives none otherwise", () => {
      expect(cortisol("Quest Diagnostics / Example Clinic")).toEqual({ low: 4, high: 22 });
      expect(cortisol("Quest Diagnostics", "Cortisol, Total, LC/MS, AM")).toEqual({ low: 4.6, high: 20.6 });
      expect(cortisol("LabCorp Burlington")).toEqual({ low: 6.2, high: 19.4 });
      expect(cortisol("Laboratory Corporation of America")).toEqual({ low: 6.2, high: 19.4 });
      expect(cortisol("Mayo Clinic Laboratories")).toEqual({ low: 7, high: 25 });
      expect(cortisol("Mayo Clinic Laboratories", "Cortisol, Mass Spectrometry, AM")).toEqual({ low: 5, high: 25 });
      expect(cortisol("Mayo Clinic Laboratories", "Cortisol (LC-MS/MS), a.m.")).toEqual({ low: 5, high: 25 });
      // Labcorp's mass spectrometry interval isn't in the table.
      expect(cortisol("Labcorp", "Cortisol, LC/MS/MS, AM")).toBeUndefined();
      expect(typicalRange("cortisol", reading(12, "µg/dL", null, false, "Cortisol, AM", { lab: "Quest" }), woman))
        .toEqual({ low: 4, high: 22 });
      expect(cortisol("Example Hospital Lab")).toBeUndefined();
      expect(cortisol(null)).toBeUndefined();
      expect(typicalRange("cortisol", reading(12, "nmol/L", null, false, "Cortisol, AM", { lab: "Quest" }), man)).toBeUndefined();
      // 5.0 passes Quest's immunoassay and Mayo's mass spectrometry but sits under Labcorp's and Mayo's immunoassay.
      expect(cortisol("Quest", "Cortisol, AM", 5, "normal")).toEqual({ low: 4, high: 22 });
      expect(cortisol("Mayo", "Cortisol, AM, Mass Spec", 5, "normal")).toEqual({ low: 5, high: 25 });
      expect(cortisol("Mayo", "Cortisol, AM", 5, "normal")).toBeUndefined();
      expect(cortisol("Labcorp", "Cortisol, AM", 5, "normal")).toBeUndefined();
      expect(cortisol("Labcorp", "Cortisol, AM", 5)).toEqual({ low: 6.2, high: 19.4 });
    });
    it("gives none to a stimulation, suppression or timed test, or a free, salivary or urine cortisol", () => {
      for (const name of ["Cortisol, AM, post dexamethasone", "Cortisol AM (Dex Suppression)", "Cortisol, AM, suppressed",
        "Cortisol AM, ACTH stimulated", "Cortisol, Cosyntropin, AM", "Cortisol stim AM", "Cortisol AM 30 min",
        "Cortisol AM 60 Minutes", "Cortisol, AM, 1 hr", "Cortisol, Free, AM", "Salivary Cortisol, AM",
        "Cortisol, Saliva, Morning", "Cortisol, Urine, AM", "Urinary free cortisol, morning", "Cortisol, AM, LC/MS, post dexamethasone"]) {
        expect(cortisol("Quest Diagnostics", name), name).toBeUndefined();
        expect(cortisol("Mayo Clinic Laboratories", name), name).toBeUndefined();
      }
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
    expect(typicalRange("psa-total", reading(1.2, "ng/mL"), man)).toEqual({ high: 4 });
    expect(typicalRange("psa-total", reading(4, "ng/mL"), man)).toEqual({ high: 4 });
    expect(typicalRange("psa-total", reading(4.5, "ng/mL", "high"), { sex: "male", age: 25 })).toEqual({ high: 4 });
    expect(typicalRange("psa-total", reading(4.5, "ng/mL", "normal"), man)).toBeUndefined();
    expect(typicalRange("psa-total", reading(1.2, "ng/mL"), woman)).toBeUndefined();
    expect(typicalRange("psa-total", reading(1.2, "ng/mL"), { sex: null, age: 50 })).toBeUndefined();
    expect(typicalRange("psa-free", reading(0.4, "ng/mL"), man)).toBeUndefined();
  });

  it("keep none for white-cell shares and a random urine albumin", () => {
    for (const key of ["neutrophil-percentage", "lymphocyte-percentage", "monocyte-percentage", "eosinophil-percentage",
      "basophil-percentage", "urine-albumin-random-without-creatinine", "psa-free", "psa-percent-free"])
      expect(typeof TYPICAL_RANGES[key], key).toBe("string");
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
    const morning = (lab: string, name = "Cortisol, AM") => at("cortisol", lab, name, "mcg/dL");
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
      // Morning cortisol: Quest 367 and 11281, Labcorp 004051, Mayo CORT and CINP.
      morning("Quest Diagnostics")("male", 40, 4, 22), morning("Quest Diagnostics", "Cortisol, AM, LC/MS")("male", 40, 4.6, 20.6),
      morning("Labcorp")("male", 40, 6.2, 19.4), morning("Mayo Clinic Laboratories")("male", 40, 7, 25),
      morning("Mayo Clinic Laboratories", "Cortisol, AM, LC-MS/MS")("male", 40, 5, 25),
      // Red-cell magnesium: Quest 623, Labcorp 080283.
      at("magnesium-rbc", "Quest Diagnostics", "Magnesium, RBC", "mg/dL")("female", 40, 4, 6.4),
      at("magnesium-rbc", "Labcorp", "Magnesium, RBC", "mg/dL")("female", 40, 3.7, 7),
      // Total PSA: Quest 5363 and Labcorp 010322 print the same limit for any adult man.
      at("psa-total", null, "PSA, Total", "ng/mL")("male", 40, undefined, 4),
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

  // Every entry, generated: a value just inside each limit reads normal and one just outside reads past it, and a
  // value the lab flagged the other way never gets the range.
  describe("every entry", () => {
    const names = ["Result", "hs-CRP", "LDL Particle Number, Ion Mobility", "LDL-P (NMR)", "Free Testosterone (Calc)",
      "Free Testosterone(Direct)", "Free Testosterone, Equilibrium Dialysis", "Cortisol, AM", "Cortisol, AM, LC/MS"];
    const labs = ["Quest Diagnostics", "Labcorp", "Mayo Clinic Laboratories"];
    const cases = Object.entries(TYPICAL_RANGES).flatMap(([key, entries]) => typeof entries === "string" ? [] :
      entries.flatMap((entry, index) => ("female" in entry.range
        ? (["female", "male"] as const).flatMap((sex) => {
          const range = (entry.range as { female: LabBounds | null; male: LabBounds | null })[sex];
          return range ? [{ key, index, entry, sex, range }] : [];
        })
        : [{ key, index, entry, sex: "male" as const, range: entry.range as LabBounds }])));
    const setup = ({ entry, sex }: { entry: Typical; sex: "female" | "male" }) => {
      const name = names.find((n) => (!entry.named || entry.named.test(n)) && (!entry.morning || morningDraw(n)));
      const lab = entry.lab ? labs.find((l) => entry.lab!.test(l)) : null;
      const [from, to] = entry.ages ?? [40, 40];
      // The youngest age certainly inside the band, and an adult's.
      const age = entry.ages ? (to === Infinity ? from + 5 : Math.min(Math.max(from + 1, 19), to)) : 40;
      return { name, lab, member: { sex, age, birthYearExact: true }, unit: [entry.unit].flat()[0]!, fasting: entry.fasting === true };
    };
    it("can be reached: every qualifier has a sample that names it", () => {
      expect(cases.length).toBeGreaterThan(100);
      for (const c of cases) {
        const { name, lab } = setup(c);
        expect(name, `${c.key} #${c.index}`).toBeDefined();
        expect(lab, `${c.key} #${c.index}`).not.toBeUndefined();
      }
    });
    it.each(cases.map((c) => [`${c.key} #${c.index} ${c.sex}`, c] as const))("%s", (_, c) => {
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
  });
});
