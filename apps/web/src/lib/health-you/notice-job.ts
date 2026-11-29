import "server-only";
import {
  buildHostedExecutionAssistantNotificationRequestedWake,
  HOSTED_AGE_READY_KEY_PREFIX,
  nextAgeTextAttempt,
} from "@murphai/hosted-execution";
import {
  runWithHostedDomainRootProviderCallsDisabled,
  runWithHostedDomainRootUnwrapCache,
} from "../hosted-crypto/domain-root-unwrap-cache";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { hasHostedRuntimeActiveAccessForUpdateTx } from "../hosted-mailbox/runtime-access";
import {
  appendPreparedHostedMailboxEnvelopeTx,
  prepareHostedMailboxEnvelopeAppend,
} from "../hosted-mailbox/store";
import {
  resolveHostedLinqEgressPolicyForRuntime,
  isHostedLinqProactivityPaused,
} from "../hosted-onboarding/linq-egress-engagement";
import { signalHostedMailboxAppendRuntime } from "../hosted-orchestration/signal-runtime";
import {
  assertHostedDirectAssistantNotificationRouteAuthority,
  bindHostedAssistantNotificationDestination,
  resolveHostedAssistantNotificationDestination,
} from "../hosted-routing/assistant-notification-destination";
import { getPrisma } from "../prisma";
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
  const now = new Date();
  const later = nextAgeTextAttempt(now, age.timeZone);
  if (later) {
    await db.healthAgeNotice.updateMany({
      where: { memberId, nextCheckAt: claim },
      data: { nextCheckAt: later },
    });
    return false;
  }
  const destination = await resolveHostedAssistantNotificationDestination({
    memberId,
    prisma: db,
    signal,
  });
  if (
    destination?.conversationShape !== "direct-member" ||
    destination.route.threadIsDirect !== true ||
    destination.route.delivery.kind !== "thread"
  )
    return false;
  const { channel, delivery } = destination.route;
  if (channel !== "linq" && channel !== "telegram") return false;
  const bound = bindHostedAssistantNotificationDestination({
    destination,
    memberId,
  });
  const key = HOSTED_AGE_READY_KEY_PREFIX + memberId;
  const text = `Your biological age estimate is ${age.value.toFixed(1)}. You can see what went into it in Health.`;
  const prepared = await prepareHostedMailboxEnvelopeAppend({
    prisma: db,
    envelope: buildHostedExecutionAssistantNotificationRequestedWake({
      memberId,
      eventId: "assistant.notification.requested:" + key,
      occurredAt: now.toISOString(),
      notification: {
        ...bound,
        instructions: "The private age update is in responsePolicy.",
        responsePolicy: { kind: "require_send_exact_text", text },
        deliveryDedupeToken: key,
        deliveryIdempotencyKey: key,
        deliveryDispatchMode: "queue-only",
      },
    }),
  });
  const appended = await runWithHostedDomainRootProviderCallsDisabled(() =>
    db.$transaction(
      async (tx) => {
        if (
          !(await hasHostedRuntimeActiveAccessForUpdateTx(memberId, {
            prisma: tx,
          }))
        )
          return null;
        await assertBrowserVaultMemberAuthority({ memberId, prisma: tx });
        await assertHostedDirectAssistantNotificationRouteAuthority({
          prisma: tx,
          requireThreadDelivery: true,
          authority: {
            containerMemberId: memberId,
            channel,
            threadId: delivery.target,
          },
        });
        if (channel === "linq") {
          const health = await resolveHostedLinqEgressPolicyForRuntime({
            prisma: tx,
            target: delivery.target,
            targetKind: "thread",
          });
          if (
            health.isGroup !== false ||
            health.policy.kind === "block" ||
            (await isHostedLinqProactivityPaused({
              answeredMailboxItemIds: [],
              memberId,
              now: new Date(),
              prisma: tx,
              replyToMessageId: null,
              service: health.service,
              authority: {
                resolvedRoute: {
                  target: delivery.target,
                  targetKind: "thread",
                  threadIsDirect: true,
                  conversationThreadId: destination.route.threadId,
                  directRecipientPhoneNumber: null,
                  fromPhoneNumber: null,
                },
              },
            }))
          )
            return null;
        }
        if (!(await isYouAgePinCurrent(tx, memberId, age)) || nextAgeTextAttempt(new Date(), age.timeZone))
          return null;
        const won = await tx.healthAgeNotice.updateMany({
          where: {
            memberId,
            nextCheckAt: claim,
            member: { runtimeDormantAt: null },
          },
          data: { nextCheckAt: null },
        });
        if (!won.count) return null;
        return appendPreparedHostedMailboxEnvelopeTx({ prepared, tx });
      },
      { timeout: 10_000 },
    ),
  );
  if (!appended) return false;
  // Mailbox recovery owns committed items if this best-effort signal fails.
  await signalHostedMailboxAppendRuntime({
    expectedUserId: memberId,
    ...appended,
    abortSignal: signal,
  }).catch(() => {});
  return true;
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
