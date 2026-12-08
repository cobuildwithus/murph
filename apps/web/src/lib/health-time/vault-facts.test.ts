import { ambulatoryWorkout, timeWorkoutKind } from "@murphai/health-metrics/wearable-provider-catalog";
import { score } from "../health-you/engine";
import { offset } from "../health-you/engine/model";
import { classes } from "./types";
import { absoluteRun, workoutPricingAction } from "./typed-workout";
import { sourceCandidate, workoutCalendar, workoutForPin } from "./workout-source";
import { expect, it } from "vitest";
import type { YouInputs } from "../health-you/evidence";
import { cardQuote, quoteCleared } from "./owner-view";
import { earningVersions, estimateGoal, pay, replayWeek, storedPin, type OpenedRow } from "./earning-week";
import { workoutCandidates } from "./workout-admission";
import { WorkoutReservations } from "./workout-reservations";
import type { ProjectedWorkout } from "./workout-source";
import { PacedWeek } from "./paced-week";
import { buildPin, datedClearance, dailyVaultFacts } from "./vault-facts";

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
  expect(datedClearance(input).dates).toContain(monday);
  input.evidence = { ...input.evidence, profile: { ...input.evidence.profile, exercise_restriction: true } };
  expect(buildPin(input, monday)?.movement_ok).toBe(true);
  expect(datedClearance(input).dates).toEqual([]);
  input.ageHistoryFrom = monday;
  expect(buildPin(input, monday)).toBeNull();
});

it("pins a new week the same whether or not a blood result is flagged", () => {
  const input = source(), anchor = offset(monday, -1), drawn = offset(monday, -20);
  const labs = (flag?: "low") => [
    // Below a made-up printed range, where the model's curve still gives a credit, and one result beside it.
    { date: drawn, marker: "alp", value: 30, unit: "U/L", range_flag: flag },
    { date: drawn, marker: "albumin", value: 4.2, unit: "g/dL" },
  ];
  const plain = { ...input, evidence: { ...input.evidence, labs: labs() } };
  const flagged = { ...input, evidence: { ...input.evidence, labs: labs("low") } };
  // The age does read the flag: the credit is there without it and gone with it.
  expect(score(plain.evidence, anchor)!.rows.alp.years).toBeLessThan(0);
  expect(score(flagged.evidence, anchor)!.rows.alp.years).toBe(0);
  const pin = buildPin(flagged, monday)!;
  // The pin's risk inputs come from the snapshot the rule never runs on, and its reserve from habit rows alone.
  // Both results are in them, so the pin is the one r26.2 gave.
  expect(pin).toEqual(buildPin(plain, monday));
  expect(pin.gap).not.toBe(0);
  expect(pin.coverage).toBeGreaterThan(0);
});

it("prices a week already pinned from its stored pin, whichever model pinned it", () => {
  // Numbers today's scorer would not give this member: the stored pin is read, never rebuilt.
  const pin = { ...buildPin(source(), monday, ["garmin"], ["garmin"])!, lane: "steps" as const, step_provider: "garmin",
    gap: -3.25, coverage: 0.5, panel: 0.75 };
  const pinned = (modelVersion: string): OpenedRow => ({ kind: "week_pin", weekStart: monday, version: 4,
    state: { pin, catalogVersion: earningVersions.catalogVersion, modelVersion }, day: monday, sequence: 1, createdAt: clock });
  const stored = storedPin([pinned("r26.2")])!;
  expect(stored.pin).toEqual(pin);
  expect(stored).toEqual(storedPin([pinned(earningVersions.modelVersion)]));
  const steps = { id: "steps_day/" + monday, kind: "steps_day", dose: 9000, day: monday, received: monday, proof: "device",
    original: true, provider: "garmin", full_wear: true, eligible_on_day: true, complete: true, identity_resolved: true };
  const paid = (rows: OpenedRow[]) => pay(replayWeek(storedPin(rows)!.pin, rows),
    { action: steps, observedAt: clock.toISOString(), sourceId: "steps", sourceKind: "vault", revision: "fixture" }, 4)!;
  const before = paid([pinned("r26.2")]), now = paid([pinned(earningVersions.modelVersion)]);
  expect(before.standard[1]).toBeGreaterThan(0);
  expect(before).toEqual(now);
});

