import { describe, expect, it } from "vitest";
import { fromRaw } from "./index";
import { offset, type Observation } from "./model";

const at = "2033-04-20";
const profile = { age: 47, biological_sex: "female" };

function read(body: Observation[], asOf = at) {
  return fromRaw({ profile, body }, asOf);
}

describe("selection of direct body measurements", () => {
  it.each([
    ["bmi", "bmi", 31, 104],
    ["waist_cm", "waist", 99, 302],
  ] as const)("retains a recent %s across invalid later dates and leaves same-date disagreements unresolved",
    (field, factor, value, invalidValue) => {
      const valid = { date: offset(at, -12), [field]: value };
      const invalid = { date: offset(at, -2), [field]: invalidValue };
      const older = { date: offset(at, -30), [field]: value - 3 };
      for (const rows of [[older, valid, invalid], [invalid, valid, older]]) {
        const latest = read(rows);
        expect(latest.factors).toMatchObject({ [factor]: { value } });
        expect(latest.research_risk).toEqual(read([invalid]).research_risk);
      }
      expect(read([{ ...valid, date: offset(at, -181) }, invalid]).coverage).not.toContain(factor);
      const conflict = { ...invalid, [field]: value + 2 };
      for (const other of [invalidValue, value + 4]) {
        const disagree = { ...invalid, [field]: other };
        for (const rows of [[valid, conflict, disagree], [disagree, conflict, valid]]) {
          expect(read(rows).coverage).not.toContain(factor);
        }
      }
      const delayed = { ...conflict, received_at: offset(at, 2) };
      expect(read([valid, delayed]).factors).toMatchObject({ [factor]: { value } });
      expect(read([valid, delayed], offset(at, 2)).factors).toMatchObject({ [factor]: { value: value + 2 } });
    },
  );

  it("keeps a valid weight and height calculation ahead of direct BMI readings", () => {
    const body = [
      { date: offset(at, -90), height_cm: 200 },
      { date: offset(at, -22), weight_kg: 88 },
      { date: offset(at, -2), bmi: 31 },
      { date: at, bmi: 111 },
    ];
    expect(read(body).factors).toMatchObject({ bmi: { value: 22 } });
  });
});
