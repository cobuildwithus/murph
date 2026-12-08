import type { TimeProposal } from "./ledger";

// Time-5 SPEC § One occurrence and one payment. Every pair must cover 80% of the longer interval.
export function sameOccurrence(left: Span, right: Span) {
  const overlap = Math.min(left[1],right[1]) - Math.max(left[0],right[0]);
  return 5 * overlap >= 4 * Math.max(left[1]-left[0],right[1]-right[0]);
}

export type Span = [number,number];
export type Reservation = { owner: string; day: string; ownerDay?: string; spanGroup?: string; interval: Span };
export class WorkoutReservations {
  constructor(private readonly known = new Set<string>(), private readonly spans: Reservation[] = []) {}

  readonly corrections: Extract<TimeProposal,{kind:"workout_alias"}>[] = [];

  hold(copyId: string, previous: Reservation, day: string, interval: Span) {
    this.known.add(copyId);
    if (interval[0] === previous.interval[0] && interval[1] === previous.interval[1]) return;
    const ownerDay = previous.ownerDay ?? previous.day, spanGroup = interval.join("/");
    this.spans.push({owner:previous.owner,day,ownerDay,spanGroup,interval});
    this.corrections.push({kind:"workout_alias",copyId,occurrenceId:previous.owner,day,ownerDay,spanGroup,interval,revised:true});
  }

  match(id: string, interval: Span) {
    if (this.known.has(id)) return "reserved";
    const overlaps = this.spans.filter(r => r.interval[0] < interval[1] && interval[0] < r.interval[1]);
    if (!overlaps.length) return null;
    const owner = overlaps[0].owner;
    if (overlaps.some(span => span.owner !== owner)) return "reserved";
    // Revised locations are independent groups. All copies at one location must match each other.
    const match = overlaps.find(candidate => this.spans.every(span => span.owner !== owner ||
      span.spanGroup !== candidate.spanGroup || sameOccurrence(span.interval,interval)));
    return match ? { owner, day: match.day, ownerDay: match.ownerDay, spanGroup: match.spanGroup } : "reserved";
  }

  alias(id: string, interval: Span) {
    const match = this.match(id,interval);
    if (!match || match === "reserved") return match;
    this.known.add(id);
    this.spans.push({ ...match, interval });
    return { kind: "workout_alias" as const, day: match.day, copyId: id, occurrenceId: match.owner, ...(match.ownerDay && { ownerDay:match.ownerDay, spanGroup:match.spanGroup }), interval };
  }

  reserve(id: string, owner: string, day: string, interval: Span) {
    this.known.add(id);
    this.spans.push({ owner, day, interval });
  }
}
