import { isHostedMemberSignupWelcomeDeliveryIdentity } from "@murphai/hosted-execution";
import type { Prisma, PrismaClient } from "@prisma/client";

import type {
  HostedExecutionConversationMessageWake,
  HostedExecutionExternalThreadRouteAuthority,
  HostedExecutionLinqExternalThreadRouteAuthority,
  HostedExecutionResolvedLinqDeliveryRoute,
} from "@murphai/hosted-execution";
import { parseHostedExecutionWake } from "@murphai/hosted-execution/parsers";

import {
  createHostedExternalThreadIdentityLookupKeyReadCandidates,
  createHostedLinqChatLookupKeyReadCandidates,
  createHostedPhoneLookupKeyReadCandidates,
} from "./contact-privacy";
import {
  HOSTED_AUTOMATION_ENGAGEMENT_WINDOW_DAYS,
  hasHostedLinqInboundWithinDays,
} from "./linq-daily-state";
import {
  hostedOnboardingError,
  type HostedLinqRouteAuthorityMismatchReason,
} from "./errors";
import {
  evaluateHostedLinqEgressPolicy,
  type HostedLinqEgressPolicyResult,
} from "./linq-egress-policy";
import {
  readHostedMemberIdentityPhoneNumber,
  readHostedMemberRoutingPrivateState,
} from "./member-private-codecs";
import {
  readHostedLinqLinePhoneNumberByLookupKey,
} from "./linq-line-phone-resolver";
import {
  normalizeHostedLinqParticipantContactKind,
} from "./linq-participant-contact";
import {
  readHostedLinqChatHealth,
} from "./linq-provider-health-store";
import {
  resolveHostedMemberAssistantNotificationRoute,
  resolveHostedMemberMessagingState,
} from "./messaging-state";
import { normalizePhoneNumber } from "./phone";
import {
  assertActiveHostedThreadRouteContainerAccess,
  readHostedThreadRouteByThreadIdentity,
} from "../hosted-routing/thread-route-store";
import {
  runWithHostedDomainRootUnwrapCache,
} from "../hosted-crypto/domain-root-unwrap-cache";
import {
  buildHostedMailboxLiveItemWhere,
  decodeHostedMailboxStoredPayload,
  hasHostedMailboxAutomationEngagementSince,
  resolveHostedMailboxPayloadRef,
} from "../hosted-mailbox/store";

import { buildHostedThreadNotificationDestination, readHostedThreadContainerLinqRouteAuthorities } from "../hosted-routing/assistant-notification-destination";
import { buildHostedThreadDeliveryRoute } from "../hosted-routing/thread-delivery-route";

export type HostedLinqGroupMoveEgressAlias = { moveId: string; sourceTarget: string; authority: HostedExecutionLinqExternalThreadRouteAuthority };

/** Egress-only historical relation. Ingress and exact authorization never follow it. */
export async function prepareHostedLinqGroupMoveEgressAlias(input: {
  memberId: string; target: string | null; prisma: PrismaClient;
}): Promise<HostedLinqGroupMoveEgressAlias | null> {
  if (!input.target) return null;
  const moves = await input.prisma.hostedLinqGroupLineMove.findMany({ where: {
    containerMemberId: input.memberId, status: { in: ["adopted", "left"] },
    fromThreadIdentityLookupKey: { in: createHostedExternalThreadIdentityLookupKeyReadCandidates({ channel: "linq", threadId: input.target }) },
  }, select: { id: true }, take: 2 });
  if (!moves.length || await readHostedThreadRouteByThreadIdentity({ channel: "linq", threadId: input.target, prisma: input.prisma })) return null;
  if (moves.length !== 1) throwHostedLinqRouteAuthorityMismatch("durable_thread_container_mismatch");
  const current = await readHostedThreadContainerLinqRouteAuthorities({ containerMemberIds: [input.memberId], prisma: input.prisma });
  if (current.unavailableContainerMemberIds.has(input.memberId)) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_GROUP_ROUTE_UNAVAILABLE",
      httpStatus: 503,
      message: "Hosted Linq group route authority is temporarily unavailable.",
      retryable: true,
    });
  }
  const authority = current.authorities.get(input.memberId);
  if (!authority || authority.channel !== "linq") throwHostedLinqRouteAuthorityMismatch("durable_target_missing");
  return { moveId: moves[0]!.id, sourceTarget: input.target, authority: { ...authority, channel: "linq" } };
}

type HostedLinqEngagementClient = PrismaClient | Prisma.TransactionClient;
export type HostedLinqRuntimeEgressAssertionResult = {
  linePhoneNumberLookupKey?: string;
  resolvedRoute: HostedExecutionResolvedLinqDeliveryRoute;
  sourceEventId?: string;
};

const HOSTED_LINQ_RECENT_DIRECT_INBOUND_SCAN_LIMIT = 100;

const HOSTED_LINQ_DIRECT_INBOUND_MAILBOX_ITEM_SELECT = {
  createdAt: true,
  dedupeKey: true,
  expiresAt: true,
  id: true,
  kind: true,
  lane: true,
  laneSeq: true,
  occurredAt: true,
  payloadInlineCiphertext: true,
  payloadRef: true,
  payloadSchema: true,
  userId: true,
} satisfies Prisma.HostedMailboxItemSelect;

type HostedLinqDirectInboundMailboxItem = Prisma.HostedMailboxItemGetPayload<{
  select: typeof HOSTED_LINQ_DIRECT_INBOUND_MAILBOX_ITEM_SELECT;
}>;

export async function resolveHostedLinqEgressPolicyForRuntime(input: {
  fromPhoneNumber?: string | null;
  linePhoneNumberLookupKey?: string | null;
  prisma: HostedLinqEngagementClient;
  target: string | null;
  targetKind?: string | null;
}): Promise<{ policy: HostedLinqEgressPolicyResult; service: string | null; isGroup?: boolean }> {
  const targetKind = input.targetKind?.trim() ?? "";
  const newConversation = targetKind === "participant";
  const chatHealth = newConversation
    ? null
    : await readHostedLinqChatHealth({
        chatId: input.target,
        prisma: input.prisma,
      });
  const { phoneNumberLookupKey, providerStatus = null, service = null, isGroup } = chatHealth ?? {};
  const routeLineLookupKey = normalizeNullable(
    input.linePhoneNumberLookupKey,
  );
  const lineLookupKeys = phoneNumberLookupKey
    ? [phoneNumberLookupKey]
    : routeLineLookupKey
      ? [routeLineLookupKey]
      : createHostedPhoneLookupKeyReadCandidates(
          normalizePhoneNumber(input.fromPhoneNumber),
        );
  const line = lineLookupKeys.length === 0
    ? null
    : await input.prisma.hostedLinqLine.findFirst({
        select: {
          egressPolicy: true,
          healthStatus: true,
          phoneNumberLookupKey: true,
          providerReputationStatus: true,
          providerServiceStatus: true,
        },
        where: {
          phoneNumberLookupKey: { in: lineLookupKeys },
        },
      });

  return {
    service,
    ...(isGroup === undefined ? {} : { isGroup }),
    policy: evaluateHostedLinqEgressPolicy({
      chatHealthStatus: providerStatus,
      lineDeliveryHealthStatus: line?.healthStatus ?? null,
      lineEgressPolicy: line?.egressPolicy ?? null,
      lineReputationStatus: line?.providerReputationStatus ?? null,
      lineServiceStatus: line?.providerServiceStatus ?? null,
      newConversation,
    }),
  };
}

