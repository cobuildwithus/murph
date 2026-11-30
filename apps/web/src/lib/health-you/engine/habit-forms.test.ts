import { readFileSync } from "node:fs";
import { habitQuestionsV1, oneOffAnswerSchema } from "@murphai/contracts";
import { expect, it } from "vitest";
import { adapt } from "./feeds";
import { score } from "./index";
import { lookup, model, type Observation, type Scalar } from "./model";

type Outcome = [Scalar | null, number | null, number | null];
const forms: {
  date: string;
  watch: Record<string, { checkins: Observation[] }>;
  legacy: { key: string; label: string; code: Scalar | null; outcomes: Outcome[] }[];
  derivations: [string, string, Scalar | null][];
} = JSON.parse(readFileSync(new URL("../../../../test/fixtures/health-you/forms.json", import.meta.url), "utf8"));
const date = forms.date;
const form = (topic: string, answer: string, when = date) => ({ topic, answer, date: when, form: "murph-habits-v1" });
const profile = { age: 66, sex: "female", joined: date };

it("checks the complete historical vocabulary", () => {
  expect(new Set(forms.legacy.map(({ key, label }) => JSON.stringify([key, label]))).size).toBe(161);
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
