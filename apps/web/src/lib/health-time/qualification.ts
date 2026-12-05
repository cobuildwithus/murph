import { lookup, model } from "../health-you/engine/model";
import { knownSensors } from "../health-you/engine/observations";
import { measuredZones } from "../health-you/engine/workout-zones";
import { recorderMinutes, timingDose } from "./proofs";
import { bounded, classes, type Pin, type Action, type Slot } from "./types";

export type Rejection = "unpriced" | "profile" | "incomplete" | "unresolved_identity" | "timing_proof" |
  "other_owner" | "exposure_mismatch" | "photo_proof" | "route_proof" | "movement_gate" | "zones_missing" |
  "proof_or_dose" | "population" | "zone_gate" | "duplicate" | "outside_window" | "date_settled" |
  "wear_missing" | "photo_identity" | "unresolved_interval";

export function qualify(m: Pin, a: Action): Rejection | { slot: Slot; dose: number } {
  const rule = classes.get(a.kind)?.rule;
  if (!rule || rule === "none") return "unpriced";
  if (!m.eligible || a.eligible_on_day !== true) return "profile";
  if (a.complete !== true || a.deleted || a.partial || a.off_body || a.pain_or_stop) return "incomplete";
  if (a.identity_resolved !== true) return "unresolved_identity";
  if (a.kind === "onset_week" || a.kind === "sri_week") {
    const dose = timingDose(m, a);
    return dose === null ? "timing_proof" : { slot: a.kind, dose };
  }
  if (rule === "sleep" && m.timing_owner === "sri_week") return "other_owner";
  const lifting = rule === "bodyweight" || rule === "lift";
  if (lifting) {
    if (a.assessment || a.strength_purpose === false) return "exposure_mismatch";
    if ((rule === "bodyweight" || a.proof === "photo") &&
      (a.proof !== "photo" || a.strength_purpose !== true || a.movement_visible !== true || a.unique_photo !== true))
      return "photo_proof";
  }
  const stepsOwn = m.lane === "steps" || m.lane === "steps_zones";
  const zonesOwn = m.lane === "zones" || m.lane === "steps_zones";
  const proxy = lookup(model.daily.workout_proxy, a.kind);
  if (a.proof === "recorder") {
    const minutes = recorderMinutes(a);
    if (minutes === null || proxy === undefined) return "route_proof";
    if (!m.movement_ok) return "movement_gate";
    if (m.lane === "full_day" || (stepsOwn && a.kind !== "cycling")) return "other_owner";
    if (zonesOwn) return "zones_missing";
    return { slot: "aerobic", dose: minutes * proxy };
  }
  if (!m.movement_ok && rule !== "sleep" && rule !== "fibre") return "movement_gate";
  const device = a.proof === "device" && a.original === true && typeof a.provider === "string" && knownSensors.includes(a.provider);
  const { dose } = a;
  const protocol = model.policy.protocol;
  if (rule === "fibre") {
    return m.food_ok && a.proof === "whole_day" && bounded(dose, 0, protocol.max_meal_fibre)
      ? { slot: "fibre", dose } : "proof_or_dose";
  }
  if (lifting) {
    const photo = a.proof === "photo" && a.own_joined === true && a.credited === true && a.matched === true;
    return dose === 1 && (photo || (device && bounded(a.minutes, 1, 480))) ? { slot: "lift", dose } : "proof_or_dose";
  }
  if (!device) return "proof_or_dose";
  if (rule === "sauna") {
    if (dose !== 1 || a.traditional !== true || !bounded(a.minutes, 1, 480)) return "proof_or_dose";
    const [low, high] = model.catalog.sauna.age_range;
    return m.sex === "1" && bounded(m.age, low, high) ? { slot: "sauna", dose } : "population";
  }
  if (rule === "sleep") {
    const [lo, hi] = protocol.sleep_bounds;
    return a.provider === m.sleep_provider && a.main === true && bounded(dose, lo, hi)
      ? { slot: "sleep", dose } : "proof_or_dose";
  }
  if (rule === "steps") {
    if (!stepsOwn) return "other_owner";
    return a.provider === m.step_provider && a.provider !== "research_hip" && Number.isInteger(dose) && bounded(dose, 1, protocol.max_steps)
      ? { slot: "steps", dose } : "proof_or_dose";
  }
  if (rule === "activity") {
    if (m.lane !== "full_day") return "other_owner";
    return a.provider === "research_hip" && a.full_wear === true && bounded(dose, 0, protocol.max_equivalent_minutes)
      ? { slot: "activity", dose } : "proof_or_dose";
  }
  if (!bounded(dose, 1, 480)) return "proof_or_dose";
  if (m.lane === "full_day" || (stepsOwn && !model.daily.nonstep.includes(a.kind))) return "other_owner";
  if (zonesOwn) {
    if (!m.zones_ok) return "zone_gate";
    const edges = a.edges ?? (a.provider === "whoop" && a.standard === true ? model.projection.whoop_default_hrr : null);
    const pair = measuredZones({ minutes: dose, zone_min: a.bins, type: a.kind }, a.provider, edges);
    return pair ? { slot: "zone", dose: pair.mod + 2 * pair.vig } : "zones_missing";
  }
  return proxy === undefined ? "zones_missing" : { slot: "aerobic", dose: proxy * dose };
}
