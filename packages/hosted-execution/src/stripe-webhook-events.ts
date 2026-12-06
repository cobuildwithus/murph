/**
 * The hosted web Stripe webhook path. Production's Stripe endpoint and every
 * local `stripe listen` forward to this path.
 */
export const HOSTED_STRIPE_WEBHOOK_PATH = "/api/hosted-onboarding/stripe/webhook";

/**
 * Every Stripe event type hosted web acts on. The production endpoint must
 * subscribe to each one, and local listeners forward only these, so a type
 * missing here fails locally the same way it would fail in production. Add a
 * type here in the same change that adds its handler.
 */
export const HOSTED_STRIPE_WEBHOOK_EVENT_TYPES = [
  "charge.dispute.closed",
  "charge.dispute.created",
  "charge.dispute.funds_reinstated",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.updated",
  "charge.refunded",
  "checkout.session.async_payment_failed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.completed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "customer.subscription.trial_will_end",
  "customer.subscription.updated",
  "invoice.finalization_failed",
  "invoice.paid",
  "invoice.payment_failed",
  "payment_intent.canceled",
  "payment_intent.payment_failed",
  "payment_intent.processing",
  "payment_intent.succeeded",
  "refund.created",
  "refund.failed",
  "refund.updated",
  "subscription_schedule.aborted",
  "subscription_schedule.canceled",
  "subscription_schedule.completed",
  "subscription_schedule.released",
  "subscription_schedule.updated",
] as const;

export type HostedStripeWebhookEventType =
  (typeof HOSTED_STRIPE_WEBHOOK_EVENT_TYPES)[number];

/** Types the handlers name only to ignore them; no subscription needed. */
export const HOSTED_STRIPE_WEBHOOK_IGNORED_EVENT_TYPES = [
  "subscription_schedule.created",
  "subscription_schedule.expiring",
] as const;

/** Required types the endpoint does not subscribe to; empty when complete. */
export function listMissingHostedStripeWebhookEventTypes(
  enabledEvents: readonly string[],
): HostedStripeWebhookEventType[] {
  if (enabledEvents.includes("*")) {
    return [];
  }
  const enabled = new Set(enabledEvents);
  return HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => !enabled.has(type));
}
