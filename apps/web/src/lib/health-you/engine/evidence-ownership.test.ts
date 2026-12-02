import { describe, expect, it } from "vitest";
import { fromRaw, score } from "./index";
import { adapt } from "./feeds";
import { offset, type Observation } from "./model";

const at = "2031-06-26";
const profile = { age: 58, sex: "female" };
const sleepiness = {
  date: at,
  topic: "daytime_sleepiness",
  form: "murph-habits-v1",
  answer: "Often or almost always",
};
const study = {
  date: at,
  key: "ahi",
  source: "clinical_report",
  protocol: "diagnostic_psg_4pct",
  unit: "events/hour",
  baseline_untreated: true,
  currently_untreated: true,
};

describe("study and questionnaire ownership", () => {
  it("limits the racquet sport credit displaced by under-monthly lifting to the lifting credit", () => {
    const sport = { date: at, form: "murph-habits-v1", topic: "racquet_sport", answer: "Yes" };
    const read = (lifting: string) => score(adapt({ profile, checkins: [sport, { date: at, lifting, method_verified: true }] }), at)!;
    const never = read("never"), monthly = read("under monthly");
    const credit = -monthly.rows.lifting.years;
    expect(credit).toBeGreaterThan(0);
    expect(never.rows.racquet_sport.years).toBeLessThan(-credit);
    expect(monthly.rows.racquet_sport.years).toBeCloseTo(never.rows.racquet_sport.years + credit, 12);
    expect(monthly.unrounded).toBeCloseTo(never.unrounded, 12);
    expect(monthly.value).toBe(never.value);
  });

  it.each([3, 37])("gives the eligible sleep study priority at AHI %i", (value) => {
    const extensions = [{ ...study, value }];
    const withoutQuestion = fromRaw({ profile, extensions }, at);
    const combined = fromRaw({ profile, extensions, checkins: [sleepiness] }, at);
    expect(combined.coverage).toContain("ahi");
    expect(combined.coverage).not.toContain("daytime_sleepiness");
    expect(combined.contributions_tenths).toEqual(withoutQuestion.contributions_tenths);
    expect(combined.biological_age).toBe(withoutQuestion.biological_age);
  });

  it.each([{ value: 12 }, { value: 37, currently_untreated: false }, { value: 37, reported_at: offset(at, 1) }])(
    "retains the sleep answer when the study is ineligible or unavailable",
    (attributes) => {
      const member = { profile, checkins: [sleepiness] };
      const combined = fromRaw({ ...member, extensions: [{ ...study, ...attributes }] }, at);
      expect(combined.coverage).toContain("daytime_sleepiness");
      expect(combined.coverage).not.toContain("ahi");
      expect(combined.contributions_tenths).toEqual(fromRaw(member, at).contributions_tenths);
    },
  );
});

const series = Array.from({ length: 22 }, (_, i) => ({
  date: offset(at, -2 * i),
  source: "cycling-watch",
  type: "cycling",
  minutes: 85,
  id: "ride-" + i,
}));

function scoredWorkouts(workouts: Observation[]) {
  const result = fromRaw({ profile, workouts }, at);
  return {
    age: result.biological_age,
    parts: result.contributions_tenths,
    coverage: result.coverage,
    weekly: result.days_aged,
    risk: result.research_risk,
  };
}

describe("workout revision ownership", () => {
  it("uses a visible duration correction in both estimates", () => {
    const shorter = series.map((row) => ({ ...row, revision: 1, minutes: 15 }));
    const old = scoredWorkouts(series);
    const expected = scoredWorkouts(shorter);
    expect(old.age).not.toEqual(expected.age);
    expect(old.risk).not.toEqual(expected.risk);
    expect(scoredWorkouts([...shorter, ...series])).toEqual(expected);
  });

  it.each([{ revision: 1, retracted: true }, { revision: 0, type: "strength" }])(
    "drops a withdrawn series or conflicting equal revisions",
    (attributes) => {
      const replacements = series.map((row) => ({ ...row, ...attributes }));
      expect(scoredWorkouts([...series, ...replacements])).toEqual(scoredWorkouts([]));
    },
  );

  it("preserves the prior series until release and keeps a second provider's workout", () => {
    const other = series.map((row) => ({ ...row, source: "strength-watch", type: "strength" }));
    const future = series.map((row) => ({ ...row, revision: 1, retracted: true, received_at: offset(at, 1) }));
    const beforeRelease = scoredWorkouts([...other, ...series, ...future]);
    expect(beforeRelease.coverage).toEqual(expect.arrayContaining(["aerobic", "lifting"]));
    expect(beforeRelease).toEqual(scoredWorkouts([...series, ...other]));
  });
});
