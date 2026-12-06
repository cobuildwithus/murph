import { normalizeUnit, REVIEWED_BIOMARKER_FALLBACK_RANGES } from "@murphai/health-metrics";
import { labFlag, type LabBounds } from "./evidence";

/**
 * Murph's typical adult range for each lab result key a vault can hold, shown only when the member's lab sent a
 * result with no range of its own. It stands for what the lab would have printed. The lab's range and flag always
 * win, and the age never reads these.
 *
 * Where the numbers come from, in this order:
 * 1. Murph's reviewed Mayo Clinic Laboratories intervals (`lab-reference-ranges.ts` in health-metrics), where that
 *    table already holds an in-range interval, so Murph shows one typical range for a marker.
 * 2. Mayo Clinic Laboratories for the rest of the blood count, creatine kinase, iron, uric acid and the male
 *    estradiol and FSH intervals, and Labcorp for MCH and MCHC: where ABIM gives one interval for both sexes, or
 *    an interval narrower or shifted from what the large laboratories print.
 * 3. The ABIM Laboratory Test Reference Ranges, revised January 2025, for other standard tests.
 * 4. Named guidelines for heart, sugar, kidney and vitamin D markers, where ABIM prints risk categories or the
 *    guideline is what laboratories print.
 * 5. Quest, Labcorp or Mayo's own interval, for a test whose interval depends on the laboratory, the method or the
 *    time of day, given only when the result says which.
 * A key whose entry is text has no typical range, and the text says why.
 */
type Sexed = { female: LabBounds | null; male: LabBounds | null };
export interface Typical {
  /** A result in any other unit gets no typical range rather than a wrong one. */
  unit: string | readonly string[];
  range: LabBounds | Sexed;
  /** Only a draw the lab marked fasting. Without it, the entry is for a draw whatever its fasting state. */
  fasting?: true;
  /** Only a result whose printed test name matches, where the key also holds a test this range is wrong for. */
  named?: RegExp;
  /** Only a result from a laboratory whose name matches, where the major laboratories print intervals that differ. */
  lab?: RegExp;
  /** Only a morning draw: see `morningDraw`. */
  morning?: true;
  /** Only a member whose age at the draw is certainly within these years, inclusive. */
  ages?: readonly [number, number];
  source: string;
}

const ABIM = "ABIM Laboratory Test Reference Ranges, revised January 2025, https://www.abim.org/Media/bfijryql/laboratory-reference-ranges.pdf";
const mayo = (test: string, id: number) =>
  `Mayo Clinic Laboratories, ${test}, adult reference values, https://www.mayocliniclabs.com/test-catalog/overview/${id}`;
const CBC = mayo("Complete Blood Cell Count with Differential, Blood", 9109);
const LABCORP_CBC = "Labcorp, Complete Blood Count (CBC) With Differential/Platelet, test 005009, sample report reference intervals, https://files.labcorp.com/testmenu-d8/sample_reports/005009.pdf";
const ADA ="American Diabetes Association, Standards of Care in Diabetes 2025, section 2: normal is A1C below 5.7% and fasting glucose below 100 mg/dL";
const ATP3 = "NCEP Adult Treatment Panel III, Circulation 2002;106:3143 (ABIM prints the same categories)";
const EAS_EFLM = "EAS/EFLM joint consensus statement on non-fasting lipid profiles, Eur Heart J 2016;37:1944: flag non-fasting triglycerides at 175 mg/dL (2 mmol/L) or above";
const KDIGO = "KDIGO 2024 Clinical Practice Guideline for Chronic Kidney Disease, Kidney Int 2024;105(4S): a GFR below 60 is decreased";
const EAS = "European Atherosclerosis Society Lp(a) consensus statement, Eur Heart J 2022;43:3925: below 30 mg/dL or 75 nmol/L rules out raised risk";
const AHA_CDC = "AHA/CDC scientific statement on inflammation markers, Circulation 2003;107:499: above 3.0 mg/L is the higher-risk group";
// The 2024 Endocrine Society guideline sets no threshold, and ABIM prints 30–60 ng/mL; the 2011 sufficiency floor is
// the one laboratories print, and no upper limit is cited here.
const ENDOCRINE = "Endocrine Society clinical practice guideline on vitamin D deficiency, J Clin Endocrinol Metab 2011;96:1911: sufficiency is at least 30 ng/mL (75 nmol/L)";

