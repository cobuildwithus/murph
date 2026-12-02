import { habitQuestionsV1 } from "@murphai/contracts";
import type { Bundle, Factor } from "./contract";
import type { YouInputs } from "./evidence";
import { lookup, model, type Contribution, type Rows } from "./engine/model";
import { coreLifestyleQuestions, currentChoice, eligibleHabits, habitQuestion, healthQuestions, quizHealthQuestions } from "./questions";

type Detail = NonNullable<Bundle["lifestyle"]>;
type Part = Detail["parts"][number];
type QuestionKey = keyof typeof habitQuestionsV1 | keyof typeof coreLifestyleQuestions | keyof typeof healthQuestions;

const parts = [
  { key: "moving", title: "Moving", keys: [
    "lifting_frequency", "usual_pace", "cycle_commute", "cycle_participation", "racquet_sport", "swim_participation",
    "aerobics_participation", "home_stairs", "sitting_hours", "exercise_last_week", "tv_hours",
  ] },
  { key: "food", title: "Food and drink", keys: [
    "coffee_cups", "tea_cups", "nut_frequency", "yogurt_frequency", "olive_oil", "table_salt",
    "fruit_juice", "menopause", "fried_chicken", "fried_seafood",
  ] },
  { key: "sleep", title: "Sleep", keys: [
    "sleep_initiation", "early_waking", "nonrestorative_sleep", "daytime_sleepiness", "habitual_nap",
  ] },
  { key: "people", title: "People", keys: [
    "living_alone", "visit_frequency", "loneliness", "weekly_group_activity", "volunteer_hours",
  ] },
  { key: "smoking", title: "Smoking and drinks", keys: [
    "smoking", "quitDate", "other_tobacco", "passive_smoke", "alcoholDrinksPerWeek",
  ] },
  { key: "body", title: "Body", keys: ["natural_teeth", "chewing_change", "widespread_pain"] },
  { key: "health", title: "Health", keys: ["selfRatedHealth", "seriousDisease", "diabetes", "ageEligibility", "whoopZones"] },
] as const satisfies ReadonlyArray<Pick<Part, "key" | "title"> & { keys: readonly QuestionKey[] }>;

function questionKey(factor: string) {
  // Quit date refines the smoking factor. Weekly drinks owns the habitual alcohol series.
  if (factor === "lifts") return "lifting_frequency";
  if (factor === "alcohol") return "alcoholDrinksPerWeek";
  return lookup(model.evidence.derivations, factor)?.inputs[0] ?? factor;
}

export function isLifestyleFactor(key: string, input: YouInputs, row: Contribution) {
  if (key === "lifting") return row.unit === model.catalog.lifting.unit && input.answers?.get("lifting_frequency")?.expired === false;
  if (key !== "alcohol" && key !== "smoking" && !Object.hasOwn(habitQuestionsV1, key)) return false;
  // Food Week can independently supply an alcohol proxy after the habitual series ages out.
  if (key === "alcohol" && !row.series) return false;
  return input.answers?.get(key)?.expired === false || input.answers?.get(questionKey(key))?.expired === false;
}

export function sumYears(factors: { years: number }[]) {
  return factors.reduce((sum, factor) => sum + Math.round(factor.years * 10), 0) / 10;
}

function line(factor?: Factor) {
  return factor ? { key: factor.key, label: factor.label, years: factor.years } : null;
}

export function lifestyleDetail(input: YouInputs, factors: Factor[], rows: Rows, eligibilityOnly = false): Detail | null {
  const eligible = !eligibilityOnly && input.hasHabitQuestions ? eligibleHabits(input).map(habitQuestion) : [];
  if (!eligibilityOnly && input.hasAnswerProjection) {
    // Keep existing choices editable. An independently supplied core factor already
    // covers an unanswered core question, just as it does on the daily card.
    if (!rows.smoking || input.answers?.has("smoking")) eligible.push(coreLifestyleQuestions.smoking);
    if (!rows.alcohol || input.answers?.has("alcoholDrinksPerWeek")) eligible.push(coreLifestyleQuestions.alcoholDrinksPerWeek);
    if (currentChoice(input, rows, "smoking") === "former") eligible.push(coreLifestyleQuestions.quitDate);
  }
  eligible.push(...quizHealthQuestions(input, rows, eligibilityOnly));
  const byKey = new Map(eligible.map(q => [q.key, q]));
  const result: Detail = { years: 0, answered: 0, total: 0, toUpdate: 0, parts: [] };
  for (const { key, title, keys } of parts) {
    const questions = keys.flatMap(key => {
      const question = byKey.get(key);
      if (!question) return [];
      const expired = input.answers?.get(key)?.expired ?? false;
      const value = currentChoice(input, rows, key);
      const answer = value === null ? null : { value, label: question.options.find(o => o.value === value)?.label ?? String(value) };
      if (answer) result.answered++;
      if (expired) result.toUpdate++;
      return [{ ...question, answer, expired }];
    });
    if (!questions.length) continue;
    const members = new Set<string>(keys);
    // The view orders factors by descending magnitude, breaking ties by key.
    const partFactors = factors.filter(f => f.lifestyle && members.has(questionKey(f.key)));
    result.total += questions.length;
    result.parts.push({
      key, title, questions, years: sumYears(partFactors),
      ...(key !== "health" && { young: line(partFactors.find(f => f.years < 0)), aging: line(partFactors.find(f => f.years > 0)) }),
    });
  }
  result.years = sumYears(result.parts);
  return result.total ? result : null;
}
