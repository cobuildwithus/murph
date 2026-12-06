import { workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import type { CanonicalEntity } from "../canonical-entities.ts";
import { isDeletionSentinelObservation } from "../observation-sentinels.ts";
import { readWearableExternalRef } from "../wearables/observation.ts";

const typeMap = new Map<string,string>([
  ...["run","running","trail-run","trail-running","treadmill-run","indoor-running","outdoor-running","virtual-run"].map(k => [k,"running"] as const),
  ...["walk","walking","outdoor-walking","indoor-walking"].map(k => [k,"walking"] as const),
  ...["hike","hiking"].map(k => [k,"hiking"] as const),
]);
const record = (v: unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function workoutProvenance(externalRef: unknown, origin: Record<string,unknown>, deletions: ReadonlyMap<string, number>) {
  const ref = readWearableExternalRef(externalRef);
  const system = ref?.system;
  const junction = system === "junction" && origin.normalizerVersion === "junction-workout.v2";
  const oura = system === "oura" && origin.normalizerVersion === "oura-workout.v1";
  const whoop = system === "whoop" && origin.normalizerVersion === "whoop-typed-workout.v1";
  if (!junction && !oura && !whoop) return null;
  const provider = workoutProviderFamily(origin.sourceProviderSlug);
  if (!provider || !ref?.resourceId) return null;
  const deleted = oura || whoop ? deletions.get(JSON.stringify([system,ref.resourceId])) : undefined;
  if (deleted !== undefined && !(Date.parse(ref.version ?? "") > deleted)) return null;
  return { provider, junction, whoop, resourceId: ref.resourceId };
}

export function workoutDeletions(entities: readonly CanonicalEntity[]) {
  const revisions = new Map<string, number>();
  for (const entity of entities) {
    if (!isDeletionSentinelObservation(entity)) continue;
    const ref = readWearableExternalRef(entity.attributes.externalRef);
    if ((ref?.system !== "oura" && ref?.system !== "whoop") || ref.resourceType !== "workout" || !ref.resourceId) continue;
    const time = Date.parse(ref.version ?? "");
    const key = JSON.stringify([ref.system,ref.resourceId]);
    if (Number.isFinite(time)) revisions.set(key, Math.max(time, revisions.get(key) ?? -Infinity));
  }
  return revisions;
}

/** Only normalized recording fields cross the private replica boundary. */
export function projectTypedWorkout(entity: CanonicalEntity, deletions: ReadonlyMap<string, number>) {
  const a = entity.attributes, w = a.workout, origin = a.dataOrigin;
  if (entity.kind !== "activity_session" || a.source !== "device" || !record(w) || !record(origin) ||
    typeof w.sourceWorkoutId !== "string" || !w.sourceWorkoutId || typeof w.startedAt !== "string" || typeof w.endedAt !== "string") return null;
  const provenance = workoutProvenance(a.externalRef, origin, deletions);
  if (!provenance) return null;
  const { provider, junction, whoop, resourceId } = provenance;
  const kind = typeMap.get(String(junction ? w.sport : a.activityType).toLowerCase().replaceAll("_","-"));
  if (!kind) return null;
  return { ...(!junction && { native: true }), ...(whoop && { corroborationRequired: true }), kind, provider, start: w.startedAt, end: w.endedAt, sourceId: junction ? resourceId : w.sourceWorkoutId,
    instrument: typeof origin.sourceInstanceId === "string" ? origin.sourceInstanceId : null,
    moving_s: junction && typeof w.movingTimeMinutes === "number" ? w.movingTimeMinutes * 60 : null,
    distance_m: typeof a.distanceKm === "number" ? a.distanceKm * 1000 : null };
}
