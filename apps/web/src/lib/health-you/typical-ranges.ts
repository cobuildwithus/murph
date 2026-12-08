import { normalizeUnit, REVIEWED_BIOMARKER_FALLBACK_RANGES } from "@murphai/health-metrics";
import { labFlag, type LabBounds, type MarkerInput } from "./evidence";

/**
 * Murph's adult ranges for each lab result key a vault can hold. They are of two kinds.
 *
 * A range marked `inCharge` is Murph's own: every member is read against it, whatever range or flag their lab
 * printed (for one marked `labHigh`, against its lower limit alone). It comes from a guideline's decision limit, or
 * is the one range that stands for Mayo Clinic Laboratories, ARUP, Quest Diagnostics and Labcorp where the four print
 * ranges within 15% of each other. The README lists them.
 *
 * Any other range is a typical one, shown only when the member's lab sent a result with no range of its own. It
 * stands for what the lab would have printed, and the lab's range and flag always win over it.
 *
 * Where the typical numbers come from, in this order:
 * 1. Murph's reviewed Mayo Clinic Laboratories intervals (`lab-reference-ranges.ts` in health-metrics), where that
 *    table already holds an in-range interval, so Murph shows one typical range for a marker.
 * 2. Mayo Clinic Laboratories for the rest of the blood count, creatine kinase, iron, uric acid and the male
 *    estradiol and FSH intervals, and Labcorp for MCH: where ABIM gives one interval for both sexes, or
 *    an interval narrower or shifted from what the large laboratories print.
 * 3. The ABIM Laboratory Test Reference Ranges, revised January 2025, for other standard tests.
 * 4. Named guidelines for heart, sugar, kidney and vitamin D markers, where ABIM prints risk categories or the
 *    guideline is what laboratories print.
 * 5. Quest, Labcorp or Mayo's own interval, for a test whose interval depends on the laboratory or the method, given
 *    only when the result says which.
 * A key whose entry is text has no typical range, and the text says why.
 */
type Sexed = { female: LabBounds | null; male: LabBounds | null };
export interface Typical {
  /** A result in any other unit gets no typical range rather than a wrong one. */
  unit: string | readonly string[];
  range: LabBounds | Sexed;
  /** `true`: only a draw the lab marked fasting. `false`: only one it marked not fasting. Without it, any draw. */
  fasting?: boolean;
  /** Only a result whose printed test name matches, where the key also holds a test this range is wrong for. */
  named?: RegExp;
  /** Only a result from a laboratory whose name matches, where the major laboratories print intervals that differ. */
  lab?: RegExp;
  /** Only a member whose age at the draw is certainly within these years, inclusive. */
  ages?: readonly [number, number];
  /** Murph's own range: it decides the result whatever range or flag the lab printed. */
  inCharge?: true;
  /**
   * Murph sets the lower limit alone. Above it the lab's word stands: its upper limit, where it printed one in the
   * result's unit, and otherwise its own High, abnormal or critical flag.
   */
  labHigh?: true;
  source: string;
}

const ABIM = "ABIM Laboratory Test Reference Ranges, revised January 2025, https://www.abim.org/Media/bfijryql/laboratory-reference-ranges.pdf";
const mayo = (test: string, id: number) =>
  `Mayo Clinic Laboratories, ${test}, adult reference values, https://www.mayocliniclabs.com/test-catalog/overview/${id}`;
const CBC = mayo("Complete Blood Cell Count with Differential, Blood", 9109);
const LABCORP_CBC = "Labcorp, Complete Blood Count (CBC) With Differential/Platelet, test 005009, sample report reference intervals, https://files.labcorp.com/testmenu-d8/sample_reports/005009.pdf";
const ADA = "American Diabetes Association, Standards of Care in Diabetes 2025, section 2: normal is A1C below 5.7% and fasting glucose below 100 mg/dL";
const ATP3 = "NCEP Adult Treatment Panel III, Circulation 2002;106:3143 (ABIM prints the same categories)";
const EAS_EFLM = "EAS/EFLM joint consensus statement on non-fasting lipid profiles, Eur Heart J 2016;37:1944: flag non-fasting triglycerides at 175 mg/dL (2 mmol/L) or above";
const KDIGO = "KDIGO 2024 Clinical Practice Guideline for Chronic Kidney Disease, Kidney Int 2024;105(4S): a GFR below 60 is decreased";
const EAS = "European Atherosclerosis Society Lp(a) consensus statement, Eur Heart J 2022;43:3925: below 30 mg/dL or 75 nmol/L rules out raised risk";
const AHA_CDC = "AHA/CDC scientific statement on inflammation markers, Circulation 2003;107:499: it sorts risk at 1.0 and 3.0 mg/L";
const VITAMIN_D = "Endocrine Society clinical practice guideline on vitamin D for the prevention of disease, "
  + "J Clin Endocrinol Metab 2024, which retired the 2011 sufficiency floor of 30 ng/mL; Murph reads 20–50 ng/mL (50–125 nmol/L)";
