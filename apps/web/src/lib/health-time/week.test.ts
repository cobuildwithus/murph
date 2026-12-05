import { describe, expect, it } from "vitest";
import { factor } from "../health-you/engine/daily";
import { legacyRiskAnchor, reservedLogs } from "../health-you/engine";
import { model, scale } from "../health-you/engine/model";
import { pricingProfile } from "./pricing";
import { routeSummary, sriPairs } from "./proofs";
import { settle, type SettlementPin } from "./settlement";
import { catalog, classes, type Action, type Pin } from "./types";
import { Week } from "./week";

const week = "2030-01-07";
const pin: SettlementPin = { version: "time-2", week, zone: "UTC", age: 48, sex: "2", eligible: true, movement_ok: true,
  food_ok: true, zones_ok: true, lane: "sessions", gap: 0, coverage: 0, panel: 0,
  history: {}, reserve: {}, sleep_provider: "apple", step_provider: "apple", step_wear: "full" };
function action(kind: string, dose: number, more: Partial<Action> = {}): Action {
  return { id: kind, kind, dose, day: week, received: week, eligible_on_day: true, identity_resolved: true,
    complete: true, proof: "device", original: true, provider: "apple", ...more };
}
const steps = (count: number) => action("steps_day", count, { full_wear: true, id: String(count) });
const photo = (kind: string) => action(kind, 1, { proof: "photo", strength_purpose: true, movement_visible: true,
  unique_photo: true, matched: true, own_joined: true, credited: true, photo_key: "capture" });

describe("time-2 funding", () => {
  it("preserves the release inventory and stable class IDs", () => {
    expect(catalog.model).toBe(model.version);
    expect(catalog.version).toBe("time-2");
    expect(classes.size).toBe(90);
    expect(catalog.classes.filter(c => c.rule === "none")).toHaveLength(64);
  });

  it("takes an independent snapshot of the Monday pin and returns independent receipts", () => {
    const input = structuredClone(pin);
    const w = new Week(input);
    input.eligible = false;
    input.reserve.motion = 1;
    const receipt = w.apply(photo("plank"));
    expect(receipt.credit.reference[1]).toBe(6875);
    receipt.balance.reference[1] = 0;
    expect(w.balance.reference[1]).toBe(6875);
    expect(() => new Week({ ...input, week: "2030-01-08" })).toThrow();
    expect(() => w.apply({ ...photo("plank"), day: "2030-02-30" })).toThrow();
  });

  it("funds watch and photo strength through the same daily maximum, in either order", () => {
    for (const name of ["pushups", "pullups", "abs", "squats", "burpees", "plank"]) {
      const watch = action("strength_session", 1, { minutes: 20 });
      for (const order of [[photo(name), watch], [watch, photo(name)]]) {
        const w = new Week(pin);
        expect(w.apply(order[0]).credit.reference[1]).toBe(6875);
        expect(w.apply(order[1]).reason).toBe("no_increment");
        expect(w.apply(order[1]).reason).toBe("duplicate");
      }
    }
  });

  it("rechecks photo participation and action-date eligibility", () => {
    for (const key of ["eligible_on_day", "identity_resolved", "complete", "movement_visible", "credited",
      "own_joined", "matched", "unique_photo", "strength_purpose"]) {
      expect(new Week(pin).apply({ ...photo("pushups"), [key]: false }).credit.reference).toEqual([0, 0, 0]);
    }
    expect(new Week(pin).apply({ ...photo("plank"), assessment: true }).reason).toBe("exposure_mismatch");
    expect(new Week({ ...pin, movement_ok: false }).apply(photo("plank")).reason).toBe("movement_gate");
  });

  it("reconciles a step estimate with actual wrist counts across ages and wear modes", () => {
    for (const age of [27, 48, 68]) for (const wear of ["full", "unknown"] as const) {
      const w = new Week({ ...pin, age, lane: "steps", step_wear: wear });
      w.apply(steps(5100));
      const before = w.balance;
      const estimate = w.estimate(action("running", 31, { pre_count: 5100, cadences: [138, 138, 138] }));
      expect(w.balance).toEqual(before);
      expect(w.apply(steps(5100 + 31 * 138)).credit).toEqual(estimate);
      expect(w.stepCard("running", 31, week, 5100)).toBeNull();
    }
  });

  it("averages integer increments and distinguishes a missing wrist baseline from a plateau", () => {
    const w = new Week({ ...pin, lane: "steps" });
    for (const kind of ["running", "walking", "hiking"]) {
      const samples = [60, 120, 180];
      const separate = samples.map(c => w.stepCard(kind, 35, week, 3700, [c, c, c])!);
      const mixed = w.stepCard(kind, 35, week, 3700, samples)!;
      for (const mode of ["reference", "personal"] as const) for (const i of [0, 1, 2])
        expect(mixed[mode][i]).toBe(Math.floor(separate.reduce((n, a) => n + a[mode][i], 0) / samples.length + 0.5));
    }
    expect(w.stepCard("running", 45, week, 18000)?.reference).toEqual([0, 0, 0]);
    expect(w.stepCard("running", 45, week, null)).toBeNull();
    expect(w.stepCard("running", 45, week, 0)).toBeTruthy();
    expect(w.stepCard("cycling", 45, week, 0)).toBeNull();
    expect(w.stepCard("running", 45, week, 0, [301])).toBeNull();
  });

  it("orders the three survival horizons even at fractional age near the eligibility boundary", () => {
    for (const age of [20, 48, 80.9]) {
      const rates = (["conservative", "default", "generous"] as const)
        .map(setting => pricingProfile({ ...pin, age, setting }, "reference").rate);
      expect(rates[0]).toBeGreaterThan(0);
      expect(rates[1]).toBeGreaterThan(rates[0]);
      expect(rates[2]).toBeGreaterThan(rates[1]);
    }
  });
});

