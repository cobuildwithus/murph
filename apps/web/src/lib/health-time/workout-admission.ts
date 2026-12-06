import { junctionPaceCapability, workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import { toLocalDayKey } from "@murphai/contracts";
import type { Prisma } from "@prisma/client";
import { healthRecordCapability } from "../health-wins/flag";
import { isObject, offset } from "../health-you/engine/model";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { healthTimeLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { openTimeReceipts } from "./receipt";
import { factSchema, type Candidate, type OpenedRow } from "./earning-week";
import { WorkoutReservations, type Reservation } from "./workout-reservations";
import { revisedWorkoutIdentity, workoutIdentity } from "./ledger";
import { sourceCandidate, type DeviceWorkoutCandidate, type ProjectedWorkout } from "./workout-source";

import type { MemberEvidence } from "../health-you/engine/model";
import { workoutZoneEdges } from "../health-you/engine/workout-zones";

function workoutAvailable(summary: unknown) {
  if (!isObject(summary) || !Object.hasOwn(summary,"workouts")) return true;
  const value = summary.workouts;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  return typeof value === "string" && ["true","1","available","active","connected","ok","supported"].includes(value.trim().toLowerCase());
}

export async function connectedWorkoutProviders(db: Prisma.TransactionClient, member: string, week: string, zone: string) {
  const connections = await db.deviceConnection.findMany({ where: { userId: member, status: "active" },
    select: { provider: true, connectedAt: true, sources: { where: { status: "connected" },
      select: { sourceProviderSlug: true, firstSeenAt: true, resourceAvailabilitySummaryJson: true } } } });
  const providers = new Set<string>();
  const pace = new Set<string>();
  function include(slug: string, at: Date, junction = false) {
    const name = workoutProviderFamily(slug);
    if (!name || toLocalDayKey(at,zone) >= week) return;
    providers.add(name);
    if (junction && junctionPaceCapability[name]) pace.add(name);
  }
  for (const connection of connections) {
    include(connection.provider,connection.connectedAt);
    for (const source of connection.sources) {
      const availability = source.resourceAvailabilitySummaryJson;
      if (!workoutAvailable(availability)) continue;
      include(source.sourceProviderSlug,source.firstSeenAt,connection.provider === "junction");
    }
  }
  if (healthRecordCapability()?.route) {
    providers.add("app_recorder");
    pace.add("app_recorder");
  }
  return { workouts: [...providers].sort(), pace: [...pace].sort() };
}

export function workoutCandidates(earningDay: (instant: number) => string, workouts: ProjectedWorkout[],
  dates: Set<string>, zones: Set<string>, clock: Date, observedAt: string, evidence?: MemberEvidence) {
  const ready = new Map<string,DeviceWorkoutCandidate | null>();
  function include(candidate: DeviceWorkoutCandidate) {
    const previous = ready.get(candidate.sourceId);
    if (previous === undefined) ready.set(candidate.sourceId,candidate);
    else if (previous?.revision !== candidate.revision) ready.set(candidate.sourceId,null);
  }
  for (const workout of workouts) {
    if (Date.parse(workout.end) > +clock) continue;
    const candidate = sourceCandidate(workout,earningDay,dates,zones,observedAt);
    if (!candidate) continue;
    if (evidence && workout.zoneMs?.length) {
      candidate.action.edges = workoutZoneEdges({date:candidate.action.day},evidence,workout.provider);
    }
    include(candidate);
  }
  return [...ready.values()].filter(candidate => candidate !== null);
}

function reservation(row: OpenedRow): Reservation | undefined {
  if (row.kind === "workout_alias") return { owner:row.occurrenceId, day:row.day, ownerDay:row.ownerDay, spanGroup:row.spanGroup, interval:row.interval };
  if (row.kind !== "occurrence" || row.sourceKind !== "workout") return;
  const { interval } = factSchema.parse(row.settlement.state.fact);
  if (interval) return { owner:row.sourceId, day:row.day, interval };
}

/** Resolve known copies and their corrections before matching any newly arriving peers. */
export async function readWorkoutReservations(memberId: string, candidates: Candidate[], signal: AbortSignal) {
  const known = new Set<string>(), spans: Reservation[] = [], dates = new Set<string>();
  const book = new WorkoutReservations(known,spans);
  const timed = candidates.flatMap(({action,sourceId}) => action.op === "workout" ? [{action,sourceId}] : []);
  for (let start = 0; start < timed.length; start += 512) {
    const batch = timed.slice(start,start+512);
    const keys = batch.flatMap(({sourceId,action}) => [workoutIdentity(sourceId),revisedWorkoutIdentity(sourceId,action.interval)])
      .flatMap(key => healthTimeLookupKeys(memberId,key).candidates);
    const rows = await getPrisma().healthTimeEntry.findMany({where:{memberId,lookup:{in:keys}}});
    const copies = new Map<string,Reservation>();
    const revised = new Set<string>();
    for (const row of await openTimeReceipts(memberId,rows,signal)) {
      const span = reservation(row);
      if (!span) continue;
      if (row.kind === "workout_alias" && row.revised) {
        spans.push(span);
        revised.add(JSON.stringify([row.copyId,row.interval]));
      } else if (row.kind === "occurrence" || row.kind === "workout_alias") copies.set(row.kind === "occurrence" ? row.sourceId : row.copyId,span);
    }
    for (const {sourceId,action} of batch) {
      const previous = copies.get(sourceId);
      if (!previous) dates.add(action.day);
      else if (revised.has(JSON.stringify([sourceId,action.interval]))) known.add(sourceId);
      else book.hold(sourceId,previous,action.day,action.interval);
    }
  }
  if (dates.size) {
    // Allow for midnight and a changed pin zone across the international date line.
    const nearbyDays = new Set([...dates].flatMap(date => [-2,-1,0,1,2].map(delta => offset(date,delta))));
    const nearby = await getPrisma().healthTimeEntry.findMany({ where: { memberId, kind: { in: ["workout_alias","occurrence"] },
      day: { in: [...nearbyDays].map(dbDate) } } });
    for (const row of await openTimeReceipts(memberId,nearby,signal)) {
      const span = reservation(row);
      if (span) spans.push(span);
    }
  }
  return book;
}
