import { mondayOf } from "../health-you/commitments/catalog";
import type { Spec } from "../health-you/commitments/catalog";
import { commitmentIdeas } from "../health-you/commitments/page";
import { readCommitments } from "../health-you/commitments/store";
import type { readTimePublication } from "../health-you/read";
import { estimateGoal, occurrenceId, replayWeek, storedPin, type OpenedRow } from "./earning-week";
import type { Time3Pin } from "./types";
import { weekGames } from "./game-facts";

const labels: Record<string, [string,string,string]> = {
  running: ["runs","runs","Run"], walking: ["walks","walks","Walk"], cycling: ["rides","rides","Ride"],
  hiking: ["hikes","hikes","Hike"], strength_session: ["strength","strength days","Strength"],
  steps_day: ["steps","good step days","Steps"], sleep_duration: ["sleep","nights of sleep","Sleep"],
  sri_week: ["sleep","sleep weeks","Sleep regularity"], onset_week: ["sleep","sleep weeks","Sleep timing"],
};
const label = (kind: string) => (Object.hasOwn(labels,kind) && labels[kind]) || ["other","other activities","Activity"];

export function balanceView() {
  const result = { balance: 0, week: 0, today: 0, since: null as string | null,
    entries: [] as { id: number; label: string; day: string; amount: number; kind: "occurrence" | "week_seal" }[],
    groups: [] as { key: string; label: string; count: number; amount: number }[] };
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
    if (!amount) return;
    if (!result.since || r.day < result.since) result.since = r.day;
    if (result.entries.length < 20) result.entries.push({ id: r.sequence, label: r.kind === "week_seal" ? "Weekly adjustment" : label(r.class)[2],
      day: r.day, amount, kind: r.kind });
  }, finish() {
    result.groups = [...groups.values()].filter(g => g.count > 0).sort((a,b) => b.amount-a.amount || a.key.localeCompare(b.key));
    return result;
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
  const books = new Map<string, { pin: Time3Pin; catalogVersion: string; book: ReturnType<typeof replayWeek> }>();
  for (const [week, receipts] of weeks) {
    const frozen = storedPin(receipts);
    if (frozen && !receipts.some(r => r.kind === "week_seal")) books.set(week, {
      ...frozen, book: replayWeek(frozen.pin,receipts),
    });
  }
  return books;
}

export async function ownerQuotes(member: string, today: string, clock: Date, weeks: Map<string, OpenedRow[]>,
  published: Awaited<ReturnType<typeof readTimePublication>>, signal: AbortSignal) {
  const monday = mondayOf(today);
  const rows = weeks.get(monday) ?? [];
  const cards: { gameId: string; amount: number | null }[] = [];
  const ideas: Record<string, number> = {};
  if (!published?.eligible || published.asOf !== today) return { cards, ideas };
  const books = openBooks(weeks);
  const games = await weekGames(member, monday, signal, "cards");
  for (const { gameId, plan } of await games.cards(clock, day => books.get(mondayOf(day))?.catalogVersion)) {
    const allowed = plan && published.dates.includes(plan.day);
    const quote = allowed && books.get(mondayOf(plan.day))?.book.estimate({ kind: plan.kind, day: plan.day, ...(plan.schedule_days === undefined ? {} : { schedule_days: plan.schedule_days }),
      id: occurrenceId(plan.kind, plan.day), dose: 1, eligible_on_day: true });
    cards.push({ gameId, amount: quote ? quote.standard[1] : null });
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
