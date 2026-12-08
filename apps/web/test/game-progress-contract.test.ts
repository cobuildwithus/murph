import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  friendsSchema, goalsSchema, healthSchema, progressSchema,
  parseFriendsQuery, parseGoalsQuery, parseMapQuery, parsePicUploadQuery,
  parseSeenBody, parseSetMeasureBody, parseSetSharingBody,
} from "../src/lib/game/progress/contract";
import { READERS } from "../src/lib/game/progress/registry";

const directory = path.join(import.meta.dirname, "fixtures/progress");
const schemas = { progress: progressSchema, health: healthSchema, friends: friendsSchema, goals: goalsSchema };

describe("Progress wire fixtures", () => {
  it.each(readdirSync(directory).filter(name => name.endsWith(".json")))("decodes the complete %s response", name => {
    const key = name.split("-")[0] as keyof typeof schemas;
    const fixture: unknown = JSON.parse(readFileSync(path.join(directory, name), "utf8"));
    const decoded = schemas[key].parse(fixture);
    expect(decoded).toEqual(fixture); // No dropped fields or decoder defaults.
    if ("medals" in decoded) {
      expect(decoded.medals.filter(medal => medal.gold).length).toBeLessThanOrEqual(1);
      const ids = new Set(decoded.medals.map(medal => medal.id));
      expect(ids.size).toBe(decoded.medals.length);
      expect(decoded.shelf.every(id => ids.has(id))).toBe(true);
      expect(decoded.moments.flatMap(moment => moment.medalIds).every(id => ids.has(id))).toBe(true);
    }
    if ("rows" in decoded) {
      for (const row of decoded.rows.filter(row => row.private)) {
        expect(row.rank).toBeNull(); expect(row.total).toBeNull();
        expect(decoded.chart.some(line => line.memberId === row.memberId)).toBe(false);
      }
    }
  });
  it("preserves the year board's medal counts and the two pushup units", () => {
    const year = progressSchema.parse(JSON.parse(readFileSync(path.join(directory, "progress-row09-year.json"), "utf8")));
    expect(year.medals).toHaveLength(145);
    expect(Object.fromEntries(["landmark", "friend", "health", "total"].map(kind => [kind, year.medals.filter(m => m.kind === kind).length])))
      .toEqual({ landmark: 102, friend: 4, health: 31, total: 8 });
    const units = progressSchema.parse(JSON.parse(readFileSync(path.join(directory, "progress-row15-two-units.json"), "utf8")));
    expect(units.measures.map(m => [m.id, m.total.text])).toEqual([["pushups.reps", "1,400"], ["pushups.seconds", "2h 40m"]]);
  });
  it("rejects a private friend carrying an amount or rank", () => {
    const fixture = friendsSchema.parse(JSON.parse(readFileSync(path.join(directory, "friends-row16-private.json"), "utf8")));
    expect(() => friendsSchema.parse({ ...fixture, rows: [{ ...fixture.rows[0], private: true,
      rank: 6, total: { value: 88000, text: "88k", unit: "steps" } }] })).toThrow();
  });
  it("bounds the top percentage and the periods back", () => {
    const fixture = friendsSchema.parse(JSON.parse(readFileSync(path.join(directory, "friends-row16-private.json"), "utf8")));
    for (const top of [1, 100, null]) expect(friendsSchema.parse({ ...fixture, top }).top).toBe(top);
    for (const change of [{ top: 0 }, { top: 101 }, { top: 2.5 }, { back: -1 }, { back: 521 }, { from: "2026-11" }]) {
      expect(() => friendsSchema.parse({ ...fixture, ...change })).toThrow();
    }
  });
  it("requires the next face and a known recommendation icon", () => {
    const fixture = JSON.parse(readFileSync(path.join(directory, "health-row06-sleep.json"), "utf8"));
    const next = { title: fixture.metrics[0].next.title, detail: fixture.metrics[0].next.detail };
    expect(healthSchema.safeParse({ ...fixture, metrics: [{ ...fixture.metrics[0], next }] }).success).toBe(false);
    expect(healthSchema.safeParse({ ...fixture, recs: [{ ...fixture.recs[0], icon: "unknown" }] }).success).toBe(false);
  });
});

