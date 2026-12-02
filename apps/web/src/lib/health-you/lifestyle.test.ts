import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { habitQuestionsV1, oneOffAnswerSchema, type CheckInInstrument } from "@murphai/contracts";
import type { BrowserVaultEntity } from "@murphai/query/browser-replica-client";
import { assessmentInputs } from "./checkins";
import { bundleSchema } from "./contract";
import { buildViews, emptyYou } from "./views";
import { adapt } from "./engine/feeds";
import { eligibleHabits } from "./questions";
import { score } from "./engine";
import { model, offset } from "./engine/model";
import type { YouInputs } from "./evidence";

type Answer = Extract<CheckInInstrument, { instrument: "you-answer" }>["answer"];
const asOf = "2032-04-19";
function assessment(answer: Answer, daysAgo = 0, hour = 12, at = asOf): BrowserVaultEntity {
  const date = offset(at, -daysAgo);
  return {
    id: [answer.key, date, hour].join("-"), occurredAt: date + `T${hour}:00:00Z`, date,
    attributes: { checkIn: { date, response: { instrument: "you-answer", instrumentVersion: 1, answer } } },
    family: "assessment", kind: "assessment", recordClass: "ledger", links: [], tags: [], lookupIds: [],
    status: null, bodyPreview: null, experimentSlug: null, stream: null, title: null,
  };
}
function input(age: number, sex: string, records: BrowserVaultEntity[] = [], at = asOf): YouInputs {
  const { choices, checkins } = assessmentInputs(records, at, at, "UTC");
  return {
    asOf: at, historyFrom: at, sourceRevision: "example", timeZone: "UTC", availability: {}, markers: [],
    hasRecentLabReport: true, hasWearableData: false, hasAnswerProjection: true, hasHabitQuestions: true,
    evidence: adapt({
      profile: { age, sex }, checkins,
      labs: [{ date: at, marker: "rdw", value: 13.2, unit: "%" }],
    }),
    answers: choices,
  };
}

const sports = ["cycle_participation", "racquet_sport", "swim_participation", "aerobics_participation"];
const smoking = ["smoking", "other_tobacco", "passive_smoke", "alcoholDrinksPerWeek"];
it.each(["male", "female"])("lists exactly the eligible parts and questions in quiz order for %s", sex => {
  const yogurt = sex === "female" ? ["yogurt_frequency"] : [];
  const fried = sex === "female" ? ["menopause", "fried_chicken", "fried_seafood"] : [];
  const health = ["selfRatedHealth", "seriousDisease", "diabetes", ...(sex === "female" ? ["ageEligibility"] : [])];
  for (const [age, expected] of [
    [25, {
      moving: ["lifting_frequency", "usual_pace", "cycle_commute", ...sports, "home_stairs", "sitting_hours", "exercise_last_week", "tv_hours"],
      food: ["coffee_cups", "tea_cups", "nut_frequency", ...yogurt, "olive_oil", "table_salt", "fruit_juice"],
      sleep: ["sleep_initiation", "early_waking", "daytime_sleepiness"],
      people: ["living_alone", "visit_frequency", "loneliness", "weekly_group_activity"],
      smoking, body: ["widespread_pain"], health,
    }],
    [45, {
      moving: ["lifting_frequency", "usual_pace", "cycle_commute", ...sports, "home_stairs", "sitting_hours", "exercise_last_week", "tv_hours"],
      food: ["coffee_cups", "tea_cups", "nut_frequency", ...yogurt, "olive_oil", "table_salt", "fruit_juice"],
      sleep: ["sleep_initiation", "early_waking", "daytime_sleepiness", "habitual_nap"],
      people: ["living_alone", "visit_frequency", "loneliness", "weekly_group_activity"],
      smoking, body: ["widespread_pain"], health,
    }],
    [70, {
      moving: ["lifting_frequency", "usual_pace", ...sports, "sitting_hours", "exercise_last_week", "tv_hours"],
      food: ["coffee_cups", "nut_frequency", ...yogurt, "olive_oil", "fruit_juice", ...fried],
      sleep: ["sleep_initiation", "early_waking", "nonrestorative_sleep", "habitual_nap"],
      people: ["volunteer_hours"], smoking, body: ["natural_teeth", "chewing_change"], health,
    }],
  ] as const) {
    const detail = buildViews(input(age, sex)).lifestyle!;
    expect(detail.parts.map(p => [p.key, p.questions.map(q => q.key)])).toEqual(Object.entries(expected));
    expect(detail).toMatchObject({ total: Object.values(expected).flat().length, answered: 0, toUpdate: 0, years: 0 });
  }
});

