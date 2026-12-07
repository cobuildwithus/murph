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
import {
  decryptHostedUsageCreditPurchaseStripeField,
  HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS,
  requireHostedUsageCreditPurchasePayerMemberId,
  retrieveHostedUsageCreditStripeSession,
} from "./usage-credit-purchase-stripe";
import { retrieveBoundHostedUsageCreditPaymentIntent } from "./usage-credit-saved-card-payment";
import { readHostedUsageCreditSavedCardPurchaseId } from "./usage-credit-stripe-payment-proof";

/**
 * Stripe normally delivers a purchase's webhook within seconds. A purchase
 * still open or pending after this grace may have missed its push, so the
 * minute sweep pulls the same Stripe events into the same receipt the webhook
 * writes. Credit is still granted only by webhook reconciliation.
 */
export const HOSTED_USAGE_CREDIT_STRIPE_WEBHOOK_GRACE_MS = 2 * 60_000;

/**
 * Stripe lists events for 30 days. A miss is alerted the first time it is
 * pulled, so older rows are left to the operator instead of polled forever.
 */
const RECOVERY_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const RECOVERY_BATCH_LIMIT = 20;
const EVENT_SEARCH_LEAD_SECONDS = 60;
const EVENT_SEARCH_TRAIL_SECONDS = 15 * 60;
const EVENT_SEARCH_PAGE_LIMIT = 5;

const CHECKOUT_COMPLETE_EVENT_TYPES = [
  "checkout.session.async_payment_failed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.completed",
];

export interface HostedUsageCreditStripeEventRecoverySummary {
  checked: number;
  recoveredEventIds: string[];
}

/** The Stripe events a settled purchase's webhook would have delivered. */
interface ExpectedStripeEvents {
  objectId: string;
  types: string[];
  windowEnd: number;
  windowStart: number;
}

