import { HOSTED_STRIPE_WEBHOOK_EVENT_TYPES } from "@murphai/hosted-execution/provider-webhook-events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  logHostedOnboardingDiagnostic: vi.fn(),
  recordHostedStripeEvent: vi.fn(),
  scheduleHostedStripeMissedWebhookBatchAlert: vi.fn(),
  startHostedStripeWebhookReconciliationWorkflow: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/hosted-onboarding/logging", () => ({
  logHostedOnboardingDiagnostic: mocks.logHostedOnboardingDiagnostic,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-alert-email", () => ({
  scheduleHostedStripeMissedWebhookBatchAlert: mocks.scheduleHostedStripeMissedWebhookBatchAlert,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-event-reconciliation", () => ({
  recordHostedStripeEvent: mocks.recordHostedStripeEvent,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-webhook-workflow-start", () => ({
  startHostedStripeWebhookReconciliationWorkflow:
    mocks.startHostedStripeWebhookReconciliationWorkflow,
}));

import {
  backfillMissedHostedStripeEvents,
  HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MINUTE,
  HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MS,
  HOSTED_STRIPE_EVENT_BACKFILL_GRACE_MS,
  HOSTED_STRIPE_EVENT_BACKFILL_RECENT_MS,
} from "@/src/lib/hosted-onboarding/stripe-event-backfill";

const NOW = new Date("2026-08-14T09:12:30.000Z");
const DEEP_NOW = new Date(
  `2026-08-14T09:${String(HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MINUTE).padStart(2, "0")}:30.000Z`,
);
const seconds = (date: Date, offsetMs = 0) => Math.floor((date.getTime() + offsetMs) / 1000);

type StripeEventStub = { created: number; id: string; livemode: boolean; type: string };

function event(id: string, type: string, created: number): StripeEventStub {
  return { created, id, livemode: true, type };
}

/** Lists like Stripe: filtered by type and time, newest first, paged by id. */
function createStripe(events: StripeEventStub[], pageSize = 100) {
  const list = vi.fn(async (params: {
    created: { gte: number; lte: number };
    limit: number;
    starting_after?: string;
    types: string[];
  }) => {
    const matching = events
      .filter((candidate) =>
        params.types.includes(candidate.type) &&
        candidate.created >= params.created.gte &&
        candidate.created <= params.created.lte
      )
      .sort((left, right) => right.created - left.created);
    const start = params.starting_after
      ? matching.findIndex((candidate) => candidate.id === params.starting_after) + 1
      : 0;
    const data = matching.slice(start, start + Math.min(params.limit, pageSize));
    return { data, has_more: start + data.length < matching.length };
  });
  return { list, readStripe: (stripeLiveMode = true) => () => ({
    stripe: { events: { list } } as never,
    stripeLiveMode,
  }) };
}

function createPrisma(recordedEventIds: string[] = []) {
  const findMany = vi.fn(async ({ where }: { where: { eventId: { in: string[] } } }) =>
    where.eventId.in
      .filter((eventId) => recordedEventIds.includes(eventId))
      .map((eventId) => ({ eventId })));
  return { findMany, prisma: { hostedStripeEvent: { findMany } } as never };
}