const ACC_AHA = "ACC/AHA guideline on the management of blood cholesterol";
const BIG_LABS = "Mayo Clinic Laboratories, ARUP, Quest Diagnostics and Labcorp";
/** The one range that stands for the four big laboratories, which print ranges within `spread` of each other. */
const agreed = (spread: string) => `${BIG_LABS} print ranges within ${spread} of each other, and this one stands for all four`;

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
/** Murph's own ranges: they decide a result whatever its lab printed. */
const own = (entries: Typical[], more: Pick<Typical, "labHigh"> = {}): Typical[] =>
  entries.map((entry) => ({ ...entry, ...more, inCharge: true }));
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
// For a member with no known heart disease: Murph doesn't know the risk a lower goal would follow from.
const LDL = own(all("mg/dL", undefined, 100, `${ACC_AHA}; ${ATP3}: optimal LDL cholesterol is below 100 mg/dL`, true));
// A limit of 90 would flag 30% of healthy adults, and 66% of those aged 60 to 79; 60 flags 1.8%.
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

// Mass spectrometry reads DHEA-S on a different scale from the immunoassays the intervals below come from.
const NOT_MASS_SPEC = /^(?!.*(?:mass\s*spec|lc[\s/-]*ms|ms\s*\/\s*ms))/iu;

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
  egfr: own(EGFR),
  "egfr-ckd-epi": own(EGFR),
  // The older race-based estimates are tests of their own: the lab's range, then this one.
  "gfr-mdrd-af-amer": EGFR,
  "gfr-mdrd-non-af-amer": EGFR,
  "bun-creatinine-ratio": RATIO,
  "uric-acid": sexed("mg/dL", [2.7, 6.1], [3.7, 8.0], mayo("Uric Acid, Serum", 8440)),
  sodium: own(reviewed("biomarker:sodium")),
  potassium: own(all("mmol/L", 3.5, 5.2, agreed("9%"))),
  chloride: own(all("mmol/L", 98, 107, agreed("4%"))),
  "carbon-dioxide": own(all("mmol/L", 20, 29, agreed("10%"))),
  "anion-gap": reviewed("biomarker:anion-gap"),
  calcium: own(all("mg/dL", 8.6, 10.2, ABIM)),
  // Albumin-corrected calcium is read against the total calcium interval.
  "adjusted-calcium": all("mg/dL", 8.6, 10.2, ABIM),
  phosphate: own(all("mg/dL", 2.5, 4.5, agreed("12%"))),
  "urine-protein": "A random urine concentration moves with how dilute the sample is; only a 24-hour total or a ratio to creatinine has a range.",
  "urine-albumin-random-without-creatinine": "A random urine concentration moves with how dilute the sample is; ABIM ranges the 24-hour total and the albumin-to-creatinine ratio.",
  // Liver and protein.
  alt: all("U/L", 10, 40, ABIM),
  ast: all("U/L", 10, 40, ABIM),
  ggt: sexed("U/L", [8, 40], [9, 50], ABIM),
  "alkaline-phosphatase": all("U/L", 30, 120, ABIM),
  "total-bilirubin": own(all("mg/dL", undefined, 1.2, agreed("0%"))),
  "total-protein": reviewed("biomarker:total-protein"),
  "total-globulin": all("g/dL", 2.0, 3.5, ABIM),
  "albumin-globulin-ratio": RATIO,
  ldh: reviewed("biomarker:ldh"),
  "creatine-kinase": sexed("U/L", [26, 192], [39, 308], mayo("Creatine Kinase (CK), Serum", 8336)),
  fib4: "A liver-scarring risk score, not a measurement: its cut-offs sort risk and change after age 65.",
  // Sugar.
  // From 70 up to, and not including, 100.
  glucose: own([{ unit: "mg/dL", range: bounds(70, 100, true), fasting: true,
    source: `${ABIM} (fasting plasma glucose 70–99 mg/dL); ${ADA}. A glucose not marked fasting gets none: after a meal it runs higher.` }]),
  hba1c: own(all("percent", undefined, 5.7, `${ADA}. ABIM prints 4.0–5.6%.`, true)),
  insulin: [{ unit: "mIU/L", range: bounds(undefined, 20, true), fasting: true, source: `${ABIM} (fasting insulin below 20 µU/mL)` }],
  "c-peptide": [{ unit: "ng/mL", range: bounds(0.8, 3.1), fasting: true,
    source: `${ABIM} (fasting C-peptide 0.8–3.1 ng/mL). Like insulin, it rises after a meal.` }],
  // Cholesterol and heart.
  "total-cholesterol": own(all("mg/dL", undefined, 200, `${ACC_AHA}; ${ATP3}: desirable total cholesterol is below 200 mg/dL`, true)),
  "ldl-c": LDL,
  "ldl-calculated": LDL,
  "ldl-chol-calc-nih": LDL,
  "hdl-c": own(sexed("mg/dL", [50, undefined], [40, undefined],
    `${ACC_AHA}; ${ABIM}: low HDL cholesterol is below 50 mg/dL in women and below 40 mg/dL in men`)),
  triglycerides: [
    ...own([
      { unit: "mg/dL", range: bounds(undefined, 150, true), fasting: true, source: `${ATP3}: normal fasting triglycerides are below 150 mg/dL` },
      { unit: "mg/dL", range: bounds(undefined, 175, true), fasting: false, source: EAS_EFLM },
    ]),
    // A draw that doesn't say takes the looser limit as a typical range, so a healthy member is never flagged on a guess.
    { unit: "mg/dL", range: bounds(undefined, 175, true), source: EAS_EFLM },
  ],
  "non-hdl-cholesterol": own(all("mg/dL", undefined, 130,
    `${ACC_AHA}; ${ATP3}: the non-HDL goal is 30 mg/dL above the LDL goal of 100`, true)),
  apob: own(all("mg/dL", undefined, 90, `${ACC_AHA}; ${ABIM}: desirable apolipoprotein B is below 90 mg/dL`, true)),
  "lipoprotein-a": [
    // Mass and particle concentrations don't convert into each other: Murph's own range is the particle count's.
    ...own(all("nmol/L", undefined, 75, EAS, true)),
    { unit: "mg/dL", range: bounds(undefined, 30, true), source: `${EAS}; ABIM's desirable Lp(a) is also below 30 mg/dL` },
  ],
  // The limit is an open question: research says below 1.
  "hs-crp": own([{ unit: "mg/L", range: bounds(undefined, 2), named: HIGH_SENSITIVITY,
    source: `${AHA_CDC}. Murph reads 2.0, which flags 29% of healthy adults where 1.0 flags 51%.` }]),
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
  "red-blood-cell-count": own(sexed("10^6/uL", [3.9, 5.2], [4.35, 5.8], agreed("11%"))),
  hemoglobin: own(sexed("g/dL", [12, undefined], [13, undefined], "World Health Organization anemia thresholds: "
    + "hemoglobin below 12.0 g/dL in women who are not pregnant and below 13.0 g/dL in men"), { labHigh: true }),
  hematocrit: sexed("percent", [35.5, 44.9], [38.3, 48.6], CBC),
  "mean-corpuscular-volume": own(all("fL", 80, 98, agreed("5%"))),
  "mean-corpuscular-hemoglobin": all("pg", 26.6, 33.0, LABCORP_CBC),
  "mean-corpuscular-hemoglobin-concentration": own(all("g/dL", 32, 35, agreed("3%"))),
  // No lower limit: a narrow spread of red cell sizes is the healthy end, and nothing is wrong with a low one.
  "red-cell-distribution-width": own(all("percent", undefined, 15, agreed("10%")
    + ". Murph keeps their upper limit alone: a low RDW has no clinical meaning")),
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
  ferritin: own(all("ng/mL", 30, undefined, `Ferritin below 30 ng/mL is read as iron deficiency; ${ABIM} prints a lower limit of 24`),
    { labHigh: true }),
  iron: sexed("mcg/dL", [35, 145], [50, 150], mayo("Iron and Total Iron-Binding Capacity, Serum", 621385)),
  "total-iron-binding-capacity": own(all("mcg/dL", 250, 450, agreed("11%"))),
  "iron-saturation": reviewed("biomarker:iron-saturation"),
  // Thyroid.
  "thyroid-stimulating-hormone": own(all("mIU/L", 0.4, 4.5, agreed("7% at the upper limit"))),
  "free-t4": own(all("ng/dL", 0.9, 1.7, agreed("9%"))),
  "free-t3": reviewed("biomarker:free-t3"),
  "thyroglobulin-antibodies": ANTIBODY,
  "thyroid-peroxidase-antibodies": ANTIBODY,
  // Hormones.
  "total-testosterone": [
    ...own(sexed("ng/dL", null, [264, 916], "Harmonized Reference Ranges for Circulating Testosterone Levels in Men of Four "
      + "Cohort Studies in the United States and Europe, J Clin Endocrinol Metab 2017: 264–916 ng/dL on assays standardized to the CDC's")),
    // A woman's is read on her lab's range, then on this one.
    ...sexed("ng/dL", [18, 54], null, ABIM),
  ],
  "free-testosterone": FREE_T,
  estradiol: sexed("pg/mL", null, [10, 40], `${mayo("Estradiol, Serum", 81816)}. ${PHASE}`),
  "follicle-stimulating-hormone": sexed(["mIU/mL", "U/L"], null, [1.2, 15.8],
    `${mayo("Follicle-Stimulating Hormone (FSH), Serum", 8670)}, men over 18. ${PHASE}`),
  "luteinizing-hormone": sexed(["mIU/mL", "U/L"], null, [2, 9], `${ABIM}. ${PHASE}`),
  "sex-hormone-binding-globulin": sexed("nmol/L", [18, 144], [10, 57], `${ABIM} (women not pregnant)`),
  "dhea-sulfate": DHEAS,
  prolactin: all("ng/mL", undefined, 20, ABIM, true),
  cortisol: "Read against the hour it was drawn and the test it was drawn for: a dexamethasone suppression test runs a "
    + "plain morning cortisol on its own cut-off, and a result doesn't say which test it belongs to.",
  // Research offers 3 for men aged 45 to 69; 4.0 is the one every big laboratory prints for any adult man.
  "psa-total": own(sexed("ng/mL", null, [undefined, 4], `${quest("PSA, Total", 5363)}: male ≤4.00 ng/mL, female not established; `
    + `${labcorp("Prostate-Specific Antigen (PSA)", "010322")}: male 0–4.0 ng/mL. Neither prints an age-specific limit.`)),
  "psa-free": "Read only as a share of the total PSA, which itself has no normal level.",
  "psa-percent-free": "Read only beside a total PSA, which itself has no normal level.",
  // Vitamins, minerals and metals.
  // One range, stated in each unit laboratories report it in: the result itself is never converted.
  "vitamin-d": own([...all("ng/mL", 20, 50, VITAMIN_D), ...all("nmol/L", 50, 125, VITAMIN_D)]),
  zinc: reviewed("biomarker:zinc"),
  "methylmalonic-acid": reviewed("biomarker:methylmalonic-acid"),
  // Quest prints 4.0–6.4 and Labcorp 3.7–7.0, so each laboratory's result gets its own.
  "magnesium-rbc": [
    { unit: "mg/dL", range: bounds(4, 6.4), lab: QUEST, source: `${quest("Magnesium, RBC", 623)}: 4.0–6.4 mg/dL` },
    { unit: "mg/dL", range: bounds(3.7, 7), lab: LABCORP, source: `${labcorp("Magnesium, RBC", "080283")}: 3.7–7.0 mg/dL` },
  ],
  lead: own(all("mcg/dL", undefined, 3.5, "CDC blood lead reference value of 3.5 mcg/dL: a result at or above it is high", true)),
  // A limit of 5 would flag 12% of healthy women aged 20 to 49.
  mercury: own(all("mcg/L", undefined, 10, `The upper limit ${BIG_LABS} each print for blood mercury`)),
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
  /** The lab's own word for the result: high, low, normal, abnormal, critical, or none. */
  flag: string | null;
  /** Whether the lab marked the draw fasting or not fasting; null where it didn't say. */
  fasting: boolean | null;
  name: string;
  lab?: string | null;
}
type Draw = Omit<TypicalReading, "value" | "flag">;
// A printed name that says the result is of something other than blood ("Sodium, urine", "Chloride, sweat").
const OTHER_SPECIMEN = /\b(?:urine|urinary|urinalysis|ua|stool|fecal|saliva|salivary|sweat|csf|fluid)\b/iu;

