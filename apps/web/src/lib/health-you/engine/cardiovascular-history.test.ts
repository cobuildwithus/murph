import { describe, expect, it } from "vitest";
import { fromRaw } from "./index";
import { offset, type Observation } from "./model";

const date = "2033-09-22";
const profile = { age: 58, sex: "female" };
const scan = {
  date,
  key: "cac",
  protocol: "gated_noncontrast_agatston",
  unit: "Agatston",
  value: 432,
  source: "clinical_report",
  asymptomatic: true,
  known_cvd: false,
};

function measure(conditions: string[], diastolic: number, checkins: Observation[] = []) {
  const bp = [offset(date, -1), date].flatMap((day) =>
    ["09:04", "09:07"].map((time) => ({
      date: day,
      measured_at: day + "T" + time + ":00",
      setting: "clinic",
      systolic: 138,
      diastolic,
    })),
  );
  return fromRaw({ profile: { ...profile, conditions }, extensions: [scan], bp, checkins }, date);
}

describe("cardiovascular study eligibility", () => {
  it.each([
    "mi", "heart_attack", "stroke", "chf", "heart_failure", "ascvd",
    "coronary_artery_disease", "coronary_heart_disease", "coronary_dx",
    "cardiovascular_disease", "heart_disease", "angina",
  ])("uses recorded %s for both comparisons and retains systolic pressure", (condition) => {
    const low = measure([condition], 53);
    const typical = measure([condition], 76);
    expect(low.factors).toHaveProperty("sbp.value", 138);
    expect(low.factors).not.toHaveProperty("sbp.diastolic_comparison");
    expect(low.factors).not.toHaveProperty("cac");
    expect(low.factors).toEqual(typical.factors);
    expect(low.research_risk).toEqual(typical.research_risk);
  });

  it.each([null, "hypertension", "diabetes", "cancer", "family_history_of_heart_disease"])(
    "keeps both comparisons when the only history is %s",
    (condition) => {
      const measured = measure(condition ? [condition] : [], 53);
      expect(measured.factors).toHaveProperty("sbp.diastolic_comparison");
      expect(measured.factors).toHaveProperty("cac.value", 432);
    },
  );

  it("uses a dated history only once it is visible", () => {
    const report = { date: offset(date, -5), conditions: ["coronary_dx"] };
    const later = measure([], 53, [{ ...report, received_at: offset(date, 1) }]);
    expect(later.factors).toEqual(measure([], 53).factors);
    const visible = measure([], 53, [{ ...report, received_at: date }]);
    expect(visible.factors).toHaveProperty("sbp.value", 138);
    expect(visible.factors).not.toHaveProperty("sbp.diastolic_comparison");
    expect(visible.factors).not.toHaveProperty("cac");
  });

  it("retains the distinct serious-disease rule for diastolic pressure", () => {
    const measured = measure([], 53, [{ date, serious_disease: true }]);
    expect(measured.factors).toHaveProperty("cac.value", 432);
    expect(measured.factors).toHaveProperty("sbp.value", 138);
    expect(measured.factors).not.toHaveProperty("sbp.diastolic_comparison");
  });

  it.each([{ known_cvd: true }, { known_cvd: undefined }, { asymptomatic: false }])(
    "still requires an eligible calcium report even with empty history",
    (flags) => {
      const result = fromRaw({ profile, extensions: [{ ...scan, ...flags }] }, date);
      expect(result.coverage).not.toContain("cac");
    },
  );
});
