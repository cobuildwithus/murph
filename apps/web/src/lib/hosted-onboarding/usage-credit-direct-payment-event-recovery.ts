import "server-only";

import {
  HostedUsageCreditPurchaseStatus,
  type HostedUsageCreditPurchase,
  type PrismaClient,
} from "@prisma/client";
import type Stripe from "stripe";

import { isHostedOnboardingError } from "./errors";
import { logHostedOnboardingDiagnostic } from "./logging";
import { requireHostedStripeApiMode } from "./runtime";
import { scheduleHostedStripeMissedWebhookAlert } from "./stripe-alert-email";
import { recordHostedStripeEvent } from "./stripe-event-reconciliation";
import { startHostedStripeWebhookReconciliationWorkflow } from "./stripe-webhook-workflow-start";
import { retrieveBoundHostedUsageCreditPaymentIntent } from "./usage-credit-saved-card-payment";
import { readHostedUsageCreditSavedCardPurchaseId } from "./usage-credit-stripe-payment-proof";

/**
 * Stripe normally delivers a saved-card payment's webhook within seconds. A
 * purchase still pending after this grace has missed its push, so the minute
 * sweep pulls the same Stripe event into the same receipt the webhook writes.
 * The grant itself still happens only in webhook reconciliation.
 */
export const HOSTED_USAGE_CREDIT_DIRECT_PAYMENT_WEBHOOK_GRACE_MS = 2 * 60_000;

const RECOVERY_BATCH_LIMIT = 20;
const EVENT_SEARCH_LEAD_SECONDS = 60;
const EVENT_SEARCH_WINDOW_SECONDS = 15 * 60;
const EVENT_SEARCH_PAGE_LIMIT = 5;

export interface HostedUsageCreditDirectPaymentEventRecoverySummary {
  checked: number;
  recoveredEventIds: string[];
}

export async function recoverMissedHostedUsageCreditDirectPaymentEvents(input: {
  now?: Date;
  prisma: PrismaClient;
}): Promise<HostedUsageCreditDirectPaymentEventRecoverySummary> {
  const now = input.now ?? new Date();
  const purchases = await input.prisma.hostedUsageCreditPurchase.findMany({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: RECOVERY_BATCH_LIMIT,
    where: {
      createdAt: {
        lte: new Date(now.getTime() - HOSTED_USAGE_CREDIT_DIRECT_PAYMENT_WEBHOOK_GRACE_MS),
      },
      status: HostedUsageCreditPurchaseStatus.payment_pending,
      stripeCheckoutSessionLookupKey: null,
      stripePaymentIntentLookupKey: { not: null },
    },
  });
  if (purchases.length === 0) {
    return { checked: 0, recoveredEventIds: [] };
  }

  const { stripe, stripeLiveMode } = requireHostedStripeApiMode();
  const recoveredEventIds: string[] = [];
  for (const purchase of purchases) {
    if (purchase.stripeLiveMode !== stripeLiveMode) {
      continue;
    }
    try {
      const eventId = await recoverPurchaseDirectPaymentEvent({
        now,
        prisma: input.prisma,
        purchase,
        stripe,
        stripeLiveMode,
      });
      if (eventId) {
        recoveredEventIds.push(eventId);
      }
    } catch (error) {
      logHostedOnboardingDiagnostic("hosted-onboarding.direct-payment-event-recovery", {
        kind: "purchase_failed",
        purchaseId: purchase.id,
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
    }
  }

  return { checked: purchases.length, recoveredEventIds };
}

async function recoverPurchaseDirectPaymentEvent(input: {
  now: Date;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
  stripe: Stripe;
  stripeLiveMode: boolean;
}): Promise<string | null> {
  const paymentIntent = await retrieveBoundHostedUsageCreditPaymentIntent({
    prisma: input.prisma,
    purchase: input.purchase,
    stripe: input.stripe,
  });
  // Only success grants. Processing stays pending, and canceled or failed
  // intents belong to the producer's own release and Checkout fallback.
  if (paymentIntent.status !== "succeeded") {
    return null;
  }

  const event = await findPaymentIntentSucceededEvent({
    paymentIntent,
    purchaseId: input.purchase.id,
    stripe: input.stripe,
    stripeLiveMode: input.stripeLiveMode,
  });
  if (!event) {
    logHostedOnboardingDiagnostic("hosted-onboarding.direct-payment-event-recovery", {
      kind: "event_not_found",
      purchaseId: input.purchase.id,
    });
    return null;
  }
  if (input.now.getTime() - event.created * 1000 < HOSTED_USAGE_CREDIT_DIRECT_PAYMENT_WEBHOOK_GRACE_MS) {
    return null;
  }

  const recorded = await recordHostedStripeEvent({ event, prisma: input.prisma });
  if (recorded.duplicate) {
    // The webhook receipt already exists and owns its own retries.
    return null;
  }

  logHostedOnboardingDiagnostic("hosted-onboarding.direct-payment-event-recovery", {
    kind: "event_recovered",
    purchaseId: input.purchase.id,
  });
  scheduleHostedStripeMissedWebhookAlert({
    eventId: event.id,
    eventType: event.type,
    livemode: event.livemode,
  });
  await startHostedStripeWebhookReconciliationWorkflow({ eventId: event.id });
  return event.id;
}

async function findPaymentIntentSucceededEvent(input: {
  paymentIntent: Stripe.PaymentIntent;
  purchaseId: string;
  stripe: Stripe;
  stripeLiveMode: boolean;
}): Promise<Stripe.Event | null> {
  const latestCharge = input.paymentIntent.latest_charge;
  const anchor = latestCharge && typeof latestCharge === "object"
    ? latestCharge.created
    : input.paymentIntent.created;
  let startingAfter: string | undefined;
  for (let page = 0; page < EVENT_SEARCH_PAGE_LIMIT; page += 1) {
    const events = await input.stripe.events.list({
      created: {
        gte: anchor - EVENT_SEARCH_LEAD_SECONDS,
        lte: anchor + EVENT_SEARCH_WINDOW_SECONDS,
      },
      limit: 100,
      type: "payment_intent.succeeded",
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const event of events.data) {
      const object = event.data.object as Stripe.PaymentIntent;
      if (
        object.id === input.paymentIntent.id &&
        event.livemode === input.stripeLiveMode &&
        readHostedUsageCreditSavedCardPurchaseId(object.metadata) === input.purchaseId
      ) {
        return event;
      }
    }
    const last = events.data.at(-1);
    if (!events.has_more || !last) {
      return null;
    }
    startingAfter = last.id;
  }
  return null;
}
