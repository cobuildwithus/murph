import { ContractValidationError } from "@murphai/contracts/validation-error";
import { leaveHostedLinqGroupTx, prepareHostedLinqGroupLeave, assertHostedLinqGroupNotLeft, type HostedLinqGroupRosterRejection } from "../hosted-routing/linq-group-leave";
import { applyHostedLinqGroupMoveIngressTx, type PreparedHostedLinqGroupMoveIngress } from "../hosted-routing/linq-group-line-move-ingress";
import { replaceHostedLinqGroupLineMoveRouteTx } from "../hosted-routing/thread-container-service";
import { associateGameChatInviteTx, type prepareGameChatInvite } from "../game/chat-membership";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  type HostedExecutionLinqConversationMessage,
  type HostedExecutionLinqConversationMessagePart,
  buildHostedExecutionLinqConversationMessageWake,
  isHostedLinqConversationMessageWake,
  readHostedLinqConversationMessageContact,
} from "@murphai/hosted-execution";
import { getHostedCryptoDomainForLane } from "@murphai/runtime-state";
import {
  createHostedMailboxAssistantInputId,
  readHostedConversationAssistantIdentifierSecret,
} from "@murphai/hosted-execution/assistant-identifiers";

import { issueHostedInviteTx } from "./invite-service";
import {
  isHostedMemberSuspended,
} from "./entitlement";
import {
  activeHostedMemberAccessWhere,
  readActiveHostedMemberAccess,
  readHostedRuntimeAiAccessDecision,
  readHostedRuntimeAiMemberForMailboxEventTx,
} from "./member-access";
import {
  hostedOnboardingError,
  isHostedOnboardingError,
  isHostedStripeEffectPendingError,
  HOSTED_STRIPE_EFFECT_PENDING_VISIBLE_REASON,
} from "./errors";
import {
  acceptHostedFamilyInviteFromPhoneTx,
  buildHostedFamilyDraftCheckoutConflictReplyText,
  buildHostedFamilyInviteAcceptedReplyText,
  HOSTED_FAMILY_DRAFT_CHECKOUT_ACTIVE_ERROR_CODE,
  type HostedFamilyPhoneInvitePreparation,
  type PreparedHostedFamilyOwnerNotification,
  resolveHostedFamilyInviteTokenForInbound,
} from "./family-plan";
import {
  ensureHostedMemberForPendingLinqParticipantContactTx,
  ensureHostedMemberForPhoneResolutionTx,
} from "./member-identity-service";
import {
  hostedMemberIdentityRecordsEqual,
  lockHostedMemberIdentityStateTx,
  lookupHostedMemberIdentityByLinqEmailHandle,
  lookupHostedMemberIdentityByPhoneNumber,
  readHostedMemberIdentityRecord,
  type HostedMemberIdentityRecord,
  type HostedMemberIdentityState,
} from "./hosted-member-identity-store";
import {
  lookupHostedMemberByVerifiedEmailAddress,
  type HostedMemberCoreState,
} from "./hosted-member-store";
import {
  acquireHostedMemberHomeLinqRouteLockTx,
  demoteHostedMemberLinqGroupChatBindingsTx,
  lookupHostedMemberCoreByPendingLinqParticipantContact,
  readHostedMemberHomeLinqRouteAuthorityTx,
  lookupHostedMemberRoutingByHomeLinqChatId,
  hostedMemberRoutingRecordsEqual,
  readHostedLinqDirectRoutingTx,
  readHostedMemberRoutingControlRootKeyIds,
  readHostedMemberRoutingState,
  type HostedMemberRoutingRecord,
  type HostedMemberRoutingStateSnapshot,
  upsertHostedMemberHomeLinqBindingTx,
  upsertHostedMemberHomeLinqRecipientPhoneTx,
} from "./hosted-member-routing-store";
import {
  sanitizeHostedOnboardingStructuredLogDetails,
  toHostedOnboardingLogIdSuffix,
  type HostedOnboardingStructuredLogDetails,
  type HostedOnboardingStructuredLogValue,
} from "./logging";
import {
  HOSTED_LINQ_DAILY_TEXT_LIMIT,
  HOSTED_LINQ_GROUP_DAILY_TEXT_LIMIT,
  incrementHostedLinqInboundDailyState,
  incrementHostedLinqOutboundDailyState,
  readHostedLinqDailyState,
} from "./linq-daily-state";
import {
  type HostedLinqMessageEditedEvent,
  type HostedLinqMessageReceivedEvent,
  type HostedLinqWebhookEvent,
  shouldIgnoreHostedLinqForLocalInboundGuard,
} from "./linq";
import {
  type HostedLinqChatRosterObservation,
} from "./linq-client";
import {
  appendHostedMailboxEnvelopeWithPreparedCryptoTx,
  appendHostedMailboxEnvelopeWithSourceMessageTx,
  prewarmHostedMailboxSourceConversationPreparation,
  readHostedMailboxItemByDedupeKey,
  readHostedMailboxSourceConversationPreparation,
  readHostedMailboxSourceConversationEntriesTx,
  type HostedMailboxSourceConversationPreparation,
} from "../hosted-mailbox/store";
import {
  renewHostedThreadContainerParticipantAccessTx,
  observeHostedThreadContainerRosterParticipantTx,
} from "../hosted-groups/thread-container-participant-access";
import {
  bindHostedMemberHomeLinqChat,
  bindHostedMemberPendingLinqChat,
  bindHostedMemberPendingLinqChatAndTrackInbound,
  buildActiveMemberDirectPlan,
  buildConversationHomeRedirectResponse,
  buildFallbackSignupLinkResponse,
  buildFamilyInviteAcceptedResponse,
  buildFamilyInviteDraftRecoveryResponse,
  buildGroupLineRecoveryResponse,
  buildGroupSetupRequiredResponse,
  buildIgnoredLinqWebhookPlan,
  buildQuotaReplyResponse,
  buildSignupLinkResponse,
  buildInactiveMemberAccessNoticeResponse,
  HOSTED_LINQ_INACTIVE_MEMBER_NOTICE_REASON,
  isHostedLinqDeliverableFirstContact,
  isHostedLinqIMessageService,
  resolveHostedLinqFirstContactContentDisposition,
  resolveHostedOnboardingLinqMessageContext,
} from "./webhook-provider-linq-shared";
import {
  type HostedLinqHomeLineRouteBindingAuthority,
  type HostedLinqHomeLineRouteBindingResult,
  readHostedLinqHomeLineAuthority,
  resolveHostedMemberLinqHomeLineRouteBindingTx,
  resolveHostedMemberLinqHomeLineRouteBindingWithLockedMemberTx,
  reserveHostedLinqHomeLineFromPoolTx,
  startOfUtcDay,
} from "./linq-home-routing";
import {
  claimHostedLinqProactiveConversationCapacityTx,
  readHostedLinqIncomingLineState,
} from "./linq-line-store";
import {
  readUnchangedHostedLinqHomeRoute,
  readUnchangedHostedMemberHomeLinqBinding,
} from "./hosted-member-routing-linq";
import {
  resolveHostedLinqSignupWelcomeDailyLimit,
} from "./linq-routing-policy";
import {
  createHostedEmailLookupKey,
  createHostedLinqChatLookupKeyReadCandidates,
  createHostedLinqMessageLookupKey,
  createHostedLinqMessageLookupKeyReadCandidates,
  createHostedPhoneLookupKey,
  createHostedPhoneLookupKeyReadCandidates,
} from "./contact-privacy";
import { normalizePhoneNumber } from "./phone";
import { normalizeNullableString } from "../primitives";
import {
  refreshHostedThreadContainerDeliveryRouteTx,
  type PreparedHostedThreadContainerCreation,
  type PreparedHostedThreadContainerDeliveryRoute,
} from "../hosted-routing/thread-container-service";
import {
  ensureHostedPreparedLinqThreadContainerRouteTx,
} from "../hosted-groups/prepared-thread-container";
import {
  hasHostedPreparedPendingGroupSetupPotentialCandidate,
  hasHostedPreparedPendingGroupSetupRecoveryInFlight,
  prepareHostedPendingGroupSetupForParticipants,
  readHostedPendingGroupSetupCandidatesForParticipantsTx,
  type HostedPendingGroupSetupClaimReason,
  type HostedPreparedPendingGroupSetupPackage,
} from "../hosted-groups/pending-group-setup";
import type {
  HostedLinqFirstContactAdmissionDecision,
  HostedLinqFirstContactAdmissionRequest,
} from "./linq-first-contact-admission";
import {
  isHostedLinqInstantStartCandidate,
  isHostedLinqInstantStartEligible,
} from "./linq-instant-start";
import {
  releaseStaleHostedLinqInstantFirstTurnAndCheckConflictTx,
} from "./linq-delivery-store";
import type { HostedWebhookWakeHandoff } from "./webhook-service-types";
import {
  readHostedGroupJoinOutreachReplyContextTx,
} from "../hosted-groups/group-join-outreach-store";
import {
  consumeHostedLinqThreadRouteParticipantAdditionPendingTx,
  consumeHostedLinqThreadRoutePendingContextTx,
  readHostedThreadRouteByThreadIdentity,
  requiresHostedThreadDeliveryRouteRefresh,
  type HostedLinqThreadRouteEgressAuthority,
  type HostedThreadRouteSnapshot,
} from "../hosted-routing/thread-route-store";
export type {
  HostedOnboardingLinqDirectPlan,
  HostedOnboardingLinqWebhookResponse,
} from "./webhook-provider-linq-types";
import type {
  HostedOnboardingLinqDirectPlan,
} from "./webhook-provider-linq-types";
import {
  createHostedLinqParticipantContact,
  createHostedLinqParticipantContactLookupKeyReadCandidates,
  type HostedLinqParticipantContact,
  type HostedLinqParticipantIdentity,
} from "./linq-participant-contact";
import {
  observeHostedUsageReferralInboundTx,
} from "../hosted-growth/usage-referral";
import {
  lockHostedMemberRow,
  type HostedOnboardingReadClient,
} from "./shared";
import {
  HostedDomainRootPreparationMismatchError,
  hasActiveHostedCryptoDomainRootsForUserTx,
  revalidatePreparedHostedDomainRootForWebTx,
  type PreparedHostedCryptoDomainRootCandidates,
  type PreparedHostedDomainRootForWeb,
} from "../hosted-crypto/domain-root-store";
import {
  getHostedDomainRootUnwrapCache,
} from "../hosted-crypto/domain-root-unwrap-cache";
import { requireHostedMailboxLane } from "../hosted-mailbox/projection";
import {
  acquireHostedLinqChatOwnershipLockTx,
  type HostedLinqChatOwnershipLock,
} from "../hosted-routing/linq-chat-ownership-lock";
import { getHostedOnboardingEnvironment } from "./runtime";

const HOSTED_LINQ_MESSAGE_MAX_PARTS = 32;
const HOSTED_LINQ_CONVERSATION_WAKE_INLINE_TARGET_BYTES = 128 * 1024;
const HOSTED_LINQ_TEXT_PART_MAX_CHARS = 20_000;
const HOSTED_LINQ_COMPACT_TEXT_BUDGET_CHARS = 20_000;
const HOSTED_LINQ_FIRST_CONTACT_ADMISSION_TEXT_MAX_CHARS = 2_000;
const HOSTED_LINQ_ATTACHMENT_ID_MAX_CHARS = 256;
const HOSTED_LINQ_ATTACHMENT_FILE_NAME_MAX_CHARS = 160;
const HOSTED_LINQ_ATTACHMENT_MIME_TYPE_MAX_CHARS = 120;
const HOSTED_LINQ_FIRST_CONTACT_ADMISSION_SERVICES = new Set([
  "imessage",
  "rcs",
  "sms",
]);
const HOSTED_LINQ_STAGING_NOTE_PART_TYPE = "text";

type HostedLinqExistingMemberMatch =
  | "home-linq-chat"
  | "linq-email-handle"
  | "none"
  | "pending-contact"
  | "phone-identity"
  | "verified-email";
type HostedLinqDailyState = Awaited<ReturnType<typeof incrementHostedLinqInboundDailyState>>;
interface VerifiedHostedLinqInboundParticipant {
  contact: HostedLinqParticipantContact;
  memberId: string;
}

/**
 * Resolves only a speculative KMS prewarm target. It deliberately reads blind
 * indexes and member ids rather than projecting encrypted identity/routing
 * fields. The planner repeats every route, identity, activation, and access
 * decision inside its transaction; this result never grants authority.
 */
export async function resolveHostedLinqMailboxPayloadRootPrewarmMemberId(input: {
  event: HostedLinqWebhookEvent;
  prisma: HostedOnboardingReadClient;
  threadRoute: Pick<HostedThreadRouteSnapshot, "containerMemberId"> | null;
}): Promise<string | null> {
  if (input.event.event_type !== "message.received") {
    return null;
  }

  const context = resolveHostedOnboardingLinqMessageContext(input.event);
  const { summary } = context;
  if (summary.isFromMe) {
    return null;
  }

  if (input.threadRoute) {
    return await isHostedLinqMailboxRootPrewarmEligible({
      memberId: input.threadRoute.containerMemberId,
      prisma: input.prisma,
    })
      ? input.threadRoute.containerMemberId
      : null;
  }

  const memberId = await resolveHostedLinqDirectPreparationMemberId({
    event: input.event,
    prisma: input.prisma,
  });

  return memberId && await isHostedLinqMailboxRootPrewarmEligible({
    memberId,
    prisma: input.prisma,
  })
    ? memberId
    : null;
}

/**
 * Resolves the existing member whose direct routing/control package must be
 * prepared. Unlike the mailbox-root prewarm target, this intentionally keeps
 * stable inactive members: Family, group-reply, instant-start, signup, and
 * home-route policy can still read or write their private routing state.
 */
export async function resolveHostedLinqDirectPreparationMemberId(input: {
  event: HostedLinqWebhookEvent;
  prisma: HostedOnboardingReadClient;
}): Promise<string | null> {
  if (input.event.event_type !== "message.received") {
    return null;
  }
  const context = resolveHostedOnboardingLinqMessageContext(input.event);
  const { messageEvent, participantContact, summary } = context;

  if (
    summary.isFromMe
    || isHostedLinqGroupChat(messageEvent)
    || messageEvent.data.message.parts.length === 0
    || !participantContact
    || shouldIgnoreHostedLinqForLocalInboundGuard({
      isFromMe: summary.isFromMe,
      participantContact,
    })
  ) {
    return null;
  }

  const [identityCandidate, homeChatCandidate] = await Promise.all([
    lookupHostedLinqIdentityCoreCandidate({ audience: "direct", contact: participantContact, prisma: input.prisma }),
    lookupHostedLinqHomeChatCoreCandidate({ chatId: summary.chatId, prisma: input.prisma }),
  ]);
  const identityMemberId = identityCandidate?.memberId ?? null;
  const homeChatMemberId = homeChatCandidate?.memberId ?? null;
  const pendingContactCore = identityMemberId || homeChatMemberId
    ? null
    : await lookupHostedMemberCoreByPendingLinqParticipantContact({
        contact: participantContact,
        prisma: input.prisma,
      });
  const candidate = identityCandidate
    ?? homeChatCandidate
    ?? (pendingContactCore
      ? { core: pendingContactCore, memberId: pendingContactCore.id }
      : null);
  const memberId = candidate?.memberId ?? null;

  // Match the transaction's fail-closed home-chat owner check. Identity wins
  // ordinary precedence, but it cannot retarget a chat already owned by a
  // different member.
  if (
    memberId
    && homeChatMemberId
    && homeChatMemberId !== memberId
  ) {
    return null;
  }

  if (candidate?.core.suspendedAt) {
    return null;
  }

  return memberId;
}

// Container preparation needs a usable roster: an unreadable one retries,
// and one above the setup cap is never admitted.
function hasHostedLinqGroupAdmissionRoster(input: {
  pendingGroupRosterRejection?: HostedLinqGroupRosterRejection;
  pendingGroupRosterUnavailable?: boolean;
}): boolean {
  return input.pendingGroupRosterRejection === undefined
    && input.pendingGroupRosterUnavailable !== true;
}

/**
 * Prepares the request-local pending-setup authority package before BEGIN and
 * independently decides whether this attempt also needs new-container crypto.
 * The planner repeats every authority predicate under its transaction.
 */
export async function prepareHostedLinqThreadContainerAdmission(input: {
  event: HostedLinqWebhookEvent;
  participantMemberIds: readonly string[];
  pendingGroupRosterRejection?: HostedLinqGroupRosterRejection;
  pendingGroupRosterUnavailable?: boolean;
  prisma: PrismaClient;
}): Promise<{
  preparedPendingGroupSetup?: HostedPreparedPendingGroupSetupPackage;
  shouldPrepareThreadContainer: boolean;
}> {
  if (
    input.event.event_type !== "message.received"
    || !hasHostedLinqGroupAdmissionRoster(input)
  ) {
    return { shouldPrepareThreadContainer: false };
  }
  const context = resolveHostedOnboardingLinqMessageContext(input.event);
  const { messageEvent, participantContact, summary } = context;
  if (
    !isHostedLinqGroupChat(messageEvent)
    || summary.isFromMe
    || !participantContact
    || messageEvent.data.message.parts.length === 0
    || shouldIgnoreHostedLinqForLocalInboundGuard({
      isFromMe: summary.isFromMe,
      participantContact,
    })
  ) {
    return { shouldPrepareThreadContainer: false };
  }

  const recipientPhone = normalizePhoneNumber(context.recipientPhoneNumber);
  const recipientPhoneLookupKeys = createHostedPhoneLookupKeyReadCandidates(
    recipientPhone,
  );
  if (!recipientPhone || recipientPhoneLookupKeys.length === 0) {
    return { shouldPrepareThreadContainer: false };
  }
  const lineState = await readHostedLinqIncomingLineState({
    phoneNumberLookupKeys: recipientPhoneLookupKeys,
    prisma: input.prisma,
  });
  if (!("phoneNumberLookupKey" in lineState)) {
    return { shouldPrepareThreadContainer: false };
  }
  if (lineState.kind === "hard_blocked") {
    return { shouldPrepareThreadContainer: false };
  }

  const senderCandidate = await lookupHostedLinqIdentityCoreCandidate({
    audience: "group",
    contact: participantContact,
    prisma: input.prisma,
  });
  const pendingSenderLookup = senderCandidate || !recipientPhone
    ? null
    : await lookupHostedMemberCoreByPendingLinqParticipantContact({
        contact: participantContact,
        linqChatId: summary.chatId,
        prisma: input.prisma,
        recipientPhone,
      });
  const candidateSender = senderCandidate ?? (pendingSenderLookup
    ? {
        core: pendingSenderLookup,
        memberId: pendingSenderLookup.id,
      }
    : null);
  if (candidateSender?.core.suspendedAt) {
    return { shouldPrepareThreadContainer: false };
  }
  const candidateSenderAccess = candidateSender
    ? await readHostedRuntimeAiAccessDecision({
        sponsorshipOnly: true,
        memberId: candidateSender.memberId,
        prisma: input.prisma,
      })
    : null;
  if (
    candidateSenderAccess?.allowed === false
    && candidateSenderAccess.reason === "health_data_consent_withdrawn"
  ) {
    return { shouldPrepareThreadContainer: false };
  }
  const activeSenderMemberId = candidateSenderAccess?.allowed
    ? candidateSender?.memberId ?? null
    : null;
  if (lineState.kind === "at_risk") {
    if (
      !activeSenderMemberId
      || !isHostedLinqIMessageService(messageEvent.data.service)
    ) {
      return { shouldPrepareThreadContainer: false };
    }
    const senderAuthority = readHostedLinqHomeLineAuthority(
      await readHostedMemberRoutingState({
        memberId: activeSenderMemberId,
        prisma: input.prisma,
        retainFailureInScopedCache: true,
      }),
    );
    if (
      senderAuthority.kind === "none"
      || normalizePhoneNumber(senderAuthority.recipientPhone) !== recipientPhone
    ) {
      return { shouldPrepareThreadContainer: false };
    }
    const preparedPendingGroupSetup =
      await prepareHostedPendingGroupSetupForParticipants({
        incomingRecipientPhoneLookupKeys: recipientPhoneLookupKeys,
        occurredAt: new Date(context.occurredAt),
        participantMemberIds: [activeSenderMemberId],
        prisma: input.prisma,
        recoveredRecipientPhoneLookupKey: lineState.phoneNumberLookupKey,
        senderMemberId: activeSenderMemberId,
        threadId: summary.chatId,
      });
    return {
      preparedPendingGroupSetup,
      shouldPrepareThreadContainer: true,
    };
  }

  const firstContactContentDisposition =
    resolveHostedLinqFirstContactContentDisposition({
      event: messageEvent,
      participantContact,
    });
  if (
    !activeSenderMemberId
    && (
      (
        candidateSender
          ? firstContactContentDisposition === "blocked"
          : firstContactContentDisposition !== "allow"
      )
      || input.participantMemberIds.length === 0
    )
  ) {
    return { shouldPrepareThreadContainer: false };
  }
  const participantMemberIds = activeSenderMemberId
    ? [...new Set([...input.participantMemberIds, activeSenderMemberId])]
    : input.participantMemberIds;
  const preparedPendingGroupSetup =
    await prepareHostedPendingGroupSetupForParticipants({
      incomingRecipientPhoneLookupKeys: recipientPhoneLookupKeys,
      occurredAt: new Date(context.occurredAt),
      participantMemberIds,
      prisma: input.prisma,
      recoveredRecipientPhoneLookupKey: lineState.phoneNumberLookupKey,
      senderMemberId: activeSenderMemberId,
      threadId: summary.chatId,
    });
  if (hasHostedPreparedPendingGroupSetupRecoveryInFlight(
    preparedPendingGroupSetup,
  )) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_GROUP_LINE_RECOVERY_IN_FLIGHT",
      httpStatus: 503,
      message:
        "The group line recovery message is still recovering. Retry this webhook after the current delivery attempt completes.",
      retryable: true,
    });
  }
  return {
    preparedPendingGroupSetup,
    shouldPrepareThreadContainer: Boolean(
      activeSenderMemberId
      || preparedPendingGroupSetup.selected
      || (
        preparedPendingGroupSetup.preparationFailure !== undefined
        && hasHostedPreparedPendingGroupSetupPotentialCandidate(
          preparedPendingGroupSetup,
        )
      ),
    ),
  };
}

export async function shouldPrepareHostedLinqThreadContainerCrypto(input: {
  event: HostedLinqWebhookEvent;
  participantMemberIds: readonly string[];
  pendingGroupRosterRejection?: HostedLinqGroupRosterRejection;
  pendingGroupRosterUnavailable?: boolean;
  prisma: PrismaClient;
}): Promise<boolean> {
  return (await prepareHostedLinqThreadContainerAdmission(input))
    .shouldPrepareThreadContainer;
}

type HostedLinqMemberCoreCandidate = {
  core: HostedMemberCoreState;
  memberId: string;
};

type HostedLinqIdentityCoreCandidate = HostedLinqMemberCoreCandidate & {
  identityMatch: "linq-email-handle" | "phone-identity" | "verified-email";
};

