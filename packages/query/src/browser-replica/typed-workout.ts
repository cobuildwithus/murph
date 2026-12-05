import type { CanonicalEntity } from "../canonical-entities.ts";
import { readWearableExternalRef } from "../wearables/observation.ts";

const providers = ["apple","garmin","whoop","oura","fitbit","polar"];
const typeMap = new Map<string,string>([
  ...["run","running","trail-run","trail-running","treadmill-run","indoor-running","outdoor-running","virtual-run"].map(k => [k,"running"] as const),
  ...["walk","walking","outdoor-walking","indoor-walking"].map(k => [k,"walking"] as const),
  ...["hike","hiking"].map(k => [k,"hiking"] as const),
]);
const record = (v: unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function workoutProvenance(externalRef: unknown, origin: Record<string,unknown>) {
  const system = readWearableExternalRef(externalRef)?.system;
  const junction = system === "junction" && origin.normalizerVersion === "junction-workout.v2";
  const oura = system === "oura" && origin.normalizerVersion === "oura-workout.v1";
  const whoop = system === "whoop" && origin.normalizerVersion === "whoop-typed-workout.v1";
  if (!junction && !oura && !whoop) return null;
  const provider = ["apple-watch","apple-health-kit"].includes(String(origin.sourceProviderSlug)) ? "apple" : origin.sourceProviderSlug;
  return { provider, junction, whoop };
}

/** Only normalized recording fields cross the private replica boundary. */
export function projectTypedWorkout(entity: CanonicalEntity) {
  const a = entity.attributes, w = a.workout, origin = a.dataOrigin;
  if (entity.kind !== "activity_session" || a.source !== "device" || !record(w) || !record(origin) ||
    typeof w.sourceWorkoutId !== "string" || !w.sourceWorkoutId || typeof w.startedAt !== "string" || typeof w.endedAt !== "string") return null;
  const provenance = workoutProvenance(a.externalRef, origin);
  if (!provenance) return null;
  const { provider, junction, whoop } = provenance;
  if (typeof provider !== "string" || !providers.includes(provider)) return null;
  const kind = typeMap.get(String(junction ? w.sport : a.activityType).toLowerCase().replaceAll("_","-"));
  if (!kind) return null;
  return { ...(!junction && { native: true }), ...(whoop && { corroborationRequired: true }), kind, provider, start: w.startedAt, end: w.endedAt, sourceId: w.sourceWorkoutId,
    instrument: typeof origin.sourceInstanceId === "string" ? origin.sourceInstanceId : null,
    moving_s: junction && typeof w.movingTimeMinutes === "number" ? w.movingTimeMinutes * 60 : null,
    distance_m: typeof a.distanceKm === "number" ? a.distanceKm * 1000 : null };
}
