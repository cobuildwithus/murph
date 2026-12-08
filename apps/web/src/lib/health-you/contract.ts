import { healthYouQuestionSchema as question } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { ideaKeys, type IdeaKey } from "./commitments/catalog";

const date = z.iso.date(),
  n = z.number(),
  s = z.string(),
  maybe = <T extends z.ZodType>(v: T) => v.nullish();
const person = z.object({ memberId: s, firstName: s, avatarUrl: maybe(s) });
const mark = z.enum(["done", "missed", "todo", "none"]);
const target = z.object({
  text: s,
  track: maybe(z.object({ min: n, max: n, you: n, zoneLow: maybe(n), zoneHigh: maybe(n) })),
});
/** The row's value in Murph's weekly reading six months back, or the oldest week at least four weeks back. */
/** Sent only on a row with a bar. A number needs a move of a tenth or more: a smaller drift shows as the bar's `from` alone. */
/** No direction for a yes or no answer: "from no". */
/** A change is better when it moves closer to the target. Two healthy values, or an earlier value the scale cannot place, give null. */
const factorChange = z.object({ from: s, direction: z.enum(["up", "down"]).nullable(), better: z.boolean().nullable() });
const position = n.min(0).max(1);
const factorBar = z.object({
  zones: z.array(z.object({ to: position, tone: z.enum(["off", "near", "healthy"]) })),
  you: position,
  /**
   * The member's value as the bar writes it, short enough to print under the dot: "6.9k", "36.3%", "8h 4m",
   * or a joint answer whole ("Every day, living alone"), whose end labels are its first question's answers.
   * `labels` are written the same way. Where the short text would read as another value's label, the value is
   * written whole: "10,960" beside "11k". Two numbers that round to one text are both written with the decimals that tell them
   * apart: "25.04" beside "25", "4.23" beside "4.21". A view saved before this field has none, and the
   * row's `value` stands in.
   */
  youText: s.optional(),
  /** Where a comparable earlier reading sat, however small the move. Absent when it sat on `you`. */
  from: position.optional(),
  labels: z.array(z.object({ at: position, text: s })).max(3),
  stepped: z.boolean(),
});
const factor = z.object({
  key: s,
  label: s,
  icon: s,
  group: z.enum(["sleep", "activity", "fitness", "blood", "body", "habits", "food"]),
  value: s,
  unit: maybe(s),
  target: maybe(target),
  inTarget: maybe(z.boolean()),
  change: maybe(factorChange),
  years: n,
  yearsText: s,
  list: z.enum(["needsWork", "healthy"]).optional(),
  /**
   * The reading this row reads is flagged high or low: on Murph's own range for a test that has one, else by the
   * member's own lab. The row is in Needs work and earns no years, so the app keeps it out of what keeps them young
   * and mutes its years. Absent otherwise.
   */
  labFlag: z.enum(["high", "low"]).optional(),
  gain: n.positive().nullable().optional(),
  bar: factorBar.nullable().optional(),
  lifestyle: z.literal(true).optional(),
  featured: z.boolean().default(false),
  whatItIs: s.optional(),
  whatLowersIt: s.optional(),
  rank: maybe(z.object({ percentile: n, label: s, cohort: s })),
  grade: maybe(z.enum(["A", "B", "C"])),
  detail: z.enum(["sleep", "fitness", "blood", "marker", "combine", "food", "bloodPressure", "none"]),
  markerKey: maybe(s),
  state: z.enum(["counted", "stale"]).optional(),
});
const notCounted = z.object({
  key: s,
  label: s,
  icon: s,
  action: z.enum(["combine", "foodWeek", "addBloodPressure", "connectWearable", "bloodWork", "answer"]),
  primary: z.boolean(),
});
const lifestyleSummary = z.object({ years: n, answered: n, total: n, toUpdate: n });
const lifestyleFactor = factor.pick({ key: true, label: true, years: true });
const lifestylePart = z.object({
  key: z.enum(["moving", "food", "sleep", "people", "smoking", "body", "health"]),
  title: z.enum(["Moving", "Food and drink", "Sleep", "People", "Smoking and drinks", "Body", "Health"]),
  years: n,
  young: lifestyleFactor.nullish(),
  aging: lifestyleFactor.nullish(),
  questions: z.array(question.extend({
    answer: z.object({ value: z.union([s, n]), label: s }).nullable(),
    expired: z.boolean(),
  })),
});
const finishedGoal = z.object({ total: n.optional(), label: s, weeks: n.int().positive(), watch: s.optional() });
const commitmentRow = z.object({
  kind: z.literal("commitment"),
  id: s,
  idea: s,
  /** "2 runs", "45 min of zone 2" */
  title: s,
  icon: s,
  count: n,
  goal: n,
  /** "1 of 2" */
  text: s,
  progress: n.min(0).max(1),
  paused: z.boolean(),
  tap: z.boolean().optional(),
  easier: s.optional(),
  endsOn: date.optional(),
  today: s.optional(),
  doneToday: z.boolean().optional(),
  /** Shown only once the watched number has moved the right way: "Resting heart rate 59", "down from 61 on Nov 10". */
  watch: maybe(z.object({ text: s, words: s, soFar: s.optional() })),
});
const weekRow = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("challenge"),
    gameId: s,
    title: s,
    partner: maybe(person),
    streak: maybe(n),
    days: z.array(mark).length(7),
  }),
  commitmentRow,
]);
/** Something Murph suggests taking on this week. Never the word experiment. */
const idea = z.object({
  key: s,
  title: s,
  icon: s,
  hint: s,
  /** Weeks younger if the member keeps it; null when the age can't price it. */
  weeks: n.int().positive().nullable(),
  /** What it's for, when unpriced: "For sleep". */
  good: s,
  /** The plan page: last week beside this week's step, or just this week's goal. */
  plan: z.object({ last: n.nullable(), goal: n, lastText: s.nullable(), goalText: s }),
  /** "Your watch counts it", "Tap Done each night". */
  counts: s,
  /** "Murph watches your sleep: 7h 12m now" */
  watches: maybe(s),
  /** Murph's Monday and Thursday texts for this goal, as the reminders ask shows them. */
  texts: z.object({ monday: s, thursday: s }),
});
const reminders = z.enum(["on", "off", "unasked"]);
const dayMark = z.enum(["done", "today", "rest"]);
export const commitmentDetailSchema = z.object({
  id: s,
  idea: s,
  title: s,
  icon: s,
  hint: s,
  /** "1 of 2" over "this week", or "20 min" over "of 45 this week". */
  figure: z.object({ big: s, small: s }),
  days: z.array(dayMark).length(7).nullable(),
  /** Steps: each day against its mark. */
  bars: z.object({ values: z.array(n.nullable()).length(7), line: n, lineText: s, today: n.int().min(0).max(6) }).nullable(),
  /** Oldest first, this week last. */
  weeks: z.array(z.object({ label: s, count: n })),
  goal: n,
  watch: z.object({
    metric: z.enum(["restingHeartRate", "steps", "sleep", "hrv"]),
    name: s,
    value: s,
    words: s,
    better: z.boolean().nullable(),
    soFar: s.optional(),
  }).nullable(),
  endsOn: date.optional(),
  finished: finishedGoal.optional(),
  gain: n.int().positive().nullable(),
  /** Counted by tapping Done. */
  tap: z.boolean(),
  doneToday: z.boolean(),
  paused: maybe(s),
  /** The next step down, for Make it easier: "1 run a week". */
  easier: maybe(s),
  reminders,
  share: maybe(s),
});
export type CommitmentDetail = z.infer<typeof commitmentDetailSchema>;
const series = z.array(n.nullable()).max(182);
export const commitmentFactsSchema = z.object({
  asOf: date,
  from: date,
  steps: series,
  rhr: series,
  sleep: series,
  hrv: series,
  zone2: series,
  bedtime: series,
  runs: z.array(date).max(2000),
  timedRuns: z.array(z.object({ day: date, interval: z.tuple([n, n]), meters: n.nullable() })).max(2000).optional(),
  runMeters: z.record(date, n).optional(),
  lifts: z.array(date).max(400),
  workouts: z.boolean(),
  offers: z.array(z.object({ idea: z.enum(ideaKeys as [IdeaKey, ...IdeaKey[]]), goal: n, threshold: n.nullable(), weeks: n.nullable(), last: n.nullable() })).max(20),
});
const age = z.object({ value: n, real: n, gap: n, low: n, high: n });
const stale = z.object({ since: s, text: s });
export const youViewSchema = z.object({
  version: s,
  asOf: date,
  state: z.enum(["ready", "building", "paused", "unavailable"]),
  profile: person,
  stale: maybe(stale),
  building: maybe(z.object({ have: n, need: n, text: s })),
  paused: maybe(z.object({ text: s })),
  age: maybe(age),
  week: maybe(
    z.object({ daysAged: n, saved: n, partial: z.boolean(), basis: maybe(z.enum(["observed", "referenceOnly"])) }),
  ),
  // Live rows only: a view saved before commitments may hold rows no reader shows any more.
  thisWeek: z.array(weekRow).catch([]),
  finished: z.array(z.object({ id: s, idea: s, title: s, icon: s, endsOn: date, finished: finishedGoal })).optional(),
  ideas: z.array(idea).default([]),
  reminders: reminders.optional(),
  factors: z.array(factor),
  notCounted: z.array(notCounted),
  questions: z.array(question),
  lifestyle: lifestyleSummary.nullish(),
});
const point = z.object({ date, value: n });
const ageDetail = age.extend({
  // Saved weeks hold Murph's last estimate that week. Only weeks before saving began are recalculated, and say so.
  history: z.array(z.object({ date, age: n, real: n, reconstructed: z.literal(true).optional() })),
  historyLabel: s,
  weeks: z.array(z.object({ weekStart: date, daysAged: n, basis: maybe(z.enum(["observed", "referenceOnly"])) })),
  events: z.array(
    z.object({
      date,
      kind: z.enum(["bloodWork", "combine", "foodWeek", "bloodPressure"]),
      label: s,
    }),
  ),
});
const change = z.object({ key: s, label: s, icon: s, days: n });
const weekDetail = z.object({
  daysAged: n,
  saved: n,
  days: z.array(z.object({ date, label: s, aged: n })),
  helped: z.array(change),
  cost: z.array(change),
});
const section = z.object({
  title: s,
  hero: z.object({ value: s, unit: maybe(s), years: n }),
  chart: maybe(z.object({ kind: z.enum(["trend", "bars"]), points: z.array(point), unit: s })),
  factors: z.array(factor),
  notCounted: z.array(notCounted),
  tiles: z.array(z.object({ label: s, value: s })),
  question: maybe(question),
});
// Normal is inside the range the result is read against; null means there was no flag and no range to read.
const labFlag = z.enum(["high", "low", "normal"]).nullable();
/** The lab printed the result past `value`: "<0.2" is a value below 0.2. Absent for an exact result. */
const comparator = z.enum(["<", "<=", ">", ">="]).optional();
/**
 * Murph worked `value` out from other results, such as eGFR from a newer creatinine, and the row that opens the
 * result shows the same value. No lab printed it; its flag and range are the latest lab report's range for that test.
 */
