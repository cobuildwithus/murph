import { workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import { toLocalDayKey } from "@murphai/contracts";
import type { Prisma } from "@prisma/client";
import { healthRecordCapability } from "../health-wins/flag";
import { isObject, offset } from "../health-you/engine/model";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { healthTimeLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { openTimeReceipts } from "./receipt";
import { factSchema, type Candidate } from "./earning-week";
import { WorkoutReservations, type Reservation } from "./workout-reservations";
import { workoutIdentity } from "./ledger";
import { digest, sourceCandidate, type ProjectedWorkout } from "./workout-source";
import { workoutSpan } from "./typed-workout";
import type { PacedPin } from "./types";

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
      if (isObject(availability) && availability.workouts === false) continue;
      include(s.sourceProviderSlug,s.firstSeenAt,c.provider === "junction");
    }
  }
  if (healthRecordCapability()?.route) providers.add("app_recorder");
  return { workouts: [...providers].sort(), pace: [...pace].sort() };
}

export function workoutCandidates(pin: PacedPin, workouts: ProjectedWorkout[], recordings: Candidate[],
  dates: Set<string>, zones: Set<string>, clock: Date, observedAt: string) {
  const device = workouts.filter(w => Date.parse(w.end) <= +clock).map(w => sourceCandidate(w,pin.zone!,dates,zones,observedAt));
  const ready = new Map<string,Candidate | null>();
  const from = offset(pin.week,-1), through = offset(pin.week,7);
  for (const c of [...recordings,...device]) {
    const sourceId = c.sourceKind === "workout" ? c.sourceId : digest([c.action.provider,c.sourceId]);
    const action = { ...c.action, id: sourceId, op: "workout", zones_allowed_on_day: zones.has(c.action.day) };
    if (action.day < from || action.day > through || typeof workoutSpan(pin,action) === "string") continue;
    const previous = ready.get(sourceId);
    if (previous === undefined) ready.set(sourceId,{ ...c, action, sourceKind: "workout", sourceId });
    else if (previous?.revision !== c.revision) ready.set(sourceId,null);
  }
  return [...ready.values()].filter(c => c !== null);
}

export async function knownWorkoutCopies(memberId: string, ids: string[]) {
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

/** Copy ownership is permanent. Only intervals near this week's dates can intersect it. */
export async function readWorkoutReservations(memberId: string, week: string, candidates: Candidate[], signal: AbortSignal) {
  const ids = [...new Set(candidates.filter(c => c.sourceKind === "workout").map(c => c.sourceId))];
  const known = await knownWorkoutCopies(memberId,ids), spans: Reservation[] = [];
  if (known.size < ids.length) {
    const entries = getPrisma().healthTimeEntry;
    const nearby = await entries.findMany({ where: { memberId, kind: { in: ["workout_alias","occurrence"] },
      day: { gte: dbDate(offset(week,-2)), lte: dbDate(offset(week,8)) } } });
    for (const row of await openTimeReceipts(memberId,nearby,signal)) {
      if (row.kind === "workout_alias") spans.push({ owner: row.occurrenceId, day: row.day, interval: row.interval });
      if (row.kind !== "occurrence" || row.sourceKind !== "workout") continue;
      const { interval } = factSchema.parse(row.settlement.state.fact);
      if (interval) spans.push({ owner: row.sourceId, day: row.day, interval });
    }
  }
  return new WorkoutReservations(known, spans);
}
