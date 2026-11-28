import { describe, expect, it } from "vitest";
import { offset, type MemberEvidence, type Sex } from "./model";
import { workoutFactors } from "./workouts";

const at = "2026-03-30";

function history(prior: number, settled: number) {
  const workouts = Array.from({ length: 24 }, (_, week) => ({
    id: `week-${week}`,
    date: offset(at, -7 * week),
    source: "garmin",
    type: "cycling",
    minutes: week < 10 ? settled : prior,
  }));
  return { profile: {}, workouts };
}

function factor(member: MemberEvidence, asOf = at, age = 54, sex: Sex = "1") {
  return workoutFactors(member, asOf, age, sex, {}, 1).aerobic;
}

describe("weekly pace after a repeated aerobic schedule", () => {
  it.each([[20, 54], [54, 20]])("keeps the age level adapting after %i to %i minutes", (old, current) => {
    const member = history(old, current);
    for (const sex of ["1", "2"] as const) {
      for (const age of [24, 77]) {
        const now = factor(member, at, age, sex);
        const prior = factor(member, offset(at, -7), age, sex);
        expect(now.session_pace).toBe(0);
        expect(now.level).not.toBe(prior.level);
        expect(Math.sign(now.level! - prior.level!)).toBe(Math.sign(old - current));
      }
    }
  });

  it("preserves the ordinary rate when duration, frequency or recording dates change", () => {
    const member = history(20, 54);
    const [last, ...remaining] = member.workouts;
    for (const workouts of [
      [{ ...last, minutes: 72 }, ...remaining],
      [{ ...last, date: offset(at, -1) }, ...remaining],
      [{ ...last, id: "another", date: offset(at, -2) }, ...member.workouts],
      remaining,
    ]) {
      const now = factor({ ...member, workouts });
      expect(now).toBeDefined();
      expect(now.session_pace).toBeUndefined();
    }
  });

  it("continues to withhold stale and restricted workout evidence", () => {
    const member = history(20, 54);
    expect(factor(member, offset(at, 8))).toBeUndefined();
    expect(factor({ ...member, profile: { exercise_restriction: true } })).toBeUndefined();
  });

  it("leaves other session families on their existing weekly calculation", () => {
    const member = history(20, 54);
    const workouts = member.workouts.map(row => ({ ...row, type: "strength" }));
    const rows = workoutFactors({ ...member, workouts }, at, 54, "1", {}, 1);
    expect(rows.lifting).toBeDefined();
    expect(rows.lifting.session_pace).toBeUndefined();
  });
});