describe("normalized proof", () => {
  const leg = (t: number, lon: number) => Array.from({ length: 16 }, (_, i) => [t + i * 10, 0, lon + i * 0.0002, 4]);
  const legs = [leg(100, 0), leg(280, 0.03)];
  const route = routeSummary("running", legs, 330, 667.2)!;
  const recorded = action("running", 5, { provider: "app_recorder", proof: "recorder", route });

  it("excludes the pause and its displacement, and requires ordered, covered fixes", () => {
    expect(route.active_s).toBe(300);
    expect(route.covered_s).toBe(300);
    expect(Math.round(route.path_m * 10)).toBe(6672);
    expect(new Week(pin).apply(recorded).credit).toEqual(new Week(pin).apply(action("running", 5)).credit);
    expect(routeSummary("running", legs, 300, 667.2)).toBeNull();
    expect(routeSummary("running", [[legs[0][0], legs[0][0]]], 330, 667.2)).toBeNull();
    const poor = leg(100, 0);
    poor[1][3] = 30;
    expect(routeSummary("running", [poor], 150, 330)?.covered_s).toBe(130);
  });

  it("rejects a route that fails any required summary check", () => {
    for (const changes of [{ active_s: 59 }, { elapsed_s: 28801 }, { covered_s: 284 }, { path_m: 99 },
      { distance_m: 500 }, { peak_segment_kmh: 61 }, { max_gap_s: 31 }, { native_capture: false },
      { clean_segments: false }, { path_m: NaN }])
      expect(new Week(pin).apply({ ...recorded, route: { ...route, ...changes } }).reason).toBe("route_proof");
    for (const kind of ["swimming", "strength_session", "measured_sport", "hiit"])
      expect(new Week(pin).apply({ ...recorded, kind }).credit.reference).toEqual([0, 0, 0]);
  });

  it("counts known pairs at exactly 24 hours and omits both sides of a missing day", () => {
    const states = Array.from({ length: 10080 }, (_, i) => Number(i % 1440 < 480));
    expect(sriPairs(states, 60)).toEqual({ paired_s: 518400, matching_s: 518400 });
    states.fill(-1, 1440, 2880);
    expect(sriPairs(states, 60)).toEqual({ paired_s: 345600, matching_s: 345600 });
    expect(sriPairs(states.slice(1), 60)).toBeNull();
    states[0] = 2;
    expect(sriPairs(states, 60)).toBeNull();
  });

  it("requires four distinct main nights including a weekend and explicit shift clearance", () => {
    const nights = ["08", "09", "10", "13"].map(d => ({ wake: `2030-01-${d}`, main: true,
      start_at: `2030-01-${d}T00:00:00+00:00`, end_at: `2030-01-${d}T08:00:00+00:00` }));
    const sleep = action("onset_week", 1, { day: "2030-01-13", received: "2030-01-15",
      week_sealed: true, stream_verified: true, nights });
    const m: Pin = { ...pin, timing_owner: "onset_week", shift_worker: false };
    expect(new Week(m).apply(sleep).reason).toBe("ok");
    for (const changes of [{ nights: nights.slice(1) }, { nights: [...nights, nights[0]] },
      { nights: [nights[0], nights[1], nights[2], { ...nights[2], wake: "2030-01-11" }] },
      { nights: [{ ...nights[0], start_at: nights[0].start_at.replace("+00:00", "Z") }, ...nights.slice(1)] },
      { received: sleep.day }, { week_sealed: false }, { stream_verified: false }])
      expect(new Week(m).apply({ ...sleep, ...changes }).reason).toBe("timing_proof");
    for (const shift_worker of [undefined, true])
      expect(new Week({ ...m, shift_worker }).apply(sleep).reason).toBe("timing_proof");
  });

  it("rejects incompatible and insufficient SRI epoch evidence", () => {
    const sleep = action("sri_week", 1, { day: "2030-01-13", received: "2030-01-14", week_sealed: true,
      stream_verified: true, protocol: "windred_24h", stable_offset: true, paired_s: 480000, matching_s: 453600 });
    const w = new Week({ ...pin, timing_owner: "sri_week" });
    for (const changes of [{ protocol: "summary" }, { stable_offset: false }, { paired_s: 431999 },
      { paired_s: 518401 }, { matching_s: 480001 }, { matching_s: true }])
      expect(w.apply({ ...sleep, ...changes }).reason).toBe("timing_proof");
    expect(w.apply(sleep).reason).toBe("ok");
    expect(w.apply(action("sleep_duration", 8, { main: true })).reason).toBe("other_owner");
  });
});

