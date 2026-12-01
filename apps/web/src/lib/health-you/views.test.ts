import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { YouInputs } from "./evidence";
import { score } from "./engine";
import { adapt } from "./engine/feeds";
import type { Observation } from "./engine/model";
import { buildViews, featureFactors, ownTargets } from "./views";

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

it("counts the similar-people comparison in the age but never lists it as aging you or keeping you young", () => {
  const cases: { case: string; member: Observation; history: Observation; as_of: string }[] = JSON.parse(
    readFileSync(new URL("../../../test/fixtures/health-you/reference.json", import.meta.url), "utf8"),
  );
  const row = cases.find((r) => r.case === "quit-16")!;
  const evidence = adapt(row.member, row.history);
  const scored = score(evidence, row.as_of)!;
  expect(scored.rows.panel_reference).toBeDefined();
  const views = buildViews({
    asOf: row.as_of, historyFrom: evidence.joined!, timeZone: "UTC", sourceRevision: "fixture",
    markers: [], availability: {}, hasRecentLabReport: true, hasWearableData: true, evidence,
  });
  expect(views.you.state).toBe("ready");
  expect(views.you.age?.value).toBe(scored.value);
  const keys = views.you.factors.map((f) => f.key);
  expect(keys).toContain("smoking");
  expect(keys).not.toContain("panel_reference");
  expect(views.you.factors.map((f) => f.label)).not.toContain("Comparison with similar people");
  for (const r of [...(views.week?.helped ?? []), ...(views.week?.cost ?? [])]) expect(r.key).not.toBe("panel_reference");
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
