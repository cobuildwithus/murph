import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { YouInputs } from "./evidence";
import { score } from "./engine";
import { adapt } from "./engine/feeds";
import type { Observation } from "./engine/model";
import { buildCurrentViews, buildViews, factorChange, featureFactors, ownTargets } from "./views";
import type { Contribution } from "./engine/model";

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

function reading(value: Contribution["value"], years: number, unit = "mg/dL") {
  return { value, unit, years } as Contribution;
}

it("describes numeric movement when target direction is unavailable", () => {
  expect(factorChange("ldl_c", reading(118, 0.2), reading(142, 0.4))).toEqual({ from: "142", direction: "down", better: null });
  expect(factorChange("ldl_c", reading(160, 0.6), reading(142, 0.4))).toEqual({ from: "142", direction: "up", better: null });
});

it("shows nothing when there is no earlier value, it reads the same, or it moved under a tenth", () => {
  expect(factorChange("ldl_c", reading(118, 0.2), undefined)).toBeNull();
  expect(factorChange("ldl_c", reading(118, 0.2), reading(118, 0.3))).toBeNull();
  expect(factorChange("steps", reading(7430, -0.3, "steps/day"), reading(7315, -0.2, "steps/day"))).toBeNull();
  // Exactly a tenth still counts, despite floating point.
  expect(factorChange("a1c", reading(6.6, 0.4, "%"), reading(6, 0.2, "%"))).toMatchObject({ direction: "up" });
});

it("gives answers no direction, only what they were", () => {
  expect(factorChange("passive_smoke", reading("some_days", 0.3, "category"), reading("never_tobacco", 0, "category")))
    .toEqual({ from: "never", direction: null, better: null });
  expect(factorChange("diabetes", reading(1, 0.8, "binary"), reading(0, 0, "binary")))
    .toEqual({ from: "no", direction: null, better: null });
  // Still smoking, then quit today: the same code, a different answer.
  const quit = { ...reading(1, 0.9, "category"), quit: "2026-11-30" } as Contribution;
  expect(factorChange("smoking", quit, reading(1, 1.2, "category"))).toMatchObject({ direction: null });
});

it("compares only the same measurement", () => {
  expect(factorChange("pulse", reading(57, -0.2, "bpm asleep"), reading(78, 0.3, "bpm"))).toBeNull();
  const night = { ...reading(64, 0.1, "bpm asleep"), series: "whole night" } as Contribution;
  const deep = { ...reading(53, -0.3, "bpm asleep"), series: "slow-wave" } as Contribution;
  expect(factorChange("pulse", deep, night)).toBeNull();
});

it("compares a row with the age chart's week six months back, or its oldest week since joining", () => {
  const cases: { case: string; member: Observation; history: Observation; as_of: string }[] = JSON.parse(
    readFileSync(new URL("../../../test/fixtures/health-you/reference.json", import.meta.url), "utf8"),
  );
  const row = cases.find((r) => r.case === "followup-apple-62--3")!;
  const evidence = adapt(row.member, row.history);
  const views = buildViews({
    asOf: row.as_of, historyFrom: evidence.joined!, timeZone: "UTC", sourceRevision: "fixture",
    markers: [], availability: {}, hasRecentLabReport: true, hasWearableData: true, evidence,
  });
  expect(views.you.state).toBe("ready");
  const grip = views.you.factors.find((f) => f.key === "grip")!;
  expect(grip.value).toBe("29");
  // A stronger grip is the better side of its reference.
  expect(grip.change).toEqual({ from: "25", direction: "up", better: true });
  expect(grip.bar!.from).toBeLessThan(grip.bar!.you);
  // The preview scores no history, so it carries no earlier value.
  expect(buildCurrentViews({
    asOf: row.as_of, historyFrom: evidence.joined!, timeZone: "UTC", sourceRevision: "fixture",
    markers: [], availability: {}, hasRecentLabReport: true, hasWearableData: true, evidence,
  }, views).you.factors.every((f) => !f.change)).toBe(true);
});
