import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { readGameProposalDeliveryPlayers } from "@/src/lib/game/chat-delivery";
import { assertGameProposalDeliveryCurrentTx, readGameRematchDeliveryRevision } from "@/src/lib/game/chat-delivery-authority";
import { assertHealthWinTextCurrentTx, assertHealthWinTextRoute, healthWinTextEgressKey } from "@/src/lib/health-wins/nudge-egress";
import { readPrivateEveningDeliveryAuthority } from "@/src/lib/game/private-notification";
import { readRecapVideoDeliveryCurrent } from "@/src/lib/game/recap-asset-access";
import { readPrivateKickoffDeliveryAuthority } from "@/src/lib/game/private-kickoff";
import { HOSTED_EXECUTION_REVIEWED_ASSISTANT_ASK_COMPLETION_DELIVERY_KEY_PREFIX } from "@murphai/hosted-execution";
import { parseHostedExecutionResolvedLinqDeliveryRoute } from "@murphai/hosted-execution/routes";
import {
  requireHostedCloudflareCallbackJsonRequest,
} from "@/src/lib/hosted-execution/cloudflare-callback-auth";
import {
  assertHostedAssistantAskCompletionDeliveryAuthorityTx,
} from "@/src/lib/hosted-groups/group-assistant-ask";
import { isHostedGroupCurrentSenderPrivateLinqCompletionTx } from "@/src/lib/hosted-groups/group-current-sender-assistant-ask";
import {
  assertHostedLinqRecentInboundEngagementForRuntime,
  prepareHostedLinqGroupMoveEgressAlias,
  hasLaterHostedLinqMemberMessage,
  isHostedLinqProactivityPaused,
  resolveHostedLinqEgressPolicyForRuntime,
} from "@/src/lib/hosted-onboarding/linq-egress-engagement";
import {
  hasAnyHostedLinqInstantFirstTurnRowForChat,
  recordHostedLinqRuntimeProviderDispatchFenceTx,
  resolveHostedLinqInstantFirstTurnRuntimeEgressDispositionTx,
  type HostedLinqInstantFirstTurnRuntimeEgressDisposition,
} from "@/src/lib/hosted-onboarding/linq-delivery-store";
import {
  hostedOnboardingError,
} from "@/src/lib/hosted-onboarding/errors";
import {
  acquireHostedMemberHomeLinqRouteLockTx,
} from "@/src/lib/hosted-onboarding/hosted-member-routing-store";
import {
  jsonOk,
  withJsonError,
} from "@/src/lib/hosted-onboarding/http";
import { getHostedOnboardingEnvironment } from "@/src/lib/hosted-onboarding/runtime";
import { requireJsonObject } from "@/src/lib/http";
import {
  isHostedLinqAckReactionCoveringCurrentBurst,
  readHostedLinqAckReactionOnMessage,
} from "@/src/lib/hosted-onboarding/linq-ack-reaction-store";
import type { Prisma } from "@prisma/client";

import { getPrisma } from "@/src/lib/prisma";
import { prepareHostedDomainRootForWeb } from "@/src/lib/hosted-crypto/domain-root-store";
import { runWithHostedDomainRootUnwrapCache } from "@/src/lib/hosted-crypto/domain-root-unwrap-cache";
import {
  acquireHostedLinqChatOwnershipLockTx,
} from "@/src/lib/hosted-routing/linq-chat-ownership-lock";
import {
  isHostedSourceDeliveryStallEpisodeCurrentTx,
} from "@/src/lib/device-sync/source-delivery-stall-episode";
import type {
  HostedExecutionResolvedLinqDeliveryRoute,
} from "@murphai/hosted-execution/contracts";

async function isRequestedAskReply(
  input: Parameters<typeof isHostedGroupCurrentSenderPrivateLinqCompletionTx>[0],
): Promise<boolean> {
  return input.idempotencyKey?.startsWith(
    HOSTED_EXECUTION_REVIEWED_ASSISTANT_ASK_COMPLETION_DELIVERY_KEY_PREFIX,
  ) || await isHostedGroupCurrentSenderPrivateLinqCompletionTx(input);
}

async function lockGameEgressRouteTx(input: { tx: Prisma.TransactionClient; targetKind: string | null;
  expectedResolvedRoute: HostedExecutionResolvedLinqDeliveryRoute | null; target: string | null; userId: string }): Promise<void> {
  const chatLockTarget = input.targetKind === "participant" ? null
    : input.expectedResolvedRoute?.targetKind === "thread" ? input.expectedResolvedRoute.target : input.target;
  if (chatLockTarget) await acquireHostedLinqChatOwnershipLockTx({ chatId: chatLockTarget, tx: input.tx });
  if (input.targetKind !== "participant") await acquireHostedMemberHomeLinqRouteLockTx({ memberId: input.userId, prisma: input.tx });
}

function gameProposalBypassesPause(requested: boolean, key: string | null): boolean {
  return requested && !key?.startsWith("game-evening:") && !key?.startsWith("game-evening-private:") && !key?.startsWith("game-dm:");
}

