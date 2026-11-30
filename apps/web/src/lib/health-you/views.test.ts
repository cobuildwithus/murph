import { expect, it } from "vitest";
import type { YouInputs } from "./evidence";
import { featureFactors, ownTargets } from "./views";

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

it("titles the bedtime row in two words so it fits one line", () => {
  // 2033-06-16 is a Thursday: Monday the 13th through today count.
  const asOf = "2033-06-16";
  const input: YouInputs = {
    asOf, historyFrom: asOf, timeZone: "UTC", sourceRevision: "fixture", markers: [], availability: {},
    hasRecentLabReport: false, hasWearableData: false, evidence: { profile: { sex: "female" } },
    bedtime: [
      { date: "2033-06-12", inTarget: true }, { date: "2033-06-13", inTarget: true },
      { date: "2033-06-14", inTarget: false }, { date: "2033-06-16", inTarget: true },
    ],
  };
  expect(ownTargets(input)).toEqual([expect.objectContaining({ factor: "bedtime", title: "Usual bedtime", value: 2, goal: 7 })]);
});
