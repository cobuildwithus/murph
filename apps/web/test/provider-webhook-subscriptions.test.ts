import {
  HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
} from "@murphai/hosted-execution/provider-webhook-events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callHostedTelegramApi: vi.fn(),
  environment: { linqApiBaseUrl: "https://linq.example.test/api", linqApiToken: "linq-token" as string | null, telegramBotToken: "telegram-token" as string | null },
  linqList: vi.fn(),
  logHostedOnboardingDiagnostic: vi.fn(),
  publicOrigin: "https://app.example.test" as string | null,
  stripe: { liveMode: true, list: vi.fn(), present: true },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/hosted-onboarding/logging", () => ({
  logHostedOnboardingDiagnostic: mocks.logHostedOnboardingDiagnostic,
}));
vi.mock("@/src/lib/hosted-onboarding/runtime", () => ({
  getHostedOnboardingEnvironment: () => mocks.environment,
  getHostedOnboardingStripe: () => (mocks.stripe.present ? {} : null),
  requireHostedStripeApiMode: () => ({
    stripe: { webhookEndpoints: { list: mocks.stripe.list } },
    stripeLiveMode: mocks.stripe.liveMode,
  }),
}));
vi.mock("@/src/lib/hosted-onboarding/telegram-client", () => ({
  callHostedTelegramApi: mocks.callHostedTelegramApi,
}));
vi.mock("@/src/lib/hosted-web/public-url", () => ({
  resolveHostedPublicOrigin: () => mocks.publicOrigin,
}));
vi.mock("@/src/lib/linq/api", () => ({
  runLinqApiRequest: (input: { request: (client: unknown) => unknown }) =>
    input.request({ webhookSubscriptions: { list: mocks.linqList } }),
}));

import { runHostedProviderWebhookSubscriptionAlertMonitor } from "@/src/lib/hosted-operational-alert/provider-webhook-subscription-monitor";
import {
  describeProviderWebhookProblem,
  PROVIDER_WEBHOOK_ADAPTERS,
  readProviderWebhookSubscriptionHealth,
  type ProviderWebhookAdapter,
  type ProviderWebhookProvider,
} from "@/src/lib/hosted-operational-alert/provider-webhook-subscriptions";

const NOW = new Date("2026-08-14T09:17:05.000Z");
const nowSeconds = NOW.getTime() / 1000;

function adapter(provider: ProviderWebhookProvider): ProviderWebhookAdapter {
  const found = PROVIDER_WEBHOOK_ADAPTERS.find((candidate) => candidate.provider === provider);
  if (!found) throw new Error(`No ${provider} adapter.`);
  return found;
}

const check = (provider: ProviderWebhookProvider) => adapter(provider).check({ now: NOW });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.environment.linqApiToken = "linq-token";
  mocks.environment.telegramBotToken = "telegram-token";
  mocks.publicOrigin = "https://app.example.test";
  Object.assign(mocks.stripe, { liveMode: true, present: true });
});

describe("Stripe adapter", () => {
  const MURPH_URL = "https://www.withmurph.ai/api/hosted-onboarding/stripe/webhook";
  const endpoint = (overrides: { enabled_events?: readonly string[]; status?: string; url?: string } = {}) =>
    ({ enabled_events: [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES], status: "enabled", url: MURPH_URL, ...overrides });

  beforeEach(() => {
    mocks.stripe.list.mockResolvedValue({ data: [endpoint()] });
  });

  it("is quiet without a Stripe key and never reads in test mode", async () => {
    mocks.stripe.present = false;
    await expect(check("Stripe")).resolves.toEqual([]);
    mocks.stripe.present = true;
    mocks.stripe.liveMode = false;
    await expect(check("Stripe")).resolves.toEqual([]);
    expect(mocks.stripe.list).not.toHaveBeenCalled();
  });

  it("is quiet when the endpoint subscribes to every handled type or to all events", async () => {
    await expect(check("Stripe")).resolves.toEqual([]);
    mocks.stripe.list.mockResolvedValue({ data: [endpoint({ enabled_events: ["*"] })] });
    await expect(check("Stripe")).resolves.toEqual([]);
  });

  it("names the exact missing types, as on Dec 6 before payment_intent events were added", async () => {
    mocks.stripe.list.mockResolvedValue({
      data: [
        endpoint({ enabled_events: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("payment_intent.")) }),
        // Another product's endpoint on the same account is not Murph's concern.
        endpoint({ enabled_events: ["invoice.paid"], url: "https://example.com/hooks/stripe" }),
      ],
    });
    await expect(check("Stripe")).resolves.toEqual([{
      kind: "missing_types",
      provider: "Stripe",
      types: ["payment_intent.canceled", "payment_intent.payment_failed", "payment_intent.processing", "payment_intent.succeeded"],
    }]);
  });

  it("checks every enabled Murph endpoint and reports a missing endpoint when none is enabled", async () => {
    mocks.stripe.list.mockResolvedValue({
      data: [
        endpoint(),
        endpoint({
          enabled_events: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => type !== "invoice.paid"),
          url: "https://murph-preview.example.com/api/hosted-onboarding/stripe/webhook",
        }),
      ],
    });
    await expect(check("Stripe")).resolves.toEqual([{ kind: "missing_types", provider: "Stripe", types: ["invoice.paid"] }]);

    mocks.stripe.list.mockResolvedValue({ data: [endpoint({ status: "disabled" })] });
    await expect(check("Stripe")).resolves.toEqual([
      { kind: "no_endpoint", provider: "Stripe", target: "/api/hosted-onboarding/stripe/webhook" },
    ]);
  });
});