async function prepareGroupMoveEgressRequest(input: {
  authorityCheckOnly: boolean; expectedResolvedRoute: HostedExecutionResolvedLinqDeliveryRoute | null;
  replyToMessageId: string | null; targetKind: string | null; deliveryPurpose: unknown;
} & Parameters<typeof prepareHostedLinqGroupMoveEgressAlias>[0]) {
  const alias = input.authorityCheckOnly && !input.expectedResolvedRoute && !input.replyToMessageId
    && input.targetKind !== "participant" && input.deliveryPurpose !== "reaction" && input.deliveryPurpose !== "typing"
    ? await prepareHostedLinqGroupMoveEgressAlias(input) : null;
  return {
    groupMoveAlias: alias,
    gameTarget: alias?.authority.threadId ?? input.expectedResolvedRoute?.target ?? input.target,
    lockTarget: alias?.authority.threadId ?? input.target,
  };
}

const HOSTED_LINQ_EGRESS_ENGAGEMENT_BODY_LIMIT_BYTES = 8 * 1024;
const HOSTED_LINQ_ENGAGEMENT_ANSWERED_MAILBOX_ITEM_ID_LIMIT = 100;

function clinicalProactiveKey(input: {
  idempotencyKey: string | null; answeredMailboxItemIds: string[]; replyToMessageId: string | null;
  deliveryPurpose: unknown; assistantAskFallback: unknown; assistantAskCompletionExpiresAt: unknown;
  homeRouteFallbackAllowed: unknown; targetKind: string | null; target: string | null;
}) {
  if (!input.idempotencyKey?.startsWith("clinical-change:")) return null;
  if (input.answeredMailboxItemIds.length || input.replyToMessageId || input.deliveryPurpose || input.assistantAskFallback
    || input.assistantAskCompletionExpiresAt || input.homeRouteFallbackAllowed || input.targetKind !== "thread" || !input.target) {
    throw hostedOnboardingError({ code: "CLINICAL_RECORD_PROACTIVE_ROUTE_REQUIRED", httpStatus: 403,
      message: "Clinical record notifications require the exact private proactive route." });
  }
  return input.idempotencyKey;
}

