import { HostedUsageCreditPurchaseStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  eventsList: vi.fn(),
  logHostedOnboardingDiagnostic: vi.fn(),
  recordHostedStripeEvent: vi.fn(),
  requireHostedStripeApiMode: vi.fn(),
  retrieveBoundHostedUsageCreditPaymentIntent: vi.fn(),
  scheduleHostedStripeMissedWebhookAlert: vi.fn(),
  startHostedStripeWebhookReconciliationWorkflow: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/hosted-onboarding/runtime", () => ({
  requireHostedStripeApiMode: mocks.requireHostedStripeApiMode,
}));
vi.mock("@/src/lib/hosted-onboarding/logging", () => ({
  logHostedOnboardingDiagnostic: mocks.logHostedOnboardingDiagnostic,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-alert-email", () => ({
  scheduleHostedStripeMissedWebhookAlert: mocks.scheduleHostedStripeMissedWebhookAlert,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-event-reconciliation", () => ({
  recordHostedStripeEvent: mocks.recordHostedStripeEvent,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-webhook-workflow-start", () => ({
  startHostedStripeWebhookReconciliationWorkflow:
    mocks.startHostedStripeWebhookReconciliationWorkflow,
}));
vi.mock("@/src/lib/hosted-onboarding/usage-credit-saved-card-payment", () => ({
  retrieveBoundHostedUsageCreditPaymentIntent:
    mocks.retrieveBoundHostedUsageCreditPaymentIntent,
}));

import {
  HOSTED_USAGE_CREDIT_DIRECT_PAYMENT_WEBHOOK_GRACE_MS,
  recoverMissedHostedUsageCreditDirectPaymentEvents,
} from "@/src/lib/hosted-onboarding/usage-credit-direct-payment-event-recovery";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { HOSTED_USAGE_CREDIT_SAVED_CARD_PURPOSE } from "@/src/lib/hosted-onboarding/usage-credit-offers";

