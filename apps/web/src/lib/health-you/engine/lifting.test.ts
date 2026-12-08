import { expect, it } from "vitest";
import { fromRaw, snapshot, targetHeadline } from "./index";
import { adapt } from "./feeds";
import { isStrengthSession } from "@murphai/contracts";
import { model, offset, publishedLogEffect, type Contribution, type Observation } from "./model";

const at = "2033-08-21";
const member = { age: 58, sex: "female", joined: offset(at, -90) };
const answer = { date: offset(at, -10), form: "murph-habits-v1", topic: "lifting_frequency", answer: "Never" };
const game = Array.from({ length: 42 }, (_, i) => ({
  date: offset(at, -i), type: "strength_training", verified_by: "wearable", done: i % 7 < 2,
}));
function factorsAt(history: Observation, date: string): Record<string, Pick<Contribution, "years" | "value" | "lifting_category" | "quality" | "unit">> {
  return fromRaw(member, date, history).factors;
}

function row(history: Observation, date = at) {
  return factorsAt(history, date).lifting;
}

it("keeps late game evidence out of an earlier weekly snapshot", () => {
  const history = { checkins: [answer], habits: game.map(r => ({ ...r, received_at: at })) };
  expect(row(history, offset(at, -7))?.lifting_category).toBe("never");
  expect(row(history)).toMatchObject({ value: 2, unit: "verified days/week", lifting_category: "1–2/week" });
});

it("requires 28 explicit negatives through the snapshot and scales partial positive confidence", () => {
  const negatives = game.map(r => ({ ...r, done: false }));
  expect(row({ habits: negatives })).toMatchObject({ years: 0, value: 0, lifting_category: "never" });
  expect(row({ habits: negatives.slice(1) })).toBeUndefined();
  const partial = game.filter((_, i) => i % 7 !== 4);
  expect(row({ habits: partial })).toMatchObject({ value: 2, quality: model.catalog.lifting.shrinkage * (24 / 28) });
});

it.each([2, 3])("keeps the stronger weekly report with partial proof of %i lifts per week", frequency => {
  const checkins = [{ ...answer, answer: "Once or twice a week" }];
  const full = game.map((r, i) => ({ ...r, done: i % 7 < frequency }));
  const partial = full.filter((_, i) => i % 7 !== 4);
  const internal = (history: Observation) => snapshot(adapt(member, history), at, member.age, "2").lifting;
  const report = internal({ checkins });
  const verified = internal({ habits: full });
  const incomplete = internal({ habits: partial });
  expect(verified).toMatchObject({ confidence: 1, unit: "verified days/week",
    lifting_category: frequency === 2 ? "1–2/week" : "3+/week", source: model.catalog.lifting.source });
  expect(incomplete.confidence).toBe(24 / 28);
  expect(incomplete.years).toBeGreaterThan(report.years);
  expect(report.unit).toBe(model.catalog.lifting.unit);
  expect(report.confidence).toBeUndefined();
  expect(internal({ checkins, habits: partial })).toEqual(report);
  expect(internal({ checkins, habits: full })).toEqual(verified);
  expect(row({ checkins, habits: partial })).toEqual(row({ checkins }));
  expect(row({ checkins, habits: full })).toEqual(row({ habits: full }));
});

it.each(["invalid", "retracted", "partial", "refusal"])("falls back from a %s quiz response to the dated direct category", status => {
  const invalid = status === "refusal" ? { ...answer, answer: null } : { ...answer, [status]: true };
  expect(row({ checkins: [{ date: offset(at, -90), method_verified: true, lifting: "under monthly" }, invalid] }))
    .toMatchObject({ lifting_category: "under monthly" });
  expect(row({ checkins: [{ date: offset(at, -91), method_verified: true, lifting: "under monthly" }, invalid] })).toBeUndefined();
});

it.each([" STRENGTH ", "strength-training", "resistance_training", "Weight-Training", "weightlifting"])(
  "prevents %s sessions with measured HR zones from also receiving aerobic credit", type => {
    expect(isStrengthSession(type)).toBe(true);
    const workouts = game.map(r => ({
      date: r.date, type, minutes: 32, provider: "whoop", zone_min: [0, 0, 0, 16, 16, 0],
      zone_lower_hrr: [0, .2, .4, .5, .65, .85], id: r.date,
    }));
    const factors = factorsAt({ workouts }, at);
    expect(factors.lifting?.lifting_category).toBe("3+/week");
    expect(factors.zone_intensity).toBeUndefined();
    const aerobic = factorsAt({ workouts: workouts.map(r => ({ ...r, type: "cycling" })) }, at);
    expect(aerobic.zone_intensity).toBeDefined();
  },
);

it("uses the published reference and eligible peer bands for the standalone contrast", () => {
  const field = model.catalog.lifting;
  expect(publishedLogEffect(field, "never", 80, "male")).toBe(0);
  const ratios = [1, 0.9878425869977033, 0.9245927978167109, 0.86, 0.86];
  expect(field.curve.rows.map(row => row.ratio)).toEqual(ratios);
  for (const [i, rung] of field.curve.rows.entries())
    expect(publishedLogEffect(field, rung.value, 59, "female")).toBe(0.52 * Math.log(ratios[i]));
  expect(publishedLogEffect(field, "3+/week", 81, "female")).toBeNull();
  for (const type of ["strength training", "weights", "resistance workout", "gym", "weightlifting class"])
    expect(isStrengthSession(type)).toBe(false);
});

it("keeps credit earned before a four-week gap when lifting restarts", () => {
  const session = (lag: number) => ({ date: offset(at, -lag), id: `set-${lag}`, type: "strength", minutes: 40 });
  // A session every other day until 30 days ago, then nothing.
  const before = Array.from({ length: 14 }, (_, i) => session(30 + 2 * i));
  const stopped = row({ workouts: before });
  expect(stopped).toMatchObject({ unit: "days/week", value: 2.75, lifting_category: "1–2/week" });
  expect(row({ workouts: [...before, session(0)] })).toEqual(stopped);
  expect(row({ workouts: [...before, session(2), session(0)] })).toEqual(stopped);
  // Once the gap's end is itself 27 days back, nothing before it is in reach.
  expect(row({ workouts: [...before.map((s, i) => session(58 + 2 * i)), session(27)] })).toBeUndefined();
});

it("prices a kept dose of lifting or zone minutes with no row yet only when asked to fill it", () => {
  const data = adapt(member, {});
  const lifts = (value: number, fill?: boolean) =>
    targetHeadline(data, at, member.age, "2", { key: "lifting", value, unit: "verified days/week", fill });
  expect(lifts(1)).toBeNull();
  expect(lifts(1, true)!.rows.lifting).toMatchObject({ value: 1, unit: "verified days/week" });
  expect(lifts(1, true)!.value).toBeLessThan(lifts(0, true)!.value);
  const zones = (value: number, fill?: boolean) =>
    targetHeadline(data, at, member.age, "2", { key: "zone_intensity", value, unit: "recorded moderate-equivalent min/day", fill });
  expect(zones(60 / 7)).toBeNull();
  expect(zones(60 / 7, true)!.value).toBeLessThan(zones(0, true)!.value);
});