async function lookupHostedLinqIdentityCoreCandidate(input: {
  audience: "direct" | "group";
  contact: HostedLinqParticipantContact;
  prisma: HostedOnboardingReadClient;
}): Promise<HostedLinqIdentityCoreCandidate | null> {
  if (input.contact.kind === "phone") {
    const lookup = await lookupHostedMemberIdentityCoreByPhoneNumberForLinqWebhook({
      phoneNumber: input.contact.value,
      prisma: input.prisma,
    });
    return lookup
      ? {
          core: lookup.core,
          identityMatch: "phone-identity",
          memberId: lookup.core.id,
        }
      : null;
  }

  const handleLookup = input.audience === "direct"
    ? await lookupHostedMemberIdentityByLinqEmailHandle({
        emailAddress: input.contact.value,
        prisma: input.prisma,
        projection: "core",
      })
    : null;
  const verifiedEmailLookup = await lookupHostedMemberByVerifiedEmailAddress({
    address: input.contact.value,
    prisma: input.prisma,
    projection: "core",
  });
  if (
    handleLookup
    && verifiedEmailLookup
    && handleLookup.core.id !== verifiedEmailLookup.core.id
  ) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_EMAIL_HANDLE_IDENTITY_CONFLICT",
      httpStatus: 409,
      message:
        "This iMessage email handle conflicts with an existing Murph account. Contact support so we can resolve it safely.",
    });
  }
  const lookup = handleLookup ?? verifiedEmailLookup;
  return lookup
    ? {
        core: lookup.core,
        identityMatch: handleLookup ? "linq-email-handle" : "verified-email",
        memberId: lookup.core.id,
      }
    : null;
}

async function lookupHostedLinqHomeChatCoreCandidate(input: {
  chatId: string;
  prisma: HostedOnboardingReadClient;
}): Promise<HostedLinqMemberCoreCandidate | null> {
  const lookup = await lookupHostedMemberRoutingByHomeLinqChatId({
    linqChatId: input.chatId,
    prisma: input.prisma,
    projection: "core",
  });
  return lookup ? { core: lookup.core, memberId: lookup.core.id } : null;
}

async function lookupHostedMemberIdentityCoreByPhoneNumberForLinqWebhook(input: {
  phoneNumber: string;
  prisma: HostedOnboardingReadClient;
}) {
  try {
    return await lookupHostedMemberIdentityByPhoneNumber({
      ...input,
      projection: "core",
    });
  } catch (error) {
    if (isLocalHostedDomainRootAuthorityMismatch(error)) {
      return null;
    }
    throw error;
  }
}

function hostedLinqDirectMailboxPreparationRequired(
  reason:
    | "control-root"
    | "home-chat-owner"
    | "ingress-root"
    | "member"
    | "routing"
    | "thread-route",
) {
  return hostedOnboardingError({
    code: "HOSTED_THREAD_ROUTE_PREPARATION_REQUIRED",
    details: {
      preparationTarget: "direct_linq_mailbox",
      reason,
    },
    httpStatus: 503,
    message: "Hosted Linq direct mailbox preparation is stale.",
    retryable: true,
  });
}

interface PreparedHostedLinqDirectMailboxPayloadRoot {
  identityRecord: HostedMemberIdentityRecord | null;
  identityState: HostedMemberIdentityState | null;
  memberId: string;
  preparedControlRoot: PreparedHostedDomainRootForWeb | null;
  unchangedHomeRoute?: ReturnType<typeof readUnchangedHostedLinqHomeRoute>;
  preparedCryptoDomainRoots: PreparedHostedCryptoDomainRootCandidates;
  preparedFamilyInvite: HostedFamilyPhoneInvitePreparation | null;
  preparedFamilyOwnerNotification: PreparedHostedFamilyOwnerNotification | null;
  preparedIngressRoot: PreparedHostedDomainRootForWeb | null;
  routingRecord: HostedMemberRoutingRecord | null;
  routingState: HostedMemberRoutingStateSnapshot | null;
}

async function lockPreparedHostedLinqDirectMemberTx(input: {
  prepared: PreparedHostedLinqDirectMailboxPayloadRoot;
  prisma: Prisma.TransactionClient;
}): Promise<PreparedHostedLinqDirectMailboxPayloadRoot> {
  const memberId = input.prepared.memberId;
  const preparedControlRoot = input.prepared.preparedControlRoot;
  if (preparedControlRoot && (
    preparedControlRoot.domain !== "control"
    || preparedControlRoot.userId !== memberId
  )) {
    throw hostedLinqDirectMailboxPreparationRequired("control-root");
  }
  if (!preparedControlRoot && !input.prepared.unchangedHomeRoute) {
    throw hostedLinqDirectMailboxPreparationRequired("control-root");
  }
  // Member before root, like activation and every other owner, so this waits
  // for short runtime callbacks instead of bouncing the delivery to Linq.
  const lockedRows = await input.prisma.$queryRaw<Array<{ id: string }>>`
    select "id"
    from "hosted_member"
    where "id" = ${memberId}
    for no key update
  `;
  if (lockedRows.length !== 1) {
    throw hostedLinqDirectMailboxPreparationRequired("member");
  }
  try {
    if (preparedControlRoot) await revalidatePreparedHostedDomainRootForWebTx({
      prepared: preparedControlRoot,
      tx: input.prisma,
    });
  } catch (error) {
    if (error instanceof HostedDomainRootPreparationMismatchError) {
      throw hostedLinqDirectMailboxPreparationRequired("control-root");
    }
    throw error;
  }
  await lockHostedMemberIdentityStateTx({
    memberId,
    prisma: input.prisma,
  });
  // Family writes consume the prepared private identity snapshot. Direct
  // admission does not: it re-reads identity/home ownership below, under these
  // locks, and fences a different member without loading unused private fields.
  if (input.prepared.preparedFamilyInvite) {
    const identityRecord = await readHostedMemberIdentityRecord({
      memberId,
      prisma: input.prisma,
    });
    if (!hostedMemberIdentityRecordsEqual(
      identityRecord,
      input.prepared.identityRecord,
    )) {
      throw hostedLinqDirectMailboxPreparationRequired("member");
    }
  }
  return input.prepared;
}

async function revalidatePreparedHostedLinqDirectRoutingTx(input: {
  memberId: string;
  prepared: PreparedHostedLinqDirectMailboxPayloadRoot | null;
  liveRouting: Awaited<ReturnType<typeof readHostedLinqDirectRoutingTx>>;
}): Promise<PreparedHostedLinqDirectMailboxPayloadRoot> {
  if (!input.prepared || input.prepared.memberId !== input.memberId) {
    throw hostedLinqDirectMailboxPreparationRequired("member");
  }

  const routingRecord = input.liveRouting.routingRecord;
  if (!hostedMemberRoutingRecordsEqual(
    routingRecord,
    input.prepared.routingRecord,
  )) {
    throw hostedLinqDirectMailboxPreparationRequired("routing");
  }
  if (input.prepared.unchangedHomeRoute) return input.prepared;
  const existingControlRootKeyIds = readHostedMemberRoutingControlRootKeyIds(
    routingRecord,
  );
  for (const rootKeyId of existingControlRootKeyIds) {
    await assertPreparedHostedLinqRootCached({
      cacheRootKey: rootKeyId,
      expectedRootKeyId: rootKeyId,
      lane: "hosted-member-private-field",
      memberId: input.memberId,
      reason: "routing",
    });
  }

  return input.prepared;
}

async function revalidatePreparedHostedLinqDirectIngressRootTx(input: {
  memberId: string;
  prepared: PreparedHostedLinqDirectMailboxPayloadRoot;
  prisma: Prisma.TransactionClient;
}): Promise<void> {
  const preparedIngressRoot = requirePreparedHostedLinqDirectIngressRoot(input);
  try {
    await revalidatePreparedHostedDomainRootForWebTx({
      prepared: preparedIngressRoot,
      tx: input.prisma,
    });
  } catch (error) {
    if (error instanceof HostedDomainRootPreparationMismatchError) {
      throw hostedLinqDirectMailboxPreparationRequired("ingress-root");
    }
    throw error;
  }
}

function requirePreparedHostedLinqDirectIngressRoot(input: {
  memberId: string;
  prepared: PreparedHostedLinqDirectMailboxPayloadRoot;
}) {
  const preparedIngressRoot = input.prepared.preparedIngressRoot;
  if (
    !preparedIngressRoot
    || preparedIngressRoot.domain !== "ingress"
    || preparedIngressRoot.userId !== input.memberId
  ) {
    throw hostedLinqDirectMailboxPreparationRequired("ingress-root");
  }
  return preparedIngressRoot;
}

async function appendHostedLinqDirectMailboxEnvelopeTx(input: {
  linqChatLock: HostedLinqChatOwnershipLock;
  envelope: ReturnType<typeof buildHostedLinqConversationWakeForMailbox>;
  prepared: PreparedHostedLinqDirectMailboxPayloadRoot | null;
  sourceMessageLookupKey: string;
  tx: Prisma.TransactionClient;
}) {
  if (!input.prepared) {
    return appendHostedMailboxEnvelopeWithSourceMessageTx(input);
  }
  const prepared = requirePreparedHostedLinqDirectIngressRoot({
    memberId: input.envelope.userId,
    prepared: input.prepared,
  });
  try {
    // Mailbox append owns the root lock; Linq owns its preparation retry code.
    return await appendHostedMailboxEnvelopeWithPreparedCryptoTx({
      ...input,
      prepared,
    });
  } catch (error) {
    if (error instanceof HostedDomainRootPreparationMismatchError) {
      throw hostedLinqDirectMailboxPreparationRequired("ingress-root");
    }
    throw error;
  }
}

async function assertPreparedHostedLinqRootCached(input: {
  cacheRootKey: string;
  expectedRootKeyId: string;
  lane: "hosted-member-private-field" | "mailbox-payload";
  memberId: string;
  reason: "control-root" | "ingress-root" | "routing";
}): Promise<void> {
  const domain = getHostedCryptoDomainForLane(input.lane);
  const pendingRoot = getHostedDomainRootUnwrapCache()?.get(
    `${input.memberId}|${domain}|${input.cacheRootKey}`,
  );
  if (!pendingRoot) {
    throw hostedLinqDirectMailboxPreparationRequired(input.reason);
  }
  let root: Awaited<NonNullable<typeof pendingRoot>>;
  try {
    root = await pendingRoot;
  } catch {
    throw hostedLinqDirectMailboxPreparationRequired(input.reason);
  }
  if (
    root.envelope.domain !== domain
    || root.envelope.rootKeyId !== input.expectedRootKeyId
    || root.envelope.userId !== input.memberId
  ) {
    throw hostedLinqDirectMailboxPreparationRequired(input.reason);
  }
}

async function isHostedLinqMailboxRootPrewarmEligible(input: {
  memberId: string;
  prisma: HostedOnboardingReadClient;
}): Promise<boolean> {
  return await readActiveHostedMemberAccess(input)
    && await hasActiveHostedCryptoDomainRootsForUserTx({
      tx: input.prisma,
      userId: input.memberId,
    });
}

const HOSTED_LINQ_MESSAGE_EDIT_RETRY_WINDOW_MS = 25 * 60_000;
export const HOSTED_LINQ_MESSAGE_EDIT_MAX_SOURCE_ROWS = 6;

export type HostedLinqMessageEditPreparation =
  HostedMailboxSourceConversationPreparation | null;

export async function readHostedLinqMessageEditPreparation(input: {
  event: HostedLinqMessageEditedEvent;
  preparedAt?: Date;
  prisma: HostedOnboardingReadClient;
}): Promise<HostedLinqMessageEditPreparation> {
  if (input.event.data.direction === "outbound") {
    return null;
  }
  return readHostedMailboxSourceConversationPreparation({
    prisma: input.prisma,
    sourceMessageLookupKeys:
      createHostedLinqMessageLookupKeyReadCandidates(input.event.data.id),
    ...(input.preparedAt === undefined ? {} : { preparedAt: input.preparedAt }),
  });
}

export async function prewarmHostedLinqMessageEditPreparation(input: {
  preparation: HostedLinqMessageEditPreparation;
  prisma: HostedOnboardingReadClient;
}): Promise<void> {
  if (!input.preparation) {
    return;
  }
  await prewarmHostedMailboxSourceConversationPreparation({
    preparation: input.preparation,
    prisma: input.prisma,
  });
}

export async function planHostedLinqMessageEditedWebhook(input: {
  event: HostedLinqMessageEditedEvent;
  now?: Date;
  preparation: HostedLinqMessageEditPreparation;
  prisma: Prisma.TransactionClient;
}): Promise<HostedOnboardingLinqDirectPlan> {
  const event = input.event;
  if (event.data.direction === "outbound") {
    return buildIgnoredHostedLinqMessageEditPlan("outbound-message-edit");
  }

  await acquireHostedLinqChatOwnershipLockTx({
    chatId: event.data.chat.id,
    tx: input.prisma,
  });

  await assertHostedLinqGroupNotLeft({ chatId: event.data.chat.id, prisma: input.prisma });
  const sourceMessageLookupKey = requireHostedLinqSourceMessageLookupKey(
    event.data.id,
  );
  const sourceMessageLookupKeyReadCandidates =
    createHostedLinqMessageLookupKeyReadCandidates(event.data.id);
  if (!input.preparation) {
    throw new TypeError("Inbound Linq message edit preparation is required.");
  }
  const sourceEntries = await readHostedMailboxSourceConversationEntriesTx({
    preparation: input.preparation,
    sourceMessageLookupKeys: sourceMessageLookupKeyReadCandidates,
    tx: input.prisma,
  });
  if (sourceEntries.length > HOSTED_LINQ_MESSAGE_EDIT_MAX_SOURCE_ROWS) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-lineage-ambiguous");
  }
  if (sourceEntries.length === 0) {
    const now = input.now ?? new Date();
    const eventAgeMs = Math.max(0, now.getTime() - Date.parse(event.created_at));
    if (eventAgeMs <= HOSTED_LINQ_MESSAGE_EDIT_RETRY_WINDOW_MS) {
      throw hostedOnboardingError({
        code: "LINQ_MESSAGE_EDIT_SOURCE_PENDING",
        httpStatus: 503,
        message: "The original Linq message has not reached the mailbox yet.",
        retryable: true,
      });
    }
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-source-missing");
  }

  const sourceUserIds = new Set(sourceEntries.map((entry) => entry.userId));
  if (sourceUserIds.size !== 1) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-source-ambiguous");
  }
  const sourceUserId = sourceEntries[0]?.userId;
  if (!sourceUserId) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-source-missing");
  }

  const linqEntries = sourceEntries.filter((entry) =>
    entry.wake && isHostedLinqConversationMessageWake(entry.wake)
  );
  const originalEntries = linqEntries.filter((entry) =>
    entry.wake
    && isHostedLinqConversationMessageWake(entry.wake)
    && entry.wake.message.linqMessage.messageId === event.data.id
    && entry.wake.message.linqMessage.editedTextPartIndex === undefined
  );
  if (originalEntries.length !== 1) {
    return buildIgnoredHostedLinqMessageEditPlan(
      sourceEntries.some((entry) => !entry.contentAvailable)
        ? "message-edit-source-retired"
        : "message-edit-source-invalid",
    );
  }
  const originalWake = originalEntries[0]?.wake;
  if (!originalWake || !isHostedLinqConversationMessageWake(originalWake)) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-source-invalid");
  }
  const correctionWake = buildHostedLinqMessageEditedWake({
    event,
    originalWake,
  });
  const replayEntry = linqEntries.find((entry) =>
    entry.wake?.eventId === event.event_id
  );
  if (replayEntry) {
    const replayMatches = replayEntry.wake
      && isHostedLinqConversationMessageWake(replayEntry.wake)
      && hasSameHostedLinqMessageEdit(replayEntry.wake, correctionWake);
    return {
      desiredSideEffects: [],
      response: {
        duplicate: true,
        ignored: true,
        ok: true,
        reason: replayMatches
          ? "duplicate-message-edit"
          : "message-edit-event-conflict",
      },
      wakeHandoffs: [{
        conversationIsGroup: correctionWake.message.linqMessage.threadIsDirect === false,
        groupSenderMemberId: correctionWake.message.senderMemberId,
        eventId: event.event_id,
        linqChatId: event.data.chat.id,
        mailboxItemId: replayEntry.itemId,
        source: "linq",
        userId: sourceUserId,
      }],
    };
  }
  if (sourceEntries.length >= HOSTED_LINQ_MESSAGE_EDIT_MAX_SOURCE_ROWS) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-limit-reached");
  }

  const participantContact = createHostedLinqParticipantContact({
    kind: "phone",
    value: event.data.sender_handle.handle,
  }) ?? createHostedLinqParticipantContact({
    kind: "email",
    value: event.data.sender_handle.handle,
  });
  if (!participantContact) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-sender-invalid");
  }
  const sourceContact = readHostedLinqConversationMessageContact(
    originalWake.message,
  );
  const participantLookupKeyCandidates =
    createHostedLinqParticipantContactLookupKeyReadCandidates({
      kind: participantContact.kind,
      value: participantContact.value,
    });
  if (
    sourceContact.kind !== participantContact.kind
    || !participantLookupKeyCandidates.includes(sourceContact.lookupKey)
    || originalWake.message.linqMessage.chatId !== event.data.chat.id
    || originalWake.message.linqMessage.isFromMe
  ) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-authority-mismatch");
  }

  const originalIsDirect =
    originalWake.message.linqMessage.threadIsDirect !== false;
  if (originalIsDirect) {
    await lockHostedMemberRow(input.prisma, sourceUserId);
    const linqChatLookupKeyCandidates =
      createHostedLinqChatLookupKeyReadCandidates(event.data.chat.id);
    const [routingAuthority, accessDecision] = await Promise.all([
      readHostedMemberHomeLinqRouteAuthorityTx({
        memberId: sourceUserId,
        tx: input.prisma,
      }),
      readHostedRuntimeAiAccessDecision({
        memberId: sourceUserId,
        now: input.now ?? new Date(),
        prisma: input.prisma,
      }),
    ]);
    if (
      !accessDecision.allowed
      || !routingAuthority
      || !routingAuthority.linqChatLookupKey
      || !linqChatLookupKeyCandidates.includes(
        routingAuthority.linqChatLookupKey,
      )
      || routingAuthority.participantContact?.kind !== participantContact.kind
      || !participantLookupKeyCandidates.includes(
        routingAuthority.participantContact.lookupKey,
      )
    ) {
      return buildIgnoredHostedLinqMessageEditPlan(
        "message-edit-direct-route-inactive",
      );
    }
  } else {
    const authorityNow = input.now ?? new Date();
    const senderMemberId = originalWake.message.senderMemberId
      ?? (
        await resolveHostedThreadContainerInboundParticipantTx({
          participantContact,
          prisma: input.prisma,
        })
      )?.memberId
      ?? null;
    if (senderMemberId) {
      await lockHostedMemberRow(input.prisma, senderMemberId);
    }
    const [route, participant, containerAccess, senderAccess] =
      await Promise.all([
        readHostedThreadRouteByThreadIdentity({
          channel: "linq",
          prisma: input.prisma,
          threadId: event.data.chat.id,
        }),
        senderMemberId
          ? input.prisma.hostedThreadContainerParticipant.findUnique({
              select: {
                handleLookupKey: true,
                removedAt: true,
              },
              where: {
                containerMemberId_participantMemberId: {
                  containerMemberId: sourceUserId,
                  participantMemberId: senderMemberId,
                },
              },
            })
          : null,
        readHostedRuntimeAiAccessDecision({
          memberId: sourceUserId,
          now: authorityNow,
          prisma: input.prisma,
        }),
        senderMemberId
          ? readHostedRuntimeAiAccessDecision({
              memberId: senderMemberId,
              now: authorityNow,
              prisma: input.prisma,
            })
          : null,
      ]);
    if (
      route?.containerMemberId !== sourceUserId
      || !containerAccess.allowed
      || (
        senderAccess !== null
        && !senderAccess.allowed
        && senderAccess.reason === "health_data_consent_withdrawn"
      )
      || (
        participant !== null
        && (
          participant.removedAt !== null
          || !participantLookupKeyCandidates.includes(participant.handleLookupKey)
        )
      )
    ) {
      return buildIgnoredHostedLinqMessageEditPlan(
        "message-edit-group-route-inactive",
      );
    }
  }

  const editedAtMs = Date.parse(event.data.edited_at);
  const latestSamePartEditAtMs = linqEntries.reduce((latest, entry) => {
    const wake = entry.wake;
    if (
      !wake
      || !isHostedLinqConversationMessageWake(wake)
      || wake.message.linqMessage.editedTextPartIndex !== event.data.part.index
    ) {
      return latest;
    }
    return Math.max(latest, Date.parse(wake.occurredAt));
  }, Date.parse(originalWake.occurredAt));
  if (latestSamePartEditAtMs >= editedAtMs) {
    return buildIgnoredHostedLinqMessageEditPlan(
      latestSamePartEditAtMs === editedAtMs
        ? "message-edit-revision-ambiguous"
        : "message-edit-revision-stale",
    );
  }

  const mailboxAppend = await appendHostedMailboxEnvelopeWithSourceMessageTx({
    envelope: correctionWake,
    sourceMessageLookupKey,
    tx: input.prisma,
  });
  if (mailboxAppend.dedupeConflict) {
    return buildIgnoredHostedLinqMessageEditPlan("message-edit-event-conflict");
  }

  return {
    desiredSideEffects: [],
    response: {
      ...(mailboxAppend.duplicate ? { duplicate: true } : {}),
      ignored: false,
      ok: true,
      reason: mailboxAppend.duplicate
        ? "duplicate-message-edit"
        : "wake-appended-message-edit",
    },
    wakeHandoffs: [{
      conversationIsGroup: correctionWake.message.linqMessage.threadIsDirect === false,
      groupSenderMemberId: correctionWake.message.senderMemberId,
      eventId: event.event_id,
      linqChatId: event.data.chat.id,
      mailboxItemId: mailboxAppend.item.id,
      source: "linq",
      userId: sourceUserId,
      wakeMailboxCheckpoint: {
        lane: mailboxAppend.item.lane,
        laneSeq: mailboxAppend.item.laneSeq,
      },
    }],
  };
}

function buildIgnoredHostedLinqMessageEditPlan(
  reason: string,
): HostedOnboardingLinqDirectPlan {
  return {
    desiredSideEffects: [],
    response: {
      ignored: true,
      ok: true,
      reason,
    },
  };
}