export const POST = withJsonError(async (request: Request) => {
  const { payload, userId } = await requireHostedCloudflareCallbackJsonRequest(request, {
    maxBodyBytes: HOSTED_LINQ_EGRESS_ENGAGEMENT_BODY_LIMIT_BYTES,
  });
  const body = requireJsonObject(payload);
  const answeredMailboxItemIds = parseAnsweredMailboxItemIds(
    body.answeredMailboxItemIds,
  );
  const assistantAskCompletionExpiresAt =
    parseOptionalAssistantAskCompletionExpiresAt(
      body.assistantAskCompletionExpiresAt,
    );
  const assistantAskFallback = parseOptionalAssistantAskFallback(
    body.assistantAskFallback,
  );
  const authorityCheckOnly = parseRequiredAuthorityCheckOnly(
    body.authorityCheckOnly,
  );
  const directRecipientPhoneNumber = readOptionalBodyString(
    body.directRecipientPhoneNumber,
  );
  const fromPhoneNumber = readOptionalBodyString(body.fromPhoneNumber);
  const idempotencyKey = readOptionalBodyString(body.idempotencyKey);
  const intentId = readOptionalBodyString(body.intentId);
  const expectedResolvedRoute = parseOptionalResolvedLinqDeliveryRoute(
    body.expectedResolvedRoute,
  );
  const replyToMessageId = readOptionalBodyString(body.replyToMessageId);
  const target = readOptionalBodyString(body.target);
  const targetKind = readOptionalBodyString(body.targetKind);
  const turnCommitProbe = parseOptionalTurnCommitProbe(body.turnCommitProbe);
  const prisma = getPrisma();

  if (
    turnCommitProbe === true
    && (
      authorityCheckOnly !== true
      || idempotencyKey !== null
      || intentId !== null
      || body.deliveryPurpose !== undefined
      || body.homeRouteFallbackAllowed === true
      || targetKind !== "thread"
      || target === null
      || replyToMessageId === null
    )
  ) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_EGRESS_TURN_COMMIT_PROBE_INVALID",
      httpStatus: 400,
      message: "Hosted Linq egress turnCommitProbe requires a direct thread authority probe.",
      retryable: false,
    });
  }
  const exactTurnCommitProbe = turnCommitProbe === true;

  const winKey = healthWinTextEgressKey(idempotencyKey, userId, { answeredMailboxItemIds, replyToMessageId, deliveryPurpose: body.deliveryPurpose });
  const clinicalKey = clinicalProactiveKey({ idempotencyKey, answeredMailboxItemIds, replyToMessageId,
    deliveryPurpose: body.deliveryPurpose, assistantAskFallback, assistantAskCompletionExpiresAt,
    homeRouteFallbackAllowed: body.homeRouteFallbackAllowed, targetKind, target });

  return runWithHostedDomainRootUnwrapCache(async () => {
    const fastPathResponse = await maybeHandleHostedLinqEngagementFastPath({
      answeredMailboxItemIds,
      authorityCheckOnly,
      deliveryPurpose: body.deliveryPurpose,
      directRecipientPhoneNumber,
      exactTurnCommitProbe,
      expectedResolvedRoute,
      fromPhoneNumber,
      prisma,
      replyToMessageId,
      target,
      targetKind,
      userId,
    });
    if (fastPathResponse) {
      return fastPathResponse;
    }

    const { groupMoveAlias, gameTarget, lockTarget } = await prepareGroupMoveEgressRequest({
      authorityCheckOnly, expectedResolvedRoute, replyToMessageId, targetKind,
      deliveryPurpose: body.deliveryPurpose, memberId: userId, target, prisma,
    });
    const gameChatAuthority = await readGameProposalDeliveryPlayers(idempotencyKey, userId, gameTarget);
    const rematchTermsVersion = await readGameRematchDeliveryRevision(idempotencyKey, userId);
    const privateEveningAuthority = idempotencyKey?.startsWith("game-evening-private:")
      ? await readPrivateEveningDeliveryAuthority(idempotencyKey, userId) : null;
    const privateKickoffPolicy = idempotencyKey?.startsWith("game-dm:")
      ? await readPrivateKickoffDeliveryAuthority(idempotencyKey, userId) : null;

    // A recap message's accepted video: whether it may still go with the line. Read before the
    // claim's transaction, which never reads media or decrypts anything.
    const recapVideoCurrent = await readRecapVideoDeliveryCurrent(idempotencyKey, body.recapVideo);

    const gameAuthority = gameChatAuthority && "policy" in gameChatAuthority
      ? "memberIds" in gameChatAuthority
        ? { playerMemberIds: gameChatAuthority.memberIds, audience: gameChatAuthority.audience, eveningPolicy: gameChatAuthority.policy }
        : { playerMemberIds: gameChatAuthority.audience.memberIds, audience: gameChatAuthority.audience, groupMissedPolicy: gameChatAuthority.policy }
      : { audience: gameChatAuthority };

    const clinicalWindowPhone = clinicalKey
      ? await (await import("@/src/lib/clinical-records/notification")).readClinicalWindowPhone(userId) : null;
    const assertion = await prisma.$transaction(async (tx) => {
      await lockGameEgressRouteTx({ tx, targetKind, expectedResolvedRoute, target: lockTarget, userId });

      const asserted = await assertHostedLinqRecentInboundEngagementForRuntime({
        groupMoveAlias,
        answeredMailboxItemIds,
        authorityCheckOnly,
        directRecipientPhoneNumber,
        expectedResolvedRoute,
        fromPhoneNumber,
        homeRouteFallbackAllowed: body.homeRouteFallbackAllowed === true,
        idempotencyKey,
        memberId: userId,
        prisma: tx,
        replyToMessageId,
        target,
        targetKind,
      });
      const finalAuthority = asserted;
      assertResolvedLinqDeliveryAuthority({
        authorityCheckOnly, expectedResolvedRoute,
        resolvedRoute: finalAuthority.resolvedRoute, target,
      });

      const requestedGameProposal = await assertGameProposalDeliveryCurrentTx({
        deliveryIdempotencyKey: idempotencyKey,
        containerMemberId: userId,
        privateEveningAuthority: privateEveningAuthority ?? undefined,
        privateKickoffPolicy: privateKickoffPolicy ?? undefined,
        ...gameAuthority,
        rematchTermsVersion,
        tx,
      });

      const sourceEpisode = await isHostedSourceDeliveryStallEpisodeCurrentTx({
        deliveryIdempotencyKey: idempotencyKey,
        memberId: userId,
        now: new Date().toISOString(),
        tx,
      });
      if (sourceEpisode === "superseded") {
        throw hostedOnboardingError({
          code: "HOSTED_DEVICE_DELIVERY_STALL_EPISODE_SUPERSEDED",
          httpStatus: 409,
          message: "The queued wearable recovery check is no longer current.",
          retryable: false,
        });
      }

      if (
        finalAuthority.sourceEventId
        && finalAuthority.resolvedRoute.targetKind === "thread"
        && finalAuthority.resolvedRoute.threadIsDirect
      ) {
        const instantFirstTurn =
          await resolveHostedLinqInstantFirstTurnRuntimeEgressDispositionTx({
            eventId: finalAuthority.sourceEventId,
            linqChatId: finalAuthority.resolvedRoute.target,
            prisma: tx,
          });
        assertHostedLinqInstantFirstTurnEgress({
          disposition: instantFirstTurn,
          deliveryPurpose: body.deliveryPurpose,
          laterMemberMessage: instantFirstTurn === "held" && await hasLaterHostedLinqMemberMessage({
            memberId: userId,
            prisma: tx,
            replyToMessageId,
            sourceEventId: finalAuthority.sourceEventId,
            target: finalAuthority.resolvedRoute.target,
          }),
          turnCommitProbe: isHostedLinqTurnCommitProbe({
            authorityCheckOnly, idempotencyKey, intentId,
            deliveryPurpose: body.deliveryPurpose,
          }),
        });
      }

      const health = await resolveHostedLinqEgressPolicyForRuntime({
        fromPhoneNumber: finalAuthority.resolvedRoute.fromPhoneNumber,
        linePhoneNumberLookupKey:
          finalAuthority.linePhoneNumberLookupKey,
        prisma: tx,
        target: finalAuthority.resolvedRoute.target,
        targetKind: finalAuthority.resolvedRoute.targetKind,
      });
      if (winKey) {
        assertHealthWinTextRoute(finalAuthority.resolvedRoute, health);
        await assertHealthWinTextCurrentTx(tx, winKey);
      }
      async function recordClinicalBlock(code: import("@murphai/hosted-execution/routes").HostedRuntimeLinqDeliveryBlockCode) {
        if (!clinicalKey) return;
        const { recordClinicalPolicyBlock } = await import("@/src/lib/clinical-records/notification");
        await recordClinicalPolicyBlock(tx, userId, clinicalKey, code, finalAuthority.resolvedRoute);
      }
      if (health.policy.kind === "block") {
        await recordClinicalBlock(health.policy.code);
        return {
          assistantAskFallbackRequired: false,
          asserted: finalAuthority,
          deliveryBlockCode: health.policy.code,
          deliveryPosture: null,
          ackReaction: null,
          progressUpdateSuppressed: false,
          providerDispatchClaimed: null,
        };
      }

      const assistantAskAuthority =
        await assertHostedAssistantAskCompletionDeliveryAuthorityTx({
          answeredMailboxItemIds,
          assistantAskCompletionExpiresAt,
          assistantAskFallback,
          boundRuntimeMemberId: userId,
          idempotencyKey,
          tx,
        });

      // The reviewed validator returns void on success, so its return value is
      // not an authorization discriminator. It has already validated this key.
      const requestedAskReply = await isRequestedAskReply({
        answeredMailboxItemIds,
        boundRuntimeMemberId: userId,
        idempotencyKey,
        target: finalAuthority.resolvedRoute.target,
        targetKind: finalAuthority.resolvedRoute.targetKind,
        tx,
      });
      // App-requested proposals may start a new room with no inbound history.
      // Only the current proposal and freshly proven exact audience qualify.
      if (!gameProposalBypassesPause(requestedGameProposal, idempotencyKey) && !requestedAskReply && await isHostedLinqProactivityPaused({
        answeredMailboxItemIds,
        replyToMessageId,
        service: health.service,
        authority: finalAuthority,
        memberId: userId,
        now: new Date(),
        prisma: tx,
      })) {
        await recordClinicalBlock("automation_engagement_paused");
        return {
          assistantAskFallbackRequired: false,
          asserted: finalAuthority,
          deliveryBlockCode: "automation_engagement_paused" as const,
          deliveryPosture: null,
          ackReaction: null,
          progressUpdateSuppressed: false,
          providerDispatchClaimed: null,
        };
      }

      if (clinicalKey) {
        return authorizeClinicalDispatch(tx, userId, clinicalKey, clinicalWindowPhone, finalAuthority, authorityCheckOnly, body.deliveryPurpose, intentId);
      }
      const dispatch = await claimHostedLinqEngagementProviderDispatchTx({
        assistantAskFallbackRequired:
          assistantAskAuthority?.assistantAskFallbackRequired === true,
        authorityCheckOnly,
        deliveryPurpose: body.deliveryPurpose,
        idempotencyKey,
        intentId,
        resolvedRoute: finalAuthority.resolvedRoute,
        tx,
      });
      return {
        ackReaction: await readHostedLinqEngagementAckReactionTx({
          deliveryPurpose: body.deliveryPurpose,
          replyToMessageId,
          resolvedRoute: finalAuthority.resolvedRoute,
          tx,
        }),
        assistantAskFallbackRequired:
          assistantAskAuthority?.assistantAskFallbackRequired === true,
        asserted: finalAuthority,
        deliveryBlockCode: null,
        deliveryPosture: health.policy.posture === "normal"
          ? null
          : health.policy.posture,
        ...dispatch,
      };
    });

    const resolvedRoute = assertion.asserted.resolvedRoute;
    return jsonOk({
      ok: true,
      ...("clinicalReplyAuthorized" in assertion && assertion.clinicalReplyAuthorized === true ? { clinicalReplyAuthorized: true } : {}),
      ...(idempotencyKey?.startsWith("game-rematch:") ? { gameRematchAuthorityChecked: true } : {}),
      ...(assertion.assistantAskFallbackRequired
        ? { assistantAskFallbackRequired: true }
        : {}),
      resolvedRoute,
      ...(assertion.deliveryBlockCode
        ? { deliveryBlockCode: assertion.deliveryBlockCode }
        : {}),
      ...(assertion.deliveryPosture
        ? { deliveryPosture: assertion.deliveryPosture }
        : {}),
      ...(assertion.providerDispatchClaimed === null
        ? {}
        : { providerDispatchClaimed: assertion.providerDispatchClaimed }),
      ...(recapVideoCurrent === null ? {} : { recapVideoCurrent }),
      ...readHostedLinqAckEngagementResponseFields(assertion),
    });
  });
});

