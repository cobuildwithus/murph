import { toLocalDayKey } from "@murphai/contracts";
import { mondayOf } from "../health-you/commitments/catalog";
import { offset } from "../health-you/engine/model";
import * as z from "@murphai/contracts/zod-runtime";
import { providerReportedRun, timeWorkoutKind, workoutFamilies, type TimedWorkoutKind } from "@murphai/health-metrics/wearable-provider-catalog";
import { createHash } from "node:crypto";
import type { TimedCandidate } from "./earning-week";
import { bounded, type PacedPin } from "./types";

export const projectedWorkout = z.object({
  provider: z.enum(workoutFamilies), sourceId: z.string().min(1).max(200),
  kind: z.custom<TimedWorkoutKind>(value => typeof value === "string" && timeWorkoutKind(value) === value),
  corroborationRequired: z.literal(true).optional(), zoneMs: z.array(z.number().int().nonnegative()).max(20).optional(),
  start: z.iso.datetime({offset:true}), end: z.iso.datetime({offset:true}),
  movingMs: z.number().int().nonnegative().nullable(), distance_m: z.number().nullable(),
});
export type ProjectedWorkout = z.infer<typeof projectedWorkout>;
export type DeviceWorkoutCandidate = TimedCandidate & { workout: ProjectedWorkout };
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const recorderSourceId = (activityId: string) => digest(["app_recorder", activityId]);

/** Each Monday starts in its own pin's zone. The previous week lasts until that instant. */
export function workoutCalendar(defaultZone: string, zones = new Map<string,string>()) {
  return (startMs: number) => {
    const localDay = (week: string) => toLocalDayKey(startMs,zones.get(week) ?? defaultZone);
    const monday = mondayOf(toLocalDayKey(startMs,defaultZone)), next = offset(monday,7);
    const owner = localDay(next) >= next ? next : localDay(monday) >= monday ? monday : offset(monday,-7);
    const day = localDay(owner), sunday = offset(owner,6);
    return day > sunday ? sunday : day;
  };
}

export function sourceCandidate(workout: ProjectedWorkout, earningDay: ReturnType<typeof workoutCalendar>, movement: Set<string>, zones: Set<string>, observedAt: string): DeviceWorkoutCandidate | null {
  const start = Date.parse(workout.start), end = Date.parse(workout.end);
  if (!bounded(end-start,60000,480*60000)) return null;
  const id = workout.sourceId, day = earningDay(start);
  return { workout, sourceKind: "workout", sourceId: id, observedAt, revision: digest(workout), action: {
    op: "workout", id, kind: workout.kind, day, received: day, interval: [start,end],
    zoneMs: workout.zoneMs,
    movingMs: workout.movingMs, distance_m: workout.distance_m, provider: workout.provider, proof: "device",
    ...(workout.corroborationRequired ? { recorded: true } : { original: !providerReportedRun(workout.provider, workout.kind) }),
    eligible_on_day: movement.has(day), zones_allowed_on_day: zones.has(day), complete: true, identity_resolved: true,
  } };
}

export function workoutForPin(candidate: DeviceWorkoutCandidate, pin: PacedPin): TimedCandidate {
  const {action, workout} = candidate;
  if (action.original !== false) return candidate;
  if (!pin.pace_providers?.includes(workout.provider)) {
    // Older reported-run replicas always projected null motion, including on combined pins with implicit pace.
    return {...candidate, revision: digest({...workout, movingMs: null}), action: {...action, movingMs: null}};
  }
  // An old replica may corroborate an owner until its stamped revision arrives.
  return workout.movingMs === null ? {...candidate, action: {...action, recorded: true}} : candidate;
}
