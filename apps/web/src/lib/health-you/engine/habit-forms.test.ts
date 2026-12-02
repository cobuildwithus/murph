import { readFileSync } from "node:fs";
import { habitQuestionsV1, oneOffAnswerSchema } from "@murphai/contracts";
import { expect, it } from "vitest";
import { adapt } from "./feeds";
import { score } from "./index";
import { lookup, model, offset, type Observation, type Scalar } from "./model";

type Outcome = [Scalar | null, number | null, number | null];
const forms: {
  date: string;
  watch: Record<string, { checkins: Observation[] }>;
  legacy: { key: string; label: string; code: Scalar | null; outcomes: Outcome[] }[];
  lifting_replay: { key: string; label: string; code: Scalar | null; outcomes: [number, Record<string, number>][] }[];
  derivations: [string, string, Scalar | null][];
} = JSON.parse(readFileSync(new URL("../../../../test/fixtures/health-you/forms.json", import.meta.url), "utf8"));
const date = forms.date;
const form = (topic: string, answer: string, when = date) => ({ topic, answer, date: when, form: "murph-habits-v1" });
const profile = { age: 66, sex: "female", joined: date };

it("checks the complete historical vocabulary", () => {
  expect(new Set(forms.legacy.map(({ key, label }) => JSON.stringify([key, label]))).size).toBe(161);
  expect(new Set(forms.lifting_replay.map(({ key, label }) => JSON.stringify([key, label]))).size).toBe(239);
});

it("limits the core diagnosis to 3,650 days while keeping the separate disease-free history", () => {
  const at = "2025-02-14";
  const member = { age: 55, sex: "female", joined: at };
  const disease = (date: string) => ({ date, serious_disease: true });
  const old = score(adapt({ ...member, checkins: [disease("2013-01-03")] }), at)!;
  expect(old.value).toBe(55.0);
  expect(old.rows.disease).toBeUndefined();
  const withOil = (date: string) => score(adapt({
    ...member, checkins: [disease(date), { ...form("olive_oil", "Half a tablespoon", at), free_of_cvd_and_cancer: true }],
  }), at)!.rows;
  expect(withOil(offset(at, -3650)).disease?.value).toBe(1);
  const outside = withOil(offset(at, -3651));
  expect(outside.disease).toBeUndefined();
  expect(outside.olive_oil).toBeUndefined();
});

it.each(forms.legacy)("replays $key / $label through the action and scoring boundaries", ({ key, label, code, outcomes }) => {
  const action = oneOffAnswerSchema.parse({ key, value: label });
  expect(action.value).toBe(label);
  const answer = form(key, label);
  expect(adapt({ checkins: [answer] }).checkins?.[0].answer).toBe(code);
  let i = 0;
  for (const context of ["alone", "attested", "watch"]) {
    for (const sex of ["female", "male"]) {
      const base = context === "watch" ? forms.watch[sex] : { ...profile, sex, checkins: [] };
      const attests = context === "attested" ? lookup(model.evidence.factors, key)!.requires : {};
      const input = adapt({ ...base, checkins: [...base.checkins, { ...answer, ...attests }] });
      const result = score(input, date)!;
      const row = result.rows[key];
      const [value, years, age] = outcomes[i++];
      expect(row?.value ?? null).toBe(value);
      if (years === null) expect(row).toBeUndefined();
      else expect(Math.abs(row.years - years)).toBeLessThanOrEqual(1e-10);
      expect(result.value).toBe(age);
    }
  }
  expect(i).toBe(outcomes.length);
});

it.each(forms.lifting_replay)("replays $key / $label across all six R26 lifting contexts", ({ key, label, code, outcomes }) => {
  const answer = { ...form(key, label), reported_at: date, source: "member-assessment", answerKey: key };
  expect(adapt({ checkins: [answer] }).checkins?.[0].answer).toBe(code);
  let i = 0;
  for (const sex of ["female", "male"]) {
    for (const lifting of [null, "never", "1–2/week"]) {
      const checkins = [answer, { date, serious_disease: false, smoking: "never" },
        ...(lifting ? [{ date, method_verified: true, lifting }] : [])];
      const result = score(adapt({ age: 60, sex, joined: date, checkins }), date)!;
      const [age, years] = outcomes[i++];
      expect(result.value).toBe(age);
      expect(Object.keys(result.rows).sort()).toEqual(Object.keys(years).sort());
      for (const [factor, expected] of Object.entries(years))
        expect(Math.abs(result.rows[factor].years - expected), factor).toBeLessThanOrEqual(1e-10);
    }
  }
  expect(i).toBe(outcomes.length);
});

