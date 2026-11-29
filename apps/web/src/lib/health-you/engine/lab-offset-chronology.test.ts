import { describe, expect, it } from "vitest";
import { labValues, rdwDisclosure } from "./observations";
import { fromRaw, score } from "./index";
import type { Observation } from "./model";

const prior = "2028-04-16";
const next = "2028-04-17";
const at = "2028-04-18";
const profile = { age: 57, sex: "female" };
const chemistry = (marker: string, value: number, date: string, time: string | undefined, draw_id: string) =>
  ({ marker, value, date, collected_at: time, draw_id, unit: marker === "rdw" ? "%" : "mg/dL" });
const sameUtc = "2028-04-17T02:30:00Z";
const sameLocal = "2028-04-16T22:30:00-04:00";
function panel(labs: Observation[]) {
  return labValues({ profile, labs }, at);
}

describe("physical draw and acquisition order", () => {
  it("sorts repeated measurements by actual collection time when local dates disagree", () => {
    const older = chemistry("creatinine", 1.7, next, "2028-04-17T01:00:00Z", "one");
    const latest = chemistry("creatinine", 0.96, prior, sameLocal, "two");
    for (const pair of [[older, latest], [latest, older]]) {
      expect(panel(pair).creatinine).toBe(latest.value);
      expect(fromRaw({ profile, labs: pair }, at).biological_age)
        .toBe(fromRaw({ profile, labs: [latest] }, at).biological_age);
    }
  });

  it("keeps a later date-only measurement and resolves mixed-precision inputs consistently", () => {
    const timed = chemistry("creatinine", 1.32, prior, sameLocal, "early");
    const earlierClock = chemistry("creatinine", 1.88, next, "2028-04-17T01:00:00Z", "separate");
    const late = chemistry("creatinine", 1.01, at, undefined, "late");
    const cases = [timed, earlierClock, late];
    for (const a of cases) {
      const [b, c] = cases.filter((r) => a !== r);
      expect(panel([a, b, c]).creatinine).toBe(late.value);
      expect(panel([a, c, b]).creatinine).toBe(late.value);
    }
    expect(panel([timed, { ...late, date: prior }]).creatinine).toBe(timed.value);
    expect(panel([late, { ...late, value: 1.62, draw_id: "ambiguous" }]).creatinine).toBeNull();
  });

  it("recognizes a co-drawn lipid panel across two date labels and respects its direct result", () => {
    const a = chemistry("total_cholesterol", 184, next, sameUtc, "paired");
    const b = chemistry("hdl", 64, prior, sameLocal, "paired");
    expect(panel([a, b]).non_hdl).toBe(120);
    expect(panel([{ ...a, draw_id: undefined }, { ...b, draw_id: undefined }]).non_hdl).toBe(120);
    expect(panel([a, { ...b, draw_id: "unrelated" }]).non_hdl).toBeUndefined();
    expect(panel([a, { ...b, collected_at: undefined }]).non_hdl).toBeUndefined();
    const secondary = chemistry("non_hdl", 176, next, undefined, "other");
    expect(panel([a, b, secondary]).non_hdl).toBe(120);
    const own = chemistry("non_hdl", 106, prior, sameLocal, "paired");
    expect(panel([a, b, own]).non_hdl).toBe(own.value);
    expect(panel([a, b, own, { ...own, date: next, collected_at: sameUtc, revision: 1, retracted: true }]).non_hdl).toBeNull();
  });

  it("cannot bridge an ambiguous local draw to another date", () => {
    const tc = chemistry("total_cholesterol", 201, prior, sameLocal, "reused");
    const conflicting = { ...tc, collected_at: "2028-04-16T23:30:00-04:00", value: 177 };
    const hdl = chemistry("hdl", 68, next, sameUtc, "reused");
    expect(panel([tc, conflicting, hdl]).non_hdl).toBeUndefined();
    expect(panel([hdl, conflicting, tc]).non_hdl).toBeUndefined();
    expect(panel([tc, { ...hdl, collected_at: sameLocal }]).non_hdl).toBeUndefined();
    const other = { ...hdl, collected_at: "2028-04-17T04:30:00Z" };
    expect(panel([tc, other]).non_hdl).toBeUndefined();
  });

  it("withdraws all copies of a sample even when an older revision carried a different clock", () => {
    const old = chemistry("rdw", 12, "2028-02-01", undefined, "other");
    const original = chemistry("rdw", 17.7, next, "2028-04-17T04:00:00Z", "current");
    const corrected = { ...original, collected_at: sameUtc, revision: 1, value: 15.2 };
    const withdrawn = { ...corrected, date: prior, collected_at: sameLocal, revision: 2, retracted: true };
    for (const labs of [[old, original, corrected, withdrawn], [withdrawn, corrected, original, old]])
      expect(panel(labs).rdw).toBe(old.value);
  });

  it("applies cross-date amendments and withdrawals only to the identified sample", () => {
    const base = chemistry("rdw", 13.4, next, sameUtc, "current");
    const ancient = chemistry("rdw", 12, "2028-02-01", undefined, "independent");
    const amended = { ...base, date: prior, collected_at: sameLocal, reported_at: at, revision: 2, value: 14.2 };
    for (const rows of [[base, amended], [amended, base]]) {
      expect(panel(rows).rdw).toBe(amended.value);
      expect(rdwDisclosure({ profile, labs: rows }, at)).toBe(next);
      expect(panel([ancient, ...rows, { ...amended, revision: 3, retracted: true }]).rdw).toBe(ancient.value);
    }
    expect(panel([base, { ...amended, draw_id: "independent" }]).rdw).toBeNull();
  });

  it("treats an absent, date-only or malformed collection time as unknown", () => {
    const base = chemistry("rdw", 14.8, prior, undefined, "identified");
    for (const draw_id of [undefined, "identified"]) {
      const record = { ...base, draw_id };
      for (const collected_at of [prior, "invalid-clock"]) {
        const duplicate = { ...record, collected_at };
        expect(panel([record, duplicate]).rdw).toBe(record.value);
        expect(rdwDisclosure({ profile, labs: [record, duplicate] }, at)).toBe(prior);
        expect(panel([record, { ...duplicate, revision: 1, retracted: true }]).rdw).toBeNull();
      }
    }

    const gl = { marker: "glucose", value: 104, unit: "mg/dL", date: prior, fasting: true };
    const insulin = { ...gl, marker: "insulin", unit: "uIU/mL", value: 20 };
    for (const collected_at of [undefined, prior, "invalid-clock"]) {
      const labs = [{ ...gl, collected_at }, { ...insulin, collected_at }];
      expect(score({ profile, labs }, at)?.rows.homa_ir).toBeUndefined();
    }
  });
});
