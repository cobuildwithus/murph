import { habitQuestionsV1 } from "@murphai/contracts";
import { quitPeriod } from "./engine/observations";
import { habitSpec } from "./engine/habit-catalog";
import { ageAt } from "./engine";
import { readCompanionClientInfo } from "../companion/client-info";
import type { Bundle, YouView } from "./contract";
import type { YouInputs } from "./evidence";
import { ambiguousBirthYear, coef, effectiveAnswer, eligible, lookup, model, type Rows } from "./engine/model";

type Question = YouView["questions"][number];
const options = (...pairs: [string, string][]) => pairs.map(([value, label]) => ({ value, label }));
const yesNo = options(["yes", "Yes"], ["no", "No"], ["unsure", "Not sure"]);
const questions: Record<string, Question> = {
  eligibility: { key: "ageEligibility", text: "Does pregnancy or recovery after childbirth apply to you now?",
    options: options(["pregnant", "Currently pregnant"], ["postpartum", "Gave birth in the past 180 days"], ["neither", "Neither"]) },
  smoking: { key: "smoking", text: "Have you smoked at least 100 cigarettes in your life? If so, do you smoke now?",
    options: options(["never", "Fewer than 100"], ["former", "100 or more and stopped"], ["current", "100 or more and smoke now"], ["unsure", "Not sure"]) },
  quitDate: { key: "quitDate", text: "When did you last stop smoking cigarettes and stay stopped?", inputKind: "date", precision: "month", options: [] },
  alcohol: { key: "alcoholDrinksPerWeek", text: "How many standard drinks are typical for you in a week?", hint: model.feeds.drink_hint, inputKind: "number", unit: "standard drinks per week", min: 0, max: 150, options: [] },
  disease: { key: "seriousDisease", text: "Has a doctor ever told you that you had heart failure, a heart attack, a stroke or cancer?", options: yesNo },
  diabetes: { key: "diabetes", text: "Have you been diagnosed with diabetes outside of pregnancy?", options: yesNo },
  health: { key: "selfRatedHealth", text: "How would you rate your overall health?",
    options: options(["excellent", "Excellent"], ["veryGood", "Very good"], ["good", "Good"], ["fair", "Fair"], ["poor", "Poor"]) },
  whoopZones: { key: "whoopZones", text: "Are your WHOOP heart rate zones set to the standard ranges?",
    options: options(["yes", "Yes"], ["no", "No"], ["notSure", "Not sure"]) },
};

export const coreLifestyleQuestions = {
  smoking: questions.smoking, quitDate: questions.quitDate, alcoholDrinksPerWeek: questions.alcohol,
};

export const healthQuestions = {
  selfRatedHealth: questions.health, seriousDisease: questions.disease, diabetes: questions.diabetes,
  ageEligibility: questions.eligibility, whoopZones: questions.whoopZones,
};

export function quizHealthQuestions(input: YouInputs, rows: Rows, eligibilityOnly: boolean): Question[] {
  if (!input.hasAnswerProjection) return [];
  if (eligibilityOnly) return [questions.eligibility];
  const result = [];
  for (const key of ["health", "disease", "diabetes"] as const) {
    if (!rows[key] || input.answers?.has(questions[key].key)) result.push(questions[key]);
  }
  if (input.evidence.profile.sex === "female") result.push(questions.eligibility);
  if (input.hasRecentWhoop || input.needsWhoopAnswer) result.push(questions.whoopZones);
  return result;
}

const habitOrder = [
  "usual_pace", "coffee_cups", "tea_cups", "cycle_commute", "cycle_participation", "racquet_sport",
  "swim_participation", "aerobics_participation", "home_stairs", "sitting_hours", "exercise_last_week", "weekly_group_activity",
  "nut_frequency", "yogurt_frequency", "olive_oil", "table_salt", "fruit_juice", "tv_hours", "sleep_initiation",
  "early_waking", "nonrestorative_sleep", "daytime_sleepiness", "habitual_nap", "natural_teeth", "living_alone",
  "visit_frequency", "volunteer_hours", "loneliness", "other_tobacco", "passive_smoke",
  "chewing_change", "widespread_pain", "menopause", "fried_chicken", "fried_seafood", "lifting_frequency",
] as const satisfies readonly (keyof typeof habitQuestionsV1)[];

