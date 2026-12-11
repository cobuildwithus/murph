import { expect, it } from "vitest";
import { score, targetHeadline } from "../engine";
import { adapt } from "../engine/feeds";
import { offset, type Observation } from "../engine/model";
import { buildViews } from "../views";
import type { YouInputs } from "../evidence";
import { runTotals, type TimedRun } from "./runs";
import { commitmentFacts } from "./facts";
import { mondayOf, week } from "./catalog";

/** The weeks between two kept doses of one row, the way goal pricing compares them. */
function weeksMoving(evidence: YouInputs["evidence"], asOf: string, key: string, from: number, to: number) {
  const current = score(evidence, asOf)!;
  const at = (value: number) =>
    targetHeadline(evidence, asOf, current.age, current.sex, { key, value, unit: current.rows[key].unit })!.value;
  return Math.round((at(from) - at(to)) * 52);
}

/** A made-up 51-year-old with a month of watch days and the given workouts. */
function member(asOf: string, workouts: Observation[]) {
  const metrics: Observation[] = [];
  for (let i = 0; i < 60; i++) {
    const date = offset(asOf, -i);
    metrics.push({ date, key: "steps", value: 6000, provider: "garmin", unit: "count", method: "sensor" });
    metrics.push({ date, key: "resting-heart-rate", value: 60, provider: "garmin", unit: "bpm", method: "sensor" });
    metrics.push({ date, key: "total-sleep-minutes", value: 430, provider: "garmin", unit: "min", method: "sensor" });
  }
  const evidence = adapt({ profile: { age: 51, sex: "male" }, joined: offset(asOf, -200), metrics,
    checkins: [{ date: asOf, smoking: "never" }] });
  evidence.workouts = workouts;
  return evidence;
}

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
  for (const idea of ["zone2", "strength", "bedtime"])
    expect(facts.offers.find((o) => o.idea === idea)?.weeks, idea).toBeGreaterThanOrEqual(1);
  // The age counts runs only in the day's steps, scored as a median one more run a week doesn't move.
  expect(facts.offers.find((o) => o.idea === "runs")?.weeks).toBeNull();
  // Both ends at kept doses, before either is rounded to a tenth.
  const now = current.rows.steps.value as number;
  expect(steps.weeks).toBe(weeksMoving(evidence, asOf, "steps", now, now + (5 / 7) * (8000 - 6600)));
  // Nothing in the model counts these.
  for (const idea of ["noDrinks", "glasses", "daylight", "breathing"])
    expect(facts.offers.find((o) => o.idea === idea)?.weeks, idea).toBeNull();
});

it("prices cardio through the row the age already counts it in, never over it", () => {
  const asOf = "2032-04-12";
  const days = Array.from({ length: 56 }, (_, i) => offset(asOf, -1 - i));
  const inputs = (evidence: YouInputs["evidence"], zone2: { date: string; minutes: number }[]) => ({
    evidence, asOf, historyFrom: offset(asOf, -200), timeZone: "UTC", markers: [], sourceRevision: "synthetic",
    hasWearableData: true, hasRecentLabReport: false, workouts: { runs: [], lifts: [], zone2, recent: true },
  });
  // An hour's ride most days with no zone edges: the age counts it as workouts, already past its plateau.
  const rides = member(asOf, days.map((date, i) => ({ date, type: "cycling", minutes: 60, id: `r${i}`, source: "garmin" })));
  const riding = score(rides, asOf)!;
  expect(riding.rows.aerobic).toBeDefined();
  expect(riding.rows.zone_intensity).toBeUndefined();
  expect(commitmentFacts(inputs(rides, days.map((date) => ({ date, minutes: 20 }))), riding).offers.find((o) => o.idea === "zone2")?.weeks).toBeNull();
  // The engine itself won't fill zone minutes over that workout credit.
  expect(targetHeadline(rides, asOf, riding.age, riding.sex,
    { key: "zone_intensity", value: 30, unit: "recorded moderate-equivalent min/day", fill: true })).toBeNull();
  // WHOOP sessions on confirmed standard zones have a zone row, and zone 2 moves that row.
  const twice = days.filter((_, i) => i % 7 === 0 || i % 7 === 3);
  const whoop = member(asOf, twice.map((date, i) => ({
    date, type: "cycling", minutes: 30, id: `w${i}`, source: "whoop", provider: "whoop",
    zone_min: [5, 10, 10, 0, 0, 0], whoop_standard_zones: true,
  })));
  const zoned = score(whoop, asOf)!;
  const row = zoned.rows.zone_intensity.value as number;
  const facts = commitmentFacts(inputs(whoop, twice.map((date) => ({ date, minutes: 10 }))), zoned);
  const offer = facts.offers.find((o) => o.idea === "zone2")!;
  expect(offer.weeks).toBeGreaterThanOrEqual(1);
  expect(offer.weeks).toBe(weeksMoving(whoop, asOf, "zone_intensity", row, row + (offer.goal - offer.last!) / 7));
});

