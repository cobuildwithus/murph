import { HOSTED_STRIPE_WEBHOOK_EVENT_TYPES } from "@murphai/hosted-execution/provider-webhook-events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  logHostedOnboardingDiagnostic: vi.fn(),
  scheduleHostedStripeWebhookSubscriptionAlert: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/hosted-onboarding/logging", () => ({
  logHostedOnboardingDiagnostic: mocks.logHostedOnboardingDiagnostic,
}));
vi.mock("@/src/lib/hosted-onboarding/stripe-alert-email", () => ({
  scheduleHostedStripeWebhookSubscriptionAlert:
    mocks.scheduleHostedStripeWebhookSubscriptionAlert,
}));

import {
  checkHostedStripeWebhookSubscription,
  HOSTED_STRIPE_WEBHOOK_SUBSCRIPTION_CHECK_MINUTE,
} from "@/src/lib/hosted-onboarding/stripe-webhook-subscription-check";

const CHECK_AT = new Date(
  `2026-08-14T09:${String(HOSTED_STRIPE_WEBHOOK_SUBSCRIPTION_CHECK_MINUTE).padStart(2, "0")}:05.000Z`,
);
const MURPH_URL = "https://www.withmurph.ai/api/hosted-onboarding/stripe/webhook";

function endpoint(overrides: { enabled_events?: string[]; status?: string; url?: string } = {}) {
  return {
    enabled_events: [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES],
    status: "enabled",
    url: MURPH_URL,
    ...overrides,
  };
}

function readStripe(stripeLiveMode = true) {
  return () => ({
    stripe: { webhookEndpoints: { list: mocks.list } } as never,
    stripeLiveMode,
  });
}

describe("checkHostedStripeWebhookSubscription", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockResolvedValue({ data: [endpoint()] });
  });

  it("runs once an hour and never in test mode", async () => {
    const readStripeSpy = vi.fn(readStripe());
    await expect(checkHostedStripeWebhookSubscription({
      now: new Date("2026-08-14T09:18:00.000Z"),
      readStripe: readStripeSpy,
    })).resolves.toEqual({ kind: "skipped" });
    expect(readStripeSpy).not.toHaveBeenCalled();

    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(false),
    })).resolves.toEqual({ kind: "skipped" });
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("is quiet when the endpoint subscribes to every handled type or to all events", async () => {
    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(),
    })).resolves.toEqual({ kind: "complete" });

    mocks.list.mockResolvedValue({ data: [endpoint({ enabled_events: ["*"] })] });
    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(),
    })).resolves.toEqual({ kind: "complete" });
    expect(mocks.scheduleHostedStripeWebhookSubscriptionAlert).not.toHaveBeenCalled();
  });

  it("alerts with the exact missing types, as on Dec 6 before payment_intent events were added", async () => {
    mocks.list.mockResolvedValue({
      data: [
        endpoint({
          enabled_events: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter(
            (type) => !type.startsWith("payment_intent."),
          ),
        }),
        // Another product's endpoint on the same account is not Murph's concern.
        endpoint({ enabled_events: ["invoice.paid"], url: "https://example.com/hooks/stripe" }),
      ],
    });

    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(),
    })).resolves.toEqual({
      endpointFound: true,
      kind: "incomplete",
      missingEventTypes: [
        "payment_intent.canceled",
        "payment_intent.payment_failed",
        "payment_intent.processing",
        "payment_intent.succeeded",
      ],
    });
    expect(mocks.scheduleHostedStripeWebhookSubscriptionAlert).toHaveBeenCalledWith({
      checkedOn: "2026-08-14",
      endpointFound: true,
      livemode: true,
      missingEventTypes: [
        "payment_intent.canceled",
        "payment_intent.payment_failed",
        "payment_intent.processing",
        "payment_intent.succeeded",
      ],
    });
  });

  it("checks every enabled Murph endpoint and alerts when none is enabled", async () => {
    mocks.list.mockResolvedValue({
      data: [
        endpoint(),
        endpoint({
          enabled_events: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => type !== "invoice.paid"),
          url: "https://murph-preview.example.com/api/hosted-onboarding/stripe/webhook",
        }),
      ],
    });
    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(),
    })).resolves.toMatchObject({ kind: "incomplete", missingEventTypes: ["invoice.paid"] });

    mocks.list.mockResolvedValue({ data: [endpoint({ status: "disabled" })] });
    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(),
    })).resolves.toEqual({
      endpointFound: false,
      kind: "incomplete",
      missingEventTypes: [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES],
    });
  });

  it("reports an unreadable endpoint list without alerting", async () => {
    mocks.list.mockRejectedValue(new Error("This API key lacks webhook endpoint read access."));
    await expect(checkHostedStripeWebhookSubscription({
      now: CHECK_AT,
      readStripe: readStripe(),
    })).resolves.toEqual({ kind: "unavailable" });
    expect(mocks.scheduleHostedStripeWebhookSubscriptionAlert).not.toHaveBeenCalled();
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-onboarding.stripe-webhook-subscription-check",
      { kind: "unavailable" },
    );
  });
});
