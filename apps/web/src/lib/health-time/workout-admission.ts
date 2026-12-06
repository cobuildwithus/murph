import { workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import { toLocalDayKey } from "@murphai/contracts";
import type { Prisma } from "@prisma/client";
import { healthRecordCapability } from "../health-wins/flag";
import { isObject, offset } from "../health-you/engine/model";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { healthTimeLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { openTimeReceipts } from "./receipt";
import { factSchema, type Candidate, type TimedCandidate } from "./earning-week";
import { WorkoutReservations, type Reservation } from "./workout-reservations";
import { workoutIdentity } from "./ledger";
import { sourceCandidate, type ProjectedWorkout } from "./workout-source";

import type { MemberEvidence } from "../health-you/engine/model";
import { workoutZoneEdges } from "../health-you/engine/workout-zones";

function workoutAvailable(summary: unknown) {
  if (!isObject(summary) || summary.workouts == null) return true;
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
    if (junction) pace.add(name);
  }
  for (const c of connections) {
    include(c.provider,c.connectedAt);
    for (const s of c.sources) {
      const availability = s.resourceAvailabilitySummaryJson;
      if (!workoutAvailable(availability)) continue;
      include(s.sourceProviderSlug,s.firstSeenAt,c.provider === "junction");
    }
  }
  if (healthRecordCapability()?.route) providers.add("app_recorder");
  return { workouts: [...providers].sort(), pace: [...pace].sort() };
}

export function workoutCandidates(zone: string, workouts: ProjectedWorkout[], recordings: Candidate[],
  dates: Set<string>, zones: Set<string>, clock: Date, observedAt: string, evidence?: MemberEvidence) {
  const ready = new Map<string,TimedCandidate | null>();
  function include(candidate: TimedCandidate) {
    const previous = ready.get(candidate.sourceId);
    if (previous === undefined) ready.set(candidate.sourceId,candidate);
    else if (previous?.revision !== candidate.revision) ready.set(candidate.sourceId,null);
  }
  for (const recording of recordings) {
    if (recording.action.op === "workout") include({ ...recording, action: recording.action, sourceKind: "workout" });
  }
  for (const workout of workouts) {
    if (Date.parse(workout.end) > +clock) continue;
    const candidate = sourceCandidate(workout,zone,dates,zones,observedAt);
    if (!candidate) continue;
    if (evidence && workout.bins?.length) {
      candidate.action.edges = workoutZoneEdges({date:candidate.action.day},evidence,workout.provider);
    }
    include(candidate);
  }
  return [...ready.values()].filter(candidate => candidate !== null);
}

async function knownWorkoutCopies(memberId: string, ids: string[]) {
  const known = new Set<string>();
  for (let start = 0; start < ids.length; start += 512) {
    const batch = ids.slice(start,start+512);
    const keys = batch.map(id => healthTimeLookupKeys(memberId,workoutIdentity(id)).candidates);
    const rows = await getPrisma().healthTimeEntry.findMany({ where: { memberId, lookup: { in: keys.flat() } }, select: { lookup: true } });
    const present = new Set(rows.map(row => row.lookup));
    batch.forEach((id,i) => { if (keys[i].some(key => present.has(key))) known.add(id); });
  }
  return known;
}

/** Receipts own the reservation date, including aliases spanning midnight. */
export async function readWorkoutReservations(memberId: string, candidates: Candidate[], signal: AbortSignal) {
  const timed = candidates.filter(candidate => candidate.action.op === "workout");
  const known = await knownWorkoutCopies(memberId,[...new Set(timed.map(candidate => candidate.sourceId))]);
  const dates = new Set(timed.filter(candidate => !known.has(candidate.sourceId)).map(candidate => candidate.action.day));
  const spans: Reservation[] = [];
  if (dates.size) {
    // Allow for midnight and a changed pin zone across the international date line.
    const nearbyDays = new Set([...dates].flatMap(date => [-2,-1,0,1,2].map(delta => offset(date,delta))));
    const nearby = await getPrisma().healthTimeEntry.findMany({ where: { memberId, kind: { in: ["workout_alias","occurrence"] },
      day: { in: [...nearbyDays].map(dbDate) } } });
    for (const row of await openTimeReceipts(memberId,nearby,signal)) {
      if (row.kind === "workout_alias") spans.push({ owner: row.occurrenceId, day: row.day, interval: row.interval });
      if (row.kind !== "occurrence" || row.sourceKind !== "workout") continue;
      const { interval } = factSchema.parse(row.settlement.state.fact);
      if (interval) spans.push({ owner: row.sourceId, day: row.day, interval });
    }
  }
  return new WorkoutReservations(known, spans);
}
