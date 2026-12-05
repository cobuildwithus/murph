import "server-only";
import { Prisma } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { visiblePartners } from "../game/progress/friend-cohort";
import { readFriendRooms } from "../game/progress/friend-sharing";
import { healthMemberAccessSql } from "../health-wins/audience";
import { assertHealthTimeEnabled, isHealthTimeEnabled } from "../health-wins/flag";
import { assertPrivateHealthAuthority, withInputAuthority } from "../health-wins/input-authority";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { openTimeReceipts } from "./receipt";

async function allowedOwners(viewer: string, requested: readonly string[]) {
  const peers = requested.filter(id => id !== viewer && isHealthTimeEnabled(id));
  const rooms = await readFriendRooms(viewer, peers, "time");
  const candidates = rooms.map(room => room.otherMemberId);
  if (requested.includes(viewer)) candidates.push(viewer);
  if (!candidates.length) return [];
  const owners = await getPrisma().$queryRaw<{ id: string }[]>`
    SELECT id FROM hosted_member m WHERE id = ANY(${candidates}::text[])
      AND (id = ${viewer} OR id IN (${visiblePartners(viewer)}))
      AND ${healthMemberAccessSql(Prisma.sql`m.id`)}`;
  return owners.map(row => row.id).filter(id => isHealthTimeEnabled(id));
}

/** The social ledger read. A missing permission yields null, an authorized empty window yields []. */
export async function readFriendTimeDays(auth: HostedNativeMemberAuth, requested: readonly string[],
  window: { from?: string; to: string }, signal: AbortSignal) {
  const viewer = auth.member.id;
  return withInputAuthority(async () => {
    await assertPrivateHealthAuthority(auth);
    assertHealthTimeEnabled(viewer);
  }, async () => {
    const allowed = await allowedOwners(viewer, requested);
    const owners = await getPrisma().hostedMember.findMany({
      where: { id: { in: allowed } },
      select: { id: true, healthTimeEntries: {
        where: { kind: { in: ["occurrence", "week_seal"] }, day: { gte: window.from && dbDate(window.from), lte: dbDate(window.to) } },
        orderBy: { day: "asc" },
      } },
    });
    type Days = { date: string; amount: number }[];
    const days = new Map<string, Days | null>(requested.map(id => [id, null]));
    for (const { id, healthTimeEntries: rows } of owners) {
      const totals = new Map<string, number>();
      for (let start = 0; start < rows.length; start += 64) {
        signal.throwIfAborted();
        for (const receipt of await openTimeReceipts(id, rows.slice(start, start + 64), signal)) {
          if (receipt.kind === "week_pin") throw new Error("Unexpected pin in time totals.");
          const amount = receipt.standard[1];
          // A zero-only date would reveal a recorded action without any earned time.
          if (amount > 0) totals.set(receipt.day, (totals.get(receipt.day) ?? 0) + amount);
        }
      }
      days.set(id, [...totals].map(([date, amount]) => ({ date, amount })));
    }
    const current = new Set(await allowedOwners(viewer, allowed));
    for (const id of allowed) if (!current.has(id)) days.set(id, null);
    signal.throwIfAborted();
    return days;
  });
}
