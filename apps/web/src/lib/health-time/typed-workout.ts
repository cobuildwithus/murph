import { ambulatoryWorkout as ambulatory } from "@murphai/health-metrics/wearable-provider-catalog";
import { distance, lookup, model, validSessionMinutes } from "../health-you/engine/model";
import { qualify, type Rejection } from "./qualification";
import { bounded, catalog, type Fact, type PacedPin, type Plan, type TimedAction, type WorkoutInput } from "./types";

export { ambulatory };
// Time-5 SPEC § Classify effort before pricing. The running floors are 2.6 and 4 mph.
const moderateNmPerMs = 1_162_304;
const vigorousNmPerMs = 1_788_160;
const maximumKmh = catalog.recorder_kmh.running[1];

export function paceEligible(pin: PacedPin, provider: string) {
  const stepOwned = pin.lane === "steps" || pin.lane === "steps_zones";
  // Earlier combined pins encoded pace eligibility in the workout provider list.
  const capable = pin.pace_providers?.includes(provider) ?? pin.lane === "steps_zones";
  return stepOwned && pin.zones_ok && Boolean(pin.step_provider && pin.step_provider !== "research_hip") &&
    capable && Boolean(pin.workout_providers?.includes(provider));
}

/** Distance in metres at the same vigorous floor used to classify the saved run. */
export const runFloorMeters = (movingSeconds: number) => vigorousNmPerMs * movingSeconds / 1e6;

export function absoluteRun(plan: Plan, elapsedMs = Math.round(plan.dose * 60000)) {
  const moving = plan.moving_s, metres = plan.distance_m;
  if (plan.kind !== "running" || !bounded(moving,1,28800) || !bounded(metres,0,1e6)) return null;
  const movingMs = Math.round(moving * 1000), distanceNm = Math.round(metres * 1e9);
  if (movingMs > elapsedMs || distanceNm * 36 > maximumKmh * movingMs * 10_000_000) return null;
  const vigorous = distanceNm >= vigorousNmPerMs * movingMs;
  const moderate = distanceNm >= moderateNmPerMs * movingMs;
  return { method: "absolute" as const, mod: moderate && !vigorous ? movingMs / 60000 : 0,
    vig: vigorous ? movingMs / 60000 : 0 };
}

/** Convert authenticated durations to tariff units at the entrance to pricing. */
export function workoutPricingAction(input: WorkoutInput, pinReceiptVersion: number): TimedAction | null {
  const elapsedMs = input.interval[1] - input.interval[0];
  const minutes = Math.round(elapsedMs / 60000);
  if (!validSessionMinutes(elapsedMs / 60000)) return null;
  const tariffMs = input.proof === "recorder_summary" && typeof input.moving_s === "number" ? input.moving_s * 1000 : elapsedMs;
  const dose = input.kind === "strength_session" ? 1 : ambulatory(input.kind) || input.proof === "recorder_summary" ? tariffMs/60000 : minutes;
  const action = { ...input, dose, minutes, moving_s: input.movingMs != null ? input.movingMs / 1000 : input.moving_s,
    bins:input.zoneMs?.map(duration => duration / 60000) ?? input.bins };
  // Expanded weeks accept a pace-qualified run as the original session for its moving minutes.
  const runMinutes = pinReceiptVersion >= 4 && absoluteRun(action, elapsedMs)?.vig;
  return validSessionMinutes(runMinutes) ? {...action, dose: runMinutes, original: true} : action;
}

export function selectWorkout(pin: PacedPin, action: TimedAction): Fact | Rejection {
  if (!bounded(distance(action.day,pin.week),0,6)) return "outside_window";
  if (!pin.eligible || !action.eligible_on_day) return "profile";
  const { day, id, interval, provider } = action;
  if (!ambulatory(action.kind)) {
    const qualified = qualify(pin,action);
    if (typeof qualified === "string") return qualified;
    return qualified.dose ? { ...qualified, day, id, interval, provider, method: "session" } : "other_owner";
  }
  return ambulatoryFact(pin,action);
}

function eligiblePace(pin: PacedPin, action: TimedAction) {
  const pace = action.zones_allowed_on_day !== false &&
    paceEligible(pin, action.provider) ? absoluteRun(action,action.interval[1]-action.interval[0]) : null;
  // The legacy combined-lane fallback never granted recorder pace. Slower summaries keep their recorded tariff.
  if (action.proof === "recorder_summary" && (!pin.pace_providers || !pace?.vig)) return null;
  return pace;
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
