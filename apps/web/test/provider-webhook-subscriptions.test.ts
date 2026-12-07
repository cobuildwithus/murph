import {
  HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
} from "@murphai/hosted-execution/provider-webhook-events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callHostedTelegramApi: vi.fn(),
  linqApi: vi.fn(),
  linqList: vi.fn(),
  linqUpdate: vi.fn(),
  logHostedOnboardingDiagnostic: vi.fn(),
  stripeClient: vi.fn(),
  stripeList: vi.fn(),
  stripeUpdate: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("stripe", () => ({
  default: class {
    webhookEndpoints = { list: mocks.stripeList, update: mocks.stripeUpdate };
    constructor(key: string, config: unknown) {
      mocks.stripeClient(key, config);
    }
  },
}));
vi.mock("@/src/lib/hosted-onboarding/logging", () => ({
  logHostedOnboardingDiagnostic: mocks.logHostedOnboardingDiagnostic,
}));
vi.mock("@/src/lib/hosted-onboarding/telegram-client", () => ({
  callHostedTelegramApi: mocks.callHostedTelegramApi,
}));
vi.mock("@/src/lib/linq/api", () => ({
  runLinqApiRequest: (input: { apiBaseUrl: string; apiToken: string; request: (client: unknown) => unknown }) => {
    mocks.linqApi(input.apiBaseUrl, input.apiToken);
    return input.request({ webhookSubscriptions: { list: mocks.linqList, update: mocks.linqUpdate } });
  },
}));

import { runHostedProviderWebhookSubscriptionAlertMonitor } from "@/src/lib/hosted-operational-alert/provider-webhook-subscription-monitor";
import {
  describeProviderWebhookProblem,
  PROVIDER_WEBHOOK_ADAPTERS,
  readProviderWebhookSubscriptionHealth,
  type ProviderWebhookAdapter,
  type ProviderWebhookEnv,
  type ProviderWebhookProvider,
  type ProviderWebhookSyncAdapter,
} from "@/src/lib/hosted-operational-alert/provider-webhook-subscriptions";

const NOW = new Date("2026-08-14T09:17:05.000Z");
const nowSeconds = NOW.getTime() / 1000;
const ENV = {
  HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://app.example.test",
  LINQ_API_BASE_URL: "https://linq.example.test/api",
  LINQ_API_TOKEN: "linq-token",
  STRIPE_SECRET_KEY: "rk_live_synthetic",
  TELEGRAM_BOT_TOKEN: "telegram-token",
  TELEGRAM_WEBHOOK_SECRET: "telegram-secret",
};

function adapter(provider: ProviderWebhookProvider): ProviderWebhookSyncAdapter {
  const found = PROVIDER_WEBHOOK_ADAPTERS.find((candidate) => candidate.provider === provider);
  if (!found) throw new Error(`No ${provider} adapter.`);
  return found;
}

const check = (provider: ProviderWebhookProvider, env: ProviderWebhookEnv = ENV) =>
  adapter(provider).check({ env, now: NOW });