describe("Linq adapter", () => {
  const TARGET = "https://app.example.test/api/hosted-onboarding/linq/webhook";
  const subscription = (overrides: { is_active?: boolean; subscribed_events?: readonly string[]; target_url?: string } = {}) => ({
    is_active: true,
    subscribed_events: [...HOSTED_LINQ_WEBHOOK_EVENT_TYPES],
    target_url: `${TARGET}?version=2026-02-03`,
    ...overrides,
  });

  it("is quiet without a token or a public origin", async () => {
    mocks.environment.linqApiToken = null;
    await expect(check("Linq")).resolves.toEqual([]);
    mocks.environment.linqApiToken = "linq-token";
    mocks.publicOrigin = null;
    await expect(check("Linq")).resolves.toEqual([]);
    expect(mocks.linqList).not.toHaveBeenCalled();
  });

  it("accepts an active subscription at the app's origin with every type and the pinned version", async () => {
    mocks.linqList.mockResolvedValue({ subscriptions: [subscription()] });
    await expect(check("Linq")).resolves.toEqual([]);
  });

  it("ignores local tunnels and inactive subscriptions", async () => {
    mocks.linqList.mockResolvedValue({
      subscriptions: [
        subscription({ subscribed_events: ["message.received"], target_url: "https://tunnel.example.test/api/hosted-onboarding/linq/webhook" }),
        subscription({ is_active: false }),
      ],
    });
    await expect(check("Linq")).resolves.toEqual([{ kind: "no_endpoint", provider: "Linq", target: TARGET }]);
  });

  it("names an unpinned payload version and the missing poll types", async () => {
    mocks.linqList.mockResolvedValue({
      subscriptions: [subscription({
        subscribed_events: HOSTED_LINQ_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("poll.")),
        target_url: TARGET,
      })],
    });
    await expect(check("Linq")).resolves.toEqual([
      { kind: "wrong_version", provider: "Linq", version: null },
      { kind: "missing_types", provider: "Linq", types: ["poll.vote.added", "poll.vote.removed"] },
    ]);
  });
});

