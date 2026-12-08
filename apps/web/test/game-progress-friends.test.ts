import { expect, it } from "vitest";
import { friendAmount, friendChallenge, friendPasses, friendPeriod, friendsView, isEveryoneMeasure, type FriendSeries } from "../src/lib/game/progress/friends";

const measure = { id: "pushups.reps", label: "Pushups", icon: "pushups", format: "count" as const, noun: "pushups" };
const person = (memberId: string, firstName: string, amount: number, me = false): FriendSeries => ({
  memberId, firstName, avatarUrl: null, me, joinedOn: "2026-10-21",
  daily: [{ date: "2026-11-01", amount }],
});
/** A friend who's done the exercise on each of these days. */
const played = (memberId: string, firstName: string, days: Record<string, number>): FriendSeries => ({
  ...person(memberId, firstName, 0), daily: Object.entries(days).map(([date, amount]) => ({ date, amount })),
});
const view = (people: FriendSeries[]) => friendsView({ units: "us", people, measure, pills: [measure],
  query: { measure: measure.id, range: "month", back: 0 }, today: "2026-11-16", shareAudience: [], departureNotice: null, challenge: null });

it("competition ranks ties 1, 2, 2, 4", () => {
  expect(view([person("sam", "Sam", 960), person("ava", "Ava", 900, true),
    person("leo", "Leo", 900), person("maya", "Maya", 420)]).rows.map(row => row.rank)).toEqual([1, 2, 2, 4]);
});

it("ranks the unrounded amount even when the displayed totals match", () => {
  const result = view([person("ava", "Ava", 100.1, true), person("leo", "Leo", 100.2)]);
  expect(result.rows.map(row => row.memberId)).toEqual(["leo", "ava"]);
  expect(result.rows.map(row => row.rank)).toEqual([1, 2]);
  expect(result.rows.map(row => row.total?.text)).toEqual(["100", "100"]);
});

it("a private friend is off the board; your own private row stays", () => {
  const result = view([person("ava", "Ava", 900, true), { ...person("leo", "Leo", 99999), daily: null }]);
  expect(result.rows.map(row => row.memberId)).toEqual(["ava"]);
  expect(result.chart.map(line => line.memberId)).toEqual(["ava"]);
  expect(view([{ ...person("ava", "Ava", 900, true), daily: null }, person("leo", "Leo", 5)]).rows)
    .toMatchObject([{ memberId: "leo", rank: null }, { memberId: "ava", private: true, rank: null, total: null }]);
  expect(friendPasses({ measureId: measure.id, people: [person("ava", "Ava", 900, true),
    { ...person("leo", "Leo", 1), daily: null }] })).toEqual([]);
});

it("leaves a friend who hasn't done the exercise off its board", () => {
  const people = [person("ava", "Ava", 40, true), person("sam", "Sam", 30), played("leo", "Leo", {}),
    played("maya", "Maya", { "2026-10-02": 25 })];
  const result = view(people);
  expect(result.rows.map(row => [row.memberId, row.rank])).toEqual([["ava", 1], ["sam", 2]]);
  expect(result.chart.map(line => line.memberId)).toEqual(["ava", "sam"]);
  // All time, Maya's October counts; Leo still has none. Your own zero row stays.
  const allTime = friendsView({ units: "us", people: [{ ...played("ava", "Ava", {}), me: true }, ...people.slice(1)],
    measure, pills: [measure], query: { measure: measure.id, range: "all", back: 0 }, today: "2026-11-16",
    shareAudience: [], departureNotice: null, challenge: null });
  expect(allTime.rows.map(row => [row.memberId, row.total?.value])).toEqual([["sam", 30], ["maya", 25], ["ava", 0]]);
});