it("attributes only a selected lifting answer to the Moving subtotal", () => {
  const sample = input(57, "female", [assessment({ key: "lifting_frequency", value: "Once or twice a week" })]);
  const moving = () => buildViews(sample).lifestyle!.parts.find(p => p.key === "moving")!;
  expect(moving().young?.key).toBe("lifts");
  sample.evidence.habits = Array.from({ length: 35 }, (_, i) => ({
    date: offset(asOf, -i), type: "strength_training", done: i % 7 < 2, verified_by: "photo",
  }));
  const selected = score(sample.evidence, asOf)?.rows.lifting;
  expect(selected?.unit).toBe("verified days/week");
  expect(moving().years).toBe(0);
  expect(moving().questions[0].answer?.value).toBe("Once or twice a week");
});

it("asks living alone for visit context before its independent factor starts at 40", () => {
  const at = "2032-07-08";
  const alone = assessment({ key: "living_alone", value: "Yes" }, 0, 12, at);
  const visits = assessment({ key: "visit_frequency", value: "Never" }, 0, 12, at);
  const views = (birth_year: number, records: BrowserVaultEntity[]) => {
    const sample = input(40, "female", records, at);
    sample.evidence.profile = adapt({ birth_year, sex: "female" }).profile;
    sample.evidence.labs = [{ date: at, marker: "rdw", value: 12.7, unit: "%" }];
    return buildViews(sample);
  };
  const keys = (view: ReturnType<typeof views>) => view.lifestyle!.parts.flatMap(p => p.questions.map(q => q.key));
  const boundary = views(1992, [alone]);
  expect(boundary.you.age?.value).toBe(38.9);
  expect(boundary.you.age).toEqual(views(1992, []).you.age);
  expect(boundary.lifestyle?.years).toBe(0);
  expect(keys(boundary)).toContain("living_alone");
  expect(keys(boundary)).toContain("usual_pace");
  expect(boundary.you.factors.map(f => f.key)).not.toContain("living_alone");
  const joint = views(1992, [alone, visits]);
  expect(joint.you.age?.value).toBe(39.6);
  expect(joint.you.factors).toContainEqual(expect.objectContaining({ key: "visits_household", lifestyle: true }));
  const eligible = views(1991, [alone]);
  expect(keys(eligible)).toContain("living_alone");
  expect(eligible.you.factors.map(f => f.key)).toContain("living_alone");
});

it("matches both sexes at all eight registered asking ages", () => {
  const { question_counts }: { question_counts: Record<string, [number, number]> } = JSON.parse(
    readFileSync(new URL("../../../test/fixtures/health-you/forms.json", import.meta.url), "utf8"));
  expect(Object.keys(question_counts)).toHaveLength(16);
  for (const [cell, [, count]] of Object.entries(question_counts)) {
    const [age, sex] = cell.split("/");
    expect(eligibleHabits(input(Number(age), sex)), cell).toHaveLength(count);
  }
});

it("uses direct quantities for stairs, yogurt and nuts while preserving their choices", () => {
  const quiz = buildViews(input(25, "female")).lifestyle!.parts.flatMap(p => p.questions);
  for (const [key, quantity] of [
    ["home_stairs", "One flight is 10 steps"], ["yogurt_frequency", "(245 g)"], ["nut_frequency", "(28 g)"],
  ] as const) {
    const question = quiz.find(q => q.key === key)!;
    expect(key === "home_stairs" ? question.hint : question.text).toContain(quantity);
    expect(question.options).toEqual(Object.keys(habitQuestionsV1[key].options).map(value => ({ value, label: value })));
  }
});

