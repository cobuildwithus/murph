import { isValidIanaTimeZone, toLocalDayKey } from "@murphai/contracts";
import { isDeepStrictEqual } from "node:util";
import { bounded, type DailyAction as Action, type Fact, type Pin, type Time3Pin } from "../../src/lib/health-time/types";
import type { Week, Receipt } from "../../src/lib/health-time/week";
import { openWeek, PacedWeek, type Time3Receipt, type SealReceipt } from "../../src/lib/health-time/paced-week";
import { isObject } from "../../src/lib/health-you/engine/model";

export type SettlementPin = (Pin | Time3Pin) & { zone: string };
type HistoricalPin = Omit<Pin, "version"> & { version?: undefined; zone: string };
const historicalFields = new Set<string>([
  "version", "week", "zone", "age", "sex", "eligible", "movement_ok", "food_ok", "zones_ok", "lane",
  "gap", "coverage", "panel", "history", "reserve", "step_provider", "sleep_provider", "step_wear",
  "timing_owner", "shift_worker", "setting",
] satisfies (keyof HistoricalPin)[]);

function restorePin(pin: SettlementPin | HistoricalPin): SettlementPin {
  if (pin.version !== undefined) {
    if (pin.version !== "time-2" && pin.version !== "time-3") throw Error("Expected a legacy pin");
    return pin;
  }
  for (const key of Object.keys(pin)) {
    if (!historicalFields.has(key)) throw new Error("Unrecognized unversioned pin");
  }
  return { ...pin, version: "time-2" };
}

export type Operation = ["post", week: string, action: Action] | ["withdraw", week: string, key: string]
  | ["seal", week: string, asOfLocalDate: string];
type Interval = [start: number, end: number];

function timedInterval(action: Action, fact: Fact, zone: string): Interval | null {
  const { start_s: start, end_s: end } = action;
  const minutes = fact.slot === "lift" || fact.slot === "sauna" ? action.minutes : action.dose;
  const duration = action.proof === "recorder" && isObject(action.route) ? action.route.elapsed_s :
    typeof minutes === "number" ? minutes * 60 : null;
  if (!bounded(start, 0, 1e11) || !bounded(end, start, 1e11) || start === end ||
    !Number.isInteger(start) || !Number.isInteger(end) || typeof duration !== "number" ||
    Math.abs(end - start - duration) > 1 || toLocalDayKey(start * 1000, zone) !== action.day) return null;
  return [start, end];
}

/** Fold one member's ordered operations across all supplied pins, including zero-credit facts. */
export function replayLegacyOperations(pins: readonly (SettlementPin | HistoricalPin)[], operations: readonly Operation[]) {
  const weeks = new Map<string, { pin: SettlementPin; week: Week | PacedWeek }>();
  for (const input of pins) {
    const pin = restorePin(input);
    const old = weeks.get(pin.week);
    if (old && !isDeepStrictEqual(old.pin, pin)) throw new Error("Conflicting week pin");
    if (!isValidIanaTimeZone(pin.zone)) throw new Error("Invalid pinned zone");
    if (!old) weeks.set(pin.week, { pin, week: openWeek(pin) });
  }
  const final = new Set<string>(), photos = new Set<string>(), intervals: Interval[] = [];
  return operations.map((op): Receipt | Time3Receipt | SealReceipt | "withdrawn" | "already_final" => {
    if (op[0] === "withdraw") {
      const key = op[2];
      if (typeof key !== "string" || !key) throw new Error("Missing canonical identity");
      if (final.has(key)) return "already_final";
      final.add(key);
      return "withdrawn";
    }
    if (op[0] !== "post" && op[0] !== "seal") throw new Error("Unknown settlement operation");
    const entry = weeks.get(op[1]);
    if (!entry) throw new Error("Missing supported week pin");
    if (op[0] === "seal") {
      if (!(entry.week instanceof PacedWeek)) throw new Error("Seal requires a time-3 pin");
      return entry.week.seal(op[2]);
    }
    const action = op[2];
    if (final.has(action.id)) return entry.week.rejection("duplicate");
    let interval: Interval | null = null;
    const receipt = entry.week.apply(action, fact => {
      if (action.proof === "photo")
        return typeof action.photo_key === "string" && action.photo_key && !photos.has(action.photo_key) ? null : "photo_identity";
      if (["aerobic", "zone", "lift", "sauna"].includes(fact.slot)) {
        const span = fact.interval ?? timedInterval(action, fact, entry.pin.zone);
        if (!span || intervals.some(([s, e]) => s < span[1] && e > span[0])) return "unresolved_interval";
        interval = span;
      }
      return null;
    });
    if (receipt.reason === "ok" || receipt.reason === "no_increment") {
      final.add(action.id);
      if (interval) intervals.push(interval);
      if (action.proof === "photo" && typeof action.photo_key === "string") photos.add(action.photo_key);
    }
    return receipt;
  });
}
