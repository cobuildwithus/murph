import "server-only";

import { HOSTED_STRIPE_WEBHOOK_EVENT_TYPES } from "@murphai/hosted-execution/provider-webhook-events";
import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";

import { isHostedOnboardingError } from "./errors";
import { logHostedOnboardingDiagnostic } from "./logging";
import { scheduleHostedStripeMissedWebhookBatchAlert } from "./stripe-alert-email";
import { recordHostedStripeEvent } from "./stripe-event-reconciliation";
import { startHostedStripeWebhookReconciliationWorkflow } from "./stripe-webhook-workflow-start";

/**
 * Stripe normally delivers within seconds. An event still unrecorded after
 * this grace was missed, whatever the cause: a missing subscription, a
 * rejected signature, an outage or a disabled endpoint.
 */
export const HOSTED_STRIPE_EVENT_BACKFILL_GRACE_MS = 5 * 60_000;
/** Each minute looks back this far, so a short cron outage loses nothing. */
export const HOSTED_STRIPE_EVENT_BACKFILL_RECENT_MS = 60 * 60_000;
/** Once an hour, at this UTC minute, it looks back over Stripe's retry window. */
export const HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MINUTE = 47;
export const HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MS = 3 * 24 * 60 * 60_000;

// Stripe accepts at most 20 types per list request.
const STRIPE_EVENT_TYPES_PER_LIST = 20;
const STRIPE_EVENT_PAGE_LIMIT = 10;

export type HostedStripeEventBackfillResult =
  | { kind: "skipped" }
  | { kind: "complete"; listed: number; recoveredEventIds: string[]; truncated: boolean };

/**
 * Production's safety net for every handled event type: list what Stripe
 * created, record any event Murph never received in the same pointer receipt
 * the webhook writes, and start its reconciliation. Live mode only: a test
 * account is shared by every local and preview stack, so its events are not
 * all this deployment's to process.
 */
export async function backfillMissedHostedStripeEvents(input: {
  now?: Date;
  prisma: PrismaClient;
  readStripe: () => { stripe: Stripe; stripeLiveMode: boolean };
}): Promise<HostedStripeEventBackfillResult> {
  const now = input.now ?? new Date();
  const { stripe, stripeLiveMode } = input.readStripe();
  if (!stripeLiveMode) {
    return { kind: "skipped" };
  }

  const lookbackMs = now.getUTCMinutes() === HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MINUTE
    ? HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MS
    : HOSTED_STRIPE_EVENT_BACKFILL_RECENT_MS;
  const { events, truncated } = await listStripeEvents({
    createdAfter: toStripeSeconds(now.getTime() - lookbackMs),
    createdBefore: toStripeSeconds(now.getTime() - HOSTED_STRIPE_EVENT_BACKFILL_GRACE_MS),
    stripe,
  });
  if (truncated) {
    logHostedOnboardingDiagnostic("hosted-onboarding.stripe-event-backfill", {
      kind: "truncated",
      listed: events.length,
    });
  }

  const recorded = new Set((await input.prisma.hostedStripeEvent.findMany({
    select: { eventId: true },
    where: { eventId: { in: events.map((event) => event.id) } },
  })).map((receipt) => receipt.eventId));
  const recovered: Stripe.Event[] = [];
  // Oldest first, the order Stripe would have delivered them in.
  for (const event of events.filter((candidate) => !recorded.has(candidate.id))
    .sort((left, right) => left.created - right.created)) {
    try {
      if ((await recordHostedStripeEvent({ event, prisma: input.prisma })).duplicate) {
        // The webhook won the race; its receipt owns the retries.
        continue;
      }
      recovered.push(event);
      await startHostedStripeWebhookReconciliationWorkflow({ eventId: event.id });
    } catch (error) {
      // A recorded receipt is retried by the minute sweep even if its
      // workflow did not start, so one failure never blocks the rest.
      logHostedOnboardingDiagnostic("hosted-onboarding.stripe-event-backfill", {
        kind: "event_failed",
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
        stripeType: event.type,
      });
    }
  }

  if (recovered.length > 0) {
    logHostedOnboardingDiagnostic("hosted-onboarding.stripe-event-backfill", {
      kind: "events_recovered",
      recovered: recovered.length,
    });
    scheduleHostedStripeMissedWebhookBatchAlert({
      events: recovered.map((event) => ({ id: event.id, type: event.type })),
      livemode: stripeLiveMode,
    });
  }
  return {
    kind: "complete",
    listed: events.length,
    recoveredEventIds: recovered.map((event) => event.id),
    truncated,
  };
}

async function listStripeEvents(input: {
  createdAfter: number;
  createdBefore: number;
  stripe: Stripe;
}): Promise<{ events: Stripe.Event[]; truncated: boolean }> {
  const events: Stripe.Event[] = [];
  let truncated = false;
  for (let start = 0; start < HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.length; start += STRIPE_EVENT_TYPES_PER_LIST) {
    const types = HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.slice(start, start + STRIPE_EVENT_TYPES_PER_LIST);
    let startingAfter: string | undefined;
    for (let page = 0; ; page += 1) {
      if (page === STRIPE_EVENT_PAGE_LIMIT) {
        truncated = true;
        break;
      }
      const result = await input.stripe.events.list({
        created: { gte: input.createdAfter, lte: input.createdBefore },
        limit: 100,
        types: [...types],
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      events.push(...result.data);
      const last = result.data.at(-1);
      if (!result.has_more || !last) {
        break;
      }
      startingAfter = last.id;
    }
  }
  return { events, truncated };
}

function toStripeSeconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1000);
}