it.each(["pushups.reps", "steps", "sleep"])("charts every ranked person for %s", id => {
  const people = [person("sam", "Sam", 120), person("maya", "Maya", 110), person("leo", "Leo", 100),
    person("ava", "Ava", 90, true), person("jordan", "Jordan", 80), person("priya", "Priya", 70)];
  const result = friendsView({ units: "us", people, measure: { ...measure, id }, pills: [], query: { measure: id, range: "month", back: 0 },
    today: "2026-11-16", shareAudience: [], departureNotice: null, challenge: null });
  expect(result.chart).toEqual(people.map(person => ({ memberId: person.memberId,
    points: [["2026-11-01", person.daily![0].amount]] })));
  expect(result.rows.map(row => row.rank)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(result.incomplete).toBe(false);
});

it.each(["steps", "sleep"])("never settles friend awards from %s", measureId => {
  expect(friendPasses({ measureId, people: [person("ava", "Ava", 900, true), person("leo", "Leo", 700)] })).toEqual([]);
});

it("dates an all-time pass on the original crossing and emits it only once", () => {
  const me = { ...person("ava", "Ava", 100, true), daily: [
    { date: "2026-11-01", amount: 100 }, { date: "2026-11-03", amount: 200 }, { date: "2026-11-04", amount: 300 },
  ] };
  const leo = played("leo", "Leo", { "2026-10-29": 50, "2026-10-30": 50, "2026-11-01": 100 });
  const result = friendPasses({ measureId: measure.id, people: [me, leo] });
  expect(result).toEqual([expect.objectContaining({ key: "friend:pushups.reps:leo", kind: "friend",
    subjectMemberId: "leo", on: "2026-11-03", data: expect.objectContaining({ amount: 300, otherAmount: 200 }) })]);
});

it("never passes a friend who hasn't done the exercise", () => {
  const me = { ...person("ava", "Ava", 100, true), daily: [{ date: "2026-11-01", amount: 100 }] };
  expect(friendPasses({ measureId: measure.id, people: [me, played("leo", "Leo", {})] })).toEqual([]);
});

it("passing a friend on their first days waits until they've done three", () => {
  const me = { ...person("ava", "Ava", 0, true), daily: [{ date: "2026-11-02", amount: 60 }, { date: "2026-11-05", amount: 100 }] };
  const once = played("leo", "Leo", { "2026-11-01": 50 });
  expect(friendPasses({ measureId: measure.id, people: [me, once] })).toEqual([]);
  // Leo catches up over two more days; passing him again counts.
  const caught = played("leo", "Leo", { "2026-11-01": 50, "2026-11-03": 30, "2026-11-04": 30 });
  expect(friendPasses({ measureId: measure.id, people: [me, caught] })).toEqual([expect.objectContaining({
    on: "2026-11-05", data: expect.objectContaining({ amount: 160, otherAmount: 110 }) })]);
});

it("filters the drawer's dates without changing the all-time award input", () => {
  const me = { ...person("ava", "Ava", 900, true), daily: [
    { date: "2026-10-30", amount: 1000 }, { date: "2026-11-01", amount: 900 }, { date: "2026-11-16", amount: 100 },
  ] };
  const people = [me, played("leo", "Leo", { "2026-10-27": 200, "2026-10-28": 200, "2026-10-29": 300 }),
    played("sam", "Sam", { "2026-10-27": 300, "2026-10-28": 300, "2026-10-29": 300 })];
  const result = friendsView({ units: "us", people, measure, pills: [measure], query: { measure: measure.id, range: "week", back: 0, with: "leo" },
    today: "2026-11-16", shareAudience: [], departureNotice: null, challenge: null });
  expect(result.rows.map(row => [row.memberId, row.total?.value])).toEqual([["ava", 100], ["leo", 0]]);
  expect(result.chart).toEqual([{ memberId: "ava", points: [["2026-11-16", 100]] }, { memberId: "leo", points: [] }]);
  expect(friendPasses({ measureId: measure.id, people }).map(award => award.on)).toEqual(["2026-10-30", "2026-10-30"]);
});

it("formats route distance in miles while retaining canonical meters", () => {
  expect(friendAmount(3218.688, { id: "walk.meters", format: "distance", noun: "walked" }, "us"))
    .toEqual({ value: 3218.688, text: "2 mi", unit: "meters" });
});

it("challenges with Health's sleep idea, steps, or your own last task and its kind of week", () => {
  expect(friendChallenge("sleep", undefined)).toEqual({ task: "Lights out by 11 every night", category: "calm" });
  expect(friendChallenge("steps", "ignored")).toEqual({ task: "10,000 steps every day", category: "move" });
  expect(["pushups.reps", "run.meters", "yoga.seconds"].map(id => friendChallenge(id, "Some task")?.category))
    .toEqual(["strength", "move", "calm"]);
  expect(friendChallenge("pushups.reps", undefined)).toBeNull();
});

it.each(["sleep", "steps"])("leaves an unobserved %s range unranked and counts an observed zero", id => {
  const people = [played("nora", "Nora", { "2026-04-30": 180 }), played("priya", "Priya", { "2026-05-02": 0 }),
    { ...played("jordan", "Jordan", { "2026-05-03": 30 }), me: true }];
  const result = friendsView({ people, units: "us", measure: { ...measure, id }, pills: [],
    query: { measure: id, range: "month", back: 0 }, today: "2026-05-08", shareAudience: [],
    departureNotice: null, challenge: null });
  expect(result.rows).toMatchObject([{ memberId: "jordan", rank: 1 }, { memberId: "priya", rank: 2, total: { value: 0 } },
    { memberId: "nora", private: false, rank: null, total: null }]);
  expect(result.chart.map(line => line.memberId)).toEqual(["jordan", "priya"]);
});


it.each([
  ["pushups.reps", true], ["planks.seconds", true], ["walk.meters", true], ["yoga.seconds", true],
  ["steps", false], ["sleep", false], ["steps.steps", false], ["sleep.seconds", false],
  ["custom.reps", false], ["pushups.days", false], ["pushups", false], ["pushups.reps.extra", false],
] as const)("uses one Everyone eligibility rule for the %s pill", (id, everyone) => {
  expect(isEveryoneMeasure(id)).toBe(everyone);
  const board = friendsView({ units: "us", people: [], measure, pills: [{ ...measure, id }],
    query: { measure: measure.id, range: "month", back: 0 }, today: "2026-11-16", shareAudience: [], departureNotice: null, challenge: null });
  expect(board.pills[0].everyone).toBe(everyone);
});

it.each([
  ["week", 0, "2026-11-16", "2026-11-16", "2026-11-22"], // a Monday
  ["week", 0, "2026-11-22", "2026-11-16", "2026-11-22"], // a Sunday
  ["week", 1, "2026-11-22", "2026-11-09", "2026-11-15"],
  ["week", 0, "2027-01-01", "2026-12-28", "2027-01-03"],
  ["month", 0, "2026-11-29", "2026-11-01", "2026-11-30"],
  ["month", 1, "2026-03-31", "2026-02-01", "2026-02-28"],
  ["month", 1, "2028-03-01", "2028-02-01", "2028-02-29"],
  ["month", 0, "2026-12-31", "2026-12-01", "2026-12-31"],
  ["month", 11, "2026-11-29", "2025-12-01", "2025-12-31"],
  ["sixMonths", 0, "2026-11-29", "2026-06-01", "2026-11-30"],
  ["sixMonths", 0, "2027-02-10", "2026-09-01", "2027-02-28"],
  ["sixMonths", 1, "2026-11-29", "2025-12-01", "2026-05-31"],
  ["year", 0, "2026-11-29", "2026-01-01", "2026-12-31"],
  ["year", 2, "2026-11-29", "2024-01-01", "2024-12-31"],
  ["year", 520, "2026-11-29", "1506-01-01", "1506-12-31"],
  ["all", 0, "2026-11-29", "0000-01-01", "2026-11-29"],
] as const)("a %s %i back from %s runs %s to %s", (range, back, today, from, to) => {
  expect(friendPeriod(range, back, today)).toEqual({ from, to });
});

const board = (people: FriendSeries[], range: "week" | "month" | "sixMonths" | "year" | "all", back: number, today: string, id = measure.id) =>
  friendsView({ units: "us", people, measure: { ...measure, id }, pills: [], query: { measure: id, range, back }, today,
    shareAudience: [], departureNotice: null, challenge: null });

it("counts only the period's days, through today in the current one", () => {
  const nora = { ...played("nora", "Nora", { "2026-10-31": 7, "2026-11-01": 10, "2026-11-30": 1000 }), me: true };
  const theo = played("theo", "Theo", { "2026-10-01": 5, "2026-10-31": 20, "2026-11-02": 3 });
  const now = board([nora, theo], "month", 0, "2026-11-16");
  expect(now).toMatchObject({ range: "month", from: "2026-11-01", to: "2026-11-30", back: 0, top: null });
  expect(now.rows.map(row => [row.memberId, row.total?.value])).toEqual([["nora", 10], ["theo", 3]]);
  const october = board([nora, theo], "month", 1, "2026-11-16");
  expect(october).toMatchObject({ from: "2026-10-01", to: "2026-10-31", back: 1 });
  expect(october.rows.map(row => [row.memberId, row.total?.value])).toEqual([["theo", 25], ["nora", 7]]);
  expect(october.chart).toEqual([{ memberId: "theo", points: [["2026-10-01", 5], ["2026-10-31", 25]] },
    { memberId: "nora", points: [["2026-10-31", 7]] }]);
});

it("offers an earlier period while you'd joined or had an amount before it", () => {
  const nora = { ...played("nora", "Nora", { "2026-11-03": 10 }), me: true, joinedOn: "2026-10-21" };
  expect(board([nora], "month", 0, "2026-11-16").earlier).toBe(true);
  expect(board([nora], "month", 1, "2026-11-16").earlier).toBe(false);
  expect(board([{ ...nora, daily: [{ date: "2026-09-30", amount: 4 }] }], "month", 1, "2026-11-16").earlier).toBe(true);
  expect(board([{ ...nora, joinedOn: "2026-11-01" }], "month", 0, "2026-11-16").earlier).toBe(false);
  expect(board([{ ...nora, joinedOn: "2026-11-15" }], "week", 0, "2026-11-16").earlier).toBe(true);
  expect(board([{ ...nora, joinedOn: "2020-01-01" }], "all", 0, "2026-11-16").earlier).toBe(false);
  // The query stops at 520 periods back, so the arrow does too.
  expect(board([{ ...nora, joinedOn: "1000-01-01" }], "week", 519, "2026-11-16").earlier).toBe(true);
  expect(board([{ ...nora, joinedOn: "1000-01-01" }], "week", 520, "2026-11-16").earlier).toBe(false);
  // A friend's earlier numbers don't count: the arrow is about yours.
  expect(board([{ ...nora, joinedOn: "2026-11-02", daily: [] }, played("theo", "Theo", { "2026-01-01": 9 })], "month", 0, "2026-11-16").earlier).toBe(false);
});

it.each(["steps", "sleep"])("stops offering earlier %s periods past the year a replica keeps", id => {
  const nora = { ...played("nora", "Nora", { "2026-11-03": 10 }), me: true, joinedOn: "2020-01-01" };
  expect(board([nora], "year", 0, "2026-11-29", id).earlier).toBe(true);
  expect(board([nora], "year", 1, "2026-11-29", id).earlier).toBe(false);
  expect(board([nora], "year", 1, "2026-11-29").earlier).toBe(true);
  // The replica keeps 2025-11-30 on: November 2025 still holds one day.
  expect(board([nora], "month", 11, "2026-11-29", id).earlier).toBe(true);
  expect(board([nora], "month", 12, "2026-11-29", id).earlier).toBe(false);
});
