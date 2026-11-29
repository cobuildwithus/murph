import { describe, expect, it } from "vitest";
import { filtration } from "./clinical-markers";
import { fromRaw } from "./index";
import { isObject, type Observation } from "./model";

const date = "2027-04-23";
const earlier = "2027-02-04";
const profile = { age: 57, sex: "female" };

function value(labs: Observation[], key: string, at = date) {
  const factors: Record<string, unknown> = fromRaw({ ...profile, labs }, at).factors;
  const factor = factors[key];
  return isObject(factor) ? factor.value : undefined;
}

const creatinine = { date, marker: "creatinine", unit: "mg/dL", value: 1.61 };
const direct = { date, marker: "egfr", unit: "mL/min/1.73m2", value: 84 };
const single = filtration(profile.age, "2", creatinine.value);

describe("filtration acquisition order", () => {
  it("selects the newest usable result independently of input and release order", () => {
    const old = { ...direct, date: earlier, reported_at: date };
    for (const labs of [[old, creatinine], [creatinine, old]]) expect(value(labs, "egfr")).toBe(single);
    expect(value([{ ...creatinine, date: earlier, reported_at: date }, direct], "egfr")).toBe(direct.value);
    expect(value([old, { ...creatinine, received_at: "2027-04-25" }], "egfr")).toBe(direct.value);
    expect(value([old, { ...creatinine, received_at: "2027-04-25" }], "egfr", "2027-04-25")).toBe(single);
  });

  it("compares explicit collection instants and prefers the direct result when order is unknown", () => {
    const old = { ...direct, collected_at: date + "T11:30:00+02:00" };
    const later = { ...creatinine, collected_at: date + "T10:00:00Z" };
    expect(value([old, later], "egfr")).toBe(single);
    expect(value([old, { ...later, collected_at: date + "T09:30:00Z" }], "egfr")).toBe(direct.value);
    for (const uncertain of [undefined, date, "invalid"]) {
      expect(value([old, { ...creatinine, collected_at: uncertain }], "egfr")).toBe(direct.value);
      expect(value([{ ...direct, collected_at: uncertain }, later], "egfr")).toBe(direct.value);
    }
  });

  it("orders filtration by acquisition instant across local midnight and retains reported ties", () => {
    const utc = { ...creatinine, date: "2027-04-22", collected_at: "2027-04-22T04:00:00Z" };
    const local = { ...direct, date: "2027-04-21", collected_at: "2027-04-21T21:00:00-07:00" };
    for (const clock of ["2027-04-22T03:00:00Z", utc.collected_at])
      expect(value([{ ...utc, collected_at: clock }, local], "egfr")).toBe(direct.value);
    expect(value([local, { ...utc, collected_at: "2027-04-22T06:00:00Z" }], "egfr")).toBe(single);
    expect(value([{ ...local, collected_at: undefined }, utc], "egfr")).toBe(single);
    const laterLocal = { ...creatinine, date: "2027-04-21", collected_at: "2027-04-21T23:00:00-07:00" };
    expect(value([laterLocal, { ...direct, date: utc.date, collected_at: utc.collected_at }], "egfr")).toBe(single);
  });

  it("preserves the usable report when the latest calculated value is outside the supported interval", () => {
    const old = { ...direct, date: earlier };
    expect(value([old, { ...creatinine, value: 20 }], "egfr")).toBe(direct.value);
  });

  it("resolves a corrected or retracted newer acquisition before comparing sources", () => {
    const old = { ...direct, date: earlier };
    const draw = { ...creatinine, draw_id: "later", revision: 1 };
    const revised = { ...draw, revision: 2, value: 1.32 };
    expect(value([old, revised, draw], "egfr")).toBe(filtration(profile.age, "2", revised.value));
    expect(value([draw, old, { ...revised, retracted: true }], "egfr")).toBe(old.value);
  });
});

describe("paired lab acquisition identity", () => {
  const time = date + "T10:00:00Z";
  const same = date + "T12:00:00+02:00";
  const different = date + "T13:00:00+02:00";
  const glucose = { date, marker: "glucose", unit: "mg/dL", value: 106, fasting: true };
  const insulin = { date, marker: "insulin", unit: "uIU/mL", value: 16, fasting: true };
  const cystatin = { date, marker: "cystatin_c", unit: "mg/L", value: 1.32 };

  it("recognizes two representations of the same instant on different local dates", () => {
    const a = { date: "2027-04-22", collected_at: "2027-04-22T04:00:00Z", draw_id: "paired" };
    const b = { date: "2027-04-21", collected_at: "2027-04-21T21:00:00-07:00", draw_id: "paired" };
    expect(value([{ ...creatinine, ...a }, { ...cystatin, ...b }], "egfr"))
      .toBe(filtration(profile.age, "2", creatinine.value, cystatin.value));
    expect(value([{ ...glucose, ...a }, { ...insulin, ...b }], "homa_ir")).toBe(glucose.value * insulin.value / 405);
    expect(value([{ ...glucose, ...a }, { ...insulin, ...b, draw_id: "different" }], "homa_ir")).toBeUndefined();
    expect(value([{ ...glucose, ...a }, { ...insulin, ...b, collected_at: undefined }], "homa_ir")).toBeUndefined();
  });

  it("requires an identified sample when collection time is unavailable", () => {
    const total = { date, marker: "total_cholesterol", unit: "mg/dL", value: 197 };
    const hdl = { date, marker: "hdl", unit: "mg/dL", value: 58 };
    for (const collected_at of [undefined, date, "invalid"]) {
      const sample = { collected_at };
      expect(value([{ ...creatinine, ...sample }, { ...cystatin, ...sample }], "egfr")).toBe(single);
      expect(value([{ ...glucose, ...sample }, { ...insulin, ...sample }], "homa_ir")).toBeUndefined();
      expect(value([{ ...total, ...sample }, { ...hdl, ...sample }], "non_hdl")).toBeUndefined();
    }
    const measured = { collected_at: time };
    const equivalent = { collected_at: same };
    expect(value([{ ...total, ...measured }, { ...hdl, ...equivalent }], "non_hdl")).toBe(139);
    const identified = { draw_id: "paired", collected_at: date };
    expect(value([{ ...total, ...identified }, { ...hdl, ...identified, ...measured }], "non_hdl")).toBe(139);
  });

  it.each([
    { second: same, id: "set-a", paired: true },
    { second: undefined, id: "set-a", paired: true },
    { second: different, id: "set-a", paired: false },
    { second: same, id: "set-b", paired: false },
  ])("requires compatible times and identifiers for a two-marker result (%o)", ({ second, id, paired }) => {
    const a = { draw_id: "set-a", collected_at: time };
    const b = { draw_id: id, collected_at: second };
    const renal = [{ ...creatinine, ...a }, { ...cystatin, ...b }];
    const metabolic = [{ ...glucose, ...a }, { ...insulin, ...b }];
    const expected = filtration(profile.age, "2", creatinine.value, paired ? cystatin.value : undefined);
    expect(value(renal, "egfr")).toBe(expected);
    expect(value(metabolic, "homa_ir")).toBe(paired ? glucose.value * insulin.value / 405 : undefined);
    expect(value(metabolic, "fasting_glucose")).toBe(glucose.value);
  });
});
