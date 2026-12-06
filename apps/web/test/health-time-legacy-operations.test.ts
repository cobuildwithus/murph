import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { replayLegacyOperations, type Operation, type SettlementPin } from "./support/legacy-time-operations";
import { openWeek } from "../src/lib/health-time/paced-week";
import type { DailyAction as Action, Time3Pin } from "../src/lib/health-time/types";
import { offset } from "../src/lib/health-you/engine/model";

const monday = "2030-01-07";
const pin = { version: "time-3", week: monday, zone: "UTC", age: 50, sex: "1", eligible: true,
  movement_ok: true, food_ok: true, zones_ok: true, lane: "sessions", gap: 0, coverage: 0, panel: 0,
  history: {}, reserve: {}, sleep_provider: "apple", step_provider: "apple", step_wear: "full" } satisfies Time3Pin;

function action(kind: string, n: number, extra: Partial<Extract<Action,{ op?: undefined }>> = {}): Action {
  const day = offset(monday, n);
  return { kind, dose: 1, id: kind + day, day, received: day, eligible_on_day: true, identity_resolved: true,
    complete: true, proof: "device", original: true, provider: "apple", minutes: 18, ...extra };
}

it("preserves canonical identities, media and half-open UTC intervals across the version boundary", () => {
  const next = offset(monday, 7);
  const old = { ...pin, version: "time-2" } as const;
  const newer = { ...pin, week: next };
  const start = Date.parse(offset(monday, 6) + "T23:55:00Z") / 1000;
  const session = (id: string, n: number, t: number) => action("running", n, { id, dose: 10, start_s: t, end_s: t + 600 });
  const photo = (id: string, n: number) => action("pushups", n, { id, proof: "photo", movement_visible: true,
    strength_purpose: true, unique_photo: true, matched: true, credited: true, own_joined: true, photo_key: "media" });
  const ops: Operation[] = [["post", monday, session("route", 6, start)], ["post", monday, photo("training", 6)],
    ["withdraw", monday, "cancelled"], ["post", next, photo("cancelled", 7)], ["post", next, photo("training", 7)],
    ["post", next, photo("alias", 7)], ["post", next, session("overlap", 7, start + 300)],
    ["post", next, session("touching", 7, start + 600)], ["seal", next, offset(next, 9)],
    ["post", next, session("touching", 7, start + 600)]];
  expect(() => replayLegacyOperations([old, pin], [])).toThrow("Conflicting week pin");
  const result = replayLegacyOperations([{ ...old, version: undefined }, old, newer], ops);
  expect(result.map(r => typeof r === "string" ? r : r.reason)).toStrictEqual([
    "ok", "ok", "withdrawn", "duplicate", "duplicate", "photo_identity", "unresolved_interval", "ok", "sealed", "week_sealed",
  ]);
  const first = result[0], last = result.at(-1)!;
  expect(typeof first === "object" && Object.keys(first.credit).sort()).toEqual(["personal", "reference"]);
  expect(typeof last === "object" && Object.keys(last.credit).sort()).toEqual(["personal", "reference", "standard"]);
});

it("requires a version to open a new pin and restricts unversioned stored pins to time-2", () => {
  const legacy = { ...pin, version: undefined };
  expect(replayLegacyOperations([legacy], [])).toEqual([]);
  expect(() => openWeek(JSON.parse(JSON.stringify(legacy)))).toThrow();
  for (const extra of [{ schedule: { lift: 7 } }, { schedule_provenance: {} }]) {
    expect(() => replayLegacyOperations([{ ...legacy, ...extra }], [])).toThrow();
  }
});

it("rejects unknown settlement operations", () => {
  const ops = JSON.parse(JSON.stringify([["preview", monday, action("strength_session", 0)]]));
  expect(() => replayLegacyOperations([pin], ops)).toThrow(/operation/i);
});

it("derives the timed session date independently of locale display order", () => {
  const prototype = Intl.DateTimeFormat.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "format")!;
  Object.defineProperty(prototype, "format", { ...descriptor, get: () => () => "01/07/2030" });
  try {
    const start = Date.parse("2030-01-08T03:00:00Z") / 1000;
    const run = action("running", 0, { dose: 10, start_s: start, end_s: start + 600 });
    expect(replayLegacyOperations([{ ...pin, zone: "America/New_York" }], [["post", monday, run]])[0]).toMatchObject({ reason: "ok" });
  } finally { Object.defineProperty(prototype, "format", descriptor); }
});

it("uses the pinned zone and half-open intervals, including when the next calendar week starts", () => {
  const m = { ...pin, version: "time-2" as const, zone: "America/Los_Angeles" };
  const next = "2030-01-14", sunday = "2030-01-13";
  const start = Date.parse("2030-01-14T07:55:00Z") / 1000;
  const session = (id: string, day: string, t: number) =>
    action("running", 0, { id, dose: 10, day, received: day, start_s: t, end_s: t + 600 });
  const receipts = replayLegacyOperations([m, { ...m }, { ...m, week: next }], [
    ["post", monday, session("a", sunday, start)], ["post", next, session("b", next, start + 300)],
    ["post", next, session("b", next, start + 600)], ["post", next, session("c", next, start)],
  ]);
  expect(receipts.map(r => typeof r === "string" ? r : r.reason)).toEqual(["ok", "unresolved_interval", "ok", "unresolved_interval"]);
  expect(() => replayLegacyOperations([m, { ...m, gap: 2 }], [])).toThrow("Conflicting week pin");
});

for (const version of ["time-2","time-3"] as const) {
  const dir = version === "time-2" ? "" : "time-3/";
  const url = new URL(`./fixtures/health-time/${dir}transactions.jsonl`,import.meta.url);
  type Vector = { id: string; pins: SettlementPin[]; ops: Operation[]; expected: unknown[] };
  const vectors: Vector[] = readFileSync(url,"utf8").trimEnd().split("\n").map(row => JSON.parse(row));
  it.each(vectors)(version + " $id", ({ pins, ops, expected }) => {
    expect(replayLegacyOperations(pins.map(pin => ({ ...pin, version })), ops)).toStrictEqual(expected);
  });
}