/** One interval for both sexes. */
const all = (unit: Typical["unit"], low: number | undefined, high: number | undefined, source: string,
  exclusive?: true): Typical[] => [{ unit, range: bounds(low, high, exclusive), source }];
/** [low, high] per sex; null where no single adult interval applies to that sex. */
const sexed = (unit: Typical["unit"], female: (number | undefined)[] | null, male: (number | undefined)[] | null,
  source: string): Typical[] => [{ unit, source,
  range: { female: female && bounds(female[0], female[1]), male: male && bounds(male[0], male[1]) } }];
function bounds(low: number | undefined, high: number | undefined, exclusive?: true): LabBounds {
  return { ...(low !== undefined && { low }), ...(high !== undefined && { high }), ...(exclusive && { exclusive }) };
}
/** Murph's reviewed in-range intervals for a health-commons biomarker, in each unit it lists. */
function reviewed(biomarker: string): Typical[] {
  return (REVIEWED_BIOMARKER_FALLBACK_RANGES[biomarker] ?? []).flatMap(({ range, statusMapping }) => {
    const { lowerBound: low, upperBound: high, source } = range;
    if (statusMapping.within !== "in_range") return [];
    const exclusive = (low && !low.inclusive) || (high && !high.inclusive) ? true : undefined;
    const cited = [source.organization, source.title, source.url].filter(Boolean).join(", ");
    return [{ unit: range.unit, range: bounds(low?.value, high?.value, exclusive), source: cited }];
  });
}

const RATIO = "A ratio of two results that each carry their own range; ABIM lists no interval for it and laboratories print different ones.";
const SHARE = "A share of the white count: the absolute count carries the range, and the share moves with the total.";
const ADVANCED_LIPIDS = "An advanced lipoprotein test whose cut-offs depend on the method used; the cholesterol guidelines set none.";
const FATTY_ACIDS = "A fatty-acid test whose risk cut-offs come from the assay's maker; no clinical guideline sets a reference range.";
const ANTIBODY = "Antibody cut-offs depend on the assay and differ several-fold between laboratories.";
const PHASE = "A woman's level depends on the phase of her cycle and on menopause, so no single adult interval applies.";
// A standard CRP resolves to the hs-CRP key too, and laboratories read it on a wider scale meant for infection: only
// a high-sensitivity test's name ("hs-CRP", "high sensitivity", "cardio", "cardiac") gets the heart-risk range.
const HIGH_SENSITIVITY = /(?<![a-z])hs(?=crp|[^a-z]|$)|high[\s-]*sens|cardi(?:o|ac)/iu;
const LDL: Typical[] = all("mg/dL", undefined, 100, `${ATP3}: optimal LDL cholesterol is below 100 mg/dL`, true);
const EGFR: Typical[] = all("mL/min/1.73m^2", 60, undefined, KDIGO);

// The reporting laboratory, by the name it reports under ("Quest Diagnostics / Function Health").
const QUEST = /(?<![a-z])quest(?![a-z])/iu;
const LABCORP = /(?<![a-z])lab\s?corp(?![a-z])|laboratory corporation of america/iu;
const MAYO = /(?<![a-z])mayo(?![a-z])/iu;
const quest = (test: string, code: number) =>
  `Quest Diagnostics, ${test}, test code ${code}, https://testdirectory.questdiagnostics.com/test/test-detail/${code}`;
const labcorp = (test: string, code: string) => `Labcorp, ${test}, test ${code}, https://www.labcorp.com/tests/${code}`;

