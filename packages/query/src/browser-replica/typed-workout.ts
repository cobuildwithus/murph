import { ambulatoryWorkout, providerReportedRun, timeWorkoutKind, workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import type { CanonicalEntity } from "../canonical-entities.ts";
import { isDeletionSentinelObservation } from "../observation-sentinels.ts";
import { readWearableExternalRef } from "../wearables/observation.ts";

const record = (value: unknown): value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function workoutProvenance(externalRef: unknown, origin: Record<string,unknown>, deletions: ReadonlyMap<string, number>) {
  const ref = readWearableExternalRef(externalRef);
  const system = ref?.system;
  const reportedRun = system === "junction" && origin.normalizerVersion === "junction-reported-run.v1";
  const junction = system === "junction" && (origin.normalizerVersion === "junction-workout.v2" || reportedRun);
  const oura = system === "oura" && origin.normalizerVersion === "oura-workout.v1";
  const whoop = system === "whoop" && origin.normalizerVersion === "whoop-typed-workout.v1";
  if (!junction && !oura && !whoop) return null;
  const provider = workoutProviderFamily(origin.sourceProviderSlug);
  if (!provider || !ref?.resourceId) return null;
  const deleted = oura || whoop ? deletions.get(JSON.stringify([system,ref.resourceId])) : undefined;
  if (deleted !== undefined && !(Date.parse(ref.version ?? "") > deleted)) return null;
  return { provider, junction, reportedRun, whoop, ref };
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

function runMovingMs(minutes: unknown, elapsedMs: number, useElapsed: boolean) {
  if (typeof minutes === "number") return Math.round(minutes * 60000);
  return useElapsed && elapsedMs > 0 ? elapsedMs : null;
}

/** Only normalized recording fields cross the private replica boundary. */
export async function projectTypedWorkout(entity: CanonicalEntity, deletions: ReadonlyMap<string, number>) {
  const { workout, dataOrigin, source, externalRef, activityType, distanceKm } = entity.attributes;
  if (entity.kind !== "activity_session" || source !== "device" || !record(workout) || !record(dataOrigin) ||
    !workout.sourceWorkoutId || typeof workout.startedAt !== "string" || typeof workout.endedAt !== "string") return null;
  const provenance = workoutProvenance(externalRef, dataOrigin, deletions);
  if (!provenance) return null;
  const { provider, junction, reportedRun, whoop, ref } = provenance;
  const kind = timeWorkoutKind(junction ? workout.sport : activityType);
  if (!kind || (reportedRun && kind !== "running")) return null;
  const key = JSON.stringify([ref.system,ref.resourceType,ref.resourceId,ref.facet]);
  const hash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
  const sourceId = Array.from(new Uint8Array(hash),byte => byte.toString(16).padStart(2,"0")).join("");
  const zoneMs = ambulatoryWorkout(kind) ? undefined : indexedZoneMilliseconds(workout.heartRateZones,provider);
  const elapsedMs = Date.parse(workout.endedAt) - Date.parse(workout.startedAt);
  const movingMs = reportedRun ? null : runMovingMs(junction ? workout.movingTimeMinutes : null, elapsedMs, providerReportedRun(provider, kind));
  return { sourceId, provider, kind, start: workout.startedAt, end: workout.endedAt,
    ...(whoop && { corroborationRequired: true }), ...(zoneMs && { zoneMs }),
    movingMs,
    distance_m: typeof distanceKm === "number" ? distanceKm * 1000 : null };
}

function indexedZoneMilliseconds(zones: unknown, provider: string) {
  if (!Array.isArray(zones) || !zones.length || zones.length > 20 || !zones.every(record)) return;
  const bins = [...zones].sort((left,right) => Number(left.zone) - Number(right.zone));
  const first = bins[0]?.zone;
  if (first !== 0 && !(first === 1 && provider !== "whoop")) return;
  if (bins.every((bin,index) => bin.zone === first + index && typeof bin.durationMinutes === "number"))
    return bins.map(bin => Math.round(Number(bin.durationMinutes) * 60000));
}