it("requires one settled observation on the pinned step stream", () => {
  const input = source();
  const pin = { ...buildPin(input, monday)!, lane: "steps" as const, step_wear: "full" as const, step_stream: "garmin|wrist", step_provider: "garmin" };
  const observation = { date: monday, key: "steps", source: "garmin", series_method: "wrist",
    steps: 8132, timeSourceId: "fixture-steps", timeSummary: true };
  input.evidence.daily = [observation];
  const days = new Set(datedClearance(input).dates);
  const facts = () => dailyVaultFacts(input, pin, clock, days);
  expect(facts().map(row => row.action)).toMatchObject([{ kind: "steps_day", day: monday, received: monday }]);
  expect(new PacedWeek(pin).apply(facts()[0].action).reason).toBe("wear_missing");
  input.evidence.daily = [{ ...observation, worn_min: 1400 }];
  expect(new PacedWeek(pin).apply(facts()[0].action).reason).toBe("ok");
  expect(dailyVaultFacts(input, pin, clock, new Set())).toEqual([]);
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
  expect(datedClearance(input).dates).toContain(monday);
  expect(datedClearance(input).dates).not.toContain(input.asOf);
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
  input.evidence.workouts = [{ date: day, type: "cycling", provider: "garmin", id: "ride", start: day+"T07:00:00Z", minutes: 27 }];
  const pin = buildPin(input,monday)!;
  expect(dailyVaultFacts(input,pin,later,new Set([day]))).toEqual([]);
  const days = new Set([day]);
  const [fact] = workoutCandidates(workoutCalendar(pin.zone!),[{sourceId:"ride",provider:"garmin",kind:"cycling",
    start: day+"T07:00:00Z",end: day+"T07:32:14Z",movingMs:null,distance_m:null}],days,days,later,later.toISOString());
  expect(fact.observedAt).toBe(later.toISOString());
  expect(workoutPricingAction(fact.action, 3)?.dose).toBe(32);
  expect(new PacedWeek(pin).apply(workoutPricingAction(fact.action, 3)!).reason).toBe("ok");
});

it.each(["rate_limiting_medication", "arrhythmia", "exercise_restriction"])("requires usable pulse evidence with %s", restriction => {
  const input = source();
  input.evidence.profile = { age: 41, sex: "male" };
  expect(buildPin(input,monday,["apple"])?.zones_ok).toBe(true);
  input.evidence.profile = { ...input.evidence.profile, [restriction]: true };
  expect(buildPin(input,monday,["apple"])?.zones_ok).toBe(true);
  expect(datedClearance(input).zones.filter(date => date === monday)).toEqual([]);
});

it("checks every reserved copy across midnight and remembers late aliases by ID", () => {
  const ledger = new WorkoutReservations(new Set(),[]);
  ledger.reserve("first","first",monday,[100,200]);
  expect(ledger.match("second",[115,215])).toEqual({owner:"first",day:monday});
  ledger.reserve("second","first",monday,[115,215]);
  expect(ledger.match("bridge",[85,185])).toBe("reserved");
  expect(ledger.match("second",[400,500])).toBe("reserved");
  expect(ledger.match("disjoint",[215,315])).toBeNull();
});

it("requires a pace-capable connection and prices the same dose as the chosen proof", () => {
  const pin = { ...buildPin(source(),monday)!, lane: "steps" as const, step_stream: "garmin|wrist",
    step_provider: "garmin", workout_providers: ["app_recorder","garmin"], pace_providers: ["garmin"] };
  const day = source().asOf;
  const plan = { day, kind: "running", dose: 25, distanceM: 2682.24 };
  const book = new PacedWeek(pin), pub = { zones: [day], stepCounts: [] };
  const quote = cardQuote(plan,{ pin,book },pub,clock);
  const workout: ProjectedWorkout = { kind: "running", sourceId: "summit", provider: "garmin",
    start: day+"T08:00:00Z", end: day+"T08:25:00Z", movingMs:1500000, distance_m: 2682.24 };
  const days = new Set([day]);
  const [candidate] = workoutCandidates(workoutCalendar(pin.zone!),[workout],days,days,clock,clock.toISOString());
  expect(quote?.amount).toBeGreaterThan(0);
  expect(book.apply(workoutPricingAction(candidate.action, 3)!).credit.standard[1]).toBe(quote?.amount);
  const only = { ...pin, workout_providers: ["app_recorder"], pace_providers: [] };
  const current = { pin: only, book: new PacedWeek(only) };
  expect(cardQuote(plan,current,pub,clock)).toEqual({ amount: null });
  const stepCounts = [{ day, stream: "garmin|wrist", full: true, at: clock.toISOString(), count: 4500 }];
  expect(cardQuote(plan,current,{ ...pub,stepCounts },clock)?.amount).toBeGreaterThan(0);
});

