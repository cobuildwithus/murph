import { describe, expect, it } from "vitest";
import { combineStationBounds, combineTestsSchema, type CombineStation } from "@murphai/contracts";
import { combineResult, combineStations, stationPercentile } from "./combine";
import { combineAgeEffect } from "../checkins";
import type { YouInputs } from "../evidence";
import { foodWeekQuestions } from "./food-week";

describe("Combine published reference anchors", () => {
  it.each<[CombineStation, number, number, "male" | "female", number]>([
    ["grip_strength", 30.2, 26, "female", 50], ["pushups_max", 24, 24, "male", 50],
    ["pushups_knees", 10, 45, "female", 35], ["chair_stand_30s", 17, 48, "female", 50],
    ["chair_stand_30s", 16, 81, "male", 50], ["march_2min", 75, 83, "female", 50],
    ["step_3min", 102, 23, "male", 50], ["broad_jump", 164.3, 19, "female", 50],
    ["pullups_max", 7, 19, "male", 50], ["pullups_max", 13, 24, "male", 90], ["pullups_max", 4, 21, "female", 95],
    ["plank_hold", 110, 20, "male", 50], ["plank_hold", 108, 41, "female", 80],
    ["side_plank_hold", 96.5, 22, "male", 50], ["wall_sit", 93.6, 25, "male", 50], ["wall_sit", 64.8, 55, "female", 50],
  ])("matches %s at the reference value", (key, value, age, sex, expected) => {
    expect(stationPercentile(key, value, age, sex)).toBeCloseTo(expected, 3);
  });
  it("ranks pull-ups to the top 1% and lowers the bar with age", () => {
    expect(stationPercentile("pullups_max", 19, 24, "male")).toBe(99);
    expect(stationPercentile("pullups_max", 1, 30, "female")).toBeGreaterThan(85);
    expect(stationPercentile("pullups_max", 0, 30, "female")).toBe(0);
    for (const sex of ["male", "female"] as const) {
      for (let age = 18; age <= 69; age++) {
        const ranks = Array.from({ length: 31 }, (_, reps) => stationPercentile("pullups_max", reps, age, sex)!);
        expect(ranks.every((rank, i) => i === 0 || rank >= ranks[i - 1]!)).toBe(true);
        expect(ranks.at(-1)).toBe(99);
      }
    }
    expect(stationPercentile("pullups_max", 9, 45, "male")!).toBeGreaterThan(stationPercentile("pullups_max", 9, 25, "male")!);
    expect(stationPercentile("side_plank_hold", 60, 55, "female")!).toBeGreaterThan(stationPercentile("side_plank_hold", 60, 25, "female")!);
    expect(stationPercentile("wall_sit", 120, 50, "male")!).toBeGreaterThan(stationPercentile("wall_sit", 120, 30, "male")!);
  });
  it("leaves holds and pull-ups unranked past their studied ages", () => {
    expect(stationPercentile("pullups_max", 5, 70, "male")).toBeUndefined();
    expect(stationPercentile("plank_hold", 90, 60, "female")).toBeUndefined();
    expect(stationPercentile("side_plank_hold", 90, 60, "male")).toBeUndefined();
    expect(stationPercentile("wall_sit", 90, 60, "female")).toBeUndefined();
  });
  it("accepts one session with every station and times the holds in seconds", () => {
    const keys = Object.keys(combineStationBounds) as CombineStation[];
    expect(combineTestsSchema.safeParse(keys.map(key => ({ key, value: combineStationBounds[key][0] }))).success).toBe(true);
    expect(combineStations.filter(station => station.unit === "s").map(station => [station.key, station.group, station.title]))
      .toEqual(expect.arrayContaining([["plank_hold", "strength", "Plank"], ["side_plank_hold", "strength", "Side plank"],
        ["wall_sit", "strength", "Wall sit"]]));
  });
  it("keeps unranked measurements, leaves out skipped tests and offers a six-week retest", () => {
    const preview = combineResult("session", { instrument: "combine", instrumentVersion: 1, date: "2028-02-17",
      tests: [{ key: "pushups_max", variant: "wall", value: 8 }, { key: "step_3min", skipped: true },
        { key: "pullups_max", value: 2 }] }, undefined, () => 1);
    expect(preview).toMatchObject({ completed: 2, skipped: 1 });
    expect(preview.retestOn).toBe("2028-03-30");
    expect(preview.recorded.map(row => row.key)).toEqual(["pushups_wall", "pullups_max"]);
    expect(preview.rank).toBeUndefined();
    expect(preview.years).toBeUndefined();
    expect(stationPercentile("pushups_knees", 30, 30, "male")).toBeUndefined();
    expect(stationPercentile("broad_jump", 100, 65, "female")).toBeUndefined();
  });
  it("keeps a middle percentile numeric without a station or session rank label", () => {
    const preview = combineResult("synthetic", { instrument: "combine", instrumentVersion: 1, date: "2031-02-11",
      tests: [{ key: "grip_strength", value: 30.2 }] },
      { birthYear: 2005, biologicalSex: "female", status: "resolved", birthYearPrecision: "approximate", revision: "fixture" });
    expect(preview.tests[0].percentile).toBe(50);
    expect(preview.tests[0].label).toBeUndefined();
    expect(preview.rank).toBeUndefined();
  });
  it("separates station norms from an age effect at 30", () => {
    const date = "2034-05-02";
    const demographics = { birthYear: 2004, biologicalSex: "female", status: "resolved",
      birthYearPrecision: "approximate", revision: "fixture" } as const;
    const input: YouInputs = { asOf: date, timeZone: "UTC", historyFrom: date, sourceRevision: "fixture",
      availability: {}, markers: [], hasRecentLabReport: true, hasWearableData: false,
      evidence: { profile: { age: 30, sex: "female" }, labs: [
        { date, marker: "albumin", unit: "g/dL", value: 4.3 }, { date, marker: "rdw", unit: "%", value: 13.2 },
      ] } };
    const session = { instrument: "combine", instrumentVersion: 1, date,
      tests: [{ key: "squats_max", value: 20 }, { key: "seated_reach", value: 12 },
        { key: "march_2min", value: 90 }] } satisfies Parameters<typeof combineResult>[1];
    const effect = (s: Parameters<typeof combineResult>[1]) => combineAgeEffect(input, "result", s);
    const unranked = combineResult("result", session, demographics, effect);
    expect(unranked.tests).toHaveLength(3);
    expect(unranked.recorded).toHaveLength(3);
    expect(unranked.rank).toBeUndefined();
    expect(unranked.score).toBeUndefined();
    expect(unranked.years).toBeUndefined();

    const mixed = combineResult("result", { ...session, tests: [...session.tests,
      { key: "grip_strength", value: 40 }, { key: "sitting_rising", value: 4 }] }, demographics, effect);
    expect(mixed.tests.find(t => t.key === "grip_strength")?.label).toMatch(/^Top /);
    expect(mixed.rank?.cohort).toBe("Compared with women of similar age on 1 ranked test");
    expect(mixed.recorded).toHaveLength(4);
    expect(mixed.years).toBeGreaterThan(0);
    const rankedPair = combineResult("pair", { ...session, tests: [
      { key: "grip_strength", value: 40 }, { key: "chair_stand_30s", value: 40 },
    ] }, demographics);
    expect(rankedPair.rank?.cohort).toBe("Compared with women of similar age on 2 ranked tests");
    expect(combineResult("result", { ...session, tests: [{ key: "sitting_rising", value: 4 },
      { key: "grip_strength", value: 40 }] }, demographics, effect).years).toBeUndefined();
  });
  it("serves each research question once", () => {
    expect(foodWeekQuestions).toHaveLength(15);
    for (const { text, unit } of foodWeekQuestions) {
      expect(text).toContain("last 7 days");
      expect(text).toContain(unit);
    }
    expect(new Set(foodWeekQuestions.map(row => row.key)).size).toBe(15);
    expect(foodWeekQuestions.filter(row => row.kind === "drinks").map(row => [row.key, row.max])).toEqual([["alcohol", 100], ["max_occasion", 30]]);
  });
});
