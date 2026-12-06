import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { HOSTED_HEALTH_COMMITMENT_TEXT_KEY_PREFIX } from "@murphai/hosted-execution";
import { runWithHostedDomainRootUnwrapCache } from "../../hosted-crypto/domain-root-unwrap-cache";
import { getPrisma } from "../../prisma";
import { queueDirectText } from "../direct-text";
import { distance, offset } from "../engine/model";
import { readCurrentCommitmentFacts } from "../read";
import { goalPhrase, idea, list, mondayOf, progressPhrase, week, type Facts } from "./catalog";
import type { Commitment } from "./page";
import { activeOn, memberToday, nextReminder, readCommitments } from "./store";

/** A slot missed by more than this waits for the next one. */
const LATE_MS = 6 * 60 * 60_000;

/**
 * Monday: the week's goals, with last week's count where the watch counted it.
 * Thursday: only the goals that are behind, or nothing.
 */
export function reminderText(items: Commitment[], facts: Facts | null, today: string) {
  const monday = mondayOf(today);
  const weekday = distance(today, monday);
  // Numbers the watch counts are only as good as the last rebuild.
  const counted = (item: Commitment) => idea(item.spec.idea).counter === "tap" || (facts !== null && facts.asOf >= offset(today, -1));
  if (weekday === 0) {
    if (!items.length) return null;
    return `New week: ${list(items.map((item) => {
      const last = counted(item) ? week(facts, item.spec, offset(monday, -7), item.taps).count : 0;
      return goalPhrase(item.spec) + (last > 0 && idea(item.spec.idea).counter !== "tap" ? ` (${last} last week)` : "");
    }))}.`;
  }
  const behind = items.flatMap((item) => {
    if (!counted(item)) return [];
    const done = week(facts, item.spec, monday, item.taps).count;
    return done * 7 < item.spec.goal * weekday ? [progressPhrase(item.spec, done)] : [];
  });
  return behind.length ? `Halfway through the week: ${list(behind)} so far.` : null;
}

async function remind(memberId: string, slot: Date, next: Date, signal: AbortSignal) {
  const { timeZone } = await memberToday(memberId);
  const today = toLocalDayKey(slot, timeZone);
  if (Date.now() - slot.getTime() > LATE_MS) return false;
  const { items } = await readCommitments(memberId, today, signal);
  const live = items.filter((item) => !item.pausedUntil || item.pausedUntil <= today);
  if (!live.length) return false;
  const facts = live.some((item) => idea(item.spec.idea).counter !== "tap") ? await readCurrentCommitmentFacts(memberId, today, signal) : null;
  const text = reminderText(live, facts, today);
  if (!text) return false;
  return queueDirectText({
    memberId,
    key: `${HOSTED_HEALTH_COMMITMENT_TEXT_KEY_PREFIX}${memberId}:${slot.toISOString()}`,
    text,
    instructions: "The member asked Murph for weekly texts about their Health goals. The text is in responsePolicy.",
    signal,
    // The member may have turned texts off since this slot was claimed.
    fence: async (tx) => (await tx.healthCommitmentReminder.count({ where: { memberId, nextAt: next } })) === 1,
  });
}

/** Members whose Monday or Thursday text is due: claim each slot, then queue its text. */
export async function drainCommitmentTexts(requestSignal: AbortSignal) {
  const db = getPrisma();
  const budget = AbortSignal.any([requestSignal, AbortSignal.timeout(55_000)]);
  const due = await db.healthCommitmentReminder.findMany({
    where: { nextAt: { lte: new Date() }, member: { suspendedAt: null, runtimeDormantAt: null } },
    orderBy: [{ nextAt: "asc" }, { memberId: "asc" }],
    take: 20,
    select: { memberId: true, nextAt: true },
  });
  const summary = { checked: 0, queued: 0, errors: 0 };
  for (const row of due) {
    if (budget.aborted) break;
    try {
      const { today, timeZone } = await memberToday(row.memberId);
      const inactive = await db.healthCommitmentReminder.updateMany({
        where: { memberId: row.memberId, nextAt: row.nextAt, member: { healthCommitments: { none: activeOn(today) } } },
        data: { nextAt: null },
      });
      if (inactive.count) {
        summary.checked++;
        continue;
      }
      const next = nextReminder(new Date(), timeZone);
      const won = await db.healthCommitmentReminder.updateMany({
        where: { memberId: row.memberId, nextAt: row.nextAt },
        data: { nextAt: next },
      });
      if (!won.count) continue;
      summary.checked++;
      if (await runWithHostedDomainRootUnwrapCache(() =>
        remind(row.memberId, row.nextAt!, next, AbortSignal.any([budget, AbortSignal.timeout(12_000)]))))
        summary.queued++;
    } catch {
      summary.errors++;
    }
  }
  return summary;
}
