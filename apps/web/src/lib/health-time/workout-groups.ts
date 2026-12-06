import { workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import { mondayOf as monday } from "../health-you/commitments/catalog";
import { toLocalDayKey } from "@murphai/contracts";
import type { Prisma } from "@prisma/client";
import { healthRecordCapability } from "../health-wins/flag";
import { offset } from "../health-you/engine/model";
import { getPrisma } from "../prisma";
import { openTimeReceipts } from "./receipt";
import { factSchema, type Candidate } from "./earning-week";
import { digest, sourceCandidate, type StagedWorkout } from "./workout-source";
import { sameOccurrence, selectWorkout } from "./typed-workout";
import type { PacedPin } from "./types";

export async function connectedWorkoutProviders(db: Prisma.TransactionClient, member: string, week: string, zone: string) {
  const connections = await db.deviceConnection.findMany({ where: { userId: member, status: "active" },
    select: { provider: true, connectedAt: true, sources: { where: { status: "connected" },
      select: { sourceProviderSlug: true, firstSeenAt: true } } } });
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
    for (const s of c.sources) include(s.sourceProviderSlug,s.firstSeenAt,c.provider === "junction");
  }
  if (healthRecordCapability()?.route) providers.add("app_recorder");
  return { workouts: [...providers].sort(), pace: [...pace].sort() };
}

type WorkoutGroup = { candidate: Candidate; copyIds: string[]; interval: [number,number]; ready: boolean };
export function groupedWorkouts(pin: PacedPin, source: StagedWorkout[], recordings: Candidate[], dates: Set<string>, zones: Set<string>, clock: Date) {
  const today = toLocalDayKey(clock,pin.zone!);
  const device = source.filter(w => Date.parse(w.observedAt) <= +clock && Date.parse(w.end) <= +clock)
    .map(w => sourceCandidate(w,pin.zone!,dates,zones));
  const recorder: Candidate[] = recordings.map(r => ({ ...r, action: { ...r.action,
    id: r.sourceId, zones_allowed_on_day: zones.has(r.action.day), moving_s: r.action.dose*60 } }));
  function eligible(c: Candidate) {
    const individual = selectWorkout({ ...pin, week: monday(c.action.day) },c.action);
    return typeof individual !== "string" || individual === "other_owner";
  }
  const originals = [...device.filter(c => c.action.original),...recorder].filter(eligible);
  const corroborated = device.filter(c => c.action.recorded && originals.some(o =>
    o.action.kind === c.action.kind && o.action.original && sameOccurrence(
      [Number(c.action.start_s),Number(c.action.end_s)], [Number(o.action.start_s),Number(o.action.end_s)])));
  const sorted = [...originals,...corroborated.filter(eligible)].sort((a,b) => Number(a.action.start_s)-Number(b.action.start_s) || a.sourceId.localeCompare(b.sourceId));
  const groups: Candidate[][] = [];
  let end = -Infinity;
  for (const c of sorted) {
    if (Number(c.action.start_s) >= end) groups.push([]);
    groups[groups.length-1].push(c);
    end = Math.max(end,Number(c.action.end_s));
  }
  const result: WorkoutGroup[] = [];
  for (const group of groups) {
    const first = group[0], week = monday(first.action.day);
    if (week !== pin.week) continue;
    const sourceId = "workout/" + digest([first.action.provider,first.sourceId]);
    const action = { ...first.action, op: "workout", anchor_day: first.action.day, id: sourceId, copies: group.map(c => c.action) };
    const selected = selectWorkout(pin,action);
    if (typeof selected === "string") continue;
    const winner = group.find(c => c.action.id === selected.copy_id && c.action.provider === selected.provider)!;
    const latestDay = group.map(c => c.action.day).sort().at(-1)!;
    const ready = today > offset(latestDay,2) || (pin.workout_providers ?? []).every(p => group.some(c => c.action.provider === p));
    result.push({ ready, copyIds: selected.copy_ids!, interval: selected.interval!, candidate: { ...winner, sourceKind: "workout", sourceId,
      action: { ...action, day: selected.day, dose: winner.action.dose, received: winner.action.received },
      revision: digest(group.map(c => [c.sourceId,c.revision])) } });
  }
  return result;
}

/** Copy IDs can move across weeks. Page the member ledger outside the commit lock.
 * Reconciliation validates the member-wide sequence again before inserting. */
export async function unreservedWorkoutGroups(memberId: string, groups: WorkoutGroup[], signal: AbortSignal) {
  let remaining = groups;
  let before: number | undefined;
  while (remaining.length) {
    signal.throwIfAborted();
    const rows = await getPrisma().healthTimeEntry.findMany({
      where: { memberId, kind: "occurrence", sequence: { lt: before } }, orderBy: { sequence: "desc" }, take: 128,
    });
    for (const row of await openTimeReceipts(memberId, rows, signal)) {
      if (row.kind !== "occurrence" || row.sourceKind !== "workout") continue;
      const fact = factSchema.parse(row.settlement.state.fact);
      const span = fact.interval;
      remaining = remaining.filter(group => !(
        span && span[0] < group.interval[1] && group.interval[0] < span[1]
        || fact.copy_ids?.some(id => group.copyIds.includes(id))
      ));
    }
    if (rows.length < 128) break;
    before = rows[rows.length-1].sequence;
  }
  return remaining;
}
