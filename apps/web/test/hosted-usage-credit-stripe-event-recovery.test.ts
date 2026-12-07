import { HostedUsageCreditPurchaseStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  eventsList: vi.fn(),
  logHostedOnboardingDiagnostic: vi.fn(),
  recordHostedStripeEvent: vi.fn(),
  requireHostedStripeApiMode: vi.fn(),
  retrieveBoundHostedUsageCreditPaymentIntent: vi.fn(),
  retrieveHostedUsageCreditStripeSession: vi.fn(),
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
vi.mock("@/src/lib/hosted-onboarding/usage-credit-purchase-stripe", () => ({
  // The stored ciphertext stands in for the session id; decryption has its own tests.
  decryptHostedUsageCreditPurchaseStripeField: vi.fn(async ({ value }: { value: string | null }) => value),
  HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS: { checkoutSessionId: "checkoutSessionId" },
  requireHostedUsageCreditPurchasePayerMemberId: (purchase: { payerMemberId: string }) =>
    purchase.payerMemberId,
  retrieveHostedUsageCreditStripeSession: mocks.retrieveHostedUsageCreditStripeSession,
}));

import {
  HOSTED_USAGE_CREDIT_STRIPE_WEBHOOK_GRACE_MS,
  recoverMissedHostedUsageCreditStripeEvents,
} from "@/src/lib/hosted-onboarding/usage-credit-stripe-event-recovery";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { HOSTED_USAGE_CREDIT_SAVED_CARD_PURPOSE } from "@/src/lib/hosted-onboarding/usage-credit-offers";

const NOW = new Date("2026-08-14T12:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const CHARGED_AT_SECONDS = NOW_SECONDS - 10 * 60;
const POLICY_VERSION = "hosted-usage-credit-checkout-v5";

type PurchaseRow = {
  createdAt: Date;
  id: string;
  payerMemberId: string;
  status: HostedUsageCreditPurchaseStatus;
  stripeCheckoutSessionIdEncrypted: string | null;
  stripeCheckoutSessionLookupKey: string | null;
  stripeLiveMode: boolean;
  stripePaymentIntentLookupKey: string | null;
};

function buildPurchase(overrides: Partial<PurchaseRow> = {}): PurchaseRow {
  return {
    createdAt: new Date(CHARGED_AT_SECONDS * 1000 - 5_000),
    id: "hucp_directpurchase01",
    payerMemberId: "hbm_payer01",
    status: HostedUsageCreditPurchaseStatus.payment_pending,
    stripeCheckoutSessionIdEncrypted: null,
    stripeCheckoutSessionLookupKey: null,
    stripeLiveMode: true,
    stripePaymentIntentLookupKey: "pi_lookup",
    ...overrides,
  };
}

function buildCheckoutPurchase(overrides: Partial<PurchaseRow> = {}): PurchaseRow {
  return buildPurchase({
    id: "hucp_checkoutpurchase",
    status: HostedUsageCreditPurchaseStatus.checkout_open,
    stripeCheckoutSessionIdEncrypted: "cs_checkout01",
    stripeCheckoutSessionLookupKey: "cs_lookup",
    stripePaymentIntentLookupKey: null,
    ...overrides,
  });
}

type FindManyArgs = {
  orderBy: unknown;
  take: number;
  where: {
    createdAt: { gte: Date; lte: Date };
    OR: unknown;
    status: { in: HostedUsageCreditPurchaseStatus[] };
  };
};

/** Applies the sweep's query the way Postgres would, so the filter is tested. */
function createPrisma(rows: PurchaseRow[]) {
  const findMany = vi.fn(async ({ take, where }: FindManyArgs) => rows
    .filter((row) =>
      row.createdAt.getTime() >= where.createdAt.gte.getTime() &&
      row.createdAt.getTime() <= where.createdAt.lte.getTime() &&
      where.status.in.includes(row.status) &&
      (row.stripeCheckoutSessionLookupKey !== null || row.stripePaymentIntentLookupKey !== null)
    )
    .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
    .slice(0, take));
  return {
    findMany,
    prisma: { hostedUsageCreditPurchase: { findMany } } as never,
  };
}

function buildSession(overrides: Record<string, unknown> = {}) {
  return {
    created: CHARGED_AT_SECONDS - 120,
    expires_at: CHARGED_AT_SECONDS - 120 + 90 * 60,
    id: "cs_checkout01",
    payment_status: "paid",
    status: "complete",
    ...overrides,
  };
}

function buildCheckoutEvent(overrides: {
  created?: number;
  id?: string;
  sessionId?: string;
  type?: string;
} = {}) {
  return {
    created: overrides.created ?? CHARGED_AT_SECONDS,
    data: { object: buildSession({ id: overrides.sessionId ?? "cs_checkout01" }) },
    id: overrides.id ?? "evt_checkout01",
    livemode: true,
    type: overrides.type ?? "checkout.session.completed",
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
  type?: string;
} = {}) {
  return {
    created: overrides.created ?? CHARGED_AT_SECONDS + 1,
    data: { object: overrides.object ?? buildPaymentIntent() },
    id: overrides.id ?? "evt_directpayment01",
    livemode: overrides.livemode ?? true,
    type: overrides.type ?? "payment_intent.succeeded",
  };
}

describe("recoverMissedHostedUsageCreditStripeEvents", () => {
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

  it("does not touch Stripe when no purchase is waiting past the grace", async () => {
    const { prisma } = createPrisma([
      buildPurchase({ createdAt: new Date(NOW.getTime() - 30_000) }),
      buildCheckoutPurchase({ createdAt: new Date(NOW.getTime() - 30_000) }),
      buildPurchase({ id: "hucp_fulfilledpurchase", status: HostedUsageCreditPurchaseStatus.fulfilled }),
      buildPurchase({ id: "hucp_expiredpurchase", status: HostedUsageCreditPurchaseStatus.expired }),
      buildPurchase({ id: "hucp_createdpurchase", status: HostedUsageCreditPurchaseStatus.created }),
      buildPurchase({
        id: "hucp_unboundpurchase",
        stripeCheckoutSessionLookupKey: null,
        stripePaymentIntentLookupKey: null,
      }),
      // Past Stripe's useful event window: alerted when first missed, not polled forever.
      buildPurchase({ createdAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60_000), id: "hucp_oldpurchase" }),
    ]);

    await expect(
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 0, recoveredEventIds: [] });
    expect(mocks.requireHostedStripeApiMode).not.toHaveBeenCalled();
  });

  it("pulls a missed payment_intent.succeeded into the webhook receipt and starts its reconciliation", async () => {
    const { findMany, prisma } = createPrisma([buildPurchase()]);

    await expect(
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_directpayment01"] });

    expect(findMany.mock.calls[0]?.[0].where.createdAt.lte).toEqual(
      new Date(NOW.getTime() - HOSTED_USAGE_CREDIT_STRIPE_WEBHOOK_GRACE_MS),
    );
    expect(mocks.eventsList).toHaveBeenCalledWith(expect.objectContaining({
      created: { gte: CHARGED_AT_SECONDS - 60, lte: CHARGED_AT_SECONDS + 15 * 60 },
      types: ["payment_intent.succeeded"],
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
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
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

    await recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma });
    expect(mocks.recordHostedStripeEvent).not.toHaveBeenCalled();
  });

  it.each(["processing", "requires_confirmation", "requires_payment_method", "canceled"])(
    "never pulls an event for a %s PaymentIntent",
    async (status) => {
      mocks.retrieveBoundHostedUsageCreditPaymentIntent.mockResolvedValue(
        buildPaymentIntent({ status }),
      );
      const { prisma } = createPrisma([buildPurchase()]);

      await recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma });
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
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_exact"] });
    expect(mocks.eventsList).toHaveBeenNthCalledWith(2, expect.objectContaining({
      starting_after: "evt_test_mode",
    }));
  });

  it("logs and moves on when Stripe has no matching event", async () => {
    mocks.eventsList.mockResolvedValue({ data: [], has_more: false });
    const { prisma } = createPrisma([buildPurchase()]);

    await expect(
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 1, recoveredEventIds: [] });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.usage-credit-event-recovery",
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
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
    ).resolves.toEqual({ checked: 3, recoveredEventIds: ["evt_directpayment01"] });
    expect(mocks.retrieveBoundHostedUsageCreditPaymentIntent).toHaveBeenCalledTimes(2);
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.usage-credit-event-recovery",
      { kind: "purchase_failed", purchaseId: "hucp_failingpurchase", reason: "STRIPE_UNAVAILABLE" },
    );
  });

  describe("Checkout purchases", () => {
    beforeEach(() => {
      mocks.retrieveHostedUsageCreditStripeSession.mockResolvedValue(buildSession());
      mocks.eventsList.mockResolvedValue({ data: [buildCheckoutEvent()], has_more: false });
    });

    it("pulls a missed checkout.session.completed for a paid session that still shows open", async () => {
      const purchase = buildCheckoutPurchase();
      const { prisma } = createPrisma([purchase]);

      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_checkout01"] });

      expect(mocks.retrieveHostedUsageCreditStripeSession).toHaveBeenCalledWith({
        purchase,
        sessionId: "cs_checkout01",
        stripe: expect.anything(),
      });
      const session = buildSession();
      expect(mocks.eventsList).toHaveBeenCalledWith(expect.objectContaining({
        created: { gte: session.created - 60, lte: NOW_SECONDS },
        types: [
          "checkout.session.async_payment_failed",
          "checkout.session.async_payment_succeeded",
          "checkout.session.completed",
        ],
      }));
      expect(mocks.scheduleHostedStripeMissedWebhookAlert).toHaveBeenCalledWith({
        eventId: "evt_checkout01",
        eventType: "checkout.session.completed",
        livemode: true,
      });
      expect(mocks.startHostedStripeWebhookReconciliationWorkflow).toHaveBeenCalledWith({
        eventId: "evt_checkout01",
      });
      expect(mocks.retrieveBoundHostedUsageCreditPaymentIntent).not.toHaveBeenCalled();
    });

    it("pulls only the delayed payment's outcome when completion already arrived", async () => {
      mocks.eventsList.mockResolvedValue({
        data: [
          buildCheckoutEvent({ created: CHARGED_AT_SECONDS + 200, id: "evt_async_paid", type: "checkout.session.async_payment_succeeded" }),
          buildCheckoutEvent({ id: "evt_completed" }),
          buildCheckoutEvent({ id: "evt_other_session", sessionId: "cs_someone_else" }),
        ],
        has_more: false,
      });
      mocks.recordHostedStripeEvent.mockImplementation(async ({ event }: { event: { id: string } }) => ({
        duplicate: event.id === "evt_completed",
      }));
      const { prisma } = createPrisma([
        buildCheckoutPurchase({ status: HostedUsageCreditPurchaseStatus.payment_pending }),
      ]);

      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_async_paid"] });
      // Recorded in delivery order: completion before its async outcome.
      expect(mocks.recordHostedStripeEvent.mock.calls.map(([call]) => call.event.id)).toEqual([
        "evt_completed",
        "evt_async_paid",
      ]);
    });

    it("pulls a delayed payment's success that settles days after the session expired", async () => {
      // Checkout expired 90 minutes after creation; the bank settled two days later.
      const session = buildSession({
        created: NOW_SECONDS - 2 * 24 * 60 * 60 - 3 * 60 * 60,
        expires_at: NOW_SECONDS - 2 * 24 * 60 * 60 - 3 * 60 * 60 + 90 * 60,
      });
      mocks.retrieveHostedUsageCreditStripeSession.mockResolvedValue(session);
      const settledAt = NOW_SECONDS - 10 * 60;
      const events = [
        buildCheckoutEvent({ created: settledAt, id: "evt_async_paid_late", type: "checkout.session.async_payment_succeeded" }),
        buildCheckoutEvent({ created: session.created + 60, id: "evt_completed_unpaid" }),
      ];
      // Lists like Stripe: only events inside the requested window.
      mocks.eventsList.mockImplementation(async (params: { created: { gte: number; lte: number } }) => ({
        data: events.filter((event) => event.created >= params.created.gte && event.created <= params.created.lte),
        has_more: false,
      }));
      const recorded = new Set(["evt_completed_unpaid"]);
      mocks.recordHostedStripeEvent.mockImplementation(async ({ event }: { event: { id: string } }) => {
        const duplicate = recorded.has(event.id);
        recorded.add(event.id);
        return { duplicate };
      });
      const { prisma } = createPrisma([
        buildCheckoutPurchase({
          createdAt: new Date(session.created * 1000),
          status: HostedUsageCreditPurchaseStatus.payment_pending,
        }),
      ]);

      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_async_paid_late"] });
      expect(mocks.startHostedStripeWebhookReconciliationWorkflow).toHaveBeenCalledOnce();
      expect(mocks.scheduleHostedStripeMissedWebhookAlert).toHaveBeenCalledOnce();

      // The next sweep finds the receipt and starts nothing new.
      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: new Date(NOW.getTime() + 60_000), prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: [] });
      expect(mocks.startHostedStripeWebhookReconciliationWorkflow).toHaveBeenCalledOnce();
      expect(mocks.scheduleHostedStripeMissedWebhookAlert).toHaveBeenCalledOnce();
    });

    it("pulls a missed checkout.session.expired so the member can buy again", async () => {
      mocks.retrieveHostedUsageCreditStripeSession.mockResolvedValue(
        buildSession({ payment_status: "unpaid", status: "expired" }),
      );
      mocks.eventsList.mockResolvedValue({
        data: [buildCheckoutEvent({ id: "evt_expired", type: "checkout.session.expired" })],
        has_more: false,
      });
      const { prisma } = createPrisma([buildCheckoutPurchase()]);

      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_expired"] });
      expect(mocks.eventsList).toHaveBeenCalledWith(expect.objectContaining({
        types: ["checkout.session.expired"],
      }));
    });

    it("leaves a session the member has not paid yet alone", async () => {
      mocks.retrieveHostedUsageCreditStripeSession.mockResolvedValue(
        buildSession({ payment_status: "unpaid", status: "open" }),
      );
      const { prisma } = createPrisma([buildCheckoutPurchase()]);

      await recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma });
      expect(mocks.eventsList).not.toHaveBeenCalled();
    });

    it("follows the Checkout Session of a saved-card charge that fell back to Checkout", async () => {
      const { prisma } = createPrisma([
        buildCheckoutPurchase({ stripePaymentIntentLookupKey: "pi_lookup" }),
      ]);

      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: ["evt_checkout01"] });
      expect(mocks.retrieveBoundHostedUsageCreditPaymentIntent).not.toHaveBeenCalled();
    });

    it("never records an event when the session does not belong to the purchase", async () => {
      mocks.retrieveHostedUsageCreditStripeSession.mockRejectedValue(hostedOnboardingError({
        code: "HOSTED_USAGE_CREDIT_CHECKOUT_INVARIANT_FAILED",
        httpStatus: 500,
        message: "stripe_session_mismatch",
      }));
      const { prisma } = createPrisma([buildCheckoutPurchase()]);

      await expect(
        recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
      ).resolves.toEqual({ checked: 1, recoveredEventIds: [] });
      expect(mocks.eventsList).not.toHaveBeenCalled();
      expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
        "hosted-onboarding.usage-credit-event-recovery",
        {
          kind: "purchase_failed",
          purchaseId: "hucp_checkoutpurchase",
          reason: "HOSTED_USAGE_CREDIT_CHECKOUT_INVARIANT_FAILED",
        },
      );
    });
  });

  it("checks the newest purchases first so an old stuck row cannot starve a fresh miss", async () => {
    mocks.eventsList.mockResolvedValue({ data: [], has_more: false });
    const rows = Array.from({ length: 25 }, (_, index) => buildPurchase({
      createdAt: new Date(NOW.getTime() - (index + 3) * 60_000),
      id: `hucp_purchase${String(index).padStart(2, "0")}`,
    }));
    const { findMany, prisma } = createPrisma(rows);

    await expect(
      recoverMissedHostedUsageCreditStripeEvents({ now: NOW, prisma }),
    ).resolves.toMatchObject({ checked: 20 });
    expect(findMany.mock.calls[0]?.[0].orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(mocks.retrieveBoundHostedUsageCreditPaymentIntent.mock.calls[0]?.[0].purchase.id)
      .toBe("hucp_purchase00");
  });
});