function buildHostedLinqMessageEditedWake(input: {
  event: HostedLinqMessageEditedEvent;
  originalWake: ReturnType<typeof buildHostedExecutionLinqConversationMessageWake>;
}): ReturnType<typeof buildHostedExecutionLinqConversationMessageWake> {
  const originalMessage = input.originalWake.message;
  if (originalMessage.channel !== "linq") {
    throw new TypeError("Hosted Linq message edit source must be a Linq wake.");
  }
  const originalContact = readHostedLinqConversationMessageContact(
    originalMessage,
  );
  const originalLinqMessage = originalMessage.linqMessage;
  return buildHostedExecutionLinqConversationMessageWake({
    ...(originalMessage.accountLookupKey === undefined
      ? {}
      : { accountLookupKey: originalMessage.accountLookupKey }),
    contactKind: originalContact.kind,
    contactLookupKey: originalContact.lookupKey,
    eventId: input.event.event_id,
    linqMessage: {
      chatId: originalLinqMessage.chatId,
      editedSourceInputId: createHostedMailboxAssistantInputId({
        dedupeKey: input.originalWake.eventId,
        eventId: input.originalWake.eventId,
        lane: "conversation",
        secret: readHostedConversationAssistantIdentifierSecret(
          input.originalWake,
        ),
        userId: input.originalWake.userId,
      }),
      editedTextPartIndex: input.event.data.part.index,
      from: originalLinqMessage.from,
      isFromMe: false,
      messageId: originalLinqMessage.messageId,
      parts: [{
        type: "text",
        value: input.event.data.part.text,
      }],
      reactionEligible: false,
      ...(originalLinqMessage.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: originalLinqMessage.replyToMessageId }),
      ...(originalLinqMessage.replyToPartIndex === undefined
        ? {}
        : { replyToPartIndex: originalLinqMessage.replyToPartIndex }),
      ...(originalLinqMessage.service === undefined
        ? {}
        : { service: originalLinqMessage.service }),
      ...(originalLinqMessage.threadIsDirect === undefined
        ? {}
        : { threadIsDirect: originalLinqMessage.threadIsDirect }),
    },
    occurredAt: input.event.data.edited_at,
    ...(originalMessage.phoneLookupKey === undefined
      ? {}
      : { phoneLookupKey: originalMessage.phoneLookupKey }),
    ...(originalMessage.routeAuthority === undefined
      ? {}
      : { routeAuthority: originalMessage.routeAuthority }),
    ...(originalMessage.senderMemberId === undefined
      ? {}
      : { senderMemberId: originalMessage.senderMemberId }),
    userId: input.originalWake.userId,
  });
}

function hasSameHostedLinqMessageEdit(
  existingWake: ReturnType<typeof buildHostedExecutionLinqConversationMessageWake>,
  requestedWake: ReturnType<typeof buildHostedExecutionLinqConversationMessageWake>,
): boolean {
  const existing = existingWake.message.linqMessage;
  const requested = requestedWake.message.linqMessage;
  return existingWake.eventId === requestedWake.eventId
    && existingWake.userId === requestedWake.userId
    && existingWake.occurredAt === requestedWake.occurredAt
    && existing.chatId === requested.chatId
    && existing.messageId === requested.messageId
    && existing.editedSourceInputId === requested.editedSourceInputId
    && existing.editedTextPartIndex === requested.editedTextPartIndex
    && existing.parts.length === 1
    && requested.parts.length === 1
    && existing.parts[0]?.type === "text"
    && requested.parts[0]?.type === "text"
    && existing.parts[0].value === requested.parts[0].value;
}

type HostedOnboardingLinqWebhookPlannerInput = {
  preparedGroupLineMove?: PreparedHostedLinqGroupMoveIngress;
  preparedGameInvite?: Awaited<ReturnType<typeof prepareGameChatInvite>>;
  inactiveRoster?: HostedLinqChatRosterObservation | null;
  affirmativeReaction?: boolean;
  event: HostedLinqWebhookEvent;
  firstContactAdmissionDecision?: HostedLinqFirstContactAdmissionDecision | null;
  initialGroupDisplayName?: string | null;
  instantStartAllowed?: boolean;
  pendingGroupParticipantMemberIds?: readonly string[] | null;
  pendingGroupRosterRejection?: HostedLinqGroupRosterRejection;
  pendingGroupRosterUnavailable?: boolean;
  preparedPendingGroupSetup?: HostedPreparedPendingGroupSetupPackage;
  directMailboxPreparationFailure?: unknown;
  preparedDirectMailboxPayloadRoot?: PreparedHostedLinqDirectMailboxPayloadRoot | null;
  preparedThreadContainerCreation?: PreparedHostedThreadContainerCreation;
  preparedThreadDeliveryRoute?: PreparedHostedThreadContainerDeliveryRoute;
  prisma: Prisma.TransactionClient;
  requireFirstContactAdmission?: boolean;
  requiredPendingGroupSetupCandidateId?: string | null;
};

async function lockHostedLinqMessageChatOwnershipTx(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  prisma: Prisma.TransactionClient;
}) {
  const { messageEvent, participantContact, summary } = input.context;
  const lockParticipant =
    !isHostedLinqGroupChat(messageEvent)
    && messageEvent.data.message.parts.length > 0
    && participantContact
    && !shouldIgnoreHostedLinqForLocalInboundGuard({
      isFromMe: summary.isFromMe,
      participantContact,
    });
  // Preserve participant -> chat -> member, including while signup holds the
  // participant lock. The route read below gets its own post-lock snapshot.
  return acquireHostedLinqChatOwnershipLockTx({
    chatId: summary.chatId,
    ...(lockParticipant ? { participantContact } : {}),
    tx: input.prisma,
  });
}

async function applyLinqGroupMoveForMessageTx(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  route: HostedThreadRouteSnapshot | null;
  prepared?: PreparedHostedLinqGroupMoveIngress;
  prisma: Prisma.TransactionClient;
}) {
  const { messageEvent, summary, participantContact, recipientPhoneNumber } = input.context;
  if (!input.route && !isHostedLinqGroupChat(messageEvent)) return "continue";
  return applyHostedLinqGroupMoveIngressTx({
    service: messageEvent.data.service,
    threadId: summary.chatId, recipientPhone: recipientPhoneNumber, sender: participantContact?.value ?? null,
    isFromMe: summary.isFromMe, prepared: input.prepared, prisma: input.prisma,
  });
}

export async function planHostedOnboardingLinqWebhook(
  input: HostedOnboardingLinqWebhookPlannerInput,
): Promise<HostedOnboardingLinqDirectPlan> {
  if (input.event.event_type !== "message.received") {
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildIgnoredLinqWebhookPlan(input.event.event_type),
      {
        eventIdSuffix: toHostedOnboardingLogIdSuffix(input.event.event_id),
        existingMemberMatch: "none",
        reason: input.event.event_type,
        routeStage: "ignored-event-type",
      },
    );
  }

  const context = resolveHostedOnboardingLinqMessageContext(input.event);
  const {
    messageEvent,
    occurredAt,
    participantContact,
    participantPhoneNumber,
    recipientPhoneNumber,
    summary,
  } = context;

  if (input.preparedGroupLineMove?.adoption) {
    await replaceHostedLinqGroupLineMoveRouteTx({ prepared: input.preparedGroupLineMove.adoption, prisma: input.prisma });
    return { ...buildIgnoredLinqWebhookPlan("group-line-move"), postCommitGroupLineMoveId: input.preparedGroupLineMove.adoption.move.id,
      retryAfterGroupLineMoveAdoption: input.preparedGroupLineMove.retryAfterAdoption };
  }

  const linqChatLock = await lockHostedLinqMessageChatOwnershipTx({ context, prisma: input.prisma });
  await assertHostedLinqMessageChatNotLeftTx({ messageEvent, prisma: input.prisma });

  const directMailboxPreparationProvided = Object.prototype.hasOwnProperty.call(
    input,
    "preparedDirectMailboxPayloadRoot",
  );
  const directMailboxPreparationFailureProvided =
    Object.prototype.hasOwnProperty.call(
      input,
      "directMailboxPreparationFailure",
    );

  const accountLookupKey = createHostedPhoneLookupKey(recipientPhoneNumber);
  const threadRouteAccountLookupKeys = createHostedPhoneLookupKeyReadCandidates(
    recipientPhoneNumber,
  );
  const explicitThreadRoute = await readHostedThreadRouteByThreadIdentity({
    channel: "linq",
    prisma: input.prisma,
    threadId: summary.chatId,
  });
  const moveAction = await applyLinqGroupMoveForMessageTx({
    context, route: explicitThreadRoute, prepared: input.preparedGroupLineMove, prisma: input.prisma,
  });
  if (moveAction === "consume") return buildIgnoredLinqWebhookPlan("group-line-move");
  if (explicitThreadRoute) {
    if (directMailboxPreparationFailureProvided) {
      throw input.directMailboxPreparationFailure;
    }
    return planHostedLinqExistingThreadRouteWebhook({
      preparedGameInvite: input.preparedGameInvite,
      inactiveRoster: input.inactiveRoster,
      ...(input.affirmativeReaction ? { affirmativeReaction: true } : {}),
      accountLookupKey,
      accountLookupKeys: threadRouteAccountLookupKeys,
      context,
      event: input.event,
      preparedDeliveryRoute: input.preparedThreadDeliveryRoute,
      prisma: input.prisma,
      route: explicitThreadRoute,
    });
  }

  if (isHostedLinqGroupChat(messageEvent)) {
    return planHostedLinqUnboundGroupChatWebhook({
      preparedGameInvite: input.preparedGameInvite,
      inactiveRoster: input.inactiveRoster,
      ...(input.affirmativeReaction ? { affirmativeReaction: true } : {}),
      context,
      event: input.event,
      firstContactAdmissionDecision: input.firstContactAdmissionDecision,
      initialGroupDisplayName: input.initialGroupDisplayName,
      participantMemberIds: input.pendingGroupParticipantMemberIds ?? [],
      preparedPendingGroupSetup: input.preparedPendingGroupSetup,
      preparedThreadContainerCreation: input.preparedThreadContainerCreation,
      preparedThreadDeliveryRoute: input.preparedThreadDeliveryRoute,
      rosterRejection: input.pendingGroupRosterRejection,
      rosterUnavailable: input.pendingGroupRosterUnavailable ?? false,
      prisma: input.prisma,
      requireFirstContactAdmission: input.requireFirstContactAdmission,
      requiredPendingGroupSetupCandidateId:
        input.requiredPendingGroupSetupCandidateId,
      threadRouteAccountLookupKeys,
    });
  }

  if (messageEvent.data.message.parts.length === 0) {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberMatch: "none",
      reason: "empty-message-parts",
      routeStage: "ignored-empty-message-parts",
    });
  }

  if (!participantContact) {
    const reason = summary.isFromMe ? "own-message" : "invalid-contact";
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberMatch: "none",
      reason,
      routeStage: "ignored-missing-contact",
    });
  }

  if (shouldIgnoreHostedLinqForLocalInboundGuard({
    isFromMe: summary.isFromMe,
    participantContact,
  })) {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberMatch: "none",
      reason: "local-inbound-not-allowlisted",
      routeStage: "ignored-local-inbound-guard",
    });
  }

  const preparedMember = input.preparedDirectMailboxPayloadRoot;
  const preparedDirectMailboxControlAuthority = preparedMember
    ? await lockPreparedHostedLinqDirectMemberTx({ prepared: preparedMember, prisma: input.prisma })
    : null;
  let preparedDirectRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null = null;

  const existingMemberLookup = await lookupHostedLinqIdentityCoreCandidate({
    audience: "direct",
    contact: participantContact,
    prisma: input.prisma,
  });
  const liveDirectRouting = await readHostedLinqDirectRoutingTx({
    chatId: summary.chatId,
    lockedMember: preparedDirectMailboxControlAuthority,
    prisma: input.prisma,
  });
  const incomingHomeLinqChatOwnerLookup = liveDirectRouting.home;
  const existingHomeLinqChatLookup = existingMemberLookup
    ? null
    : incomingHomeLinqChatOwnerLookup;
  const existingPendingLinqContactLookup = existingMemberLookup || existingHomeLinqChatLookup
    ? null
    : await lookupHostedMemberCoreByPendingLinqParticipantContact({
        contact: participantContact,
        prisma: input.prisma,
      });
  const existingMember =
    existingMemberLookup?.core
    ?? existingHomeLinqChatLookup?.core
    ?? existingPendingLinqContactLookup
    ?? null;
  if (preparedDirectMailboxControlAuthority
    && preparedDirectMailboxControlAuthority.memberId !== existingMember?.id) {
    throw hostedLinqDirectMailboxPreparationRequired("member");
  }
  const existingMemberMatch = resolveHostedLinqExistingMemberMatch({
    existingHomeLinqChatLookupPresent: Boolean(existingHomeLinqChatLookup),
    existingMemberLookup,
    existingPendingLinqContactLookupPresent: Boolean(existingPendingLinqContactLookup),
  });
  const memberRouteBindingAuthority = resolveHostedLinqHomeLineRouteBindingAuthority({
    existingMemberMatch,
    participantContact,
  });

  // Durable authority: a chat that is already another member's home chat must
  // never be rebound through a participant identity/pending-contact match.
  if (
    existingMember
    && incomingHomeLinqChatOwnerLookup
    && incomingHomeLinqChatOwnerLookup.memberId !== existingMember.id
  ) {
    if (directMailboxPreparationFailureProvided) {
      throw input.directMailboxPreparationFailure;
    }
    // A null preflight target agrees with this terminal policy outcome: this
    // branch cannot append or rewrite private routing, so it needs no mailbox
    // cryptography. A concrete prepared member means authority changed after
    // preflight and still receives the bounded retry.
    if (input.preparedDirectMailboxPayloadRoot) {
      throw hostedLinqDirectMailboxPreparationRequired("home-chat-owner");
    }
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberActive: false,
      existingMemberMatch,
      reason: "home-chat-owner-mismatch",
      routeStage: "ignored-home-chat-owner-mismatch",
    });
  }
  if (!existingMember && directMailboxPreparationFailureProvided) {
    throw input.directMailboxPreparationFailure;
  }
  const existingMemberSuspended = existingMember
    ? isHostedMemberSuspended(existingMember.suspendedAt)
    : false;
  let existingMemberEffectiveActive = false;
  let existingMemberAiAllowed = false;
  let instantStartOwner: HostedLinqInstantStartOwner | null = null;

  if (summary.isFromMe) {
    if (directMailboxPreparationFailureProvided) {
      throw input.directMailboxPreparationFailure;
    }
    if (existingMember) {
      await incrementHostedLinqOutboundDailyState({
        memberId: existingMember.id,
        occurredAt,
        prisma: input.prisma,
      });
    }

    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberMatch,
      reason: "own-message",
      routeStage: "ignored-own-message",
    });
  }

  if (existingMember && existingMemberSuspended) {
    if (directMailboxPreparationFailureProvided) {
      throw input.directMailboxPreparationFailure;
    }
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberActive: false,
      existingMemberMatch,
      reason: "suspended-member",
      routeStage: "ignored-suspended-member",
    });
  }

  if (existingMember) {
    const admission = await admitHostedLinqExistingDirectMemberTx({
      context,
      directMailboxPreparationFailureProvided,
      directMailboxPreparationProvided,
      existingMember,
      existingMemberMatch,
      input,
      preparedDirectMailboxControlAuthority,
      liveDirectRouting,
    });
    if ("response" in admission) {
      return admission;
    }
    existingMemberEffectiveActive = admission.existingMemberActive;
    existingMemberAiAllowed = admission.aiAccessAllowed;
    preparedDirectRoutingAuthority = admission.preparedRoutingAuthority;
  }

  const familyPlan = await planHostedLinqFamilyInviteWebhook({
    context,
    directMailboxPreparationProvided,
    existingMember,
    existingMemberActive: Boolean(existingMemberEffectiveActive),
    existingMemberMatch,
    input,
    memberRouteBindingAuthority,
    participantContact,
    preparedDirectRoutingAuthority,
  });
  if (familyPlan) {
    return familyPlan;
  }

  if (existingMember && !existingMemberEffectiveActive) {
    // The member row is also the home-route owner. Reclassify only after any
    // activation ahead of this request commits, and keep invite or mailbox
    // writes inside that same single-owner boundary.
    await acquireHostedMemberHomeLinqRouteLockTx({
      memberId: existingMember.id,
      prisma: input.prisma,
    });
    existingMemberEffectiveActive = await readActiveHostedMemberAccess({
      memberId: existingMember.id,
      prisma: input.prisma,
    });
    if (!existingMemberEffectiveActive) {
      instantStartOwner = await readHostedLinqInstantStartOwner({
        memberId: existingMember.id,
        now: new Date(),
        prisma: input.prisma,
        ...(preparedDirectRoutingAuthority
          ? { routingState: preparedDirectRoutingAuthority.routingState }
          : {}),
      });
      if (
        instantStartOwner
        && instantStartOwner.eventId !== input.event.event_id
      ) {
        throw hostedOnboardingError({
          code: "HOSTED_LINQ_INSTANT_START_IN_PROGRESS",
          httpStatus: 503,
          message: "Murph is still finishing this instant start. Try again.",
          retryable: true,
        });
      }
    }
  }

  const groupJoinContext = participantPhoneNumber
    ? await readHostedGroupJoinOutreachReplyContextTx({
        linqChatId: summary.chatId,
        participantMemberId: existingMember?.id ?? null,
        participantPhoneNumber,
        recipientPhoneNumber,
        replyToMessageId:
          messageEvent.data.message.reply_to?.message_id ?? null,
        sourceEventId: input.event.event_id,
        tx: input.prisma,
      })
    : null;
  const groupJoinMemberHomeRoute = existingMember && groupJoinContext
    ? preparedDirectRoutingAuthority
      ? preparedDirectRoutingAuthority.routingState
      : await readHostedMemberRoutingState({
          memberId: existingMember.id,
          prisma: input.prisma,
        })
    : null;
  const groupJoinMemberHasHomeRoute = Boolean(
    preparedDirectRoutingAuthority?.unchangedHomeRoute
      || groupJoinMemberHomeRoute?.linqChatId
      || groupJoinMemberHomeRoute?.linqRecipientPhone,
  );

  // An accepted opener is a narrow, reply-gated authority for this exact chat,
  // participant, and group. Honor it before ordinary billing and home-route
  // branches when the member already has a durable home route; route-free
  // recipients retain the existing first-contact binding and recovery path.
  if (
    existingMember
    && groupJoinContext
    && groupJoinMemberHasHomeRoute
  ) {
    // A correlation proves which opener owns a qualifying reply; it never
    // overrides recipient control. Keep that decision inside this one ordered
    // branch so opt-out wins before the group link, which wins before generic
    // billing and home-route handling below.
    if (
      resolveHostedLinqFirstContactContentDisposition({
        event: messageEvent,
        participantContact,
      }) === "blocked"
    ) {
      return buildHostedLinqIgnoredPlan(input.event, context, {
        existingMemberActive: existingMemberEffectiveActive,
        existingMemberMatch,
        reason: "blocked-first-contact-content",
        routeStage: "ignored-group-join-blocked-first-contact-content",
      });
    }
    const dailyState = await incrementHostedLinqInboundDailyState({
      memberId: existingMember.id,
      occurredAt,
      prisma: input.prisma,
    });
    const invite = await issueHostedInviteTx({
      channel: "linq",
      memberId: existingMember.id,
      prisma: input.prisma,
    });
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildSignupLinkResponse({
        chatId: summary.chatId,
        groupJoinCode: groupJoinContext.joinCode,
        groupJoinOutreachId: groupJoinContext.outreachId,
        inviteCode: invite.inviteCode,
        inviteId: invite.id,
        memberId: existingMember.id,
        messageId: summary.messageId,
        occurredAt,
        service: messageEvent.data.service ?? null,
        sourceEventId: input.event.event_id,
        threadIsDirect: resolveHostedLinqThreadIsDirect(messageEvent),
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, context, {
        dailyInboundCount: dailyState.inboundCount,
        existingMemberActive: Boolean(existingMemberEffectiveActive),
        existingMemberMatch,
        reason: "sent-signup-link",
        routeStage: "routed-member-group-join-link",
      }),
    );
  }

  const inactiveMemberAdmission = await planHostedLinqInactiveMemberConversation({
    context,
    existingMember,
    existingMemberAiAllowed,
    existingMemberEffectiveActive: Boolean(existingMemberEffectiveActive),
    existingMemberMatch,
    homeRouteMemberId: incomingHomeLinqChatOwnerLookup?.memberId,
    input,
  });
  if (inactiveMemberAdmission.plan) {
    return inactiveMemberAdmission.plan;
  }
  existingMemberEffectiveActive ||= inactiveMemberAdmission.allowed;

  if (existingMember && existingMemberEffectiveActive) {
    return planHostedLinqActiveMemberDirectWebhook({
      context,
      linqChatLock,
      existingMember,
      existingMemberEffectiveActive,
      existingMemberMatch,
      groupJoinContext,
      input,
      memberRouteBindingAuthority,
      participantContact,
      preparedDirectRoutingAuthority,
      hasForeignPendingOwner: liveDirectRouting.hasForeignPendingOwner,
    });
  }

  return planHostedLinqFirstContactWebhook({
    context,
    existingMember,
    existingMemberActive: Boolean(existingMemberEffectiveActive),
    existingMemberMatch,
    groupJoinContext,
    instantStartOwner,
    memberRouteBindingAuthority,
    participantContact,
    plannerInput: input,
    preparedDirectRoutingAuthority,
  });
}

/** Resolve unfunded direct conversations before binding or queueing them. */
async function planHostedLinqInactiveMemberConversation(admission: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  existingMember: HostedMemberCoreState | null;
  existingMemberAiAllowed: boolean;
  existingMemberEffectiveActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  homeRouteMemberId: string | undefined;
  input: HostedOnboardingLinqWebhookPlannerInput;
}): Promise<{ allowed: boolean; plan: HostedOnboardingLinqDirectPlan | null }> {
  const { context, existingMember, existingMemberMatch, input } = admission;
  const { messageEvent, occurredAt, summary } = context;
  if (!existingMember || admission.existingMemberAiAllowed) {
    return { allowed: false, plan: null };
  }
  const homeRoutePresent = admission.homeRouteMemberId === existingMember.id;
  // Off the home chat, only established product members get a billing answer.
  // Anyone else, including an unfinished signup, stays on the signup flow.
  if (
    !homeRoutePresent
    && (!admission.existingMemberEffectiveActive || !isHostedLinqDirectChatAttested(messageEvent))
  ) {
    return { allowed: false, plan: null };
  }
  const accessDecision = await readHostedRuntimeAiAccessDecision({
    memberId: existingMember.id,
    noticeSeed: input.event.event_id,
    now: new Date(occurredAt),
    prisma: input.prisma,
  });
  if (accessDecision.allowed) {
    // Funding recovered under the route lock; use the active-member path.
    return { allowed: true, plan: null };
  }
  const userNotice = accessDecision.userNotice;
  if (userNotice) {
    return {
      allowed: false,
      plan: logHostedLinqWebhookPlannerDecisionAndReturn(
        buildInactiveMemberAccessNoticeResponse({
          chatId: summary.chatId,
          memberId: existingMember.id,
          message: userNotice.message,
          messageId: summary.messageId,
          noticeCode: userNotice.code,
          occurredAt,
          sourceEventId: input.event.event_id,
        }),
        buildHostedLinqWebhookPlannerDetails(input.event, context, {
          accessReason: accessDecision.reason,
          existingMemberActive: false,
          existingMemberMatch,
          homeRoutePresent,
          noticeCode: userNotice.code,
          reason: HOSTED_LINQ_INACTIVE_MEMBER_NOTICE_REASON[userNotice.code],
          routeStage: "inactive-member-direct-access-notice",
        }),
      ),
    };
  }
  // Established product access must not turn an unfunded conversation into
  // signup or hold its input for a later billing recovery. First-time members
  // without product access retain the existing signup flow.
  return {
    allowed: false,
    plan: admission.existingMemberEffectiveActive
      ? buildHostedLinqIgnoredPlan(input.event, context, {
        existingMemberMatch,
        reason: accessDecision.reason,
        routeStage: "inactive-member-direct-discarded",
      })
      : null,
  };
}