// Called only after Web resolves the exact Linq route. Other channels never
// consult this policy, and replies proven against accepted ingress bypass it.
export async function isHostedLinqProactivityPaused(input: {
  answeredMailboxItemIds: readonly string[];
  authority: HostedLinqRuntimeEgressAssertionResult;
  memberId: string;
  now: Date;
  prisma: HostedLinqEngagementClient;
  replyToMessageId: string | null;
  service: string | null;
}): Promise<boolean> {
  const service = input.service?.trim().toLowerCase();
  if (service === "sms" || service === "rcs") return false;
  const route = input.authority.resolvedRoute;
  if (input.authority.sourceEventId || route.targetKind === "participant") {
    return false;
  }
  if (await hasHostedLinqInboundWithinDays(input)) return false;
  if (await hasHostedMailboxAutomationEngagementSince({
    prisma: input.prisma,
    since: new Date(input.now.getTime()
      - HOSTED_AUTOMATION_ENGAGEMENT_WINDOW_DAYS * 24 * 60 * 60 * 1000),
    userId: input.memberId,
  })) return false;
  // Group authority is resolved without decoding a reply. Only on a would-be
  // pause, prove any exact reply against ingress instead of a lagging daily row.
  return route.threadIsDirect || !await readMatchingPersistedHostedLinqInbound({
    answeredMailboxItemIds: input.answeredMailboxItemIds,
    memberId: input.memberId,
    prisma: input.prisma,
    replyToMessageId: input.replyToMessageId,
    target: route.target,
    threadIsDirect: false,
  });
}

export function assertHostedLinqRouteAuthorityMatchesTarget(input: {
  chatId: string | null | undefined;
  memberId?: string | null;
  routeAuthority: HostedExecutionExternalThreadRouteAuthority;
}): HostedExecutionLinqExternalThreadRouteAuthority {
  const authority = input.routeAuthority;
  const chatId = normalizeNullable(input.chatId);
  const memberId = normalizeNullable(input.memberId);

  if (
    authority.channel !== "linq"
    || !chatId
    || authority.threadId !== chatId
    || (memberId !== null && authority.containerMemberId !== memberId)
  ) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
      httpStatus: 403,
      message: "Linq egress route authority does not match the requested thread.",
      retryable: false,
    });
  }

  return {
    ...authority,
    channel: "linq",
  };
}

async function assertLinqGroupMoveAliasTx(input: Parameters<typeof assertHostedLinqRecentInboundEngagementForRuntime>[0]) {
  const alias = input.groupMoveAlias;
  if (alias) {
    if (input.authorityCheckOnly !== true || input.replyToMessageId || alias.sourceTarget !== input.target
      || alias.authority.containerMemberId !== input.memberId) throwHostedLinqRouteAuthorityMismatch("durable_thread_container_mismatch");
    const move = await input.prisma.hostedLinqGroupLineMove.findFirst({ where: { id: alias.moveId, containerMemberId: input.memberId,
      status: { in: ["adopted", "left"] }, fromThreadIdentityLookupKey: { in: createHostedExternalThreadIdentityLookupKeyReadCandidates({ channel: "linq", threadId: input.target }) } }, select: { id: true } });
    if (!move || await readHostedThreadRouteByThreadIdentity({ channel: "linq", threadId: input.target, prisma: input.prisma }))
      await throwHostedLinqRouteMismatchOrGroupRouteChanged({
        alias,
        authorityCheckOnly: true,
        memberId: input.memberId,
        prisma: input.prisma,
        reason: "durable_thread_container_mismatch",
        target: input.target,
      });
  }
}

async function resolveGroupMoveConversationThreadId(input: {
  alias?: HostedLinqGroupMoveEgressAlias | null;
  expectedResolvedRoute?: HostedExecutionResolvedLinqDeliveryRoute | null;
  memberId: string; target: string; accountLookupKey?: string | null;
  prisma: HostedLinqEngagementClient;
}) {
  if (!input.alias && !input.expectedResolvedRoute?.conversationThreadId) return null;
  // Preserve the old exact-route response when no move exists. A final dispatch
  // may retain the locator only for a persisted adopted destination.
  if (!input.alias) {
    const moves = await input.prisma.hostedLinqGroupLineMove.findMany({ where: {
      containerMemberId: input.memberId, status: { in: ["adopted", "left"] },
      toThreadIdentityLookupKey: { in: createHostedExternalThreadIdentityLookupKeyReadCandidates({ channel: "linq", threadId: input.target }) },
    }, select: { id: true }, take: 1 });
    if (!moves.length) return null;
  }
  return buildHostedThreadNotificationDestination({ containerMemberId: input.memberId,
    deliveryRoute: buildHostedThreadDeliveryRoute({ channel: "linq", threadId: input.target,
      accountLookupKey: input.accountLookupKey }) }).route.threadId;
}