function fits(e: Typical, draw: Draw, unit: string | null, member: TypicalMember) {
  return [e.unit].flat().some((u) => unitKey(u) === unit) && (e.fasting === undefined || e.fasting === draw.fasting)
    && (!e.named || e.named.test(draw.name)) && (!e.lab || e.lab.test(draw.lab ?? ""))
    && (!e.ages || inBand(e.ages, member));
}

/**
 * A key's first range of one kind that applies to a result: in the result's own unit, for this member's sex and age
 * and the draw's fasting state, test name and laboratory. None for a member known to be under 18 at the draw. Murph's
 * own ranges are for blood: a result whose name says another specimen has none, and is left to its lab.
 */
function rangeFor(key: string, draw: Draw, member: TypicalMember, inCharge: boolean) {
  const entries = TYPICAL_RANGES[key];
  if (typeof entries === "string" || !entries || (member.age != null && member.age < 18)) return undefined;
  if (inCharge && OTHER_SPECIMEN.test(draw.name)) return undefined;
  const unit = unitKey(draw.unit);
  const { sex } = member;
  const forSex = ({ range }: Typical) => ("female" in range ? (sex ? range[sex] : null) : range);
  const entry = entries.find((e) => !e.inCharge === !inCharge && fits(e, draw, unit, member) && forSex(e));
  const range = entry && forSex(entry);
  return range ? { entry, range } : undefined;
}

