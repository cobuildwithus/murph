import { toLocalDayKey } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { ambulatoryWorkout, timeWorkoutKind, workoutFamilies, type TimedWorkoutKind } from "@murphai/health-metrics/wearable-provider-catalog";
import { createHash } from "node:crypto";
import type { TimedCandidate } from "./earning-week";
import { bounded } from "./types";

export const projectedWorkout = z.object({
  provider: z.enum(workoutFamilies), sourceId: z.string().min(1).max(200),
  kind: z.custom<TimedWorkoutKind>(value => typeof value === "string" && timeWorkoutKind(value) === value),
  minutes: z.number().positive().optional(), corroborationRequired: z.literal(true).optional(), bins: z.array(z.number().nonnegative()).max(20).optional(),
  start: z.iso.datetime({offset:true}), end: z.iso.datetime({offset:true}),
  moving_s: z.number().nullable(), distance_m: z.number().nullable(),
});
export type ProjectedWorkout = z.infer<typeof projectedWorkout>;
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function sourceCandidate(workout: ProjectedWorkout, zone: string, movement: Set<string>, zones: Set<string>, observedAt: string): TimedCandidate | null {
  const start = Date.parse(workout.start), end = Date.parse(workout.end);
  const elapsedMinutes = (end - start) / 60_000;
  if (!bounded(elapsedMinutes,1,480)) return null;
  const minutes = workout.minutes ?? elapsedMinutes;
  if (!bounded(minutes,1,Math.ceil(elapsedMinutes))) return null;
  const day = toLocalDayKey(start,zone), id = workout.sourceId;
  return { sourceKind: "workout", sourceId: id, observedAt, revision: digest(workout), action: {
    op: "workout", id, kind: workout.kind, day, received: day, interval: [start/1000,end/1000],
    dose: workout.kind === "strength_session" ? 1 : ambulatoryWorkout(workout.kind) ? elapsedMinutes : minutes, minutes, bins: workout.bins,
    moving_s: workout.moving_s, distance_m: workout.distance_m, provider: workout.provider, proof: "device",
    ...(workout.corroborationRequired ? { recorded: true } : { original: true }),
    eligible_on_day: movement.has(day), zones_allowed_on_day: zones.has(day), complete: true, identity_resolved: true,
  } };
}