export async function assertHostedLinqRecentInboundEngagementForRuntime(input: {
  answeredMailboxItemIds?: readonly string[] | null;
  authorityCheckOnly: boolean;
  directRecipientPhoneNumber?: string | null;
  groupMoveAlias?: HostedLinqGroupMoveEgressAlias | null;
  expectedResolvedRoute?: HostedExecutionResolvedLinqDeliveryRoute | null;
  fromPhoneNumber?: string | null;
  homeRouteFallbackAllowed?: boolean | null;
  idempotencyKey?: string | null;
  memberId: string;
  prisma: HostedLinqEngagementClient;
  replyToMessageId?: string | null;
  resolveFromPhoneNumber?: boolean;
  target: string | null;
  targetKind?: string | null;
}): Promise<HostedLinqRuntimeEgressAssertionResult> {
  if (normalizeNullable(input.targetKind) === "participant") {
    return await assertHostedLinqSignupWelcomeParticipantEgressAuthority({
      directRecipientPhoneNumber: input.directRecipientPhoneNumber,
      fromPhoneNumber: input.fromPhoneNumber,
      idempotencyKey: input.idempotencyKey,
      memberId: input.memberId,
      prisma: input.prisma,
      target: input.target,
      targetKind: input.targetKind,
    });
  }

  await assertActiveHostedThreadRouteContainerAccess({
    containerMemberId: input.memberId,
    prisma: input.prisma,
  });

  const alias = input.groupMoveAlias;
  await assertLinqGroupMoveAliasTx(input);
  const targetThreadRoute = await readHostedThreadRouteByThreadIdentity({
    channel: "linq",
    prisma: input.prisma,
    threadId: alias?.authority.threadId ?? input.target,
  });
  if (targetThreadRoute) {
    // The route's container member is the canonical owner of this durable
    // thread, and thread containers are synthetic members that no personal
    // runtime can ever authenticate as. Exact ownership is therefore the whole
    // authority: a personal proactive send still cannot reach a group thread,
    // and the owning container is not held to a home route it cannot have.
    if (targetThreadRoute.containerMemberId !== input.memberId) {
      await throwHostedLinqRouteMismatchOrGroupRouteChanged({
        alias,
        authorityCheckOnly: input.authorityCheckOnly,
        memberId: input.memberId,
        prisma: input.prisma,
        reason: "durable_thread_container_mismatch",
        target: input.target,
      });
    }

    const target = normalizeNullable(alias?.authority.threadId ?? input.target);
    if (!target) {
      throwHostedLinqRouteAuthorityMismatch("durable_target_missing");
    }
    if (alias && targetThreadRoute.accountLookupKey !== alias.authority.accountLookupKey) {
      await throwHostedLinqRouteMismatchOrGroupRouteChanged({
        alias,
        authorityCheckOnly: input.authorityCheckOnly,
        memberId: input.memberId,
        prisma: input.prisma,
        reason: "durable_thread_container_mismatch",
        target: input.target,
      });
    }
    const conversationThreadId = await resolveGroupMoveConversationThreadId({ alias, prisma: input.prisma,
      expectedResolvedRoute: input.expectedResolvedRoute, memberId: input.memberId,
      target, accountLookupKey: targetThreadRoute.accountLookupKey });
    const fromPhoneNumber = await readHostedLinqLinePhoneNumberByLookupKey({
      phoneNumberLookupKey: targetThreadRoute.accountLookupKey,
      prisma: input.prisma,
    });

    return {
      ...(targetThreadRoute.accountLookupKey
        ? { linePhoneNumberLookupKey: targetThreadRoute.accountLookupKey }
        : {}),
      resolvedRoute: {
        conversationThreadId,
        directRecipientPhoneNumber: null,
        fromPhoneNumber,
        target,
        targetKind: "thread",
        threadIsDirect: false,
      },
    };
  }

  if (alias) {
    await throwHostedLinqRouteMismatchOrGroupRouteChanged({
      alias,
      authorityCheckOnly: input.authorityCheckOnly,
      memberId: input.memberId,
      prisma: input.prisma,
      reason: "durable_target_missing",
      target: input.target,
    });
  }

  const persistedDirectInbound = await readMatchingPersistedHostedLinqInbound({
    answeredMailboxItemIds: input.answeredMailboxItemIds ?? [],
    memberId: input.memberId,
    prisma: input.prisma,
    replyToMessageId: input.replyToMessageId,
    target: input.target,
  });
  if (persistedDirectInbound) {
    return await buildPersistedDirectInboundAssertionResult({
      persistedDirectInbound,
      prisma: input.prisma,
      resolveFromPhoneNumber: input.resolveFromPhoneNumber !== false,
    });
  }

  return await assertHostedMemberLinqRouteMatchesEgressTarget({
    authorityCheckOnly: input.authorityCheckOnly,
    chatId: input.target,
    directRecipientPhoneNumber: input.directRecipientPhoneNumber,
    expectedResolvedRoute: input.expectedResolvedRoute,
    fromPhoneNumber: input.fromPhoneNumber,
    memberId: input.memberId,
    prisma: input.prisma,
    replyToMessageId: input.replyToMessageId,
    targetKind: input.targetKind,
    homeRouteFallbackAllowed:
      input.homeRouteFallbackAllowed === true && input.authorityCheckOnly === true,
  });
}

async function buildPersistedDirectInboundAssertionResult(input: {
  persistedDirectInbound: MatchingPersistedHostedLinqDirectInbound;
  prisma: HostedLinqEngagementClient;
  resolveFromPhoneNumber: boolean;
}): Promise<HostedLinqRuntimeEgressAssertionResult> {
  const { persistedDirectInbound } = input;
  if (!input.resolveFromPhoneNumber) {
    return {
      ...(persistedDirectInbound.accountLookupKey
        ? { linePhoneNumberLookupKey: persistedDirectInbound.accountLookupKey }
        : {}),
      resolvedRoute: {
        conversationThreadId: null,
        directRecipientPhoneNumber:
          normalizePhoneNumber(persistedDirectInbound.directRecipient),
        fromPhoneNumber: null,
        target: persistedDirectInbound.target,
        targetKind: "thread",
        threadIsDirect: true,
      },
      sourceEventId: persistedDirectInbound.sourceEventId,
    };
  }
  const linePhoneNumberLookupKey =
    persistedDirectInbound.accountLookupKey
    ?? (await readHostedLinqChatHealth({
      chatId: persistedDirectInbound.target,
      prisma: input.prisma,
    }))?.phoneNumberLookupKey
    ?? null;
  return {
    ...(linePhoneNumberLookupKey ? { linePhoneNumberLookupKey } : {}),
    resolvedRoute: {
      conversationThreadId: null,
      directRecipientPhoneNumber:
        normalizePhoneNumber(persistedDirectInbound.directRecipient),
      fromPhoneNumber: await readHostedLinqLinePhoneNumberByLookupKey({
        phoneNumberLookupKey: linePhoneNumberLookupKey,
        prisma: input.prisma,
      }),
      target: persistedDirectInbound.target,
      targetKind: "thread",
      threadIsDirect: true,
    },
    sourceEventId: persistedDirectInbound.sourceEventId,
  };
}

interface MatchingPersistedHostedLinqDirectInbound {
  accountLookupKey: string | null;
  directRecipient: string;
  sourceEventId: string;
  target: string;
}

