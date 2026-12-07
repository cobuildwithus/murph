import "server-only";
import { Prisma, type HealthTimeEntry } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { assertGameMemberAuthCurrentForRead } from "../game/http/auth";
import { friendCohortIds } from "../game/progress/friend-cohort";
import { readFriendRooms } from "../game/progress/friend-sharing";
import { healthMemberAccessSql } from "../health-wins/audience";
import { assertHealthEnabled } from "../health-wins/flag";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { openTimeReceipts } from "./receipt";

async function timeAudience(auth: HostedNativeMemberAuth, requested: readonly string[]) {
  const viewer = auth.member.id;
  const { cohort, owners } = await getPrisma().$transaction(async tx => {
    await assertGameMemberAuthCurrentForRead(auth, tx);
    await assertBrowserVaultMemberAuthority({ memberId: viewer, prisma: tx });
    const cohort = await friendCohortIds(viewer, tx);
    const rooms = await readFriendRooms(viewer, requested.filter(id => id !== viewer), "time", tx);
    const current = new Set(cohort.ids);
    const candidates = rooms.map(room => room.otherMemberId).filter(id => current.has(id));
    if (requested.includes(viewer)) candidates.push(viewer);
    const owners = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM hosted_member m WHERE id = ANY(${candidates}::text[])
        AND ${healthMemberAccessSql(Prisma.sql`m.id`)}`;
    return { cohort, owners };
  }, { isolationLevel: "RepeatableRead" });
  assertHealthEnabled();
  return { cohort, allowed: owners.map(row => row.id) };
}

type Days = { date: string; amount: number }[];

async function sumDays(id: string, rows: HealthTimeEntry[], signal: AbortSignal): Promise<Days> {
  const totals = new Map<string, number>();
  for (let start = 0; start < rows.length; start += 64) {
    signal.throwIfAborted();
    for (const receipt of await openTimeReceipts(id, rows.slice(start, start + 64), signal)) {
      if (receipt.kind === "workout_alias") continue;
      if (receipt.kind === "week_pin") throw new Error("Unexpected pin in time totals.");
      const amount = receipt.standard[1];
      // A zero-only date would reveal a recorded action without any earned time.
      if (amount > 0) totals.set(receipt.day, (totals.get(receipt.day) ?? 0) + amount);
    }
  }
  return [...totals].map(([date, amount]) => ({ date, amount }));
}

/** Prepare strict daily sums outside a transaction. Only the final audience snapshot can release them. */
export async function prepareFriendTimeDays(auth: HostedNativeMemberAuth, requested: readonly string[],
  window: { from?: string; to: string }, signal: AbortSignal) {
  const { allowed } = await timeAudience(auth, requested);
  const owners = await getPrisma().hostedMember.findMany({
    where: { id: { in: allowed } },
    select: { id: true, healthTimeEntries: {
      where: { kind: { in: ["occurrence", "week_seal"] }, day: { gte: window.from && dbDate(window.from), lte: dbDate(window.to) } },
      orderBy: { day: "asc" },
    } },
  });
  const prepared = new Map<string, Days>();
  const failures = new Map<string, unknown>();
  for (let i = 0; i < owners.length; i += 4) {
    signal.throwIfAborted();
    await Promise.all(owners.slice(i, i + 4).map(async ({ id, healthTimeEntries }) => {
      try {
        prepared.set(id, await sumDays(id, healthTimeEntries, signal));
      } catch (error) {
        failures.set(id, error);
      }
    }));
  }
  signal.throwIfAborted();
  return async function disclose() {
    const { allowed: current, cohort } = await timeAudience(auth, requested);
    signal.throwIfAborted();
    const days = new Map<string, Days | null>(requested.map(id => [id, null]));
    for (const id of current) {
      if (failures.has(id)) throw failures.get(id);
      days.set(id, prepared.get(id) ?? null);
    }
    return { cohort, days };
  };
}
