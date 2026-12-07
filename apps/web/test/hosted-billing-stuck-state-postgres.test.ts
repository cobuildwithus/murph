import { randomUUID } from "node:crypto";

import {
  HostedStripeEventStatus,
  HostedUsageCreditPurchaseStatus,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { readBillingStuckStateHealth } from "@/src/lib/hosted-operational-alert/billing-stuck-state-health";
import { runHostedBillingStuckStateAlertMonitor } from "@/src/lib/hosted-operational-alert/billing-stuck-state-monitor";
import type { HostedOperationalAlertSend } from "@/src/lib/hosted-operational-alert/incident-email-monitor";
import { createPrismaClient } from "@/src/lib/prisma";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl).hostname)) {
  throw new Error("The billing stuck-state PostgreSQL proof requires a local DATABASE_URL.");
}

// Rows other suites leave behind are dated in this decade, after this clock,
// so they can never look stuck here.
const NOW = new Date("2001-01-01T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const ALERT_ENV = {
  HOSTED_LINQ_ALERT_EMAIL_FROM: "Alerts <alerts@example.test>",
  HOSTED_LINQ_ALERT_EMAILS: "operator@example.test",
  HOSTED_RUNTIME_LATENCY_ALERT_TIME_ZONE: "UTC",
  RESEND_API_KEY: "re_test",
};
const MONITOR_STATE_ID = "hosted-billing-stuck-state-monitor:v1";

