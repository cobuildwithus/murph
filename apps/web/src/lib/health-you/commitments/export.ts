import "server-only";
import { healthIdeaLookupKeys } from "../../hosted-onboarding/contact-privacy-core";
import { getPrisma } from "../../prisma";
import { ideaKeys } from "./catalog";
import { day, openSpecs } from "./sealed";

/** Settings export: every goal with its dates and done days, ideas put off, and the texts answer. Null when there's none. */
export async function exportCommitments(memberId: string) {
  const db = getPrisma();
  const rows = await db.healthCommitment.findMany({
    where: { memberId }, orderBy: { createdAt: "asc" }, take: 500,
    include: { days: { orderBy: { date: "asc" }, take: 400, select: { date: true } } },
  });
  const snoozes = await db.healthIdeaSnooze.findMany({ where: { memberId }, take: 50 });
  const reminder = await db.healthCommitmentReminder.findUnique({ where: { memberId }, select: { nextAt: true } });
  if (!rows.length && !snoozes.length && !reminder) return null;
  return async () => {
    const specs = await openSpecs(memberId, rows);
    const named = new Map(ideaKeys.flatMap((key) => healthIdeaLookupKeys(memberId, key).candidates.map((c) => [c, key] as const)));
    return {
      goals: rows.map((row, i) => ({
        ...specs[i], endsOn: row.endsOn && day(row.endsOn), startedOn: day(row.startedOn), pausedUntil: row.pausedUntil && day(row.pausedUntil),
        stoppedAt: row.stoppedAt, done: row.days.map((d) => day(d.date)),
      })),
      putOff: snoozes.map((s) => ({ idea: named.get(s.ideaKey) ?? null, until: day(s.until) })),
      texts: !reminder ? null : reminder.nextAt ? "on" : "off",
    };
  };
}