it("matches every entry in the frozen dated form ledger", () => {
  const actual: typeof forms.derivations = [];
  function check(name: string, key: string, checkins: Observation[], history: Observation[] = []) {
    const result = score(adapt({ ...profile, checkins }, { checkins: history }), date)!;
    actual.push([name, key, result.rows[key]?.value ?? null]);
    for (const context of ["menopause", "other_tobacco", "visit_frequency", "exercise_last_week", "sitting_hours"])
      expect(result.rows[context]).toBeUndefined();
  }
  const clear = { date, serious_disease: false };
  const oil = form("olive_oil", "Half a tablespoon");
  for (const row of [
    oil, form("nut_frequency", "Once a week"), form("yogurt_frequency", "Once a week"),
    form("sitting_inactive", "Sat more than 8 hours a day and did none of that activity"),
  ]) {
    const k = row.topic;
    check(k + "-without", k, [row]);
    check(k + "-clear", k, [row, clear]);
    check(k + "-positive", k, [row, { date, serious_disease: true }]);
    const attested = { ...row, free_of_cvd_and_cancer: true };
    check(k + "-explicit", k, [attested]);
    check(k + "-exclusion", k, [attested, { ...clear, conditions: ["angina"] }]);
    check(k + "-explicit-no", k, [{ ...row, free_of_cvd_and_cancer: false }, clear]);
  }
  const earlier = { ...clear, date: "2025-05-20" };
  check("unknown replaces no", oil.topic, [oil, { date, serious_disease: null }], [{ ...earlier, superseded_on: date }]);
  const disease = { date, serious_disease: true };
  check("future diagnosis", oil.topic, [oil, { ...disease, received_at: "2025-05-30" }], [earlier]);
  check("amended no", oil.topic, [oil, disease, { ...clear, revision: 1 }]);
  check("tied disease", oil.topic, [oil, disease, clear]);
  for (const hours of Object.keys(habitQuestionsV1.sitting_hours.options))
    for (const exercise of ["Yes", "No"])
      check("sitting " + hours + " " + exercise, "sitting_inactive",
        [form("sitting_hours", hours), form("exercise_last_week", exercise), clear]);
  for (const frequency of Object.keys(habitQuestionsV1.visit_frequency.options))
    for (const alone of ["Yes", "No"])
      check("visit " + frequency + " " + alone, "visits_household", [form("visit_frequency", frequency)],
        [form("living_alone", alone, earlier.date)]);
  const visits = form("visit_frequency", "Never");
  check("incomplete visit", "visits_household", [visits]);
  check("conflicting visits", "visits_household", [visits, form("visit_frequency", "Every day"), form("living_alone", "Yes")]);
  check("expired exercise", "sitting_inactive", [form("sitting_hours", "Under 4 hours"), form("exercise_last_week", "No", "2025-05-01"), clear]);
  for (const k of ["fried_seafood", "fried_chicken"]) {
    const food = form(k, "Once a week or more");
    for (const choice of ["Yes, I am past menopause", "No", "unrecognized answer"])
      check("menopause " + choice, k, [food, form("menopause", choice)]);
    check("unknown menopause", k, [food]);
    check("legacy explicit negative", k, [food, form(k === "fried_chicken" ? "fried_seafood" : "fried_chicken", "I am not past menopause")]);
  }
  for (const [label, code] of Object.entries(habitQuestionsV1.other_tobacco.options))
    check("merged " + label, code === "current_exclusive_smokeless" ? "smokeless" : "daily_cigar", [form("other_tobacco", label)]);
  for (const label of Object.keys(habitQuestionsV1.passive_smoke.options))
    check("smoke " + label, "passive_smoke", [form("other_tobacco", "Never used tobacco"), form("passive_smoke", label), { date, smoking: "never" }]);
  check("frequency without history", "passive_smoke", [form("passive_smoke", "Every day")]);
  check("reference disease and diabetes", "widespread_pain", [form("widespread_pain", "In some places"), { ...clear, diabetes: false }]);
  for (const year of ["2012", 2012, "2050"]) {
    const read = (quit_date?: string | number) => score(adapt({ ...profile, checkins: [{ date, smoking: "former", quit_date }] }), date)!;
    const result = read(year);
    const expected = read(year === "2050" ? undefined : "2012-12-31");
    expect(result.rows.smoking).toEqual(expected.rows.smoking);
    expect(result.value).toBe(expected.value);
    actual.push(["quit year", String(year), result.rows.smoking.quit ?? null]);
  }
  expect(actual).toHaveLength(71);
  expect(actual).toEqual(forms.derivations);
});