const sync = (provider: ProviderWebhookProvider, env: ProviderWebhookEnv = ENV) =>
  adapter(provider).sync({ env });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Stripe adapter", () => {
  const MURPH_URL = "https://www.withmurph.ai/api/hosted-onboarding/stripe/webhook";
  const endpoint = (overrides: { enabled_events?: readonly string[]; id?: string; status?: string; url?: string } = {}) =>
    ({ enabled_events: [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES], id: "we_murph", status: "enabled", url: MURPH_URL, ...overrides });

  beforeEach(() => {
    mocks.stripeList.mockResolvedValue({ data: [endpoint()] });
  });

  it("is unconfigured without a live key, so test-mode stacks never read", async () => {
    await expect(check("Stripe", { ...ENV, STRIPE_SECRET_KEY: undefined })).resolves.toBeNull();
    await expect(check("Stripe", { ...ENV, STRIPE_SECRET_KEY: "sk_test_synthetic" })).resolves.toBeNull();
    expect(mocks.stripeClient).not.toHaveBeenCalled();
  });

  it("is quiet when the endpoint subscribes to every handled type or to all events", async () => {
    await expect(check("Stripe")).resolves.toEqual([]);
    expect(mocks.stripeClient).toHaveBeenCalledWith("rk_live_synthetic", { timeout: 10_000 });
    mocks.stripeList.mockResolvedValue({ data: [endpoint({ enabled_events: ["*"] })] });
    await expect(check("Stripe")).resolves.toEqual([]);
  });

  it("names the exact missing types, as on Dec 6 before payment_intent events were added", async () => {
    mocks.stripeList.mockResolvedValue({
      data: [
        endpoint({ enabled_events: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("payment_intent.")) }),
        // Another product's endpoint on the same account is not Murph's concern.
        endpoint({ enabled_events: ["invoice.paid"], id: "we_other", url: "https://example.com/hooks/stripe" }),
      ],
    });
    await expect(check("Stripe")).resolves.toEqual([{
      kind: "missing_types",
      provider: "Stripe",
      types: ["payment_intent.canceled", "payment_intent.payment_failed", "payment_intent.processing", "payment_intent.succeeded"],
    }]);

    await expect(sync("Stripe")).resolves.toBe("Set 1 endpoint(s) to the 31 code-owned event types.");
    expect(mocks.stripeUpdate).toHaveBeenCalledOnce();
    expect(mocks.stripeUpdate).toHaveBeenCalledWith("we_murph", { enabled_events: [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES] });
  });

  it("checks every enabled Murph endpoint and never creates one", async () => {
    mocks.stripeList.mockResolvedValue({
      data: [
        endpoint(),
        endpoint({
          enabled_events: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => type !== "invoice.paid"),
          id: "we_preview",
          url: "https://murph-preview.example.com/api/hosted-onboarding/stripe/webhook",
        }),
      ],
    });
    await expect(check("Stripe")).resolves.toEqual([{ kind: "missing_types", provider: "Stripe", types: ["invoice.paid"] }]);

    mocks.stripeList.mockResolvedValue({ data: [endpoint({ status: "disabled" })] });
    await expect(check("Stripe")).resolves.toEqual([
      { kind: "no_endpoint", provider: "Stripe", target: "/api/hosted-onboarding/stripe/webhook" },
    ]);
    await expect(sync("Stripe")).resolves.toMatch(/^No enabled live endpoint/u);
    expect(mocks.stripeUpdate).not.toHaveBeenCalled();
  });
});

describe("Linq adapter", () => {
  const TARGET = "https://app.example.test/api/hosted-onboarding/linq/webhook";
  const subscription = (overrides: { id?: string; is_active?: boolean; subscribed_events?: readonly string[]; target_url?: string } = {}) => ({
    id: "sub_murph",
    is_active: true,
    subscribed_events: [...HOSTED_LINQ_WEBHOOK_EVENT_TYPES],
    target_url: `${TARGET}?version=2026-02-03`,
    ...overrides,
  });

  it("is unconfigured without a token or a public origin", async () => {
    await expect(check("Linq", { ...ENV, LINQ_API_TOKEN: undefined })).resolves.toBeNull();
    await expect(check("Linq", { ...ENV, HOSTED_ONBOARDING_PUBLIC_BASE_URL: undefined })).resolves.toBeNull();
    expect(mocks.linqList).not.toHaveBeenCalled();
  });

  it("accepts an active subscription at the app's origin with every type and the pinned version", async () => {
    mocks.linqList.mockResolvedValue({ subscriptions: [subscription()] });
    await expect(check("Linq")).resolves.toEqual([]);
    expect(mocks.linqApi).toHaveBeenCalledWith("https://linq.example.test/api", "linq-token");
  });

  it("ignores local tunnels and inactive subscriptions, and never creates one", async () => {
    mocks.linqList.mockResolvedValue({
      subscriptions: [
        subscription({ id: "sub_tunnel", subscribed_events: ["message.received"], target_url: "https://tunnel.example.test/api/hosted-onboarding/linq/webhook" }),
        subscription({ is_active: false }),
      ],
    });
    await expect(check("Linq")).resolves.toEqual([{ kind: "no_endpoint", provider: "Linq", target: TARGET }]);
    await expect(sync("Linq")).resolves.toMatch(/^No active subscription/u);
    expect(mocks.linqUpdate).not.toHaveBeenCalled();
  });

  it("names an unpinned payload version and the missing poll types, and sync pins both", async () => {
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

    await expect(sync("Linq")).resolves.toBe(
      `Set 1 subscription(s) to ${TARGET}?version=2026-02-03 with the 14 code-owned event types.`,
    );
    expect(mocks.linqUpdate).toHaveBeenCalledWith("sub_murph", {
      subscribed_events: [...HOSTED_LINQ_WEBHOOK_EVENT_TYPES],
      target_url: `${TARGET}?version=2026-02-03`,
    }, { signal: undefined });
  });
});