async function admitHostedLinqExistingDirectMemberTx(admission: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  directMailboxPreparationFailureProvided: boolean;
  directMailboxPreparationProvided: boolean;
  existingMember: HostedMemberCoreState;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  input: HostedOnboardingLinqWebhookPlannerInput;
  preparedDirectMailboxControlAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null;
  liveDirectRouting: Awaited<ReturnType<typeof readHostedLinqDirectRoutingTx>>;
}): Promise<
  | HostedOnboardingLinqDirectPlan
  | {
      aiAccessAllowed: boolean;
      existingMemberActive: boolean;
      preparedRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null;
    }
> {
  const {
    context,
    directMailboxPreparationFailureProvided,
    directMailboxPreparationProvided,
    existingMember,
    existingMemberMatch,
    input,
    preparedDirectMailboxControlAuthority,
  } = admission;
  const { messageEvent, occurredAt, summary } = context;
  let preparedDirectRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null = null;
  if (!preparedDirectMailboxControlAuthority) {
    await lockHostedMemberRow(input.prisma, existingMember.id);
  }
  const { existingMailboxItem, memberState } = await readHostedRuntimeAiMemberForMailboxEventTx({
    dedupeKey: input.event.event_id,
    prisma: input.prisma,
    userId: existingMember.id,
  });
  const exactMemberAccess = await readHostedRuntimeAiAccessDecision({
    memberId: existingMember.id,
    memberState,
    noticeSeed: input.event.event_id,
    now: new Date(occurredAt),
    prisma: input.prisma,
  });
  const existingMemberEffectiveActive = exactMemberAccess.allowed || await readActiveHostedMemberAccess({
    memberId: existingMember.id,
    prisma: input.prisma,
  });
  // The committed mailbox row is the canonical classification for this exact
  // member/event pair. Repair its wake before mutable Family, group, quota, or
  // routing state can reinterpret a provider redelivery.
  if (existingMailboxItem) {
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildActiveMemberDirectPlan({
        desiredSideEffects: [],
        postCommitGroupJoinConfirmationMemberIds: [existingMember.id],
        response: {
          duplicate: true,
          ignored: true,
          ok: true,
          reason: "duplicate-webhook-event",
        },
        wakeHandoffs: [{
          conversationIsGroup: resolveHostedLinqThreadIsDirect(messageEvent) === false,
          eventId: input.event.event_id,
          linqChatId: summary.chatId,
          mailboxItemId: existingMailboxItem.id,
          source: "linq",
          userId: existingMember.id,
          wakeMailboxCheckpoint: {
            // The receipt proves the pointer alone. Recheck active access and
            // repair a missing workspace before the signal or direct hint.
            ensureWorkspace: true,
            lane: requireHostedMailboxLane(existingMailboxItem.lane),
            laneSeq: existingMailboxItem.laneSeq.toString(),
          },
        }],
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, context, {
        duplicate: true,
        existingMemberActive: existingMemberEffectiveActive,
        existingMemberMatch,
        reason: "duplicate-webhook-event",
        routeStage: "active-member-duplicate",
      }),
    );
  }
  if (directMailboxPreparationFailureProvided) {
    if (
      !exactMemberAccess.allowed
      && exactMemberAccess.reason !== "health_data_consent_withdrawn"
    ) {
      throw input.directMailboxPreparationFailure;
    }
  }
  if (
    !exactMemberAccess.allowed
    && exactMemberAccess.reason === "health_data_consent_withdrawn"
  ) {
    if (
      !isHostedLinqDirectChatAttested(messageEvent)
      || !exactMemberAccess.userNotice
    ) {
      return buildHostedLinqIgnoredPlan(input.event, context, {
        accessReason: exactMemberAccess.reason,
        existingMemberActive: false,
        existingMemberMatch,
        reason: "health-data-consent-withdrawn",
        routeStage: "health-data-consent-withdrawn",
      });
    }
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildInactiveMemberAccessNoticeResponse({
        chatId: summary.chatId,
        memberId: existingMember.id,
        message: exactMemberAccess.userNotice.message,
        messageId: summary.messageId,
        noticeCode: exactMemberAccess.userNotice.code,
        occurredAt,
        sourceEventId: input.event.event_id,
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, context, {
        accessReason: exactMemberAccess.reason,
        existingMemberActive: false,
        existingMemberMatch,
        noticeCode: exactMemberAccess.userNotice.code,
        reason: HOSTED_LINQ_INACTIVE_MEMBER_NOTICE_REASON[
          exactMemberAccess.userNotice.code
        ],
        routeStage: "health-data-consent-withdrawn",
      }),
    );
  }

  if (
    directMailboxPreparationProvided
    && input.preparedDirectMailboxPayloadRoot === null
  ) {
    // Exact duplicate, withdrawn consent, suspension, and stable owner
    // mismatch already terminated above. Any other existing member can still
    // enter Family, group-reply, instant-start, signup, or route policy that
    // reads or writes private routing, even while mailbox access is inactive.
    throw hostedLinqDirectMailboxPreparationRequired("member");
  }

  if (directMailboxPreparationFailureProvided) {
    // Exact duplicate and withdrawn consent are the only outcomes whose
    // authority is complete without private routing. Quota, Family, group,
    // and home-route decisions require the prepared state, so preserve the
    // provider retry instead of partially reclassifying this event.
    throw input.directMailboxPreparationFailure;
  }

  if (directMailboxPreparationProvided) {
    if (!preparedDirectMailboxControlAuthority) {
      throw hostedLinqDirectMailboxPreparationRequired("member");
    }
    if (!existingMemberEffectiveActive) {
      requireHostedLinqPreparedControlRoot(preparedDirectMailboxControlAuthority);
    } else if (
      !preparedDirectMailboxControlAuthority.preparedIngressRoot
      && preparedDirectMailboxControlAuthority.preparedFamilyInvite?.kind
        !== "accepted_replay"
    ) {
      throw hostedLinqDirectMailboxPreparationRequired("ingress-root");
    }
    preparedDirectRoutingAuthority =
      await revalidatePreparedHostedLinqDirectRoutingTx({
        memberId: existingMember.id,
        prepared: preparedDirectMailboxControlAuthority,
        liveRouting: admission.liveDirectRouting,
      });
  }

  return {
    aiAccessAllowed: exactMemberAccess.allowed,
    existingMemberActive: existingMemberEffectiveActive,
    preparedRoutingAuthority: preparedDirectRoutingAuthority,
  };
}

async function planHostedLinqFirstContactWebhook(planner: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  existingMember: HostedMemberCoreState | null;
  existingMemberActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  groupJoinContext: Awaited<ReturnType<typeof readHostedGroupJoinOutreachReplyContextTx>>;
  instantStartOwner: HostedLinqInstantStartOwner | null;
  memberRouteBindingAuthority: HostedLinqHomeLineRouteBindingAuthority | null;
  participantContact: HostedLinqParticipantContact;
  plannerInput: HostedOnboardingLinqWebhookPlannerInput;
  preparedDirectRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null;
}): Promise<HostedOnboardingLinqDirectPlan> {
  const {
    context,
    existingMember,
    existingMemberActive,
    existingMemberMatch,
    groupJoinContext,
    instantStartOwner,
    memberRouteBindingAuthority,
    participantContact,
    plannerInput: input,
    preparedDirectRoutingAuthority,
  } = planner;
  const { messageEvent, occurredAt, recipientPhoneNumber, summary } = context;
  const buildUnassignableHomeLinePlan = (routeStage: string) =>
    buildHostedLinqUnassignableHomeLinePlan({
      context,
      event: input.event,
      existingMemberActive,
      existingMemberMatch,
      routeStage,
    });
  const buildHomeLineCapacityExhaustedPlan = (routeStage: string) =>
    buildHostedLinqHomeLineCapacityExhaustedPlan({
      context,
      event: input.event,
      existingMemberActive,
      existingMemberMatch,
      routeStage,
    });
  const buildRouteBindingBlockedPlan = (
    bindingResult: HostedLinqHomeLineRouteBindingResult,
    routeStages: {
      capacityExhausted: string;
      redirect: string;
      unassignable: string;
      unattestedDirect: string;
      unknownHome: string;
    },
  ): HostedOnboardingLinqDirectPlan | null =>
    buildHostedLinqRouteBindingBlockedPlan({
      bindingResult,
      context,
      event: input.event,
      existingMember,
      existingMemberActive,
      existingMemberMatch,
      routeStages,
    });

  if (!isHostedLinqDeliverableFirstContact({
    event: messageEvent,
    participantContact,
  })) {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberActive,
      existingMemberMatch,
      reason: "undeliverable-first-contact",
      routeStage: "ignored-undeliverable-first-contact",
    });
  }

  const firstContactContentDisposition =
    resolveHostedLinqFirstContactContentDisposition({
      event: messageEvent,
      participantContact,
    });
  if (firstContactContentDisposition === "contentless") {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberActive,
      existingMemberMatch,
      reason: "contentless-first-contact",
      routeStage: "ignored-contentless-first-contact",
    });
  }

  if (firstContactContentDisposition === "blocked") {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberActive,
      existingMemberMatch,
      reason: "blocked-first-contact-content",
      routeStage: "ignored-blocked-first-contact-content",
    });
  }

  const instantStartPhonePrefixes =
    getHostedOnboardingEnvironment().linqInstantStartPhonePrefixes;
  const instantStartCandidate = input.instantStartAllowed === true
    && isHostedLinqInstantStartCandidate({
      event: messageEvent,
      participantContact,
      phonePrefixes: instantStartPhonePrefixes,
      smsEnabled: getHostedOnboardingEnvironment().linqSmsInstantStartEnabled,
    });
  const pendingInstantStartAdmissionEventId =
    existingMember
    && instantStartCandidate
    && instantStartOwner?.eventId === input.event.event_id
    && instantStartOwner.chatId === summary.chatId
    && instantStartOwner.participantKind === participantContact.kind
    && instantStartOwner.participantLookupKey === participantContact.lookupKey
    && instantStartOwner.recipientPhoneNumber
      === normalizePhoneNumber(recipientPhoneNumber)
      ? instantStartOwner.eventId
      : null;

  if (
    existingMember === null
    && (input.requireFirstContactAdmission === true || instantStartCandidate)
    && input.firstContactAdmissionDecision?.kind !== "allow"
  ) {
    return buildFirstContactAdmissionRequiredPlan({
      context,
      event: input.event,
      existingMemberActive: Boolean(existingMemberActive),
      existingMemberMatch,
      participantContact,
    });
  }

  const existingDailyState = existingMember
    ? await readHostedLinqDailyState({
        memberId: existingMember.id,
        occurredAt,
        prisma: input.prisma,
      })
    : null;

  if (existingDailyState?.onboardingLinkSentAt && !groupJoinContext) {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      existingMemberActive,
      existingMemberMatch,
      reason: "signup-link-already-sent",
      routeStage: "first-contact-signup-already-sent",
    });
  }

  if (!recipientPhoneNumber) {
    return buildUnassignableHomeLinePlan("ignored-unassignable-home-line");
  }

  const bindingResult = await resolveIncomingHostedLinqHomeLineRouteBindingTx({
    incomingChatId: summary.chatId,
    incomingDirectAttested: isHostedLinqDirectChatAttested(messageEvent),
    incomingRecipientPhone: recipientPhoneNumber,
    memberAuthority: memberRouteBindingAuthority,
    memberId: existingMember?.id ?? null,
    ...(preparedDirectRoutingAuthority
      ? { preparedRoutingState: preparedDirectRoutingAuthority.routingState }
      : {}),
    prisma: input.prisma,
  });
  const retryableFallbackRecipientPhone =
    await readRetryableUnsentFallbackRecipientPhone({
      bindingResult,
      existingMemberActive: Boolean(existingMemberActive),
      memberId: existingMember?.id ?? null,
      onboardingLinkSentAt: existingDailyState?.onboardingLinkSentAt ?? null,
      prisma: input.prisma,
      ...(preparedDirectRoutingAuthority
        ? { routingState: preparedDirectRoutingAuthority.routingState }
        : {}),
    });
  if (retryableFallbackRecipientPhone) {
    if (!existingMember) {
      return buildUnassignableHomeLinePlan("ignored-unassignable-home-line");
    }

    return planHostedLinqFallbackSignupTx({
      assignedPhone: retryableFallbackRecipientPhone,
      memberId: existingMember.id,
      planner,
      routeStage: "first-contact-fallback-retry",
    });
  }
  const blockedPlan = buildRouteBindingBlockedPlan(bindingResult, {
    capacityExhausted: "ignored-home-line-capacity-exhausted",
    redirect: "first-contact-redirect",
    unassignable: "ignored-unassignable-home-line",
    unattestedDirect: "first-contact-ignored-unattested-direct",
    unknownHome: "first-contact-ignored-home-line",
  });
  if (blockedPlan) {
    return blockedPlan;
  }
  if (bindingResult.kind !== "bind") {
    return buildUnassignableHomeLinePlan("ignored-unassignable-home-line");
  }

  const incomingLinePhone = normalizePhoneNumber(recipientPhoneNumber);
  const assignedPhone = normalizePhoneNumber(bindingResult.recipientPhone);
  const currentEventInstantStartEligible = instantStartCandidate
    && assignedPhone !== null
    && assignedPhone === incomingLinePhone
    && isHostedLinqInstantStartEligible({
      admissionDecision: input.firstContactAdmissionDecision,
      event: messageEvent,
      participantContact,
      phonePrefixes: instantStartPhonePrefixes,
      smsEnabled: getHostedOnboardingEnvironment().linqSmsInstantStartEnabled,
    });
  const contactMemberResolution = existingMember === null
    ? participantContact.kind === "phone"
      ? await ensureHostedMemberForPhoneResolutionTx({
          phoneNumber: participantContact.value,
          ...(currentEventInstantStartEligible
            ? { phoneNumberVerifiedAt: new Date(occurredAt) }
            : {}),
          prisma: input.prisma,
        })
      : await ensureHostedMemberForPendingLinqParticipantContactTx({
          contact: participantContact,
          observedAt: new Date(occurredAt),
          prisma: input.prisma,
        })
    : null;
  const member = existingMember
    ?? contactMemberResolution?.member;
  if (!member) {
    throw new TypeError("Hosted Linq contact resolution did not produce a member.");
  }
  // The earlier identity lookup is not creation authority: a concurrent
  // signup can commit while this transaction waits on the unique participant
  // identity insert.
  // Retry that loser before it can attach this event to the winner's invite.
  if (
    currentEventInstantStartEligible
    && contactMemberResolution?.created === false
  ) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_MEMBER_IDENTITY_CHANGED",
      httpStatus: 503,
      message: "Murph is resolving another message from this contact. Try again.",
      retryable: true,
    });
  }
  const instantStartAdmissionEventId =
    contactMemberResolution?.created === true && currentEventInstantStartEligible
    ? input.event.event_id
    : pendingInstantStartAdmissionEventId;
  const instantStartEligible = instantStartCandidate
    && assignedPhone !== null
    && assignedPhone === incomingLinePhone
    && instantStartAdmissionEventId !== null;

  if (assignedPhone && incomingLinePhone && assignedPhone !== incomingLinePhone) {
    const refreshedRouting = preparedDirectRoutingAuthority
      && preparedDirectRoutingAuthority.memberId === member.id
      ? preparedDirectRoutingAuthority.routingState
      : await readHostedMemberRoutingState({
          memberId: member.id,
          prisma: input.prisma,
        });
    const existingAssignedPhone = normalizePhoneNumber(refreshedRouting?.linqRecipientPhone);
    if (existingAssignedPhone && existingAssignedPhone !== assignedPhone) {
      throw hostedOnboardingError({
        code: "HOSTED_LINQ_HOME_ROUTE_CHANGED",
        httpStatus: 503,
        message: "Hosted Linq home routing changed while the fallback route was resolving.",
        retryable: true,
      });
    }

    const selectedLine = bindingResult.selectedLine;
    if (
      !selectedLine
      || selectedLine.phoneNumber !== assignedPhone
      || !await claimHostedLinqProactiveConversationCapacityTx({
        dayUtc: startOfUtcDay(new Date()),
        limit: resolveHostedLinqSignupWelcomeDailyLimit(selectedLine),
        phoneNumberLookupKey: selectedLine.phoneNumberLookupKey,
        prisma: input.prisma,
      })
    ) {
      return buildHomeLineCapacityExhaustedPlan(
        "ignored-home-line-capacity-exhausted",
      );
    }

    if (!existingAssignedPhone) {
      await upsertHostedMemberHomeLinqRecipientPhoneTx({
        clearPending: true,
        ...(bindingResult.homeLineAssignedAt === null
          ? {}
          : { homeLineAssignedAt: bindingResult.homeLineAssignedAt }),
        memberId: member.id,
        recipientPhone: assignedPhone,
        prisma: input.prisma,
      });
    }

    return planHostedLinqFallbackSignupTx({
      assignedPhone,
      memberId: member.id,
      planner,
      routeStage: "first-contact-signup-link",
    });
  }

  if (instantStartEligible) {
    await bindHostedMemberPendingLinqChat({
      chatId: summary.chatId,
      homeLineAssignedAt: bindingResult.homeLineAssignedAt,
      memberId: member.id,
      occurredAt,
      participantContact,
      prisma: input.prisma,
      recipientPhone: bindingResult.recipientPhone,
    });
    const invite = await issueHostedInviteTx({
      channel: "linq",
      instantStartAdmissionEventId,
      memberId: member.id,
      prisma: input.prisma,
    });

    return logHostedLinqWebhookPlannerDecisionAndReturn(
      {
        ...buildActiveMemberDirectPlan({
          desiredSideEffects: [],
          response: {
            ignored: true,
            ok: true,
            reason: "instant-start-enrollment-required",
          },
        }),
        instantStartEnrollment: {
          admissionEventId: instantStartAdmissionEventId,
          inviteCode: invite.inviteCode,
          memberId: member.id,
        },
      },
      buildHostedLinqWebhookPlannerDetails(input.event, context, {
        chatDirectAttested: true,
        existingMemberActive,
        existingMemberMatch,
        reason: "instant-start-enrollment-required",
        routeDecision: bindingResult.kind,
        routeStage: "first-contact-instant-start-enrollment",
      }),
    );
  }

  const dailyState = await bindHostedMemberPendingLinqChatAndTrackInbound({
    chatId: summary.chatId,
    homeLineAssignedAt: bindingResult.homeLineAssignedAt,
    memberId: member.id,
    occurredAt,
    participantContact,
    prisma: input.prisma,
    recipientPhone: bindingResult.recipientPhone,
  });

  if (dailyState.onboardingLinkSentAt && !groupJoinContext) {
    return buildHostedLinqIgnoredPlan(input.event, context, {
      dailyInboundCount: dailyState.inboundCount,
      existingMemberActive,
      existingMemberMatch,
      reason: "signup-link-already-sent",
      routeStage: "first-contact-signup-already-sent",
    });
  }

  const invite = await issueHostedInviteTx({
    channel: "linq",
    memberId: member.id,
    prisma: input.prisma,
  });

  return logHostedLinqWebhookPlannerDecisionAndReturn(
    buildSignupLinkResponse({
      chatId: summary.chatId,
      groupJoinCode: groupJoinContext?.joinCode,
      groupJoinOutreachId: groupJoinContext?.outreachId,
      inviteCode: invite.inviteCode,
      inviteId: invite.id,
      memberId: member.id,
      messageId: summary.messageId,
      occurredAt,
      service: messageEvent.data.service ?? null,
      sourceEventId: input.event.event_id,
      threadIsDirect: resolveHostedLinqThreadIsDirect(messageEvent),
    }),
    buildHostedLinqWebhookPlannerDetails(input.event, context, {
      chatDirectAttested: isHostedLinqDirectChatAttested(messageEvent),
      dailyInboundCount: dailyState.inboundCount,
      existingMemberActive,
      existingMemberMatch,
      reason: "sent-signup-link",
      routeStage: "first-contact-signup-link",
    }),
  );
}

async function planHostedLinqFallbackSignupTx({
  assignedPhone,
  memberId,
  planner,
  routeStage,
}: {
  assignedPhone: string;
  memberId: string;
  planner: Parameters<typeof planHostedLinqFirstContactWebhook>[0];
  routeStage: "first-contact-fallback-retry" | "first-contact-signup-link";
}): Promise<HostedOnboardingLinqDirectPlan> {
  const {
    context,
    existingMemberActive,
    existingMemberMatch,
    groupJoinContext,
    participantContact,
    plannerInput: input,
  } = planner;
  const { messageEvent, occurredAt } = context;
  const dailyState = await incrementHostedLinqInboundDailyState({
    memberId,
    occurredAt,
    prisma: input.prisma,
  });
  const invite = await issueHostedInviteTx({
    channel: "linq",
    memberId,
    prisma: input.prisma,
  });

  return logHostedLinqWebhookPlannerDecisionAndReturn(
    buildFallbackSignupLinkResponse({
      assignedPhone,
      groupJoinCode: groupJoinContext?.joinCode,
      groupJoinOutreachId: groupJoinContext?.outreachId,
      inviteCode: invite.inviteCode,
      inviteId: invite.id,
      memberId,
      occurredAt,
      participantContact,
      sourceEventId: input.event.event_id,
    }),
    buildHostedLinqWebhookPlannerDetails(input.event, context, {
      chatDirectAttested: isHostedLinqDirectChatAttested(messageEvent),
      dailyInboundCount: dailyState.inboundCount,
      existingMemberActive,
      existingMemberMatch,
      fallbackLine: true,
      reason: "sent-signup-link",
      routeStage,
    }),
  );
}

