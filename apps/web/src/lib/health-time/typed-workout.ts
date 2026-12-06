import { ambulatoryWorkout as ambulatory } from "@murphai/health-metrics/wearable-provider-catalog";
import { distance, lookup, model } from "../health-you/engine/model";
import { qualify, type Rejection } from "./qualification";
import { bounded, catalog, type Fact, type PacedPin, type Plan, type TimedAction } from "./types";

export { ambulatory };
// Time-5 SPEC § Classify effort before pricing. The running floors are 2.6 and 4 mph.
const moderateMetresPerSecond = 2.6 * 0.44704;
const vigorousMetresPerSecond = 4 * 0.44704;
const maximumMetresPerSecond = catalog.recorder_kmh.running[1] / 3.6;

export function combined(pin: PacedPin) {
  return pin.lane === "steps_zones" && pin.zones_ok && Boolean(pin.workout_providers?.length) &&
    Boolean(pin.step_provider && pin.step_provider !== "research_hip");
}

export function absoluteRun(plan: Plan) {
  const moving = plan.moving_s, metres = plan.distance_m;
  if (plan.kind !== "running" || !bounded(moving,1,plan.dose * 60 + 1e-6) ||
    !bounded(metres,0,maximumMetresPerSecond * moving)) return null;
  const speed = metres / moving;
  return { method: "absolute" as const,
    mod: speed >= moderateMetresPerSecond && speed < vigorousMetresPerSecond ? moving / 60 : 0,
    vig: speed >= vigorousMetresPerSecond ? moving / 60 : 0 };
}

export function selectWorkout(pin: PacedPin, action: TimedAction): Fact | Rejection {
  if (!bounded(distance(action.day,pin.week),0,6)) return "outside_window";
  if (!pin.eligible || !action.eligible_on_day) return "profile";
  const { day, id, interval, provider } = action;
  if (!ambulatory(action.kind)) {
    const qualified = qualify({ ...pin, version: "time-2" },action);
    if (typeof qualified === "string") return qualified;
    return qualified.dose ? { ...qualified, day, id, interval, provider, method: "session" } : "other_owner";
  }
  return ambulatoryFact(pin,action);
}

function eligiblePace(pin: PacedPin, action: TimedAction) {
  return combined(pin) && action.zones_allowed_on_day !== false && action.proof !== "recorder_summary" &&
    pin.workout_providers?.includes(action.provider) ? absoluteRun(action) : null;
}

function ambulatoryFact(pin: PacedPin, action: TimedAction): Fact | Rejection {
  const { day, id, interval, provider } = action;
  const pace = eligiblePace(pin,action);
  const mod = pace?.mod ?? 0, vig = pace?.vig ?? 0;
  const session = pin.lane === "sessions" && action.original === true;
  const dose = session ? lookup(model.daily.workout_proxy,action.kind)! * action.dose : vig ? mod + 2 * vig : 0;
  const run = action.kind === "running";
  if (!run && !dose) return "other_owner";
  return { day, id, interval, provider, dose, slot: session ? "aerobic" : "zone",
    overlap: vig ? mod + vig : 0, method: session ? "session" : pace?.method ?? "recorded",
    mv: [mod,vig], ...(run && { run: true }) };
}
