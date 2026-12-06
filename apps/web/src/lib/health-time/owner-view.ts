import { mondayOf } from "../health-you/commitments/catalog";
import type { Spec } from "../health-you/commitments/catalog";
import { commitmentIdeas } from "../health-you/commitments/page";
import { readCommitments } from "../health-you/commitments/store";
import type { readTimePublication } from "../health-you/read";
import { estimateGoal, occurrenceId, replayWeek, storedPin, type OpenedRow } from "./earning-week";
import type { PacedPin } from "./types";
import { isObject } from "../health-you/engine/model";
import { groupedWorkouts, unreservedWorkoutGroups } from "./workout-groups";
import { weekRecordings } from "./recorder-facts";
import { weekGames } from "./game-facts";

const labels: Record<string, [string,string,string]> = {
  running: ["runs","runs","Run"], walking: ["walks","walks","Walk"], cycling: ["rides","rides","Ride"],
  hiking: ["hikes","hikes","Hike"], strength_session: ["strength","strength days","Strength"],
  steps_day: ["steps","good step days","Steps"], sleep_duration: ["sleep","nights of sleep","Sleep"],
  sri_week: ["sleep","sleep weeks","Sleep regularity"], onset_week: ["sleep","sleep weeks","Sleep timing"],
};
const label = (kind: string) => (Object.hasOwn(labels,kind) && labels[kind]) || ["other","other activities","Activity"];

function runEntry(r: OpenedRow, amount: number) {
  if (r.kind !== "occurrence") return null;
  const fact = r.settlement.state.fact;
  if (!isObject(fact) || fact.run !== true) return null;
  return { id: r.sourceId, effortAmount: amount, ...(typeof fact.method === "string" && { method: fact.method }) };
}

export function balanceView() {
  const result = { balance: 0, week: 0, today: 0, since: null as string | null,
    entries: [] as { id: number; label: string; day: string; amount: number; kind: "occurrence" | "week_seal" }[],
    groups: [] as { key: string; label: string; count: number; amount: number }[] };
  const runLines: { id: string; day: string; label: string; effortAmount: number; method?: string }[] = [];
  const groups = new Map<string, typeof result.groups[number]>();
  function group(kind: string) {
    const [key, noun] = label(kind);
    const row = groups.get(key) ?? { key, label: noun, amount: 0, count: 0 };
    groups.set(key,row);
    return row;
  }
  return { result, add(r: OpenedRow, today: string, monday: string) {
    if (r.kind === "week_pin") return;
    const amount = r.standard[1];
    result.balance += amount;
    if (r.day >= monday && r.day <= today) result.week += amount;
    if (r.day === today) result.today += amount;
    if (r.kind === "occurrence") {
      const g = group(r.class);
      g.count++;
      g.amount += amount;
    } else {
      const split = r.settlement.state.byClass;
      if (split && typeof split === "object" && !Array.isArray(split)) {
        for (const [kind, value] of Object.entries(split)) if (typeof value === "number" && value > 0) group(kind).amount += value;
      }
    }
    const run = runEntry(r,amount);
    if (run && runLines.length < 20) runLines.push({ ...run, day: r.day, label: "Run" });
    if (!amount) return;
    if (amount && (!result.since || r.day < result.since)) result.since = r.day;
    if (result.entries.length < 20) result.entries.push({ id: r.sequence, label: r.kind === "week_seal" ? "Weekly adjustment" : label(r.class)[2],
      day: r.day, amount, kind: r.kind });
  }, finish() {
    result.groups = [...groups.values()].filter(g => g.count > 0).sort((a,b) => b.amount-a.amount || a.key.localeCompare(b.key));
    return { ...result, ...(runLines.length > 0 && { runLines }) };
  } };
}

function ideaDose(offer: Spec): [kind: string, dose: number] | null {
  switch (offer.idea) {
    case "strength": return ["strength_session", 1];
    case "steps": return offer.threshold ? ["steps_day", offer.threshold] : null;
    default: return null;
  }
}

function openBooks(weeks: Map<string, OpenedRow[]>) {
  const books = new Map<string, { pin: PacedPin; catalogVersion: string; book: ReturnType<typeof replayWeek> }>();
  for (const [week, receipts] of weeks) {
    const frozen = storedPin(receipts);
    if (frozen && !receipts.some(r => r.kind === "week_seal")) books.set(week, {
      ...frozen, book: replayWeek(frozen.pin,receipts),
    });
  }
  return books;
}

