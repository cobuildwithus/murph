import { recorderMinutes, routeSummary, sriPairs } from "./proofs";
import { sessionFactor, workoutFactors } from "../health-you/engine/workouts";
import { workoutZones } from "../health-you/engine/workout-zones";
import { expect, it, vi } from "vitest";
import { model, offset } from "../health-you/engine/model";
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

it("refuses sparse sleep epochs", () => {
  expect(sriPairs(new Array(10080), 60)).toBeNull();
});

it("refuses sparse zone thresholds", () => {
  const edges = [0, 0.3, 0.5, 0.7, 0.9];
  delete edges[1];
  const run = action("running", 0, { dose: 30, bins: [0, 0, 0, 15, 15], edges });
  expect(openWeek({ ...pin, lane: "zones" }).apply(run).reason).toBe("zones_missing");
});

it("refuses sparse cadence samples", () => {
  expect(openWeek({ ...pin, lane: "steps" }).stepCard("running", 30, monday, 0, new Array(3))).toBeNull();
});

const first: Time3Fact = { slot: "lift", day: monday, id: "first", dose: 1 };
it.each([
  { slot: "unknown" }, { slot: "constructor" }, { day: offset(monday, 7) }, { day: "2030-02-30" },
  { id: "first" }, { id: "" }, { id: 3 }, { dose: NaN }, { dose: Infinity }, { dose: 0 },
  { slot: "sauna", dose: 2 }, { slot: "steps", dose: 1.5 }, { slot: "steps", dose: 1e8 },
  { slot: "zone", dose: -1 }, { slot: "zone", dose: 1e4 }, { slot: "aerobic", dose: 0 },
  { slot: "aerobic", dose: 1e4 }, { slot: "activity", dose: 1e4 }, { slot: "fibre", dose: 1e4 },
  { slot: "sleep", dose: 25 }, { slot: "sri_week", dose: 10 }, { slot: "onset_week", dose: 10 },
  { schedule_days: 0 }, { schedule_days: 1.5 }, { schedule_days: 8 }, { slot: "steps", schedule_days: 3 },
])("refuses a malformed stored fact %j before funding it", patch => {
  const week = openWeek(pin);
  week.admitFact(first);
  const bad = { ...first, id: "second", ...patch } as Time3Fact;
  const paid = week.balance, funded = week.funded;
  expect(() => week.admitFact(bad)).toThrow(/fact/i);
  expect(week.balance).toEqual(paid);
  expect(week.funded).toEqual(funded);
  expect(() => sealWeek(pin, [first, bad], close)).toThrow(/fact/i);
});

it("requires a version to open a new pin and restricts unversioned stored pins to time-2", () => {
  const legacy = { ...pin, version: undefined };
  expect(settle([legacy], [])).toEqual([]);
  expect(() => openWeek(JSON.parse(JSON.stringify(legacy)))).toThrow();
  for (const extra of [{ schedule: { lift: 7 } }, { schedule_provenance: {} }]) {
    expect(() => settle([{ ...legacy, ...extra }], [])).toThrow();
  }
});

it.each(["time-2", "time-3"] as const)("refuses unsupported resolver catalogues in %s", version => {
  const week = openWeek({ ...pin, version });
  for (const catalogVersion of ["time-99", null]) {
    const run = action("running", 0, { dose: 20, catalogVersion });
    expect(week.estimate(run)).toBeNull();
    expect(week.apply(run).reason).toBe("unpriced");
  }
  expect(week.apply(action("running", 0, { dose: 20, catalogVersion: "time-2" })).reason).toBe("ok");
});

it("rejects unknown settlement operations", () => {
  const ops = JSON.parse(JSON.stringify([["preview", monday, lift(0)]]));
  expect(() => settle([pin], ops)).toThrow(/operation/i);
});

it.each(["time-2", "time-3"] as const)("quotes zero for a consumed occurrence in %s", version => {
  const week = openWeek({ ...pin, version });
  const paid = week.apply(lift(0));
  expect(paid.reason).toBe("ok");
  const moved = lift(1, { id: lift(0).id });
  expect(week.estimate(moved)).toEqual(week.apply(moved).credit);
  const run = action("running", 0, { dose: 10 });
  week.apply(run);
  const longer = { ...run, dose: 45 };
  expect(week.estimate(longer)).toEqual(week.apply(longer).credit);
});