async function readHostedLinqTypingCoverage(
  input: Parameters<typeof assertHostedLinqRecentInboundEngagementForRuntime>[0],
): Promise<boolean> {
  if (
    input.targetKind === "participant"
    || !getHostedOnboardingEnvironment().linqAckReactionOpenAiApiKey
  ) {
    return false;
  }
  const speculativeCoveragePromise = input.target
    ? isHostedLinqAckReactionCoveringCurrentBurst({
        linqChatId: input.target,
        prisma: input.prisma,
      }).then(
        (covered) => ({ ok: true as const, covered }),
        () => ({ ok: false as const, covered: false }),
      )
    : null;
  const asserted = await assertHostedLinqRecentInboundEngagementForRuntime({
    ...input,
    resolveFromPhoneNumber: false,
  });
  assertResolvedLinqDeliveryAuthority({
    authorityCheckOnly: false, expectedResolvedRoute: input.expectedResolvedRoute ?? null,
    resolvedRoute: asserted.resolvedRoute, target: input.target,
  });
  const route = asserted.resolvedRoute;
  if (route.targetKind !== "thread" || !route.threadIsDirect) return false;
  if (speculativeCoveragePromise && route.target === input.target) {
    const speculative = await speculativeCoveragePromise;
    if (speculative.ok) return speculative.covered;
  }
  // Tapbacks only exist on direct iMessage, and the runner asks only for those.
  return isHostedLinqAckReactionCoveringCurrentBurst({ linqChatId: route.target, prisma: input.prisma });
}