export async function recoverMissedHostedUsageCreditStripeEvents(input: {
  now?: Date;
  prisma: PrismaClient;
}): Promise<HostedUsageCreditStripeEventRecoverySummary> {
  const now = input.now ?? new Date();
  const purchases = await input.prisma.hostedUsageCreditPurchase.findMany({
    // Newest first, so a row that keeps failing never starves a fresh miss.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: RECOVERY_BATCH_LIMIT,
    where: {
      createdAt: {
        gte: new Date(now.getTime() - RECOVERY_LOOKBACK_MS),
        lte: new Date(now.getTime() - HOSTED_USAGE_CREDIT_STRIPE_WEBHOOK_GRACE_MS),
      },
      OR: [
        { stripeCheckoutSessionLookupKey: { not: null } },
        { stripePaymentIntentLookupKey: { not: null } },
      ],
      status: {
        in: [
          HostedUsageCreditPurchaseStatus.checkout_open,
          HostedUsageCreditPurchaseStatus.payment_pending,
        ],
      },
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
      recoveredEventIds.push(...await recoverPurchaseStripeEvents({
        now,
        prisma: input.prisma,
        purchase,
        stripe,
        stripeLiveMode,
      }));
    } catch (error) {
      logHostedOnboardingDiagnostic("hosted-onboarding.usage-credit-event-recovery", {
        kind: "purchase_failed",
        purchaseId: purchase.id,
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
    }
  }

  return { checked: purchases.length, recoveredEventIds };
}

async function recoverPurchaseStripeEvents(input: {
  now: Date;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
  stripe: Stripe;
  stripeLiveMode: boolean;
}): Promise<string[]> {
  // A purchase that fell back to Checkout follows its session, not the
  // abandoned saved-card intent.
  const expected = input.purchase.stripeCheckoutSessionLookupKey
    ? await readExpectedCheckoutSessionEvents(input)
    : await readExpectedSavedCardPaymentEvents(input);
  if (!expected) {
    return [];
  }

  const events = await listStripeEventsForObject({
    expected,
    purchaseId: input.purchase.id,
    stripe: input.stripe,
    stripeLiveMode: input.stripeLiveMode,
  });
  if (events.length === 0) {
    logHostedOnboardingDiagnostic("hosted-onboarding.usage-credit-event-recovery", {
      kind: "event_not_found",
      purchaseId: input.purchase.id,
    });
    return [];
  }

  const recovered: string[] = [];
  // Oldest first, the order Stripe would have delivered them in.
  for (const event of [...events].sort((left, right) => left.created - right.created)) {
    if (input.now.getTime() - event.created * 1000 < HOSTED_USAGE_CREDIT_STRIPE_WEBHOOK_GRACE_MS) {
      continue;
    }
    const recorded = await recordHostedStripeEvent({ event, prisma: input.prisma });
    if (recorded.duplicate) {
      // The webhook receipt already exists and owns its own retries.
      continue;
    }
    logHostedOnboardingDiagnostic("hosted-onboarding.usage-credit-event-recovery", {
      eventType: event.type,
      kind: "event_recovered",
      purchaseId: input.purchase.id,
    });
    scheduleHostedStripeMissedWebhookAlert({
      eventId: event.id,
      eventType: event.type,
      livemode: event.livemode,
    });
    await startHostedStripeWebhookReconciliationWorkflow({ eventId: event.id });
    recovered.push(event.id);
  }
  return recovered;
}

async function readExpectedSavedCardPaymentEvents(input: {
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
  stripe: Stripe;
}): Promise<ExpectedStripeEvents | null> {
  if (input.purchase.status !== HostedUsageCreditPurchaseStatus.payment_pending) {
    return null;
  }
  const paymentIntent = await retrieveBoundHostedUsageCreditPaymentIntent(input);
  // Only success grants. Processing stays pending, and canceled or failed
  // intents belong to the producer's own release and Checkout fallback.
  if (paymentIntent.status !== "succeeded") {
    return null;
  }
  const latestCharge = paymentIntent.latest_charge;
  const anchor = latestCharge && typeof latestCharge === "object"
    ? latestCharge.created
    : paymentIntent.created;
  return {
    objectId: paymentIntent.id,
    types: ["payment_intent.succeeded"],
    windowEnd: anchor + EVENT_SEARCH_TRAIL_SECONDS,
    windowStart: anchor - EVENT_SEARCH_LEAD_SECONDS,
  };
}

async function readExpectedCheckoutSessionEvents(input: {
  now: Date;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
  stripe: Stripe;
}): Promise<ExpectedStripeEvents | null> {
  const sessionId = await decryptHostedUsageCreditPurchaseStripeField({
    field: HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS.checkoutSessionId,
    payerMemberId: requireHostedUsageCreditPurchasePayerMemberId(input.purchase),
    prisma: input.prisma,
    value: input.purchase.stripeCheckoutSessionIdEncrypted,
  });
  if (!sessionId) {
    return null;
  }
  // Throws unless the session is the one this purchase created.
  const session = await retrieveHostedUsageCreditStripeSession({
    purchase: input.purchase,
    sessionId,
    stripe: input.stripe,
  });
  const windowStart = session.created - EVENT_SEARCH_LEAD_SECONDS;
  if (session.status === "complete") {
    // Completion, and for a delayed method its later outcome, which can
    // settle days after the session's own expiry, so search up to now.
    // Events the webhook already recorded come back as duplicates.
    return {
      objectId: session.id,
      types: CHECKOUT_COMPLETE_EVENT_TYPES,
      windowEnd: Math.floor(input.now.getTime() / 1000),
      windowStart,
    };
  }
  if (session.status === "expired") {
    return {
      objectId: session.id,
      types: ["checkout.session.expired"],
      windowEnd: session.expires_at + EVENT_SEARCH_TRAIL_SECONDS,
      windowStart,
    };
  }
  // Still open: the member has not paid yet.
  return null;
}

async function listStripeEventsForObject(input: {
  expected: ExpectedStripeEvents;
  purchaseId: string;
  stripe: Stripe;
  stripeLiveMode: boolean;
}): Promise<Stripe.Event[]> {
  const matches: Stripe.Event[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < EVENT_SEARCH_PAGE_LIMIT; page += 1) {
    const events = await input.stripe.events.list({
      created: { gte: input.expected.windowStart, lte: input.expected.windowEnd },
      limit: 100,
      types: input.expected.types,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const event of events.data) {
      if (isExpectedPurchaseEvent({ event, ...input })) {
        matches.push(event);
      }
    }
    const last = events.data.at(-1);
    if (!events.has_more || !last) {
      break;
    }
    startingAfter = last.id;
  }
  return matches;
}

function isExpectedPurchaseEvent(input: {
  event: Stripe.Event;
  expected: ExpectedStripeEvents;
  purchaseId: string;
  stripeLiveMode: boolean;
}): boolean {
  const object = input.event.data.object as { id?: unknown; metadata?: Stripe.Metadata | null };
  if (
    object.id !== input.expected.objectId ||
    input.event.livemode !== input.stripeLiveMode ||
    !input.expected.types.includes(input.event.type)
  ) {
    return false;
  }
  // A saved-card intent must also name this purchase. A Checkout Session was
  // already proven to belong to it when the session was read.
  return !input.event.type.startsWith("payment_intent.") ||
    readHostedUsageCreditSavedCardPurchaseId(object.metadata ?? null) === input.purchaseId;
}