const nonAmbulatory = [...classes.keys()].filter(kind => timeWorkoutKind(kind) && !ambulatoryWorkout(kind));
it.each(nonAmbulatory)("keeps the step week's recorder and device tariffs for %s", kind => {
  const input = source();
  input.evidence.daily = Array.from({length: 35}, (_, i) => ({
    date: offset(monday, i - 35), key: "steps", source: "garmin", series_method: "wrist", steps: 6500,
  }));
  const pin = buildPin(input, monday, ["app_recorder", "garmin"], ["garmin"])!;
  const start = Date.parse(monday + "T08:00:00Z");
  for (const proof of ["recorder_summary", "device"]) {
    const evidence = { id: "session", day: monday, received: monday, kind, proof, original: true,
      provider: proof === "device" ? "garmin" : "app_recorder", complete: true, eligible_on_day: true,
      identity_resolved: true, moving_s: 1800, elapsed_s: 1800, distance_m: 7200 };
    const legacy = new PacedWeek({...pin, version: "time-3", lane: "steps"});
    const expected = legacy.apply({...evidence, minutes: 30, dose: kind === "strength_session" ? 1 : 30});
    const action = workoutPricingAction({...evidence, op: "workout", interval: [start, start + 1800000]}, 3)!;
    expect(new PacedWeek(pin).apply(action), proof).toEqual(expected);
  }
});

it.each([
  {lane: "steps", pace: ["app_recorder"], metres: 3218.688, method: "absolute"},
  {lane: "steps_zones", pace: ["app_recorder"], metres: 3218.688, method: "absolute"},
  {lane: "steps", pace: ["app_recorder"], metres: 3218.687, method: "recorded"},
  {lane: "steps", pace: ["garmin"], metres: 3218.688, method: "recorded"},
  {lane: "steps_zones", pace: undefined, metres: 3218.688, method: "recorded"},
  {lane: "sessions", pace: ["app_recorder"], metres: 3218.688, method: "session"},
] as const)("prices recorder distance $metres in $lane with $pace as $method", ({lane, pace, metres, method}) => {
  const pin = {...buildPin(source(), monday)!, lane, step_provider: "garmin", workout_providers: ["app_recorder","garmin"],
    pace_providers: pace && [...pace]};
  const start = Date.parse(monday+"T08:00:00Z");
  const receipt = pay(new PacedWeek(pin), {sourceKind: "workout", sourceId: "route", revision: "sealed-summary", observedAt: monday,
    action: {op: "workout", kind: "running", proof: "recorder_summary", provider: "app_recorder", original: true,
      id: "route", day: monday, received: monday, eligible_on_day: true, complete: true, identity_resolved: true,
      interval: [start,start+2400000], elapsed_s: 2400, moving_s: 1800, distance_m: metres}}, pace?.some(provider => provider === "app_recorder") ? 4 : 3);
  expect(receipt).toMatchObject({dose: 30, settlement: {state: {revision: "sealed-summary",
    fact: {method, mv: method === "absolute" ? [0,30] : [0,0]}}}});
  expect(receipt!.standard[1] > 0).toBe(method !== "recorded");
});