function assertHostedLinqInstantFirstTurnEgress(input: {
  deliveryPurpose: unknown;
  disposition: HostedLinqInstantFirstTurnRuntimeEgressDisposition;
  laterMemberMessage: boolean;
  turnCommitProbe: boolean;
}): void {
  if (
    input.disposition === "available"
    || (input.disposition === "held"
      && input.laterMemberMessage
      && input.turnCommitProbe)
  ) {
    return;
  }
  // This reply can never send; terminal supersede ends it without retry, recovery input or wake.
  // ALREADY_ANSWERED is imperfect, but is the only terminal contract older runners understand.
  const superseded = input.disposition === "held"
    && input.laterMemberMessage
    && input.deliveryPurpose === undefined;
  const terminal = input.disposition === "already_answered" || superseded;
  throw hostedOnboardingError({
    code: terminal
      ? "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED"
      : "HOSTED_LINQ_INSTANT_FIRST_TURN_OWNS_REPLY",
    httpStatus: terminal ? 409 : 503,
    message: input.disposition === "already_answered"
      ? "The exact inbound already has a Web-owned reply."
      : superseded
        ? "The exact inbound reply has been superseded by a later member message."
        : "The exact inbound remains owned by its Web reply.",
    retryable: !terminal,
  });
}

function isHostedLinqTurnCommitProbe(input: {
  authorityCheckOnly: boolean;
  deliveryPurpose: unknown;
  idempotencyKey: string | null;
  intentId: string | null;
}): boolean {
  // Real sends carry an intent and idempotency key; reaction and progress checks
  // carry a purpose, so a changed probe shape restores the veto.
  return input.authorityCheckOnly === true
    && input.idempotencyKey === null
    && input.intentId === null
    && input.deliveryPurpose === undefined;
}

/** Tapback facts for the runtime; absent fields keep older runners unchanged. */
function readHostedLinqAckEngagementResponseFields(assertion: {
  ackReaction: string | null;
  progressUpdateSuppressed: boolean;
}): { ackReaction?: string; progressUpdateSuppressed?: true } {
  return {
    ...(assertion.ackReaction ? { ackReaction: assertion.ackReaction } : {}),
    ...(assertion.progressUpdateSuppressed ? { progressUpdateSuppressed: true as const } : {}),
  };
}

/**
 * Before Murph reacts to a member message itself (`react_to_message`), the
 * runtime asks with `deliveryPurpose: "reaction"` whether Linq already
 * accepted Web's tapback on that exact message in this direct chat. Read-only.
 */
async function readHostedLinqEngagementAckReactionTx(input: {
  deliveryPurpose: unknown;
  replyToMessageId: string | null;
  resolvedRoute: HostedExecutionResolvedLinqDeliveryRoute;
  tx: Prisma.TransactionClient;
}): Promise<string | null> {
  if (
    input.deliveryPurpose !== "reaction"
    || !input.replyToMessageId
    || input.resolvedRoute.targetKind !== "thread"
    || !input.resolvedRoute.threadIsDirect
  ) {
    return null;
  }
  return readHostedLinqAckReactionOnMessage({
    linqChatId: input.resolvedRoute.target,
    messageId: input.replyToMessageId,
    prisma: input.tx,
  });
}

/**
 * Records the provider-dispatch fence for a final (non-authority-only) call.
 * A progress update is skipped instead, with no fence, when Linq already
 * accepted the Web tapback for this direct chat's current burst. This runs in
 * the caller's transaction under the chat ownership lock, so it serializes
 * with tapback claims. Older runners omit `deliveryPurpose` and keep today's
 * behavior.
 */
