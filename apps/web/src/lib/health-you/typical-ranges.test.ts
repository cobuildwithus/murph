import { listLabResultMetricDefinitions, normalizeUnit } from "@murphai/health-metrics";
import { describe, expect, it } from "vitest";
import { labFlag, type LabBounds } from "./evidence";
import { morningDraw, TYPICAL_RANGES, typicalRange, type Typical, type TypicalMember } from "./typical-ranges";

const reading = (value: number, unit: string, flag: string | null = null, fasting = false, name = "Result",
  more: { lab?: string | null; morning?: boolean } = {}) => ({ value, unit, flag, fasting, name, ...more });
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
    const dheas = (age: number | null, sex: "female" | "male", birthYearExact = true, value = 150) =>
      typicalRange("dhea-sulfate", reading(value, "mcg/dL"), { sex, age, birthYearExact });
    it("reads each sex against Mayo's interval for the member's age band", () => {
      expect(dheas(25, "male")).toEqual({ low: 105, high: 728 });
      expect(dheas(25, "female")).toEqual({ low: 83, high: 377 });
      expect(dheas(36, "male")).toEqual({ low: 57, high: 522 });
      expect(dheas(36, "female")).toEqual({ low: 45, high: 295 });
      expect(dheas(45, "male", true, 100)).toEqual({ low: 34, high: 395 });
      expect(dheas(45, "female", true, 100)).toEqual({ low: 27, high: 240 });
      expect(dheas(55, "male", true, 100)).toEqual({ low: 20, high: 299 });
      expect(dheas(55, "female", true, 100)).toEqual({ low: 16, high: 195 });
      expect(dheas(65, "male", true, 100)).toEqual({ low: 12, high: 227 });
      expect(dheas(65, "female", true, 100)).toEqual({ low: 9.7, high: 159 });
      expect(dheas(90, "male", true, 100)).toEqual({ low: 6.6, high: 162 });
      expect(dheas(90, "female", true, 100)).toEqual({ low: 5.3, high: 124 });
      expect(dheas(25, "female", true, 80)).toEqual({ low: 83, high: 377 });
    });
    it("gives none where the draw may fall either side of a band edge", () => {
      // Turning 30 in the draw's year: 29 or 30, both in 18–30. Turning 31: 30 or 31, across the edge.
      expect(dheas(30, "male")).toEqual({ low: 105, high: 728 });
      expect(dheas(31, "male")).toBeUndefined();
      expect(dheas(32, "male")).toEqual({ low: 57, high: 522 });
      expect(dheas(71, "female", true, 100)).toBeUndefined();
      expect(dheas(72, "female", true, 100)).toEqual({ low: 5.3, high: 124 });
      // Turning 18: possibly still 17, so no adult band.
      expect(dheas(18, "male")).toBeUndefined();
      expect(dheas(19, "male")).toEqual({ low: 105, high: 728 });
      // A birth year worked out from a stated age may be a year early: the member may be a year older still.
      expect(dheas(30, "male", false)).toBeUndefined();
      expect(dheas(29, "male", false)).toEqual({ low: 105, high: 728 });
      expect(dheas(17, "male")).toBeUndefined();
      expect(dheas(null, "male")).toBeUndefined();
      expect(typicalRange("dhea-sulfate", reading(150, "mcg/dL"), { sex: null, age: 25, birthYearExact: true })).toBeUndefined();
    });
  });

  describe("cortisol", () => {
    it("calls a draw morning by its test name, or by a 7–9 a.m. draw time when the name names no time", () => {
      for (const name of ["Cortisol, AM", "Cortisol - A.M.", "CORTISOL AM", "Cortisol (8 a.m.)", "Morning cortisol"])
        expect(morningDraw(name, null), name).toBe(true);
      for (const name of ["Cortisol, PM", "Cortisol p.m.", "Cortisol, Evening", "Cortisol, Midnight", "Cortisol AM/PM"])
        expect(morningDraw(name, "08:00"), name).toBe(false);
      expect(morningDraw("Cortisol", "07:00")).toBe(true);
      expect(morningDraw("Cortisol", "09:00")).toBe(true);
      expect(morningDraw("Cortisol", "06:59")).toBe(false);
      expect(morningDraw("Cortisol", "09:01")).toBe(false);
      expect(morningDraw("Cortisol", "15:00")).toBe(false);
      expect(morningDraw("Cortisol", null)).toBe(false);
      // A word that only contains "am" is no time.
      expect(morningDraw("Cortisol, Amplified", null)).toBe(false);
    });
    it("reads a morning draw on its own laboratory's morning interval, and gives none otherwise", () => {
      const cortisol = (lab: string | null, morning: boolean, value = 12, flag: string | null = null) =>
        typicalRange("cortisol", reading(value, "mcg/dL", flag, false, "Cortisol", { lab, morning }), man);
      expect(cortisol("Quest Diagnostics / Example Clinic", true)).toEqual({ low: 4, high: 22 });
      expect(cortisol("LabCorp Burlington", true)).toEqual({ low: 6.2, high: 19.4 });
      expect(cortisol("Laboratory Corporation of America", true)).toEqual({ low: 6.2, high: 19.4 });
      expect(cortisol("Mayo Clinic Laboratories", true)).toEqual({ low: 7, high: 25 });
      expect(typicalRange("cortisol", reading(12, "µg/dL", null, false, "Cortisol", { lab: "Quest", morning: true }), woman))
        .toEqual({ low: 4, high: 22 });
      expect(cortisol("Quest Diagnostics", false)).toBeUndefined();
      expect(cortisol("Example Hospital Lab", true)).toBeUndefined();
      expect(cortisol(null, true)).toBeUndefined();
      expect(typicalRange("cortisol", reading(12, "nmol/L", null, false, "Cortisol", { lab: "Quest", morning: true }), man))
        .toBeUndefined();
      // 5.0 passes Quest's interval but sits under Labcorp's and Mayo's: each laboratory's word, not another's.
      expect(cortisol("Quest", true, 5, "normal")).toEqual({ low: 4, high: 22 });
      expect(cortisol("Labcorp", true, 5, "normal")).toBeUndefined();
      expect(cortisol("Labcorp", true, 5)).toEqual({ low: 6.2, high: 19.4 });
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

  // Every entry, generated: a value just inside each limit reads normal and one just outside reads past it, and a
  // value the lab flagged the other way never gets the range.
  describe("every entry", () => {
    const names = ["hs-CRP", "LDL Particle Number, Ion Mobility", "LDL-P (NMR)", "Free Testosterone (Calc)",
      "Free Testosterone(Direct)", "Free Testosterone, Equilibrium Dialysis"];
    const labs = ["Quest Diagnostics", "Labcorp", "Mayo Clinic Laboratories"];
    const cases = Object.entries(TYPICAL_RANGES).flatMap(([key, entries]) => typeof entries === "string" ? [] :
      entries.flatMap((entry, index) => ("female" in entry.range
        ? (["female", "male"] as const).flatMap((sex) => {
          const range = (entry.range as { female: LabBounds | null; male: LabBounds | null })[sex];
          return range ? [{ key, index, entry, sex, range }] : [];
        })
        : [{ key, index, entry, sex: "male" as const, range: entry.range as LabBounds }])));
    const setup = ({ entry, sex }: { entry: Typical; sex: "female" | "male" }) => {
      const name = entry.named ? names.find((n) => entry.named!.test(n)) : "Result";
      const lab = entry.lab ? labs.find((l) => entry.lab!.test(l)) : null;
      const [from, to] = entry.ages ?? [40, 40];
      const age = entry.ages ? (to === Infinity ? from + 5 : Math.min(from + 1, to)) : 40;
      return { name, lab, member: { sex, age, birthYearExact: true }, unit: [entry.unit].flat()[0]!, fasting: entry.fasting === true,
        morning: entry.morning === true, ages: [from, to] };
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
      const { name, lab, member, unit, fasting, morning } = setup(c);
      const at = (value: number, flag: string | null = null) =>
        typicalRange(c.key, { value, unit, flag, fasting, name: name!, lab, morning }, member);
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
      expect(typicalRange(c.key, { value: sides[0]![0], unit, flag: null, fasting, name: name!, lab, morning }, { ...member, age: 17 }))
        .toBeUndefined();
    });
  });
});
