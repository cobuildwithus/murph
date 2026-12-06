import type { CommitmentDetail, Idea, Reminders, ThisWeekRow } from "../contract";
import { distance, offset } from "../engine/model";
import {
  at, count, dateLabel, easier, goalPhrase, goalTitle, hint, idea, ideaKeys, isIdea, mondayOf, pageTitle, progressPhrase, rowTitle,
  thousands, upper, week, type Facts, type IdeaKey, type Spec, type Watch,
} from "./catalog";

/** The Health page's commitments, worked out from what's stored and the private daily facts. No storage here. */

export interface Commitment {
  id: string;
  spec: Spec;
  startedOn: string;
  endsOn: string | null;
  pausedUntil: string | null;
  taps: Set<string>;
}
const watchNames: Record<Watch, { name: string; your: string; metric: "restingHeartRate" | "steps" | "sleep" | "hrv" }> = {
  rhr: { name: "Resting heart rate", your: "your resting heart rate", metric: "restingHeartRate" },
  steps: { name: "Daily steps", your: "your daily steps", metric: "steps" },
  sleep: { name: "Sleep", your: "your sleep", metric: "sleep" },
  hrv: { name: "HRV", your: "your HRV", metric: "hrv" },
};
function format(watch: Watch, value: number) {
  if (watch === "rhr") return `${Math.round(value)} bpm`;
  if (watch === "steps") return thousands(value);
  if (watch === "hrv") return `${Math.round(value)} ms`;
  const minutes = Math.round(value);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
const step: Record<Watch, number> = { rhr: 1, steps: 300, sleep: 10, hrv: 2 };

function average(facts: Facts, watch: Watch, end: string, days: number) {
  const values = Array.from({ length: days }, (_, n) => at(facts[watch], facts, offset(end, -n))).filter(
    (v): v is number => v !== null,
  );
  return values.length >= Math.min(3, days) ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
/** The number a commitment watches now, and how it moved since the commitment began. */
function watched(facts: Facts | null, watch: Watch | null, startedOn: string, today: string, asOf = facts && (facts.asOf < today ? facts.asOf : today)): CommitmentDetail["watch"] {
  if (!facts || !watch || !asOf) return null;
  // Today's steps aren't finished.
  const now = average(facts, watch, watch === "steps" && asOf === today ? offset(asOf, -1) : asOf, 7);
  if (now === null) return null;
  const { name, metric } = watchNames[watch];
  const base = average(facts, watch, offset(startedOn, -1), 14);
  const value = format(watch, now);
  if (base === null || distance(asOf, startedOn) < 7) return { metric, name, value, words: "starting point", better: null };
  const change = now - base;
  if (Math.abs(change) < step[watch]) return { metric, name, value, words: `no change since ${dateLabel(startedOn)}`, better: null };
  const better = watch === "rhr" ? change < 0 : change > 0;
  const amount = Math.round(Math.abs(change)).toLocaleString("en-US");
  const changes = { rhr: `RHR down ${amount} bpm`, steps: `Steps up ${amount}`, sleep: `Sleep up ${amount} min`, hrv: `HRV up ${amount} ms` };
  return {
    metric, name, value,
    words: `${change < 0 ? "down" : "up"} from ${format(watch, base).replace(/ (bpm|ms)$/, "")} on ${dateLabel(startedOn)}`,
    better, ...(better && { soFar: changes[watch] }),
  };
}

function isPaused(item: Commitment, today: string) {
  return item.pausedUntil !== null && item.pausedUntil > today;
}

function todayProgress(facts: Facts | null, key: IdeaKey, today: string) {
  if (key === "steps" && facts) {
    const steps = at(facts.steps, facts, today);
    if (steps !== null) return `${steps.toLocaleString("en-US")} so far`;
  }
  const meters = key === "runs" && facts?.runMeters?.[today];
  if (!meters || meters <= 0) return undefined;
  const miles = Math.round(meters / 1609.344 * 10) / 10;
  return miles === 0 ? "Under 0.1 miles today" : `${miles} ${miles === 1 ? "mile" : "miles"} today`;
}

export function commitmentRows(items: Commitment[], facts: Facts | null, today: string): ThisWeekRow[] {
  return items.map((item) => {
    const { spec } = item;
    const monday = mondayOf(today);
    const { count: done, done: days } = week(facts, spec, monday, item.taps);
    const def = idea(spec.idea);
    const softer = easier(spec);
    const progressToday = todayProgress(facts, spec.idea, today);
    const paused = isPaused(item, today);
    const watch = paused ? null : watched(facts, def.watches, item.startedOn, today);
    return {
      kind: "commitment" as const,
      id: item.id,
      idea: spec.idea,
      title: rowTitle(spec),
      icon: def.icon,
      count: done,
      goal: spec.goal,
      text: paused ? "Paused" : `${done} of ${spec.goal}`,
      progress: Math.min(1, done / spec.goal),
      paused,
      tap: def.counter === "tap",
      doneToday: days[distance(today, monday)],
      ...(softer && { easier: goalTitle(softer) }),
      ...(item.endsOn && { endsOn: item.endsOn }),
      ...(progressToday && { today: progressToday }),
      watch: watch?.better ? { text: `${watch.name} ${watch.value.replace(/ bpm$/, "")}`, words: watch.words, soFar: watch.soFar } : null,
    };
  });
}

function planTexts(key: IdeaKey, offer: { goal: number; last: number | null }) {
  const unit = idea(key).unit;
  return {
    last: offer.last,
    goal: offer.goal,
    lastText: offer.last === null ? null : count(offer.last, unit),
    goalText: count(offer.goal, unit),
  };
}

/** The texts as reminderText writes them, for a week behind by Thursday. */
function sampleTexts(spec: Spec, last: number | null) {
  const behind = Math.max(0, Math.ceil((spec.goal * 3) / 7) - 1);
  return {
    monday: `New week: ${goalPhrase(spec)}${last ? ` (${last} last week)` : ""}.`,
    thursday: `Halfway through the week: ${progressPhrase(spec, behind)} so far.`,
  };
}

/** Murph's ideas the member hasn't started or put off, the ones worth the most first. */
export function commitmentIdeas(facts: Facts | null, items: Commitment[], later: ReadonlySet<IdeaKey>): Idea[] {
  const taken = new Set(items.map((i) => i.spec.idea));
  const offers = facts?.offers ?? ideaKeys.flatMap((key) => {
    const goal = (idea(key) as { goal?: number }).goal;
    return goal ? [{ idea: key, goal, threshold: null, weeks: null, last: null }] : [];
  });
  return offers
    .filter((o): o is typeof o & { idea: IdeaKey } => isIdea(o.idea) && !taken.has(o.idea) && !later.has(o.idea))
    .sort((a, b) => (b.weeks ?? 0) - (a.weeks ?? 0))
    .map((offer) => {
      const def = idea(offer.idea);
      const now = def.watches && facts ? average(facts, def.watches, facts.asOf, 7) : null;
      return {
        key: offer.idea,
        title: def.title,
        icon: def.icon,
        hint: hint(offer as Spec),
        weeks: offer.weeks,
        good: def.good,
        plan: planTexts(offer.idea, offer),
        counts: def.counter === "tap" ? `Tap Done each ${def.unit[1]}` : def.counter === "runs" ? "Your phone or watch counts it" : "Your watch counts it",
        watches: now !== null && def.watches && def.counter === "tap"
          ? `Murph watches ${watchNames[def.watches].your}: ${format(def.watches, now)} now` : null,
        texts: sampleTexts(offer as Spec, def.counter === "tap" ? null : offer.last),
      };
    });
}

export function finishedGoal(item: Commitment, facts: Facts | null, endsOn: string, today: string) {
  const first = mondayOf(item.startedOn);
  const weeks = Math.floor(distance(endsOn, first) / 7) + 1;
  let total = 0;
  for (let n = 0; n < weeks; n++) {
    total += week(facts, item.spec, offset(first, 7 * n), item.taps).count;
  }
  const def = idea(item.spec.idea);
  const watch = watched(facts, def.watches, item.startedOn, today, endsOn)?.soFar;
  return { ...(facts || def.counter === "tap" ? { total } : {}), label: def.unit[total === 1 ? 1 : 0], weeks, ...(watch && { watch }) };
}

function weekHistory(item: Commitment, facts: Facts | null, monday: string) {
  const first = [mondayOf(item.startedOn), offset(monday, -35)].sort().at(-1)!;
  return Array.from({ length: distance(monday, first) / 7 + 1 }, (_, n) => {
    const start = offset(first, 7 * n);
    return { label: dateLabel(start), count: week(facts, item.spec, start, item.taps).count };
  });
}

export function commitmentDetail(item: Commitment, facts: Facts | null, today: string, reminders: Reminders): CommitmentDetail {
  const { spec } = item;
  const def = idea(spec.idea);
  const ended = item.endsOn && item.endsOn < today ? item.endsOn : null;
  const displayDay = ended ?? today;
  const monday = mondayOf(displayDay);
  const now = week(facts, spec, monday, item.taps);
  const index = distance(displayDay, monday);
  const marks = now.done.map((hit, i) => (hit ? "done" : i === index ? "today" : "rest") as "done" | "today" | "rest");
  const weeks = weekHistory(item, facts, monday);
  const minutes = def.counter === "zone2";
  const watch = watched(facts, def.watches, item.startedOn, today, ended ?? undefined);
  const softer = easier(spec);
  return {
    id: item.id,
    idea: spec.idea,
    title: pageTitle(spec),
    icon: def.icon,
    hint: hint(spec),
    figure: minutes
      ? { big: `${now.count} min`, small: `of ${spec.goal} this week` }
      : { big: `${now.count} of ${spec.goal}`, small: def.unit[0] === "runs" || def.unit[0] === "sessions" ? "this week" : `${def.unit[0]} this week` },
    days: def.counter === "steps" ? null : marks,
    bars: def.counter === "steps" && facts
      ? {
        values: Array.from({ length: 7 }, (_, n) => (n <= index ? at(facts.steps, facts, offset(monday, n)) : null)),
        line: spec.threshold ?? 0,
        lineText: thousands(spec.threshold ?? 0),
        today: index,
      }
      : null,
    weeks,
    goal: spec.goal,
    watch,
    ...(item.endsOn && { endsOn: item.endsOn }),
    ...(ended && { finished: finishedGoal(item, facts, ended, today) }),
    gain: spec.weeks,
    tap: def.counter === "tap",
    doneToday: item.taps.has(today),
    paused: isPaused(item, today) ? `Paused until ${dateLabel(item.pausedUntil!)}` : null,
    easier: softer && goalTitle(softer),
    reminders,
    share: now.count > 0 || weeks.length > 1 ? `${upper(progressPhrase(spec, now.count))} this week` : null,
  };
}