async function claimHostedLinqEngagementProviderDispatchTx(input: {
  assistantAskFallbackRequired: boolean;
  authorityCheckOnly: boolean;
  deliveryPurpose: unknown;
  idempotencyKey: string | null;
  intentId: string | null;
  resolvedRoute: HostedExecutionResolvedLinqDeliveryRoute;
  tx: Prisma.TransactionClient;
}): Promise<{ progressUpdateSuppressed: boolean; providerDispatchClaimed: boolean | null }> {
  if (input.authorityCheckOnly || input.assistantAskFallbackRequired) {
    return { progressUpdateSuppressed: false, providerDispatchClaimed: null };
  }
  if (
    input.deliveryPurpose === "progress_update"
    && input.resolvedRoute.targetKind === "thread"
    && input.resolvedRoute.threadIsDirect
    && await isHostedLinqAckReactionCoveringCurrentBurst({
      linqChatId: input.resolvedRoute.target,
      maxAgeMs: 30_000,
      prisma: input.tx,
    })
  ) {
    return { progressUpdateSuppressed: true, providerDispatchClaimed: null };
  }
  if (!input.idempotencyKey) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_PROVIDER_DISPATCH_IDEMPOTENCY_REQUIRED",
      httpStatus: 400,
      message: "Hosted Linq provider dispatch requires an idempotency key.",
      retryable: false,
    });
  }
  const claim = await recordHostedLinqRuntimeProviderDispatchFenceTx({
    idempotencyKey: input.idempotencyKey,
    linqChatId: input.resolvedRoute.targetKind === "participant"
      ? null
      : input.resolvedRoute.target,
    phoneNumber: input.resolvedRoute.fromPhoneNumber,
    prisma: input.tx,
    sourceRef: input.intentId ?? input.idempotencyKey,
    targetKind: input.resolvedRoute.targetKind,
  });
  return { progressUpdateSuppressed: false, providerDispatchClaimed: claim.claimed };
}

function readOptionalBodyString(value: unknown): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

function parseOptionalResolvedLinqDeliveryRoute(
  value: unknown,
): HostedExecutionResolvedLinqDeliveryRoute | null {
  if (value === undefined || value === null) {
    return null;
  }
  const route = parseHostedExecutionResolvedLinqDeliveryRoute(value);
  if (!route) throwResolvedLinqDeliveryRouteInvalid();
  return route;
}

function throwResolvedLinqDeliveryRouteInvalid(): never {
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_EGRESS_RESOLVED_ROUTE_INVALID",
    httpStatus: 400,
    message: "Hosted Linq expected resolved route is invalid.",
    retryable: false,
  });
}

function assertResolvedLinqDeliveryAuthority(input: {
  authorityCheckOnly: boolean;
  expectedResolvedRoute: HostedExecutionResolvedLinqDeliveryRoute | null;
  resolvedRoute: HostedExecutionResolvedLinqDeliveryRoute;
  target: string | null;
}): void {
  const providerTargetChanged = !input.authorityCheckOnly
    && input.resolvedRoute.targetKind !== "participant"
    && input.resolvedRoute.target !== input.target;
  const expectedRouteChanged = input.expectedResolvedRoute
    && !resolvedLinqDeliveryRoutesEqual(input.resolvedRoute, input.expectedResolvedRoute);
  if (providerTargetChanged || expectedRouteChanged) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_EGRESS_RESOLVED_ROUTE_MISMATCH",
      httpStatus: 403,
      message: "Hosted Linq send-time route authority changed before provider entry.",
      retryable: false,
    });
  }
}

function resolvedLinqDeliveryRoutesEqual(
  left: HostedExecutionResolvedLinqDeliveryRoute,
  right: HostedExecutionResolvedLinqDeliveryRoute,
): boolean {
  return left.conversationThreadId === right.conversationThreadId
    && left.directRecipientPhoneNumber === right.directRecipientPhoneNumber
    && left.fromPhoneNumber === right.fromPhoneNumber
    && left.target === right.target
    && left.targetKind === right.targetKind
    && left.threadIsDirect === right.threadIsDirect;
}

function parseRequiredAuthorityCheckOnly(value: unknown): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_EGRESS_AUTHORITY_CHECK_ONLY_INVALID",
    httpStatus: 400,
    message: "Hosted Linq egress authorityCheckOnly must be a boolean.",
    retryable: false,
  });
}

function parseOptionalAssistantAskFallback(
  value: unknown,
): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "boolean") {
    return value;
  }
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_EGRESS_ASSISTANT_ASK_FALLBACK_INVALID",
    httpStatus: 400,
    message: "Hosted Linq egress Assistant Ask fallback must be a boolean.",
    retryable: false,
  });
}

function parseOptionalTurnCommitProbe(
  value: unknown,
): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "boolean") {
    return value;
  }
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_EGRESS_TURN_COMMIT_PROBE_INVALID",
    httpStatus: 400,
    message: "Hosted Linq egress turnCommitProbe must be a boolean.",
    retryable: false,
  });
}

function parseOptionalAssistantAskCompletionExpiresAt(
  value: unknown,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const normalized = typeof value === "string" ? value.trim() : "";
  const parsed = Date.parse(normalized);
  if (
    normalized
    && Number.isFinite(parsed)
    && new Date(parsed).toISOString() === normalized
  ) {
    return normalized;
  }
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_EGRESS_ASSISTANT_ASK_COMPLETION_EXPIRY_INVALID",
    httpStatus: 400,
    message: "Hosted Linq egress Assistant Ask completion expiry must be a canonical timestamp.",
    retryable: false,
  });
}

