import { distance, offset } from "../engine/model";

/** A number Murph watches while a commitment runs. */
export type Watch = "rhr" | "steps" | "sleep" | "hrv";
type Counter = "zone2" | "runs" | "lifts" | "steps" | "bedtime" | "tap";

interface Idea {
  title: string;
  icon: string;
  hint: string;
  counter: Counter;
  /** The weekly count's word, plural then singular. */
  unit: [string, string];
  /** Tap ideas start at a fixed goal; the rest step up from last week. */
  goal?: number;
  watches: Watch | null;
  /** What it's for, when the age can't price it. */
  good: string;
}

/** Murph's ideas, in the order it offers them when none can be priced. */
export const ideas = {
  zone2: {
    title: "Zone 2 cardio", icon: "cardio", counter: "zone2", unit: ["min", "min"], watches: "rhr", good: "For your heart",
    hint: "Easy cardio you can still talk through: a jog, a ride, a brisk walk uphill.",
  },
  runs: {
    title: "Runs", icon: "run", counter: "runs", unit: ["runs", "run"], watches: "rhr", good: "For your heart",
    hint: "Runs recorded on your phone or watch.",
  },
  strength: {
    title: "Strength", icon: "lifts", counter: "lifts", unit: ["sessions", "session"], watches: null, good: "For strength",
    hint: "Weights, bands or body weight. Record it as a strength workout on your watch.",
  },
  steps: {
    title: "Daily steps", icon: "steps", counter: "steps", unit: ["days", "day"], watches: "steps", good: "For your heart",
    hint: "",
  },
  bedtime: {
    title: "Earlier bedtime", icon: "bedtime", counter: "bedtime", unit: ["nights", "night"], watches: "sleep",
    good: "For sleep", hint: "",
  },
  noDrinks: {
    title: "No drinks on weeknights", icon: "alcohol", counter: "tap", unit: ["nights", "night"], goal: 3,
    watches: "sleep", good: "For sleep", hint: "Nothing to drink on a night before work.",
  },
  glasses: {
    title: "Red light glasses", icon: "glasses", counter: "tap", unit: ["nights", "night"], goal: 4, watches: "sleep",
    good: "For sleep", hint: "Wear them for the hour before bed.",
  },
  sauna: {
    title: "Sauna", icon: "sauna", counter: "tap", unit: ["sessions", "session"], goal: 2, watches: "rhr",
    good: "For your heart", hint: "15 to 20 minutes, with water after.",
  },
  daylight: {
    title: "Morning daylight", icon: "sun", counter: "tap", unit: ["mornings", "morning"], goal: 4, watches: "sleep",
    good: "For sleep", hint: "10 minutes outside within an hour of waking.",
  },
  breathing: {
    title: "Breathing", icon: "meditation", counter: "tap", unit: ["days", "day"], goal: 4, watches: "hrv",
    good: "For recovery", hint: "10 minutes of slow breathing.",
  },
} satisfies Record<string, Idea>;

export type IdeaKey = keyof typeof ideas;
export const ideaKeys = Object.keys(ideas) as IdeaKey[];
export function isIdea(value: unknown): value is IdeaKey {
  return typeof value === "string" && Object.hasOwn(ideas, value);
}
export function idea(key: IdeaKey): Idea {
  return ideas[key];
}

/** What the member agreed to: sealed at rest. */
export interface Spec {
  idea: IdeaKey;
  goal: number;
  /** Steps a day must reach, or the bedtime in minutes after noon. */
  threshold: number | null;
  /** Weeks younger the model priced for keeping it. */
  weeks: number | null;
}

/** Daily series from the member's private data, oldest first from `from`. Null is a day with no reading. */
export interface Facts {
  asOf: string;
  from: string;
  steps: (number | null)[];
  rhr: (number | null)[];
  sleep: (number | null)[];
  hrv: (number | null)[];
  /** Minutes in heart-rate zone 2 from recorded workouts. */
  zone2: (number | null)[];
  /** When sleep began, in minutes after noon. */
  bedtime: (number | null)[];
  runs: string[];
  timedRuns?: import("./runs").TimedRun[];
  runMeters?: Record<string, number>;
  lifts: string[];
  /** A watch recorded a workout in the last four weeks. */
  workouts: boolean;
  offers: Offer[];
}

export interface Offer extends Spec {
  /** Last week's count in the same unit, for the step up. */
  last: number | null;
}

