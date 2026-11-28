import { describe, expect, it } from "vitest";
import { ageAt } from "./index";
import { studyFactors } from "./instruments";
import { day, model, YEAR, type MemberEvidence, type Rows } from "./model";

describe("attained calendar age", () => {
  it.each([
    ["2032-02-29T10:00:00Z", "2032-02-29"],
    ["2031-02-29", ""],
    ["2031-06-31", ""],
    ["2031-06-30", "2031-06-30"],
    ["2031-13-15", ""],
  ])("validates the calendar prefix of %s", (value, expected) => {
    expect(day(value)).toBe(expected);
  });

  it.each([
    ["1999-06-16", "2024-06-15", 24, 365 / 366],
    ["1999-06-16", "2024-06-16", 25, 0],
    ["1999-06-16", "2024-06-17", 25, 1 / 365],
    ["2000-02-29", "2024-02-28", 23, 364 / 365],
    ["2000-02-29", "2024-02-29", 24, 0],
    ["2000-02-29", "2025-02-28", 24, 365 / 366],
    ["2000-02-29", "2025-03-01", 25, 0],
    ["0001-12-31", "0001-01-01", -1, 1 / 365],
    ["0001-12-31", "9999-12-31", 9998, 0],
  ] as const)("resolves %s on %s", (birth, date, whole, fraction) => {
    expect(ageAt({ profile: { birth_date: birth, age: 42 } }, date, date)).toEqual({
      whole,
      age: whole + fraction,
    });
  });

  it("keeps numeric age anchored to the supplied observation date or evaluation date", () => {
    const at = "2031-10-04";
    const anchor = "2031-10-19";
    const p = { age: 48 };
    expect(ageAt({ profile: p }, at, anchor)).toEqual({ age: 48 - 15 / YEAR, whole: 47 });
    expect(ageAt({ profile: { ...p, age_as_of: at } }, at, anchor)).toEqual({ age: 48, whole: 48 });
  });

  it("applies the attained birthday to study eligibility and preserves a separate historical age", () => {
    const birth = "2051-06-16";
    const { unit, protocol } = model.coverage.factors.chair;
    function chair(date: string, snapshotAge: number) {
      const data: MemberEvidence = {
        profile: { birth_date: birth, sex: "female" },
        extensions: [{ key: "chair", date, value: 3, unit, protocol }],
      };
      const rows: Rows = {};
      studyFactors(data, date, rows, snapshotAge, "2", {});
      return rows.chair;
    }
    expect(chair("2111-06-15", 60)).toBeUndefined();
    expect(chair("2111-06-16", 60)).toBeDefined();
    expect(chair("2111-06-16", 59.8)).toBeUndefined();
  });
});