describe("Progress request boundary", () => {
  it.each([
    [{ goal: { rungId: " empire-state-building " } }, { goal: { rungId: "empire-state-building" } }],
    [{ goal: { from: "London", to: "New York" } }, { goal: { from: "London", to: "New York" } }],
    [{ perDay: 40 }, { perDay: 40 }],
  ])("accepts one measure edit: %j", (body, expected) => {
    expect(parseSetMeasureBody(body)).toEqual(expected);
  });
  it.each([{}, null, { perDay: 0 }, { perDay: -1 }, { perDay: Infinity }, { perDay: "40" },
    { goal: { rungId: "" } }, { goal: { from: "London" } }, { goal: { rungId: "a", from: "b", to: "c" } },
    { perDay: 40, goal: { rungId: "a" } }, { perDay: 40, memberId: "foreign" },
  ])("rejects malformed or ambiguous measure edits: %j", body => expect(() => parseSetMeasureBody(body)).toThrow("Invalid Progress request."));
  it.each([
    [parseSetSharingBody, { metrics: ["steps", "sleep"], share: true, audience: ["leo"] }],
    [parseSeenBody, { momentIds: ["moment-one"] }],
    [parseGoalsQuery, { measure: "pushups.reps", q: "Half Dome" }],
    [parsePicUploadQuery, { id: "10000000-0000-4000-8000-000000000001", measureId: "pushups.reps", takenAt: "2026-11-14T12:00:00Z" }],
  ] as const)("accepts the typed boundary input", (parse, input) => expect(parse(input)).toEqual(input));
  it.each([
    [parseSetSharingBody, { metrics: ["restingHeartRate"], share: true }],
    [parseSetSharingBody, { metrics: [], share: true }],
    [parseSetSharingBody, { metrics: ["steps"], share: "true" }],
    [parseSeenBody, { momentIds: [3] }],
    [parsePicUploadQuery, { id: "not-a-uuid", measureId: "pushups.reps", takenAt: "2026-11-14" }],
    [parseMapQuery, { measure: "walk.meters", w: "-1", h: "400" }],
  ] as const)("rejects malformed boundary input", (parse, input) => expect(() => parse(input)).toThrow("Invalid Progress request."));
  it("defaults the friends range", () => {
    expect(parseFriendsQuery({ measure: "steps", with: "member-leo" })).toEqual({ measure: "steps", range: "month", back: 0, with: "member-leo" });
  });
  it.each([
    [{ measure: "steps", range: "sixMonths", back: "2" }, { measure: "steps", range: "sixMonths", back: 2 }],
    [{ measure: "steps", range: "year", back: "520" }, { measure: "steps", range: "year", back: 520 }],
    [{ measure: "steps", range: "all", back: "0" }, { measure: "steps", range: "all", back: 0 }],
    [{ measure: "pushups.reps", range: "week", back: "3", scope: "everyone" }, { measure: "pushups.reps", range: "week", back: 3, scope: "everyone" }],
    [{ measure: "pushups.reps", range: "year", scope: "everyone" }, { measure: "pushups.reps", range: "year", back: 0, scope: "everyone" }],
  ])("reads a period from the query string: %j", (input, expected) => {
    expect(parseFriendsQuery(input)).toEqual(expected);
  });
  it.each([
    { measure: "steps", back: "521" }, { measure: "steps", back: "-1" }, { measure: "steps", back: "1.5" },
    { measure: "steps", back: "" }, { measure: "steps", back: "1e2" }, { measure: "steps", back: 2 },
    { measure: "steps", range: "all", back: "1" }, { measure: "steps", range: "decade" },
    { measure: "pushups.reps", range: "all", scope: "everyone" },
    { measure: "pushups.reps", range: "month", with: "member-leo", scope: "everyone" },
  ])("rejects an impossible period or Everyone query: %j", input => {
    expect(() => parseFriendsQuery(input)).toThrow("Invalid Progress request.");
  });
  it.each(["card", "drawer"])("accepts only the named %s map size for measures and previews", size => {
    expect(parseMapQuery({ measure: "walk.meters", size })).toEqual({ measure: "walk.meters", size });
    expect(parseMapQuery({ measure: "walk.meters", size, v: "Ab3_x-9" })).toEqual({ measure: "walk.meters", size, v: "Ab3_x-9" });
    expect(parseMapQuery({ from: "London", to: "New York", size })).toEqual({ from: "London", to: "New York", size });
  });
  it.each([
    { from: "London", to: "New York", measure: "steps", size: "card" },
    { measure: "walk.meters", w: "708", h: "405" },
    { measure: "walk.meters", size: "card", w: "708" },
    { measure: "walk.meters", size: "poster" },
    { from: "London", to: "Paris", size: "poster" },
    { from: "London", size: "card" }, { measure: "steps" },
  ])("rejects invalid map queries: %j", input => expect(() => parseMapQuery(input)).toThrow("Invalid Progress request."));
  it("typed readers name their own measure and preserve canonical units", () => {
    const [reps, route] = READERS;
    expect([reps.measureId({ exercise: "pushups", count: 40, reps: [] }), reps.amount({ exercise: "pushups", count: 40, reps: [] })]).toEqual(["pushups.reps", 40]);
    expect([route.measureId({ activity: "run", distanceM: 1609.344, durationSec: 600 }), route.amount({ activity: "run", distanceM: 1609.344, durationSec: 600 })]).toEqual(["run.meters", 1609.344]);
  });
});
