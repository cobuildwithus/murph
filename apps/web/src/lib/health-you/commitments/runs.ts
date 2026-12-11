import { sameOccurrence, type Span } from "../../health-time/workout-reservations";

export type TimedRun = { day: string; interval: Span; meters: number | null };
type WatchRun = TimedRun & { sourceDay?: string };

function byStart(a: TimedRun, b: TimedRun) {
  return a.interval[0] - b.interval[0] || b.interval[1] - a.interval[1];
}

/**
 * A device can keep recording through cooldown after the phone run stops.
 * Only use this fallback across recorder types, for full containment with
 * a start or finish within a minute and at least 75% matching duration.
 */
function matchesPaddedRun(left: Span, right: Span) {
  const [short, long] = left[1] - left[0] <= right[1] - right[0] ? [left, right] : [right, left];
  return long[0] <= short[0] && short[1] <= long[1]
    && 4 * (short[1] - short[0]) >= 3 * (long[1] - long[0])
    && Math.min(short[0] - long[0], long[1] - short[1]) <= 60_000;
}

/** Keep every interval so a later phone copy must also match every earlier watch copy. */
function groupRuns(watch: WatchRun[], phone: TimedRun[]) {
  const groups: WatchRun[][] = [];
  const wearable = new Set(watch);
  for (const run of [...watch.slice().sort(byStart), ...phone.slice().sort(byStart)]) {
    const exact = groups.find(copies => copies.every(copy => sameOccurrence(copy.interval, run.interval)));
    const padded = !exact && !wearable.has(run) ? groups.filter(copies => copies.every(copy =>
      sameOccurrence(copy.interval, run.interval)
        || (wearable.has(copy) && matchesPaddedRun(copy.interval, run.interval)))) : [];
    const group = exact ?? (padded.length === 1 ? padded[0] : undefined);
    if (group) group.push(run);
    else groups.push([run]);
  }
  return groups;
}

/** Date-only evidence supplies a lower bound. A matched watch chooses the display day and distance. */
export function runTotals(dates: string[], timed: WatchRun[], recorded: TimedRun[] = [], dailyMeters: Record<string, number> = {}) {
  const counts = new Map<string, number>();
  for (const day of dates) counts.set(day, (counts.get(day) ?? 0) + 1);
  const runs: string[] = [], timedRuns: TimedRun[] = [];
  const runMeters: Record<string, number> = {};
  const missing = new Set<string>(), phoneOnly = new Set<string>();
  const watch = new Set(timed);
  for (const copies of groupRuns(timed, recorded)) {
    const day = copies[0].day;
    runs.push(day);
    const watchCopies = copies.filter(copy => watch.has(copy));
    if (!watchCopies.length) phoneOnly.add(day);
    const sourceDays = new Set(watchCopies.length ? watchCopies.map(copy => copy.sourceDay ?? day) : [day]);
    for (const date of sourceDays) counts.set(date, (counts.get(date) ?? 0) - 1);
    for (const { interval, meters } of copies) timedRuns.push({ day, interval, meters });
    const distance = copies.find(copy => copy.meters !== null)?.meters;
    if (distance == null) missing.add(day);
    else runMeters[day] = (runMeters[day] ?? 0) + distance;
  }
  for (const [day, remaining] of counts) {
    if (remaining <= 0) continue;
    runs.push(...Array<string>(remaining).fill(day));
    missing.add(day);
  }
  for (const day of missing) delete runMeters[day];
  for (const [day, meters] of Object.entries(dailyMeters)) {
    if (!phoneOnly.has(day)) runMeters[day] = meters;
  }
  return { runs, runMeters, timedRuns };
}