export function eligibleHabits(input: YouInputs) {
  const { whole } = ageAt(input.evidence, input.asOf, input.asOf);
  const sex = input.evidence.profile.sex;
  return habitOrder.filter(key => {
    const q = habitSpec(key)!;
    const spec = lookup(model.evidence.factors, key);
    const ages = q.ask_ages ?? spec?.ages ?? q.ages!;
    const sexes = spec && "sexes" in spec ? spec.sexes : q.sexes;
    return Object.keys(q.options).length > 0 && !ambiguousBirthYear(input.evidence.profile, input.asOf, ages[0])
      && whole >= ages[0] && whole <= ages[1] && (!sexes || sexes.some(value => value === sex));
  });
}

export function habitQuestion(key: keyof typeof habitQuestionsV1): Question {
  const q = habitSpec(key)!;
  const text = q.question.replace(/\babout (?=245 g|28 g)/, "");
  return { key, text, ...(q.hint && { hint: q.hint }),
    inputKind: "options", options: Object.keys(q.options).map(value => ({ value, label: value })) };
}

export function currentChoice(input: YouInputs, rows: Rows, key: string) {
  const saved = input.answers?.get(key);
  if (!saved || saved.expired) return null;
  if (key === "quitDate") {
    const period = quitPeriod(saved.value, saved.date);
    if (!period || period.latest !== rows.smoking?.quit) return null;
  }
  return saved.value;
}

function availableQuestions(input: YouInputs, rows: Rows, paused: boolean): Question[] {
  const history = (input.evidence.checkins ?? []).filter(r => r.answerKey && eligible(r, input.asOf));
  if (history.some(r => r.reported_at === input.asOf)) return [];
  const answers = history.filter(r => effectiveAnswer(r, input.asOf));
  const answered = new Set(answers.map(r => r.answerKey));
  const candidates: Question[] = [];
  if (input.hasAnswerProjection) {
    if (answers.some(r => r.pregnant || r.postpartum)) return [questions.eligibility];
    if (paused) return [];
    if (input.evidence.profile.sex === "female") candidates.push(questions.eligibility);
    if (currentChoice(input, rows, "smoking") === "former") candidates.push(questions.quitDate);
    // The scorer uses squared joint coefficients for the uncertainty of missing factors.
    const factors = ["smoking", "health", "disease", "diabetes", "alcohol"]
      .filter(key => !rows[key]).sort((a, b) => Math.abs(coef[b]) - Math.abs(coef[a]));
    candidates.push(...factors.map(key => questions[key]));
  }
  if (!paused && input.needsWhoopAnswer) candidates.push(questions.whoopZones);
  if (!paused && input.hasHabitQuestions) candidates.push(...eligibleHabits(input).map(habitQuestion));
  return candidates.filter(q => habitSpec(q.key) || Object.hasOwn(coreLifestyleQuestions, q.key)
    ? currentChoice(input, rows, q.key) === null : !answered.has(q.key));
}

export function dailyQuestions(input: YouInputs, rows: Rows, paused = false, previous?: Bundle) {
  const candidates = availableQuestions(input, rows, paused);
  const prior = previous?.you.asOf === input.asOf ? previous : undefined;
  // Once shown, each client keeps its question for the day only while it remains a candidate.
  function first(choices: Question[], shown?: Question[]) {
    return (shown ? choices.filter(q => q.key === shown[0]?.key) : choices).slice(0, 1);
  }
  return {
    questions: first(candidates, prior?.you.questions),
    optionQuestions: first(candidates.filter(q => q.options.length > 0), prior?.optionQuestions ?? prior?.you.questions),
  };
}

const TYPED_QUESTIONS_IOS_BUILD = 128;

export function questionsForClient(views: Pick<Bundle, "you" | "optionQuestions">, headers?: Headers) {
  const client = headers && readCompanionClientInfo(headers);
  if (client?.platform === "ios" && Number(client.build) >= TYPED_QUESTIONS_IOS_BUILD) return views.you.questions;
  return (views.optionQuestions ?? views.you.questions).filter(q => q.options.length > 0);
}