/** [from, to, female, male] in years, inclusive; a side is null where the laboratory prints none for that sex. */
type Band = readonly [number, number, readonly (number | undefined)[] | null, readonly (number | undefined)[] | null];
const banded = (unit: string, bands: readonly Band[], source: string, only: Pick<Typical, "named" | "lab"> = {}): Typical[] =>
  bands.map(([from, to, female, male]) => ({ unit, ...only, ages: [from, to],
    range: { female: female && bounds(female[0], female[1]), male: male && bounds(male[0], male[1]) },
    source: `${source}, ${from}${to === Infinity ? " years and over" : `–${to} years`}` }));

// Advanced lipoprotein tests: ion mobility and NMR count particles differently, so a range needs the method named.
const ION_MOBILITY = /ion[\s-]*mobility/iu;
const NMR = /(?<![a-z])nmr(?![a-z])|lipoprofile/iu;
const CARDIO_IQ = `${quest("Cardio IQ Lipoprotein Fractionation, Ion Mobility", 91604)}, sample report in the Cardio IQ advanced cardiovascular testing guide, https://cdn.reachmd.com/uploads/qcm_11625.pdf: the optimal band`;
const NMR_LIPOPROFILE = "Labcorp, NMR LipoProfile, test 884247, sample report reference intervals, https://files.labcorp.com/testmenu-d8/sample_reports/884247.pdf";
const particles = (ionMobility: LabBounds, nmr: LabBounds | null, what: string): Typical[] => [
  { unit: "nmol/L", range: ionMobility, named: ION_MOBILITY, source: `${CARDIO_IQ} for ${what}` },
  ...(nmr ? [{ unit: "nmol/L", range: nmr, named: NMR, source: `${NMR_LIPOPROFILE} for ${what}` }] : []),
];

// Mass spectrometry reads cortisol and DHEA-S on a different scale from the immunoassays the intervals below come from.
const MASS_SPEC = String.raw`mass\s*spec|lc[\s/-]*ms|ms\s*/\s*ms`;
const NOT_MASS_SPEC = new RegExp(`^(?!.*(?:${MASS_SPEC}))`, "iu");

// DHEA-S falls with age, and the laboratories' bands differ widely (a woman of 25 runs from 14 mcg/dL at Quest, 84.8
// at Labcorp and 83 at Mayo), so a result gets its own laboratory's band, and none from an unnamed one. Quest's
// regional laboratories print one table; its Nichols Institute prints its own on the report.
const QUEST_REGIONAL = /^(?!.*nichols).*(?<![a-z])quest(?![a-z])/iu;
const DHEAS: Typical[] = [
  ...banded("mcg/dL", [
    [18, 21, [44, 286], [20, 480]], [22, 30, [14, 349], [74, 617]], [31, 40, [19, 237], [93, 415]],
    [41, 50, [15, 205], [61, 442]], [51, 60, [5, 167], [32, 279]], [61, 70, [9, 118], [20, 217]],
    [70, Infinity, [4, 157], [3, 225]],
  ], `${quest("DHEA Sulfate, Immunoassay", 402)}, regional laboratories`, { named: NOT_MASS_SPEC, lab: QUEST_REGIONAL }),
  ...banded("mcg/dL", [
    [15, 19, [110, 433.2], [115.3, 459.6]], [20, 24, [110, 431.7], [164.3, 530.5]], [25, 34, [84.8, 378], [138.5, 475.2]],
    [35, 44, [57.3, 279.2], [102.6, 416.3]], [45, 54, [41.2, 243.7], [71.6, 375.4]], [55, 64, [29.4, 220.5], [48.9, 344.2]],
    [65, 74, [20.4, 186.6], [30.9, 295.6]], [75, Infinity, [13.9, 142.8], [20.8, 226.4]],
  ], labcorp("Dehydroepiandrosterone (DHEA) Sulfate", "004020"), { named: NOT_MASS_SPEC, lab: LABCORP }),
  ...banded("mcg/dL", [
    [18, 30, [83, 377], [105, 728]], [31, 40, [45, 295], [57, 522]], [41, 50, [27, 240], [34, 395]],
    [51, 60, [16, 195], [20, 299]], [61, 70, [9.7, 159], [12, 227]], [71, Infinity, [5.3, 124], [6.6, 162]],
  ], mayo("Dehydroepiandrosterone Sulfate, Serum (DHES1)", 113595), { named: NOT_MASS_SPEC, lab: MAYO }),
];