it("preserves separate habit, context and drink hints through the private view cache", () => {
  const sample = input(56, "female");
  const views = buildViews(sample);
  const exercise = views.lifestyle!.parts.flatMap(p => p.questions).find(q => q.key === "exercise_last_week")!;
  const cached = bundleSchema.parse({ ...views, you: { ...views.you, questions: [exercise] }, optionQuestions: [exercise] });
  const quiz = cached.lifestyle!.parts.flatMap(p => p.questions);
  for (const [key, hint] of [
    ["olive_oil", habitQuestionsV1.olive_oil.hint], ["exercise_last_week", habitQuestionsV1.exercise_last_week.hint],
    ["menopause", habitQuestionsV1.menopause.hint], ["alcoholDrinksPerWeek", model.feeds.drink_hint],
  ]) {
    const q = quiz.find(q => q.key === key)!;
    expect(q.hint).toBe(hint);
    expect(q.text).not.toContain(hint);
  }
  expect(cached.you.questions[0].hint).toBe(exercise.hint);
  expect(cached.optionQuestions?.[0].hint).toBe(exercise.hint);
});

it("scores the effective diagnosis, retaining ties and the prior known answer for an explicit unknown", () => {
  const at = "2025-02-14";
  const d = (value: "yes" | "no" | "unsure", hour: number) => assessment({ key: "seriousDisease", value }, 0, hour, at);
  const sleepy = assessment({ key: "daytime_sleepiness", value: "Often or almost always" }, 0, 12, at);
  const read = (...records: BrowserVaultEntity[]) => {
    const sample = input(65, "female", [sleepy, ...records], at);
    sample.evidence.labs = [];
    return score(sample.evidence, at)!;
  };
  const corrected = read(d("no", 10), d("yes", 11));
  expect(corrected.rows.disease.value).toBe(1);
  expect(corrected.value).toBe(69.7);
  expect(corrected.value).toBe(read(d("yes", 11)).value);
  expect(read(d("yes", 11), d("no", 10), d("unsure", 12)).value).toBe(69.7);
  for (const simultaneous of [[d("no", 11), d("yes", 11)], [d("yes", 11), d("no", 11)]]) {
    const tied = read(d("yes", 10), ...simultaneous);
    expect(tied.rows.disease).toBeUndefined();
    expect(tied.value).toBe(65.1);
    expect(read(...simultaneous, d("unsure", 12)).rows.disease).toBeUndefined();
  }
});

it("uses the confirmed quit date for a former smoker even on the day their quit year is reported", () => {
  const at = "2025-06-17";
  const sample = input(55, "female", [
    assessment({ key: "smoking", value: "former" }, 0, 12, at),
    assessment({ key: "quitDate", value: "2025" }, 0, 12, at),
  ], at);
  sample.evidence.labs = [];
  const current = score(sample.evidence, at)!;
  expect(current.rows.smoking).toMatchObject({ value: 1, quit: at });
  expect(current.value).toBe(61.9);
  const { you, lifestyle } = buildViews(sample);
  expect(you.factors.find(f => f.key === "smoking")?.value).toBe("Former");
  expect(lifestyle!.parts.flatMap(p => p.questions).find(q => q.key === "smoking")?.answer?.value).toBe("former");
});

it("asks daily for a replacement quit date only while former smoking is current", () => {
  const records = [
    assessment({ key: "smoking", value: "former" }, 50),
    assessment({ key: "quitDate", value: offset(asOf, -55) }, 44),
    assessment({ key: "smoking", value: "current" }, 28),
    assessment({ key: "smoking", value: "former" }, 7),
  ];
  const daily = (answers: BrowserVaultEntity[]) => buildViews(input(48, "male", answers)).you.questions.map(q => q.key);
  expect(daily(records)).toEqual(["quitDate"]);
  const replacement = { key: "quitDate", value: offset(asOf, -8) } as const;
  expect(daily([...records, assessment(replacement)])).toEqual([]);
  expect(daily([...records, assessment(replacement, 1)])).not.toContain("quitDate");
  expect(daily([assessment({ key: "smoking", value: "former" }, 3650)])).toEqual(["quitDate"]);
  expect(daily([assessment({ key: "smoking", value: "former" }, 3651)])).toEqual(["smoking"]);
});

