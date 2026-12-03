import { expect, it } from "vitest";
import { adapt } from "../engine/feeds";
import { offset, type Observation } from "../engine/model";
import { buildViews } from "../views";

it("prices this week's steps and cardio steps with the age model, and counts runs once a day", () => {
  const asOf = "2032-04-12";
  const metrics: Observation[] = [];
  for (let i = 0; i < 60; i++) {
    const date = offset(asOf, -i);
    metrics.push({ date, key: "steps", value: 6000 + (i % 5) * 300, provider: "apple", unit: "count", method: "sensor" });
    metrics.push({ date, key: "resting-heart-rate", value: 62, provider: "apple", unit: "bpm", method: "sensor" });
    metrics.push({ date, key: "total-sleep-minutes", value: 400, provider: "apple", unit: "min", method: "sensor" });
  }
  const evidence = adapt({ profile: { age: 40, sex: "male" }, joined: offset(asOf, -200), metrics,
    checkins: [{ date: asOf, smoking: "never" }] });
  const views = buildViews({
    evidence, asOf, historyFrom: offset(asOf, -200), timeZone: "UTC", markers: [], availability: {},
    sourceRevision: "synthetic", hasWearableData: true, hasRecentLabReport: false,
    workouts: { runs: ["2032-04-06", "2032-04-06"], lifts: [], zone2: [{ date: "2032-04-07", minutes: 20 }], recent: true },
  });
  const facts = views.commitments!;
  expect(facts.steps.at(-1)).toBe(6000);
  expect(facts.rhr.filter((v) => v !== null)).toHaveLength(60);
  expect(facts.runs).toEqual(["2032-04-06", "2032-04-06"]);
  const steps = facts.offers.find((o) => o.idea === "steps")!;
  expect(steps).toMatchObject({ goal: 5, threshold: 8000 });
  expect(steps.weeks).toBeGreaterThanOrEqual(1);
  expect(facts.offers.find((o) => o.idea === "zone2")).toMatchObject({ goal: 35, last: 20 });
  expect(facts.offers.find((o) => o.idea === "runs")).toMatchObject({ goal: 3, last: 2 });
});
