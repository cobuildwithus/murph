import "server-only";
import { addDaysToIsoDate, toLocalDayKey } from "@murphai/contracts";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { assertHealthTimeEnabled } from "../health-wins/flag";
import { assertPrivateHealthAuthority, withInputAuthority } from "../health-wins/input-authority";
import { loadPublishedCompanionMetricReplica } from "../device-sync/companion-numbers";
import { mondayOf } from "../health-you/commitments/catalog";
import { day, dbDate } from "../health-you/commitments/sealed";
import { currentTimePublication, readTimePublication } from "../health-you/read";
import { getPrisma } from "../prisma";
import { balanceView, ownerQuotes, pendingRunLines } from "./owner-view";
import type { OpenedRow } from "./earning-week";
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

function quoteWeeks(today: string, range: TimeRange, published: Awaited<ReturnType<typeof readTimePublication>>) {
  const weeks = new Map<string, OpenedRow[]>();
  if (published?.eligible && published.asOf === today) {
    for (const n of [-2,0,2]) {
      const week = mondayOf(addDaysToIsoDate(today,n));
      if (!range.from || range.from <= week) weeks.set(week,[]);
    }
  }
  return weeks;
}

async function readBalance(memberId: string, range: TimeRange, signal: AbortSignal) {
  const rows = await getPrisma().healthTimeEntry.findMany({
    where: { memberId, day: { gte: range.from && dbDate(range.from), lte: range.through && dbDate(range.through) } },
    orderBy: { sequence: "desc" },
  });
  const balance = balanceView(), clock = new Date();
  if (!rows.length) return { ...balance.finish(), cards: [], ideas: {} };
  const saved = await readTimePublication(memberId, signal);
  const published = saved && await currentTimePublication(getPrisma(), memberId, saved, clock) ? saved : null;
  const today = range.today ?? (published ? toLocalDayKey(clock, published.timeZone) : await memberTimeDay(memberId, signal));
  const monday = mondayOf(today), weeks = quoteWeeks(today,range,published);
  const selected = rows.filter(r => r.kind !== "week_pin" || weeks.has(day(r.day)));
  for (let start = 0; start < selected.length; start += 64) {
    for (const receipt of await openTimeReceipts(memberId, selected.slice(start, start + 64), signal)) {
      balance.add(receipt,today,monday);
      weeks.get(receipt.weekStart)?.push(receipt);
    }
  }
  const complete = (!range.from || range.from <= monday) && (!range.through || range.through >= today);
  for (const opened of weeks.values()) opened.reverse();
  const quotes = complete ? await ownerQuotes(memberId, today, clock, weeks, published, signal) : { cards: [], ideas: {} };
  const pending = complete && published?.eligible ? await pendingRunLines(memberId,weeks,published,clock,signal) : [];
  return { ...balance.finish(), ...quotes, ...(pending.length > 0 && { pendingRuns: pending }) };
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

export async function neighboringReceipts(memberId: string, week: string, signal: AbortSignal) {
  const rows = await getPrisma().healthTimeEntry.findMany({ where: { memberId, kind: "occurrence",
    day: { in: [-1,7].map(n => dbDate(addDaysToIsoDate(week,n))) } } });
  return openTimeReceipts(memberId,rows,signal);
}
