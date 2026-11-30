import { expect, it } from "vitest";
import { featureFactors } from "./views";

function featured(years: number[], inTarget: number[] = [], lifestyle: number[] = []) {
  return featureFactors(years.map((value, i) => ({
    ...(lifestyle.includes(i) && { lifestyle: true as const }),
    key: String(i), label: "Factor", icon: "fitness", group: "fitness", detail: "none",
    value: "", years: value, yearsText: String(value), inTarget: inTarget.includes(i),
  }))).map(f => f.featured);
}

it("features three from each side even when the largest contributions all favor one side", () => {
  expect(featured([-9, -8, 7, -6, -5, 4, 3, 2])).toEqual([true, true, true, true, false, true, true, false]);
});

it("rounds halves away from zero and fills young slots with on-target zeros after negative tenths", () => {
  expect(featured([-0.05, 0.05, -0.04, 0, 0, 0], [3, 4, 5]))
    .toEqual([true, true, false, true, true, false]);
});

it("keeps the same featured rows when some or all factors come from Lifestyle", () => {
  const years = [-9, 8, 7, -6, 5, -4, 3, -2];
  for (const lifestyle of [[0, 1], years.map((_, i) => i)]) {
    expect(featured(years, [], lifestyle)).toEqual([true, true, true, true, true, true, false, false]);
  }
});