it("uses the pinned zone and half-open intervals, including when the next calendar week starts", () => {
  const m = { ...pin, zone: "America/Los_Angeles" };
  const next = "2030-01-14", sunday = "2030-01-13";
  const start = Date.parse("2030-01-14T07:55:00Z") / 1000;
  const session = (id: string, day: string, t: number) =>
    action("running", 10, { id, day, received: day, start_s: t, end_s: t + 600 });
  const receipts = settle([m, { ...m }, { ...m, week: next }], [
    ["post", week, session("a", sunday, start)], ["post", next, session("b", next, start + 300)],
    ["post", next, session("b", next, start + 600)], ["post", next, session("c", next, start)],
  ]);
  expect(receipts.map(r => typeof r === "string" ? r : r.reason)).toEqual(["ok", "unresolved_interval", "ok", "unresolved_interval"]);
  expect(() => settle([m, { ...m, gap: 2 }], [])).toThrow("Conflicting week pin");
});

it("uses legacy risk inputs and reserves only nonpayable, unprojected contributions", () => {
  const age = 40;
  expect(legacyRiskAnchor({ profile: { age, sex: "female" } }, week, age, "2")).toEqual({ gap: 0, coverage: 0, panel: 0 });
  const mult = model.policy.years_per_published_log_unit * scale(age);
  const row = { ...factor("sleep", 7, "h", null, 8, 1), current_years: -mult / 8 };
  const rows = { sleep: row, onset_sd: row, l5_midpoint: row, lifting: row, vo2: row, meal_fibre: row, meal_density: row };
  expect(reservedLogs(rows, age, new Set(["sleep", "onset_sd", "lifting", "meal_fibre"])))
    .toEqual({ motion: 0.125, sleep: 0.125, food: 0.125 });
});
