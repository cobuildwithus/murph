import { expect, it } from "vitest";
import type { YouInputs } from "../health-you/evidence";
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
  const pin = { ...buildPin(input, monday)!, step_stream: "garmin|wrist", step_provider: "garmin" };
  const observation = { date: monday, key: "steps", source: "garmin", series_method: "wrist",
    steps: 8132, timeSourceId: "fixture-steps", timeSummary: true };
  input.evidence.daily = [observation];
  const days = new Set(movementDays(input));
  const facts = () => vaultFacts(input, pin, clock, days);
  expect(facts().map(row => row.action)).toMatchObject([{ kind: "steps_day", day: monday, received: input.asOf }]);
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