it.each([
  ["living_alone", 20], ["habitual_nap", 45], ["volunteer_hours", 51],
  ["fried_chicken", 50], ["fried_seafood", 50], ["nonrestorative_sleep", 60],
  ["natural_teeth", 65], ["chewing_change", 65],
] as const)("starts offering %s at age %i", (key, floor) => {
  const questions = (age: number) => buildViews(input(age, "female")).lifestyle?.parts.flatMap(part => part.questions.map(q => q.key)) ?? [];
  expect(questions(floor - 1)).not.toContain(key);
  expect(questions(floor)).toContain(key);
});

it("shows the latest published choice, counting only eligible answers and expiring after the final recall day", () => {
  const records = [
    assessment({ key: "racquet_sport", value: "Yes" }, model.evidence.factors.racquet_sport.days + 1),
    assessment({ key: "tea_cups", value: "3" }, model.evidence.factors.tea_cups.days),
    assessment({ key: "smoking", value: "former" }, 9),
    assessment({ key: "quitDate", value: "2028-03-01" }, 8),
    assessment({ key: "alcoholDrinksPerWeek", value: 0 }),
    assessment({ key: "coffee_cups", value: "I'm not sure" }, 0, 15),
    assessment({ key: "coffee_cups", value: "Three" }, 0, 10),
    assessment({ key: "coffee_cups", value: "None or rarely" }, 200),
    assessment({ key: "natural_teeth", value: "20 or more" }, 150),
  ];
  const { you, lifestyle } = buildViews(input(45, "male", records));
  const questions = lifestyle!.parts.flatMap(p => p.questions);
  expect(you.questions).toEqual([]);
  expect(you.lifestyle).toEqual({ answered: 5, toUpdate: 1, total: questions.length, years: lifestyle!.years });
  expect(questions.find(q => q.key === "quitDate")).toMatchObject({
    precision: "month", inputKind: "date", answer: { value: "2028-03-01", label: "2028-03-01" },
  });
  expect(questions.find(q => q.key === "smoking")?.answer).toEqual({ value: "former", label: "100 or more and stopped" });
  expect(questions.find(q => q.key === "alcoholDrinksPerWeek")?.answer).toEqual({ value: 0, label: "0" });
  expect(questions.find(q => q.key === "tea_cups")).toMatchObject({ answer: { value: "3", label: "3" }, expired: false });
  expect(questions.find(q => q.key === "coffee_cups")).toMatchObject({
    answer: { value: "I'm not sure", label: "I'm not sure" }, expired: false,
  });
  expect(questions.find(q => q.key === "racquet_sport")).toMatchObject({ answer: null, expired: true });
  expect(questions.find(q => q.key === "natural_teeth")).toBeUndefined();
  const updated = buildViews(input(45, "male", [...records,
    assessment({ key: "smoking", value: "current" }), assessment({ key: "racquet_sport", value: "No" }),
  ])).lifestyle!;
  expect(updated.parts.flatMap(p => p.questions).some(q => q.key === "quitDate")).toBe(false);
  expect(updated).toMatchObject({ answered: 5, toUpdate: 0, total: questions.length - 1 });
});