const NOW = new Date("2026-08-14T12:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const CHARGED_AT_SECONDS = NOW_SECONDS - 10 * 60;
const POLICY_VERSION = "hosted-usage-credit-checkout-v5";

type PurchaseRow = {
  createdAt: Date;
  id: string;
  status: HostedUsageCreditPurchaseStatus;
  stripeCheckoutSessionLookupKey: string | null;
  stripeLiveMode: boolean;
  stripePaymentIntentLookupKey: string | null;
};

function buildPurchase(overrides: Partial<PurchaseRow> = {}): PurchaseRow {
  return {
    createdAt: new Date(CHARGED_AT_SECONDS * 1000 - 5_000),
    id: "hucp_directpurchase01",
    status: HostedUsageCreditPurchaseStatus.payment_pending,
    stripeCheckoutSessionLookupKey: null,
    stripeLiveMode: true,
    stripePaymentIntentLookupKey: "pi_lookup",
    ...overrides,
  };
}

function createPrisma(rows: PurchaseRow[]) {
  const findMany = vi.fn(async ({ where }: {
    where: {
      createdAt: { lte: Date };
      status: HostedUsageCreditPurchaseStatus;
      stripeCheckoutSessionLookupKey: null;
      stripePaymentIntentLookupKey: { not: null };
    };
  }) => rows.filter((row) =>
    row.createdAt.getTime() <= where.createdAt.lte.getTime() &&
    row.status === where.status &&
    row.stripeCheckoutSessionLookupKey === null &&
    row.stripePaymentIntentLookupKey !== null
  ));
  return {
    findMany,
    prisma: { hostedUsageCreditPurchase: { findMany } } as never,
  };
}

function savedCardMetadata(purchaseId: string) {
  return {
    policyVersion: POLICY_VERSION,
    purchaseId,
    purpose: HOSTED_USAGE_CREDIT_SAVED_CARD_PURPOSE,
  };
}

function buildPaymentIntent(overrides: Record<string, unknown> = {}) {
  return {
    created: CHARGED_AT_SECONDS - 2,
    id: "pi_directpayment01",
    latest_charge: { created: CHARGED_AT_SECONDS, id: "ch_directpayment01" },
    metadata: savedCardMetadata("hucp_directpurchase01"),
    status: "succeeded",
    ...overrides,
  };
}

function buildEvent(overrides: {
  created?: number;
  id?: string;
  livemode?: boolean;
  object?: Record<string, unknown>;
} = {}) {
  return {
    created: overrides.created ?? CHARGED_AT_SECONDS + 1,
    data: { object: overrides.object ?? buildPaymentIntent() },
    id: overrides.id ?? "evt_directpayment01",
    livemode: overrides.livemode ?? true,
    type: "payment_intent.succeeded",
  };
}

describe("recoverMissedHostedUsageCreditDirectPaymentEvents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireHostedStripeApiMode.mockReturnValue({
      stripe: { events: { list: mocks.eventsList } },
      stripeLiveMode: true,
    });
    mocks.retrieveBoundHostedUsageCreditPaymentIntent.mockResolvedValue(
      buildPaymentIntent(),
    );
    mocks.eventsList.mockResolvedValue({ data: [buildEvent()], has_more: false });
    mocks.recordHostedStripeEvent.mockResolvedValue({
      duplicate: false,
      type: "payment_intent.succeeded",
    });
    mocks.startHostedStripeWebhookReconciliationWorkflow.mockResolvedValue(undefined);
  });

  it("does not touch Stripe when no direct payment is waiting past the grace", async () => {
    const fresh = buildPurchase({ createdAt: new Date(NOW.getTime() - 30_000) });
    const { prisma } = createPrisma([
      fresh,
      buildPurchase({ id: "hucp_checkoutpurchase", stripeCheckoutSessionLookupKey: "cs_lookup" }),
      buildPurchase({ id: "hucp_fulfilledpurchase", status: HostedUsageCreditPurchaseStatus.fulfilled }),
    ]);

    await expect(
      recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 0, recoveredEventIds: [] });
    expect(mocks.requireHostedStripeApiMode).not.toHaveBeenCalled();
  });

  it("pulls a missed payment_intent.succeeded into the webhook receipt and starts its reconciliation", async () => {
    const { findMany, prisma } = createPrisma([buildPurchase()]);

    await expect(
      recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_directpayment01"] });

    expect(findMany.mock.calls[0]?.[0].where.createdAt.lte).toEqual(
      new Date(NOW.getTime() - HOSTED_USAGE_CREDIT_DIRECT_PAYMENT_WEBHOOK_GRACE_MS),
    );
    expect(mocks.eventsList).toHaveBeenCalledWith(expect.objectContaining({
      created: { gte: CHARGED_AT_SECONDS - 60, lte: CHARGED_AT_SECONDS + 15 * 60 },
      type: "payment_intent.succeeded",
    }));
    expect(mocks.recordHostedStripeEvent).toHaveBeenCalledWith({
      event: expect.objectContaining({ id: "evt_directpayment01" }),
      prisma,
    });
    expect(mocks.scheduleHostedStripeMissedWebhookAlert).toHaveBeenCalledWith({
      eventId: "evt_directpayment01",
      eventType: "payment_intent.succeeded",
      livemode: true,
    });
    expect(mocks.startHostedStripeWebhookReconciliationWorkflow).toHaveBeenCalledWith({
      eventId: "evt_directpayment01",
    });
  });

  it("leaves a receipt the webhook already wrote to its own retries", async () => {
    mocks.recordHostedStripeEvent.mockResolvedValue({
      duplicate: true,
      type: "payment_intent.succeeded",
    });
    const { prisma } = createPrisma([buildPurchase()]);

    await expect(
      recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: [] });
    expect(mocks.scheduleHostedStripeMissedWebhookAlert).not.toHaveBeenCalled();
    expect(mocks.startHostedStripeWebhookReconciliationWorkflow).not.toHaveBeenCalled();
  });

  it("gives a recently succeeded payment's webhook its grace before pulling", async () => {
    mocks.eventsList.mockResolvedValue({
      data: [buildEvent({ created: NOW_SECONDS - 30 })],
      has_more: false,
    });
    const { prisma } = createPrisma([buildPurchase()]);

    await recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma });
    expect(mocks.recordHostedStripeEvent).not.toHaveBeenCalled();
  });

  it.each(["processing", "requires_confirmation", "requires_payment_method", "canceled"])(
    "never pulls an event for a %s PaymentIntent",
    async (status) => {
      mocks.retrieveBoundHostedUsageCreditPaymentIntent.mockResolvedValue(
        buildPaymentIntent({ status }),
      );
      const { prisma } = createPrisma([buildPurchase()]);

      await recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma });
      expect(mocks.eventsList).not.toHaveBeenCalled();
      expect(mocks.recordHostedStripeEvent).not.toHaveBeenCalled();
    },
  );

  it("matches only the exact intent, mode and purchase across pages", async () => {
    mocks.eventsList
      .mockResolvedValueOnce({
        data: [
          buildEvent({ id: "evt_other_intent", object: buildPaymentIntent({ id: "pi_someone_else" }) }),
          buildEvent({
            id: "evt_other_purchase",
            object: buildPaymentIntent({ metadata: savedCardMetadata("hucp_otherpurchase01") }),
          }),
          buildEvent({ id: "evt_subscription_invoice", object: buildPaymentIntent({ metadata: {} }) }),
          buildEvent({ id: "evt_test_mode", livemode: false }),
        ],
        has_more: true,
      })
      .mockResolvedValueOnce({ data: [buildEvent({ id: "evt_exact" })], has_more: false });
    const { prisma } = createPrisma([buildPurchase()]);

    await expect(
      recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_exact"] });
    expect(mocks.eventsList).toHaveBeenNthCalledWith(2, expect.objectContaining({
      starting_after: "evt_test_mode",
    }));
  });

  it("logs and moves on when Stripe has no matching event", async () => {
    mocks.eventsList.mockResolvedValue({ data: [], has_more: false });
    const { prisma } = createPrisma([buildPurchase()]);

    await expect(
      recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: [] });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.direct-payment-event-recovery",
      { kind: "event_not_found", purchaseId: "hucp_directpurchase01" },
    );
  });

  it("skips purchases from the other Stripe mode and isolates one purchase's failure", async () => {
    mocks.retrieveBoundHostedUsageCreditPaymentIntent
      .mockRejectedValueOnce(hostedOnboardingError({
        code: "STRIPE_UNAVAILABLE",
        httpStatus: 503,
        message: "Stripe unavailable.",
      }))
      .mockResolvedValueOnce(buildPaymentIntent());
    const { prisma } = createPrisma([
      buildPurchase({ id: "hucp_testmodepurchase", stripeLiveMode: false }),
      buildPurchase({ id: "hucp_failingpurchase" }),
      buildPurchase(),
    ]);

    await expect(
      recoverMissedHostedUsageCreditDirectPaymentEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 3, recoveredEventIds: ["evt_directpayment01"] });
    expect(mocks.retrieveBoundHostedUsageCreditPaymentIntent).toHaveBeenCalledTimes(2);
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.direct-payment-event-recovery",
      { kind: "purchase_failed", purchaseId: "hucp_failingpurchase", reason: "STRIPE_UNAVAILABLE" },
    );
  });
});
