import { describe, expect, it } from "vitest";
import { fromRaw } from "./index";
import { mealFactors } from "./meals";
import { offset, type Observation } from "./model";

const at = "2028-04-19";

function menu(density: (lag: number) => number, count = (lag: number) => 3) {
  const meals: Observation[] = [];
  for (let lag = 41; lag >= 0; lag--) {
    const date = offset(at, -lag);
    for (let slot = 0; slot < count(lag); slot++) {
      meals.push({ date, id: `meal-${lag}-${slot}`, calories: 500, fiber_g: density(lag) / 2 });
    }
  }
  return { profile: { age: 48, sex: "female" }, meals };
}

const row = (member: ReturnType<typeof menu>) => mealFactors(member, at, [], false, 1).meal_density;

describe("selective meal log comparisons", () => {
  it("preserves the existing response to real changes in both regular and irregular logs", () => {
    const regular = menu((lag) => 10 + (lag < 7 ? 1 : 0));
    const irregular = menu((lag) => 9 + (lag % 3) / 2 + (lag < 7 ? 2 : 0),
      (lag) => [0, 1, 3, 5].includes(lag % 7) ? 3 : 0);
    for (const member of [regular, irregular]) {
      expect(row(member).session_pace).toBeUndefined();
      const read = fromRaw(member, at);
      expect(read.days_aged).toBe(6.76);
      expect(read.biological_age).toBe(48);
    }
  });

  it("keeps the full comparison when a single weekday coincides with its old menu", () => {
    const member = menu((lag) => 10 + (lag < 7 && lag !== 1 ? 3 : 0));
    expect(row(member).session_pace).toBeUndefined();
    expect(fromRaw(member, at).days_aged).toBe(6.56);
  });

  it("holds the weekly score when the logged weekday mix changes under the same menu", () => {
    const member = menu((lag) => lag % 7 < 4 ? 14 : 6, (lag) => {
      const weekdays = lag < 7 ? [0, 1, 3, 4, 6] : [0, 1, 2, 3, 4, 5, 6];
      return weekdays.includes(lag % 7) ? 3 : 0;
    });
    expect(row(member).session_pace).toBe(0);
    expect(row(member).quality).toBeGreaterThan(0);
    expect(fromRaw(member, at).days_aged).toBe(7);
  });

  it.each(["calories", "fibre"] as const)("preserves identical %s totals when meals change order", (fractional) => {
    function inputs(reverse: boolean, extraFibre = 0) {
      const meals: Observation[] = [];
      for (let lag = 41; lag >= 0; lag--) {
        if (lag < 7 && [2, 5].includes(lag % 7)) continue;
        const date = offset(at, -lag);
        const grams = lag % 7 < 4 ? [6.1, 3.3, 4.7] : [1.3, 2.6, 4.1];
        for (const slot of reverse && lag < 7 ? [2, 1, 0] : [0, 1, 2]) {
          const fibre = fractional === "fibre" ? grams[slot] : Math.round(grams[slot]);
          meals.push({
            date,
            id: `meal-${lag}-${slot}`,
            calories: fractional === "calories" ? [312.1, 271.2, 365.3][slot] : 320,
            fiber_g: fibre + (lag < 7 && slot === 0 ? extraFibre : 0),
          });
        }
      }
      return { profile: { age: 49, sex: "female" }, meals };
    }
    const original = inputs(false);
    const reordered = inputs(true);
    expect(row(reordered)).toEqual(row(original));
    expect(fromRaw(reordered, at).days_aged).toBe(7);
    expect(row(inputs(true, 0.001)).session_pace).toBeUndefined();
  });

  it("keeps a disclosed level when a different number of meals explains the entire change", () => {
    const member = menu((lag) => lag < 7 ? 15 : 8, (lag) => lag < 7 ? 1 : 3);
    expect(row(member).session_pace).toBe(0);
    expect(row(member).value).toBe(15);
    expect(row(member).level).not.toBe(0);
    expect(fromRaw(member, at).days_aged).toBe(7);
  });

  it("uses the ordinary estimator for mixed changes and short or unmatched histories", () => {
    const mixed = menu((lag) => lag >= 7 ? 10 : lag === 1 ? 8 : 12);
    const unmatched = menu((lag) => 12, (lag) => lag >= 7 && lag % 7 === 1 ? 0 : 3);
    const short = menu(() => 12, (lag) => lag < 9 ? 3 : 0);
    for (const member of [mixed, unmatched, short]) expect(row(member).session_pace).toBeUndefined();
    expect(fromRaw(mixed, at).days_aged).not.toBe(7);
    expect(row(menu(() => 10, () => 0))).toBeUndefined();
  });
});