async function readMatchingPersistedHostedLinqInbound(input: {
  answeredMailboxItemIds: readonly string[];
  memberId: string;
  prisma: HostedLinqEngagementClient;
  replyToMessageId?: string | null;
  target: string | null;
  threadIsDirect?: boolean;
}): Promise<MatchingPersistedHostedLinqDirectInbound | null> {
  const target = normalizeNullable(input.target);
  const requestReplyToMessageId = normalizeNullable(input.replyToMessageId);
  if (!target || !requestReplyToMessageId) {
    return null;
  }

  return runWithHostedDomainRootUnwrapCache(async () => {
    const availableAt = new Date();
    const answeredMailboxItemIds = input.answeredMailboxItemIds.filter(
      (mailboxItemId) => mailboxItemId.length > 0,
    );
    const checkedMailboxItemIds = new Set<string>();
    const matchCandidates = async (
      candidates: readonly HostedLinqDirectInboundMailboxItem[],
    ): Promise<MatchingPersistedHostedLinqDirectInbound | null> => {
      if (candidates.length === 0) {
        return null;
      }
      const payloadsByMailboxItemId = await readHostedLinqDirectInboundPayloads({
        availableAt,
        candidates,
        memberId: input.memberId,
        prisma: input.prisma,
      });

      for (const item of candidates) {
        const matched = await readMatchingPersistedHostedLinqInboundMailboxItem({
          item,
          memberId: input.memberId,
          payloadCiphertext:
            payloadsByMailboxItemId.get(item.id)?.payloadCiphertext ?? null,
          prisma: input.prisma,
          replyToMessageId: requestReplyToMessageId,
          target,
          threadIsDirect: input.threadIsDirect ?? true,
        });
        if (matched) {
          return matched;
        }
      }
      return null;
    };

    if (answeredMailboxItemIds.length > 0) {
      const answeredCandidates = await readHostedLinqDirectInboundAnsweredCandidates({
        answeredMailboxItemIds,
        availableAt,
        memberId: input.memberId,
        prisma: input.prisma,
      });
      for (const item of answeredCandidates) {
        checkedMailboxItemIds.add(item.id);
      }
      const matchedAnswered = await matchCandidates(answeredCandidates);
      if (matchedAnswered) {
        return matchedAnswered;
      }
    }

    const recentCandidates = await readHostedLinqDirectInboundRecentCandidates({
      availableAt,
      excludeMailboxItemIds: checkedMailboxItemIds,
      memberId: input.memberId,
      prisma: input.prisma,
    });
    return matchCandidates(recentCandidates);
  });
}

async function readMatchingPersistedHostedLinqInboundMailboxItem(input: {
  item: HostedLinqDirectInboundMailboxItem;
  memberId: string;
  payloadCiphertext: string | null;
  prisma: HostedLinqEngagementClient;
  replyToMessageId: string;
  target: string;
  threadIsDirect: boolean;
}): Promise<MatchingPersistedHostedLinqDirectInbound | null> {
  const wake = await readPersistedHostedLinqInboundMailboxItem(input);
  if (
    !wake
    || wake.message.channel !== "linq"
    || wake.message.linqMessage.isFromMe !== false
    || wake.message.linqMessage.threadIsDirect !== input.threadIsDirect
    || wake.message.linqMessage.chatId !== input.target
    || wake.message.linqMessage.messageId !== input.replyToMessageId
  ) {
    return null;
  }

  return {
    accountLookupKey: normalizeNullable(wake.message.accountLookupKey),
    directRecipient: wake.message.linqMessage.from,
    sourceEventId: input.item.dedupeKey,
    target: wake.message.linqMessage.chatId,
  };
}

export async function hasLaterHostedLinqMemberMessage(input: {
  memberId: string;
  prisma: HostedLinqEngagementClient;
  replyToMessageId: string | null;
  sourceEventId: string;
  target: string;
}): Promise<boolean> {
  const target = normalizeNullable(input.target);
  const replyToMessageId = normalizeNullable(input.replyToMessageId);
  if (!target || !replyToMessageId) {
    return false;
  }

  return runWithHostedDomainRootUnwrapCache(async () => {
    const availableAt = new Date();
    const candidates = await readHostedLinqDirectInboundCandidates({
      answeredMailboxItemIds: [],
      availableAt,
      memberId: input.memberId,
      prisma: input.prisma,
    });
    const payloadsByMailboxItemId = await readHostedLinqDirectInboundPayloads({
      availableAt,
      candidates,
      memberId: input.memberId,
      prisma: input.prisma,
    });

    let laterMemberMessage = false;
    for (const item of candidates) {
      if (item.dedupeKey === input.sourceEventId) {
        return laterMemberMessage;
      }
      const wake = await readPersistedHostedLinqInboundMailboxItem({
        item,
        memberId: input.memberId,
        payloadCiphertext:
          payloadsByMailboxItemId.get(item.id)?.payloadCiphertext ?? null,
        prisma: input.prisma,
      });
      if (
        wake?.message.channel === "linq"
        && wake.message.linqMessage.isFromMe === false
        && wake.message.linqMessage.threadIsDirect === true
        && wake.message.linqMessage.chatId === target
        && wake.message.linqMessage.messageId !== replyToMessageId
      ) {
        laterMemberMessage = true;
      }
    }
    return false;
  });
}

async function readPersistedHostedLinqInboundMailboxItem(input: {
  item: HostedLinqDirectInboundMailboxItem;
  memberId: string;
  payloadCiphertext: string | null;
  prisma: HostedLinqEngagementClient;
}): Promise<HostedExecutionConversationMessageWake | null> {
  const item = input.item;
  if (
    item.userId !== input.memberId
    || item.kind !== "conversation.message"
    || item.lane !== "conversation"
  ) {
    return null;
  }

  const decoded = await decodeHostedMailboxStoredPayload({
    dedupeKey: item.dedupeKey,
    kind: item.kind,
    lane: item.lane,
    laneSeq: item.laneSeq.toString(),
    mailboxItemId: item.id,
    occurredAt: item.occurredAt.toISOString(),
    payloadCiphertext: input.payloadCiphertext,
    payloadInlineCiphertext: item.payloadInlineCiphertext,
    payloadSchema: item.payloadSchema,
    prisma: input.prisma,
    userId: item.userId,
  });
  if (!decoded) {
    return null;
  }

  const wake = parseHostedExecutionWake(decoded);
  if (
    wake.kind !== "conversation.message"
    || wake.userId !== input.memberId
    || wake.eventId !== item.dedupeKey
    || wake.occurredAt !== item.occurredAt.toISOString()
  ) {
    return null;
  }

  return wake;
}

