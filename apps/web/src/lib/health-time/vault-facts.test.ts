import { expect, it } from "vitest";
import type { YouInputs } from "../health-you/evidence";
import { cardQuote } from "./owner-view";
import { estimateGoal } from "./earning-week";
import { groupedWorkouts } from "./workout-groups";
import { stageWorkouts, type StagedWorkout } from "./workout-source";
import { PacedWeek } from "./paced-week";
import { buildPin, movementDays, vaultFacts, zoneDays } from "./vault-facts";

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
  input.timeRestrictions = [{ kind: "movement", from: input.asOf }];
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
  input.evidence.workouts = [{ date: day, type: "cycling", provider: "garmin", minutes: 27 }];
  const pin = buildPin(input,monday)!;
  const [fact] = vaultFacts(input,pin,later,new Set([day]));
  expect(fact.observedAt).toBe(later.toISOString());
  expect(new PacedWeek(pin).apply(fact.action).reason).toBe("ok");
});

it.each(["rate_limiting_medication", "arrhythmia", "exercise_restriction"])("requires usable pulse evidence with %s", restriction => {
  const input = source();
  input.evidence.profile = { age: 41, sex: "male" };
  expect(buildPin(input,monday,["apple"])?.zones_ok).toBe(true);
  input.evidence.profile = { ...input.evidence.profile, [restriction]: true };
  expect(buildPin(input,monday,["apple"])?.zones_ok).toBe(false);
  expect(zoneDays(input,[monday])).toEqual([]);
});

it("reserves the union across a Monday boundary, and requires independent evidence for a native alias", () => {
  const pin = { ...buildPin(source(),monday)!, step_provider: "garmin", lane: "steps_zones" as const, workout_providers: ["whoop","garmin"] };
  const start = Date.parse("2031-03-09T23:58:00Z");
  const dates = new Set(["2031-03-09","2031-03-10"]);
  function copy(id: string, minutes: number): StagedWorkout {
    return { kind: "running", provider: "whoop", sourceId: id, instrument: null, moving_s: 1800, distance_m: 3900,
      start: new Date(start+minutes*60000).toISOString(), end: new Date(start+(minutes+30)*60000).toISOString(),
      observedAt: "2031-03-10T01:00:00.000Z" };
  }
  const original = copy("sensor",0);
  const alias = { ...copy("native",3), native: true as const, corroborationRequired: true as const, moving_s: null };
  const clock = new Date("2031-03-13T12:00:00Z");
  const groups = (copies: StagedWorkout[]) => groupedWorkouts(pin,copies,[],dates,dates,clock);
  expect(groups([alias])).toEqual([]);
  const [joined] = groups([alias,original]);
  expect(joined.interval).toEqual([start/1000,(start+33*60000)/1000]);
  expect(joined.candidate.action.day).toBe("2031-03-09");
  expect(joined.ready).toBe(true);
  expect(groups([copy("first",0),copy("middle",5),copy("last",10)])).toEqual([]);
  const book = new PacedWeek(pin);
  expect(book.apply(joined.candidate.action).reason).toBe("ok");
  expect(book.apply({ ...joined.candidate.action,id: "retry" }).reason).toBe("unresolved_interval");
  const revised = { ...original, distance_m: 6000, instrument: "corrected" };
  expect(stageWorkouts([revised],[original],clock.toISOString(),"UTC")).toEqual([original]);
});

it("requires a pace-capable connection and prices the same dose as the chosen proof", () => {
  const pin = { ...buildPin(source(),monday)!, lane: "steps_zones" as const, step_stream: "garmin|wrist",
    step_provider: "garmin", workout_providers: ["app_recorder","garmin"], pace_providers: ["garmin"] };
  const day = source().asOf;
  const plan = { day, kind: "running", dose: 30, distanceM: 4200 };
  const book = new PacedWeek(pin), pub = { zones: [day], stepCounts: [] };
  const quote = cardQuote(plan,{ pin,book },pub,clock);
  const w: StagedWorkout = { kind: "running", sourceId: "summit", provider: "garmin", instrument: null,
    start: day+"T08:00:00Z", end: day+"T08:30:00Z", moving_s: 1800, distance_m: 4200, observedAt: clock.toISOString() };
  const days = new Set([day]);
  const [group] = groupedWorkouts(pin,[w],[],days,days,clock);
  expect(quote?.amount).toBeGreaterThan(0);
  expect(book.apply(group.candidate.action).credit.standard[1]).toBe(quote?.amount);
  const only = { ...pin, workout_providers: ["app_recorder"], pace_providers: [] };
  const current = { pin: only, book: new PacedWeek(only) };
  expect(cardQuote(plan,current,pub,clock)).toEqual({ amount: null });
  const stepCounts = [{ day, stream: "garmin|wrist", full: true, at: clock.toISOString(), count: 4500 }];
  expect(cardQuote(plan,current,{ ...pub,stepCounts },clock)?.amount).toBeGreaterThan(0);
});

it("quarantines conflicting ride and run classifications across midnight and reserves a paid ride", () => {
  const pin = { ...buildPin(source(),monday)!, lane: "sessions" as const, workout_providers: ["app_recorder"] };
  const start = Date.parse("2031-03-09T23:58:00Z") / 1000, day = "2031-03-09";
  const dates = new Set([day,"2031-03-10"]), later = new Date("2031-03-11T07:00:00Z");
  const ride = { sourceId: "ride-a", sourceKind: "recorder" as const, observedAt: "2031-03-10T05:00:00Z", revision: "a",
    action: { kind: "cycling", day, received: "2031-03-10", id: "ride", provider: "app_recorder", proof: "recorder_summary",
      eligible_on_day: true, original: true, complete: true, identity_resolved: true, dose: 30, elapsed_s: 1800,
      distance_m: 7000, start_s: start, end_s: start+1800 } };
  const run: StagedWorkout = { kind: "running", provider: "garmin", sourceId: "other-track", instrument: null, moving_s: 1800, distance_m: 3800,
    start: "2031-03-10T00:01:00Z", end: "2031-03-10T00:31:00Z", observedAt: "2031-03-10T02:00:00Z" };
  expect(groupedWorkouts(pin,[run],[ride],dates,dates,later)).toEqual([]);
  const [only] = groupedWorkouts(pin,[],[ride],dates,dates,later);
  expect(only.interval).toEqual([start,start+1800]);
  const book = new PacedWeek(pin);
  expect(book.apply(only.candidate.action, fact => {
    expect(fact.copy_ids).toEqual(only.copyIds);
    expect(fact.interval).toEqual(only.interval);
    return null;
  }).reason).toBe("ok");
  expect(stageWorkouts([], [{ ...run, observedAt: run.observedAt }], "2031-03-14T03:00:00Z","UTC")).toEqual([]);
});