describe.skipIf(!enabled)("billing stuck-state health in PostgreSQL", () => {
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);
  const memberIds: string[] = [];
  const purchaseIds: string[] = [];
  const eventIds: string[] = [];

  beforeAll(async () => {
    prisma = createPrismaClient({ databaseUrl, poolMax: 2 });
  });

  afterAll(async () => {
    await prisma.hostedStripeEvent.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.hostedUsageCreditPurchase.deleteMany({ where: { id: { in: purchaseIds } } });
    await prisma.hostedMember.deleteMany({ where: { id: { in: memberIds } } });
    await prisma.hostedLinqAlert.deleteMany({ where: { id: MONITOR_STATE_ID } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.hostedStripeEvent.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.hostedUsageCreditPurchase.deleteMany({ where: { id: { in: purchaseIds } } });
    await prisma.hostedLinqAlert.deleteMany({ where: { id: MONITOR_STATE_ID } });
    await prisma.hostedMember.deleteMany({ where: { id: { in: memberIds } } });
  });

  async function purchase(label: string, data: Partial<Prisma.HostedUsageCreditPurchaseUncheckedCreateInput>) {
    const id = `hucp_stuck_${label}_${run}`;
    purchaseIds.push(id);
    // A member has at most one open purchase, so each gets its own.
    const memberId = `member_billing_stuck_${label}_${run}`;
    memberIds.push(memberId);
    await prisma.hostedMember.create({ data: { billingStatus: "active", id: memberId } });
    await prisma.hostedUsageCreditPurchase.create({
      data: {
        beneficiaryMemberId: memberId,
        cashAmountMinor: 500,
        cashCurrency: "usd",
        checkoutCancelUrl: "https://example.test/settings?usage=cancelled",
        checkoutExpiresAt: new Date(NOW.getTime() + 60 * 60_000),
        checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v1",
        checkoutSuccessUrl: "https://example.test/settings?usage=return",
        clientRequestKey: `request:${id}`,
        grantUsdMicros: 4_000_000n,
        id,
        offerCode: "usage_5_usd",
        payerMemberId: memberId,
        stripeCustomerIdEncrypted: `encrypted-customer:${id}`,
        stripeCustomerLookupKey: `customer-lookup:${id}`,
        stripeLiveMode: false,
        stripePriceIdEncrypted: `encrypted-price:${id}`,
        stripePriceLookupKey: `price-lookup:${id}`,
        ...data,
      },
    });
    return id;
  }

  const savedCard = (minutes: number, status: HostedUsageCreditPurchaseStatus = HostedUsageCreditPurchaseStatus.payment_pending) => ({
    createdAt: minutesAgo(minutes),
    status,
    stripePaymentIntentIdEncrypted: "encrypted-payment-intent",
    stripePaymentIntentLookupKey: `payment-intent-lookup:${randomUUID()}`,
  });
  const checkout = (expiredMinutesAgo: number, status: HostedUsageCreditPurchaseStatus) => ({
    checkoutExpiresAt: minutesAgo(expiredMinutesAgo),
    createdAt: minutesAgo(expiredMinutesAgo + 90),
    status,
    stripeCheckoutSessionIdEncrypted: "encrypted-session",
    stripeCheckoutSessionLookupKey: `session-lookup:${randomUUID()}`,
    stripeCheckoutUrlEncrypted: "encrypted-url",
  });

  async function receipt(label: string, data: Partial<Prisma.HostedStripeEventCreateInput>) {
    const eventId = `evt_stuck_${label}_${run}`;
    eventIds.push(eventId);
    await prisma.hostedStripeEvent.create({
      data: {
        eventId,
        receivedAt: minutesAgo(60),
        stripeCreatedAt: minutesAgo(60),
        type: "invoice.paid",
        ...data,
      },
    });
    return eventId;
  }

  async function seedEveryState() {
    return {
      stuck: {
        checkout: await purchase("checkout_expired", checkout(40, HostedUsageCreditPurchaseStatus.checkout_open)),
        overdue: await receipt("overdue", { nextAttemptAt: minutesAgo(20), status: HostedStripeEventStatus.pending }),
        savedCard: await purchase("saved_card_old", savedCard(40)),
        stalledClaim: await receipt("stalled_claim", {
          claimExpiresAt: minutesAgo(20),
          status: HostedStripeEventStatus.processing,
        }),
      },
      healthy: [
        await purchase("saved_card_fresh", savedCard(10)),
        await purchase("saved_card_fulfilled", savedCard(40, HostedUsageCreditPurchaseStatus.fulfilled)),
        // A delayed payment method can keep a Checkout purchase pending for days.
        await purchase("checkout_async", checkout(600, HostedUsageCreditPurchaseStatus.payment_pending)),
        await purchase("checkout_just_expired", checkout(10, HostedUsageCreditPurchaseStatus.checkout_open)),
        await purchase("checkout_expired_closed", checkout(40, HostedUsageCreditPurchaseStatus.expired)),
        await receipt("due_soon", { nextAttemptAt: minutesAgo(5), status: HostedStripeEventStatus.failed }),
        await receipt("completed", { nextAttemptAt: minutesAgo(60), status: HostedStripeEventStatus.completed }),
        // Already alerted once as abandoned; nothing will retry it.
        await receipt("poisoned", { nextAttemptAt: minutesAgo(60), status: HostedStripeEventStatus.poisoned }),
      ],
    };
  }

  it("reports exactly the states no retry, pull or sweep will move", async () => {
    const { stuck } = await seedEveryState();

    await expect(readBillingStuckStateHealth({ now: NOW, prisma })).resolves.toEqual({
      anomalous: true,
      groups: [
        { count: 1, kind: "saved_card_payment_pending", oldestAt: minutesAgo(40).toISOString(), sampleIds: [stuck.savedCard] },
        { count: 1, kind: "checkout_past_expiry", oldestAt: minutesAgo(130).toISOString(), sampleIds: [stuck.checkout] },
        { count: 2, kind: "stripe_event_overdue", oldestAt: minutesAgo(60).toISOString(), sampleIds: expect.arrayContaining([stuck.overdue, stuck.stalledClaim]) },
      ],
    });
  });

  it("emails the operator once, then reports healthy when the states clear", async () => {
    const { stuck } = await seedEveryState();
    const sendAlert = vi.fn<HostedOperationalAlertSend>(async () => ({ providerMessageId: "synthetic-message" }));

    await expect(runHostedBillingStuckStateAlertMonitor({ env: ALERT_ENV, now: NOW, prisma, sendAlert }))
      .resolves.toMatchObject({ configured: true, outcome: "alert_sent" });
    expect(sendAlert).toHaveBeenCalledOnce();
    const text = sendAlert.mock.calls[0]?.[0].text ?? "";
    expect(text).toContain(`Saved-card payments still pending after 30 minutes: 1; oldest ${minutesAgo(40).toISOString()}; ids ${stuck.savedCard}.`);
    expect(text).toContain(stuck.checkout);
    for (const memberId of memberIds) {
      expect(text).not.toContain(memberId);
    }

    await expect(runHostedBillingStuckStateAlertMonitor({
      env: ALERT_ENV,
      now: new Date(NOW.getTime() + 5 * 60_000),
      prisma,
      sendAlert,
    })).resolves.toMatchObject({ outcome: "incident_active" });
    expect(sendAlert).toHaveBeenCalledOnce();

    await prisma.hostedUsageCreditPurchase.updateMany({
      data: { status: HostedUsageCreditPurchaseStatus.fulfilled },
      where: { id: { in: [stuck.savedCard] } },
    });
    await prisma.hostedUsageCreditPurchase.updateMany({
      data: { status: HostedUsageCreditPurchaseStatus.expired },
      where: { id: { in: [stuck.checkout] } },
    });
    await prisma.hostedStripeEvent.updateMany({
      data: { status: HostedStripeEventStatus.completed },
      where: { eventId: { in: [stuck.overdue, stuck.stalledClaim] } },
    });
    await expect(runHostedBillingStuckStateAlertMonitor({
      env: ALERT_ENV,
      now: new Date(NOW.getTime() + 10 * 60_000),
      prisma,
      sendAlert,
    })).resolves.toMatchObject({ health: { anomalous: false, groups: [] }, outcome: "healthy" });
  });
});
