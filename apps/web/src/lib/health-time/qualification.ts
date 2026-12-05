import { saunaPopulation } from "../health-you/engine/workouts";
import { lookup, model, validSessionMinutes } from "../health-you/engine/model";
import { knownSensors, onsetLog } from "../health-you/engine/observations";
import { measuredZones, zoneMinuteTolerance } from "../health-you/engine/workout-zones";
import { recorderMinutes, sriLogBenefit, timingDose } from "./proofs";
import { bounded, catalog, classes, supportedCatalog, type Pin, type Action, type Dose, type Slot, type Fact, type PacedPin } from "./types";

export type Rejection = "unpriced" | "profile" | "incomplete" | "unresolved_identity" | "timing_proof" |
  "other_owner" | "exposure_mismatch" | "photo_proof" | "route_proof" | "movement_gate" | "zones_missing" |
  "proof_or_dose" | "population" | "zone_gate" | "duplicate" | "outside_window" | "date_settled" |
  "wear_missing" | "photo_identity" | "workout_proof" | "unresolved_interval";

type Qualified = Rejection | Pick<Fact, "slot" | "dose" | "overlap" | "run">;
const stepsOwn = (m: Pin) => m.lane === "steps" || m.lane === "steps_zones";
const zonesOwn = (m: Pin) => m.lane === "zones" || m.lane === "steps_zones";

export function qualify(m: Pin, a: Action, effort?: PacedPin): Qualified {
  const rule = classes.get(a.kind)?.rule;
  if (!supportedCatalog(a) || !rule || rule === "none") return "unpriced";
  if (!m.eligible || a.eligible_on_day !== true) return "profile";
  if (a.complete !== true || a.deleted || a.partial || a.off_body || a.pain_or_stop) return "incomplete";
  if (a.identity_resolved !== true) return "unresolved_identity";
  if (a.kind === "onset_week" || a.kind === "sri_week") {
    const dose = timingDose(m, a);
    return dose === null ? "timing_proof" : { slot: a.kind, dose };
  }
  if (rule === "sleep" && m.timing_owner === "sri_week") return "other_owner";
  const result = ruleDose(m, a, rule);
  return effort ? qualifyV4(m, a, effort, result) : result;
}

function qualifyV4(m: Pin, a: Action, effort: PacedPin, result: Qualified): Qualified {
  if (!["running", "walking", "hiking"].includes(a.kind)) return result;
  if (typeof result !== "string") return a.kind === "running" ? { ...result, run: true } : result;
  if (!["other_owner", "zones_missing", "zone_gate"].includes(result)) return result;
  if (m.lane === "steps_zones" && m.zones_ok && m.step_provider && m.step_provider !== "research_hip" &&
    a.proof === "device" && effort.zone_provider && a.provider === effort.zone_provider) {
    const pair = actionZones(a);
    if (pair && pair.vig > 0) return { slot: "zone", dose: pair.mod + 2 * pair.vig, overlap: pair.mod + pair.vig,
      ...(a.kind === "running" && { run: true }) };
  }
  return a.kind === "running" ? { slot: "zone", dose: 0, run: true } : result;
}

/** The checks keep the reference order: the first one that fails names the reason. */
function ruleDose(m: Pin, a: Action, rule: string): Qualified {
  const lifting = rule === "bodyweight" || rule === "lift";
  const gate = lifting ? strengthGate(rule, a) : null;
  if (gate) return gate;
  if (a.proof === "recorder" || a.proof === "recorder_summary") return recordedDose(m, a);
  if (!m.movement_ok && rule !== "sleep" && rule !== "fibre") return "movement_gate";
  const device = a.proof === "device" && a.original === true && typeof a.provider === "string" && knownSensors.includes(a.provider);
  if (rule === "fibre") return fibreDose(m, a);
  if (lifting) return liftDose(a, device);
  if (!device) return "proof_or_dose";
  if (rule === "sauna") return saunaDose(m, a);
  if (rule === "sleep") return sleepDose(m, a);
  if (rule === "steps") return stepsDose(m, a);
  if (rule === "activity") return activityDose(m, a);
  return sessionDose(m, a);
}

function strengthGate(rule: string, a: Action): Rejection | null {
  if (a.assessment || a.strength_purpose === false) return "exposure_mismatch";
  if ((rule === "bodyweight" || a.proof === "photo") &&
    (a.proof !== "photo" || a.strength_purpose !== true || a.movement_visible !== true || a.unique_photo !== true))
    return "photo_proof";
  return null;
}

/** Launch-1 accepts a sealed first-party summary. The full route proof retains its own stricter checks. */
export function summaryMinutes(a: Action) {
  const bounds = lookup(catalog.recorder_kmh, a.kind);
  if (!bounds || a.provider !== "app_recorder" || a.original !== true || !validSessionMinutes(a.dose) ||
    (typeof a.elapsed_s !== "number" || !validSessionMinutes(a.elapsed_s / 60) || a.elapsed_s < a.dose * 60) || !bounded(a.distance_m, 100, 1e6)) return null;
  return bounded(a.distance_m * 0.06 / a.dose, bounds[0], bounds[1]) ? a.dose : null;
}

