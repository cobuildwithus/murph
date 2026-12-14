import type { HostedMailboxLane } from "@murphai/hosted-execution/runtime-control";
import type { HostedOnboardingTelegramWebhookResponse } from "./webhook-provider-telegram";
import type { HostedOnboardingLinqWebhookResponse } from "./webhook-provider-linq-types";
import type { HostedLinqThreadRouteEgressAuthority } from "../hosted-routing/thread-route-store";

// The planner proves the lane and owner from a committed mailbox row.
// A replay that skipped append must still revalidate active workspace access.
export type HostedWebhookWakeMailboxCheckpoint = {
  ensureWorkspace?: true;
  lane: HostedMailboxLane;
  laneSeq: string;
};

export type HostedWebhookPlan<TResult, TSideEffect = never> = {
  desiredSideEffects: readonly TSideEffect[];
  linqReadReceiptRouteAuthority?: HostedLinqThreadRouteEgressAuthority;
  postCommitGroupJoinConfirmationMemberIds?: readonly string[];
  postCommitPhoneCallResultRecoveryMemberIds?: readonly string[];
  postCommitSignupNotificationMemberIds?: readonly string[];
  postCommitUsageReferralIds?: readonly string[];
  response: TResult;
  wakeHandoffs?: readonly HostedWebhookWakeHandoff[];
};

export type HostedWebhookWakeHandoff = {
  conversationIsGroup?: boolean;
  groupSenderMemberId?: string | undefined;
  acceptedLinqDeliveryId?: string;
  eventId: string;
  linqChatId?: string | null;
  mailboxItemId: string;
  // Telemetry only; mailboxItemId and its checkpoint still own the actual wake.
  originalInboundMailboxItemId?: string;
  source: "linq" | "telegram";
  userId: string;
  wakeMailboxCheckpoint?: HostedWebhookWakeMailboxCheckpoint;
};

export type HostedStripeWebhookResponse = {
  duplicate?: boolean;
  ok: true;
  type: string;
};

export type HostedWebhookServiceResponse =
  | HostedOnboardingLinqWebhookResponse
  | HostedOnboardingTelegramWebhookResponse;
