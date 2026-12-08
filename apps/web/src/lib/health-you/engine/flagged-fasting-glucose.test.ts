import { describe, expect, it } from "vitest";
import { fromRaw } from "./index";
import type { Observation } from "./model";

const date = "2031-03-04";
const profile = { age: 50, biological_sex: "male" };
function years(labs: Observation[]) {
  const factors: Record<string, { years: number } | undefined> = fromRaw({ profile, labs }, date).factors;
  return factors.fasting_glucose?.years;
}

describe("a flagged fasting glucose", () => {
  const draw = { date, value: 85, unit: "mg/dL", fasting: true };

  it.each(["fasting_glucose", "glucose"])("earns no years when its record's marker is %s", (marker) => {
    expect(years([{ ...draw, marker }])).toBeLessThan(0);
    expect(years([{ ...draw, marker, range_flag: "high" }])).toBe(0);
  });
});
