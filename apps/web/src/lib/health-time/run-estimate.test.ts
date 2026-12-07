import { expect, it } from "vitest";
import { PacedWeek } from "./paced-week";
import { runEstimatePoints } from "./run-estimate";
import type { PacedPin } from "./types";

const day = "2031-02-04", start = Date.parse(day + "T10:00:00Z");
const pin: PacedPin = { version: "time-5", week: "2031-02-03", zone: "UTC", sex: "2", age: 48,
  eligible: true, movement_ok: true, zones_ok: true, food_ok: false, lane: "steps", step_provider: "garmin",
  sleep_provider: null, step_wear: "unknown", workout_providers: ["app_recorder"], pace_providers: ["app_recorder"],
  reserve: {}, history: {}, gap: 0, coverage: 0, panel: 0 };

function week(overrides: Partial<PacedPin> = {}, receiptVersion = 4) {
  const frozen = { ...pin, ...overrides };
  return { pin: frozen, receiptVersion, book: new PacedWeek(frozen) };
}

it("prices growing recorder effort on an expanded steps pin and ends at the run's peak", () => {
  const current = week();
  const points = runEstimatePoints(current, day, start, true)!;
  expect(points[0]).toEqual({ movingSeconds: 60, amount: 275 });
  expect(points[29]).toEqual({ movingSeconds: 1800, amount: 8278 });
  // Past 56 minutes more of the run counts in steps (60 settles at 12,032 and 90 at 7,030), so the points end there.
  expect(points.at(-1)).toEqual({ movingSeconds: 3360, amount: 12094 });
  points.slice(1).forEach((point, index) => expect(point.amount).toBeGreaterThanOrEqual(points[index]!.amount));
  expect(current.book.balance.standard).toEqual([0, 0, 0]);
});

it("withholds a recorder premium on pre-expansion steps pins or without dated pulse clearance", () => {
  expect(runEstimatePoints(week({ pace_providers: ["garmin"] }, 3), day, start, true)).toBeNull();
  expect(runEstimatePoints(week({ lane: "steps_zones", pace_providers: undefined }, 3), day, start, true)).toBeNull();
  expect(runEstimatePoints(week(), day, start, false)).toBeNull();
});

it.each(["time-3", "time-5"] as const)("prices a %s sessions pin at the sessions tariff", version => {
  const current = week({ version, lane: "sessions", pace_providers: [] }, 3);
  const points = runEstimatePoints(current, day, start, false)!;
  const session = current.book.estimate({ kind: "running", day, dose: 24, eligible_on_day: true });
  expect(session!.standard[1]).toBeGreaterThan(0);
  expect(points[23]).toEqual({ movingSeconds: 1440, amount: session!.standard[1] });
  expect(points.at(-1)?.movingSeconds).toBe(180 * 60);
});

it("deducts earlier credits when the weekly sessions cap binds", () => {
  const current = week({ lane: "sessions" });
  const fresh = runEstimatePoints(current, day, start, true)!;
  current.book.admitFact({ day: pin.week, slot: "aerobic", id: "previous-session", dose: 160 });
  const remaining = runEstimatePoints(current, day, start, true)!;
  expect(remaining[19]!.amount).toBeGreaterThan(0);
  expect(remaining[19]!.amount).toBeLessThan(fresh.at(-1)!.amount);
  expect(remaining.at(-1)!.amount).toBe(remaining[19]!.amount);
});

it("returns null once a legacy run already owns today's class and date", () => {
  const current = week({ version: "time-3", lane: "sessions" }, 3);
  current.book.admitFact({ day, slot: "aerobic", dose: 15, id: "running/" + day });
  expect(runEstimatePoints(current, day, start, false)).toBeNull();
});
