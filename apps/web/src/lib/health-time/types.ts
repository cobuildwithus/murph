import { day, isObject, model, type Sex } from "../health-you/engine/model";
import { knownSensors } from "../health-you/engine/observations";
import catalog from "./catalog.time-2.json";

export { catalog };
export const classes = new Map(catalog.classes.map(row => [row.id, row]));
export type Frequency = "aerobic" | "zone" | "sauna" | "lift";
export type Timing = "onset_week" | "sri_week";
export type Slot = Frequency | Timing | "sleep" | "steps" | "activity" | "fibre";
export type Family = "motion" | "food" | "sleep";
export type Mode = "personal" | "reference";
export type Triple = [low: 0, estimate: number, high: number];
export type Amounts = Record<Mode, Triple>;
export type Days = Record<Slot, Map<string, number>>;
export interface Pin {
  version: "time-2";
  week: string;
  zone?: string;
  age: number;
  sex: Sex;
  eligible: boolean;
  movement_ok: boolean;
  food_ok: boolean;
  zones_ok: boolean;
  gap: number;
  coverage: number;
  panel: number;
  history: Partial<Record<Frequency, number>>;
  reserve: Partial<Record<Family, number>>;
  lane: "sessions" | "zones" | "steps" | "steps_zones" | "full_day";
  step_provider: string | null;
  sleep_provider: string | null;
  step_wear: "full" | "unknown";
  timing_owner?: Timing | null;
  shift_worker?: boolean;
  setting?: "conservative" | "default" | "generous";
}

export type QualificationPin = Omit<Pin,"version">;
export type PacedSlot = "lift" | "sauna";
export interface PacedPin extends Omit<Pin, "version"> {
  version: "time-3" | "time-5";
  workout_providers?: string[];
  pace_providers?: string[];
  sleep_stream?: string | null;
  step_stream?: string | null;
  schedule?: Partial<Record<PacedSlot, number>>;
  /** Opaque references to authenticated schedule or frequency evidence, retained by the pin opener. */
  schedule_provenance?: Partial<Record<PacedSlot, { source: "game" | "verified_history"; evidenceKey: string }>>;
}
export type Time3Pin = PacedPin & { version: "time-3" };
export type WeekPin = Pin | PacedPin;
export type Time3Amounts = Amounts & { standard: Triple };

// Evidence values are checked at the proof boundary. A malformed attestation earns zero.
export interface Plan {
  assessment?: unknown;
  strength_purpose?: unknown;
  catalogVersion?: unknown;
  id?: unknown;
  received?: unknown;
  schedule_days?: unknown;
  pre_count?: unknown;
  cadences?: unknown;
  planned_run?: unknown;
  moving_s?: unknown;
  distance_m?: unknown;
  kind: string;
  day: string;
  dose: number;
  eligible_on_day?: boolean;
}
export function supportedCatalog(plan: Plan) {
  return !("catalogVersion" in plan) || plan.catalogVersion === catalog.version;
}
// Legacy proof values are narrowed at qualification. Timed inputs additionally require a validated span.
type ProofField = "proof" | "provider" | "original" | "recorded" | "complete" | "identity_resolved" |
  "deleted" | "partial" | "off_body" | "pain_or_stop" | "zones_allowed_on_day" | "minutes" |
  "bins" | "edges" | "standard" | "elapsed_s" | "route" | "movement_visible" | "unique_photo" |
  "own_joined" | "credited" | "matched" | "main" | "full_wear" | "traditional" | "week_sealed" |
  "stream_verified" | "protocol" | "paired_s" | "matching_s" | "stable_offset" | "nights";
interface EvidenceAction extends Plan, Partial<Record<ProofField,unknown>> {
  id: string;
  received: string;
}
export interface DailyAction extends EvidenceAction { op?: undefined; [proofField: string]: unknown }
export interface TimedAction extends EvidenceAction {
  op: "workout";
  interval: [startMs: number, endMs: number];
  provider: string;
}
export type WorkoutInput = Omit<TimedAction,"dose"> & { dose?: number; movingMs?: number | null; zoneMs?: number[] };
export type Action = DailyAction | TimedAction;
export type WorkoutMethod = "hrr" | "hrmax" | "absolute" | "session" | "recorded";
export interface Fact {
  method?: WorkoutMethod;
  mv?: [number, number];
  provider?: string;
  overlap?: number;
  run?: true;
  interval?: [number, number];
  slot: Slot;
  dose: number;
  day: string;
  id: string;
}
export type Dose = Pick<Fact, "slot" | "day" | "dose" | "overlap">;

export function bounded(value: unknown, lo: number, hi: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi;
}
export function localDate(value: string) {
  if (typeof value !== "string" || !value || day(value) !== value || value.startsWith("0000")) throw new Error("Expected an ISO local date");
  return value;
}
function validBudget(value: unknown, keys: string[]) {
  return isObject(value) && Object.entries(value).every(([k, v]) => keys.includes(k) && bounded(v, 0, 100000));
}
export function validatePin(m: Pin) {
  const protocol = model.policy.protocol;
  if (m.version !== "time-2" || new Date(localDate(m.week)).getUTCDay() !== 1 ||
    ![m.eligible, m.movement_ok, m.food_ok, m.zones_ok].every(v => typeof v === "boolean") ||
    !bounded(m.age, protocol.min_age, protocol.max_age + 1) || m.age >= protocol.max_age + 1 ||
    !["1", "2"].includes(m.sex) || !["sessions", "steps", "zones", "steps_zones", "full_day"].includes(m.lane) ||
    !["full", "unknown"].includes(m.step_wear) || !bounded(m.gap, -30, 30) ||
    ![m.step_provider, m.sleep_provider].every(v => v === null || knownSensors.includes(v)) ||
    !bounded(m.coverage, 0, 1) || !bounded(m.panel, 0, 1) ||
    !validBudget(m.history, ["lift", "aerobic", "zone", "sauna"]) || !validBudget(m.reserve, ["motion", "sleep", "food"]) ||
    (m.timing_owner != null && !["onset_week", "sri_week"].includes(m.timing_owner)) ||
    (m.setting !== undefined && !["conservative", "default", "generous"].includes(m.setting)))
    throw new Error("Unsupported weekly pin");
}