function recordedDose(m: Pin, a: Action): Qualified {
  const proxy = lookup(model.daily.workout_proxy, a.kind);
  const minutes = a.proof === "recorder_summary" ? summaryMinutes(a) : recorderMinutes(a);
  if (minutes === null || proxy === undefined) return "route_proof";
  if (!m.movement_ok) return "movement_gate";
  if (m.lane === "full_day" || (stepsOwn(m) && a.kind !== "cycling")) return "other_owner";
  if (zonesOwn(m)) return "zones_missing";
  return { slot: "aerobic", dose: minutes * proxy };
}

function fibreDose(m: Pin, a: Action): Qualified {
  const { dose } = a;
  return m.food_ok && a.proof === "whole_day" && bounded(dose, 0, model.policy.protocol.max_meal_fibre)
    ? { slot: "fibre", dose } : "proof_or_dose";
}

function liftDose(a: Action, device: boolean): Qualified {
  const { dose } = a;
  const photo = a.proof === "photo" && a.own_joined === true && a.credited === true && a.matched === true;
  return dose === 1 && (photo || (device && validSessionMinutes(a.minutes))) ? { slot: "lift", dose } : "proof_or_dose";
}

function saunaDose(m: Pin, a: Action): Qualified {
  const { dose } = a;
  if (dose !== 1 || a.traditional !== true || !validSessionMinutes(a.minutes)) return "proof_or_dose";
  return saunaPopulation(m.age, m.sex) ? { slot: "sauna", dose } : "population";
}

function sleepDose(m: Pin, a: Action): Qualified {
  const { dose } = a;
  const [lo, hi] = model.policy.protocol.sleep_bounds;
  return a.provider === m.sleep_provider && a.main === true && bounded(dose, lo, hi)
    ? { slot: "sleep", dose } : "proof_or_dose";
}

function stepsDose(m: Pin, a: Action): Qualified {
  const { dose } = a;
  if (!stepsOwn(m)) return "other_owner";
  return a.provider === m.step_provider && a.provider !== "research_hip" && Number.isInteger(dose) && bounded(dose, 1, model.policy.protocol.max_steps)
    ? { slot: "steps", dose } : "proof_or_dose";
}

function activityDose(m: Pin, a: Action): Qualified {
  const { dose } = a;
  if (m.lane !== "full_day") return "other_owner";
  return a.provider === "research_hip" && a.full_wear === true && bounded(dose, 0, model.policy.protocol.max_equivalent_minutes)
    ? { slot: "activity", dose } : "proof_or_dose";
}

export function actionZones(a: Action) {
  if (a.zones_allowed_on_day === false) return null;
  return measuredZones({ minutes: a.dose, zone_min: a.bins, type: a.kind }, a.provider,
      () => a.edges ?? (a.provider === "whoop" && a.standard === true ? model.projection.whoop_default_hrr : null));
}

function sessionDose(m: Pin, a: Action): Qualified {
  const { dose } = a;
  if (!validSessionMinutes(dose)) return "proof_or_dose";
  if (m.lane === "full_day" || (stepsOwn(m) && !model.daily.nonstep.includes(a.kind))) return "other_owner";
  if (zonesOwn(m)) {
    if (!m.zones_ok) return "zone_gate";
    const pair = actionZones(a);
    return pair ? { slot: "zone", dose: pair.mod + 2 * pair.vig } : "zones_missing";
  }
  const proxy = lookup(model.daily.workout_proxy, a.kind);
  return proxy === undefined ? "zones_missing" : { slot: "aerobic", dose: proxy * dose };
}

/** Stored doses are already in slot units (weighted minutes or retained log benefit where applicable). */
export function validFactDose({ slot, dose }: Dose) {
  const protocol = model.policy.protocol;
  const [min, max] = protocol.session_minutes;
  switch (slot) {
    case "lift":
    case "sauna": return dose === 1;
    case "steps": return Number.isInteger(dose) && bounded(dose, 1, protocol.max_steps);
    case "sleep": return bounded(dose, protocol.sleep_bounds[0], protocol.sleep_bounds[1]);
    case "activity": return bounded(dose, 0, protocol.max_equivalent_minutes);
    case "fibre": return bounded(dose, 0, protocol.max_meal_fibre);
    case "zone": return bounded(dose, 0, 2 * (max + zoneMinuteTolerance));
    case "aerobic": return Object.values(model.daily.workout_proxy).some(w => bounded(dose, min * w, max * w));
    case "onset_week": return bounded(dose, 0, Math.max(0, -onsetLog(0)));
    case "sri_week": return bounded(dose, 0, sriLogBenefit(100));
    default: return false;
  }
}
