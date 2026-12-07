import { drainGameChatLifecycle } from "@/src/lib/game/chat-lifecycle";
import { requireVercelCronRequest } from "@/src/lib/hosted-execution/vercel-cron";
import { drainHostedGroupJoinOutreachSweep } from "@/src/lib/hosted-groups/group-join-outreach-drain";
import { dispatchHostedGroupSponsorshipRefills } from "@/src/lib/hosted-groups/group-sponsorship-refill-dispatch";
import { isHostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { logHostedOnboardingDiagnostic } from "@/src/lib/hosted-onboarding/logging";
import { dispatchDueHostedStripeEvents } from "@/src/lib/hosted-onboarding/stripe-event-reconciliation";
import { requireHostedStripeApiMode } from "@/src/lib/hosted-onboarding/runtime";
import { backfillMissedHostedStripeEvents } from "@/src/lib/hosted-onboarding/stripe-event-backfill";
import { checkHostedStripeWebhookSubscription } from "@/src/lib/hosted-onboarding/stripe-webhook-subscription-check";
import { releaseUnboundHostedUsageCreditReservations } from "@/src/lib/hosted-onboarding/usage-credit-purchase-account-deletion";
import { recoverMissedHostedUsageCreditStripeEvents } from "@/src/lib/hosted-onboarding/usage-credit-stripe-event-recovery";
import { getPrisma } from "@/src/lib/prisma";

export const maxDuration = 180;

export const GET = withJsonError(async (request: Request) => {
  requireVercelCronRequest(request);
  const prisma = getPrisma();
  // This is the existing minute-level hosted-onboarding sweep. Pre-member
  // outreach cannot belong to a member runtime/system mailbox, and the hourly
  // contact-card sweep is too coarse for paced backlog drainage.
  const [
    groupJoinOutreach,
    groupSponsorshipRefills,
    usageCreditReservationRelease,
    dispatchedStripeEventIds,
    usageCreditEventRecovery,
    stripeEventBackfill,
    stripeWebhookSubscription,
    gameChatLifecycle,
  ] = await Promise.all([
    // Outreach shares this sweep, so its failure must not fail a
    // billing-critical cron. The drain owns durable deferral/retry state, so
    // the next invocation retries the same row; swallowing here only keeps
    // Stripe reconciliation's own outcome reportable.
    drainHostedGroupJoinOutreachSweep({
      prisma,
      signal: request.signal,
    }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("hosted-groups.join-outreach-drain", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
    dispatchHostedGroupSponsorshipRefills({ prisma }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("hosted-groups.sponsorship-refill-dispatch", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
    releaseUnboundHostedUsageCreditReservations({ prisma }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("hosted-usage-credit.unbound-reservation-release", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
    dispatchDueHostedStripeEvents({
      prisma,
    }),
    // A usage-credit purchase settles only through its Stripe event. If the
    // push never arrives, pull that same event into the webhook receipt.
    recoverMissedHostedUsageCreditStripeEvents({ prisma }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("hosted-onboarding.usage-credit-event-recovery", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
    // Production: record any handled event the webhook never delivered.
    backfillMissedHostedStripeEvents({ prisma, readStripe: requireHostedStripeApiMode }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("hosted-onboarding.stripe-event-backfill", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
    // Hourly: the production endpoint must subscribe to every handled type.
    checkHostedStripeWebhookSubscription({ readStripe: requireHostedStripeApiMode }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("hosted-onboarding.stripe-webhook-subscription-check", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
    drainGameChatLifecycle({ prisma, signal: request.signal }).catch((error: unknown) => {
      logHostedOnboardingDiagnostic("game.chat-lifecycle-drain", {
        kind: "cron_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return { kind: "failed" as const };
    }),
  ]);

  return jsonOk({
    groupJoinOutreach,
    groupSponsorshipRefills,
    usageCreditReservationRelease,
    dispatchedStripeEventIds,
    usageCreditEventRecovery,
    stripeEventBackfill,
    stripeWebhookSubscription,
    gameChatLifecycle,
  });
});