it.each(["sessions", "steps", "steps_zones", "zones", "full_day"] as const)(
  "prices the same 4.2 km run with 30 moving and 42 elapsed minutes on each %s pin", lane => {
    const providers = ["app_recorder", "garmin", "apple", "whoop", "fitbit"] as const;
    const start = Date.parse(monday+"T08:00:00Z"), end = start + 42 * 60000;
    const days = new Set([monday]);
    for (const pace of [undefined, ["garmin", "apple"], [...providers]]) {
      const expanded = pace?.includes("app_recorder") === true;
      const pin = {...buildPin(source(), monday)!, lane, zones_ok: true, step_provider: "garmin",
        workout_providers: [...providers], pace_providers: pace};
      for (const provider of providers) {
        const recorder = provider === "app_recorder";
        const hardware = provider === "garmin" || provider === "apple";
        const receipt = pay(new PacedWeek(pin), recorder ? {
          sourceKind: "workout", sourceId: provider, revision: "route", observedAt: monday,
          action: {op: "workout", kind: "running", proof: "recorder_summary", provider, original: true,
            id: provider, day: monday, received: monday, eligible_on_day: true, complete: true, identity_resolved: true,
            interval: [start, end], elapsed_s: 2520, moving_s: 1800, distance_m: 4200},
        } : workoutForPin(sourceCandidate({
          provider, sourceId: provider, kind: "running", start: new Date(start).toISOString(),
          end: new Date(end).toISOString(), movingMs: 1800000, distance_m: 4200,
        }, () => monday, days, days, clock.toISOString())!, pin), expanded ? 4 : 3);
        const sessions = lane === "sessions" && (expanded || hardware || recorder);
        const steps = lane === "steps" || lane === "steps_zones";
        const earnsPace = steps && (expanded || hardware && (pace !== undefined || lane === "steps_zones"));
        expect(receipt, provider).toMatchObject({
          dose: expanded || recorder ? 30 : 42,
          settlement: {state: {fact: {method: sessions ? "session" : earnsPace ? "absolute" : "recorded"}}},
        });
        expect(receipt?.standard[1], provider).toBe(sessions ? (hardware && !expanded ? 3491 : 2493) : earnsPace ? 8278 : 0);
      }
    }
  },
);

it.each(["garmin", "whoop", "fitbit"] as const)("keeps elapsed pricing for a %s run below the moving session floor", provider => {
  const pin = {...buildPin(source(), monday, [provider], [provider])!, lane: "sessions" as const};
  const days = new Set([monday]);
  const run = sourceCandidate({provider, sourceId: "short-run", kind: "running", start: monday+"T08:00:00Z",
    end: monday+"T08:01:00Z", movingMs: 10000, distance_m: 30}, () => monday, days, days, clock.toISOString())!;
  const candidate = workoutForPin(run, pin);
  const previous = pay(new PacedWeek(pin), candidate, 3);
  expect(previous).toMatchObject({dose: 1});
  expect(pay(new PacedWeek(pin), candidate, 4)).toEqual(previous);
});

it("switches from elapsed to moving minutes at the exact session floor", () => {
  const days = new Set([monday]);
  const candidate = sourceCandidate({provider: "garmin", sourceId: "paused-run", kind: "running",
    start: monday+"T08:00:00Z", end: monday+"T08:02:00Z", movingMs: 59999, distance_m: 180},
  () => monday, days, days, clock.toISOString())!;
  expect(workoutPricingAction(candidate.action, 4)?.dose).toBe(2);
  expect(workoutPricingAction({...candidate.action, movingMs: 60000}, 4)?.dose).toBe(1);
});

it("keeps the combined cap when a step week pays steps and typed pace", () => {
  const pin = {...buildPin(source(), monday, ["garmin"], ["garmin"])!, lane: "steps" as const, step_provider: "garmin"};
  const week = new PacedWeek(pin), combined = new PacedWeek({...pin, lane: "steps_zones"});
  for (let i = 0; i < 7; i++) {
    const day = offset(monday, i);
    const steps = {id: day, day, kind: "steps_day", dose: 60000, received: day, proof: "device", provider: "garmin",
      eligible_on_day: true, original: true, full_wear: true, complete: true, identity_resolved: true};
    const start = Date.parse(day + "T06:00:00Z");
    const run = workoutPricingAction({...steps, id: "run-" + day, kind: "running", op: "workout",
      interval: [start, start + 1800000], movingMs: 1800000, distance_m: 4500}, 3)!;
    for (const action of [steps, run]) {
      const receipt = week.apply(action);
      expect(receipt).toEqual(combined.apply(action));
      if (i === 0) expect(receipt.credit.standard[1]).toBeGreaterThan(0);
    }
  }
});