async function readHostedLinqDirectInboundAnsweredCandidates(input: {
  answeredMailboxItemIds: readonly string[];
  availableAt: Date;
  memberId: string;
  prisma: HostedLinqEngagementClient;
}): Promise<HostedLinqDirectInboundMailboxItem[]> {
  const uniqueIds = [...new Set(input.answeredMailboxItemIds.filter(
    (mailboxItemId) => mailboxItemId.length > 0,
  ))];
  if (uniqueIds.length === 0) {
    return [];
  }
  const answeredRows = await input.prisma.hostedMailboxItem.findMany({
    select: HOSTED_LINQ_DIRECT_INBOUND_MAILBOX_ITEM_SELECT,
    where: {
      id: { in: uniqueIds },
      kind: "conversation.message",
      lane: "conversation",
      userId: input.memberId,
      ...buildHostedMailboxLiveItemWhere(input.availableAt),
    },
  });
  const answeredRowsById = new Map(answeredRows.map((item) => [item.id, item]));
  const candidates: HostedLinqDirectInboundMailboxItem[] = [];
  const emitted = new Set<string>();
  for (let index = input.answeredMailboxItemIds.length - 1; index >= 0; index -= 1) {
    const mailboxItemId = input.answeredMailboxItemIds[index];
    if (!mailboxItemId || emitted.has(mailboxItemId)) {
      continue;
    }
    const item = answeredRowsById.get(mailboxItemId) ?? null;
    if (item) {
      emitted.add(mailboxItemId);
      candidates.push(item);
    }
  }
  return candidates;
}

async function readHostedLinqDirectInboundRecentCandidates(input: {
  availableAt: Date;
  excludeMailboxItemIds?: ReadonlySet<string>;
  memberId: string;
  prisma: HostedLinqEngagementClient;
}): Promise<HostedLinqDirectInboundMailboxItem[]> {
  const recentRows = await input.prisma.hostedMailboxItem.findMany({
    orderBy: { laneSeq: "desc" },
    select: HOSTED_LINQ_DIRECT_INBOUND_MAILBOX_ITEM_SELECT,
    take: HOSTED_LINQ_RECENT_DIRECT_INBOUND_SCAN_LIMIT,
    where: {
      ...buildHostedMailboxLiveItemWhere(input.availableAt),
      kind: "conversation.message",
      lane: "conversation",
      userId: input.memberId,
    },
  });
  if (!input.excludeMailboxItemIds || input.excludeMailboxItemIds.size === 0) {
    return recentRows;
  }
  return recentRows.filter((item) => !input.excludeMailboxItemIds!.has(item.id));
}

async function readHostedLinqDirectInboundCandidates(input: {
  answeredMailboxItemIds: readonly string[];
  availableAt: Date;
  memberId: string;
  prisma: HostedLinqEngagementClient;
}): Promise<HostedLinqDirectInboundMailboxItem[]> {
  const answeredCandidates = await readHostedLinqDirectInboundAnsweredCandidates(input);
  const excludeMailboxItemIds = new Set(answeredCandidates.map((item) => item.id));
  const recentCandidates = await readHostedLinqDirectInboundRecentCandidates({
    availableAt: input.availableAt,
    excludeMailboxItemIds,
    memberId: input.memberId,
    prisma: input.prisma,
  });
  return [...answeredCandidates, ...recentCandidates];
}

async function readHostedLinqDirectInboundPayloads(input: {
  availableAt: Date;
  candidates: readonly HostedLinqDirectInboundMailboxItem[];
  memberId: string;
  prisma: HostedLinqEngagementClient;
}) {
  const mailboxItemIds = [...new Set(input.candidates
    .filter((item) => {
      const payloadRef = normalizeNullable(item.payloadRef);
      return item.userId === input.memberId
        && item.kind === "conversation.message"
        && item.lane === "conversation"
        && payloadRef !== null
        && resolveHostedMailboxPayloadRef(payloadRef) === item.id;
    })
    .map((item) => item.id))];
  if (mailboxItemIds.length === 0) {
    return new Map<string, { payloadCiphertext: string }>();
  }

  const payloads = await input.prisma.hostedMailboxPayload.findMany({
    select: {
      mailboxItemId: true,
      payloadCiphertext: true,
    },
    where: {
      mailboxItem: buildHostedMailboxLiveItemWhere(input.availableAt),
      mailboxItemId: { in: mailboxItemIds },
      userId: input.memberId,
    },
  });
  return new Map<string, { payloadCiphertext: string }>(
    payloads.map((payload) => [
      payload.mailboxItemId,
      { payloadCiphertext: payload.payloadCiphertext },
    ]),
  );
}

async function assertHostedMemberLinqRouteMatchesEgressTarget(input: {
  authorityCheckOnly?: boolean;
  chatId?: string | null;
  directRecipientPhoneNumber?: string | null;
  expectedResolvedRoute?: HostedExecutionResolvedLinqDeliveryRoute | null;
  fromPhoneNumber?: string | null;
  homeRouteFallbackAllowed: boolean;
  memberId: string;
  prisma: HostedLinqEngagementClient;
  replyToMessageId?: string | null;
  targetKind?: string | null;
}): Promise<HostedLinqRuntimeEgressAssertionResult> {
  const chatLookupKeys = createHostedLinqChatLookupKeyReadCandidates(input.chatId);
  if (chatLookupKeys.length === 0 && !canResolveHostedLinqHomeRouteOverride(input)) {
    throwHostedLinqRouteAuthorityMismatch("requested_target_missing");
  }

  const routing = await input.prisma.hostedMemberRouting.findUnique({
    where: { memberId: input.memberId },
    select: {
      linqChatIdEncrypted: true,
      linqChatLookupKey: true,
      linqParticipantContactKind: true,
      linqParticipantContactLookupKey: true,
      linqRecipientPhoneEncrypted: true,
      linqRecipientPhoneLookupKey: true,
      memberId: true,
      pendingLinqChatIdEncrypted: true,
      pendingLinqChatLookupKey: true,
      pendingLinqParticipantContactEncrypted: true,
      pendingLinqParticipantContactKind: true,
      pendingLinqParticipantContactLookupKey: true,
      pendingLinqRecipientPhoneEncrypted: true,
      pendingLinqRecipientPhoneLookupKey: true,
      telegramUserIdEncrypted: true,
    },
  });

  if (!routing) {
    return await throwHostedLinqRouteMismatchOrGroupRouteChanged({
      authorityCheckOnly: input.authorityCheckOnly === true,
      memberId: input.memberId,
      prisma: input.prisma,
      reason: "member_routing_missing",
      target: input.chatId,
    });
  }

  const exactRouteKind =
    routing.linqChatLookupKey
    && chatLookupKeys.includes(routing.linqChatLookupKey)
      ? "current"
      : routing.pendingLinqChatLookupKey
        && chatLookupKeys.includes(routing.pendingLinqChatLookupKey)
        ? "pending"
        : null;
  const routeKind = exactRouteKind
    ?? (canResolveHostedLinqHomeRouteOverride(input) ? "current" : null);
  if (!routeKind) {
    throwHostedLinqRouteAuthorityMismatch("target_not_owned");
  }

  if (exactRouteKind) {
    const hintedRoute = await resolveHostedMemberDirectLinqRouteFromAuthorityHints({
      directRecipientPhoneNumber: input.directRecipientPhoneNumber,
      expectedResolvedRoute: input.expectedResolvedRoute,
      fromPhoneNumber: input.fromPhoneNumber,
      memberId: input.memberId,
      prisma: input.prisma,
      routeKind: exactRouteKind,
      routing,
      target: input.chatId,
    });
    if (hintedRoute) {
      return hintedRoute;
    }
  }

  const privateState = await readHostedMemberRoutingPrivateState(routing, input.prisma);
  return await resolveHostedMemberDirectLinqRoute({
    memberId: input.memberId,
    prisma: input.prisma,
    privateState,
    routeKind,
    routing,
  });
}

