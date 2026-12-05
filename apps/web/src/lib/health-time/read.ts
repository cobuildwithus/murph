import "server-only";
import { loadPublishedCompanionMetricReplica } from "../device-sync/companion-numbers";
import { mondayOf } from "../health-you/commitments/catalog";
import { dbDate } from "../health-you/commitments/sealed";
import { getPrisma } from "../prisma";
import { earningDay } from "./day";
import { openTimeReceipts } from "./receipt";

async function memberTimeDay(memberId: string, signal: AbortSignal) {
  const replica = await loadPublishedCompanionMetricReplica({ memberId, signal, metricKeys: [], requestedShards: ["core"] });
  const publishedZone = replica.state === "ready" ? replica.client.replica.meals?.timeZone : null;
  const profile = publishedZone ? null : await getPrisma().gameProfile.findUnique({ where: { memberId }, select: { timeZone: true } });
  return earningDay(new Date(), { publishedZone, profileZone: profile?.timeZone });
}

/** Inclusive local-day window. The owner endpoint omits the window for a lifetime balance. */
export async function readTime(memberId: string, range: { today?: string; from?: string; through?: string } = {}, signal = new AbortController().signal) {
  const rows = await getPrisma().healthTimeEntry.findMany({
    where: { memberId, day: { gte: range.from && dbDate(range.from), lte: range.through && dbDate(range.through) } },
    orderBy: [{ day: "desc" }, { createdAt: "desc" }, { lookup: "asc" }],
  });
  const result = { balance: 0, week: 0, today: 0, entries: [] as { class: string; day: string; amount: number }[] };
  if (!rows.length) return result;
  const today = range.today ?? await memberTimeDay(memberId, signal);
  const monday = mondayOf(today);
  // One database snapshot for all totals. Keep each strict secure-box batch bounded.
  for (let start = 0; start < rows.length; start += 64) {
    const receipts = await openTimeReceipts(memberId, rows.slice(start, start + 64), signal);
    for (const receipt of receipts) {
      const amount = receipt.reference[1];
      result.balance += amount;
      if (receipt.day >= monday && receipt.day <= today) result.week += amount;
      if (receipt.day === today) result.today += amount;
      if (result.entries.length < 20) result.entries.push({ class: receipt.class, day: receipt.day, amount });
    }
  }
  return result;
}