it("prices a fractional-second run on its cleared Tuesday after a Monday restriction", () => {
  const input = source(), tuesday = input.asOf;
  input.timeRestrictions = [{ kind:"movement",from:monday,until:tuesday },{ kind:"pulse",from:monday,until:tuesday }];
  input.timeRestrictionFrom = monday;
  const dates = datedClearance(input).dates, zones = datedClearance(input).zones;
  const pin = {...buildPin(input,monday,["garmin"],["garmin"])!,lane:"steps" as const,step_provider:"garmin"};
  const publication = { dates, legacyDates:datedClearance(input).legacyDates };
  expect(quoteCleared(pin,publication,tuesday)).toBe(true);
  expect(quoteCleared({...pin,version:"time-3"},publication,tuesday)).toBe(false);
  const run: ProjectedWorkout = {kind:"running",provider:"garmin",sourceId:"track",
    start:tuesday+"T06:00:00.100Z",end:tuesday+"T06:25:00.600Z",movingMs:1500500,distance_m:4000};
  const [candidate] = workoutCandidates(workoutCalendar(pin.zone!),[run],new Set(dates),new Set(zones),clock,clock.toISOString());
  const receipt = new PacedWeek(pin).apply(workoutPricingAction(candidate.action, 3)!);
  expect(receipt.credit.standard[1]).toBeGreaterThan(0);
  expect(candidate.action).toMatchObject({interval:[Date.parse(run.start),Date.parse(run.end)]});
});

it("prices the exact moderate floor and rejects a sub-vigorous pace", () => {
  const plan = {kind:"running",day:monday,dose:25,moving_s:1500};
  expect(absoluteRun({...plan,distance_m:1743.456})?.mod).toBe(25);
  expect(absoluteRun({...plan,distance_m:2682.239})?.vig).toBe(0);
});

it("aliases an exact 80 percent overlap in epoch milliseconds", () => {
  const ledger = new WorkoutReservations();
  const start = Date.parse(monday+"T07:00:00.001Z");
  ledger.reserve("ridge","ridge",monday,[start,start+1800005]);
  expect(ledger.alias("trail",[start+360001,start+2160006])).toMatchObject({occurrenceId:"ridge",copyId:"trail"});
});

it("prices authenticated 36m12s zone coverage on a 36-minute tariff", () => {
  const pin = {...buildPin(source(),monday,["whoop"])!,lane:"zones" as const};
  const day = source().asOf, days = new Set([day]);
  const ride: ProjectedWorkout = {sourceId:"hill",kind:"cycling",provider:"whoop",start:day+"T06:00:00Z",
    end:day+"T06:36:12Z",zoneMs:[0,0,0,0,0,2172000],movingMs:null,distance_m:null};
  const [candidate] = workoutCandidates(workoutCalendar("UTC"),[ride],days,days,clock,clock.toISOString());
  const priced = workoutPricingAction(candidate.action, 3)!;
  expect(priced.dose).toBe(36);
  expect(new PacedWeek(pin).apply({...priced,standard:true}).credit.standard[1]).toBeGreaterThan(0);
  expect(new PacedWeek(pin).apply({...priced,standard:true,bins:[0,0,0,0,0,36.21]}).reason).toBe("zones_missing");
});

it("assigns travel gaps and overlaps at the later pin's local midnight", () => {
  const next = "2031-03-10";
  for (const [earlier,later,cutoff] of [
    ["America/New_York","America/Los_Angeles","07:00:00"],
    ["America/Los_Angeles","America/New_York","04:00:00"],
  ]) {
    const day = workoutCalendar(later,new Map([[monday,earlier],[next,later]]));
    const boundary = Date.parse(next+"T"+cutoff+"Z");
    expect(day(boundary-1)).toBe("2031-03-09");
    expect(day(boundary)).toBe(next);
  }
});
