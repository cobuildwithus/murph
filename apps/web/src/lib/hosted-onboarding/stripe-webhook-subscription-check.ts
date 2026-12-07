import "server-only";

import {
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_PATH,
  listMissingProviderWebhookTypes,
} from "@murphai/hosted-execution/provider-webhook-events";
import type Stripe from "stripe";

import { logHostedOnboardingDiagnostic } from "./logging";
import { scheduleHostedStripeWebhookSubscriptionAlert } from "./stripe-alert-email";

/** The minute Stripe cron runs this once an hour, at this UTC minute. */
export const HOSTED_STRIPE_WEBHOOK_SUBSCRIPTION_CHECK_MINUTE = 17;

export type HostedStripeWebhookSubscriptionCheckResult =
  | { kind: "skipped" }
  | { kind: "complete" }
  | { kind: "incomplete"; endpointFound: boolean; missingEventTypes: string[] }
  | { kind: "unavailable" };

/**
 * Production's Stripe endpoint is configured by hand in the dashboard. This
 * read-only check compares it with the event types the code handles, so a
 * missing subscription reaches the operator instead of failing silently.
 */
export async function checkHostedStripeWebhookSubscription(input: {
  now?: Date;
  readStripe: () => { stripe: Stripe; stripeLiveMode: boolean };
}): Promise<HostedStripeWebhookSubscriptionCheckResult> {
  const now = input.now ?? new Date();
  if (now.getUTCMinutes() !== HOSTED_STRIPE_WEBHOOK_SUBSCRIPTION_CHECK_MINUTE) {
    return { kind: "skipped" };
  }
  const { stripe, stripeLiveMode } = input.readStripe();
  // Local and preview stacks use `stripe listen`, which has no endpoint.
  if (!stripeLiveMode) {
    return { kind: "skipped" };
  }

  let endpoints: Stripe.WebhookEndpoint[];
  try {
    endpoints = (await stripe.webhookEndpoints.list({ limit: 100 })).data;
  } catch {
    logHostedOnboardingDiagnostic("hosted-onboarding.stripe-webhook-subscription-check", {
      kind: "unavailable",
    });
    return { kind: "unavailable" };
  }

  const murphEndpoints = endpoints.filter((endpoint) =>
    endpoint.status === "enabled" &&
    new URL(endpoint.url).pathname === HOSTED_STRIPE_WEBHOOK_PATH
  );
  const missingEventTypes = murphEndpoints.length === 0
    ? [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES]
    : [...new Set(murphEndpoints.flatMap((endpoint) =>
        listMissingProviderWebhookTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES, endpoint.enabled_events)
      ))].sort();
  if (missingEventTypes.length === 0) {
    return { kind: "complete" };
  }

  const endpointFound = murphEndpoints.length > 0;
  logHostedOnboardingDiagnostic("hosted-onboarding.stripe-webhook-subscription-check", {
    endpointFound,
    kind: "incomplete",
    missingCount: missingEventTypes.length,
  });
  scheduleHostedStripeWebhookSubscriptionAlert({
    checkedOn: now.toISOString().slice(0, 10),
    endpointFound,
    livemode: stripeLiveMode,
    missingEventTypes,
  });
  return { endpointFound, kind: "incomplete", missingEventTypes };
}
