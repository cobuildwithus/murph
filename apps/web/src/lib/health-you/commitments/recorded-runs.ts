import "server-only";
import { openRecordedActivitySummaries } from "../../health-wins/recorded-summary";
import { getPrisma } from "../../prisma";
import { offset } from "../engine/model";
import { ideaKeys, stepUp, type Facts } from "./catalog";
import { runTotals, type TimedRun } from "./runs";

/** Read retained recorder summaries live, including saves made after the last watch publication. */
async function readRecordedRuns(memberId: string, from: string, today: string, signal: AbortSignal) {
  const recorded: TimedRun[] = [];
  let cursor: { day: string; id: string } | undefined;
  for (;;) {
    signal.throwIfAborted();
    const rows = await getPrisma().healthActivity.findMany({
      where: {
        memberId, deletedAt: null, day: { gte: from, lte: today },
        ...(cursor && { OR: [{ day: { gt: cursor.day } }, { day: cursor.day, id: { gt: cursor.id } }] }),
      },
      select: { memberId: true, id: true, day: true, summaryEncrypted: true }, orderBy: [{ day: "asc" }, { id: "asc" }], take: 64,
    });
    const summaries = await openRecordedActivitySummaries(rows, signal);
    for (const [i, summary] of summaries.entries()) {
      if (summary.kind !== "run") continue;
      const start = Date.parse(summary.startedAt);
      recorded.push({ day: rows[i].day, interval: [start, start + summary.elapsedSec * 1000], meters: summary.route?.distanceM ?? null });
    }
    if (rows.length < 64) break;
    cursor = rows[rows.length - 1];
  }
  return recorded;
}

export async function withRecordedRuns(memberId: string, today: string, saved: Facts | null, signal: AbortSignal) {
  // Twelve calendar weeks, followed by fourteen days of finished detail.
  const from = offset(today, -(12 * 7 + 14));
  const recorded = await readRecordedRuns(memberId, from, today, signal);
  if (!recorded.length) return saved;
  const totals = runTotals(saved?.runs ?? [], saved?.timedRuns ?? [], recorded);
  const facts: Facts = {
    asOf: today, from, steps: [], rhr: [], sleep: [], hrv: [], zone2: [], bedtime: [], lifts: [], workouts: false, offers: [],
    ...saved, ...totals,
  };
  // Daily-only watch distance is still usable on days untouched by the recorder.
  const recordedDays = new Set(recorded.map(run => run.day));
  for (const [date, meters] of Object.entries(saved?.runMeters ?? {})) {
    if (!recordedDays.has(date)) totals.runMeters[date] = meters;
  }
  const offerFacts = { ...facts, asOf: today };
  const previous = facts.offers.find(o => o.idea === "runs");
  const offers = saved ? saved.offers.filter(o => o.idea !== "runs") : ideaKeys.flatMap(key => {
    const offer = key !== "runs" && stepUp(key, offerFacts);
    return offer ? [{ ...offer, weeks: null }] : [];
  });
  const offer = stepUp("runs", offerFacts);
  if (offer) offers.push({ ...offer, weeks: previous?.goal === offer.goal ? previous.weeks : null });
  return { ...facts, offers };
}