interface HostedLinqMemberRoutingAuthority {
  linqChatLookupKey: string | null;
  linqParticipantContactKind: string | null;
  linqParticipantContactLookupKey: string | null;
  linqRecipientPhoneLookupKey: string | null;
  pendingLinqChatLookupKey: string | null;
  pendingLinqParticipantContactKind: string | null;
  pendingLinqParticipantContactLookupKey: string | null;
  pendingLinqRecipientPhoneLookupKey: string | null;
}

async function resolveHostedMemberDirectLinqRouteFromAuthorityHints(input: {
  directRecipientPhoneNumber?: string | null;
  expectedResolvedRoute?: HostedExecutionResolvedLinqDeliveryRoute | null;
  fromPhoneNumber?: string | null;
  memberId: string;
  prisma: HostedLinqEngagementClient;
  routeKind: "current" | "pending";
  routing: HostedLinqMemberRoutingAuthority;
  target?: string | null;
}): Promise<HostedLinqRuntimeEgressAssertionResult | null> {
  const current = input.routeKind === "current";
  const target = normalizeNullable(input.target);
  const targetLookupKey = normalizeNullable(
    current
      ? input.routing.linqChatLookupKey
      : input.routing.pendingLinqChatLookupKey,
  );
  if (
    !target
    || !targetLookupKey
    || !createHostedLinqChatLookupKeyReadCandidates(target).includes(targetLookupKey)
  ) {
    return null;
  }

  const expectedRoute = input.expectedResolvedRoute ?? null;
  if (
    expectedRoute
    && (
      expectedRoute.target !== target
      || expectedRoute.targetKind !== "thread"
      || expectedRoute.threadIsDirect !== true
    )
  ) {
    return null;
  }

  const linePhoneNumberLookupKey = normalizeNullable(
    current
      ? input.routing.linqRecipientPhoneLookupKey
      : input.routing.pendingLinqRecipientPhoneLookupKey,
  );
  const fromPhoneNumberInput = expectedRoute
    ? expectedRoute.fromPhoneNumber
    : input.fromPhoneNumber;
  const fromPhoneNumber = normalizePhoneNumber(fromPhoneNumberInput);
  if (
    (fromPhoneNumberInput !== null && fromPhoneNumberInput !== undefined)
    && !fromPhoneNumber
  ) {
    return null;
  }
  if (
    linePhoneNumberLookupKey !== null
    && (
      !fromPhoneNumber
      || !createHostedPhoneLookupKeyReadCandidates(fromPhoneNumber)
        .includes(linePhoneNumberLookupKey)
    )
  ) {
    return null;
  }
  if (linePhoneNumberLookupKey === null && fromPhoneNumber !== null) {
    // A raw sender hint is not authority without the persisted route blind.
    return null;
  }

  const contactKind = normalizeHostedLinqParticipantContactKind(
    current
      ? input.routing.linqParticipantContactKind
      : input.routing.pendingLinqParticipantContactKind,
  );
  const routeContactLookupKey = normalizeNullable(
    current
      ? input.routing.linqParticipantContactLookupKey
      : input.routing.pendingLinqParticipantContactLookupKey,
  );
  const directRecipientInput = expectedRoute
    ? expectedRoute.directRecipientPhoneNumber
    : input.directRecipientPhoneNumber;
  const directRecipientPhoneNumber = normalizePhoneNumber(directRecipientInput);
  if (
    (directRecipientInput !== null && directRecipientInput !== undefined)
    && !directRecipientPhoneNumber
  ) {
    return null;
  }

  let contactLookupKey: string | null;
  if (contactKind === "email") {
    if (directRecipientPhoneNumber !== null) {
      return null;
    }
    contactLookupKey = routeContactLookupKey;
  } else if (current) {
    const identity = await input.prisma.hostedMemberIdentity.findUnique({
      select: { phoneLookupKey: true },
      where: { memberId: input.memberId },
    });
    const identityLookupKey = normalizeNullable(identity?.phoneLookupKey);
    const expectedContactLookupKey = routeContactLookupKey ?? identityLookupKey;
    const recipientLookupKeys = createHostedPhoneLookupKeyReadCandidates(
      directRecipientPhoneNumber,
    );
    if (
      (contactKind !== null && contactKind !== "phone")
      || !directRecipientPhoneNumber
      || !identityLookupKey
      || !expectedContactLookupKey
      || !recipientLookupKeys.includes(identityLookupKey)
      || !recipientLookupKeys.includes(expectedContactLookupKey)
    ) {
      return null;
    }
    contactLookupKey = expectedContactLookupKey;
  } else {
    const recipientLookupKeys = createHostedPhoneLookupKeyReadCandidates(
      directRecipientPhoneNumber,
    );
    if (
      contactKind !== "phone"
      || !directRecipientPhoneNumber
      || !routeContactLookupKey
      || !recipientLookupKeys.includes(routeContactLookupKey)
    ) {
      return null;
    }
    contactLookupKey = routeContactLookupKey;
  }

  const conversationThreadId = resolveHostedLinqConversationThreadId({
    linqContactLookupKey: contactLookupKey,
    memberId: input.memberId,
    threadId: target,
  });
  if (
    expectedRoute
    && expectedRoute.conversationThreadId !== conversationThreadId
  ) {
    return null;
  }

  return {
    ...(linePhoneNumberLookupKey ? { linePhoneNumberLookupKey } : {}),
    resolvedRoute: {
      conversationThreadId,
      directRecipientPhoneNumber,
      fromPhoneNumber,
      target,
      targetKind: "thread",
      threadIsDirect: true,
    },
  };
}