it("sums displayed tenths and picks each part's largest positive and negative quiz factors", () => {
  const result = buildViews(input(53, "female", [
    assessment({ key: "smoking", value: "current" }), assessment({ key: "alcoholDrinksPerWeek", value: 8 }),
    assessment({ key: "coffee_cups", value: "Three" }), assessment({ key: "table_salt", value: "Always" }),
    assessment({ key: "fruit_juice", value: "One large glass (12 fl oz) or more" }),
    assessment({ key: "diabetes", value: "no" }),
  ]));
  const food = result.lifestyle!.parts.find(p => p.key === "food")!;
  const factors = result.you.factors.filter(f => f.lifestyle);
  expect(factors.map(f => f.key).sort()).toEqual(["alcohol", "coffee_cups", "fruit_juice", "smoking", "table_salt"]);
  const foodRows = factors.filter(f => ["coffee_cups", "table_salt", "fruit_juice"].includes(f.key));
  expect(food.young).toMatchObject({ key: "coffee_cups", years: Math.min(...foodRows.map(f => f.years)) });
  // Salt and juice tie at the displayed precision. The factor key breaks ties.
  expect(food.aging).toEqual({ key: "fruit_juice", label: "Fruit juice", years: Math.max(...foodRows.map(f => f.years)) });
  expect(food.young!.years).toBeLessThan(0);
  expect(food.aging!.years).toBeGreaterThan(0);
  const sum = (rows: typeof factors) => rows.reduce((n, f) => n + Math.round(10 * f.years), 0) / 10;
  expect(food.years).toBe(sum(foodRows));
  expect(result.you.lifestyle?.years).toBe(sum(factors));
  expect(result.you.factors.find(f => f.key === "diabetes")).not.toHaveProperty("lifestyle");
  expect(result.you.factors.find(f => f.key === "rdw")).not.toHaveProperty("lifestyle");
});

it.each([
  { answer: { key: "alcoholDrinksPerWeek", value: 13 }, factor: "alcohol", days: model.policy.protocol.check_valid_days },
  { answer: { key: "smoking", value: "former" }, factor: "smoking", days: model.policy.protocol.checkin_days },
] as const)("expires $factor on the first day the scorer drops its factor", ({ answer, factor, days }) => {
  for (const daysAgo of [days, days + 1]) {
    const { lifestyle, you } = buildViews(input(51, "male", [assessment(answer, daysAgo)]));
    const expired = daysAgo > days;
    const questions = lifestyle!.parts.flatMap(p => p.questions);
    expect(you.factors.some(f => f.key === factor)).toBe(!expired);
    expect(questions.find(q => q.key === answer.key)).toMatchObject({ expired, answer: expired ? null : { value: answer.value } });
    expect(you.lifestyle).toMatchObject({ answered: expired ? 0 : 1, toUpdate: expired ? 1 : 0 });
    if (factor === "smoking") expect(questions.some(q => q.key === "quitDate")).toBe(!expired);
  }
});

it.each(["current", "never"] as const)("asks for a new quit date after an intervening %s smoking answer", status => {
  const records = [
    assessment({ key: "smoking", value: "former" }, 24),
    assessment({ key: "quitDate", value: offset(asOf, -31) }, 23),
    assessment({ key: "smoking", value: status }, 12),
    assessment({ key: "smoking", value: "former" }, 4),
  ];
  const read = () => buildViews(input(48, "female", records)).lifestyle!;
  const quitQuestion = (detail: ReturnType<typeof read>) => detail.parts.flatMap(p => p.questions).find(q => q.key === "quitDate");
  const before = read();
  expect(quitQuestion(before)).toMatchObject({ answer: null, expired: false });
  expect(before).toMatchObject({ answered: 1, toUpdate: 0 });
  const value = offset(asOf, -5);
  records.push(assessment({ key: "quitDate", value }));
  const after = read();
  expect(quitQuestion(after)?.answer).toEqual({ value, label: value });
  expect(after.answered).toBe(2);
});

it.each([
  ["birth", "1946-07-01"],
  ["reporting", offset(asOf, -1)],
])("leaves a quit date unanswered when it falls outside the scorer's %s boundary", (_, value) => {
  const { lifestyle } = buildViews(input(48, "female", [
    assessment({ key: "smoking", value: "former" }, 6),
    assessment({ key: "quitDate", value }, 3),
  ]));
  expect(lifestyle!.parts.flatMap(p => p.questions).find(q => q.key === "quitDate"))
    .toMatchObject({ answer: null, expired: false });
  expect(lifestyle).toMatchObject({ answered: 1, toUpdate: 0 });
});

