import { expect, it } from "vitest";
import type { YouInputs } from "../health-you/evidence";
import { estimateGoal } from "./earning-week";
import { PacedWeek } from "./paced-week";
import { buildPin, movementDays, vaultFacts } from "./vault-facts";

const monday = "2031-03-03";
const clock = new Date("2031-03-04T13:00:00Z");
function source(): YouInputs {
  return {
    asOf: "2031-03-04", timeZone: "UTC", timeObservedAt: clock.toISOString(), sourceRevision: "fixture-revision",
    historyFrom: "2031-02-01", hasWearableData: true, hasRecentLabReport: false, markers: [],
    evidence: { profile: { age: 41, sex: "male", wheelchair: false, adapted_mobility: false,
      exercise_restriction: false, pem: false } },
  };
}

it("honors dated restrictions and a reconstructible anchor", () => {
  const input = source();
  expect(buildPin(input, monday)?.movement_ok).toBe(true);
  input.evidence = { ...input.evidence, profile: { ...input.evidence.profile, pem: undefined } };
  expect(buildPin(input, monday)?.movement_ok).toBe(true);
  expect(movementDays(input)).toContain(monday);
  input.evidence = { ...input.evidence, profile: { ...input.evidence.profile, exercise_restriction: true } };
  expect(buildPin(input, monday)?.movement_ok).toBe(false);
  expect(movementDays(input)).toEqual([]);
  input.ageHistoryFrom = monday;
  expect(buildPin(input, monday)).toBeNull();
});

it("requires one settled observation on the pinned step stream", () => {
  const input = source();
  const pin = { ...buildPin(input, monday)!, lane: "steps" as const, step_wear: "full" as const, step_stream: "garmin|wrist", step_provider: "garmin" };
  const observation = { date: monday, key: "steps", source: "garmin", series_method: "wrist",
    steps: 8132, timeSourceId: "fixture-steps", timeSummary: true };
  input.evidence.daily = [observation];
  const days = new Set(movementDays(input));
  const facts = () => vaultFacts(input, pin, clock, days);
  expect(facts().map(row => row.action)).toMatchObject([{ kind: "steps_day", day: monday, received: monday }]);
  expect(new PacedWeek(pin).apply(facts()[0].action).reason).toBe("wear_missing");
  input.evidence.daily = [{ ...observation, worn_min: 1400 }];
  expect(new PacedWeek(pin).apply(facts()[0].action).reason).toBe("ok");
  expect(vaultFacts(input, pin, clock, new Set())).toEqual([]);
  for (const change of [{ partial: true }, { off_body: true }, { series_method: "phone" },
    { timeSummary: false }, { date: input.asOf }]) {
    input.evidence.daily = [{ ...observation, ...change }];
    expect(facts()).toEqual([]);
  }
  input.evidence.daily = [observation, { ...observation, steps: 8193 }];
  expect(facts()).toEqual([]);
});

it("applies a confirmed restriction starting on its source date", () => {
  const input = source();
  input.timeRestrictionFrom = input.asOf;
  expect(buildPin(input,monday)?.movement_ok).toBe(true);
  expect(movementDays(input)).toContain(monday);
  expect(movementDays(input)).not.toContain(input.asOf);
});

it("prices only the threshold and remaining distinct dates in the offer", () => {
  const pin = { ...buildPin(source(),monday)!, lane: "steps" as const, step_provider: "garmin" };
  expect(estimateGoal(pin,[],"steps_day",6900,5,"2031-03-09")).toBeNull();
  const amount = estimateGoal(pin,[],"steps_day",6900,1,"2031-03-09");
  const book = new PacedWeek(pin);
  expect(amount).toBe(book.estimate({ kind: "steps_day", dose: 6900, day: "2031-03-09", eligible_on_day: true })?.standard[1]);
  expect(amount).toBeGreaterThan(0);
});

it("admits a Sunday vault measurement carried by Wednesday's winning publication before sealing", () => {
  const day = "2031-03-09", later = new Date("2031-03-12T13:00:00Z");
  const input = { ...source(), asOf: "2031-03-12", timeObservedAt: later.toISOString() };
  input.evidence.workouts = [{ date: day, type: "run", provider: "garmin", minutes: 27 }];
  const pin = buildPin(input,monday)!;
  const [fact] = vaultFacts(input,pin,later,new Set([day]));
  expect(fact.observedAt).toBe(later.toISOString());
  expect(new PacedWeek(pin).apply(fact.action).reason).toBe("ok");
});
