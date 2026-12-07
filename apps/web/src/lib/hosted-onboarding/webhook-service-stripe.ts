import { after } from "next/server";

import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";

import { getPrisma } from "../prisma";
import { hostedOnboardingError } from "./errors";
import {
  requireHostedStripeWebhookVerificationConfig,
} from "./runtime";
import {
  recordHostedStripeEvent,
} from "./stripe-event-receipt";
import { scheduleHostedStripePaymentFailureEventAlert } from "./stripe-alert-email";
import { readHostedUsageCreditSavedCardPurchaseId } from "./usage-credit-stripe-payment-proof";
import type { HostedStripeWebhookResponse } from "./webhook-service-types";

export async function handleHostedStripeWebhook(input: {
  rawBody: string;
  signature: string | null;
  prisma?: PrismaClient;
}): Promise<HostedStripeWebhookResponse> {
  const prisma = input.prisma ?? getPrisma();
  const { stripe, webhookSecret } = requireHostedStripeWebhookVerificationConfig();

  if (!webhookSecret) {
    throw hostedOnboardingError({
      code: "STRIPE_WEBHOOK_SECRET_REQUIRED",
      message: "STRIPE_WEBHOOK_SECRET must be configured for Stripe webhooks.",
      httpStatus: 500,
    });
  }

  if (!input.signature) {
    throw hostedOnboardingError({
      code: "STRIPE_SIGNATURE_REQUIRED",
      message: "Missing Stripe webhook signature.",
      httpStatus: 401,
    });
  }

  const event = constructStripeWebhookEvent({
    rawBody: input.rawBody,
    signature: input.signature,
    stripe,
    webhookSecret,
  });

  const recorded = await recordHostedStripeEvent({
    event,
    prisma,
  });

  if (!recorded.duplicate) {
    if (isOperatorPaymentFailureEvent(event)) {
      scheduleHostedStripePaymentFailureEventAlert({
        eventId: event.id,
        eventType: event.type,
        livemode: event.livemode,
      });
    }
    // The receipt and minute sweep own retries. The pointer workflow provides
    // execution time for billing operations that can outlive this request.
    after(async () => {
      const { startHostedStripeWebhookReconciliationWorkflow } = await import("./stripe-webhook-workflow-start");
      await startHostedStripeWebhookReconciliationWorkflow({ eventId: event.id });
    });
  }

  return {
    duplicate: recorded.duplicate || undefined,
    ok: true,
    type: recorded.type,
  };
}

/**
 * Renewal failures already alert through invoice.payment_failed and a declined
 * Checkout card is shown to the member, so the only PaymentIntent failure the
 * operator hears about is a saved-card top-up Murph charged on its own.
 */
function isOperatorPaymentFailureEvent(event: Stripe.Event): boolean {
  return event.type !== "payment_intent.payment_failed" ||
    readHostedUsageCreditSavedCardPurchaseId(
      (event.data.object as Stripe.PaymentIntent).metadata,
    ) !== null;
}

function constructStripeWebhookEvent(input: {
  rawBody: string;
  signature: string;
  stripe: ReturnType<typeof requireHostedStripeWebhookVerificationConfig>["stripe"];
  webhookSecret: string;
}): Stripe.Event {
  try {
    return input.stripe.webhooks.constructEvent(input.rawBody, input.signature, input.webhookSecret);
  } catch (error) {
    console.error("Hosted Stripe webhook verification failed.");
    throw hostedOnboardingError({
      code: "STRIPE_SIGNATURE_INVALID",
      message: error instanceof Error ? error.message : "Invalid Stripe webhook signature.",
      httpStatus: 401,
    });
  }
}