// Cortisol follows the time of day and the method: each laboratory's adult morning interval for its own method, for a
// test named for the morning. A stimulation, suppression or timed test, or a free, salivary or urine cortisol, has
// cut-offs of its own.
const NOT_BASAL = String.raw`(?<![a-z])(?:dex|suppress|acth|cosyntropin|stim|saliv|free|urin)|\d\s*-?\s*(?:min|h(?:ou)?r)`;
const CORTISOL_IMMUNOASSAY = new RegExp(`^(?!.*(?:${NOT_BASAL}|${MASS_SPEC}))`, "iu");
const CORTISOL_MASS_SPEC = new RegExp(`^(?!.*(?:${NOT_BASAL}))(?=.*(?:${MASS_SPEC}))`, "iu");
const CORTISOL_AM = (range: LabBounds, lab: RegExp, named: RegExp, source: string): Typical =>
  ({ unit: "mcg/dL", range, lab, named, morning: true, source });

// Free testosterone differs several-fold by method, and the laboratories disagree within a method (equilibrium
// dialysis runs 35–155 pg/mL at one and 52–280 at another): the result must name both its method and its laboratory.
const CALCULATED = /calc/iu, DIRECT = /(?<![a-z])(?:direct|analog)/iu, DIALYSIS = /dialy/iu;
const FREE_T: Typical[] = [
  ...banded("pg/mL", [
    [20, 29, null, [9.3, 26.5]], [30, 39, null, [8.7, 25.1]], [40, 49, null, [6.8, 21.5]], [50, 59, null, [7.2, 24]],
    [60, Infinity, null, [6.6, 18.1]], [20, Infinity, [undefined, 4.2], null],
  ], labcorp("Testosterone, Free, Direct (analog immunoassay)", "144980"), { named: DIRECT, lab: LABCORP }),
  ...banded("pg/mL", [
    [18, 30, [1.1, 12.9], [47.7, 173.9]], [31, 40, [0.7, 7.9], [42.3, 190]], [41, 50, [0.5, 6], [30.3, 183.2]],
    [51, 60, [0.4, 6.7], [35.8, 168.2]], [61, 70, [0.4, 7], [34.7, 150.3]], [71, 80, [0.3, 5.7], [31.7, 120.8]],
    [81, 100, [0.2, 5.6], [20.7, 97.4]],
  ], labcorp("Testosterone Free, Profile II (calculated)", "070130"), { named: CALCULATED, lab: LABCORP }),
  ...banded("pg/mL", [[18, 69, [0.2, 5], [46, 224]], [70, 89, [0.3, 5], [6, 73]]],
    quest("Testosterone Free, Calculation", 18944), { named: CALCULATED, lab: QUEST }),
  { unit: "pg/mL", named: DIALYSIS, lab: LABCORP, range: { female: bounds(1.1, 6.3), male: bounds(52, 280) },
    source: `${labcorp("Testosterone, Free, Mass Spectrometry/Equilibrium Dialysis (Endocrine Sciences)", "500726")}, adults` },
];