it("orders a direct visit history against the dated household and frequency answers", () => {
  const direct = form("visits_household", "I live alone and never have visits");
  const visit = form("visit_frequency", "Once a week");
  const household = form("living_alone", "No", "2025-05-19");
  const read = (directFields: Observation, visitFields: Observation) => score(adapt({
    ...profile, checkins: [{ ...direct, ...directFields }, { ...visit, ...visitFields }, household],
  }), date)!.rows.visits_household?.value;
  expect(read({}, {})).toBeUndefined();
  expect(read({ revision: 1 }, {})).toBe("never_alone");
  expect(read({}, { revision: 1 })).toBe("weekly_shared");
  expect(read({}, { reported_at: "2025-05-25" })).toBe("never_alone");
  expect(read({}, { superseded_on: date })).toBe("never_alone");
  expect(read({}, { revision: -1 })).toBe("never_alone");
});

it("lets later menopause context resolve a dated negative food answer", () => {
  const food = form("fried_chicken", "Once a week or more", "2025-05-20");
  const negative = form("fried_seafood", "I am not past menopause", "2025-05-21");
  const read = (when: string, value = "Yes, I am past menopause") => score(adapt({
    ...profile, checkins: [food, negative, form("menopause", value, when)],
  }), date)!.rows.fried_chicken?.value;
  expect(read("2025-05-21")).toBeUndefined();
  expect(read("2025-05-22")).toBe("weekly");
  expect(read("2025-05-22", "No")).toBeUndefined();
});

it("preserves the two frozen owner rollbacks and each watch or clinical oxygen owner", () => {
  const sleepiness = form("daytime_sleepiness", "Often or almost always");
  const salt = form("table_salt", "Always");
  const sport = form("racquet_sport", "Yes");
  const checkins = [sleepiness, salt, sport];
  const base = score(adapt({ ...profile, checkins }), date)!.rows;
  expect(base.daytime_sleepiness).toBeDefined();
  expect(base.table_salt).toBeDefined();
  const owned = score(adapt({ ...profile, checkins: [...checkins, { date, serious_disease: false }],
    labs: [{ date, marker: "egfr", value: 96, unit: "mL/min/1.73m2" }],
  }), date)!.rows;
  expect(owned.disease.value).toBe(0);
  expect(owned.egfr).toBeDefined();
  expect(owned.daytime_sleepiness).toBeUndefined();
  expect(owned.table_salt).toBeUndefined();

  const metrics = ["2025-05-20", date].map(day => ({
    date: day, key: "estimated-vo2-max", value: 39, unit: "ml/kg/min", method: "device", provider: "apple",
  }));
  const younger = { ...profile, age: 45 };
  const withoutOxygen = score(adapt({ ...younger, checkins: [sport] }), date)!.rows;
  const watch = score(adapt({ ...younger, metrics, checkins: [sport] }), date)!.rows;
  const clinical = score(adapt({ ...younger, checkins: [sport, { date, method_verified: true, nhanes_submax_vo2_mlkgmin: 39 }] }), date)!.rows;
  expect(watch.vo2_peak).toBeDefined();
  expect(watch.vo2).toBeUndefined();
  expect(clinical.vo2).toBeDefined();
  expect(clinical.vo2_peak).toBeUndefined();
  for (const rows of [watch, clinical]) {
    expect(rows.racquet_sport.years).toBeLessThan(0);
    expect(Math.abs(rows.racquet_sport.years)).toBeLessThan(Math.abs(withoutOxygen.racquet_sport.years));
  }
});
