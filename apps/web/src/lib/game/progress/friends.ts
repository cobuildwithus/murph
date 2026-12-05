import { addDaysToIsoDate } from "@murphai/contracts";
import type { ClientUnits } from "../../companion/client-info";
import { FRIEND_BACK_MAX, type Amount, type Friends, type FriendsQuery, type Measure } from "./contract";
import { EXERCISES, type Candidate, type DayAmount } from "./registry";
import { formatAmount, formatNumber } from "./format";
import { HEALTH_RECS } from "./health";

export interface FriendSeries {
  memberId: string;
  firstName: string;
  avatarUrl: string | null;
  me: boolean;
  joinedOn: string | null;
  /** Null is private or unavailable; it never participates in totals or ranks. */
  daily: { date: string; amount: number }[] | null;
}
export type FriendMeasure = Pick<Measure, "id" | "label" | "icon" | "format" | "noun">;

/** The period `back` whole periods before the one holding today, both ends inclusive and
 * member-local. Weeks run Monday to Sunday; months, six months and years are calendar ones. */
export function friendPeriod(range: FriendsQuery["range"], back: number, today: string): { from: string; to: string } {
  if (range === "all") return { from: "0000-01-01", to: today };
  if (range === "week") {
    const monday = addDaysToIsoDate(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7) - 7 * back);
    return { from: monday, to: addDaysToIsoDate(monday, 6) };
  }
  const months = range === "month" ? 1 : range === "sixMonths" ? 6 : 12;
  const year = Number(today.slice(0, 4)), month = Number(today.slice(5, 7)) - 1;
  const last = (range === "year" ? year * 12 + 11 : year * 12 + month) - months * back;
  return { from: monthDay(last - months + 1, 1), to: monthDay(last + 1, 0) };
}

/** The dates a period's game series must cover: none after today. */
export function friendSeriesPeriod(query: Pick<FriendsQuery, "range" | "back">, today: string) {
  const { from, to } = friendPeriod(query.range, query.back, today);
  return { from, to: to < today ? to : today };
}

/** Day `day` of month `index` (year * 12 + zero-based month); day 0 is the last of the month before. */
function monthDay(index: number, day: number) {
  return new Date(Date.UTC(Math.floor(index / 12), index % 12, day)).toISOString().slice(0, 10);
}

/** Days a health replica keeps; an earlier period past them would be empty. */
const HEALTH_KEPT_DAYS = 365;

export function friendsView(input: {
  people: readonly FriendSeries[]; measure: FriendMeasure;
  pills: readonly Pick<Friends["pills"][number], "id" | "label" | "icon">[]; everyoneJoined?: boolean;
  query: FriendsQuery; today: string; shareAudience: Friends["shareAudience"];
  departureNotice: string | null;
  units: ClientUnits; challenge: Friends["challenge"];
}): Friends {
  const { measure, query, today } = input;
  const health = measure.id === "steps" || measure.id === "sleep";
  // Time's reader already clips daily totals to this period. Keep empty and withheld
  // people for display, outside the exercise reducer which would rank an empty series as zero.
  const emptyTime = measure.id === "time" ? input.people.filter(person => !person.daily?.length
    && (!query.with || person.me || person.memberId === query.with)) : [];
  const observed = measure.id === "time" ? input.people.filter(person => person.daily?.length) : input.people;
  const { ranked, unranked, from, to } = orderFriends(observed, measure.id, query, today);
  for (const person of emptyTime) unranked.push({ person, total: 0, points: [], ranked: false });
  const rows: Friends["rows"] = [...ranked, ...unranked].map(({ person, total, ranked: hasTotal }) => {
    const identity = { memberId: person.memberId, firstName: person.firstName, avatarUrl: person.avatarUrl,
      me: person.me, invited: false, joinedOn: person.joinedOn };
    return person.daily === null || measure.id === "time" && !person.me && !hasTotal ? { ...identity, private: true, rank: null, total: null }
      : { ...identity, private: false, rank: hasTotal && ranked.length > 1 ? friendRank(ranked, total) : null,
        total: hasTotal ? friendAmount(total, measure, input.units) : null };
  });
  const chart = ranked.map(row => ({ memberId: row.person.memberId, points: row.points }));
  return { scope: "friends", everyoneJoined: input.everyoneJoined ?? false, incomplete: false, departureNotice: input.departureNotice,
    pills: input.pills.map(pill => ({ ...pill, everyone: isEveryoneMeasure(pill.id) })), pill: measure.id, range: query.range,
    from, to, back: query.back, earlier: hasEarlier(input.people, query, from, today, health), top: null, rows, chart,
    shareAsk: health && input.shareAudience.length > 0,
    shareAudience: input.shareAudience, challenge: input.challenge };
}

/** Your own numbers before `from`: from joining Murph, or any amount. Health keeps a year of days. */
function hasEarlier(people: readonly FriendSeries[], { range, back }: Pick<FriendsQuery, "range" | "back">, from: string, today: string, health: boolean) {
  const me = people.find(person => person.me);
  if (range === "all" || back >= FRIEND_BACK_MAX || !me
    || health && addDaysToIsoDate(from, -1) < addDaysToIsoDate(today, 1 - HEALTH_KEPT_DAYS)) return false;
  return me.joinedOn !== null && me.joinedOn < from || (me.daily ?? []).some(day => day.date < from);
}