describe("Telegram adapter", () => {
  const WEBHOOK_URL = "https://app.example.test/api/hosted-onboarding/telegram/webhook";
  const info = (result: Record<string, unknown>) =>
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: true, result: { pending_update_count: 0, url: WEBHOOK_URL, ...result } });

  it("is unconfigured without a bot token or a public origin", async () => {
    await expect(check("Telegram", { ...ENV, TELEGRAM_BOT_TOKEN: undefined })).resolves.toBeNull();
    await expect(check("Telegram", { ...ENV, HOSTED_ONBOARDING_PUBLIC_BASE_URL: undefined })).resolves.toBeNull();
    expect(mocks.callHostedTelegramApi).not.toHaveBeenCalled();
  });

  it("accepts the code-owned updates at the app's webhook", async () => {
    info({ allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES] });
    await expect(check("Telegram")).resolves.toEqual([]);
    expect(mocks.callHostedTelegramApi).toHaveBeenCalledWith({
      body: {}, botToken: "telegram-token", method: "getWebhookInfo", readJson: true,
    });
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

  it("sync always resends the url and secret with the code-owned updates", async () => {
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: true, result: true });
    await expect(sync("Telegram")).resolves.toBe(`Set the webhook to ${WEBHOOK_URL} with the 7 code-owned update types.`);
    expect(mocks.callHostedTelegramApi).toHaveBeenCalledWith({
      body: { allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES], secret_token: "telegram-secret", url: WEBHOOK_URL },
      botToken: "telegram-token",
      method: "setWebhook",
      readJson: true,
    });

    mocks.callHostedTelegramApi.mockClear();
    await expect(sync("Telegram", { ...ENV, TELEGRAM_WEBHOOK_SECRET: undefined })).resolves.toMatch(/nothing sent\.$/u);
    expect(mocks.callHostedTelegramApi).not.toHaveBeenCalled();
  });
});

describe("readProviderWebhookSubscriptionHealth", () => {
  it("collects every provider's problems and turns a failed read into one unavailable problem", async () => {
    const adapters: ProviderWebhookAdapter[] = [
      { provider: "Linq", check: async () => null },
      { provider: "Stripe", check: async () => { throw new Error("This API key lacks webhook endpoint read access."); } },
      { provider: "Telegram", check: async () => [{ kind: "missing_types", provider: "Telegram", types: ["poll_answer"] }] },
    ];
    await expect(readProviderWebhookSubscriptionHealth({ adapters, env: ENV, now: NOW })).resolves.toEqual({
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
    await expect(readProviderWebhookSubscriptionHealth({ adapters: adapters.slice(0, 1), env: ENV, now: NOW }))
      .resolves.toEqual({ anomalous: false, problems: [] });
  });

  it("reads Telegram's response strictly", async () => {
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: false, description: "Unauthorized" });
    await expect(readProviderWebhookSubscriptionHealth({ adapters: [adapter("Telegram")], env: ENV, now: NOW }))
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
    const checkSpy = vi.fn(async () => []);
    await expect(runHostedProviderWebhookSubscriptionAlertMonitor({ adapters: [{ check: checkSpy, provider: "Linq" }], env: ENV }))
      .resolves.toEqual({ configured: false, outcome: "disabled" });
    expect(checkSpy).not.toHaveBeenCalled();
  });
});