async function planHostedLinqActiveMemberDirectWebhook(input: {
  linqChatLock: HostedLinqChatOwnershipLock;
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  existingMember: HostedMemberCoreState;
  existingMemberEffectiveActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  groupJoinContext: Awaited<ReturnType<typeof readHostedGroupJoinOutreachReplyContextTx>>;
  input: HostedOnboardingLinqWebhookPlannerInput;
  memberRouteBindingAuthority: HostedLinqHomeLineRouteBindingAuthority | null;
  participantContact: HostedLinqParticipantContact;
  preparedDirectRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null;
  hasForeignPendingOwner: boolean;
}): Promise<HostedOnboardingLinqDirectPlan> {
  const {
    context,
    existingMember,
    existingMemberEffectiveActive,
    existingMemberMatch,
    groupJoinContext,
    memberRouteBindingAuthority,
    participantContact,
    preparedDirectRoutingAuthority,
  } = input;
  const { messageEvent, occurredAt, recipientPhoneNumber, summary } = context;
  const plannerInput = input.input;
  const preparedDirectMailbox = preparedDirectRoutingAuthority;

  const unchangedHomeRoute = preparedDirectMailbox?.unchangedHomeRoute;
  const bindingResult: HostedLinqHomeLineRouteBindingResult = unchangedHomeRoute
    ? {
        kind: "bind",
        recipientPhone: unchangedHomeRoute.recipientPhone,
        homeLineAssignedAt: unchangedHomeRoute.assignedAt,
      }
    : await (preparedDirectMailbox
    ? resolveHostedMemberLinqHomeLineRouteBindingWithLockedMemberTx
    : resolveIncomingHostedLinqHomeLineRouteBindingTx)({
    acceptManagedInboundLine:
      existingMemberMatch === "phone-identity"
      && isHostedLinqIMessageService(messageEvent.data.service),
    incomingChatId: summary.chatId,
    incomingDirectAttested: isHostedLinqDirectChatAttested(messageEvent),
    incomingRecipientPhone: recipientPhoneNumber,
    memberAuthority: memberRouteBindingAuthority,
    memberId: existingMember.id,
    ...(preparedDirectMailbox
      ? { preparedRoutingState: preparedDirectMailbox.routingState }
      : {}),
    prisma: plannerInput.prisma,
  });
  const blockedPlan = buildHostedLinqRouteBindingBlockedPlan({
    bindingResult,
    context,
    event: plannerInput.event,
    existingMember,
    existingMemberActive: existingMemberEffectiveActive,
    existingMemberMatch,
    routeStages: {
      capacityExhausted: "active-member-ignored-home-line-capacity-exhausted",
      redirect: "active-member-redirect",
      unassignable: "active-member-ignored-unassignable-home-line",
      unattestedDirect: "active-member-ignored-unattested-direct",
      unknownHome: "active-member-ignored-home-line",
    },
  });
  if (blockedPlan) {
    return blockedPlan;
  }
  if (bindingResult.kind !== "bind") {
    return buildHostedLinqUnassignableHomeLinePlan({
      context,
      event: plannerInput.event,
      existingMemberActive: existingMemberEffectiveActive,
      existingMemberMatch,
      routeStage: "active-member-ignored-unassignable-home-line",
    });
  }

  const dailyState = await incrementHostedLinqInboundDailyState({
    memberId: existingMember.id,
    occurredAt,
    prisma: plannerInput.prisma,
  });

  // Daily quota suppression intentionally remains ahead of both route binding
  // and mailbox append, so a suppressed message changes neither.
  const admissionPlan = groupJoinContext
    ? null
    : await planHostedLinqDailyQuotaAdmissionDenied({
        context,
        dailyState,
        dailyTextLimit: HOSTED_LINQ_DAILY_TEXT_LIMIT,
        event: plannerInput.event,
        logDetails: {
          existingMemberActive: true,
          existingMemberMatch,
          routeDecision: bindingResult.kind,
        },
        memberId: existingMember.id,
        routeStages: {
          dailyQuotaReached: "active-member-daily-quota-reached",
          dailyQuotaReply: "active-member-daily-quota-reply",
        },
      });
  if (admissionPlan) {
    return {
      ...admissionPlan,
      postCommitGroupJoinConfirmationMemberIds: [existingMember.id],
    };
  }

  const homeBinding = {
    chatId: summary.chatId,
    homeLineAssignedAt: bindingResult.homeLineAssignedAt,
    memberId: existingMember.id,
    participantContact,
    prisma: plannerInput.prisma,
    recipientPhone: bindingResult.recipientPhone,
  };
  const retainedParticipant = preparedDirectMailbox
    ? readUnchangedHostedMemberHomeLinqBinding({
        ...homeBinding,
        hasForeignPendingOwner: input.hasForeignPendingOwner,
        routingRecord: preparedDirectMailbox.routingRecord,
      })
    : null;
  if (unchangedHomeRoute && !retainedParticipant) {
    throw hostedLinqDirectMailboxPreparationRequired("routing");
  }
  const mailboxParticipantIdentity = retainedParticipant
    ?? await bindHostedMemberHomeLinqChat(homeBinding)
    ?? participantContact;

  if (await releaseStaleHostedLinqInstantFirstTurnAndCheckConflictTx({
    eventId: plannerInput.event.event_id,
    linqChatId: summary.chatId,
    prisma: plannerInput.prisma,
  })) {
    throw hostedOnboardingError({
      code: "HOSTED_LINQ_INSTANT_FIRST_TURN_RETRY",
      details: { reason: "earlier-chat-reply-unresolved" },
      httpStatus: 503,
      message: "An earlier Web-owned reply is still reconciling for this chat.",
      retryable: true,
    });
  }

  if (groupJoinContext) {
    const invite = await issueHostedInviteTx({
      channel: "linq",
      memberId: existingMember.id,
      prisma: plannerInput.prisma,
    });
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildSignupLinkResponse({
        chatId: summary.chatId,
        groupJoinCode: groupJoinContext.joinCode,
        groupJoinOutreachId: groupJoinContext.outreachId,
        inviteCode: invite.inviteCode,
        inviteId: invite.id,
        memberId: existingMember.id,
        messageId: summary.messageId,
        occurredAt,
        service: messageEvent.data.service ?? null,
        sourceEventId: plannerInput.event.event_id,
        threadIsDirect: resolveHostedLinqThreadIsDirect(messageEvent),
      }),
      buildHostedLinqWebhookPlannerDetails(plannerInput.event, context, {
        dailyInboundCount: dailyState.inboundCount,
        existingMemberActive: true,
        existingMemberMatch,
        reason: "sent-signup-link",
        routeDecision: bindingResult.kind,
        routeStage: "active-member-group-join-link",
      }),
    );
  }

  const mailboxWake = buildHostedLinqConversationWakeForMailbox({
    eventId: plannerInput.event.event_id,
    linqMessage: {
      ...(plannerInput.affirmativeReaction ? { affirmativeReaction: true } : {}),
      chatId: summary.chatId,
      from: participantContact.value,
      isFromMe: summary.isFromMe,
      messageId: summary.messageId,
      reactionEligible: plannerInput.affirmativeReaction
        ? false
        : isHostedLinqMessageReactionEligible({
            parts: messageEvent.data.message.parts,
            service: messageEvent.data.service ?? null,
          }),
      threadIsDirect: resolveHostedLinqThreadIsDirect(messageEvent),
      ...(messageEvent.data.message.reply_to?.message_id === undefined
        ? {}
        : { replyToMessageId: messageEvent.data.message.reply_to.message_id }),
      ...(messageEvent.data.message.reply_to?.part_index === undefined
        ? {}
        : { replyToPartIndex: messageEvent.data.message.reply_to.part_index }),
      ...(messageEvent.data.service === undefined
        ? {}
        : { service: messageEvent.data.service }),
    },
    occurredAt,
    participantContact: mailboxParticipantIdentity,
    rawParts: messageEvent.data.message.parts,
    userId: existingMember.id,
  });

  const sourceMessageLookupKey = requireHostedLinqSourceMessageLookupKey(
    summary.messageId,
  );
  const mailboxAppend = await appendHostedLinqDirectMailboxEnvelopeTx({
    envelope: mailboxWake,
    linqChatLock: input.linqChatLock,
    prepared: preparedDirectMailbox,
    sourceMessageLookupKey,
    tx: plannerInput.prisma,
  });

  return logHostedLinqWebhookPlannerDecisionAndReturn(
    buildActiveMemberDirectPlan({
      desiredSideEffects: [],
      postCommitGroupJoinConfirmationMemberIds: [existingMember.id],
      response: {
        ok: true,
        ignored: false,
        reason: "wake-appended-active-member",
      },
      wakeHandoffs: [{
        conversationIsGroup: mailboxWake.message.linqMessage.threadIsDirect === false,
        eventId: plannerInput.event.event_id,
        linqChatId: summary.chatId,
        mailboxItemId: mailboxAppend.item.id,
        source: "linq",
        userId: existingMember.id,
        wakeMailboxCheckpoint: {
          lane: mailboxAppend.item.lane,
          laneSeq: mailboxAppend.item.laneSeq,
        },
      }],
    }),
    buildHostedLinqWebhookPlannerDetails(plannerInput.event, context, {
      dailyInboundCount: dailyState.inboundCount,
      existingMemberActive: existingMemberEffectiveActive,
      existingMemberMatch,
      mailboxAppendPresent: true,
      reason: "wake-appended-active-member",
      routeDecision: bindingResult.kind,
      routeStage: "active-member-appended",
    }),
  );
}

function requireHostedLinqPreparedControlRoot(prepared: PreparedHostedLinqDirectMailboxPayloadRoot): PreparedHostedDomainRootForWeb {
  if (!prepared.preparedControlRoot) {
    throw hostedLinqDirectMailboxPreparationRequired("control-root");
  }
  return prepared.preparedControlRoot;
}

function readPreparedHostedLinqFamilyRoots(input: {
  familyInviteCode: string | null;
  existingMember: HostedMemberCoreState | null;
  directMailboxPreparationProvided: boolean;
  preparedDirectRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null;
}): PreparedHostedCryptoDomainRootCandidates | undefined {
  const { familyInviteCode, existingMember, directMailboxPreparationProvided,
    preparedDirectRoutingAuthority: prepared } = input;
  if (!familyInviteCode || !prepared) return undefined;
  requireHostedLinqPreparedControlRoot(prepared);
  if (!existingMember || !directMailboxPreparationProvided
    || prepared.preparedFamilyInvite?.kind !== "pending_acceptance") return undefined;
  if (prepared.preparedFamilyInvite.inviteCode !== familyInviteCode
    || !prepared.preparedCryptoDomainRoots || !prepared.preparedFamilyOwnerNotification) {
    throw hostedLinqDirectMailboxPreparationRequired("member");
  }
  return prepared.preparedCryptoDomainRoots;
}

async function planHostedLinqFamilyInviteWebhook(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  directMailboxPreparationProvided: boolean;
  existingMember: HostedMemberCoreState | null;
  existingMemberActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  input: HostedOnboardingLinqWebhookPlannerInput;
  memberRouteBindingAuthority: HostedLinqHomeLineRouteBindingAuthority | null;
  participantContact: HostedLinqParticipantContact;
  preparedDirectRoutingAuthority: PreparedHostedLinqDirectMailboxPayloadRoot | null;
}): Promise<HostedOnboardingLinqDirectPlan | null> {
  const {
    context,
    directMailboxPreparationProvided,
    existingMember,
    existingMemberActive,
    existingMemberMatch,
    memberRouteBindingAuthority,
    participantContact,
    preparedDirectRoutingAuthority,
  } = input;
  const plannerInput = input.input;
  const { messageEvent, occurredAt, recipientPhoneNumber, summary } = context;
  const familyInviteCode = await resolveHostedFamilyInviteTokenForInbound({
    prisma: plannerInput.prisma,
    text: summary.text,
  });
  const preparedFamilyCryptoDomainRoots = readPreparedHostedLinqFamilyRoots({
    familyInviteCode,
    existingMember,
    directMailboxPreparationProvided,
    preparedDirectRoutingAuthority,
  });
  let familyAcceptance: Awaited<ReturnType<typeof acceptHostedFamilyInviteFromPhoneTx>> = null;
  let familyActivationWake: HostedWebhookWakeHandoff | null = null;
  let familySignupNotificationMemberId: string | null = null;
  let familyDraftCheckoutConflict = false;
  let familyStripeEffectPending = false;
  let familyRouteBlockedPlan: HostedOnboardingLinqDirectPlan | null = null;
  const familyRouteBlockedError = new Error(
    "Hosted Linq family route is not bindable.",
  );
  if (participantContact.kind === "phone") {
    try {
      familyAcceptance = await acceptHostedFamilyInviteFromPhoneTx({
        ...(familyInviteCode && preparedDirectRoutingAuthority
          ? {
              acceptedMember: {
                currentIdentity: preparedDirectRoutingAuthority.identityState,
                member: existingMember!,
                preparedControlRoot:
                  requireHostedLinqPreparedControlRoot(preparedDirectRoutingAuthority),
              },
              preparedInvite: preparedDirectRoutingAuthority.preparedFamilyInvite,
            }
          : {}),
        now: new Date(occurredAt),
        onAcceptedMemberLocked: async ({ acceptedMemberId }) => {
          const bindingResult = await resolveIncomingHostedLinqHomeLineRouteBindingTx({
            incomingChatId: summary.chatId,
            incomingDirectAttested: isHostedLinqDirectChatAttested(messageEvent),
            incomingRecipientPhone: recipientPhoneNumber,
            memberAuthority: memberRouteBindingAuthority?.kind === "pending-contact"
              ? { kind: "member-identity" }
              : memberRouteBindingAuthority,
            memberId: acceptedMemberId,
            ...(preparedDirectRoutingAuthority
              && preparedDirectRoutingAuthority.memberId === acceptedMemberId
              ? {
                  preparedRoutingState:
                    preparedDirectRoutingAuthority.routingState,
                }
              : {}),
            prisma: plannerInput.prisma,
          });
          familyRouteBlockedPlan = buildHostedLinqRouteBindingBlockedPlan({
            bindingResult,
            context,
            event: plannerInput.event,
            existingMember,
            existingMemberActive,
            existingMemberMatch,
            routeStages: {
              capacityExhausted: "ignored-home-line-capacity-exhausted",
              redirect: "family-invite-redirect",
              unassignable: "ignored-unassignable-home-line",
              unattestedDirect: "family-invite-ignored-unattested-direct",
              unknownHome: "family-invite-ignored-home-line",
            },
          });
          if (familyRouteBlockedPlan) {
            throw familyRouteBlockedError;
          }
          if (bindingResult.kind !== "bind") {
            familyRouteBlockedPlan = buildHostedLinqUnassignableHomeLinePlan({
              context,
              event: plannerInput.event,
              existingMemberActive,
              existingMemberMatch,
              routeStage: "ignored-unassignable-home-line",
            });
            throw familyRouteBlockedError;
          }

          await upsertHostedMemberHomeLinqBindingTx({
            clearPending: true,
            homeLineAssignedAt: bindingResult.homeLineAssignedAt,
            linqChatId: summary.chatId,
            memberId: acceptedMemberId,
            participantContact,
            prisma: plannerInput.prisma,
            recipientPhone: bindingResult.recipientPhone,
          });
        },
        onAcceptedMemberActivated: (activation) => {
          if (activation.activated) {
            familySignupNotificationMemberId = activation.memberId;
          }
          if (
            activation.hostedExecutionEventId
            && activation.hostedExecutionMailboxItemId
          ) {
            familyActivationWake = {
              eventId: activation.hostedExecutionEventId,
              mailboxItemId: activation.hostedExecutionMailboxItemId,
              source: "linq",
              userId: activation.memberId,
            };
          }
        },
        ...(preparedFamilyCryptoDomainRoots && preparedDirectRoutingAuthority
          ? {
              onAcceptedMemberValidated: async ({ acceptedMemberId }) => {
                if (acceptedMemberId !== preparedDirectRoutingAuthority.memberId) {
                  throw hostedLinqDirectMailboxPreparationRequired("member");
                }
                await revalidatePreparedHostedLinqDirectIngressRootTx({
                  memberId: acceptedMemberId,
                  prepared: preparedDirectRoutingAuthority,
                  prisma: plannerInput.prisma,
                });
              },
            }
          : {}),
        phoneNumber: participantContact.value,
        ...(preparedFamilyCryptoDomainRoots
          ? { preparedCryptoDomainRoots: preparedFamilyCryptoDomainRoots }
          : {}),
        ...(preparedDirectRoutingAuthority?.preparedFamilyOwnerNotification
          ? {
              preparedOwnerNotification:
                preparedDirectRoutingAuthority.preparedFamilyOwnerNotification,
            }
          : {}),
        text: summary.text,
        tx: plannerInput.prisma,
      });
    } catch (error) {
      if (error === familyRouteBlockedError && familyRouteBlockedPlan) {
        return familyRouteBlockedPlan;
      }
      if (
        isHostedOnboardingError(error)
        && error.code === HOSTED_FAMILY_DRAFT_CHECKOUT_ACTIVE_ERROR_CODE
      ) {
        familyDraftCheckoutConflict = true;
      } else if (isHostedStripeEffectPendingError(error)) {
        familyStripeEffectPending = true;
      } else if (error instanceof HostedDomainRootPreparationMismatchError) {
        throw hostedLinqDirectMailboxPreparationRequired("member");
      } else if (!isExpectedHostedLinqFamilyInviteAcceptanceMiss(error)) {
        throw error;
      }
    }
  }

  if (familyAcceptance) {
    const dailyState = await incrementHostedLinqInboundDailyState({
      memberId: familyAcceptance.memberId,
      occurredAt,
      prisma: plannerInput.prisma,
    });

    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildFamilyInviteAcceptedResponse({
        chatId: summary.chatId,
        memberId: familyAcceptance.memberId,
        message: buildHostedFamilyInviteAcceptedReplyText({
          memberId: familyAcceptance.memberId,
        }),
        messageId: summary.messageId,
        occurredAt,
        ...(familySignupNotificationMemberId
          ? { signupNotificationMemberId: familySignupNotificationMemberId }
          : {}),
        sourceEventId: plannerInput.event.event_id,
        ...(familyActivationWake ? { wakeHandoff: familyActivationWake } : {}),
      }),
      buildHostedLinqWebhookPlannerDetails(plannerInput.event, context, {
        dailyInboundCount: dailyState.inboundCount,
        existingMemberActive,
        existingMemberMatch,
        reason: "family-invite-accepted",
        routeStage: "family-invite-accepted",
      }),
    );
  }

  if (familyDraftCheckoutConflict) {
    if (!existingMember) {
      throw hostedOnboardingError({
        code: "HOSTED_FAMILY_DRAFT_RECOVERY_MEMBER_MISSING",
        httpStatus: 500,
        message: "The Family invite recovery member could not be resolved.",
        retryable: true,
      });
    }
    if (!familyInviteCode) {
      throw hostedOnboardingError({
        code: "HOSTED_FAMILY_DRAFT_RECOVERY_INVITE_MISSING",
        httpStatus: 500,
        message: "The Family invite recovery link could not be resolved.",
        retryable: true,
      });
    }
    const dailyState = await incrementHostedLinqInboundDailyState({
      memberId: existingMember.id,
      occurredAt,
      prisma: plannerInput.prisma,
    });
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildFamilyInviteDraftRecoveryResponse({
        chatId: summary.chatId,
        memberId: existingMember.id,
        message: buildHostedFamilyDraftCheckoutConflictReplyText({
          inviteCode: familyInviteCode,
        }),
        messageId: summary.messageId,
        occurredAt,
        sourceEventId: plannerInput.event.event_id,
      }),
      buildHostedLinqWebhookPlannerDetails(plannerInput.event, context, {
        dailyInboundCount: dailyState.inboundCount,
        existingMemberActive,
        existingMemberMatch,
        reason: "family-invite-draft-recovery-required",
        routeStage: "family-invite-draft-recovery-required",
      }),
    );
  }

  if (familyStripeEffectPending) {
    return buildHostedLinqIgnoredPlan(plannerInput.event, context, {
      existingMemberActive,
      existingMemberMatch,
      reason: HOSTED_STRIPE_EFFECT_PENDING_VISIBLE_REASON,
      routeStage: "family-invite-stripe-effect-pending",
    });
  }

  return familyInviteCode !== null
    ? buildHostedLinqIgnoredPlan(plannerInput.event, context, {
        existingMemberActive,
        existingMemberMatch,
        reason: "family-invite-not-accepted",
        routeStage: "ignored-family-invite-token",
      })
    : null;
}

function buildHostedLinqUnassignableHomeLinePlan(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  existingMemberActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  routeStage: string;
}): HostedOnboardingLinqDirectPlan {
  return buildHostedLinqIgnoredPlan(input.event, input.context, {
    existingMemberActive: input.existingMemberActive,
    existingMemberMatch: input.existingMemberMatch,
    reason: "unassignable-home-line",
    routeStage: input.routeStage,
  });
}

function buildHostedLinqHomeLineCapacityExhaustedPlan(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  existingMemberActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  routeStage: string;
}): HostedOnboardingLinqDirectPlan {
  return buildHostedLinqIgnoredPlan(input.event, input.context, {
    existingMemberActive: input.existingMemberActive,
    existingMemberMatch: input.existingMemberMatch,
    reason: "home-line-capacity-exhausted",
    routeStage: input.routeStage,
  });
}

function buildHostedLinqRouteBindingBlockedPlan(input: {
  bindingResult: HostedLinqHomeLineRouteBindingResult;
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  existingMember: HostedMemberCoreState | null;
  existingMemberActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  routeStages: {
    capacityExhausted: string;
    redirect: string;
    unassignable: string;
    unattestedDirect: string;
    unknownHome: string;
  };
}): HostedOnboardingLinqDirectPlan | null {
  if (input.bindingResult.kind === "bind") {
    return null;
  }

  if (input.bindingResult.kind === "unassignable") {
    return buildHostedLinqUnassignableHomeLinePlan({
      context: input.context,
      event: input.event,
      existingMemberActive: input.existingMemberActive,
      existingMemberMatch: input.existingMemberMatch,
      routeStage: input.routeStages.unassignable,
    });
  }

  if (input.bindingResult.kind === "capacity_exhausted") {
    return buildHostedLinqHomeLineCapacityExhaustedPlan({
      context: input.context,
      event: input.event,
      existingMemberActive: input.existingMemberActive,
      existingMemberMatch: input.existingMemberMatch,
      routeStage: input.routeStages.capacityExhausted,
    });
  }

  const { occurredAt, summary } = input.context;
  if (input.bindingResult.kind === "redirect_to_home") {
    if (!input.existingMember) {
      return buildHostedLinqUnassignableHomeLinePlan({
        context: input.context,
        event: input.event,
        existingMemberActive: input.existingMemberActive,
        existingMemberMatch: input.existingMemberMatch,
        routeStage: input.routeStages.unassignable,
      });
    }

    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildConversationHomeRedirectResponse({
        chatId: summary.chatId,
        homeRecipientPhone: input.bindingResult.homeRecipientPhone,
        memberId: input.existingMember.id,
        messageId: summary.messageId,
        occurredAt,
        sourceEventId: input.event.event_id,
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
        existingMemberActive: input.existingMemberActive,
        existingMemberMatch: input.existingMemberMatch,
        homeRoutePresent: true,
        reason: "redirect-to-home",
        routeDecision: input.bindingResult.kind,
        routeStage: input.routeStages.redirect,
      }),
    );
  }

  if (input.bindingResult.kind === "ignore_unattested_direct") {
    return buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberActive: input.existingMemberActive,
      existingMemberMatch: input.existingMemberMatch,
      homeRoutePresent: true,
      reason: "unattested-direct-chat",
      routeDecision: input.bindingResult.kind,
      routeStage: input.routeStages.unattestedDirect,
    });
  }

  return buildHostedLinqIgnoredPlan(input.event, input.context, {
    existingMemberActive: input.existingMemberActive,
    existingMemberMatch: input.existingMemberMatch,
    homeRoutePresent: true,
    reason: "unknown-home-line",
    routeDecision: input.bindingResult.kind,
    routeStage: input.routeStages.unknownHome,
  });
}