function parseAnsweredMailboxItemIds(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_ENGAGEMENT_ANSWERED_MAILBOX_ITEM_IDS_INVALID",
      httpStatus: 400,
      message: "Hosted Linq engagement answered mailbox item ids must be an array.",
      retryable: false,
    });
  }

  const itemIds: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const itemId = readOptionalBodyString(entry);
    if (!itemId) {
      throw hostedOnboardingError({
        code: "HOSTED_LINQ_ENGAGEMENT_ANSWERED_MAILBOX_ITEM_ID_INVALID",
        httpStatus: 400,
        message: "Hosted Linq engagement answered mailbox item id is invalid.",
        retryable: false,
      });
    }
    if ([...itemId].length > 256) throw new RequestInputError("Answered mailbox item id is too long.");
    if (seen.has(itemId)) {
      continue;
    }
    seen.add(itemId);
    itemIds.push(itemId);
    if (itemIds.length > HOSTED_LINQ_ENGAGEMENT_ANSWERED_MAILBOX_ITEM_ID_LIMIT) {
      throw hostedOnboardingError({
        code: "HOSTED_LINQ_ENGAGEMENT_ANSWERED_MAILBOX_ITEM_IDS_TOO_MANY",
        httpStatus: 400,
        message: "Hosted Linq engagement answered mailbox item ids are too many.",
        retryable: false,
      });
    }
  }

  return itemIds;
}

async function authorizeClinicalDispatch(tx: Prisma.TransactionClient, userId: string, clinicalKey: string, windowPhone: string | null,
  finalAuthority: Awaited<ReturnType<typeof assertHostedLinqRecentInboundEngagementForRuntime>>,
  authorityCheckOnly: boolean, deliveryPurpose: unknown, intentId: string | null) {
  const { clinicalEgressBlock, recordClinicalDispatchClaim } = await import("@/src/lib/clinical-records/notification");
  const deliveryBlockCode = await clinicalEgressBlock(tx, { key: clinicalKey, memberId: userId,
    windowPhone, route: finalAuthority.resolvedRoute, providerEntry: !authorityCheckOnly });
  const dispatch = deliveryBlockCode ? { progressUpdateSuppressed: false, providerDispatchClaimed: null }
    : await claimHostedLinqEngagementProviderDispatchTx({ assistantAskFallbackRequired: false, authorityCheckOnly,
      deliveryPurpose, idempotencyKey: clinicalKey, intentId, resolvedRoute: finalAuthority.resolvedRoute, tx });
  // The native memo API has no replay key. This grant is its last provable handoff.
  if (typeof dispatch.providerDispatchClaimed === "boolean") await recordClinicalDispatchClaim(tx, userId, clinicalKey, dispatch.providerDispatchClaimed);
  return { assistantAskFallbackRequired: false, asserted: finalAuthority, deliveryBlockCode,
    clinicalReplyAuthorized: deliveryBlockCode === null, deliveryPosture: null, ackReaction: null, ...dispatch };
}

async function maybeHandleHostedLinqEngagementFastPath(input: {
  answeredMailboxItemIds: readonly string[] | undefined;
  authorityCheckOnly: boolean;
  deliveryPurpose: unknown;
  directRecipientPhoneNumber: string | null;
  exactTurnCommitProbe: boolean;
  expectedResolvedRoute: NonNullable<Parameters<typeof assertHostedLinqRecentInboundEngagementForRuntime>[0]["expectedResolvedRoute"]> | null;
  fromPhoneNumber: string | null;
  prisma: ReturnType<typeof getPrisma>;
  replyToMessageId: string | null;
  target: string | null;
  targetKind: string | null;
  userId: string;
}) {
  // Advisory typing coverage is read-only and never enters delivery serialization.
  if (input.authorityCheckOnly && input.deliveryPurpose === "typing") {
    return jsonOk({
      ok: true,
      ackCovered: await readHostedLinqTypingCoverage({
        answeredMailboxItemIds: input.answeredMailboxItemIds,
        authorityCheckOnly: input.authorityCheckOnly,
        directRecipientPhoneNumber: input.directRecipientPhoneNumber,
        expectedResolvedRoute: input.expectedResolvedRoute,
        fromPhoneNumber: input.fromPhoneNumber,
        memberId: input.userId,
        prisma: input.prisma,
        replyToMessageId: input.replyToMessageId,
        target: input.target,
        targetKind: input.targetKind,
        homeRouteFallbackAllowed: false,
      }),
    });
  }

  await prewarmHostedIngressDomainRootBestEffort(input.prisma, input.userId);

  if (input.exactTurnCommitProbe) {
    return jsonOk({
      ok: true,
      resolvedRoute: await runHostedLinqTurnCommitProbe({
        answeredMailboxItemIds: input.answeredMailboxItemIds,
        directRecipientPhoneNumber: input.directRecipientPhoneNumber,
        expectedResolvedRoute: input.expectedResolvedRoute,
        fromPhoneNumber: input.fromPhoneNumber,
        prisma: input.prisma,
        replyToMessageId: input.replyToMessageId,
        target: input.target,
        targetKind: input.targetKind,
        userId: input.userId,
      }),
    });
  }

  return null;
}