type Published = NonNullable<Awaited<ReturnType<typeof readTimePublication>>>;
type CardQuote = { gameId: string; amount: number | null; plannedRun?: { movingSeconds: number; distanceMeters: number } };
type CardPlan = { kind: string; dose: number; day: string; schedule_days?: number; distanceM?: number };
export function cardQuote(plan: CardPlan, current: { pin: PacedPin; book: ReturnType<typeof replayWeek> }, pub: Pick<Published, "zones" | "stepCounts">, clock: Date) {
  const { book, pin } = current;
  const target = { ...plan, id: occurrenceId(plan.kind,plan.day), eligible_on_day: true };
  if (plan.kind === "running" && pin.version === "time-3") return null;
  if (plan.kind !== "running" || pin.lane === "sessions") return { amount: book.estimate(target)?.standard[1] ?? null };
  const provider = pin.pace_providers?.find(p => pin.workout_providers?.includes(p));
  if (plan.distanceM !== undefined && provider && pub.zones.includes(plan.day) && pin.lane === "steps_zones") {
    const planned_run = { provider, distance_m: plan.distanceM, moving_s: plan.dose*60 };
    const quote = book.estimate({ ...target,planned_run });
    return { amount: quote?.standard[1] ?? null, plannedRun: { movingSeconds: planned_run.moving_s, distanceMeters: plan.distanceM } };
  }
  const counts = pub.stepCounts.filter(s => s.day === plan.day && s.stream === pin.step_stream &&
    (pin.step_wear !== "full" || s.full) && Date.parse(s.at) <= +clock && +clock-Date.parse(s.at) <= 5*60_000);
  return { amount: book.stepCard(plan.kind,plan.dose,plan.day,counts.length === 1 ? counts[0].count : undefined)?.standard[1] ?? null };
}

export async function pendingRunLines(member: string, weeks: Map<string, OpenedRow[]>, pub: Published, clock: Date, signal: AbortSignal) {
  const candidates: ReturnType<typeof groupedWorkouts> = [];
  const dates = new Set(pub.dates), zones = new Set(pub.zones);
  for (const [week,{ pin }] of openBooks(weeks)) {
    if (pin.version !== "time-5") continue;
    const recordings = await weekRecordings(member,week,pin.zone!,clock,dates,signal,undefined,true);
    const groups = groupedWorkouts(pin,pub.workouts,recordings.facts,dates,zones,clock)
      .filter(group => group.candidate.action.kind === "running");
    candidates.push(...groups);
  }
  const pending = await unreservedWorkoutGroups(member,candidates,signal);
  return pending.map(({ candidate }) => ({
    id: candidate.sourceId, day: candidate.action.day, label: "Run", status: "pending" as const,
  }));
}

export async function ownerQuotes(member: string, today: string, clock: Date, weeks: Map<string, OpenedRow[]>,
  published: Awaited<ReturnType<typeof readTimePublication>>, signal: AbortSignal) {
  const monday = mondayOf(today);
  const rows = weeks.get(monday) ?? [];
  const cards: CardQuote[] = [];
  const ideas: Record<string, number> = {};
  if (!published?.eligible || published.asOf !== today) return { cards, ideas };
  const books = openBooks(weeks);
  const games = await weekGames(member, monday, signal, "cards");
  for (const { gameId, plan } of await games.cards(clock, day => books.get(mondayOf(day))?.catalogVersion)) {
    const current = plan && books.get(mondayOf(plan.day));
    const priced = plan && current && published.dates.includes(plan.day) ? cardQuote(plan,current,published,clock) : null;
    cards.push({ gameId, amount: null, ...priced });
  }
  const facts = published.commitments;
  const pin = books.get(monday)?.pin;
  if (pin && facts && published.dates.includes(today)) {
    const mine = await readCommitments(member,today,signal);
    for (const idea of commitmentIdeas(facts, mine.items, mine.later)) {
      const offer = facts.offers.find(o => o.idea === idea.key);
      if (!offer) continue;
      const mapped = ideaDose(offer);
      const amount = mapped && estimateGoal(pin, rows, mapped[0], mapped[1], offer.goal, today);
      if (amount !== null) ideas[idea.key] = amount;
    }
  }
  return { cards, ideas };
}
