import type { WorkoutInput } from "./types";
import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { Prisma, type HealthActivity } from "@prisma/client";
import { createHash } from "node:crypto";
import { openRecordedActivitySummaries } from "../health-wins/recorded-summary";
import { offset } from "../health-you/engine/model";
import { getPrisma } from "../prisma";
import { occurrenceId, type Candidate } from "./earning-week";

import { timeWorkoutKind } from "@murphai/health-metrics/wearable-provider-catalog";
import { recorderSourceId } from "./workout-source";
import { validTimedSummary } from "./qualification";
type Row = Pick<HealthActivity, "id" | "memberId" | "day" | "createdAt" | "summaryEncrypted">;

function recordingRows(db: Prisma.TransactionClient, member: string, week: string, lock: boolean, recordingId?: string, adjacent = false) {
  return db.$queryRaw<Row[]>`
    SELECT id, member_id AS "memberId", day, created_at AS "createdAt", summary_encrypted AS "summaryEncrypted"
    FROM health_activity WHERE member_id=${member} AND day BETWEEN ${adjacent ? offset(week,-2) : week} AND ${offset(week,adjacent ? 8 : 6)} AND deleted_at IS NULL
      ${recordingId ? Prisma.sql`AND id=${recordingId}::uuid` : Prisma.empty}
    ORDER BY day,id LIMIT 1001 ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
}

function recording(row: Row, summary: Awaited<ReturnType<typeof openRecordedActivitySummaries>>[number], zone: string, earningDay?: (instant: number) => string): Candidate | null {
  const kind = timeWorkoutKind(summary.kind);
  if (!kind || !summary.route || Date.parse(summary.startedAt) + summary.elapsedSec * 1000 > row.createdAt.getTime()) return null;
  const evidence = { kind, proof:"recorder_summary", provider:"app_recorder", original:true, complete:true,
    identity_resolved:true, eligible_on_day:true, distance_m:summary.route.distanceM, elapsed_s:summary.elapsedSec };
  const revision = createHash("sha256").update(row.summaryEncrypted).digest("hex"), observedAt = row.createdAt.toISOString();
  const received = toLocalDayKey(row.createdAt,zone);
  if (!earningDay) return { observedAt, revision, sourceId:row.id, sourceKind:"recorder",
    action:{...evidence,id:occurrenceId(kind,row.day),day:row.day,received,dose:summary.movingSec/60} };
  const start = Date.parse(summary.startedAt), day = earningDay(start), id = recorderSourceId(row.id);
  const action: WorkoutInput = { ...evidence,id,day,received,op:"workout",moving_s:summary.movingSec,interval:[start,start+summary.elapsedSec*1000] };
  return validTimedSummary(action) ? {observedAt,revision,sourceId:id,sourceKind:"workout",action} : null;
}

export async function weekRecordings(member: string, week: string, zone: string, clock: Date, days: Set<string>, signal: AbortSignal, recordingId?: string, earningDay?: (instant: number) => string) {
  const adjacent = Boolean(earningDay);
  const rows = await recordingRows(getPrisma(),member,week,false,recordingId,adjacent);
  if (rows.length > 1000) throw Error("Time recordings exceed the read limit.");
  const eligible = rows.filter(row => (adjacent || days.has(row.day)) && row.createdAt <= clock);
  const opened = await openRecordedActivitySummaries(eligible,signal);
  const facts = eligible.map((row,i) => recording(row,opened[i]!,zone,earningDay)).filter(candidate => candidate !== null);
  for (const candidate of facts) candidate.action.eligible_on_day = days.has(candidate.action.day);
  return { facts, async unchanged(tx: Prisma.TransactionClient) {
    return JSON.stringify(rows) === JSON.stringify(await recordingRows(tx,member,week,true,recordingId,adjacent));
  } };
}
