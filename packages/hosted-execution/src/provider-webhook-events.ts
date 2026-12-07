/**
 * Every provider webhook type hosted web acts on, one code-owned list per
 * provider. A provider's live subscription must include each listed type, and
 * local listeners subscribe to exactly these lists, so a type missing here
 * fails locally the same way it would fail in production. Add a type here in
 * the same change that adds its handler; a static contract test enforces it.
 */

/**
 * Required types a live subscription lacks; empty when complete. `"*"` means
 * the provider sends every type.
 */
export function listMissingProviderWebhookTypes<Type extends string>(
  required: readonly Type[],
  subscribed: readonly string[],
): Type[] {
  if (subscribed.includes("*")) {
    return [];
  }
  const enabled = new Set(subscribed);
  return required.filter((type) => !enabled.has(type));
}

/**
 * Production's Stripe endpoint and every local `stripe listen` forward to
 * this path.
 */
export const HOSTED_STRIPE_WEBHOOK_PATH = "/api/hosted-onboarding/stripe/webhook";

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

export const HOSTED_LINQ_WEBHOOK_PATH = "/api/hosted-onboarding/linq/webhook";

/**
 * Linq picks a subscription's payload version from its target URL's
 * `version` query. `message.edited` and every `poll.*` event reach only this
 * version.
 */
export const HOSTED_LINQ_WEBHOOK_VERSION = "2026-02-03";

export const HOSTED_LINQ_WEBHOOK_EVENT_TYPES = [
  "chat.group_icon_update_failed",
  "chat.group_icon_updated",
  "message.delivered",
  "message.edited",
  "message.failed",
  "message.received",
  "message.sent",
  "participant.added",
  "participant.removed",
  "phone_number.status_updated",
  "poll.vote.added",
  "poll.vote.removed",
  "reaction.added",
  "reaction.removed",
] as const;

export type HostedLinqWebhookEventType =
  (typeof HOSTED_LINQ_WEBHOOK_EVENT_TYPES)[number];

/** Types the handlers name only to ignore them; no subscription needed. */
export const HOSTED_LINQ_WEBHOOK_IGNORED_EVENT_TYPES = [
  "chat.typing_indicator.started",
] as const;

export const HOSTED_TELEGRAM_WEBHOOK_PATH = "/api/hosted-onboarding/telegram/webhook";

/**
 * Telegram `allowed_updates`. Telegram leaves the opt-in types below out
 * unless they are listed, and a `setWebhook` that sets `allowed_updates` drops
 * every type it does not list.
 */
export const HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES = [
  "business_message",
  "callback_query",
  "message",
  "message_reaction",
  "message_reaction_count",
  "poll",
  "poll_answer",
] as const;

export type HostedTelegramWebhookUpdateType =
  (typeof HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES)[number];

/** Updates Telegram sends only when `allowed_updates` names them. */
export const HOSTED_TELEGRAM_OPT_IN_UPDATE_TYPES = [
  "chat_member",
  "message_reaction",
  "message_reaction_count",
] as const;

/**
 * Every created Retell call carries this path on the app's public origin and
 * these events, so the published agent's webhook settings never decide what
 * Murph receives.
 */
export const HOSTED_RETELL_WEBHOOK_PATH = "/api/retell/webhook";

export const HOSTED_RETELL_WEBHOOK_EVENT_TYPES = [
  "call_analyzed",
  "call_ended",
  "transfer_ended",
] as const;
