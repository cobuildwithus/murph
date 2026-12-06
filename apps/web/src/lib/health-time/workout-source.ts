import { toLocalDayKey } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { createHash } from "node:crypto";
import { offset } from "../health-you/engine/model";
import type { Candidate } from "./earning-week";

export const projectedWorkout = z.object({ provider: z.enum(["apple","garmin","whoop","oura","fitbit","polar"]),
  sourceId: z.string().min(1).max(200), kind: z.enum(["running","walking","hiking"]), instrument: z.string().nullable(), native: z.literal(true).optional(), corroborationRequired: z.literal(true).optional(),
  start: z.iso.datetime({offset:true}), end: z.iso.datetime({offset:true}), moving_s: z.number().nullable(), distance_m: z.number().nullable() });
export const stagedWorkout = projectedWorkout.extend({ observedAt: z.iso.datetime() });
export type StagedWorkout = z.infer<typeof stagedWorkout>;
export type ProjectedWorkout = z.infer<typeof projectedWorkout>;
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const key = (w: ProjectedWorkout) => JSON.stringify([w.provider,w.sourceId,...(w.native ? ["native"] : [])]);

/** Unchanged evidence keeps its first publication time. Retain the last timely revision across the deadline. */
export function stageWorkouts(current: ProjectedWorkout[], prior: StagedWorkout[], observedAt: string, zone: string) {
  const previous = new Map(prior.map(w => [key(w),w]));
  const today = toLocalDayKey(observedAt,zone);
  const result: StagedWorkout[] = [];
  const seen = new Map<string,string>();
  const present = new Set(current.map(key));
  for (const w of current) {
    const id = key(w), old = previous.get(id);
    const date = toLocalDayKey(w.start,zone);
    if (today > offset(date,2)) continue;
    previous.delete(id);
    const stamp = digest(w), last = seen.get(id);
    if (last && last !== stamp) {
      const index = result.findIndex(r => key(r) === id);
      if (index >= 0) result.splice(index,1);
    }
    if (last) continue;
    seen.set(id,stamp);
    const { observedAt: first, ...body } = old ?? { ...w, observedAt };
    result.push({ ...w, observedAt: digest(body) === stamp ? first : observedAt });
  }
  for (const old of previous.values()) {
    const day = toLocalDayKey(old.start,zone);
    if (present.has(key(old)) && day >= offset(today,-62) && today > offset(day,2)) result.push(old);
  }
  return result;
}

export function sourceCandidate(w: StagedWorkout, zone: string, allowed: Set<string>, zones: Set<string>): Candidate {
  const id = digest(key(w)), day = toLocalDayKey(w.start,zone);
  const start_s = Math.floor(Date.parse(w.start)/1000), end_s = Math.floor(Date.parse(w.end)/1000);
  return { sourceKind: "workout", sourceId: id, observedAt: w.observedAt, revision: digest(w), action: {
    id, kind: w.kind, day, received: toLocalDayKey(w.observedAt,zone), start_s, end_s, dose: (end_s-start_s)/60,
    moving_s: w.moving_s, distance_m: w.distance_m, provider: w.provider, proof: "device", ...(w.corroborationRequired ? { recorded: true } : { original: true }),
    eligible_on_day: allowed.has(day), zones_allowed_on_day: zones.has(day), complete: true, identity_resolved: true,
  } };
}
