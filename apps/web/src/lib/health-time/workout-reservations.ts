// Time-5 SPEC § One occurrence and one payment. Every pair must cover 80% of the longer interval.
const minimumOverlapShare = 0.8;
function sameOccurrence(left: Span, right: Span) {
  const overlap = Math.min(left[1],right[1]) - Math.max(left[0],right[0]);
  return overlap >= minimumOverlapShare * Math.max(left[1]-left[0],right[1]-right[0]);
}

type Span = [number,number];
export type Reservation = { owner: string; day: string; interval: Span };
export class WorkoutReservations {
  constructor(private readonly known = new Set<string>(), private readonly spans: Reservation[] = []) {}

  match(id: string, interval: Span) {
    if (this.known.has(id)) return "reserved";
    const overlaps = this.spans.filter(r => r.interval[0] < interval[1] && interval[0] < r.interval[1]);
    if (!overlaps.length) return null;
    const owner = overlaps[0].owner;
    if (overlaps.some(r => r.owner !== owner) ||
      this.spans.some(r => r.owner === owner && !sameOccurrence(r.interval,interval))) return "reserved";
    return { owner, day: overlaps[0].day };
  }

  alias(id: string, interval: Span) {
    const match = this.match(id,interval);
    if (!match || match === "reserved") return match;
    this.reserve(id,match.owner,match.day,interval);
    return { kind: "workout_alias" as const, day: match.day, copyId: id, occurrenceId: match.owner, interval };
  }

  reserve(id: string, owner: string, day: string, interval: Span) {
    this.known.add(id);
    this.spans.push({ owner, day, interval });
  }
}
