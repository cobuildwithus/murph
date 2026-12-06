import { toLocalDayKey } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { createHash } from "node:crypto";
import type { Candidate } from "./earning-week";

export const projectedWorkout = z.object({ provider: z.enum(["apple","garmin","whoop","oura","fitbit","polar"]),
  sourceId: z.string().min(1).max(200), kind: z.enum(["running","walking","hiking"]), instrument: z.string().nullable(), native: z.literal(true).optional(), corroborationRequired: z.literal(true).optional(),
  start: z.iso.datetime({offset:true}), end: z.iso.datetime({offset:true}), moving_s: z.number().nullable(), distance_m: z.number().nullable() });
export type ProjectedWorkout = z.infer<typeof projectedWorkout>;
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const projectedCopyId = (w: ProjectedWorkout) => digest([w.provider,w.sourceId,...(w.native ? ["native"] : [])]);

export function sourceCandidate(w: ProjectedWorkout, zone: string, allowed: Set<string>, zones: Set<string>, observedAt: string): Candidate {
  const id = projectedCopyId(w), day = toLocalDayKey(w.start,zone);
  const start_s = Math.floor(Date.parse(w.start)/1000), end_s = Math.floor(Date.parse(w.end)/1000);
  return { sourceKind: "workout", sourceId: id, observedAt, revision: digest(w), action: {
    id, kind: w.kind, day, received: day, start_s, end_s, dose: (end_s-start_s)/60,
    moving_s: w.moving_s, distance_m: w.distance_m, provider: w.provider, proof: "device", ...(w.corroborationRequired ? { recorded: true } : { original: true }),
    eligible_on_day: allowed.has(day), zones_allowed_on_day: zones.has(day), complete: true, identity_resolved: true,
  } };
}