const workedOut = z.literal(true).optional();
/**
 * The value as every screen writes it, its comparator included: "0.85", "250", "<0.2". The row that opens the
 * result writes its value the same way. Absent on a view saved before it.
 */
const valueText = s.optional();
const markerSummary = z.object({ key: s, label: s, value: n, valueText, unit: s, flag: labFlag, comparator, workedOut });
const blood = z.object({
  latest: maybe(date),
  years: n,
  factors: z.array(factor),
  notCounted: z.array(notCounted),
  unchanged: z.array(markerSummary),
  worthALook: z.array(markerSummary),
  all: z.object({
    inRange: n,
    total: n,
    systems: z.array(z.object({ name: s, markers: z.array(markerSummary) })),
  }),
});
const marker = z.object({
  key: s,
  label: s,
  value: n,
  valueText,
  unit: s,
  // Defaults let a cache written before these fields still say the view was ready.
  flag: labFlag.default(null),
  comparator,
  workedOut,
  /**
   * The range the latest reading is read against, in its unit; one side can be open. `source: "murph"` marks a
   * range of Murph's: its own for a test that has one, whatever the lab printed, or its typical adult range, sent
   * when the lab gave none. Without it the range is the reporting lab's own.
   */
  labRange: z.object({ low: n.nullable(), high: n.nullable(), unit: s, source: z.literal("murph").optional() })
    .nullable().default(null),
  years: maybe(n),
  target: maybe(target),
  history: z.array(point),
  whatItIs: s.optional(),
  whatLowersIt: s.optional(),
  whatRaisesIt: s.optional(),
});
export const bundleSchema = z.object({
  you: youViewSchema,
  optionQuestions: z.array(question).optional(),
  age: ageDetail.nullable(),
  week: weekDetail.nullable(),
  lifestyle: lifestyleSummary.extend({ parts: z.array(lifestylePart) }).nullable().default(null),
  sleep: section,
  fitness: section,
  blood,
  markers: z.record(s, marker),
  commitments: commitmentFactsSchema.nullable().default(null),
});
export type Bundle = z.infer<typeof bundleSchema>;
export type YouView = z.infer<typeof youViewSchema>;
export type Factor = z.infer<typeof factor>;
export type ThisWeekRow = z.infer<typeof weekRow>;
export type Idea = z.infer<typeof idea>;
export type Reminders = z.infer<typeof reminders>;
export type Person = z.infer<typeof person>;
