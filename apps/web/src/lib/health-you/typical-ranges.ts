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
  "ldl-particle-number": ADVANCED_LIPIDS,
  "ldl-large-particles": ADVANCED_LIPIDS,
  "ldl-medium-particles": ADVANCED_LIPIDS,
  "ldl-small-particles": ADVANCED_LIPIDS,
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
  "free-testosterone": "Depends on the assay: equilibrium dialysis, calculated and analog methods print intervals that differ several-fold.",
  estradiol: sexed("pg/mL", null, [10, 40], `${mayo("Estradiol, Serum", 81816)}. ${PHASE}`),
  "follicle-stimulating-hormone": sexed(["mIU/mL", "U/L"], null, [1.2, 15.8],
    `${mayo("Follicle-Stimulating Hormone (FSH), Serum", 8670)}, men over 18. ${PHASE}`),
  "luteinizing-hormone": sexed(["mIU/mL", "U/L"], null, [2, 9], `${ABIM}. ${PHASE}`),
  "sex-hormone-binding-globulin": sexed("nmol/L", [18, 144], [10, 57], `${ABIM} (women not pregnant)`),
  "dhea-sulfate": "Falls steadily with age, so laboratories print an interval for each age band rather than one adult range.",
  prolactin: all("ng/mL", undefined, 20, ABIM, true),
  cortisol: "Depends on the time of day it was drawn: ABIM gives 5–25 µg/dL at 8 AM and below 10 µg/dL at 4 PM.",
  "psa-total": "ABIM: no specific normal or abnormal level.",
  "psa-free": "Read only as a share of the total PSA, which itself has no normal level.",
  "psa-percent-free": "Read only beside a total PSA, which itself has no normal level.",
  // Vitamins, minerals and metals.
  "vitamin-d": [
    { unit: "ng/mL", range: bounds(30, undefined), source: ENDOCRINE },
    { unit: "nmol/L", range: bounds(75, undefined), source: ENDOCRINE },
  ],
  zinc: reviewed("biomarker:zinc"),
  "methylmalonic-acid": reviewed("biomarker:methylmalonic-acid"),
  "magnesium-rbc": "Red-cell magnesium: ABIM ranges serum magnesium only, and laboratories differ.",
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

/**
 * Murph's typical range for a result its lab sent without one, in the result's own unit, for this member's sex and
 * the draw's fasting state and test name. None when the key has none, when it can't apply, for a member known to be
 * under 18 at the draw, or when any word the lab gave disagrees with where the range puts the value: the lab's own
 * word wins.
 */
export function typicalRange(
  key: string,
  reading: { value: number; unit: string | null; flag: string | null; fasting: boolean; name: string },
  member: { sex: "female" | "male" | null | undefined; age: number | null | undefined },
): LabBounds | undefined {
  const entries = TYPICAL_RANGES[key];
  if (typeof entries === "string" || !entries || (member.age != null && member.age < 18)) return undefined;
  const unit = unitKey(reading.unit);
  const entry = entries.find((e) => [e.unit].flat().some((u) => unitKey(u) === unit) && (!e.fasting || reading.fasting));
  if (!entry || (entry.named && !entry.named.test(reading.name))) return undefined;
  const { sex } = member;
  const range = "female" in entry.range ? (sex ? entry.range[sex] : null) : entry.range;
  if (!range) return undefined;
  const flag = labFlag(reading.value, reading.flag, range);
  return flag && flag === labFlag(reading.value, null, range) ? { ...range } : undefined;
}