async function prewarmHostedIngressDomainRootBestEffort(
  prisma: ReturnType<typeof getPrisma>,
  userId: string,
): Promise<void> {
  // Prewarm the member's ingress domain root before opening DB locks so a
  // cold process-cache miss does not perform a GCP KMS call inside the
  // locked transaction. Missing roots fall through cleanly to DB reads.
  try {
    await prepareHostedDomainRootForWeb({
      domain: "ingress",
      prepareMissing: false,
      prisma,
      reason: "linq_egress_engagement",
      userId,
    });
  } catch {
    // Best-effort prewarm; the locked transaction still enforces canonical reads.
  }
}

async function runHostedLinqTurnCommitProbe(input: {
  answeredMailboxItemIds: readonly string[] | undefined;
  directRecipientPhoneNumber: string | null;
  expectedResolvedRoute: NonNullable<Parameters<typeof assertHostedLinqRecentInboundEngagementForRuntime>[0]["expectedResolvedRoute"]> | null;
  fromPhoneNumber: string | null;
  prisma: ReturnType<typeof getPrisma>;
  replyToMessageId: string | null;
  target: string | null;
  targetKind: string | null;
  userId: string;
}) {
  // Fast lock-free path when no instant-first-turn row exists for this chat.
  // Route + exact inbound authority are still proven concurrently on the pool;
  // chats with any instant-first-turn history fall through to the locked tx.
  const [instantFirstTurnRowExists, unlockedAsserted] = await Promise.all([
    hasAnyHostedLinqInstantFirstTurnRowForChat({
      linqChatId: input.target,
      prisma: input.prisma,
    }),
    assertHostedLinqRecentInboundEngagementForRuntime({
      groupMoveAlias: null,
      answeredMailboxItemIds: input.answeredMailboxItemIds,
      authorityCheckOnly: true,
      directRecipientPhoneNumber: input.directRecipientPhoneNumber,
      expectedResolvedRoute: input.expectedResolvedRoute,
      fromPhoneNumber: input.fromPhoneNumber,
      homeRouteFallbackAllowed: false,
      idempotencyKey: null,
      memberId: input.userId,
      prisma: input.prisma,
      replyToMessageId: input.replyToMessageId,
      resolveFromPhoneNumber: false,
      target: input.target,
      targetKind: input.targetKind,
    }),
  ]);
  if (!instantFirstTurnRowExists && unlockedAsserted.resolvedRoute.target === input.target) {
    assertResolvedLinqDeliveryAuthority({
      authorityCheckOnly: true,
      expectedResolvedRoute: input.expectedResolvedRoute,
      resolvedRoute: unlockedAsserted.resolvedRoute,
      target: input.target,
    });
    return unlockedAsserted.resolvedRoute;
  }

  const probeAssertion = await input.prisma.$transaction(async (tx) => {
    await lockGameEgressRouteTx({
      tx,
      targetKind: input.targetKind,
      expectedResolvedRoute: input.expectedResolvedRoute,
      target: input.target,
      userId: input.userId,
    });
    const asserted = await assertHostedLinqRecentInboundEngagementForRuntime({
      groupMoveAlias: null,
      answeredMailboxItemIds: input.answeredMailboxItemIds,
      authorityCheckOnly: true,
      directRecipientPhoneNumber: input.directRecipientPhoneNumber,
      expectedResolvedRoute: input.expectedResolvedRoute,
      fromPhoneNumber: input.fromPhoneNumber,
      homeRouteFallbackAllowed: false,
      idempotencyKey: null,
      memberId: input.userId,
      prisma: tx,
      replyToMessageId: input.replyToMessageId,
      resolveFromPhoneNumber: false,
      target: input.target,
      targetKind: input.targetKind,
    });
    assertResolvedLinqDeliveryAuthority({
      authorityCheckOnly: true,
      expectedResolvedRoute: input.expectedResolvedRoute,
      resolvedRoute: asserted.resolvedRoute,
      target: input.target,
    });
    if (
      asserted.sourceEventId
      && asserted.resolvedRoute.targetKind === "thread"
      && asserted.resolvedRoute.threadIsDirect
    ) {
      const instantFirstTurn =
        await resolveHostedLinqInstantFirstTurnRuntimeEgressDispositionTx({
          eventId: asserted.sourceEventId,
          linqChatId: asserted.resolvedRoute.target,
          prisma: tx,
        });
      assertHostedLinqInstantFirstTurnEgress({
        disposition: instantFirstTurn,
        deliveryPurpose: undefined,
        laterMemberMessage: instantFirstTurn === "held" && await hasLaterHostedLinqMemberMessage({
          memberId: input.userId,
          prisma: tx,
          replyToMessageId: input.replyToMessageId,
          sourceEventId: asserted.sourceEventId,
          target: asserted.resolvedRoute.target,
        }),
        turnCommitProbe: true,
      });
    }
    return asserted;
  });
  return probeAssertion.resolvedRoute;
}
