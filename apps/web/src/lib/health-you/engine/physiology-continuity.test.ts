import { describe, expect, it } from "vitest";
import { fromRaw } from "./index";
import { offset } from "./model";

const at = "2031-06-21";
const signals = [
  { key: "resting-heart-rate", unit: "bpm", baseline: 61, change: 9 },
  { key: "total-sleep-minutes", unit: "min", baseline: 370, change: -60 },
];

function observations(signal: (typeof signals)[number]) {
  return Array.from({ length: 84 }, (_, i) => ({
    date: offset(at, i - 83),
    key: signal.key,
    unit: signal.unit,
    value: signal.baseline,
    method: "overnight",
    provider: "garmin",
    device_id: "wrist-z",
  }));
}

function weekly(metrics: ReturnType<typeof observations>) {
  return fromRaw(
    { joined: offset(at, -84), profile: { age: 54, sex: "female", preferred_source: "garmin" }, metrics },
    at,
  ).days_aged;
}

describe.each(signals)("$key weekly source continuity", (signal) => {
  it("compares the same weekdays when the watch begins recording two additional days", () => {
    const expanded = observations(signal)
      .map((row, i) => ({ ...row, value: row.value + (i % 7 >= 5 ? signal.change : 0) }))
      .filter((_, i) => i >= 70 || i % 7 < 5);
    expect(weekly(expanded)).toBe(7);

    // A sustained change on the five already observed weekdays still registers.
    const changed = expanded.map((row) => ({
      ...row,
      value: row.value + (row.date >= offset(at, -13) ? signal.change : 0),
    }));
    expect(weekly(changed)).toBeGreaterThanOrEqual(7.05);
  });

  it("starts a new comparison when a different watch of the same brand has a fixed offset", () => {
    const original = observations(signal);
    const shifted = original.map((row, i) =>
      i < 70 ? row : { ...row, value: row.value + signal.change },
    );
    expect(weekly(shifted)).toBeGreaterThanOrEqual(7.05);

    const replacement = shifted.map((row, i) => (i < 70 ? row : { ...row, device_id: "wrist-a" }));
    expect(weekly(replacement)).toBe(7);
  });

  it("keeps the established preferred watch while a second watch reports conflicting readings", () => {
    const changed = observations(signal).map((row, i) =>
      i < 70 ? row : { ...row, value: row.value + signal.change },
    );
    const before = weekly(changed);
    const overlapping = changed.slice(-14).map((row) => ({
      ...row,
      device_id: "wrist-a",
      value: signal.baseline,
    }));
    expect(before).toBeGreaterThanOrEqual(7.05);
    expect(weekly([...changed, ...overlapping])).toBe(before);
  });
});