type HostedLinqInstantStartOwner = {
  chatId: string;
  eventId: string;
  participantKind: HostedLinqParticipantContact["kind"];
  participantLookupKey: string;
  recipientPhoneNumber: string;
};

async function readHostedLinqInstantStartOwner(input: {
  memberId: string;
  now: Date;
  prisma: Prisma.TransactionClient;
  routingState?: HostedMemberRoutingStateSnapshot | null;
}): Promise<HostedLinqInstantStartOwner | null> {
  const routing = input.routingState === undefined
    ? await readHostedMemberRoutingState({
        memberId: input.memberId,
        prisma: input.prisma,
      })
    : input.routingState;
  const pendingParticipant = routing?.pendingLinqParticipantContact;
  const recipientPhoneNumber = normalizePhoneNumber(
    routing?.pendingLinqRecipientPhone ?? null,
  );
  if (
    !routing?.pendingLinqChatId
    || !pendingParticipant
    || !recipientPhoneNumber
  ) {
    return null;
  }

  const invite = await input.prisma.hostedInvite.findFirst({
    orderBy: {
      createdAt: "desc",
    },
    select: {
      instantStartAdmissionEventId: true,
    },
    where: {
      expiresAt: {
        gt: input.now,
      },
      instantStartAdmissionEventId: {
        not: null,
      },
      memberId: input.memberId,
      sentAt: null,
    },
  });
  const admissionEventId = invite?.instantStartAdmissionEventId ?? null;
  if (!admissionEventId) {
    return null;
  }

  const admissionDecision =
    await input.prisma.hostedLinqFirstContactAdmissionDecision.findUnique({
      select: {
        decision: true,
        source: true,
      },
      where: {
        eventId: admissionEventId,
      },
    });
  return admissionDecision?.decision === "allow"
    && admissionDecision.source === "model"
      ? {
          chatId: routing.pendingLinqChatId,
          eventId: admissionEventId,
          participantKind: pendingParticipant.kind,
          participantLookupKey: pendingParticipant.lookupKey,
          recipientPhoneNumber,
        }
      : null;
}

const HOSTED_LINQ_FAMILY_INVITE_ACCEPTANCE_MISS_CODES = new Set([
  "HOSTED_FAMILY_DIRECT_PAID_TRANSFER_REQUIRED",
  "HOSTED_FAMILY_INVITE_NOT_ACTIVE",
  "HOSTED_FAMILY_INVITE_NOT_FOUND",
  "HOSTED_FAMILY_INVITE_PHONE_MISMATCH",
  "HOSTED_FAMILY_INVITE_PHONE_REQUIRED",
  "HOSTED_FAMILY_MEMBER_ALREADY_IN_GROUP",
  "HOSTED_FAMILY_MEMBER_ALREADY_SPONSORED",
  "HOSTED_FAMILY_OWNER_ALREADY_IN_GROUP",
  "HOSTED_FAMILY_SEAT_LIMIT_REACHED",
]);

export function isExpectedHostedLinqFamilyInviteAcceptanceMiss(error: unknown): boolean {
  return isHostedOnboardingError(error)
    && !error.retryable
    && HOSTED_LINQ_FAMILY_INVITE_ACCEPTANCE_MISS_CODES.has(error.code);
}

async function resolveIncomingHostedLinqHomeLineRouteBindingTx(input: {
  acceptManagedInboundLine?: boolean;
  incomingChatId: string;
  incomingDirectAttested: boolean;
  incomingRecipientPhone: string | null;
  memberAuthority?: HostedLinqHomeLineRouteBindingAuthority | null;
  memberId?: string | null;
  preparedRoutingState?: HostedMemberRoutingStateSnapshot | null;
  prisma: Prisma.TransactionClient;
}): Promise<HostedLinqHomeLineRouteBindingResult> {
  if (input.memberId) {
    return resolveHostedMemberLinqHomeLineRouteBindingTx({
      ...(input.acceptManagedInboundLine
        ? { acceptManagedInboundLine: true }
        : {}),
      incomingChatId: input.incomingChatId,
      incomingDirectAttested: input.incomingDirectAttested,
      incomingRecipientPhone: input.incomingRecipientPhone,
      memberAuthority: input.memberAuthority ?? null,
      memberId: input.memberId,
      ...(input.preparedRoutingState === undefined
        ? {}
        : { preparedRoutingState: input.preparedRoutingState }),
      prisma: input.prisma,
    });
  }

  if (!input.incomingRecipientPhone) {
    return {
      kind: "unassignable",
    };
  }

  const reservationResult = await reserveHostedLinqHomeLineFromPoolTx({
    preferredRecipientPhone: input.incomingRecipientPhone,
    prisma: input.prisma,
  });

  if (reservationResult.kind !== "reserved") {
    return reservationResult;
  }

  return {
    homeLineAssignedAt: reservationResult.reservation.assignedAt,
    kind: "bind",
    recipientPhone: reservationResult.reservation.line.phoneNumber,
    selectedLine: reservationResult.reservation.line,
  };
}

/**
 * Canonical convergence boundary for a route that already exists by thread
 * identity. It recovers the stored delivery account before building the
 * mailbox wake, so another Linq line cannot fork conversation or delivery
 * authority.
 */
async function planHostedLinqExistingThreadRouteWebhook(input: {
  preparedGameInvite?: Awaited<ReturnType<typeof prepareGameChatInvite>>;
  inactiveRoster?: HostedLinqChatRosterObservation | null;
  accountLookupKey: string | null;
  accountLookupKeys: readonly string[];
  affirmativeReaction?: boolean;
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  preparedDeliveryRoute?: PreparedHostedThreadContainerDeliveryRoute;
  prisma: Prisma.TransactionClient;
  resolvedParticipantMemberId?: string;
  route: HostedThreadRouteSnapshot;
}): Promise<HostedOnboardingLinqDirectPlan> {
  const { messageEvent, summary } = input.context;
  if (
    !input.preparedDeliveryRoute
    || input.preparedDeliveryRoute.containerMemberId
      !== input.route.containerMemberId
  ) {
    // The preflight package also warms this container's mailbox ingress root.
    // A different container here means the route changed after preparation;
    // retry outside a fresh transaction instead of unwrapping the winner's
    // root while this transaction is open.
    throw hostedOnboardingError({
      code: "HOSTED_THREAD_ROUTE_PREPARATION_REQUIRED",
      httpStatus: 503,
      message: "Hosted thread delivery-route preparation is required.",
      retryable: true,
    });
  }
  const lockedInboundParticipant =
    await resolveAndLockHostedThreadContainerInboundParticipantTx({
      context: input.context,
      prisma: input.prisma,
      resolvedParticipantMemberId: input.resolvedParticipantMemberId,
    });
  let routeAccountLookupKey =
    input.route.accountLookupKey ?? input.accountLookupKey;
  let sourceMailboxConsumedAt: Date | null = null;
  if (requiresHostedThreadDeliveryRouteRefresh({
    accountLookupKey: input.accountLookupKey,
    route: input.route,
    threadId: summary.chatId,
  })) {
    if (!input.accountLookupKey) {
      throw new TypeError(
        "Hosted Linq thread route refresh requires the current account lookup key.",
      );
    }
    const refreshedRoute = await refreshHostedThreadContainerDeliveryRouteTx({
      accountLookupKey: input.accountLookupKey,
      accountLookupKeys: input.accountLookupKeys,
      mailboxDedupeKey: input.event.event_id,
      preparedDeliveryRoute: input.preparedDeliveryRoute,
      prisma: input.prisma,
      route: input.route,
      threadId: summary.chatId,
    });
    if (refreshedRoute.deliveryRoute?.channel === "linq") {
      routeAccountLookupKey = refreshedRoute.deliveryRoute.accountLookupKey;
    }
    sourceMailboxConsumedAt = refreshedRoute.demotedMailboxConsumedAt;
  } else if (isHostedLinqGroupChat(messageEvent)) {
    const demotion = await demoteHostedMemberLinqGroupChatBindingsTx({
      linqChatId: summary.chatId,
      mailboxDedupeKey: input.event.event_id,
      prisma: input.prisma,
    });
    sourceMailboxConsumedAt = demotion.mailboxConsumedAt;
  }

  return planHostedLinqExplicitThreadRouteWebhook({
      preparedGameInvite: input.preparedGameInvite,
      inactiveRoster: input.inactiveRoster,
    ...(input.affirmativeReaction ? { affirmativeReaction: true } : {}),
    accountLookupKey: routeAccountLookupKey,
    context: input.context,
    event: input.event,
    lockedInboundParticipant,
    prisma: input.prisma,
    route: input.route,
    sourceMailboxConsumedAt,
  });
}

async function planHostedLinqExplicitThreadRouteWebhook(input: {
  preparedGameInvite?: Awaited<ReturnType<typeof prepareGameChatInvite>>;
  inactiveRoster?: HostedLinqChatRosterObservation | null;
  accountLookupKey?: string | null;
  affirmativeReaction?: boolean;
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  lockedInboundParticipant?: VerifiedHostedLinqInboundParticipant | null;
  prisma: Prisma.TransactionClient;
  resolvedParticipantMemberId?: string;
  route: HostedThreadRouteSnapshot;
  sourceMailboxConsumedAt?: Date | null;
}): Promise<HostedOnboardingLinqDirectPlan> {
  const {
    messageEvent,
    occurredAt,
    participantContact,
    summary,
  } = input.context;

  const participantAccessNow = new Date();
  const verifiedInboundParticipant =
    input.lockedInboundParticipant === undefined
      ? await resolveAndLockHostedThreadContainerInboundParticipantTx({
          context: input.context,
          prisma: input.prisma,
          resolvedParticipantMemberId: input.resolvedParticipantMemberId,
        })
      : input.lockedInboundParticipant;
  let groupSenderMemberId: string | undefined;
  if (verifiedInboundParticipant) {
    groupSenderMemberId = verifiedInboundParticipant.memberId;
    const senderAccess = await readHostedRuntimeAiAccessDecision({
      memberId: verifiedInboundParticipant.memberId,
      now: participantAccessNow,
      prisma: input.prisma,
    });
    if (
      !senderAccess.allowed
      && senderAccess.reason === "health_data_consent_withdrawn"
    ) {
      return buildHostedLinqIgnoredPlan(input.event, input.context, {
        accessReason: senderAccess.reason,
        existingMemberActive: false,
        existingMemberMatch: "none",
        reason: "health-data-consent-withdrawn",
        routeStage: "thread-route-sender-consent-withdrawn",
      });
    }
    await renewHostedThreadContainerParticipantAccessTx({
      containerMemberId: input.route.containerMemberId,
      now: participantAccessNow,
      observedAt: new Date(occurredAt),
      participantMemberId: verifiedInboundParticipant.memberId,
      prisma: input.prisma,
    });
    await associateGameChatInviteTx({ prepared: input.preparedGameInvite, isFromMe: summary.isFromMe,
      containerMemberId: input.route.containerMemberId, senderMemberId: verifiedInboundParticipant.memberId,
      threadId: summary.chatId, tx: input.prisma });
  }



  let containerAccessActive = (await readHostedRuntimeAiAccessDecision({
    memberId: input.route.containerMemberId,
    now: participantAccessNow,
    prisma: input.prisma,
  })).allowed;
  if (!containerAccessActive && !summary.isFromMe) {
    await renewHostedThreadContainerParticipantAccessFromRosterTx({
      observation: input.inactiveRoster,
      containerMemberId: input.route.containerMemberId,
      prisma: input.prisma,
      verifiedInboundParticipant,
    });
    containerAccessActive = (await readHostedRuntimeAiAccessDecision({
      memberId: input.route.containerMemberId,
      now: participantAccessNow,
      prisma: input.prisma,
    })).allowed;
  }

  if (!containerAccessActive) {
    return buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberActive: false,
      existingMemberMatch: "none",
      reason: "thread-container-inactive",
      routeStage: "thread-route-container-inactive",
    });
  }

  if (summary.isFromMe) {
    await incrementHostedLinqOutboundDailyState({
      memberId: input.route.containerMemberId,
      occurredAt,
      prisma: input.prisma,
    });
    return buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberActive: true,
      existingMemberMatch: "none",
      reason: "own-message",
      routeStage: "thread-route-ignored-own-message",
    });
  }

  if (messageEvent.data.message.parts.length === 0) {
    return buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberActive: true,
      existingMemberMatch: "none",
      reason: "empty-message-parts",
      routeStage: "thread-route-empty-message-parts",
    });
  }

  if (!participantContact) {
    return buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberActive: true,
      existingMemberMatch: "none",
      reason: "invalid-contact",
      routeStage: "thread-route-invalid-contact",
    });
  }

  if (shouldIgnoreHostedLinqForLocalInboundGuard({
    isFromMe: summary.isFromMe,
    participantContact,
  })) {
    return buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberActive: true,
      existingMemberMatch: "none",
      reason: "local-inbound-not-allowlisted",
      routeStage: "thread-route-local-inbound-guard",
    });
  }

  const routeAccountLookupKey = input.accountLookupKey
    ?? createHostedPhoneLookupKey(input.context.recipientPhoneNumber);
  const routeAuthority = buildHostedLinqThreadRouteEgressAuthority({
    accountLookupKey: routeAccountLookupKey,
    route: input.route,
    threadId: summary.chatId,
  });
  const buildMailboxWake = (context?: {
    groupParticipantAdded?: true;
    groupReactionContext?: string;
  }) =>
    buildHostedLinqConversationWakeForMailbox({
      ...(routeAccountLookupKey ? { accountLookupKey: routeAccountLookupKey } : {}),
      eventId: input.event.event_id,
      ...(context?.groupParticipantAdded ? { groupParticipantAdded: true } : {}),
      ...(context?.groupReactionContext
        ? { groupReactionContext: context.groupReactionContext }
        : {}),
      linqMessage: {
        ...(input.affirmativeReaction ? { affirmativeReaction: true } : {}),
        chatId: summary.chatId,
        from: participantContact.value,
        isFromMe: summary.isFromMe,
        messageId: summary.messageId,
        reactionEligible: input.affirmativeReaction
          ? false
          : isHostedLinqMessageReactionEligible({
              parts: messageEvent.data.message.parts,
              service: messageEvent.data.service ?? null,
            }),
        threadIsDirect: false,
        ...(messageEvent.data.message.reply_to?.message_id === undefined
          ? {}
          : { replyToMessageId: messageEvent.data.message.reply_to.message_id }),
        ...(messageEvent.data.message.reply_to?.part_index === undefined
          ? {}
          : { replyToPartIndex: messageEvent.data.message.reply_to.part_index }),
        ...(messageEvent.data.service === undefined ? {} : { service: messageEvent.data.service }),
      },
      occurredAt,
      participantContact,
      rawParts: messageEvent.data.message.parts,
      routeAuthority,
      ...(verifiedInboundParticipant
        ? { senderMemberId: verifiedInboundParticipant.memberId }
        : {}),
      userId: input.route.containerMemberId,
    });

  const existingMailboxItem = await readHostedMailboxItemByDedupeKey({
    dedupeKey: input.event.event_id,
    prisma: input.prisma,
    userId: input.route.containerMemberId,
  });

  if (input.sourceMailboxConsumedAt) {
    const sourceMessageLookupKey = requireHostedLinqSourceMessageLookupKey(
      summary.messageId,
    );
    const mailboxItem = existingMailboxItem ?? (await appendHostedMailboxEnvelopeWithSourceMessageTx({
      envelope: buildMailboxWake(),
      sourceMessageLookupKey,
      tx: input.prisma,
    })).item;
    await input.prisma.hostedMailboxItem.updateMany({
      data: {
        consumedAt: input.sourceMailboxConsumedAt,
      },
      where: {
        consumedAt: null,
        id: mailboxItem.id,
        userId: input.route.containerMemberId,
      },
    });
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildActiveMemberDirectPlan({
        desiredSideEffects: [],
        response: {
          ...(existingMailboxItem ? { duplicate: true } : {}),
          ignored: true,
          ok: true,
          reason: "already-consumed-before-thread-route",
        },
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
        duplicate: existingMailboxItem !== null,
        existingMemberActive: true,
        existingMemberMatch: "none",
        mailboxAppendPresent: existingMailboxItem === null,
        reason: "already-consumed-before-thread-route",
        routeStage: "thread-route-already-consumed",
      }),
    );
  }

  if (existingMailboxItem) {
    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildActiveMemberDirectPlan({
        desiredSideEffects: [],
        response: {
          duplicate: true,
          ignored: true,
          ok: true,
          reason: "duplicate-webhook-event",
        },
        // No checkpoint on the duplicate read: this transaction did not run
        // the append-path workspace upsert, so the retry keeps the legacy
        // signal path that repairs a missing workspace row.
        wakeHandoffs: [{
          conversationIsGroup: true,
          groupSenderMemberId,
          eventId: input.event.event_id, linqChatId: summary.chatId, mailboxItemId: existingMailboxItem.id, source: "linq", userId: input.route.containerMemberId,
        }],
        linqReadReceiptRouteAuthority: routeAuthority,
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
        duplicate: true,
        existingMemberActive: true,
        existingMemberMatch: "none",
        reason: "duplicate-webhook-event",
        routeStage: "thread-route-duplicate",
      }),
    );
  }

  const dailyState = await incrementHostedLinqInboundDailyState({
    memberId: input.route.containerMemberId,
    occurredAt,
    prisma: input.prisma,
  });

  // Subscription/AI usage and its limit notice are gated after mailbox append,
  // so pending user input survives upgrades and allowance resets.
  // Group threads share one daily bucket across every participant, so they get
  // a higher cap than a 1:1 direct chat.
  const admissionPlan = await planHostedLinqDailyQuotaAdmissionDenied({
    context: input.context,
    dailyState,
    dailyTextLimit: HOSTED_LINQ_GROUP_DAILY_TEXT_LIMIT,
    event: input.event,
    logDetails: {
      existingMemberActive: true,
      existingMemberMatch: "none",
    },
    memberId: input.route.containerMemberId,
    routeStages: {
      dailyQuotaReached: "thread-route-daily-quota-reached",
      dailyQuotaReply: "thread-route-daily-quota-reply",
    },
    routeAuthority,
  });
  if (admissionPlan) {
    return admissionPlan;
  }

  const pendingContext = isHostedLinqDirectChatAttested(messageEvent)
    ? { groupParticipantAdded: false, groupReactionContext: null }
    : routeAccountLookupKey
      ? await consumeHostedLinqThreadRoutePendingContextTx({
          accountLookupKey: routeAccountLookupKey,
          containerMemberId: input.route.containerMemberId,
          prisma: input.prisma,
          threadId: summary.chatId,
        })
      : {
          groupParticipantAdded:
            await consumeHostedLinqThreadRouteParticipantAdditionPendingTx({
              containerMemberId: input.route.containerMemberId,
              prisma: input.prisma,
              threadId: summary.chatId,
            }),
          groupReactionContext: null,
        };
  const mailboxEnvelope = buildMailboxWake({
    ...(pendingContext.groupParticipantAdded
      ? { groupParticipantAdded: true }
      : {}),
    ...(pendingContext.groupReactionContext
      ? { groupReactionContext: pendingContext.groupReactionContext }
      : {}),
  });

  const sourceMessageLookupKey = requireHostedLinqSourceMessageLookupKey(
    summary.messageId,
  );
  const mailboxAppend = await appendHostedMailboxEnvelopeWithSourceMessageTx({
    envelope: mailboxEnvelope,
    sourceMessageLookupKey,
    tx: input.prisma,
  });
  if (mailboxAppend.duplicate) {
    // The early dedupe read was empty, so this is necessarily a concurrent
    // append race. Escaping the transaction restores any consumed route
    // context; the retry then takes the ordinary early-dedupe path.
    throw hostedOnboardingError({
      code: "LINQ_MAILBOX_APPEND_RACE",
      httpStatus: 503,
      message: "Hosted Linq mailbox append raced with another delivery.",
      retryable: true,
    });
  }

  let qualificationCandidateReferralIds: string[] = [];
  if (!input.affirmativeReaction) {
    const eventKey = createHostedLinqMessageLookupKey(summary.messageId);
    const senderSubjectKey = participantContact.kind === "email"
      ? createHostedEmailLookupKey(participantContact.value)
      : createHostedPhoneLookupKey(participantContact.value);
    if (eventKey && senderSubjectKey) {
      qualificationCandidateReferralIds = (
        await observeHostedUsageReferralInboundTx({
          containerMemberId: input.route.containerMemberId,
          eventKey,
          occurredAt: new Date(occurredAt),
          senderMemberId: null,
          senderSubjectKey,
          tx: input.prisma,
        })
      ).qualificationCandidateReferralIds;
    }
  }

  return logHostedLinqWebhookPlannerDecisionAndReturn(
    buildActiveMemberDirectPlan({
      desiredSideEffects: [],
      ...(qualificationCandidateReferralIds.length > 0
        ? { postCommitUsageReferralIds: qualificationCandidateReferralIds }
        : {}),
      response: {
        ignored: false,
        ok: true,
        reason: "wake-appended-thread-route",
      },
      wakeHandoffs: [{
        conversationIsGroup: true,
        groupSenderMemberId,
        eventId: input.event.event_id, linqChatId: summary.chatId, mailboxItemId: mailboxAppend.item.id, source: "linq", userId: input.route.containerMemberId,
        wakeMailboxCheckpoint: { lane: mailboxAppend.item.lane, laneSeq: mailboxAppend.item.laneSeq },
      }],
      linqReadReceiptRouteAuthority: routeAuthority,
    }),
    buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
      dailyInboundCount: dailyState.inboundCount,
      existingMemberActive: true,
      existingMemberMatch: "none",
      mailboxAppendPresent: true,
      reason: "wake-appended-thread-route",
      routeStage: "thread-route-appended",
    }),
  );
}

const HOSTED_LINQ_GROUP_PROVISION_UNAVAILABLE_ERROR_CODES = new Set([
  "HOSTED_THREAD_CONTAINER_OWNER_ACTIVE_ACCESS_REQUIRED",
  "HOSTED_THREAD_CONTAINER_OWNER_MUST_NOT_BE_CONTAINER",
  "HOSTED_THREAD_ROUTE_ALREADY_BOUND",
]);

type HostedLinqNewGroupAdmissionIgnoreReason =
  | "blocked-first-contact-content"
  | "contentless-first-contact"
  | "empty-message-parts"
  | "group-roster-blocked"
  | "group-roster-oversized"
  | "local-inbound-not-allowlisted"
  | "own-message"
  | "provision-unavailable"
  | "recipient-line-hard-blocked"
  | "recipient-line-authority-unresolved"
  | "recipient-line-conflicting"
  | "recipient-line-degraded-unavailable"
  | "recipient-line-unmanaged"
  | "recipient-line-not-assigned"
  | "recipient-line-service-unavailable"
  | "recipient-line-structurally-unavailable"
  | "sender-contact-unresolved"
  | "sender-identity-unresolved"
  | "sender-inactive"
  | "suspended-member";