export const TYPICAL_RANGES: Readonly<Record<string, readonly Typical[] | string>> = {
  // Kidney and electrolytes.
  albumin: reviewed("biomarker:albumin"),
  creatinine: sexed("mg/dL", [0.5, 1.1], [0.7, 1.3], ABIM),
  "blood-urea-nitrogen": all("mg/dL", 8, 20, ABIM),
  egfr: EGFR,
  "egfr-ckd-epi": EGFR,
  "gfr-mdrd-af-amer": EGFR,
  "gfr-mdrd-non-af-amer": EGFR,
  "bun-creatinine-ratio": RATIO,
  "uric-acid": sexed("mg/dL", [2.7, 6.1], [3.7, 8.0], mayo("Uric Acid, Serum", 8440)),
  sodium: reviewed("biomarker:sodium"),
  potassium: reviewed("biomarker:potassium"),
  chloride: reviewed("biomarker:chloride"),
  "carbon-dioxide": reviewed("biomarker:carbon-dioxide"),
  "anion-gap": reviewed("biomarker:anion-gap"),
  calcium: all("mg/dL", 8.6, 10.2, ABIM),
  // Albumin-corrected calcium is read against the total calcium interval.
  "adjusted-calcium": all("mg/dL", 8.6, 10.2, ABIM),
  phosphate: reviewed("biomarker:phosphate"),
  "urine-protein": "A random urine concentration moves with how dilute the sample is; only a 24-hour total or a ratio to creatinine has a range.",
  "urine-albumin-random-without-creatinine": "A random urine concentration moves with how dilute the sample is; ABIM ranges the 24-hour total and the albumin-to-creatinine ratio.",
  // Liver and protein.
  alt: all("U/L", 10, 40, ABIM),
  ast: all("U/L", 10, 40, ABIM),
  ggt: sexed("U/L", [8, 40], [9, 50], ABIM),
  "alkaline-phosphatase": all("U/L", 30, 120, ABIM),
  "total-bilirubin": reviewed("biomarker:bilirubin"),
  "total-protein": reviewed("biomarker:total-protein"),
  "total-globulin": all("g/dL", 2.0, 3.5, ABIM),
  "albumin-globulin-ratio": RATIO,
  ldh: reviewed("biomarker:ldh"),
  "creatine-kinase": sexed("U/L", [26, 192], [39, 308], mayo("Creatine Kinase (CK), Serum", 8336)),
  fib4: "A liver-scarring risk score, not a measurement: its cut-offs sort risk and change after age 65.",
  // Sugar.
  glucose: [{ unit: "mg/dL", range: bounds(70, 99), fasting: true,
    source: `${ABIM} (fasting plasma glucose 70–99 mg/dL); ${ADA}. A glucose not marked fasting gets none: after a meal it runs higher.` }],
  hba1c: all("percent", undefined, 5.7, `${ADA}. ABIM prints 4.0–5.6%.`, true),
  insulin: [{ unit: "mIU/L", range: bounds(undefined, 20, true), fasting: true, source: `${ABIM} (fasting insulin below 20 µU/mL)` }],
  "c-peptide": [{ unit: "ng/mL", range: bounds(0.8, 3.1), fasting: true,
    source: `${ABIM} (fasting C-peptide 0.8–3.1 ng/mL). Like insulin, it rises after a meal.` }],
  // Cholesterol and heart.
  "total-cholesterol": all("mg/dL", undefined, 200, `${ATP3}: desirable total cholesterol is below 200 mg/dL`, true),
  "ldl-c": LDL,
  "ldl-calculated": LDL,
  "ldl-chol-calc-nih": LDL,
  "hdl-c": sexed("mg/dL", [50, undefined], [40, undefined], `${ABIM}: low HDL cholesterol is below 50 mg/dL in women and below 40 mg/dL in men`),
  triglycerides: [
    { unit: "mg/dL", range: bounds(undefined, 150, true), fasting: true, source: `${ATP3}: normal fasting triglycerides are below 150 mg/dL` },
    // A draw not known to be fasting takes the looser limit, so a healthy member is never flagged on a guess.
    { unit: "mg/dL", range: bounds(undefined, 175, true), source: EAS_EFLM },
  ],
  "non-hdl-cholesterol": all("mg/dL", undefined, 130, `${ATP3}: the non-HDL goal is 30 mg/dL above the LDL goal of 100`, true),
  apob: all("mg/dL", undefined, 90, `${ABIM}: desirable apolipoprotein B is below 90 mg/dL`, true),
  "lipoprotein-a": [
    { unit: "mg/dL", range: bounds(undefined, 30, true), source: `${EAS}; ABIM's desirable Lp(a) is also below 30 mg/dL` },
    // Mass and particle concentrations don't convert into each other.
    { unit: "nmol/L", range: bounds(undefined, 75, true), source: EAS },
  ],
  "hs-crp": [{ unit: "mg/L", range: bounds(undefined, 3), named: HIGH_SENSITIVITY, source: `${AHA_CDC}; ABIM prints the same categories` }],
  homocysteine: all("umol/L", 5, 15, ABIM),
  "cholesterol-hdl-ratio": RATIO,
  "vldl-cholesterol-calculated": "Worked out as triglycerides divided by five; the cholesterol guidelines don't grade it.",
  // Ion mobility's optimal band is below 1138, 215 and 142 nmol/L; NMR has no medium count.
  "ldl-particle-number": particles(bounds(undefined, 1138, true), bounds(undefined, 1000, true), "LDL particle number"),
  "ldl-large-particles": ADVANCED_LIPIDS,
  "ldl-medium-particles": particles(bounds(undefined, 215, true), null, "medium LDL particles"),
  "ldl-small-particles": particles(bounds(undefined, 142, true), bounds(undefined, 527), "small LDL particles"),
  "ldl-peak-size": ADVANCED_LIPIDS,
  "ldl-pattern": "A letter pattern from an advanced lipoprotein test, not a number on a scale.",
  "poc-troponin-i": "A point-of-care test for heart injury, read against its own device's cut-off.",
  // Blood count.
  "white-blood-cell-count": reviewed("biomarker:white-blood-cell-count"),
  "red-blood-cell-count": sexed("10^6/uL", [3.92, 5.13], [4.35, 5.65], CBC),
  hemoglobin: sexed("g/dL", [11.6, 15.0], [13.2, 16.6], CBC),
  hematocrit: sexed("percent", [35.5, 44.9], [38.3, 48.6], CBC),
  "mean-corpuscular-volume": reviewed("biomarker:mean-corpuscular-volume"),
  "mean-corpuscular-hemoglobin": all("pg", 26.6, 33.0, LABCORP_CBC),
  "mean-corpuscular-hemoglobin-concentration": all("g/dL", 31.5, 35.7, LABCORP_CBC),
  "red-cell-distribution-width": sexed("percent", [12.2, 16.1], [11.8, 14.5], CBC),
  "platelet-count": sexed("10^3/uL", [157, 371], [135, 317], CBC),
  "mean-platelet-volume": "The platelet size an analyzer reads depends on its method; ABIM's 7–9 fL doesn't fit every analyzer.",
  "absolute-neutrophils": reviewed("biomarker:absolute-neutrophils"),
  "absolute-lymphocytes": reviewed("biomarker:absolute-lymphocytes"),
  "absolute-monocytes": reviewed("biomarker:absolute-monocytes"),
  "absolute-eosinophils": reviewed("biomarker:absolute-eosinophils"),
  "absolute-basophils": reviewed("biomarker:absolute-basophils"),
  "absolute-immature-granulocytes": "Reported by some analyzers only; neither ABIM nor Mayo's blood count gives an adult interval.",
  "neutrophil-percentage": SHARE,
  "lymphocyte-percentage": SHARE,
  "monocyte-percentage": SHARE,
  "eosinophil-percentage": SHARE,
  "basophil-percentage": SHARE,
  "immature-granulocyte-percentage": SHARE,
  // Iron.
  ferritin: sexed("ng/mL", [24, 307], [24, 336], ABIM),
  iron: sexed("mcg/dL", [35, 145], [50, 150], mayo("Iron and Total Iron-Binding Capacity, Serum", 621385)),
  "total-iron-binding-capacity": reviewed("biomarker:total-iron-binding-capacity"),
  "iron-saturation": reviewed("biomarker:iron-saturation"),
  // Thyroid.
  "thyroid-stimulating-hormone": reviewed("biomarker:thyroid-stimulating-hormone"),
  "free-t4": reviewed("biomarker:free-t4"),
  "free-t3": reviewed("biomarker:free-t3"),
  "thyroglobulin-antibodies": ANTIBODY,
  "thyroid-peroxidase-antibodies": ANTIBODY,
  // Hormones.
  "total-testosterone": sexed("ng/dL", [18, 54], [291, 1100], ABIM),
  "free-testosterone": FREE_T,
  estradiol: sexed("pg/mL", null, [10, 40], `${mayo("Estradiol, Serum", 81816)}. ${PHASE}`),
  "follicle-stimulating-hormone": sexed(["mIU/mL", "U/L"], null, [1.2, 15.8],
    `${mayo("Follicle-Stimulating Hormone (FSH), Serum", 8670)}, men over 18. ${PHASE}`),
  "luteinizing-hormone": sexed(["mIU/mL", "U/L"], null, [2, 9], `${ABIM}. ${PHASE}`),
  "sex-hormone-binding-globulin": sexed("nmol/L", [18, 144], [10, 57], `${ABIM} (women not pregnant)`),
  "dhea-sulfate": DHEAS,
  prolactin: all("ng/mL", undefined, 20, ABIM, true),
  // The laboratories' morning intervals differ (Quest's immunoassay runs from 4.0, Mayo's from 7), so the draw's own
  // laboratory's, for its method: a test not named for mass spectrometry is the laboratory's immunoassay.
  cortisol: [
    CORTISOL_AM(bounds(4, 22), QUEST, CORTISOL_IMMUNOASSAY,
      `${quest("Cortisol, Total", 367)}: immunoassay, adult 8 a.m. (7–9 a.m.) specimen 4.0–22.0 mcg/dL`),
    CORTISOL_AM(bounds(4.6, 20.6), QUEST, CORTISOL_MASS_SPEC,
      `${quest("Cortisol, Total, LC/MS", 11281)}: adult 8:00–10:00 AM 4.6–20.6 mcg/dL`),
    CORTISOL_AM(bounds(6.2, 19.4), LABCORP, CORTISOL_IMMUNOASSAY, `${labcorp("Cortisol", "004051")}: AM 6.2–19.4 µg/dL`),
    CORTISOL_AM(bounds(7, 25), MAYO, CORTISOL_IMMUNOASSAY,
      `${mayo("Cortisol, Serum (CORT), immunoassay", 8545)}: 18 years and over, a.m. 7–25 mcg/dL`),
    CORTISOL_AM(bounds(5, 25), MAYO, CORTISOL_MASS_SPEC,
      `${mayo("Cortisol, Mass Spectrometry, Serum (CINP)", 9369)}: a.m. 5–25 mcg/dL`),
  ],
  // Many urologists read a lower limit for younger men; 4.0 is the one the laboratories print for any adult man.
  "psa-total": sexed("ng/mL", null, [undefined, 4], `${quest("PSA, Total", 5363)}: male ≤4.00 ng/mL, female not established; `
    + `${labcorp("Prostate-Specific Antigen (PSA)", "010322")}: male 0–4.0 ng/mL. Neither prints an age-specific limit.`),
  "psa-free": "Read only as a share of the total PSA, which itself has no normal level.",
  "psa-percent-free": "Read only beside a total PSA, which itself has no normal level.",
  // Vitamins, minerals and metals.
  "vitamin-d": [
    { unit: "ng/mL", range: bounds(30, undefined), source: ENDOCRINE },
    { unit: "nmol/L", range: bounds(75, undefined), source: ENDOCRINE },
  ],
  zinc: reviewed("biomarker:zinc"),
  "methylmalonic-acid": reviewed("biomarker:methylmalonic-acid"),
  // Quest prints 4.0–6.4 and Labcorp 3.7–7.0, so each laboratory's result gets its own.
  "magnesium-rbc": [
    { unit: "mg/dL", range: bounds(4, 6.4), lab: QUEST, source: `${quest("Magnesium, RBC", 623)}: 4.0–6.4 mg/dL` },
    { unit: "mg/dL", range: bounds(3.7, 7), lab: LABCORP, source: `${labcorp("Magnesium, RBC", "080283")}: 3.7–7.0 mg/dL` },
  ],
  lead: all("mcg/dL", undefined, 5, ABIM, true),
  mercury: "Measured for exposure: ABIM gives no interval, and laboratories read it against exposure limits.",
  "omega-3-total-omegacheck": FATTY_ACIDS,
  "omegacheck-total": FATTY_ACIDS,
  "omega-6-total": FATTY_ACIDS,
  "omega-6-3-ratio": FATTY_ACIDS,
  "arachidonic-acid": FATTY_ACIDS,
  "arachidonic-acid-epa-ratio": FATTY_ACIDS,
  dha: FATTY_ACIDS,
  dpa: FATTY_ACIDS,
  epa: FATTY_ACIDS,
  "linoleic-acid": FATTY_ACIDS,
  // Immunology.
  "ana-screen": "A titre or a positive or negative screen, not a number on a scale.",
  "rheumatoid-factor": ANTIBODY,
};

