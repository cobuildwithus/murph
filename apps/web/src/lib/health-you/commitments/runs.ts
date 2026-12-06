import { sameOccurrence, type Span } from "../../health-time/workout-reservations";

export type TimedRun = { day: string; interval: Span; meters: number | null };

/** Reconcile timed copies first. Older publications can only attest to a count per day. */
export function runTotals(dates: string[], timed: TimedRun[], recorded: TimedRun[] = []) {
  const kept: TimedRun[] = [];
  // Use the watch's local date for a matched pair, even when a copy crosses midnight.
  const byStart = (a: TimedRun, b: TimedRun) => a.interval[0] - b.interval[0] || b.interval[1] - a.interval[1];
  for (const run of [...timed.slice().sort(byStart), ...recorded.slice().sort(byStart)]) {
    const prior = kept.find(other => sameOccurrence(other.interval, run.interval));
    if (!prior) kept.push({ ...run });
    else prior.meters ??= run.meters;
  }

  const counts = new Map<string, number>();
  for (const day of dates) counts.set(day, (counts.get(day) ?? 0) + 1);
  const runs = kept.map(run => run.day);
  const meters: Record<string, number> = {};
  const missingDistance = new Set<string>();
  for (const run of kept) {
    counts.set(run.day, (counts.get(run.day) ?? 0) - 1);
    if (run.meters === null) missingDistance.add(run.day);
    else meters[run.day] = (meters[run.day] ?? 0) + run.meters;
  }
  for (const [day, remaining] of counts) {
    if (remaining <= 0) continue;
    runs.push(...Array<string>(remaining).fill(day));
    missingDistance.add(day);
  }
  for (const day of missingDistance) delete meters[day];
  return { runs, runMeters: meters, timedRuns: kept };
}