/**
 * Murph never starts a group above the setup cap or one with a blocked
 * participant, whoever messages. Big mixed
 * iMessage/RCS rooms reappear under a new chat id on each roster change, so a
 * setup notice, private nudge or bound assistant would repeat in every copy.
 * The distinct response reason also keeps private recovery out.
 */
async function planHostedLinqUnboundGroupChatWebhook(
  input: Parameters<typeof planHostedLinqGroupChatWebhook>[0],
): Promise<HostedOnboardingLinqDirectPlan> {
  const rejection = input.rosterRejection;
  if (rejection === undefined) return planHostedLinqGroupChatWebhook(input);
  const reason = rejection === "oversized" ? "group-roster-oversized" : "group-roster-blocked";
  const plan = buildHostedLinqIgnoredPlan(input.event, input.context, {
    existingMemberMatch: "none", reason, routeStage: "new-group-admission-ignored",
  }, reason);
  const line = await readHostedLinqIncomingLineState({ phoneNumberLookupKeys: input.threadRouteAccountLookupKeys, prisma: input.prisma });
  if (!("phoneNumberLookupKey" in line)) return plan;
  const result = await leaveHostedLinqGroupTx({ expected: null, prisma: input.prisma,
    prepared: prepareHostedLinqGroupLeave(input.context.summary.chatId, rejection) });
  return result.status === "left" ? { ...plan, postCommitLinqGroupLeave: result.postCommitLinqGroupLeave } : plan;
}

/**
 * An unbound group can be admitted by either one roster-matched pending setup
 * or the existing active-sender fallback when the recipient line is
 * assignable. An AT_RISK or HARD_BLOCKED line retains the stricter recovery
 * boundary: only its exact active assigned sender may proceed, and a hard
 * block plans the private backup-number prompt instead of provisioning.
 * Once that private recovery is provider-correlated, its exact live setup can
 * be selected from the current roster independently of who speaks first on
 * the replacement line. The webhook recipient alone is never line authority.
 * Existing routes are handled before this admission path.
 */
async function planHostedLinqGroupChatWebhook(input: {
  preparedGameInvite?: Awaited<ReturnType<typeof prepareGameChatInvite>>;
  inactiveRoster?: HostedLinqChatRosterObservation | null;
  affirmativeReaction?: boolean;
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  firstContactAdmissionDecision?: HostedLinqFirstContactAdmissionDecision | null;
  initialGroupDisplayName?: string | null;
  participantMemberIds: readonly string[];
  preparedPendingGroupSetup?: HostedPreparedPendingGroupSetupPackage;
  preparedThreadContainerCreation?: PreparedHostedThreadContainerCreation;
  preparedThreadDeliveryRoute?: PreparedHostedThreadContainerDeliveryRoute;
  rosterRejection?: HostedLinqGroupRosterRejection;
  rosterUnavailable: boolean;
  prisma: Prisma.TransactionClient;
  requireFirstContactAdmission?: boolean;
  requiredPendingGroupSetupCandidateId?: string | null;
  threadRouteAccountLookupKeys: readonly string[];
}): Promise<HostedOnboardingLinqDirectPlan> {
  const {
    messageEvent,
    occurredAt,
    participantContact,
    recipientPhoneNumber,
    summary,
  } = input.context;

  const ignored = (
    reason: HostedLinqNewGroupAdmissionIgnoreReason,
    existingMemberMatch: HostedLinqExistingMemberMatch = "none",
    responseReason = "group-chat",
  ) =>
    buildHostedLinqIgnoredPlan(input.event, input.context, {
      existingMemberMatch,
      reason,
      routeStage: "new-group-admission-ignored",
    }, responseReason);

  if (summary.isFromMe) {
    return ignored("own-message");
  }

  if (messageEvent.data.message.parts.length === 0) {
    return ignored("empty-message-parts");
  }

  if (!participantContact) {
    return ignored("sender-contact-unresolved");
  }

  if (
    shouldIgnoreHostedLinqForLocalInboundGuard({
      isFromMe: summary.isFromMe,
      participantContact,
    })
  ) {
    return ignored("local-inbound-not-allowlisted");
  }

  const incomingRecipientPhone = normalizePhoneNumber(recipientPhoneNumber);
  const accountLookupKey = createHostedPhoneLookupKey(incomingRecipientPhone);
  if (!incomingRecipientPhone || !accountLookupKey) {
    return ignored("recipient-line-authority-unresolved");
  }

  const senderLookup = participantContact.kind === "phone"
    ? await lookupHostedMemberIdentityByPhoneNumberForLinqWebhook({
        phoneNumber: participantContact.value,
        prisma: input.prisma,
      })
    : await lookupHostedMemberByVerifiedEmailAddress({
        address: participantContact.value,
        prisma: input.prisma,
      });
  const pendingSenderLookup = senderLookup
    ? null
    : await lookupHostedMemberCoreByPendingLinqParticipantContact({
        contact: participantContact,
        linqChatId: summary.chatId,
        prisma: input.prisma,
        recipientPhone: incomingRecipientPhone,
      });
  const sender = senderLookup?.core ?? pendingSenderLookup ?? null;
  if (sender) {
    await lockHostedMemberRow(input.prisma, sender.id);
  }
  const senderIdentityMatch: HostedLinqExistingMemberMatch = senderLookup
    ? participantContact.kind === "phone"
      ? "phone-identity"
      : "verified-email"
    : pendingSenderLookup
      ? "pending-contact"
      : "none";
  const senderSuspended = sender !== null
    && isHostedMemberSuspended(sender.suspendedAt);
  const senderAccess = sender && !senderSuspended
    ? await readHostedRuntimeAiAccessDecision({
        sponsorshipOnly: true,
        memberId: sender.id,
        prisma: input.prisma,
      })
    : null;
  const senderAccessAllowed = senderAccess?.allowed ?? false;
  const activeSenderMemberId = senderAccessAllowed ? sender?.id ?? null : null;
  const inactiveSender = sender !== null && !senderAccessAllowed;
  const firstContactContentDisposition = !activeSenderMemberId
    ? resolveHostedLinqFirstContactContentDisposition({
        event: messageEvent,
        participantContact,
      })
    : null;

  if (senderSuspended) {
    return ignored("suspended-member", senderIdentityMatch);
  }
  // An explicit withdrawal stops group outreach: falling through to the setup
  // offer below would message a withdrawn sender and make their status
  // observable to the rest of the thread.
  if (
    senderAccess !== null
    && !senderAccess.allowed
    && senderAccess.reason === "health_data_consent_withdrawn"
  ) {
    return ignored("sender-inactive", senderIdentityMatch);
  }
  if (
    sender === null
    && firstContactContentDisposition === "contentless"
  ) {
    return ignored("contentless-first-contact", senderIdentityMatch);
  }
  const lineState = await readHostedLinqIncomingLineState({
    phoneNumberLookupKeys: input.threadRouteAccountLookupKeys,
    prisma: input.prisma,
  });

  if (!("phoneNumberLookupKey" in lineState)) {
    const reason = {
      unmanaged: "recipient-line-unmanaged",
      conflicting: "recipient-line-conflicting",
      structurally_unavailable: "recipient-line-structurally-unavailable",
      degraded_unavailable: "recipient-line-degraded-unavailable",
    } as const;
    return ignored(
      reason[lineState.kind],
      senderIdentityMatch,
      "group-chat-line-unavailable",
    );
  }
  if (
    !activeSenderMemberId
    && firstContactContentDisposition === "blocked"
  ) {
    return ignored("blocked-first-contact-content", senderIdentityMatch);
  }
  if (
    (
      lineState.kind === "at_risk"
      || lineState.kind === "hard_blocked"
    )
    && !isHostedLinqIMessageService(messageEvent.data.service)
  ) {
    return ignored(
      "recipient-line-service-unavailable",
      senderIdentityMatch,
      "group-chat-line-unavailable",
    );
  }
  let pendingSetupParticipantMemberIds: readonly string[];
  let pendingSetupRecipientPhoneLookupKeys =
    input.threadRouteAccountLookupKeys;
  const requiredPendingSetupCandidateId = normalizeNullableString(
    input.requiredPendingGroupSetupCandidateId,
  );
  if (lineState.kind === "at_risk" || lineState.kind === "hard_blocked") {
    if (!activeSenderMemberId) {
      return ignored(
        inactiveSender ? "sender-inactive" : "sender-identity-unresolved",
        senderIdentityMatch,
        "group-chat-line-unavailable",
      );
    }
    await acquireHostedMemberHomeLinqRouteLockTx({
      memberId: activeSenderMemberId,
      prisma: input.prisma,
    });
    if (
      !(await readHostedRuntimeAiAccessDecision({
        sponsorshipOnly: true,
        memberId: activeSenderMemberId,
        prisma: input.prisma,
      })).allowed
    ) {
      return ignored("sender-inactive", senderIdentityMatch);
    }
    const senderAuthority = readHostedLinqHomeLineAuthority(
      await readHostedMemberRoutingState({
        memberId: activeSenderMemberId,
        prisma: input.prisma,
      }),
    );
    if (
      senderAuthority.kind === "none"
      || senderAuthority.recipientPhone !== incomingRecipientPhone
    ) {
      return ignored(
        "recipient-line-not-assigned",
        senderIdentityMatch,
        "group-chat-line-unavailable",
      );
    }

    if (lineState.kind === "hard_blocked") {
      const pendingGroupSetupId = (
        await readHostedPendingGroupSetupCandidatesForParticipantsTx({
          occurredAt: new Date(occurredAt),
          participantMemberIds: [activeSenderMemberId],
          tx: input.prisma,
        })
      ).find((candidate) =>
        candidate.ownerMemberId === activeSenderMemberId
        && candidate.recipientPhoneLookupKey
          === lineState.phoneNumberLookupKey
      )?.id ?? null;
      return logHostedLinqWebhookPlannerDecisionAndReturn(
        buildGroupLineRecoveryResponse({
          incomingRecipientPhone,
          memberId: activeSenderMemberId,
          occurredAt,
          participantContact: {
            kind: participantContact.kind,
            value: participantContact.value,
          },
          pendingGroupSetupId,
          sourceEventId: input.event.event_id,
          threadId: summary.chatId,
        }),
        buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
          existingMemberMatch: senderIdentityMatch,
          reason: "recipient-line-hard-blocked",
          routeStage: "new-group-line-recovery-planned",
        }),
      );
    }
    pendingSetupParticipantMemberIds = [activeSenderMemberId];
  } else {
    if (input.rosterUnavailable) {
      throw hostedLinqGroupRosterUnavailable();
    }
    const recoveryParticipantMemberIds = activeSenderMemberId
      ? [...new Set([...input.participantMemberIds, activeSenderMemberId])]
      : input.participantMemberIds;
    pendingSetupParticipantMemberIds = recoveryParticipantMemberIds;
    const recoveredPendingSetupSelection =
      input.preparedPendingGroupSetup?.selected?.admissionKind
        === "replacement_line"
        ? input.preparedPendingGroupSetup.selected
        : null;
    const recoveredPendingSetup = recoveredPendingSetupSelection
      ? input.preparedPendingGroupSetup?.candidates.find((candidate) =>
          candidate.id === recoveredPendingSetupSelection.candidateId
        ) ?? null
      : null;
    if (
      recoveredPendingSetup
      && recoveredPendingSetupSelection
      && (
        requiredPendingSetupCandidateId === null
        || requiredPendingSetupCandidateId === recoveredPendingSetup.id
      )
    ) {
      pendingSetupRecipientPhoneLookupKeys = [
        ...new Set([
          ...input.threadRouteAccountLookupKeys,
          recoveredPendingSetup.recipientPhoneLookupKey,
        ]),
      ];
    }
  }

  let createdContainerMemberId: string | null = null;
  let demotedMailboxConsumedAt: Date | null = null;
  let pendingSetupResolution: HostedPendingGroupSetupClaimReason | null = null;
  let routeEnsured = false;
  try {
    const preparedResult = await ensureHostedPreparedLinqThreadContainerRouteTx({
      accountLookupKey,
      accountLookupKeys: input.threadRouteAccountLookupKeys,
      fallbackOwnerMemberId: activeSenderMemberId,
      initialGroupDisplayName: input.initialGroupDisplayName,
      linqService: messageEvent.data.service ?? null,
      mailboxDedupeKey: input.event.event_id,
      occurredAt: new Date(occurredAt),
      participantMemberIds: pendingSetupParticipantMemberIds,
      preparedPendingGroupSetup: input.preparedPendingGroupSetup,
      preparedCreation: input.preparedThreadContainerCreation,
      preparedDeliveryRoute: input.preparedThreadDeliveryRoute,
      recoveredRecipientPhoneLookupKey: lineState.phoneNumberLookupKey,
      incomingRecipientPhoneLookupKeys: input.threadRouteAccountLookupKeys,
      recipientPhoneLookupKeys: pendingSetupRecipientPhoneLookupKeys,
      requiredPendingSetupCandidateId,
      senderMemberId: activeSenderMemberId,
      threadId: summary.chatId,
      tx: input.prisma,
    });
    pendingSetupResolution = preparedResult.pendingSetupResolution;
    if (preparedResult.kind !== "ensured") {
      if (
        preparedResult.pendingSetupResolution
          === "recipient_line_unmanaged"
      ) {
        return ignored("recipient-line-unmanaged", senderIdentityMatch);
      }
      // A concurrent setup claimant may have committed this route while the
      // row lock was held. The canonical re-read below decides whether this
      // distinct message can append to that winner.
    } else {
      const ensureResult = preparedResult.ensure;
      if (!ensureResult.created) {
        // This branch began from an observed-absent route and therefore has
        // only creation material. An existing winner requires its own
        // delivery-route package and mailbox-root prewarm in a fresh attempt.
        throw hostedOnboardingError({
          code: "HOSTED_THREAD_ROUTE_PREPARATION_REQUIRED",
          httpStatus: 503,
          message: "Hosted thread delivery-route preparation is required.",
          retryable: true,
        });
      }
      routeEnsured = true;
      createdContainerMemberId = ensureResult.containerMemberId;
      demotedMailboxConsumedAt = ensureResult.demotedMailboxConsumedAt;
    }
  } catch (error) {
    if (
      !isHostedOnboardingError(error)
      || !HOSTED_LINQ_GROUP_PROVISION_UNAVAILABLE_ERROR_CODES.has(error.code)
    ) {
      throw error;
    }
    // A concurrent first message may have bound this thread while this webhook
    // was in flight (pooled lines allow two members of the same group to race).
    // Fall through to the re-read and converge on the committed route instead
    // of dropping an authorized inbound; a missing route still fails closed.
  }

  const withNextRequiredPendingSetupCandidateId = (
    plan: HostedOnboardingLinqDirectPlan,
  ): HostedOnboardingLinqDirectPlan =>
    pendingSetupResolution === "invalid_payload"
      && requiredPendingSetupCandidateId !== null
      ? {
          ...plan,
          nextRequiredPendingGroupSetupCandidateId: null,
        }
      : plan;

  const route = await readHostedThreadRouteByThreadIdentity({
    channel: "linq",
    prisma: input.prisma,
    threadId: summary.chatId,
  });
  if (!route) {
    if (
      activeSenderMemberId
      || (
        requiredPendingSetupCandidateId
        && pendingSetupResolution !== "invalid_payload"
      )
    ) {
      return ignored("provision-unavailable", senderIdentityMatch);
    }
    if (lineState.kind !== "assignable") {
      return ignored(
        inactiveSender ? "sender-inactive" : "sender-identity-unresolved",
        senderIdentityMatch,
        "group-chat-line-unavailable",
      );
    }

    // Only offer ordinary setup after the roster-authorized prepared-owner
    // path has conclusively found no route. Unknown senders use the same
    // first-contact admission gate as direct conversations.
    if (
      sender === null
      && input.requireFirstContactAdmission === true
      && input.firstContactAdmissionDecision?.kind !== "allow"
    ) {
      return withNextRequiredPendingSetupCandidateId(
        buildFirstContactAdmissionRequiredPlan({
          context: input.context,
          event: input.event,
          existingMemberActive: false,
          existingMemberMatch: senderIdentityMatch,
          participantContact,
        }),
      );
    }

    return withNextRequiredPendingSetupCandidateId(
      logHostedLinqWebhookPlannerDecisionAndReturn(
        buildGroupSetupRequiredResponse({
          chatId: summary.chatId,
          messageId: summary.messageId,
          occurredAt,
          ...(sender === null
            && participantContact.kind === "email"
            && isHostedLinqIMessageService(messageEvent.data.service)
              ? { participantEmail: participantContact.value }
              : {}),
          recipientPhone: incomingRecipientPhone,
          sourceEventId: input.event.event_id,
        }),
        buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
          existingMemberActive: false,
          existingMemberMatch: senderIdentityMatch,
          reason: inactiveSender
            ? "sender-inactive"
            : "sender-identity-unresolved",
          routeStage: "new-group-setup-planned",
        }),
      ),
    );
  }

  const plan = routeEnsured
    ? await planHostedLinqExplicitThreadRouteWebhook({
      preparedGameInvite: input.preparedGameInvite,
      inactiveRoster: input.inactiveRoster,
        ...(input.affirmativeReaction ? { affirmativeReaction: true } : {}),
        accountLookupKey,
        context: input.context,
        event: input.event,
        prisma: input.prisma,
        ...(activeSenderMemberId
          ? { resolvedParticipantMemberId: activeSenderMemberId }
          : {}),
        route,
        sourceMailboxConsumedAt: demotedMailboxConsumedAt,
      })
    : await planHostedLinqExistingThreadRouteWebhook({
      preparedGameInvite: input.preparedGameInvite,
      inactiveRoster: input.inactiveRoster,
        ...(input.affirmativeReaction ? { affirmativeReaction: true } : {}),
        accountLookupKey,
        accountLookupKeys: input.threadRouteAccountLookupKeys,
        context: input.context,
        event: input.event,
        preparedDeliveryRoute: [
          input.preparedThreadDeliveryRoute,
          input.preparedThreadContainerCreation,
        ].find((prepared) =>
          prepared?.containerMemberId === route.containerMemberId
        ),
        prisma: input.prisma,
        ...(activeSenderMemberId
          ? { resolvedParticipantMemberId: activeSenderMemberId }
          : {}),
        route,
      });
  if (createdContainerMemberId && route.containerMemberId === createdContainerMemberId) {
    return withNextRequiredPendingSetupCandidateId({
      ...plan,
      postCommitGroupRosterReconciles: [
        ...(plan.postCommitGroupRosterReconciles ?? []),
        {
          chatId: summary.chatId,
          containerMemberId: route.containerMemberId,
        },
      ],
    });
  }

  return withNextRequiredPendingSetupCandidateId(plan);
}

async function planHostedLinqDailyQuotaAdmissionDenied(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  dailyState: HostedLinqDailyState | null;
  dailyTextLimit: number;
  event: HostedLinqWebhookEvent;
  logDetails: HostedOnboardingStructuredLogDetails;
  memberId: string;
  routeAuthority?: HostedLinqThreadRouteEgressAuthority | null;
  routeStages: {
    dailyQuotaReached: string;
    dailyQuotaReply: string;
  };
}): Promise<HostedOnboardingLinqDirectPlan | null> {
  const dailyState = input.dailyState;
  if (!dailyState) {
    return null;
  }

  if (dailyState.inboundCount > input.dailyTextLimit) {
    if (dailyState.quotaReplySentAt) {
      return buildHostedLinqIgnoredPlan(input.event, input.context, {
        ...input.logDetails,
        dailyInboundCount: dailyState.inboundCount,
        reason: "daily-quota-reached",
        routeStage: input.routeStages.dailyQuotaReached,
      });
    }

    return logHostedLinqWebhookPlannerDecisionAndReturn(
      buildQuotaReplyResponse({
        chatId: input.context.summary.chatId,
        dailyTextLimit: input.dailyTextLimit,
        memberId: input.memberId,
        messageId: input.context.summary.messageId,
        occurredAt: input.context.occurredAt,
        routeAuthority: input.routeAuthority ?? null,
        sourceEventId: input.event.event_id,
      }),
      buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
        ...input.logDetails,
        dailyInboundCount: dailyState.inboundCount,
        reason: "sent-daily-quota-reply",
        routeStage: input.routeStages.dailyQuotaReply,
      }),
    );
  }

  return null;
}

function buildFirstContactAdmissionRequiredPlan(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  existingMemberActive: boolean;
  existingMemberMatch: HostedLinqExistingMemberMatch;
  participantContact: HostedLinqParticipantContact;
}): HostedOnboardingLinqDirectPlan {
  return logHostedLinqWebhookPlannerDecisionAndReturn(
    {
      ...buildActiveMemberDirectPlan({
        desiredSideEffects: [],
        response: {
          ignored: true,
          ok: true,
          reason: "first-contact-admission-required",
        },
      }),
      firstContactAdmissionParticipantContact: input.participantContact,
      firstContactAdmissionRequest: buildHostedLinqFirstContactAdmissionRequest(input),
    },
    buildHostedLinqWebhookPlannerDetails(input.event, input.context, {
      existingMemberActive: input.existingMemberActive,
      existingMemberMatch: input.existingMemberMatch,
      reason: "first-contact-admission-required",
      routeStage: "first-contact-admission-required",
    }),
  );
}

export function buildHostedLinqFirstContactAdmissionRequest(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  event: HostedLinqWebhookEvent;
  participantContact: HostedLinqParticipantContact;
}): HostedLinqFirstContactAdmissionRequest {
  const text = buildHostedLinqFirstContactAdmissionText(
    input.context.messageEvent.data.message.parts,
  );
  return {
    eventId: input.event.event_id,
    participantContactKind: input.participantContact.kind,
    partTypes: buildHostedLinqFirstContactAdmissionPartTypes(input.context.messageEvent.data.message.parts),
    service: normalizeHostedLinqFirstContactAdmissionService(input.context.messageEvent.data.service),
    text: text.value,
    textWasTruncated: text.truncated,
  };
}

function buildHostedLinqFirstContactAdmissionPartTypes(
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"],
): string[] {
  return parts.map((part) => part.type);
}