it("keeps alcohol supplied by Food Week outside Lifestyle even with an old weekly drinks answer", () => {
  const sample = input(52, "male", [assessment({ key: "alcoholDrinksPerWeek", value: 9 }, 95)]);
  sample.evidence.food_weeks = [{ date: asOf, complete: true, answers: {
    eating_days: 7, alcohol: 4, whole_grains: 7, fruit: 7, vegetables: 7, beans_nuts_seeds: 7,
    red_meat: 2, processed_meat: 2, sweet_drinks_juice: 2, fish: 2,
  } }];
  const views = buildViews(sample);
  expect(views.you.factors.map(f => f.key)).toContain("alcohol");
  expect(views.you.factors.find(f => f.key === "alcohol")).not.toHaveProperty("lifestyle");
  expect(views.you.lifestyle).toMatchObject({ years: 0, answered: 0, toUpdate: 1 });
  expect(views.lifestyle!.parts.flatMap(p => p.questions).find(q => q.key === "alcoholDrinksPerWeek"))
    .toMatchObject({ answer: null, expired: true });
  const neverAnswered = input(52, "male");
  neverAnswered.evidence.food_weeks = sample.evidence.food_weeks;
  expect(buildViews(neverAnswered).lifestyle!.parts.flatMap(p => p.questions).map(q => q.key))
    .not.toContain("alcoholDrinksPerWeek");
});

it("serves Lifestyle when a known age withholds the headline for extrapolation", () => {
  const { you, lifestyle } = buildViews(input(80, "female"));
  expect(you.state).toBe("building");
  expect(you.lifestyle).toMatchObject({ answered: 0 });
  expect(lifestyle?.total).toBe(you.lifestyle!.total);
});

it("withholds both lifestyle views for paused profiles, ambiguous birth years, and unsupported publications", () => {
  const withheld = input(80, "female");
  withheld.evidence.profile = { birth_year: 1952, birth_date: "1952-07-01", approximate_birth_date: true, sex: "female" };
  for (const sample of [input(17, "male"), withheld, { ...input(45, "male"), hasAnswerProjection: false, hasHabitQuestions: false }]) {
    const { you, lifestyle } = buildViews(sample);
    expect(you.lifestyle).toBeNull();
    expect(lifestyle).toBeNull();
  }
  expect(emptyYou({ firstName: "Example", memberId: "fixture" }, asOf).lifestyle).toBeNull();
});

it("keeps retired direct answers and composites in the scored part, with no independent context rows", () => {
  const records = [
    assessment({ key: "seriousDisease", value: "no" }),
    assessment({ key: "sitting_hours", value: "More than 8 hours" }),
    assessment({ key: "exercise_last_week", value: "No" }),
    assessment({ key: "visit_frequency", value: "Once every 3 months" }),
    assessment({ key: "living_alone", value: "Yes" }),
    assessment({ key: "other_tobacco", value: "Only cigars, every day now" }),
  ];
  function verify(answers: BrowserVaultEntity[], visitLabel: string) {
    const { you, lifestyle } = buildViews(input(66, "female", answers));
    const factors = you.factors.filter(f => f.lifestyle);
    expect(factors.map(f => f.key).sort()).toEqual(["daily_cigar", "sitting_inactive", "visits_household"]);
    for (const [key, factor] of [["moving", "sitting_inactive"], ["people", "visits_household"], ["smoking", "daily_cigar"]]) {
      const part = lifestyle!.parts.find(p => p.key === key)!;
      const row = factors.find(f => f.key === factor)!;
      expect(part.years).toBe(row.years);
      expect(part.aging?.key).toBe(factor);
      expect(part.young).toBeNull();
      expect(part.questions.some(q => q.key === factor)).toBe(false);
    }
    expect(factors.find(f => f.key === "visits_household")?.value).toBe(visitLabel);
  }
  verify(records, "Once every 3 months, living alone");
  verify([
    records[0],
    assessment({ key: "sitting_inactive", value: "Sat more than 8 hours a day and did none of that activity" }),
    assessment({ key: "visits_household", value: "I live alone and never have visits" }),
    assessment({ key: "daily_cigar", value: "I use cigars every day and have never used another tobacco product" }),
  ], "I live alone and never have visits");
});