it("counts a watch and phone run once at 80 percent overlap in either order, keeping separate runs", () => {
  const day = "2032-09-18";
  const start = Date.parse(day + "T15:00:00Z");
  const input: YouInputs = {
    asOf: day, historyFrom: day, timeZone: "UTC", evidence: { profile: {} }, markers: [], sourceRevision: "synthetic",
    hasWearableData: true, hasRecentLabReport: false, workouts: { runs: [day], lifts: [], zone2: [], recent: true },
    typedWorkouts: [{ provider: "garmin", kind: "running", sourceId: "example-run",
      start: new Date(start).toISOString(), end: new Date(start + 1500000).toISOString(), movingMs: null, distance_m: 4500 }],
  };
  const watch = commitmentFacts(input, null);
  const phone: TimedRun = { day, interval: [start + 300000, start + 1800000], meters: 4500 };
  for (const [first, second] of [[watch.timedRuns!, [phone]], [[phone], watch.timedRuns!]]) {
    expect(runTotals([day], first, second)).toMatchObject({ runs: [day], runMeters: { [day]: 4500 } });
  }
  const separate: TimedRun = { ...phone, interval: [start + 300001, start + 1800001] };
  expect(runTotals([day], watch.timedRuns!, [separate])).toMatchObject({ runs: [day, day], runMeters: { [day]: 9000 } });
});

it("moves the source-date count to the Paris display date once", () => {
  const sourceDay = "2034-08-17", day = offset(sourceDay, 1);
  const input: YouInputs = {
    asOf: day, historyFrom: sourceDay, timeZone: "Europe/Paris", evidence: { profile: {} }, markers: [],
    sourceRevision: "synthetic", hasWearableData: true, hasRecentLabReport: false,
    workouts: { runs: [sourceDay], lifts: [], zone2: [], recent: true },
    typedWorkouts: [{ provider: "garmin", kind: "running", sourceId: "night-run", sourceDay,
      start: sourceDay + "T22:40:00Z", end: sourceDay + "T23:20:00Z", movingMs: null, distance_m: 5300 }],
  };
  expect(commitmentFacts(input, null)).toMatchObject({ runs: [day], runMeters: { [day]: 5300 } });
  expect(commitmentFacts({ ...input, asOf: sourceDay }, null).runs).toEqual([]);
});

it("requires every pair to overlap even when the middle copy comes from the watch", () => {
  const day = "2034-03-22";
  const spans = [0, 5, 10].map((minute): TimedRun => ({ day, interval: [minute * 60000, (minute + 30) * 60000], meters: null }));
  for (const middle of spans) {
    expect(runTotals([day], [middle], spans.filter(run => run !== middle)).runs).toEqual([day, day]);
  }
  const watch = runTotals([day], [spans[1], spans[2]]);
  expect(runTotals(watch.runs, watch.timedRuns, [spans[0]]).runs).toEqual([day, day]);
});

it("credits one weekly run when a wearable keeps recording after the phone stops", () => {
  const day = "2035-02-08";
  const start = Date.parse(day + "T14:00:00Z");
  const minute = 60_000;
  const input: YouInputs = {
    asOf: day, historyFrom: day, timeZone: "UTC", evidence: { profile: {} }, markers: [], sourceRevision: "synthetic",
    hasWearableData: true, hasRecentLabReport: false, workouts: { runs: [day], lifts: [], zone2: [], recent: true },
    typedWorkouts: [{ provider: "whoop", kind: "running", sourceId: "wearable-recording",
      start: new Date(start - 30_000).toISOString(), end: new Date(start + 38 * minute).toISOString(),
      movingMs: null, distance_m: null }],
  };
  const saved = commitmentFacts(input, null);
  const phone: TimedRun = { day, interval: [start, start + 30 * minute], meters: 5200 };
  const totals = runTotals(saved.runs, saved.timedRuns!, [phone]);
  expect(totals).toMatchObject({ runs: [day], runMeters: { [day]: 5200 } });
  expect(week({ ...saved, ...totals }, { idea: "runs", goal: 2, threshold: null, weeks: null }, mondayOf(day), new Set()).count).toBe(1);

  const second: TimedRun = { ...phone, interval: [start + 120 * minute, start + 150 * minute] };
  expect(runTotals(saved.runs, saved.timedRuns!, [phone, second]).runs).toEqual([day, day]);
  const nestedBriefRun: TimedRun = { ...phone, interval: [start, start + 5 * minute] };
  expect(runTotals(saved.runs, saved.timedRuns!, [nestedBriefRun]).runs).toEqual([day, day]);
});