function buildHostedLinqFirstContactAdmissionText(
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"],
): { truncated: boolean; value: string | null } {
  const normalized = parts
    .filter((part) =>
      part.type === "text"
      || part.type === "link"
      || part.type === "imessage_app"
    )
    .map((part) => part.type === "imessage_app"
      ? normalizeNullableString(part.fallback_text) ?? ""
      : normalizeNullableString(part.value) ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
  const text = normalized
    .slice(0, HOSTED_LINQ_FIRST_CONTACT_ADMISSION_TEXT_MAX_CHARS)
    .trim();

  return {
    truncated:
      normalized.length > HOSTED_LINQ_FIRST_CONTACT_ADMISSION_TEXT_MAX_CHARS,
    value: text.length > 0 ? text : null,
  };
}

function normalizeHostedLinqFirstContactAdmissionService(
  value: string | null | undefined,
): HostedLinqFirstContactAdmissionRequest["service"] {
  const normalized = value?.trim().toLowerCase() ?? "";
  return HOSTED_LINQ_FIRST_CONTACT_ADMISSION_SERVICES.has(normalized)
    ? normalized as HostedLinqFirstContactAdmissionRequest["service"]
    : "unknown";
}

function buildHostedLinqThreadRouteEgressAuthority(input: {
  accountLookupKey?: string | null;
  route: HostedThreadRouteSnapshot;
  threadId: string;
}): HostedLinqThreadRouteEgressAuthority {
  return {
    ...(input.accountLookupKey ? { accountLookupKey: input.accountLookupKey } : {}),
    channel: "linq",
    containerMemberId: input.route.containerMemberId,
    threadId: input.threadId,
  };
}

function resolveHostedLinqExistingMemberMatch(input: {
  existingHomeLinqChatLookupPresent: boolean;
  existingMemberLookup: HostedLinqIdentityCoreCandidate | null;
  existingPendingLinqContactLookupPresent: boolean;
}): HostedLinqExistingMemberMatch {
  if (input.existingMemberLookup) {
    return input.existingMemberLookup.identityMatch;
  }

  if (input.existingHomeLinqChatLookupPresent) {
    return "home-linq-chat";
  }

  if (input.existingPendingLinqContactLookupPresent) {
    return "pending-contact";
  }

  return "none";
}

function resolveHostedLinqHomeLineRouteBindingAuthority(input: {
  existingMemberMatch: HostedLinqExistingMemberMatch;
  participantContact: HostedLinqParticipantContact;
}): HostedLinqHomeLineRouteBindingAuthority | null {
  if (
    input.existingMemberMatch === "phone-identity"
    || input.existingMemberMatch === "linq-email-handle"
    || input.existingMemberMatch === "verified-email"
  ) {
    return {
      kind: "member-identity",
    };
  }

  if (input.existingMemberMatch === "home-linq-chat") {
    return {
      kind: "home-linq-chat",
    };
  }

  if (input.existingMemberMatch === "pending-contact") {
    return {
      contact: input.participantContact,
      kind: "pending-contact",
    };
  }

  return null;
}

function buildHostedLinqIgnoredPlan(
  event: HostedLinqWebhookEvent,
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>,
  details: HostedOnboardingStructuredLogDetails & { reason: string },
  responseReason = details.reason,
): HostedOnboardingLinqDirectPlan {
  return logHostedLinqWebhookPlannerDecisionAndReturn(
    buildIgnoredLinqWebhookPlan(responseReason),
    buildHostedLinqWebhookPlannerDetails(event, context, details),
  );
}

function buildHostedLinqWebhookPlannerDetails(
  event: HostedLinqWebhookEvent,
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>,
  details: HostedOnboardingStructuredLogDetails,
): HostedOnboardingStructuredLogDetails {
  return {
    eventIdSuffix: toHostedOnboardingLogIdSuffix(event.event_id),
    existingMemberMatch: "none",
    linqChatPresent: context.summary.chatId.trim().length > 0,
    linqContactKind: context.participantContact?.kind ?? "none",
    linqIsFromMe: context.summary.isFromMe,
    linqRecipientPhonePresent: Boolean(context.recipientPhoneNumber),
    linqService: context.messageEvent.data.service ?? null,
    routeStage: "unknown",
    ...details,
  };
}

function logHostedLinqWebhookPlannerDecisionAndReturn<T extends HostedOnboardingLinqDirectPlan>(
  plan: T,
  details: HostedOnboardingStructuredLogDetails,
): T {
  const plannerResultLog = sanitizeHostedOnboardingPlannerResultForLog(plan.response);
  console.info("Hosted Linq webhook planner decision.", {
    ...sanitizeHostedOnboardingStructuredLogDetails(details),
    desiredSideEffectCount: plan.desiredSideEffects.length,
    ...plannerResultLog,
    wakeHandoffCount: plan.wakeHandoffs?.length ?? 0,
  });

  return plan;
}

function sanitizeHostedOnboardingPlannerResultForLog(
  result: HostedOnboardingLinqDirectPlan["response"],
): HostedOnboardingStructuredLogDetails {
  return {
    duplicate: Boolean(result.duplicate),
    ignored: Boolean(result.ignored),
    ok: result.ok,
    responseReason: sanitizeHostedOnboardingPlannerLogValue(result.reason),
  };
}

function sanitizeHostedOnboardingPlannerLogValue(
  value: string | null | undefined,
): HostedOnboardingStructuredLogValue {
  return value ?? null;
}

function requireHostedLinqSourceMessageLookupKey(messageId: string): string {
  const lookupKey = createHostedLinqMessageLookupKey(messageId);
  if (!lookupKey) {
    throw new ContractValidationError("Hosted Linq message id must produce a source lookup key.");
  }
  return lookupKey;
}

export function buildHostedLinqConversationWakeForMailbox(input: {
  accountLookupKey?: string | null;
  eventId: string;
  groupParticipantAdded?: true;
  groupReactionContext?: string;
  linqMessage: Omit<HostedExecutionLinqConversationMessage, "parts">;
  occurredAt: string;
  participantContact: HostedLinqParticipantIdentity;
  rawParts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"];
  routeAuthority?: HostedLinqThreadRouteEgressAuthority | null;
  senderMemberId?: string;
  userId: string;
}): ReturnType<typeof buildHostedExecutionLinqConversationMessageWake> {
  const wakeInput: Parameters<typeof buildHostedExecutionLinqConversationMessageWake>[0] = {
    ...(input.accountLookupKey === undefined
      ? {}
      : { accountLookupKey: input.accountLookupKey }),
    eventId: input.eventId,
    ...(input.groupParticipantAdded ? { groupParticipantAdded: true } : {}),
    ...(input.groupReactionContext
      ? { groupReactionContext: input.groupReactionContext }
      : {}),
    linqMessage: {
      ...input.linqMessage,
      parts: buildHostedLinqMailboxParts(input.rawParts, "normal"),
    },
    occurredAt: input.occurredAt,
    contactKind: input.participantContact.kind,
    contactLookupKey: input.participantContact.lookupKey,
    ...(input.participantContact.kind === "phone"
      ? { phoneLookupKey: input.participantContact.lookupKey }
      : {}),
    ...(input.routeAuthority ? { routeAuthority: input.routeAuthority } : {}),
    ...(input.senderMemberId ? { senderMemberId: input.senderMemberId } : {}),
    userId: input.userId,
  };
  const fullWake = buildHostedExecutionLinqConversationMessageWake(wakeInput);
  if (serializedHostedLinqWakeBytes(fullWake) <= HOSTED_LINQ_CONVERSATION_WAKE_INLINE_TARGET_BYTES) {
    return fullWake;
  }

  const compactWake = buildHostedExecutionLinqConversationMessageWake({
    ...wakeInput,
    linqMessage: {
      ...input.linqMessage,
      parts: buildHostedLinqMailboxParts(input.rawParts, "compact"),
    },
  });
  if (serializedHostedLinqWakeBytes(compactWake) <= HOSTED_LINQ_CONVERSATION_WAKE_INLINE_TARGET_BYTES) {
    return compactWake;
  }

  return buildHostedExecutionLinqConversationMessageWake({
    ...wakeInput,
    linqMessage: {
      ...input.linqMessage,
      parts: buildMinimalHostedLinqMailboxParts(input.rawParts),
    },
  });
}

type HostedLinqMailboxPartCompactionMode = "normal" | "compact";

type HostedLinqMailboxTextPartBuildResult = {
  omittedParts: number;
  part: HostedExecutionLinqConversationMessagePart | null;
  truncatedContent: boolean;
};

type HostedLinqMailboxAttachmentPartsBuildResult = {
  omittedParts: number;
  parts: HostedExecutionLinqConversationMessagePart[];
};

function buildHostedLinqMailboxParts(
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"],
  mode: HostedLinqMailboxPartCompactionMode,
): HostedExecutionLinqConversationMessagePart[] {
  const textPart = buildHostedLinqMailboxTextPart(parts, mode);
  const attachmentParts = buildHostedLinqMailboxAttachmentParts(parts, mode);
  const mailboxParts = [
    ...(textPart.part ? [textPart.part] : []),
    ...attachmentParts.parts,
  ];
  const omittedParts = textPart.omittedParts + attachmentParts.omittedParts;

  if (omittedParts > 0 || textPart.truncatedContent || mode === "compact") {
    return appendHostedLinqStagingNote(mailboxParts, {
      mode,
      omittedAttachmentParts: attachmentParts.omittedParts,
      omittedParts,
      omittedTextParts: textPart.omittedParts,
      truncatedContent: textPart.truncatedContent,
    });
  }

  return mailboxParts;
}

function isHostedLinqMessageReactionEligible(input: {
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"];
  service: string | null;
}): boolean {
  return input.service?.trim().toLowerCase() === "imessage"
    && input.parts.length === 1;
}

function buildHostedLinqMailboxTextPart(
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"],
  mode: HostedLinqMailboxPartCompactionMode,
): HostedLinqMailboxTextPartBuildResult {
  const textValues: string[] = [];
  let textBudget = mode === "compact"
    ? HOSTED_LINQ_COMPACT_TEXT_BUDGET_CHARS
    : HOSTED_LINQ_TEXT_PART_MAX_CHARS;
  let omittedParts = 0;
  let truncatedContent = false;

  for (const part of parts) {
    if (
      part.type !== "text"
      && part.type !== "link"
      && part.type !== "imessage_app"
    ) {
      continue;
    }

    const value = part.type === "imessage_app"
      ? normalizeNullableString(part.fallback_text) ?? "[iMessage app]"
      : normalizeNullableString(part.value);
    if (!value) {
      continue;
    }

    const separatorBudget = textValues.length > 0 ? 1 : 0;
    const available = textBudget - separatorBudget;
    if (available <= 0) {
      omittedParts += 1;
      truncatedContent = true;
      continue;
    }

    const truncated = truncateHostedLinqPartText(value, available);
    if (truncated.truncated) {
      truncatedContent = true;
    }

    if (!truncated.value) {
      omittedParts += 1;
      continue;
    }

    textValues.push(truncated.value);
    textBudget = Math.max(0, textBudget - separatorBudget - truncated.value.length);
  }

  const text = textValues.join("\n");

  return {
    omittedParts,
    part: text
      ? {
          type: "text",
          value: text,
        }
      : null,
    truncatedContent,
  };
}

function buildHostedLinqMailboxAttachmentParts(
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"],
  mode: HostedLinqMailboxPartCompactionMode,
): HostedLinqMailboxAttachmentPartsBuildResult {
  const maxAttachmentParts = mode === "compact"
    ? Math.min(16, HOSTED_LINQ_MESSAGE_MAX_PARTS)
    : HOSTED_LINQ_MESSAGE_MAX_PARTS;
  const attachmentParts: HostedExecutionLinqConversationMessagePart[] = [];
  let omittedParts = 0;

  for (const part of parts) {
    if (part.type !== "media" && part.type !== "voice_memo") {
      continue;
    }

    if (attachmentParts.length >= maxAttachmentParts) {
      omittedParts += 1;
      continue;
    }

    attachmentParts.push({
      ...(part.attachment_id === undefined
        ? {}
        : { attachmentId: truncateHostedLinqScalar(part.attachment_id, HOSTED_LINQ_ATTACHMENT_ID_MAX_CHARS) }),
      ...(mode === "compact" || part.filename === undefined
        ? {}
        : { fileName: truncateHostedLinqScalar(part.filename, HOSTED_LINQ_ATTACHMENT_FILE_NAME_MAX_CHARS) }),
      ...(part.mime_type === undefined
        ? {}
        : { mimeType: truncateHostedLinqScalar(part.mime_type, HOSTED_LINQ_ATTACHMENT_MIME_TYPE_MAX_CHARS) }),
      ...(part.size === undefined ? {} : { size: normalizeHostedLinqPartSize(part.size) }),
      type: part.type,
      // Do not persist signed attachment URLs in canonical mailbox payloads.
    });
  }

  return {
    omittedParts,
    parts: attachmentParts,
  };
}

function buildMinimalHostedLinqMailboxParts(
  parts: HostedLinqMessageReceivedEvent["data"]["message"]["parts"],
): HostedExecutionLinqConversationMessagePart[] {
  const text = parts
    .filter((part) =>
      part.type === "text"
      || part.type === "link"
      || part.type === "imessage_app"
    )
    .map((part) => part.type === "imessage_app"
      ? normalizeNullableString(part.fallback_text) ?? "[iMessage app]"
      : normalizeNullableString(part.value) ?? "")
    .filter(Boolean)
    .join("\n")
    .slice(0, HOSTED_LINQ_COMPACT_TEXT_BUDGET_CHARS);
  const attachmentCount = parts.filter((part) => part.type === "media" || part.type === "voice_memo").length;
  const note = [
    "Internal staging note: this Linq message exceeded hosted mailbox staging limits and was compacted before assistant processing.",
    attachmentCount > 0
      ? `Attachment descriptors may be incomplete; original attachment count: ${attachmentCount}.`
      : null,
  ].filter((line): line is string => line !== null).join(" ");

  return [
    ...(text
      ? [{ type: "text", value: text } satisfies HostedExecutionLinqConversationMessagePart]
      : []),
    {
      type: HOSTED_LINQ_STAGING_NOTE_PART_TYPE,
      value: note,
    },
  ];
}

function appendHostedLinqStagingNote(
  parts: HostedExecutionLinqConversationMessagePart[],
  input: {
    mode: HostedLinqMailboxPartCompactionMode;
    omittedAttachmentParts?: number;
    omittedParts: number;
    omittedTextParts?: number;
    truncatedContent: boolean;
  },
): HostedExecutionLinqConversationMessagePart[] {
  const details = [
    input.mode === "compact" ? "payload was compacted" : null,
    input.omittedTextParts && input.omittedTextParts > 0
      ? `${input.omittedTextParts} text/link part(s) omitted`
      : null,
    input.omittedAttachmentParts && input.omittedAttachmentParts > 0
      ? `${input.omittedAttachmentParts} attachment descriptor(s) omitted`
      : null,
    input.omittedParts > 0 && !input.omittedTextParts && !input.omittedAttachmentParts
      ? `${input.omittedParts} part(s) omitted`
      : null,
    input.truncatedContent ? "some content truncated" : null,
  ].filter((detail): detail is string => detail !== null);

  if (details.length === 0) {
    return parts;
  }

  return [
    ...parts,
    {
      type: HOSTED_LINQ_STAGING_NOTE_PART_TYPE,
      value: `Internal staging note: ${details.join("; ")}.`,
    },
  ];
}

function serializedHostedLinqWakeBytes(
  wake: ReturnType<typeof buildHostedExecutionLinqConversationMessageWake>,
): number {
  return new TextEncoder().encode(JSON.stringify(wake)).byteLength;
}

async function resolveAndLockHostedThreadContainerInboundParticipantTx(input: {
  context: ReturnType<typeof resolveHostedOnboardingLinqMessageContext>;
  prisma: Prisma.TransactionClient;
  resolvedParticipantMemberId?: string;
}): Promise<VerifiedHostedLinqInboundParticipant | null> {
  const { messageEvent, participantContact, summary } = input.context;
  if (
    summary.isFromMe
    || messageEvent.data.message.parts.length === 0
    || !participantContact
    || shouldIgnoreHostedLinqForLocalInboundGuard({
      isFromMe: summary.isFromMe,
      participantContact,
    })
  ) {
    return null;
  }

  const verifiedInboundParticipant =
    await resolveHostedThreadContainerInboundParticipantTx({
      participantContact,
      prisma: input.prisma,
      resolvedParticipantMemberId: input.resolvedParticipantMemberId,
    });
  if (!verifiedInboundParticipant) {
    return null;
  }

  await lockHostedMemberRow(
    input.prisma,
    verifiedInboundParticipant.memberId,
  );
  return verifiedInboundParticipant;
}

async function resolveHostedThreadContainerInboundParticipantTx(input: {
  participantContact: HostedLinqParticipantContact;
  prisma: Prisma.TransactionClient;
  resolvedParticipantMemberId?: string;
}): Promise<VerifiedHostedLinqInboundParticipant | null> {
  const participantMemberId = input.resolvedParticipantMemberId ?? (
    input.participantContact.kind === "phone"
      ? (await lookupHostedMemberIdentityByPhoneNumberForLinqWebhook({
          phoneNumber: input.participantContact.value,
          prisma: input.prisma,
        }))?.core.id
      : (await lookupHostedMemberByVerifiedEmailAddress({
          address: input.participantContact.value,
          prisma: input.prisma,
        }))?.core.id
  ) ?? null;
  if (!participantMemberId) {
    return null;
  }

  return {
    contact: input.participantContact,
    memberId: participantMemberId,
  };
}

function hostedLinqGroupRosterUnavailable() {
  return hostedOnboardingError({
    code: "HOSTED_LINQ_GROUP_ROSTER_UNAVAILABLE",
    httpStatus: 502,
    message: "Linq group roster authority is temporarily unavailable.",
    retryable: true,
  });
}

async function renewHostedThreadContainerParticipantAccessFromRosterTx(input: {
  observation?: HostedLinqChatRosterObservation | null;
  containerMemberId: string;
  prisma: Prisma.TransactionClient;
  verifiedInboundParticipant: VerifiedHostedLinqInboundParticipant | null;
}): Promise<void> {
  const participant = input.verifiedInboundParticipant;
  if (!participant) return;

  const lookup = participant.contact.kind === "phone"
    ? await lookupHostedMemberIdentityByPhoneNumberForLinqWebhook({
        phoneNumber: participant.contact.value,
        prisma: input.prisma,
      })
    : await lookupHostedMemberByVerifiedEmailAddress({
        address: participant.contact.value,
        prisma: input.prisma,
      });
  if (lookup?.core.id !== participant.memberId) return;
  const activeParticipant = await input.prisma.hostedMember.findFirst({
    select: { id: true },
    where: { ...activeHostedMemberAccessWhere(), id: participant.memberId },
  });
  if (!activeParticipant) return;

  const observation = input.observation;
  if (observation === undefined) {
    throw hostedOnboardingError({
      code: "HOSTED_THREAD_ROUTE_PREPARATION_REQUIRED",
      details: { preparationTarget: "inactive_linq_roster" },
      httpStatus: 503,
      message: "Current Linq roster evidence is required.",
      retryable: true,
    });
  }
  if (!observation) throw hostedLinqGroupRosterUnavailable();
  const senderLookupKeys = new Set(createHostedLinqParticipantContactLookupKeyReadCandidates(participant.contact));
  const senderPresent = observation.handles.some(handle => {
    if (handle.isMe || (handle.status && handle.status.trim().toLowerCase() !== "active")) return false;
    const contact = createHostedLinqParticipantContact({
      kind: handle.handle.includes("@") ? "email" : "phone", value: handle.handle,
    });
    return contact !== null && createHostedLinqParticipantContactLookupKeyReadCandidates(contact)
      .some(key => senderLookupKeys.has(key));
  });
  if (!senderPresent) {
    if (observation.handlesComplete && observation.handles.length > 0) return;
    throw hostedLinqGroupRosterUnavailable();
  }
  await observeHostedThreadContainerRosterParticipantTx({
    containerMemberId: input.containerMemberId,
    handleLookupKey: participant.contact.lookupKey,
    now: new Date(),
    observedAt: observation.observedAt,
    participantMemberId: participant.memberId,
    prisma: input.prisma,
  });
}

async function lookupHostedMemberIdentityByPhoneNumberForLinqWebhook(input: {
  phoneNumber: string;
  prisma: Prisma.TransactionClient;
}): Promise<Awaited<ReturnType<typeof lookupHostedMemberIdentityByPhoneNumber>>> {
  try {
    return await lookupHostedMemberIdentityByPhoneNumber(input);
  } catch (error) {
    if (isLocalHostedDomainRootAuthorityMismatch(error)) {
      return null;
    }

    throw error;
  }
}

function isLocalHostedDomainRootAuthorityMismatch(error: unknown): boolean {
  return (
    process.env.HOSTED_CRYPTO_ENV === "local"
    && error instanceof Error
    && error.message === "Hosted domain root envelope authority signature verification failed."
  );
}

// Locked recheck for groups only: markers are never written for 1:1 chats,
// so the direct reply path skips the read.
async function assertHostedLinqMessageChatNotLeftTx(input: {
  messageEvent: HostedLinqMessageReceivedEvent;
  prisma: Prisma.TransactionClient;
}): Promise<void> {
  if (isHostedLinqDirectChatAttested(input.messageEvent)) return;
  await assertHostedLinqGroupNotLeft({ chatId: input.messageEvent.data.chat_id, prisma: input.prisma });
}

function isHostedLinqGroupChat(messageEvent: HostedLinqMessageReceivedEvent): boolean {
  return messageEvent.data.chat?.is_group === true;
}

function isHostedLinqDirectChatAttested(
  messageEvent: HostedLinqMessageReceivedEvent,
): boolean {
  return messageEvent.data.chat?.is_group === false;
}

function resolveHostedLinqThreadIsDirect(
  messageEvent: HostedLinqMessageReceivedEvent,
): boolean | null {
  const isGroup = messageEvent.data.chat?.is_group;
  return typeof isGroup === "boolean" ? !isGroup : null;
}

async function readRetryableUnsentFallbackRecipientPhone(input: {
  bindingResult: HostedLinqHomeLineRouteBindingResult;
  existingMemberActive: boolean;
  memberId: string | null;
  onboardingLinkSentAt: Date | null;
  prisma: Prisma.TransactionClient;
  routingState?: HostedMemberRoutingStateSnapshot | null;
}): Promise<string | null> {
  if (
    input.bindingResult.kind !== "redirect_to_home"
    || input.existingMemberActive
    || input.onboardingLinkSentAt
    || !input.memberId
  ) {
    return null;
  }

  const routeAuthority = readHostedLinqHomeLineAuthority(
    input.routingState === undefined
      ? await readHostedMemberRoutingState({
          memberId: input.memberId,
          prisma: input.prisma,
        })
      : input.routingState,
  );
  const fallbackRecipientPhone = normalizePhoneNumber(input.bindingResult.homeRecipientPhone);
  if (
    !fallbackRecipientPhone
    || routeAuthority.kind !== "bare"
    || routeAuthority.recipientPhone !== fallbackRecipientPhone
  ) {
    return null;
  }

  return fallbackRecipientPhone;
}

function truncateHostedLinqPartText(value: string, maxChars: number): {
  truncated: boolean;
  value: string;
} {
  if (maxChars <= 0) {
    return {
      truncated: true,
      value: "",
    };
  }
  if (value.length <= maxChars) {
    return {
      truncated: false,
      value,
    };
  }

  const suffix = "... [truncated]";
  return {
    truncated: true,
    value: `${value.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`,
  };
}

function truncateHostedLinqScalar(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  if (!normalized) {
    return null;
  }
  return normalized.length <= maxChars
    ? normalized
    : normalized.slice(0, maxChars);
}

function normalizeHostedLinqPartSize(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}