it("shows the saved TV range only when it describes the scored observation", () => {
  const sample = input(55, "female", [assessment({ key: "tv_hours", value: "6 hours or more" })]);
  const label = () => buildViews(sample).you.factors.find(f => f.key === "tv_hours")?.value;
  expect(label()).toBe("6 hours or more");
  sample.answers = new Map([["tv_hours", { value: "3 hours", expired: false }]]);
  expect(label()).toBe("6");
});

it("renders and replaces a historical label on its reporting day", () => {
  const old = assessment({ key: "widespread_pain", value: "Pain in some places only" }, 5);
  const before = buildViews(input(66, "female", [old])).lifestyle!;
  const q = before.parts.flatMap(p => p.questions).find(q => q.key === "widespread_pain")!;
  expect(q.answer?.label).toBe("Pain in some places only");
  expect(q.options.map(o => o.label)).not.toContain(q.answer?.label);
  const next = assessment({ key: "widespread_pain", value: "No" }, 1);
  const updated = input(66, "female", [old, next]);
  expect(score(updated.evidence, offset(asOf, -2))?.rows.widespread_pain.value).toBe("regional");
  expect(score(updated.evidence, offset(asOf, -1))?.rows.widespread_pain.value).toBe("none");
});

it("retains menopause beyond a year and shows the original precision of a confirmed quit year", () => {
  const records = [
    assessment({ key: "menopause", value: "Yes, I am past menopause" }, 550),
    assessment({ key: "fried_chicken", value: "Once a week or more" }),
    assessment({ key: "smoking", value: "former" }, 8),
    assessment({ key: "quitDate", value: "2032" }, 6),
  ];
  const sample = input(66, "female", records);
  const rows = score(sample.evidence, asOf)!.rows;
  expect(rows.fried_chicken.value).toBe("weekly");
  expect(rows.smoking.quit).toBe(offset(asOf, -6));
  const quiz = buildViews(sample).lifestyle!.parts.flatMap(p => p.questions);
  expect(quiz.find(q => q.key === "menopause")).toMatchObject({ expired: false, answer: { value: "Yes, I am past menopause" } });
  expect(quiz.find(q => q.key === "quitDate")).toMatchObject({ precision: "month", answer: { label: "2032", value: "2032" } });
  records.push(assessment({ key: "smoking", value: "current" }, 30));
  expect(score(input(66, "female", records).evidence, asOf)?.rows.smoking.quit).toBeUndefined();
});

it("withholds conflicting answers recorded at the same instant", () => {
  const records = [
    assessment({ key: "visit_frequency", value: "Every day" }, 1),
    assessment({ key: "visit_frequency", value: "Never" }, 1),
    assessment({ key: "living_alone", value: "Yes" }, 1),
  ];
  for (const ordered of [records, [...records].reverse()]) {
    const sample = input(62, "male", ordered);
    expect(sample.answers?.has("visit_frequency")).toBe(false);
    expect(score(sample.evidence, asOf)?.rows.visits_household).toBeUndefined();
  }
});

