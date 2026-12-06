import { sameOccurrence } from "./typed-workout";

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

  reserve(id: string, owner: string, day: string, interval: Span) {
    this.known.add(id);
    this.spans.push({ owner, day, interval });
  }
}
