import { describe, expect, it } from "vitest";
import { filtration } from "./clinical-markers";
import { fromRaw } from "./index";
import { isObject, type Observation } from "./model";

const profile = { age: 55, sex: "male", joined: "2013-01-01" };
const creatinine = { marker: "creatinine", unit: "mg/dL", value: 0.95 };

function renal(labs: Observation[], at: string) {
  const { factors } = fromRaw({ ...profile, labs }, at);
  if (!("egfr" in factors) || !isObject(factors.egfr)) throw new Error("Expected an eGFR factor");
  return factors.egfr;
}

describe("kidney age references", () => {
  it("uses the selected specimen date when an earlier result is replayed in a new year", () => {
    const earlier = { ...creatinine, date: "2014-12-29" };
    const later = { ...creatinine, date: "2015-01-03" };
    const before = renal([earlier], "2014-12-31").years;
    const after = renal([earlier], later.date).years;
    expect(after).toBe(before);
    expect(renal([earlier, later], later.date).years).not.toBe(after);
    expect(renal([later, earlier], later.date).years).toBe(renal([later], later.date).years);
  });

  it("keeps the reported eGFR reference when a creatinine calculation gives the same value", () => {
    const date = "2022-05-06";
    const draw = { ...creatinine, date };
    const reported = {
      date,
      marker: "egfr",
      unit: "mL/min/1.73m2",
      value: filtration(55, "1", creatinine.value),
    };
    const reportedYears = renal([reported], date).years;
    expect(renal([draw], date).years).not.toBe(reportedYears);
    expect(renal([reported, draw], date).years).toBe(reportedYears);
    expect(renal([draw, reported], date).years).toBe(reportedYears);
  });

  it("reserves the joint cystatin reference for matching specimens", () => {
    const date = "2022-09-03";
    const draw = { ...creatinine, date, draw_id: "panel-a" };
    const cystatin = { date, draw_id: "panel-a", marker: "cystatin_c", unit: "mg/L", value: 1.15 };
    const reported = {
      date,
      marker: "egfr",
      unit: "mL/min/1.73m2",
      value: filtration(55, "1", creatinine.value, cystatin.value),
    };
    const paired = renal([draw, cystatin], date);
    expect(paired.value).toBe(reported.value);
    expect(paired.years).toBe(renal([reported], date).years);
    expect(renal([draw, { ...cystatin, draw_id: "panel-b" }], date).years).toBe(renal([draw], date).years);
  });
});
