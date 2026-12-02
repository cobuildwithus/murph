import { oneOffAnswerSchema, toLocalDayKey, type CheckInInstrument } from "@murphai/contracts";
import type { BrowserVaultEntity, BrowserVaultMetricRow } from "@murphai/query/browser-replica-client";
import { isRecord } from "../primitives";
import { day, lookup, offset, model, type Observation } from "./engine/model";
import { habitDays } from "./engine/habit-catalog";
import type { YouInputs } from "./evidence";
import { withheld } from "./views";
import { score } from "./engine";

function projectedAssessment(row: BrowserVaultEntity, from: string, asOf: string, timeZone: string) {
  const entry = row.attributes.checkIn;
  if (
    !isRecord(entry) ||
    typeof entry.date !== "string" ||
    !day(entry.date) ||
    (entry.date < from && (!isRecord(entry.response) || entry.response.instrument !== "you-answer")) ||
    entry.date > asOf ||
    !isRecord(entry.response) ||
    entry.response.instrumentVersion !== 1 ||
    !row.occurredAt
  )
    return null;
  const reported = toLocalDayKey(row.occurredAt, timeZone);
  if (reported > asOf) return null;
  return {
    response: entry.response,
    instant: Date.parse(row.occurredAt),
    value: { date: entry.date, source: "member-assessment", reported_at: reported },
  };
}

type Answer = Extract<CheckInInstrument, { instrument: "you-answer" }>["answer"];

function modelAnswer(answer: Answer): Observation {
  switch (answer.key) {
    case "ageEligibility":
      return { pregnant: answer.value === "pregnant", postpartum: answer.value === "postpartum" };
    case "whoopZones":
      return { whoop_standard_zones: answer.value === "notSure" ? null : answer.value === "yes" };
    case "smoking":
      return { smoking: answer.value };
    case "quitDate":
      return { quit_date: answer.value };
    case "alcoholDrinksPerWeek":
      return { alcohol_drinks_per_week: answer.value };
    case "diabetes":
    case "seriousDisease":
      return {
        [answer.key === "diabetes" ? "diabetes" : "serious_disease"]:
          answer.value === "unsure" ? null : answer.value === "yes",
      };
    case "selfRatedHealth":
      return { health: answer.value === "veryGood" ? "very good" : answer.value };
    default:
      return { form: "murph-habits-v1", topic: answer.key, answer: answer.value };
  }
}

function answerExpiry(answer: Answer, date: string) {
  if (answer.key === "ageEligibility" && answer.value === "postpartum")
    return offset(date, model.policy.protocol.postpartum_days + 1);
  const days = habitDays(answer.key);
  if (days != null) return offset(date, days + 1);
}

function publishedChoice(answer: Answer, date: string, asOf: string, expiry?: string) {
  // The scorer windows these observations at each scoring date and can still use their history.
  if (answer.key === "selfRatedHealth" || answer.key === "alcoholDrinksPerWeek") expiry = offset(date, model.policy.protocol.check_valid_days + 1);
  if (answer.key === "seriousDisease" || answer.key === "diabetes" || answer.key === "smoking") expiry = offset(date, model.policy.protocol.checkin_days + 1);
  return { value: answer.value, date, expired: !!expiry && expiry <= asOf };
}

export type AcceptedAnswer = { id: string; requestedAt: string; answer: Answer };

type DatedAnswer = { id: string; answer: Answer; date: string; reported: string; instant: number };

function projectAnswerHistory(answers: DatedAnswer[], asOf: string, checkins: Observation[]) {
  // A revision replaces the old answer from its reporting day onwards, including an explicit unsure.
  answers.sort((a, b) => a.answer.key.localeCompare(b.answer.key) || b.instant - a.instant);
  const choices = new Map<string, ReturnType<typeof publishedChoice>>();
  let previous: (typeof answers)[number] | undefined;
  let replacement: string | undefined;
  for (const entry of answers) {
    const { answer, date, reported } = entry;
    const first = previous?.answer.key !== answer.key;
    if (first) replacement = undefined;
    else if (previous && previous.instant !== entry.instant) replacement = previous.reported;
    const expiry = answerExpiry(answer, date);
    if (first) choices.set(answer.key, publishedChoice(answer, date, asOf, expiry));
    else if (!replacement && previous?.answer.value !== answer.value) choices.delete(answer.key);
    const until =
      replacement && expiry ? (replacement < expiry ? replacement : expiry) : (replacement ?? expiry);
    checkins.push({
      date,
      reported_at: reported,
      superseded_on: until,
      answerKey: answer.key,
      // Each quiz submission is immutable. Its server receipt instant orders same-day revisions.
      ...(answer.key === "lifting_frequency" && {
        id: entry.id, received_at: reported, revision: entry.instant,
      }),
      ...(answer.key === "seriousDisease" && { answerInstant: entry.instant }),
      source: "member-assessment",
      ...modelAnswer(answer),
    });
    previous = entry;
  }
  return choices;
}