/** Murph's own range, with its lab's upper limit where Murph sets only the lower one and the lab printed one above it. */
function withLabHigh({ entry, range }: NonNullable<ReturnType<typeof rangeFor>>, lab?: LabBounds): LabBounds {
  if (!entry.labHigh || lab?.high === undefined || lab.high <= (range.low ?? -Infinity)) return { ...range };
  return { ...range, high: lab.high, ...(lab.exclusive && { exclusive: true }) };
}

/**
 * Murph's typical range for a result its lab sent without one. None when the key has none, when it can't apply, or
 * when any word the lab gave disagrees with where the range puts the value: the lab's own word wins.
 */
export function typicalRange(
  key: string,
  reading: TypicalReading,
  member: TypicalMember,
): LabBounds | undefined {
  const range = rangeFor(key, reading, member, false)?.range;
  if (!range) return undefined;
  const flag = labFlag(reading.value, reading.flag, range);
  return flag && flag === labFlag(reading.value, null, range) ? { ...range } : undefined;
}

/** One result as its lab printed it. */
export interface PrintedResult extends TypicalReading {
  comparator?: MarkerInput["comparator"];
  /** The lab's own range, where Murph can read it. */
  range?: LabBounds;
  /** The lab printed no range at all, readable or not: only then can a typical range stand in for one. */
  unranged: boolean;
  /** The lab left it unflagged on a report where it flagged others: one it passed, so a typical range may only agree. */
  passed?: boolean;
}
/**
 * What Murph says of one printed result: the one place that decides a reading's flag and the range it is read
 * against. Murph's own range, where one applies, decides both and the lab's range and flag are not read. Where Murph
 * sets only the lower limit, a result below it is Low whatever the lab said, and one at or above it is the lab's to
 * call high: by its upper limit, by its High flag, or by an abnormal or critical flag, which is never "In range".
 * Otherwise the lab's flag wins, then its range, and a typical range rides along for a lab that printed none.
 */
export function labVerdict(key: string, printed: PrintedResult, member: TypicalMember):
  Pick<MarkerInput, "flag" | "range" | "rangeSource" | "typical" | "abnormal"> {
  const { value, flag, comparator, range } = printed;
  const own = rangeFor(key, printed, member, true);
  if (own) {
    const mine = withLabHigh(own, range);
    const low = labFlag(value, null, mine, comparator) === "low";
    const theirs = own.entry.labHigh && !low && flag !== "low" && flag !== "normal" ? flag : null;
    return { flag: labFlag(value, theirs, mine, comparator), range: mine, rangeSource: "murph",
      ...((theirs === "abnormal" || theirs === "critical") && { abnormal: true as const }) };
  }
  const typical = printed.unranged ? typicalRange(key, { ...printed, flag: printed.passed ? "normal" : flag }, member) : undefined;
  return {
    flag: labFlag(value, flag, range, comparator),
    ...(range && { range }),
    ...(typical && { typical }),
    ...((flag === "abnormal" || flag === "critical") && { abnormal: true as const }),
  };
}
