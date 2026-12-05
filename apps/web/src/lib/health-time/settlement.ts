import { isDeepStrictEqual } from "node:util";
import { bounded, type Action, type Fact, type WeekPin } from "./types";
import type { Week, Receipt } from "./week";
import { openWeek, PacedWeek, type Time3Receipt, type SealReceipt } from "./paced-week";
import { isObject } from "../health-you/engine/model";

export type SettlementPin = WeekPin & { zone: string };
export type Operation = ["post", week: string, action: Action] | ["withdraw", week: string, key: string]
  | ["seal", week: string, asOfLocalDate: string];
type Interval = [start: number, end: number];

function timedInterval(action: Action, fact: Fact, zone: Intl.DateTimeFormat): Interval | null {
  const { start_s: start, end_s: end } = action;
  const minutes = fact.slot === "lift" || fact.slot === "sauna" ? action.minutes : action.dose;
  const duration = action.proof === "recorder" && isObject(action.route) ? action.route.elapsed_s :
    typeof minutes === "number" ? minutes * 60 : null;
  if (!bounded(start, 0, 1e11) || !bounded(end, start, 1e11) || start === end ||
    !Number.isInteger(start) || !Number.isInteger(end) || typeof duration !== "number" ||
    Math.abs(end - start - duration) > 1 || zone.format(start * 1000) !== action.day) return null;
  return [start, end];
}

/** Fold one member's ordered operations across all supplied pins, including zero-credit facts. */
export function settle(pins: readonly SettlementPin[], operations: readonly Operation[]) {
  const weeks = new Map<string, { pin: SettlementPin; week: Week | PacedWeek; zone: Intl.DateTimeFormat }>();
  for (const input of pins) {
    const pin = input.version === undefined ? { ...input, version: "time-2" as const } : input;
    const old = weeks.get(pin.week);
    if (old && !isDeepStrictEqual(old.pin, pin)) throw new Error("Conflicting week pin");
    if (typeof pin.zone !== "string" || !pin.zone) throw new Error("Missing pinned zone");
    if (!old) weeks.set(pin.week, { pin, week: openWeek(pin),
      zone: new Intl.DateTimeFormat("en-CA", { timeZone: pin.zone, year: "numeric", month: "2-digit", day: "2-digit" }) });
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
        const span = timedInterval(action, fact, entry.zone);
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