/** The canonical projector exposes only the checked response at attributes.checkIn. */
export function assessmentInputs(rows: BrowserVaultEntity[], from: string, asOf: string, timeZone: string, accepted: readonly AcceptedAnswer[] = []) {
  const checkins: Observation[] = [],
    tests: Observation[] = [];
  const answers: DatedAnswer[] = [];
  const published = new Map<string, number>();
  for (const row of rows) {
    const assessment = projectedAssessment(row, from, asOf, timeZone);
    if (!assessment) continue;
    const { response, value } = assessment;
    const projected = row.attributes.checkIn;
    if (response.instrument === "you-answer") {
      const parsed = oneOffAnswerSchema.safeParse(response.answer);
      if (parsed.success) {
        if (isRecord(projected) && typeof projected.id === "string") published.set(projected.id, assessment.instant);
        answers.push({
          id: isRecord(projected) && typeof projected.id === "string" ? projected.id : row.id,
          answer: parsed.data,
          date: value.date,
          reported: value.reported_at,
          instant: assessment.instant,
        });
      }
    }
    if (response.instrument === "food-week" && Array.isArray(response.answers)) {
      const aliases: Record<string, string> = {
        max_occasion: "most_in_one_sitting",
        plants: "beans_nuts_seeds",
        sweet_drinks: "sweet_drinks_juice",
        seafood: "fish",
        plant_oil: "plant_oil_pct",
        packaged_days: "salty_days",
      };
      const answers = Object.fromEntries(
        response.answers.flatMap((a) =>
          isRecord(a) && typeof a.key === "string" && typeof a.value === "number"
            ? [[lookup(aliases, a.key) ?? a.key, a.value]]
            : [],
        ),
      );
      checkins.push({ ...value, food_week: { complete: true, answers } });
    }
    if (response.instrument === "combine" && response.date === value.date && Array.isArray(response.tests)) {
      tests.push(
        ...submittedTests(response.tests, {
          ...value,
          session_id: isRecord(row.attributes.checkIn) ? row.attributes.checkIn.id : row.id,
        }),
      );
    }
  }
  const pending = new Set<string>();
  for (const { id, requestedAt, answer } of accepted) {
    if (published.has(id) || pending.has(id)) continue;
    pending.add(id);
    const date = toLocalDayKey(requestedAt, timeZone);
    if (date <= asOf) answers.push({ id, answer, date, reported: date, instant: Date.parse(requestedAt) });
  }
  const choices = projectAnswerHistory(answers, asOf, checkins);
  return { checkins, tests, choices, hasPendingAnswers: pending.size > 0,
    publishedAnswerIds: [...published].sort((a, b) => b[1] - a[1]).slice(0, 128).map(([id]) => id) };
}
function submittedTests(input: unknown[], event: Observation): Observation[] {
  return input.flatMap((test) => {
    if (
      !isRecord(test) ||
      test.skipped ||
      typeof test.key !== "string" ||
      typeof test.value !== "number" ||
      !Number.isFinite(test.value)
    )
      return [];
    const stations: Record<string, [string, string]> = {
      sitting_rising: ["sit_and_rise", "points"],
      single_leg_10s: ["one_leg_balance", "s"],
      grip_strength: ["grip_strength", "kg"],
      broad_jump: ["standing_broad_jump", "cm"],
      chair_stand_30s: ["chair_stands", "reps"],
      pushups_max: ["pushups_max", "reps"],
      pullups_max: ["pullups_max", "reps"],
      squats_max: ["squats", "reps"],
      step_3min: ["step_recovery", "bpm"],
      march_2min: ["march_recovery", "count"],
    };
    const [key, unit] = lookup(stations, test.key) ?? [test.key, undefined];
    return [
      {
        ...event,
        test: key,
        value: test.value,
        unit,
        variant: test.variant,
        protocol: "murph-combine-v1",
        verified: "self",
        source: "self-report",
      },
    ];
  });
}
function pressureMetadata(row: BrowserVaultMetricRow) {
  const q = isRecord(row.context.qualifiers) ? row.context.qualifiers : {};
  return {
    source: String(row.context.provider ?? row.sourceLabel ?? "canonical-measurement"),
    setting: row.context.setting ?? q.setting,
    validated: row.context.validated ?? q.validated,
    partial: row.context.partial === true || q.partial === true,
  };
}
function pressureIdentity(r: BrowserVaultMetricRow) {
  // Canonical pairs share their event ID. Relay observations must carry an acquisition
  // instant and an identified source; day aggregates cannot establish a pair.
  return r.sourceKind === "measurement" && r.recordIds.length === 1
    ? r.recordIds[0]
    : r.sourceKind === "observation" && r.grain === "event" && r.sourceLabel
      ? "relay"
      : null;
}
export function localPressureTime(stamp: Date, timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(stamp)
    .replace(" ", "T");
}
/** A daily rollup cannot establish simultaneous readings. Use the canonical action pair identity and local time. */
export function pressureInputs(rows: BrowserVaultMetricRow[], timeZone: string): Observation[] {
  const pairs = new Map<
    string,
    {
      date: string;
      time: string;
      upper: Set<number>;
      partial: boolean;
      lower: Set<number>;
      validated: unknown;
      setting: unknown;
      source: string;
    }
  >();
  for (const r of rows) {
    const id = pressureIdentity(r);
    if (
      typeof id !== "string" ||
      !id ||
      r.comparator != null ||
      typeof r.value !== "number" ||
      !Number.isFinite(r.value) ||
      r.unit?.toLowerCase() !== "mmhg" ||
      !r.observedAt ||
      r.statistic !== "value"
    )
      continue;
    const stamp = new Date(r.observedAt);
    if (!Number.isFinite(stamp.valueOf())) continue;
    const local = localPressureTime(stamp, timeZone);
    if (day(local) !== r.date) continue;
    const { partial, ...method } = pressureMetadata(r);
    const k = JSON.stringify([id, r.observedAt, r.date, method]);
    const pair = pairs.get(k) ?? { date: r.date, time: local, upper: new Set(), lower: new Set(), partial: false, ...method };
    pair.partial ||= partial;
    (r.metricKey === "systolic-blood-pressure" ? pair.upper : pair.lower).add(r.value);
    pairs.set(k, pair);
  }
  return [...pairs.values()]
    .filter((p) => p.upper.size === 1 && p.lower.size === 1)
    .map((p) => ({
      date: p.date,
      datetime: p.time,
      ...(p.partial && { partial: true }),
      systolic: [...p.upper][0],
      diastolic: [...p.lower][0],
      unit: "mmHg",
      source: p.source,
      setting: p.setting,
      validated: p.validated,
    }));
}
/** Replays the current panel with and without this session, including after publication or retry. */
export function combineAgeEffect(
  input: YouInputs,
  id: string,
  session: Extract<CheckInInstrument, { instrument: "combine" }>,
) {
  const { evidence, asOf } = input;
  const prior = (evidence.fitness_tests ?? []).filter((row) => row.session_id !== id);
  const tests = submittedTests(session.tests, { date: session.date, session_id: id });
  const before = score({ ...evidence, fitness_tests: prior }, asOf);
  const after = score({ ...evidence, fitness_tests: [...prior, ...tests] }, asOf);
  if (
    !before ||
    !after ||
    withheld(input, asOf, before) ||
    withheld(input, asOf, after) ||
    !tests.some(
      (t) =>
        (t.test === "sit_and_rise" && after.rows.floor_rise) ||
        (t.test === "one_leg_balance" && t.value === 10 && after.rows.balance),
    )
  )
    return undefined;
  return Math.round(10 * (after.unrounded - before.unrounded)) / 10;
}
