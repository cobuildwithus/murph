import "server-only";
import { addDaysToIsoDate } from "@murphai/contracts";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { assertHealthTimeEnabled } from "../health-wins/flag";
import { assertPrivateHealthAuthority, withInputAuthority } from "../health-wins/input-authority";
import { loadPublishedCompanionMetricReplica } from "../device-sync/companion-numbers";
import { mondayOf } from "../health-you/commitments/catalog";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { earningDay } from "./day";
import { openTimeReceipts, weekStartSchema } from "./receipt";

async function memberTimeDay(memberId: string, signal: AbortSignal) {
  const replica = await loadPublishedCompanionMetricReplica({ memberId, signal, metricKeys: [], requestedShards: ["core"] });
  const publishedZone = replica.state === "ready" ? replica.client.replica.meals?.timeZone : null;
  const profile = publishedZone ? null : await getPrisma().gameProfile.findUnique({ where: { memberId }, select: { timeZone: true } });
  return earningDay(new Date(), { publishedZone, profileZone: profile?.timeZone });
}

type TimeRange = { today?: string; from?: string; through?: string };

/** Inclusive local-day window. The owner endpoint omits the window for a lifetime balance. */
export async function readTime(auth: HostedNativeMemberAuth, range: TimeRange = {}, signal = new AbortController().signal) {
  const memberId = auth.member.id;
  return withInputAuthority(async () => {
    assertHealthTimeEnabled(memberId);
    await assertPrivateHealthAuthority(auth);
  }, () => readBalance(memberId, range, signal));
}

async function readBalance(memberId: string, range: TimeRange, signal: AbortSignal) {
  const rows = await getPrisma().healthTimeEntry.findMany({
    where: { memberId, kind: { in: ["occurrence", "week_seal"] }, day: { gte: range.from && dbDate(range.from), lte: range.through && dbDate(range.through) } },
    orderBy: { sequence: "desc" },
  });
  const result = { balance: 0, week: 0, today: 0, entries: [] as { class: string; day: string; amount: number; kind?: "week_seal" }[] };
  if (!rows.length) return result;
  const today = range.today ?? await memberTimeDay(memberId, signal);
  const monday = mondayOf(today);
  // One database snapshot for all totals. Keep each strict secure-box batch bounded.
  for (let start = 0; start < rows.length; start += 64) {
    const receipts = await openTimeReceipts(memberId, rows.slice(start, start + 64), signal);
    for (const receipt of receipts) {
      if (receipt.kind === "week_pin") throw new Error("Unexpected pin in time balance.");
      const amount = receipt.standard[1];
      result.balance += amount;
      if (receipt.day >= monday && receipt.day <= today) result.week += amount;
      if (receipt.day === today) result.today += amount;
      if (amount && result.entries.length < 20) result.entries.push({
        ...(receipt.kind === "week_seal" ? { class: "week_seal", kind: receipt.kind } : { class: receipt.class }),
        day: receipt.day, amount,
      });
    }
  }
  return result;
}

/** A pricing read observes the week's rows and the member-wide sequence in one snapshot. */
export async function readTimeWeek(memberId: string, weekStart: string, signal?: AbortSignal) {
  weekStartSchema.parse(weekStart);
  const db = getPrisma();
  return withInputAuthority(async () => {
    assertHealthTimeEnabled(memberId);
    await assertBrowserVaultMemberAuthority({ memberId, prisma: db });
  }, async () => {
    const [latest, rows] = await db.$transaction([
      db.healthTimeEntry.findFirst({ where: { memberId }, orderBy: { sequence: "desc" }, select: { sequence: true } }),
      db.healthTimeEntry.findMany({ where: { memberId, day: { gte: dbDate(weekStart), lte: dbDate(addDaysToIsoDate(weekStart, 6)) } },
        orderBy: { sequence: "asc" } }),
    ], { isolationLevel: "RepeatableRead" });
    return { lastSequence: latest?.sequence ?? 0, rows: await openTimeReceipts(memberId, rows, signal) };
  });
}