it.each(["start_at", "end_at"] as const)("rejects calendar rollover in sleep %s", field => {
  const week = openWeek({ ...pin, week: "2025-02-24", shift_worker: false, timing_owner: "onset_week" });
  const nights = ["2025-02-24", "2025-02-25", "2025-02-26", "2025-03-01"].map(wake =>
    ({ wake, main: true, start_at: wake + "T00:30:00+01:00", end_at: wake + "T08:30:00+01:00" }));
  const sleep = action("onset_week", 0, { day: "2025-03-02", received: "2025-03-03", nights,
    week_sealed: true, stream_verified: true });
  const night = nights[3];
  const valid = night[field];
  night[field] = valid.replace("03-01", "02-29");
  expect(week.apply(sleep).reason).toBe("timing_proof");
  night[field] = valid;
  expect(week.apply(sleep).reason).toBe("ok");
});

it("derives the timed session date independently of locale display order", () => {
  const prototype = Intl.DateTimeFormat.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "format")!;
  Object.defineProperty(prototype, "format", { ...descriptor, get: () => () => "01/07/2030" });
  try {
    const start = Date.parse("2030-01-08T03:00:00Z") / 1000;
    const run = action("running", 0, { dose: 10, start_s: start, end_s: start + 600 });
    expect(settle([{ ...pin, zone: "America/New_York" }], [["post", monday, run]])[0]).toMatchObject({ reason: "ok" });
  } finally { Object.defineProperty(prototype, "format", descriptor); }
});

it("skips the boundary lookup for workouts without usable zone bins", () => {
  const checkins = vi.fn(() => []);
  const data = { profile: {}, workouts: [{ date: monday, type: "running", source: "whoop", minutes: 20 }],
    get checkins() { return checkins(); } };
  expect(workoutZones(data, monday, {}, 1)).toBeNull();
  expect(checkins).not.toHaveBeenCalled();
});

it("uses the model sauna curve in session pricing", () => {
  const row = model.catalog.sauna.curve.rows[1], ratio = row.ratio;
  try {
    row.ratio = 0.8;
    expect(sessionFactor("sauna", row.value, 50, "1", 1)?.years).toBe(model.catalog.sauna.shrinkage * Math.log(0.8));
  } finally { row.ratio = ratio; }
});

it("shares the sauna age range across workout factors and time admission", () => {
  const saunaModel = model.catalog.sauna;
  const original = saunaModel.age_range;
  const workouts = Array.from({ length: 28 }, (_, i) => ({
    date: offset(monday, -i), type: "sauna", traditional_sauna: true, minutes: 15,
  }));
  const factors = () => workoutFactors({ profile: {}, workouts }, monday, 50, "1", {}, 1);
  expect(factors().sauna).toBeDefined();
  try {
    saunaModel.age_range = [51, 60];
    expect(factors().sauna).toBeUndefined();
    const week = openWeek(pin);
    expect(week.estimate(sauna(0))).toBeNull();
    expect(week.apply(sauna(0)).reason).toBe("population");
  } finally { saunaModel.age_range = original; }
});

it("uses the model session duration bounds in both quote and receipt", () => {
  const protocol = model.policy.protocol;
  const original = protocol.session_minutes;
  try {
    protocol.session_minutes = [1, 8];
    const week = openWeek(pin), run = action("running", 0, { dose: 9 });
    expect(week.estimate(run)).toBeNull();
    expect(week.apply(run).reason).toBe("proof_or_dose");
    const route = { native_capture: true, clean_segments: true, active_s: 540, elapsed_s: 540,
      covered_s: 540, max_gap_s: 20, path_m: 1500, distance_m: 1500, peak_segment_kmh: 10 };
    expect(recorderMinutes({ ...run, proof: "recorder", provider: "app_recorder", route })).toBeNull();
    expect(routeSummary("running", [[[0, 0, 0, 5], [540, 0, 0.01, 5]]], 540, 1500)).toBeNull();
  } finally { protocol.session_minutes = original; }
});