it("offers an unresolved menopause choice on the next daily card and stops after today's answer", () => {
  const sample = input(55, "female");
  const records = eligibleHabits(sample).map(key => assessment(oneOffAnswerSchema.parse({
    key, value: Object.keys(habitQuestionsV1[key].options)[0],
  }), 1));
  const core: Answer[] = [
    { key: "ageEligibility", value: "neither" }, { key: "smoking", value: "never" },
    { key: "alcoholDrinksPerWeek", value: 0 }, { key: "diabetes", value: "no" },
    { key: "selfRatedHealth", value: "good" }, { key: "seriousDisease", value: "no" },
  ];
  records.push(...core.map(a => assessment(a, 1)), assessment({ key: "menopause", value: "No" }, 1));
  const view = () => buildViews(input(55, "female", records));
  const unresolved = view();
  expect(unresolved.lifestyle!.answered).toBe(unresolved.lifestyle!.total - 1);
  expect(unresolved.you.questions.map(q => q.key)).toEqual(["menopause"]);
  expect(unresolved.optionQuestions).toEqual(unresolved.you.questions);
  records.push(assessment({ key: "menopause", value: "Yes, I am past menopause" }));
  expect(view().you.questions).toEqual([]);
  expect(view().lifestyle!.answered).toBe(unresolved.lifestyle!.total);
});

it("keeps eligible Health questions editable across the daily limit and honors recall windows", () => {
  const sample = input(42, "female", [
    assessment({ key: "selfRatedHealth", value: "fair" }, model.policy.protocol.check_valid_days + 1),
    assessment({ key: "whoopZones", value: "notSure" }),
    assessment({ key: "diabetes", value: "unsure" }),
  ]);
  sample.hasRecentWhoop = true;
  const { you, lifestyle } = bundleSchema.parse(buildViews(sample));
  const health = lifestyle!.parts.at(-1)!;
  expect(you.questions).toEqual([]);
  expect(you.lifestyle).toMatchObject({ answered: 2, toUpdate: 1, years: 0 });
  expect(health).toMatchObject({ key: "health", title: "Health", years: 0 });
  expect(health).not.toHaveProperty("young");
  expect(health).not.toHaveProperty("aging");
  expect(health.questions.find(q => q.key === "selfRatedHealth")).toMatchObject({ answer: null, expired: true });
  expect(health.questions.find(q => q.key === "whoopZones")?.answer).toEqual({ value: "notSure", label: "Not sure" });
  sample.hasRecentWhoop = false;
  expect(buildViews(sample).lifestyle!.parts.at(-1)!.questions.map(q => q.key)).not.toContain("whoopZones");
});

it("allows a pregnancy eligibility answer to be updated from the quiz during a pause", () => {
  const sample = input(38, "female", [assessment({ key: "ageEligibility", value: "pregnant" }, 3)]);
  const { you, lifestyle } = buildViews(sample);
  expect(you.state).toBe("paused");
  expect(lifestyle).toMatchObject({ answered: 1, total: 1, parts: [{ key: "health",
    questions: [{ key: "ageEligibility", answer: { value: "pregnant" } }] }] });
});

it("withholds counted lifting at both ambiguous birth-year boundaries", () => {
  for (const [at, year] of [["2034-09-10", 2014], ["2034-01-06", 1954]] as const) {
    const sample = input(42, "female", [], at);
    const response = assessment({ key: "lifting_frequency", value: "Once or twice a week" }, 12, 12, at);
    sample.evidence.checkins = adapt({ profile: {}, checkins: assessmentInputs([response], offset(at, -28), at, "UTC").checkins }).checkins;
    sample.evidence.profile = adapt({ birth_year: year, sex: "female" }).profile;
    expect(buildViews(sample).you.factors.map(f => f.key)).not.toContain("lifts");
    sample.evidence.profile = { birth_date: (year - (at.endsWith("01-06") ? 0 : 1)) + "-12-10", sex: "female" };
    expect(buildViews(sample).you.factors.map(f => f.key)).toContain("lifts");
  }
});

it("shows member-facing lifting answer labels and the documented habit count", () => {
  for (const label of Object.keys(habitQuestionsV1.lifting_frequency.options)) {
    const sample = input(43, "male", [assessment({ key: "lifting_frequency", value: label })]);
    expect(buildViews(sample).you.factors.find(f => f.key === "lifts")?.value).toBe(label);
  }
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8");
  expect(readme).toContain("36 visible habit");
});
