import { expect, it } from "vitest";
import { score, targetHeadline } from "../engine";
import { adapt } from "../engine/feeds";
import { offset, type Observation } from "../engine/model";
import { buildViews } from "../views";

it("prices this week's steps, cardio, lifts and bedtime with the age model, and counts runs once a day", () => {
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
    evidence, asOf, historyFrom: offset(asOf, -200), timeZone: "UTC", markers: [],    sourceRevision: "synthetic", hasWearableData: true, hasRecentLabReport: false,
    workouts: { runs: ["2032-04-06", "2032-04-06"], lifts: [], zone2: [{ date: "2032-04-07", minutes: 20 }], recent: true },
    // Asleep around half past midnight.
    bedtimes: Array.from({ length: 20 }, (_, n) => ({ date: offset(asOf, -n - 1), minute: 20 + (n % 3) * 10 })),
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
  // Apple sessions carry no zone edges and nothing logs lifting, so these have no row yet.
  const current = score(evidence, asOf)!;
  expect(current.rows.zone_intensity).toBeUndefined();
  expect(current.rows.lifting).toBeUndefined();
  for (const idea of ["zone2", "runs", "strength", "bedtime"])
    expect(facts.offers.find((o) => o.idea === idea)?.weeks, idea).toBeGreaterThanOrEqual(1);
  // Against the age before it's rounded to a tenth.
  const target = targetHeadline(evidence, asOf, current.age, current.sex,
    { key: "steps", value: current.rows.steps.value as number + (5 / 7) * (8000 - 6600), unit: current.rows.steps.unit })!;
  expect(steps.weeks).toBe(Math.round((current.unrounded - target.value) * 52));
  // Nothing in the model counts these.
  for (const idea of ["noDrinks", "glasses", "daylight", "breathing"])
    expect(facts.offers.find((o) => o.idea === idea)?.weeks, idea).toBeNull();
});
