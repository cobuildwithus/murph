import "server-only";
import { HOSTED_AGE_READY_KEY_PREFIX, nextAgeTextAttempt } from "@murphai/hosted-execution";
import { runWithHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { getPrisma } from "../prisma";
import { queueDirectText } from "./direct-text";
import { isYouAgePinCurrent, readDisplayableAge } from "./read";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function queueAgeText(memberId: string, claim: Date, expiresAt: number, signal: AbortSignal) {
  const db = getPrisma();
  let age: Awaited<ReturnType<typeof readDisplayableAge>> = null;
  try {
    age = await readDisplayableAge(memberId, signal);
  } finally {
    if (!age && Date.now() >= expiresAt) {
      await db.healthAgeNotice.updateMany({
        where: { memberId, nextCheckAt: claim },
        data: { nextCheckAt: null },
      });
    }
  }
  if (!age) return false;
  const later = nextAgeTextAttempt(new Date(), age.timeZone);
  if (later) {
    await db.healthAgeNotice.updateMany({
      where: { memberId, nextCheckAt: claim },
      data: { nextCheckAt: later },
    });
    return false;
  }
  const shown = age;
  return queueDirectText({
    memberId,
    key: HOSTED_AGE_READY_KEY_PREFIX + memberId,
    text: `Your biological age estimate is ${shown.value.toFixed(1)}. You can see what went into it in Health.`,
    instructions: "The private age update is in responsePolicy.",
    signal,
    fence: async (tx) => {
      if (!(await isYouAgePinCurrent(tx, memberId, shown)) || nextAgeTextAttempt(new Date(), shown.timeZone)) return false;
      const won = await tx.healthAgeNotice.updateMany({
        where: { memberId, nextCheckAt: claim, member: { runtimeDormantAt: null } },
        data: { nextCheckAt: null },
      });
      return won.count > 0;
    },
  });
}

export async function drainAgeTexts(requestSignal: AbortSignal) {
  const db = getPrisma();
  const budget = AbortSignal.any([requestSignal, AbortSignal.timeout(55_000)]);
  const now = new Date();
  const due = await db.healthAgeNotice.findMany({
    where: {
      nextCheckAt: { lte: now },
      member: { suspendedAt: null, runtimeDormantAt: null },
    },
    orderBy: [{ nextCheckAt: "asc" }, { memberId: "asc" }],
    take: 12,
    select: { memberId: true, nextCheckAt: true, enrolledAt: true },
  });
  const summary = { checked: 0, queued: 0, errors: 0 };
  for (const row of due) {
    if (budget.aborted) break;
    const enrolled = row.enrolledAt.getTime();
    const expiresAt = enrolled + 14 * DAY;
    const checkTime = Date.now();
    const retryMs = checkTime - enrolled < DAY ? 5 * MINUTE : 60 * MINUTE;
    const claim = new Date(checkTime < expiresAt ? Math.min(checkTime + retryMs, expiresAt) : checkTime + retryMs);
    try {
      const won = await db.healthAgeNotice.updateMany({
        where: { memberId: row.memberId, nextCheckAt: row.nextCheckAt },
        data: { nextCheckAt: claim },
      });
      if (!won.count) continue;
      summary.checked++;
      if (
        await runWithHostedDomainRootUnwrapCache(() =>
          queueAgeText(row.memberId, claim, expiresAt, AbortSignal.any([budget, AbortSignal.timeout(12_000)])),
        )
      )
        summary.queued++;
    } catch {
      summary.errors++;
    }
  }
  return summary;
}