describe("Telegram adapter", () => {
  const WEBHOOK_URL = "https://app.example.test/api/hosted-onboarding/telegram/webhook";
  const info = (result: Record<string, unknown>) =>
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: true, result: { pending_update_count: 0, url: WEBHOOK_URL, ...result } });

  it("is quiet without a bot token or a public origin", async () => {
    mocks.environment.telegramBotToken = null;
    await expect(check("Telegram")).resolves.toEqual([]);
    mocks.environment.telegramBotToken = "telegram-token";
    mocks.publicOrigin = null;
    await expect(check("Telegram")).resolves.toEqual([]);
    expect(mocks.callHostedTelegramApi).not.toHaveBeenCalled();
  });

  it("accepts the code-owned updates at the app's webhook", async () => {
    info({ allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES] });
    await expect(check("Telegram")).resolves.toEqual([]);
    expect(mocks.callHostedTelegramApi).toHaveBeenCalledWith({ body: {}, method: "getWebhookInfo", readJson: true });
  });

  it("treats unset allowed_updates as Telegram's default, which drops reactions", async () => {
    info({});
    await expect(check("Telegram")).resolves.toEqual([
      { kind: "missing_types", provider: "Telegram", types: ["message_reaction", "message_reaction_count"] },
    ]);
  });

  it("reports a webhook pointed at a tunnel or unset", async () => {
    info({ allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES], url: "https://tunnel.example.test/api/hosted-onboarding/telegram/webhook" });
    await expect(check("Telegram")).resolves.toEqual([{ kind: "no_endpoint", provider: "Telegram", target: WEBHOOK_URL }]);
    info({ url: "" });
    await expect(check("Telegram")).resolves.toEqual([{ kind: "no_endpoint", provider: "Telegram", target: WEBHOOK_URL }]);
  });

  it("reports a recent delivery error only while updates wait", async () => {
    const failing = {
      allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES],
      last_error_date: nowSeconds - 60,
      last_error_message: "Wrong response from the webhook:\n401 Unauthorized",
      pending_update_count: 3,
    };
    info(failing);
    await expect(check("Telegram")).resolves.toEqual([{
      error: "Wrong response from the webhook: 401 Unauthorized",
      kind: "delivery_failing",
      pendingUpdates: 3,
      provider: "Telegram",
    }]);
    info({ ...failing, pending_update_count: 0 });
    await expect(check("Telegram")).resolves.toEqual([]);
    info({ ...failing, last_error_date: nowSeconds - 60 * 60 });
    await expect(check("Telegram")).resolves.toEqual([]);
  });
});

describe("readProviderWebhookSubscriptionHealth", () => {
  it("collects every provider's problems and turns a failed read into one unavailable problem", async () => {
    const adapters: ProviderWebhookAdapter[] = [
      { provider: "Linq", check: async () => [] },
      { provider: "Stripe", check: async () => { throw new Error("This API key lacks webhook endpoint read access."); } },
      { provider: "Telegram", check: async () => [{ kind: "missing_types", provider: "Telegram", types: ["poll_answer"] }] },
    ];
    await expect(readProviderWebhookSubscriptionHealth({ adapters, now: NOW })).resolves.toEqual({
      anomalous: true,
      problems: [
        { kind: "unavailable", provider: "Stripe" },
        { kind: "missing_types", provider: "Telegram", types: ["poll_answer"] },
      ],
    });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledWith(
      "hosted-operational-alert.provider-webhook-subscription",
      { kind: "unavailable", provider: "Stripe", reason: "unhandled" },
    );
    await expect(readProviderWebhookSubscriptionHealth({ adapters: adapters.slice(0, 1), now: NOW }))
      .resolves.toEqual({ anomalous: false, problems: [] });
  });

  it("reads Telegram's response strictly", async () => {
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: false, description: "Unauthorized" });
    await expect(readProviderWebhookSubscriptionHealth({ adapters: [adapter("Telegram")], now: NOW }))
      .resolves.toEqual({ anomalous: true, problems: [{ kind: "unavailable", provider: "Telegram" }] });
  });

  it("describes each problem in one line", () => {
    expect([
      describeProviderWebhookProblem({ kind: "unavailable", provider: "Linq" }),
      describeProviderWebhookProblem({ kind: "no_endpoint", provider: "Stripe", target: "/api/hosted-onboarding/stripe/webhook" }),
      describeProviderWebhookProblem({ kind: "missing_types", provider: "Stripe", types: ["payment_intent.succeeded"] }),
      describeProviderWebhookProblem({ kind: "wrong_version", provider: "Linq", version: null }),
      describeProviderWebhookProblem({ error: "Connection timed out", kind: "delivery_failing", pendingUpdates: 2, provider: "Telegram" }),
    ]).toEqual([
      "Linq: could not read the webhook subscription.",
      "Stripe: no active webhook targets /api/hosted-onboarding/stripe/webhook, so none of its webhooks reach Murph.",
      "Stripe: the webhook lacks 1 type Murph acts on: payment_intent.succeeded.",
      "Linq: the webhook asks for payload version (none), not 2026-02-03, so edited messages and poll votes never arrive.",
      "Telegram: 2 updates waiting; last delivery error: Connection timed out",
    ]);
  });
});

describe("runHostedProviderWebhookSubscriptionAlertMonitor", () => {
  it("reads no provider when operator alerts are not configured", async () => {
    const check = vi.fn(async () => []);
    await expect(runHostedProviderWebhookSubscriptionAlertMonitor({ adapters: [{ check, provider: "Linq" }], env: {} }))
      .resolves.toEqual({ configured: false, outcome: "disabled" });
    expect(check).not.toHaveBeenCalled();
  });
});
