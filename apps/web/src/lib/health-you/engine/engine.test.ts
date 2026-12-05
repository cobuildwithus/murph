import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fromRaw, score } from "./index";
import { offset, curveAt, isObject, model, refs, type Observation } from "./model";

const cases: { case: string; member: Observation; history: Observation; as_of: string; expected: unknown }[] =
  JSON.parse(
    readFileSync(new URL("../../../../test/fixtures/health-you/reference.json", import.meta.url), "utf8"),
  );

// Displayed ages, intervals, days, ranks, integer allocations and the evidence ledger are exact.
// Match the reference checker's tolerance for its existing floating-point fields.
function tolerance(path: string, expected: number) {
  if (/\.(years|probability|quality|value|target)$/.test(path)) return 1e-10;
  if (
    /\.(current_years|landmark_years|projected_years)$/.test(path) ||
    /\.projection\.(historical_panel_risk|five_year_risk_fit_ci95|midlife_age_fit_ci95)\./.test(path) ||
    /\.projection\.(current_age|projected_age|midlife_equivalent_age)$/.test(path)
  ) {
    return 16 * Number.EPSILON * Math.max(1, Math.abs(expected));
  }
  return 0;
}
function compare(actual: unknown, expected: unknown, path: string) {
  const epsilon = typeof expected === "number" && !Number.isInteger(expected) ? tolerance(path, expected) : 0;
  if (epsilon && typeof expected === "number") {
    expect(typeof actual, path).toBe("number");
    expect(Math.abs(Number(actual) - expected), path).toBeLessThanOrEqual(epsilon);
  } else if (Array.isArray(expected) && Array.isArray(actual)) {
    expect(actual.length, path).toBe(expected.length);
    expected.forEach((x, i) => compare(actual[i], x, path + "." + i));
  } else if (isObject(expected) && isObject(actual)) {
    expect(Object.keys(actual).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [k, v] of Object.entries(expected)) compare(actual[k], v, path + "." + k);
  } else expect(actual, path).toEqual(expected);
}
describe("research scorer parity", () => {
  it("requires a past quit at the time of the disclosure and within the person's lifetime", () => {
    const profile = { sex: "male", birth_date: "1958-04-07" };
    const former = { date: "2030-03-01", smoking: "former" };
    const read = (at: string, extra: Observation[] = []) =>
      fromRaw({ profile, checkins: [former, ...extra] }, at);
    const planned = { date: "2030-03-04", quit_date: "2030-03-10" };
    expect(read("2030-03-18", [planned])).toEqual(read("2030-03-18"));
    const confirmed = { date: "2030-03-16", quit_date: planned.quit_date };
    expect(read("2030-03-25", [planned, confirmed])).toEqual(read("2030-03-25", [confirmed]));
    expect(read("2030-03-25", [confirmed]).biological_age).not.toBe(read("2030-03-25").biological_age);
    const impossible = { date: "2030-03-10", quit_date: "1958-04-06" };
    expect(read("2030-03-25", [impossible])).toEqual(read("2030-03-25"));
  });

  it.each(["current", "never"])("uses the interval when the earlier %s status was effective", (previous) => {
    const at = "2030-04-23", profile = { age: 70, sex: "female" };
    const prior = { date: "2030-02-12", smoking: previous };
    const former = { date: "2030-03-22", smoking: "former" };
    const quit = { date: "2030-03-24", quit_date: "2025-09-01" };
    const read = (checkins: Observation[]) => fromRaw({ profile, checkins }, at);
    expect(read([prior, former, quit])).toEqual(read([prior, former]));
    const corrected = { ...prior, superseded_on: prior.date };
    expect(read([corrected, former, quit])).toEqual(read([former, quit]));
  });

  it("preserves the unrounded released onset contribution", () => {
    const row = cases.find(r => r.case === "calendar-apple-62")!;
    expect(fromRaw(row.member, row.as_of, row.history).factors).toMatchObject({
      onset_sd: { current_years: -0.7384679200004958 },
    });
  });

  it("contains the entire synthetic release", () => expect(new Set(cases.map((r) => r.case)).size).toBe(2444));
  for (const row of cases)
    it(row.case, () => {
      compare(fromRaw(row.member, row.as_of, row.history), row.expected, row.case);
    });
  it.each([
    ["oral_rating", 4, 3],
    ["edentulous", 1, 9],
    ["chair", 3, 10],
    ["hospital", 1, 9],
    ["k6", 13, 10],
    ["delayed", 1, 10],
    ["vision", 1, 7],
    ["cac", 258, 8],
  ] as const)(
    "matches the reference for the %s instrument and rejects an unmatched protocol",
    (key, value, tenths) => {
      const at = "2032-07-14";
      const { protocol, unit } = model.coverage.factors[key];
      const observation = {
        key,
        value,
        protocol,
        unit,
        date: at,
        source: "clinical_report",
        asymptomatic: true,
        known_cvd: false,
        items_completed: key === "k6" ? 6 : 3,
      };
      const profile = { age: 66, sex: "female" };
      expect(score({ profile, extensions: [observation] }, at)?.parts[key]).toBe(tenths);
      expect(
        score({ profile, extensions: [{ ...observation, protocol: "unspecified" }] }, at)?.rows[key],
      ).toBeUndefined();
    },
  );
  it("keeps the low-BMI comparison continuous as BMI approaches the study reference", () => {
    const date = "2032-02-12";
    const scoreBmi = (bmi: number) => score({
      profile: { age: 55, sex: "female" },
      body: [{ date, bmi }],
      checkins: [{ date, smoking: "never" }],
    }, date)!;
    const below = scoreBmi(19.99999);
    const above = scoreBmi(20.00001);
    expect(above.value).toBe(below.value);
    expect(above.rows.bmi.years).toBeLessThanOrEqual(below.rows.bmi.years);
    expect(scoreBmi(19.25).rows.bmi.years).toBeGreaterThan(above.rows.bmi.years);
    expect(above.rows.bmi.years).toBeGreaterThan(scoreBmi(21.25).rows.bmi.years);
  });

  it("uses daily fibre grams on confirmed days with consistent meal energy", () => {
    const at = "2034-08-19";
    const dates = Array.from({ length: 9 }, (_, i) => offset(at, -i));
    const data = {
      profile: { age: 53, sex: "female" },
      checkins: dates.map((date) => ({ date, diet_day_complete: true })),
      meals: dates.map((date) => ({
        date,
        id: date,
        fiber_g: 23,
        protein_g: 30,
        carbs_g: 50,
        fat_g: 20,
        calories: 500,
      })),
    };
    const confirmed = score(data, at)?.rows;
    expect(confirmed?.meal_fibre?.value).toBe(23);
    expect(confirmed?.meal_density).toBeUndefined();
    const partial = score({ ...data, checkins: [] }, at)?.rows;
    expect(partial?.meal_fibre).toBeUndefined();
    expect(partial?.meal_density?.value).toBe(46);
    expect(
      score({ ...data, meals: data.meals.map((m) => ({ ...m, calories: 1800 })) }, at)?.rows.meal_fibre,
    ).toBeUndefined();
  });
  it.each([
    ["alt", 22, "U/L"],
    ["bun", 14, "mg/dL"],
    ["co2", 25, "mmol/L"],
    ["bilirubin_total", 0.8, "mg/dL"],
  ] as const)("keeps standalone RDW and pressure comparisons when %s has no scoring pathway", (marker, value, unit) => {
    const date = "2030-05-19";
    const profile = { age: 55, sex: "female" };
    const rdw = { date, marker: "rdw", value: 13.4, unit: "%" };
    const companion = { date, marker, value, unit };
    const alone = score({ profile, labs: [rdw] }, date)!;
    const paired = score({ profile, labs: [rdw, companion] }, date)!;
    expect(paired.rows[marker]?.years).toBe(0);
    expect(paired.rows.rdw.reference).toBe(alone.rows.rdw.reference);
    expect(paired.value).toBe(alone.value);

    const bp = [-5, -2].flatMap((d) => {
      const day = offset(date, d);
      return ["T08:00", "T08:04"].map((time) => ({
        date: day, measured_at: day + time, setting: "office", systolic: 128, diastolic: 78,
      }));
    });
    const pressure = score({ profile, bp }, date)!.rows.sbp;
    expect(pressure.centering_reference).toBeDefined();
    expect(score({ profile, bp, labs: [companion] }, date)!.rows.sbp.years).toBe(pressure.years);

  });

  function walkingWeek(initial: number, change: number, confirmed: boolean, weeksChanged = 2, source = "garmin", length = 84) {
    const at = "2031-10-15";
    const profile = { age: 37, sex: "male" };
    const daily = Array.from({ length }, (_, i) => ({
      date: offset(at, i + 1 - length),
      source,
      series_method: "device",
      projected: true,
      ...(confirmed && { wear_complete: true }),
      steps: initial + (i >= length - 7 * weeksChanged ? change : 0),
    }));
    return score({ profile, joined: daily[0].date, daily }, at)!.days!;
  }

  it("requires repeated gains on a supported watch when wear time is unknown", () => {
    const steady = walkingWeek(5700, 0, false);
    expect(walkingWeek(5700, -3000, false)).toBe(steady);
    expect(walkingWeek(5700, 3000, false, 1)).toBe(steady);
    expect(walkingWeek(5700, 3000, false, 1, "garmin", 18)).toBe(steady);
    expect(walkingWeek(5700, 3000, false, 2, "other")).toBe(steady);
    expect(walkingWeek(5700, 3000, false)).toBeLessThan(steady - 0.05);
    expect(walkingWeek(5700, -3000, true)).toBeGreaterThan(steady + 0.05);
  });

  it("keeps measured walking responsive to gains and losses above the headline plateau", () => {
    const steady = walkingWeek(10700, 0, true);
    expect(walkingWeek(10700, 2000, true)).toBeLessThan(steady - 0.05);
    expect(walkingWeek(10700, -2000, true)).toBeGreaterThan(steady + 0.05);
  });

  it("matches the frozen sauna contribution for check-ins, sessions and verified habit days", () => {
    const at = "2033-06-28";
    const profile = { age: 53, sex: "male" };
    const dates = Array.from({ length: 28 }, (_, i) => ({
      date: offset(at, i - 27), type: "sauna", traditional_sauna: true,
    }));
    const checkins = [{ date: at, method_verified: true, traditional_sauna: true, sauna: 4 }];
    const workouts = dates.map(row => ({ ...row, minutes: 15 }));
    const habits = dates.map(row => ({ ...row, done: true, verified_by: "photo" }));
    for (const evidence of [{ checkins }, { workouts }]) {
      const sauna = score({ profile, ...evidence }, at)!.rows.sauna;
      expect(sauna.quality).toBe(0.1155);
      expect(sauna.years).toBeCloseTo(-0.616416000614477, 12);
    }
    const verified = score({ profile, habits }, at)!.rows.sauna;
    expect(verified.quality).toBeCloseTo(0.02079, 12);
    expect(verified.years).toBeCloseTo(-0.11095488011060584, 12);
  });

  it.each(["swim_participation", "racquet_sport", "aerobics_participation"])(
    "counts the %s questionnaire from age 20 through 79",
    (topic) => {
      const date = "2030-05-19";
      const checkins = [{ date, form: "murph-habits-v1", topic, answer: "Yes" }];
      function result(age: number) {
        return fromRaw({ age, sex: "female", checkins }, date).coverage;
      }
      expect(result(20)).toContain(topic);
      expect(result(79)).toContain(topic);
      expect(result(80)).not.toContain(topic);
    },
  );
  it("centers an absent lab at its age and sex expectation", () => {
    const date = "2024-02-11",
      profile = { age: 44, sex: "female" };
    const [median] = curveAt(44, refs.ggt.ref["2"], (r) => [r.q[2]])!;
    const data = {
      profile,
      labs: [{ date, marker: "ggt", value: median, unit: model.fields.ggt.unit }],
    };
    expect(score(data, date)!.rows.ggt.years).toBeCloseTo(0, 12);
    expect(score(data, date)!.value).toBe(score({ profile }, date)!.value);
  });
});