async function resolveHostedMemberDirectLinqRoute(input: {
  memberId: string;
  prisma: HostedLinqEngagementClient;
  privateState: Awaited<ReturnType<typeof readHostedMemberRoutingPrivateState>>;
  routeKind: "current" | "pending";
  routing: Pick<
    HostedLinqMemberRoutingAuthority,
    | "linqChatLookupKey"
    | "linqParticipantContactKind"
    | "linqParticipantContactLookupKey"
    | "linqRecipientPhoneLookupKey"
    | "pendingLinqChatLookupKey"
    | "pendingLinqParticipantContactKind"
    | "pendingLinqParticipantContactLookupKey"
    | "pendingLinqRecipientPhoneLookupKey"
  >;
}): Promise<HostedLinqRuntimeEgressAssertionResult> {
  const current = input.routeKind === "current";
  const target = normalizeNullable(
    current
      ? input.privateState.linqChatId
      : input.privateState.pendingLinqChatId,
  );
  const targetLookupKey = normalizeNullable(
    current
      ? input.routing.linqChatLookupKey
      : input.routing.pendingLinqChatLookupKey,
  );
  const linePhoneNumberLookupKey = normalizeNullable(
    current
      ? input.routing.linqRecipientPhoneLookupKey
      : input.routing.pendingLinqRecipientPhoneLookupKey,
  );
  const fromPhoneNumber = normalizePhoneNumber(
    current
      ? input.privateState.linqRecipientPhone
      : input.privateState.pendingLinqRecipientPhone,
  );
  if (!target) {
    throwHostedLinqRouteAuthorityMismatch("route_projection_chat_missing");
  }
  if (!targetLookupKey) {
    throwHostedLinqRouteAuthorityMismatch("route_projection_chat_lookup_key_missing");
  }
  if (!createHostedLinqChatLookupKeyReadCandidates(target).includes(targetLookupKey)) {
    throwHostedLinqRouteAuthorityMismatch("route_projection_chat_lookup_key_mismatch");
  }
  if (linePhoneNumberLookupKey !== null) {
    if (fromPhoneNumber === null) {
      throwHostedLinqRouteAuthorityMismatch("route_projection_sender_phone_missing_or_invalid");
    }
    if (!createHostedPhoneLookupKeyReadCandidates(fromPhoneNumber)
      .includes(linePhoneNumberLookupKey)) {
      throwHostedLinqRouteAuthorityMismatch("route_projection_sender_lookup_key_mismatch");
    }
  }

  const contactKind = normalizeHostedLinqParticipantContactKind(
    current
      ? input.routing.linqParticipantContactKind
      : input.routing.pendingLinqParticipantContactKind,
  );
  const contactLookupKey = normalizeNullable(
    current
      ? input.routing.linqParticipantContactLookupKey
      : input.routing.pendingLinqParticipantContactLookupKey,
  );
  const contact = await resolveHostedMemberDirectLinqParticipant({
    contactKind,
    contactLookupKey,
    memberId: input.memberId,
    pendingParticipantContact: current
      ? null
      : input.privateState.pendingLinqParticipantContact,
    prisma: input.prisma,
  });
  const conversationThreadId = resolveHostedLinqConversationThreadId({
    linqContactLookupKey: contact.lookupKey,
    memberId: input.memberId,
    threadId: target,
  });

  return {
    ...(linePhoneNumberLookupKey ? { linePhoneNumberLookupKey } : {}),
    resolvedRoute: {
      conversationThreadId,
      directRecipientPhoneNumber: contact.phoneNumber,
      fromPhoneNumber,
      target,
      targetKind: "thread",
      threadIsDirect: true,
    },
  };
}

async function resolveHostedMemberDirectLinqParticipant(input: {
  contactKind: "email" | "phone" | null;
  contactLookupKey: string | null;
  memberId: string;
  pendingParticipantContact: string | null;
  prisma: HostedLinqEngagementClient;
}): Promise<{ lookupKey: string | null; phoneNumber: string | null }> {
  if (input.contactKind === "email") {
    return {
      lookupKey: input.contactLookupKey,
      phoneNumber: null,
    };
  }

  if (input.pendingParticipantContact !== null) {
    const phoneNumber = normalizePhoneNumber(input.pendingParticipantContact);
    if (
      input.contactKind !== "phone"
      || !phoneNumber
      || !input.contactLookupKey
      || !createHostedPhoneLookupKeyReadCandidates(phoneNumber)
        .includes(input.contactLookupKey)
    ) {
      throwHostedLinqRouteAuthorityMismatch("pending_recipient_invalid");
    }
    return {
      lookupKey: input.contactLookupKey,
      phoneNumber,
    };
  }

  const identity = await input.prisma.hostedMemberIdentity.findUnique({
    select: {
      memberId: true,
      phoneLookupKey: true,
      phoneNumberEncrypted: true,
    },
    where: { memberId: input.memberId },
  });
  if (!identity) {
    throwHostedLinqRouteAuthorityMismatch("member_identity_missing");
  }
  const phoneNumber = normalizePhoneNumber(
    await readHostedMemberIdentityPhoneNumber(identity, input.prisma),
  );
  const identityLookupKey = normalizeNullable(identity.phoneLookupKey);
  const expectedLookupKey = input.contactLookupKey ?? identityLookupKey;
  const phoneLookupKeys = createHostedPhoneLookupKeyReadCandidates(phoneNumber);
  if (
    (input.contactKind !== null && input.contactKind !== "phone")
    || !phoneNumber
    || !expectedLookupKey
    || !identityLookupKey
    || !phoneLookupKeys.includes(identityLookupKey)
    || !phoneLookupKeys.includes(expectedLookupKey)
  ) {
    throwHostedLinqRouteAuthorityMismatch("member_recipient_invalid");
  }
  return {
    lookupKey: expectedLookupKey,
    phoneNumber,
  };
}

function resolveHostedLinqConversationThreadId(input: {
  linqContactLookupKey: string | null | undefined;
  memberId: string;
  threadId: string;
}): string | null {
  const linqContactLookupKey = normalizeNullable(input.linqContactLookupKey);
  const memberId = normalizeNullable(input.memberId);
  const threadId = normalizeNullable(input.threadId);
  if (!linqContactLookupKey || !memberId || !threadId) {
    return null;
  }

  const messaging = resolveHostedMemberMessagingState({
    identity: null,
    routing: { linqChatId: threadId },
  });
  const route = resolveHostedMemberAssistantNotificationRoute({
    linqChatId: threadId,
    linqContactLookupKey,
    memberId,
    messaging,
  });
  return route?.channel === "linq"
    && route.delivery.kind === "thread"
    && route.delivery.target === threadId
    ? route.threadId
    : null;
}

