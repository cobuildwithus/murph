import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { Prisma, type HealthActivity } from "@prisma/client";
import { createHash } from "node:crypto";
import { openRecordedActivitySummaries } from "../health-wins/recorded-summary";
import { offset } from "../health-you/engine/model";
import { getPrisma } from "../prisma";
import { occurrenceId, type Candidate } from "./earning-week";

const classes = new Map([["run","running"], ["walk","walking"], ["ride","cycling"], ["hike","hiking"]]);
type Row = Pick<HealthActivity, "id" | "memberId" | "day" | "createdAt" | "summaryEncrypted">;

function recordingRows(db: Prisma.TransactionClient, member: string, week: string, lock: boolean, recordingId?: string, adjacent = false) {
  return db.$queryRaw<Row[]>`
    SELECT id, member_id AS "memberId", day, created_at AS "createdAt", summary_encrypted AS "summaryEncrypted"
    FROM health_activity WHERE member_id=${member} AND day BETWEEN ${adjacent ? offset(week,-1) : week} AND ${offset(week,adjacent ? 7 : 6)} AND deleted_at IS NULL
      ${recordingId ? Prisma.sql`AND id=${recordingId}::uuid` : Prisma.empty}
    ORDER BY day,id LIMIT 1001 ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
}

function recording(row: Row, summary: Awaited<ReturnType<typeof openRecordedActivitySummaries>>[number], zone: string): Candidate | null {
  const kind = classes.get(summary.kind);
  if (!kind || !summary.route || Date.parse(summary.startedAt) + summary.elapsedSec * 1000 > row.createdAt.getTime()) return null;
  const dose = summary.movingSec / 60;
  return { observedAt: row.createdAt.toISOString(), sourceId: row.id, sourceKind: "recorder", revision: createHash("sha256").update(row.summaryEncrypted).digest("hex"),
    action: { kind, dose, id: occurrenceId(kind,row.day), day: row.day, received: toLocalDayKey(row.createdAt,zone),
      proof: "recorder_summary", provider: "app_recorder", original: true, complete: true, identity_resolved: true,
      eligible_on_day: true, start_s: Math.floor(Date.parse(summary.startedAt) / 1000), end_s: Math.floor(Date.parse(summary.startedAt) / 1000) + summary.elapsedSec,
      distance_m: summary.route.distanceM, elapsed_s: summary.elapsedSec } };
}

export async function weekRecordings(member: string, week: string, zone: string, clock: Date, days: Set<string>, signal: AbortSignal, recordingId?: string, adjacent = false) {
  const rows = await recordingRows(getPrisma(),member,week,false,recordingId,adjacent);
  if (rows.length > 1000) throw Error("Time recordings exceed the read limit.");
  const eligible = rows.filter(row => (adjacent || days.has(row.day)) && row.createdAt <= clock);
  const opened = await openRecordedActivitySummaries(eligible,signal);
  const facts = eligible.map((row,i) => recording(row,opened[i]!,zone)).filter(r => r !== null);
  for (const candidate of facts) candidate.action.eligible_on_day = days.has(candidate.action.day);
  return { facts, async unchanged(tx: Prisma.TransactionClient) {
    return JSON.stringify(rows) === JSON.stringify(await recordingRows(tx,member,week,true,recordingId,adjacent));
  } };
}
