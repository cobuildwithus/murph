import "server-only";
import type { Prisma } from "@prisma/client";
import { buildHostedExecutionAssistantNotificationRequestedWake } from "@murphai/hosted-execution";
import { runWithHostedDomainRootProviderCallsDisabled } from "../hosted-crypto/domain-root-unwrap-cache";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { hasHostedRuntimeActiveAccessForUpdateTx } from "../hosted-mailbox/runtime-access";
import { appendPreparedHostedMailboxEnvelopeTx, prepareHostedMailboxEnvelopeAppend } from "../hosted-mailbox/store";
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

/**
 * Queue Murph's exact text into the member's own direct thread, under the same
 * guards as any proactive Health text: live access, vault authority, the
 * current route, and a Linq line that isn't blocked or paused. `fence` runs in
 * the same transaction and returns false when the reason to send has gone.
 */
export async function queueDirectText(input: {
  memberId: string;
  key: string;
  text: string;
  instructions: string;
  signal: AbortSignal;
  fence: (tx: Prisma.TransactionClient) => Promise<boolean>;
}) {
  const { memberId, key, text, instructions, signal, fence } = input;
  const db = getPrisma();
  const destination = await resolveHostedAssistantNotificationDestination({ memberId, prisma: db, signal });
  if (
    destination?.conversationShape !== "direct-member" ||
    destination.route.threadIsDirect !== true ||
    destination.route.delivery.kind !== "thread"
  )
    return false;
  const { channel, delivery } = destination.route;
  if (channel !== "linq" && channel !== "telegram") return false;
  const bound = bindHostedAssistantNotificationDestination({ destination, memberId });
  const prepared = await prepareHostedMailboxEnvelopeAppend({
    prisma: db,
    envelope: buildHostedExecutionAssistantNotificationRequestedWake({
      memberId,
      eventId: "assistant.notification.requested:" + key,
      occurredAt: new Date().toISOString(),
      notification: {
        ...bound,
        instructions,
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
        if (!(await hasHostedRuntimeActiveAccessForUpdateTx(memberId, { prisma: tx }))) return null;
        await assertBrowserVaultMemberAuthority({ memberId, prisma: tx });
        await assertHostedDirectAssistantNotificationRouteAuthority({
          prisma: tx,
          requireThreadDelivery: true,
          authority: { containerMemberId: memberId, channel, threadId: delivery.target },
        });
        if (channel === "linq") {
          const health = await resolveHostedLinqEgressPolicyForRuntime({ prisma: tx, target: delivery.target, targetKind: "thread" });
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
        if (!(await fence(tx))) return null;
        return appendPreparedHostedMailboxEnvelopeTx({ prepared, tx });
      },
      { timeout: 10_000 },
    ),
  );
  if (!appended) return false;
  // Mailbox recovery owns committed items if this best-effort signal fails.
  await signalHostedMailboxAppendRuntime({ expectedUserId: memberId, ...appended, abortSignal: signal }).catch(() => {});
  return true;
}