export function at(series: (number | null)[], facts: Pick<Facts, "from">, date: string) {
  const i = distance(date, facts.from);
  return i >= 0 && i < series.length ? series[i] : null;
}
export function mondayOf(date: string) {
  return offset(date, -((new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7));
}

const round = (n: number, to: number) => Math.round(n / to) * to;

/** "8k", "6.4k". */
export function thousands(n: number) {
  const k = Math.round(n / 100) / 10;
  return (Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)) + "k";
}
/** Minutes after noon as a clock time: "11", "11:30", "midnight", "12:30". */
export function clock(minutesAfterNoon: number) {
  const total = (minutesAfterNoon + 720) % 1440;
  if (total === 0) return "midnight";
  const hour = Math.floor(total / 60) % 12 || 12,
    minute = total % 60;
  return minute ? `${hour}:${String(minute).padStart(2, "0")}` : String(hour);
}
export function count(n: number, [many, one]: [string, string]) {
  return `${n} ${n === 1 ? one : many}`;
}
export function dateLabel(date: string) {
  return new Date(date + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** The row's name on the page: "2 runs", "45 min of zone 2", "8k steps". */
export function rowTitle(spec: Spec) {
  const { goal, threshold } = spec;
  switch (spec.idea) {
    case "zone2": return `${goal} min of zone 2`;
    case "runs": return count(goal, ["runs", "run"]);
    case "strength": return count(goal, ["strength sessions", "strength session"]);
    case "steps": return `${thousands(threshold ?? 0)} steps`;
    case "bedtime": return `In bed by ${clock(threshold ?? 660)}`;
    default: return ideas[spec.idea].title;
  }
}
/** The detail page's title: "2 runs a week", "8k steps on 5 days". */
export function pageTitle(spec: Spec) {
  switch (spec.idea) {
    case "runs":
    case "strength": return rowTitle(spec) + " a week";
    case "steps": return `${rowTitle(spec)} on ${spec.goal} days`;
    case "zone2": return ideas.zone2.title;
    default: return rowTitle(spec);
  }
}
/** In a text: "45 min of zone 2", "red light glasses on 4 nights". */
export function goalPhrase(spec: Spec) {
  const unit = ideas[spec.idea].unit;
  switch (spec.idea) {
    case "zone2":
    case "runs":
    case "strength": return rowTitle(spec);
    case "steps": return `${thousands(spec.threshold ?? 0)} steps on ${spec.goal} days`;
    case "bedtime": return `in bed by ${clock(spec.threshold ?? 660)} on ${count(spec.goal, unit)}`;
    case "noDrinks": return `no drinks on ${count(spec.goal, ["weeknights", "weeknight"])}`;
    case "sauna": return count(spec.goal, ["sauna sessions", "sauna session"]);
    default: return `${ideas[spec.idea].title.toLowerCase()} on ${count(spec.goal, unit)}`;
  }
}
/** The whole goal, as Make it easier offers it: "1 run a week", "Red light glasses on 3 nights". */
export function goalTitle(spec: Spec) {
  const weekly = spec.idea === "zone2" || spec.idea === "runs" || spec.idea === "strength" || spec.idea === "sauna";
  return upper(goalPhrase(spec) + (weekly ? " a week" : ""));
}
export function upper(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
/** Where the week stands, in a text: "10 of 45 min of zone 2", "red light glasses on 1 of 4 nights". */
export function progressPhrase(spec: Spec, done: number) {
  const unit = ideas[spec.idea].unit;
  switch (spec.idea) {
    case "zone2": return `${done} of ${spec.goal} min of zone 2`;
    case "runs":
    case "strength":
    case "sauna": return `${done} of ${goalPhrase(spec)}`;
    case "steps": return `${done} of ${spec.goal} days at ${thousands(spec.threshold ?? 0)} steps`;
    case "bedtime": return `${done} of ${spec.goal} nights in bed by ${clock(spec.threshold ?? 660)}`;
    case "noDrinks": return `${done} of ${count(spec.goal, ["dry weeknights", "dry weeknight"])}`;
    default: return `${ideas[spec.idea].title.toLowerCase()} on ${done} of ${count(spec.goal, unit)}`;
  }
}
/** "a, b and c" */
export function list(items: string[]) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** The plan page's line under the title, with the member's own number. */
export function hint(spec: Spec) {
  if (spec.idea === "steps") return `Days with ${thousands(spec.threshold ?? 0)} steps or more.`;
  if (spec.idea === "bedtime") return `Nights asleep by ${clock(spec.threshold ?? 660)}.`;
  return ideas[spec.idea].hint;
}

export type DayMark = "done" | "today" | "rest";

/** One week of a commitment: its count and which days counted. */
export function week(facts: Facts | null, spec: Spec, monday: string, taps: ReadonlySet<string>, startedOn?: string) {
  const counter = ideas[spec.idea].counter;
  let total = 0;
  const done = Array.from({ length: 7 }, (_, n) => {
    const date = offset(monday, n);
    if (startedOn && date < startedOn) return false;
    if (counter === "tap") return taps.has(date) ? (total++, true) : false;
    if (!facts) return false;
    if (counter === "zone2") {
      const minutes = Math.round(at(facts.zone2, facts, date) ?? 0);
      total += minutes;
      return minutes > 0;
    }
    if (counter === "runs") {
      const runs = facts.runs.filter((d) => d === date).length;
      total += runs;
      return runs > 0;
    }
    const hit = counter === "lifts" ? facts.lifts.includes(date)
      : counter === "steps" ? (at(facts.steps, facts, date) ?? -1) >= (spec.threshold ?? Infinity)
      : (at(facts.bedtime, facts, date) ?? Infinity) <= (spec.threshold ?? -1);
    if (hit) total++;
    return hit;
  });
  return { count: total, done };
}

/** Last week's count and this week's step up, or null when Murph can't count it or it's already done. */
export function stepUp(key: IdeaKey, facts: Facts): Omit<Offer, "weeks"> | null {
  const def = ideas[key] as Idea;
  if (def.counter === "tap") return { idea: key, goal: def.goal!, threshold: null, last: null };
  const lastMonday = offset(mondayOf(facts.asOf), -7);
  const recent = (series: (number | null)[], days: number) =>
    Array.from({ length: days }, (_, n) => at(series, facts, offset(facts.asOf, -1 - n))).filter((v): v is number => v !== null);
  const last = (spec: Spec) => week(facts, spec, lastMonday, new Set()).count;
  switch (def.counter) {
    case "zone2": {
      if (!recent(facts.zone2, 28).length) return null;
      const before = last({ idea: key, goal: 0, threshold: null, weeks: null });
      if (before >= 300) return null;
      return { idea: key, goal: Math.min(300, Math.max(30, Math.ceil((before + 15) / 5) * 5)), threshold: null, last: before };
    }
    case "runs": {
      if (!facts.workouts && !facts.runs.some(day => day >= offset(facts.asOf, -28) && day <= facts.asOf)) return null;
      const before = last({ idea: key, goal: 0, threshold: null, weeks: null });
      return before >= 5 ? null : { idea: key, goal: before + 1, threshold: null, last: before };
    }
    case "lifts": {
      if (!facts.workouts && !facts.lifts.length) return null;
      const weeks = [1, 2, 3, 4].map((n) => week(facts, { idea: key, goal: 0, threshold: null, weeks: null },
        offset(mondayOf(facts.asOf), -7 * n), new Set()).count);
      if (weeks.filter((n) => n >= 2).length >= 3 || weeks[0] >= 3) return null;
      return { idea: key, goal: weeks[0] + 1, threshold: null, last: weeks[0] };
    }
    case "steps": {
      const days = recent(facts.steps, 14);
      if (days.length < 7) return null;
      const usual = median(days);
      if (usual >= 12000) return null;
      const threshold = Math.min(12000, Math.max(5000, Math.ceil((usual + 1000) / 1000) * 1000));
      return { idea: key, goal: 5, threshold, last: last({ idea: key, goal: 5, threshold, weeks: null }) };
    }
    case "bedtime": {
      const nights = recent(facts.bedtime, 14);
      if (nights.length < 7) return null;
      const usual = median(nights);
      // Asleep by 10 already: nothing to move.
      if (usual <= 600) return null;
      const threshold = Math.min(750, Math.max(570, Math.floor((usual - 30) / 30) * 30));
      const before = last({ idea: key, goal: 0, threshold, weeks: null });
      return { idea: key, goal: Math.min(7, Math.max(3, before + 1)), threshold, last: before };
    }
  }
}

/** One step down: a goal the member can keep, or null at the floor. */
export function easier(spec: Spec): Spec | null {
  const next = { ...spec };
  if (spec.idea === "zone2") next.goal = round(spec.goal - 15, 5);
  else if (spec.idea === "steps") next.threshold = (spec.threshold ?? 0) - 1000;
  else if (spec.idea === "bedtime") next.threshold = (spec.threshold ?? 0) + 30;
  else next.goal = spec.goal - 1;
  const ok = next.goal >= (spec.idea === "zone2" ? 15 : 1) &&
    (spec.idea !== "steps" || (next.threshold ?? 0) >= 3000) &&
    (spec.idea !== "bedtime" || (next.threshold ?? 0) <= 780);
  return ok ? { ...next, weeks: null } : null;
}

export function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b),
    mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