/** Shared numeric ordering for Friends and the Everyone cohort: days from `from` through today or `to`. */
export function orderFriends(peopleInput: readonly FriendSeries[], measureId: string, query: FriendsQuery, today: string) {
  const { from, to } = friendPeriod(query.range, query.back, today);
  const through = to < today ? to : today;
  const people = peopleInput.filter(person => !query.with || person.me || person.memberId === query.with);
  const health = measureId === "steps" || measureId === "sleep";
  const series = people.map(person => {
    let total = 0;
    const points: [string, number][] = (person.daily ?? [])
      .filter(day => day.date >= from && day.date <= through)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(day => [day.date, total += day.amount]);
    return { person, total, points, ranked: person.daily !== null && (!health || points.length > 0) };
  }) // A friend with none of this exercise in the range isn't on its board; the friend you opened stays.
    .filter(row => health || row.person.me || row.total > 0 || row.person.memberId === query.with);
  const ranked = series.filter(row => row.ranked)
    .sort((a, b) => b.total - a.total || Number(b.person.me) - Number(a.person.me) || a.person.memberId.localeCompare(b.person.memberId));
  // A friend who keeps this number private isn't on the board; your own row always is.
  const unranked = series.filter(row => !row.ranked && (row.person.me || row.person.daily !== null));
  return { ranked, unranked, from, to };
}

/** Competition rank among `ranked`, which is ordered by total: ties share the first place they hold. */
export function friendRank(ranked: readonly { total: number }[], total: number) {
  return ranked.findIndex(row => row.total === total) + 1;
}

/** Only registered exercise quantities may be disclosed on Everyone. */
export function isEveryoneMeasure(id: string): boolean {
  const [name, unit, extra] = id.split(".");
  return Object.hasOwn(EXERCISES, name) && ["reps", "seconds", "meters", "steps"].includes(unit) && extra === undefined;
}

/** Several games on one date contribute once to that date's aggregate point. */
export function friendDaily(amounts: readonly DayAmount[], measureId: string): NonNullable<FriendSeries["daily"]> {
  const daily = new Map<string, number>();
  for (const point of amounts) if (point.measureId === measureId) daily.set(point.date, (daily.get(point.date) ?? 0) + point.amount);
  return [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([date, amount]) => ({ date, amount }));
}

/** Steps and sleep suggest what Health does; an exercise, your own last task on it. */
export function friendChallenge(measureId: string, lastTask: string | undefined): Friends["challenge"] {
  if (measureId === "steps") return { task: "10,000 steps every day", category: "move" };
  if (measureId === "sleep") return { task: HEALTH_RECS.sleep[0]!.task, category: "calm" };
  if (!lastTask) return null;
  const name = measureId.split(".")[0];
  return { task: lastTask, category: name === "walk" || name === "run" ? "move"
    : ["meditation", "stretching", "yoga"].includes(name) ? "calm" : "strength" };
}

export function friendAmount(value: number, measure: Pick<FriendMeasure, "id" | "format" | "noun">, units: ClientUnits): Amount {
  if (measure.format === "duration") return formatAmount(value, "seconds", "compact", units);
  if (measure.format === "distance") return formatAmount(value, "meters", "compact", units);
  return { value, text: formatNumber(value, "compact"), unit: measure.id.split(".").at(-1)! };
}

/** Days a friend must have done an exercise before passing them in it counts. */
export const FRIEND_PASS_MIN_DAYS = 3;

/** One all-time pass per friend and exercise; a later correction cannot revoke it.
 * Passing someone who'd barely done it isn't a pass: they need FRIEND_PASS_MIN_DAYS
 * days of it by then, or it waits for the next time you pass them. */
export function friendPasses(input: { measureId: string; people: readonly FriendSeries[] }): Candidate[] {
  if (input.measureId === "steps" || input.measureId === "sleep") return [];
  const me = input.people.find(person => person.me);
  if (!me?.daily) return [];
  const candidates: Candidate[] = [];
  for (const friend of input.people) {
    if (friend.me || friend.daily === null) continue;
    const mine = new Map(me.daily.map(day => [day.date, day.amount]));
    const theirs = new Map(friend.daily.map(day => [day.date, day.amount]));
    const dates = [...new Set([...mine.keys(), ...theirs.keys()])].sort();
    let myTotal = 0, theirTotal = 0, theirDays = 0;
    for (const on of dates) {
      const wasBehind = myTotal <= theirTotal;
      myTotal += mine.get(on) ?? 0;
      theirTotal += theirs.get(on) ?? 0;
      if ((theirs.get(on) ?? 0) > 0) theirDays += 1;
      if (wasBehind && myTotal > theirTotal && theirDays >= FRIEND_PASS_MIN_DAYS) {
        candidates.push({ key: `friend:${input.measureId}:${friend.memberId}`, kind: "friend",
          measureId: input.measureId, subjectMemberId: friend.memberId, on,
          data: { title: `Passed ${friend.firstName}`, face: { member: { memberId: friend.memberId,
            firstName: friend.firstName, avatarUrl: friend.avatarUrl } }, detail: "all-time total", page: "friends", evaluator: 1,
            amount: myTotal, otherAmount: theirTotal } });
        break;
      }
    }
  }
  return candidates;
}
