import {
  HostedStripeEventStatus,
  HostedUsageCreditPurchaseStatus,
  type PrismaClient,
} from "@prisma/client";

/** A saved-card charge settles in seconds and its event is pulled after two minutes. */
export const BILLING_STUCK_SAVED_CARD_PENDING_MS = 30 * 60_000;
/** Stripe expires a Checkout Session on time and its event is pulled after two minutes. */
export const BILLING_STUCK_CHECKOUT_PAST_EXPIRY_MS = 30 * 60_000;
/** The minute sweep picks up a due Stripe receipt within a minute or two. */
export const BILLING_STUCK_STRIPE_EVENT_OVERDUE_MS = 15 * 60_000;
const SAMPLE_IDS = 5;

export type BillingStuckStateKind =
  | "checkout_past_expiry"
  | "saved_card_payment_pending"
  | "stripe_event_overdue";
export type BillingStuckStateGroup = {
  count: number;
  kind: BillingStuckStateKind;
  oldestAt: string;
  sampleIds: string[];
};
export type BillingStuckStateHealth = { anomalous: boolean; groups: BillingStuckStateGroup[] };
export type BillingStuckStatePrisma = Pick<PrismaClient, "hostedStripeEvent" | "hostedUsageCreditPurchase">;

/**
 * Billing states the pipeline should always leave on its own. Each one still
 * present past its bound means money or access is stuck where no retry,
 * pull or sweep will move it, so an operator has to look.
 */
export async function readBillingStuckStateHealth(input: {
  now: Date;
  prisma: BillingStuckStatePrisma;
}): Promise<BillingStuckStateHealth> {
  const before = (ms: number) => new Date(input.now.getTime() - ms);
  const [savedCard, checkout, events] = await Promise.all([
    readPurchaseGroup({
      kind: "saved_card_payment_pending",
      prisma: input.prisma,
      where: {
        createdAt: { lt: before(BILLING_STUCK_SAVED_CARD_PENDING_MS) },
        status: HostedUsageCreditPurchaseStatus.payment_pending,
        stripeCheckoutSessionLookupKey: null,
        stripePaymentIntentLookupKey: { not: null },
      },
    }),
    readPurchaseGroup({
      kind: "checkout_past_expiry",
      prisma: input.prisma,
      where: {
        checkoutExpiresAt: { lt: before(BILLING_STUCK_CHECKOUT_PAST_EXPIRY_MS) },
        status: HostedUsageCreditPurchaseStatus.checkout_open,
      },
    }),
    readStripeEventGroup({ overdueBefore: before(BILLING_STUCK_STRIPE_EVENT_OVERDUE_MS), prisma: input.prisma }),
  ]);
  const groups = [savedCard, checkout, events].filter((group) => group !== null);
  return { anomalous: groups.length > 0, groups };
}

async function readPurchaseGroup(input: {
  kind: BillingStuckStateKind;
  prisma: BillingStuckStatePrisma;
  where: NonNullable<Parameters<BillingStuckStatePrisma["hostedUsageCreditPurchase"]["count"]>[0]>["where"];
}): Promise<BillingStuckStateGroup | null> {
  const [count, oldest] = await Promise.all([
    input.prisma.hostedUsageCreditPurchase.count({ where: input.where }),
    input.prisma.hostedUsageCreditPurchase.findMany({
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { createdAt: true, id: true },
      take: SAMPLE_IDS,
      where: input.where,
    }),
  ]);
  const first = oldest[0];
  return count > 0 && first
    ? {
        count,
        kind: input.kind,
        oldestAt: first.createdAt.toISOString(),
        sampleIds: oldest.map((row) => row.id),
      }
    : null;
}

async function readStripeEventGroup(input: {
  overdueBefore: Date;
  prisma: BillingStuckStatePrisma;
}): Promise<BillingStuckStateGroup | null> {
  const where = {
    OR: [
      {
        nextAttemptAt: { lt: input.overdueBefore },
        status: { in: [HostedStripeEventStatus.pending, HostedStripeEventStatus.failed] },
      },
      {
        claimExpiresAt: { lt: input.overdueBefore },
        status: HostedStripeEventStatus.processing,
      },
    ],
  };
  const [count, oldest] = await Promise.all([
    input.prisma.hostedStripeEvent.count({ where }),
    input.prisma.hostedStripeEvent.findMany({
      orderBy: [{ stripeCreatedAt: "asc" }, { eventId: "asc" }],
      select: { eventId: true, stripeCreatedAt: true },
      take: SAMPLE_IDS,
      where,
    }),
  ]);
  const first = oldest[0];
  return count > 0 && first
    ? {
        count,
        kind: "stripe_event_overdue",
        oldestAt: first.stripeCreatedAt.toISOString(),
        sampleIds: oldest.map((row) => row.eventId),
      }
    : null;
}
