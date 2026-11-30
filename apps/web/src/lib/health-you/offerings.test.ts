import { expect, it } from "vitest";
import type { YouInputs } from "./evidence";
import type { Contribution } from "./engine/model";
import { offerings } from "./offerings";
import { buildViews } from "./views";

const asOf = "2033-06-16";
const input: YouInputs = {
  asOf, historyFrom: asOf, timeZone: "UTC", sourceRevision: "fixture", markers: [], availability: {},
  hasRecentLabReport: false, hasWearableData: false, evidence: { profile: { sex: "female" } },
};

it.each([18, 30, 51, 75, 86])("places the Combine first at age %i, including when the estimate is paused for age", age => {
  const { you } = buildViews({ ...input, evidence: { profile: { ...input.evidence.profile, age } } });
  expect(you.notCounted[0]).toMatchObject({ action: "combine", primary: true });
  expect(you.notCounted.slice(1).every(tile => !tile.primary)).toBe(true);
  if (age < 20 || age > 80) {
    expect(you.state).toBe("paused");
    expect(you.notCounted).toHaveLength(1);
  } else {
    expect(you.state).toBe("building");
    expect(you.notCounted.map(tile => tile.action)).toEqual(["combine", "bloodWork", "connectWearable"]);
  }
});

it("keeps restricted members and already represented function measures out of the Combine offer", () => {
  const row: Contribution = { value: 8, unit: "points", years: 0, quality: 1, percentile: null,
    target: null, grade: "B", reference: "", source: "", target_source: "" };
  for (const key of ["grip", "gait", "gait_speed", "knee", "balance", "floor_rise"]) {
    expect(offerings(input, { [key]: row }, "ready", 30).map(t => t.action)).not.toContain("combine");
  }
  const restricted = { ...input, evidence: { profile: { ...input.evidence.profile, exercise_restriction: true } } };
  expect(offerings(restricted, {}, "ready", 30)[0]).toMatchObject({ action: "bloodWork", primary: true });
  expect(offerings(restricted, {}, "ready", 30).map(t => t.action)).not.toContain("combine");
  const paused = buildViews({ ...input, evidence: { profile: { sex: "female", age: 30, pregnant: true } } });
  expect(paused.you.notCounted).toEqual([]);
});

it("shows the food week as Meals only for a ready age and keeps the other selected actions in order", () => {
  const withReport = { ...input, hasRecentLabReport: true };
  const building = offerings(withReport, {}, "building", 30);
  const ready = offerings(withReport, {}, "ready", 30);
  expect(building.map(t => t.action)).toEqual(["combine", "connectWearable", "addBloodPressure"]);
  expect(ready.map(t => t.action)).toEqual(["combine", "connectWearable", "foodWeek", "addBloodPressure"]);
  // The You page's meal log is already called Meals; the tile shares that one name.
  expect(ready.find(t => t.action === "foodWeek")).toMatchObject({ key: "food", icon: "food", label: "Meals" });
});