/** µg, ug and mcg are one unit; any other unit must match once normalized. */
const unitKey = (unit: string | null) => normalizeUnit(unit)?.replace(/^(?:µ|μ|u|mc)g\//u, "mcg/") ?? null;

const AM = /(?<![a-z])(?:a\.?\s?m\.?|morning)(?![a-z])/iu;
const NOT_AM = /(?<![a-z])(?:p\.?\s?m\.?|afternoon|evening|(?:mid)?night)(?![a-z])/iu;
/**
 * A morning draw is one whose test name says AM or morning and names no later time. The collection clock is no
 * witness: a report read from a document may stamp its local wall time as UTC.
 */
export function morningDraw(name: string) {
  return AM.test(name) && !NOT_AM.test(name);
}

export interface TypicalMember {
  sex: "female" | "male" | null | undefined;
  /** The age the member turns in the draw's year. */
  age: number | null | undefined;
  /** A birth year worked out from a stated age may be a year early, so the member may be a year older still. */
  birthYearExact?: boolean;
}
/** The member's age at the draw is within the band whichever side of their birthday, and of their birth year, it was. */
function inBand([from, to]: readonly [number, number], { age, birthYearExact }: TypicalMember) {
  return age != null && from <= age - 1 && age + (birthYearExact ? 0 : 1) <= to;
}
export interface TypicalReading {
  value: number;
  unit: string | null;
  flag: string | null;
  fasting: boolean;
  name: string;
  lab?: string | null;
}

function fits(e: Typical, reading: TypicalReading, unit: string | null, member: TypicalMember) {
  return [e.unit].flat().some((u) => unitKey(u) === unit) && (!e.fasting || reading.fasting)
    && (!e.named || e.named.test(reading.name)) && (!e.lab || e.lab.test(reading.lab ?? ""))
    && (!e.morning || morningDraw(reading.name)) && (!e.ages || inBand(e.ages, member));
}

/**
 * Murph's typical range for a result its lab sent without one, in the result's own unit, for this member's sex and
 * age and the draw's fasting state, test name and laboratory. None when the key has none, when it can't apply,
 * for a member known to be under 18 at the draw, or when any word the lab gave disagrees with where the range puts
 * the value: the lab's own word wins.
 */
export function typicalRange(
  key: string,
  reading: TypicalReading,
  member: TypicalMember,
): LabBounds | undefined {
  const entries = TYPICAL_RANGES[key];
  if (typeof entries === "string" || !entries || (member.age != null && member.age < 18)) return undefined;
  const unit = unitKey(reading.unit);
  const { sex } = member;
  const forSex = ({ range }: Typical) => ("female" in range ? (sex ? range[sex] : null) : range);
  const entry = entries.find((e) => fits(e, reading, unit, member) && forSex(e));
  const range = entry && forSex(entry);
  if (!range) return undefined;
  const flag = labFlag(reading.value, reading.flag, range);
  return flag && flag === labFlag(reading.value, null, range) ? { ...range } : undefined;
}
