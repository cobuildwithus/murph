import { expect, it } from "vitest";
import { offset } from "../health-you/engine/model";
import { openWeek, sealWeek, type Time3Fact } from "./paced-week";
import { settle, type Operation } from "./settlement";
import type { Action, Time3Pin } from "./types";

const monday = "2030-01-07";
const pin = { version: "time-3", week: monday, zone: "UTC", age: 50, sex: "1", eligible: true,
  movement_ok: true, food_ok: true, zones_ok: true, lane: "sessions", gap: 0, coverage: 0, panel: 0,
  history: {}, reserve: {}, sleep_provider: "apple", step_provider: "apple", step_wear: "full" } satisfies Time3Pin;
const close = offset(monday, 9);

function action(kind: string, n: number, extra: Partial<Action> = {}): Action {
  const day = offset(monday, n);
  return { kind, dose: 1, id: kind + day, day, received: day, eligible_on_day: true, identity_resolved: true,
    complete: true, proof: "device", original: true, provider: "apple", minutes: 18, ...extra };
}
const lift = (n: number, extra: Partial<Action> = {}) => action("strength_session", n, extra);
const sauna = (n: number, extra: Partial<Action> = {}) => action("traditional_sauna", n, { traditional: true, ...extra });

it("paces the pools independently and reconstructs the seal from admitted facts alone", () => {
  const w = openWeek(pin);
  const facts: Time3Fact[] = [];
  const pools = { lift: [0, 0], sauna: [0, 0] };
  const counts = { lift: 0, sauna: 0 };
  const schedules = { lift: 7, sauna: 5 };
  for (const a of [sauna(0, { schedule_days: 5 }), lift(0, { schedule_days: 7 }), sauna(1, { schedule_days: 1 }),
    lift(2, { schedule_days: 3 }), sauna(2), sauna(3), sauna(4)]) {
    const before = w.funded.standard;
    const quote = w.estimate(a);
    expect(w.estimate(a)).toStrictEqual(quote);
    const receipt = w.apply(a, fact => { facts.push(fact); return null; });
    expect(receipt.credit).toStrictEqual(quote);
    const slot = a.kind === "strength_session" ? "lift" : "sauna";
    const [, center, high] = w.funded.standard;
    pools[slot][0] += center - before[1];
    pools[slot][1] += (high - center) - (before[2] - before[1]);
    counts[slot]++;
    const paidPart = (part: number) => (["lift", "sauna"] as const).reduce((sum, s) =>
      sum + Math.round(pools[s][part] * counts[s] / schedules[s]), 0);
    expect(receipt.balance.standard).toStrictEqual([0, paidPart(0), paidPart(0) + paidPart(1)]);
  }
  expect(w.seal(offset(monday, 8)).reason).toBe("window_open");
  const sealed = w.seal(close);
  expect(sealed).toStrictEqual(sealWeek(pin, facts, close));
  expect(sealed.balance).toStrictEqual(w.funded);
  expect(w.seal(close).reason).toBe("already_sealed");
  expect(w.estimate(lift(5))).toBeNull();
  expect(w.apply(lift(0)).reason).toBe("week_sealed");
});

it("rejects invalid schedules without consuming the occurrence or the first-date override", () => {
  for (const value of [0, 8, 2.5, NaN]) {
    expect(() => openWeek({ ...pin, schedule: { lift: value } })).toThrow();
  }
  const w = openWeek(pin);
  for (const value of [true, null, 0, 8, 2.5]) {
    const bad = lift(0, { schedule_days: value });
    expect(w.estimate(bad)).toBeNull();
    expect(w.apply(bad).reason).toBe("invalid_schedule");
  }
  const first = lift(0, { schedule_days: 7 });
  expect(w.estimate(first)).toStrictEqual(w.apply(first).credit);
  expect(w.balance.standard[1]).toBe(982);
  expect(w.apply(lift(0, { id: "second-source", schedule_days: 1 })).reason).toBe("no_increment");
});

it("uses the program rate and known history in the standard book and spends unpaced increments immediately", () => {
  for (const setting of ["conservative", "default", "generous"] as const) for (const history of [{}, { aerobic: 0 }, { aerobic: 160 }]) {
    const w = openWeek({ ...pin, setting, history, gap: 7, reserve: { motion: 0.7 }, schedule: { lift: 7 } });
    const baseline = openWeek({ ...pin, version: "time-2", age: 48, sex: "2", setting, history });
    w.apply(lift(0));
    baseline.apply(lift(0));
    const run = action("running", 1, { dose: 45 });
    const quote = w.estimate(run);
    const receipt = w.apply(run);
    expect(quote).toStrictEqual(receipt.credit);
    expect(receipt.credit.standard).toStrictEqual(baseline.apply(run).credit.personal);
    expect(w.balance.standard[1]).toBeLessThan(w.funded.standard[1]);
    expect(w.seal(close).balance.standard).toStrictEqual(baseline.balance.personal);
  }
  expect(openWeek({ ...pin, sex: "2" }).estimate(sauna(0))).toBeNull();
  expect(openWeek({ ...pin, sex: "2" }).apply(sauna(0)).reason).toBe("population");
});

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
  expect(() => settle([old, pin], [])).toThrow("Conflicting week pin");
  const result = settle([{ ...old, version: undefined }, old, newer], ops);
  expect(result.map(r => typeof r === "string" ? r : r.reason)).toStrictEqual([
    "ok", "ok", "withdrawn", "duplicate", "duplicate", "photo_identity", "unresolved_interval", "ok", "sealed", "week_sealed",
  ]);
  const first = result[0], last = result.at(-1)!;
  expect(typeof first === "object" && Object.keys(first.credit).sort()).toEqual(["personal", "reference"]);
  expect(typeof last === "object" && Object.keys(last.credit).sort()).toEqual(["personal", "reference", "standard"]);
});