describe("backfillMissedHostedStripeEvents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.recordHostedStripeEvent.mockResolvedValue({ duplicate: false });
    mocks.startHostedStripeWebhookReconciliationWorkflow.mockResolvedValue(undefined);
  });

  it("never runs in test mode, where the account is shared with every local stack", async () => {
    const stripe = createStripe([event("evt_test", "invoice.paid", seconds(NOW, -10 * 60_000))]);
    const { prisma } = createPrisma();

    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma,
      readStripe: stripe.readStripe(false),
    })).resolves.toEqual({ kind: "skipped" });
    expect(stripe.list).not.toHaveBeenCalled();
  });

  it("records and reconciles every handled event the webhook never delivered, oldest first", async () => {
    const stripe = createStripe([
      event("evt_delivered", "invoice.paid", seconds(NOW, -20 * 60_000)),
      event("evt_missed_schedule", "subscription_schedule.released", seconds(NOW, -10 * 60_000)),
      event("evt_missed_dispute", "charge.dispute.closed", seconds(NOW, -30 * 60_000)),
    ]);
    const { prisma } = createPrisma(["evt_delivered"]);

    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma,
      readStripe: stripe.readStripe(),
    })).resolves.toEqual({
      kind: "complete",
      listed: 3,
      recoveredEventIds: ["evt_missed_dispute", "evt_missed_schedule"],
      truncated: false,
    });
    expect(mocks.recordHostedStripeEvent.mock.calls.map(([call]) => call.event.id)).toEqual([
      "evt_missed_dispute",
      "evt_missed_schedule",
    ]);
    expect(mocks.startHostedStripeWebhookReconciliationWorkflow).toHaveBeenCalledWith({
      eventId: "evt_missed_dispute",
    });
    expect(mocks.scheduleHostedStripeMissedWebhookBatchAlert).toHaveBeenCalledOnce();
    expect(mocks.scheduleHostedStripeMissedWebhookBatchAlert).toHaveBeenCalledWith({
      events: [
        { id: "evt_missed_dispute", type: "charge.dispute.closed" },
        { id: "evt_missed_schedule", type: "subscription_schedule.released" },
      ],
      livemode: true,
    });
  });

  it("asks Stripe for every handled type, at most 20 per request, inside the grace and the recent window", async () => {
    const stripe = createStripe([]);

    await backfillMissedHostedStripeEvents({
      now: NOW,
      prisma: createPrisma().prisma,
      readStripe: stripe.readStripe(),
    });

    const requestedTypes = stripe.list.mock.calls.flatMap(([params]) => params.types);
    expect(requestedTypes.sort()).toEqual([...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES].sort());
    expect(stripe.list.mock.calls.every(([params]) => params.types.length <= 20)).toBe(true);
    expect(stripe.list.mock.calls[0]?.[0].created).toEqual({
      gte: seconds(NOW, -HOSTED_STRIPE_EVENT_BACKFILL_RECENT_MS),
      lte: seconds(NOW, -HOSTED_STRIPE_EVENT_BACKFILL_GRACE_MS),
    });
    expect(mocks.scheduleHostedStripeMissedWebhookBatchAlert).not.toHaveBeenCalled();
  });

  it("leaves an event inside the grace to its webhook and ignores unhandled types", async () => {
    const stripe = createStripe([
      event("evt_fresh", "invoice.paid", seconds(NOW, -60_000)),
      event("evt_unhandled", "customer.updated", seconds(NOW, -10 * 60_000)),
    ]);

    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma: createPrisma().prisma,
      readStripe: stripe.readStripe(),
    })).resolves.toMatchObject({ listed: 0, recoveredEventIds: [] });
    expect(mocks.recordHostedStripeEvent).not.toHaveBeenCalled();
  });

  it("looks back over Stripe's three-day retry window once an hour", async () => {
    const twoDaysAgo = seconds(DEEP_NOW, -2 * 24 * 60 * 60_000);
    const stripe = createStripe([event("evt_old_missed", "customer.subscription.deleted", twoDaysAgo)]);

    await expect(backfillMissedHostedStripeEvents({
      now: DEEP_NOW,
      prisma: createPrisma().prisma,
      readStripe: stripe.readStripe(),
    })).resolves.toMatchObject({ recoveredEventIds: ["evt_old_missed"] });
    expect(stripe.list.mock.calls[0]?.[0].created.gte).toBe(
      seconds(DEEP_NOW, -HOSTED_STRIPE_EVENT_BACKFILL_DEEP_MS),
    );

    // The same event is outside an ordinary minute's window.
    const minute = createStripe([event("evt_old_missed", "customer.subscription.deleted", twoDaysAgo)]);
    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma: createPrisma().prisma,
      readStripe: minute.readStripe(),
    })).resolves.toMatchObject({ recoveredEventIds: [] });
  });

  it("pages through Stripe and reports when the page budget runs out", async () => {
    const many = Array.from({ length: 25 }, (_, index) =>
      event(`evt_page_${String(index).padStart(2, "0")}`, "invoice.paid", seconds(NOW, -(10 + index) * 60_000) + 1));
    const paged = createStripe(many.slice(0, 15), 2);
    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma: createPrisma().prisma,
      readStripe: paged.readStripe(),
    })).resolves.toMatchObject({ listed: 15, truncated: false });

    const capped = createStripe(many, 2);
    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma: createPrisma().prisma,
      readStripe: capped.readStripe(),
    })).resolves.toMatchObject({ listed: 20, truncated: true });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.stripe-event-backfill",
      { kind: "truncated", listed: 20 },
    );
  });

  it("skips a receipt the webhook wrote meanwhile and keeps going after one failure", async () => {
    const stripe = createStripe([
      event("evt_raced", "invoice.paid", seconds(NOW, -30 * 60_000)),
      event("evt_broken", "invoice.paid", seconds(NOW, -20 * 60_000)),
      event("evt_missed", "invoice.paid", seconds(NOW, -10 * 60_000)),
    ]);
    mocks.recordHostedStripeEvent.mockImplementation(async ({ event: recorded }: { event: { id: string } }) => {
      if (recorded.id === "evt_broken") {
        throw new Error("Synthetic database failure.");
      }
      return { duplicate: recorded.id === "evt_raced" };
    });

    await expect(backfillMissedHostedStripeEvents({
      now: NOW,
      prisma: createPrisma().prisma,
      readStripe: stripe.readStripe(),
    })).resolves.toMatchObject({ recoveredEventIds: ["evt_missed"] });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.stripe-event-backfill",
      { kind: "event_failed", reason: "unhandled", stripeType: "invoice.paid" },
    );
    expect(mocks.scheduleHostedStripeMissedWebhookBatchAlert).toHaveBeenCalledWith({
      events: [{ id: "evt_missed", type: "invoice.paid" }],
      livemode: true,
    });
  });
});