function canResolveHostedLinqHomeRouteOverride(input: {
  chatId?: string | null;
  homeRouteFallbackAllowed?: boolean | null;
  replyToMessageId?: string | null;
  targetKind?: string | null;
}): boolean {
  const targetKind = normalizeNullable(input.targetKind);
  return (
    input.homeRouteFallbackAllowed === true
    && normalizeNullable(input.chatId) !== null
    && normalizeNullable(input.replyToMessageId) === null
    && (targetKind === null || targetKind === "explicit" || targetKind === "thread")
  );
}

async function throwHostedLinqRouteMismatchOrGroupRouteChanged(input: {
  alias?: HostedLinqGroupMoveEgressAlias | null;
  authorityCheckOnly: boolean;
  memberId: string;
  prisma: HostedLinqEngagementClient;
  reason: HostedLinqRouteAuthorityMismatchReason;
  target?: string | null;
}): Promise<never> {
  if (input.authorityCheckOnly) {
    const container = await input.prisma.hostedThreadContainer.findUnique({
      select: { memberId: true },
      where: { memberId: input.memberId },
    });
    if (container) {
      await throwHostedLinqGroupContainerMismatch({
        alias: input.alias,
        memberId: input.memberId,
        prisma: input.prisma,
        reason: input.reason,
        target: input.target,
      });
    }
  }
  throwHostedLinqRouteAuthorityMismatch(input.reason);
}

async function throwHostedLinqGroupContainerMismatch(input: {
  alias?: HostedLinqGroupMoveEgressAlias | null;
  memberId: string;
  prisma: HostedLinqEngagementClient;
  reason: HostedLinqRouteAuthorityMismatchReason;
  target?: string | null;
}): Promise<never> {
  const liveRoutes = await input.prisma.hostedThreadRoute.findMany({
    select: { channel: true, containerMemberId: true },
    take: 1,
    where: { channel: "linq", containerMemberId: input.memberId },
  });
  const hasLiveLinqRoute = liveRoutes.some(
    (row) => row.channel === "linq" && row.containerMemberId === input.memberId,
  );
  if (!hasLiveLinqRoute) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_GROUP_ROUTE_ORPHANED",
      httpStatus: 403,
      message: "Hosted Linq group container no longer owns an active Linq route.",
      retryable: false,
      linqRouteAuthorityMismatchReason: input.reason,
    });
  }
  const target = normalizeNullable(input.target);
  const movedFromTarget = Boolean(input.alias) || (target !== null && (
    await input.prisma.hostedLinqGroupLineMove.findMany({
      select: { id: true },
      take: 1,
      where: {
        containerMemberId: input.memberId,
        fromThreadIdentityLookupKey: {
          in: createHostedExternalThreadIdentityLookupKeyReadCandidates({
            channel: "linq",
            threadId: target,
          }),
        },
        status: { in: ["adopted", "left"] },
      },
    })
  ).length > 0);
  if (movedFromTarget) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_GROUP_ROUTE_CHANGED",
      httpStatus: 409,
      message: "Hosted Linq group route changed during authorization; retry with the current route.",
      retryable: true,
    });
  }
  throwHostedLinqRouteAuthorityMismatch(input.reason);
}

function throwHostedLinqRouteAuthorityMismatch(reason: HostedLinqRouteAuthorityMismatchReason): never {
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
    httpStatus: 403,
    message: "Linq egress target does not match the runtime user's Linq route.",
    retryable: false,
    linqRouteAuthorityMismatchReason: reason,
  });
}

async function assertHostedLinqSignupWelcomeParticipantEgressAuthority(input: {
  directRecipientPhoneNumber?: string | null;
  fromPhoneNumber?: string | null;
  idempotencyKey?: string | null;
  memberId: string;
  prisma: HostedLinqEngagementClient;
  target: string | null;
  targetKind?: string | null;
}): Promise<HostedLinqRuntimeEgressAssertionResult> {
  if (!isHostedLinqSignupWelcomeFirstContact(input)) {
    throwHostedLinqParticipantEgressAuthorityMismatch();
  }

  const targetKind = normalizeNullable(input.targetKind);
  const recipientPhone = normalizePhoneNumber(
    targetKind === "participant"
      ? input.target ?? input.directRecipientPhoneNumber ?? null
      : null,
  );
  const fromPhoneNumber = normalizePhoneNumber(input.fromPhoneNumber);
  if (targetKind !== "participant" || !recipientPhone || !fromPhoneNumber) {
    throwHostedLinqParticipantEgressAuthorityMismatch();
  }

  const recipientPhoneLookupKeys = createHostedPhoneLookupKeyReadCandidates(recipientPhone);
  const fromPhoneLookupKeys = createHostedPhoneLookupKeyReadCandidates(fromPhoneNumber);
  if (recipientPhoneLookupKeys.length === 0 || fromPhoneLookupKeys.length === 0) {
    throwHostedLinqParticipantEgressAuthorityMismatch();
  }

  const [identity, routing] = await Promise.all([
    input.prisma.hostedMemberIdentity.findUnique({
      where: { memberId: input.memberId },
      select: { phoneLookupKey: true },
    }),
    input.prisma.hostedMemberRouting.findUnique({
      where: { memberId: input.memberId },
      select: { linqRecipientPhoneLookupKey: true },
    }),
  ]);

  if (
    !identity?.phoneLookupKey
    || !recipientPhoneLookupKeys.includes(identity.phoneLookupKey)
    || !routing?.linqRecipientPhoneLookupKey
    || !fromPhoneLookupKeys.includes(routing.linqRecipientPhoneLookupKey)
  ) {
    throwHostedLinqParticipantEgressAuthorityMismatch();
  }

  return {
    linePhoneNumberLookupKey: routing.linqRecipientPhoneLookupKey,
    resolvedRoute: {
      conversationThreadId: null,
      directRecipientPhoneNumber: recipientPhone,
      fromPhoneNumber,
      target: recipientPhone,
      targetKind: "participant",
      threadIsDirect: true,
    },
  };
}

function throwHostedLinqParticipantEgressAuthorityMismatch(): never {
  throw hostedOnboardingError({
    code: "HOSTED_LINQ_PARTICIPANT_AUTHORITY_MISMATCH",
    httpStatus: 403,
    message: "Linq participant egress requires an exact approved first-contact authority.",
    retryable: false,
  });
}

function isHostedLinqSignupWelcomeFirstContact(input: {
  idempotencyKey?: string | null;
  memberId: string;
}): boolean {
  return isHostedMemberSignupWelcomeDeliveryIdentity(input.idempotencyKey, input.memberId);
}

function normalizeNullable(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}
