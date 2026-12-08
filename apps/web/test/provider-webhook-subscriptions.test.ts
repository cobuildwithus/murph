import {
  HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
} from "@murphai/hosted-execution/provider-webhook-events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  checkProviderWebhookSubscription,
  describeProviderWebhookError,
  describeProviderWebhookProblem,
  PROVIDER_WEBHOOK_ADAPTERS,
  repairProviderWebhookSubscription,
  type ProviderWebhookAdapter,
  type ProviderWebhookEnv,
  type ProviderWebhookProblem,
  type ProviderWebhookProvider,
} from "@/src/lib/hosted-operational-alert/provider-webhook-subscriptions";

const ENV = {
  HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://app.example.test",
  LINQ_API_BASE_URL: "https://linq.example.test/api",
  LINQ_API_TOKEN: "linq-token",
  STRIPE_SECRET_KEY: "rk_live_synthetic",
  TELEGRAM_BOT_TOKEN: "telegram-token",
  TELEGRAM_WEBHOOK_SECRET: "telegram-secret",
};

function adapter(provider: ProviderWebhookProvider): ProviderWebhookAdapter {
  const found = PROVIDER_WEBHOOK_ADAPTERS.find((candidate) => candidate.provider === provider);
  if (!found) throw new Error(`No ${provider} adapter.`);
  return found;
}

const check = (provider: ProviderWebhookProvider, env: ProviderWebhookEnv = ENV) =>
  adapter(provider).check({ env });
const sync = (provider: ProviderWebhookProvider, env: ProviderWebhookEnv = ENV) =>
  adapter(provider).sync({ env });

beforeEach(() => {
  vi.clearAllMocks();
});

/** What a sync must send: every current type kept, every listed type added. */
const withListed = (current: readonly string[], listed: readonly string[]) => [...new Set([...current, ...listed])];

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

    await expect(sync("Stripe")).resolves.toBe("Added the missing code-owned event types to 1 endpoint(s).");
    expect(mocks.stripeUpdate).toHaveBeenCalledOnce();
    expect(mocks.stripeUpdate).toHaveBeenCalledWith("we_murph", {
      enabled_events: withListed(
        HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("payment_intent.")),
        HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
      ),
    });
  });

  it("sync keeps a type added by hand and leaves complete endpoints alone", async () => {
    const lacking = ["customer.updated", ...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => type !== "invoice.paid")];
    mocks.stripeList.mockResolvedValue({
      data: [endpoint({ enabled_events: lacking }), endpoint({ enabled_events: ["*"], id: "we_all" }), endpoint({ id: "we_complete" })],
    });
    await expect(sync("Stripe")).resolves.toBe("Added the missing code-owned event types to 1 endpoint(s).");
    expect(mocks.stripeUpdate).toHaveBeenCalledExactlyOnceWith("we_murph", { enabled_events: [...lacking, "invoice.paid"] });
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
      "Added the missing code-owned event types and payload version 2026-02-03 to 1 subscription(s).",
    );
    expect(mocks.linqUpdate).toHaveBeenCalledWith("sub_murph", {
      subscribed_events: withListed(HOSTED_LINQ_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("poll.")), HOSTED_LINQ_WEBHOOK_EVENT_TYPES),
      target_url: `${TARGET}?version=2026-02-03`,
    });
  });

  it("sync still adds the types when another subscription already holds the pinned URL, and says why the URL stayed", async () => {
    // Linq allows a URL once per account, inactive subscriptions included.
    const unpinned = { subscribed_events: HOSTED_LINQ_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("poll.")), target_url: TARGET };
    mocks.linqList.mockResolvedValue({
      subscriptions: [subscription(unpinned), subscription({ id: "sub_old", is_active: false })],
    });
    await expect(sync("Linq")).resolves.toBe([
      "Added the missing code-owned event types and payload version 2026-02-03 to 1 subscription(s).",
      `1 kept an unpinned URL because another Linq subscription already uses ${TARGET}?version=2026-02-03, and Linq allows a URL once per account; delete that one or pin this one by hand.`,
    ].join(" "));
    expect(mocks.linqUpdate).toHaveBeenCalledExactlyOnceWith("sub_murph", {
      subscribed_events: withListed(unpinned.subscribed_events, HOSTED_LINQ_WEBHOOK_EVENT_TYPES),
    });

    // Of two unpinned subscriptions, only the first can take the pinned URL.
    mocks.linqUpdate.mockClear();
    mocks.linqList.mockResolvedValue({ subscriptions: [subscription(unpinned), subscription({ ...unpinned, id: "sub_second" })] });
    await expect(sync("Linq")).resolves.toMatch(/to 2 subscription\(s\)\. 1 kept an unpinned URL/u);
    expect(mocks.linqUpdate.mock.calls.map(([id, body]) => [id, "target_url" in body])).toEqual([["sub_murph", true], ["sub_second", false]]);
  });

  it("sync sends nothing for a complete subscription whose URL cannot move, so a repeat pass never writes", async () => {
    mocks.linqList.mockResolvedValue({
      subscriptions: [subscription({ target_url: TARGET }), subscription({ id: "sub_old", is_active: false })],
    });
    await expect(sync("Linq")).resolves.toBe(
      `1 kept an unpinned URL because another Linq subscription already uses ${TARGET}?version=2026-02-03, and Linq allows a URL once per account; delete that one or pin this one by hand.`,
    );
    mocks.linqList.mockResolvedValue({ subscriptions: [subscription()] });
    await expect(sync("Linq")).resolves.toBe("Every subscription already has the code-owned types and version; nothing sent.");
    expect(mocks.linqUpdate).not.toHaveBeenCalled();
  });

  it("sync leaves a pinned subscription's URL alone and skips a complete one", async () => {
    const lacking = ["chat.typing_indicator.started", ...HOSTED_LINQ_WEBHOOK_EVENT_TYPES.filter((type) => type !== "message.edited")];
    mocks.linqList.mockResolvedValue({
      subscriptions: [subscription({ subscribed_events: lacking }), subscription({ id: "sub_complete" })],
    });
    await expect(sync("Linq")).resolves.toBe(
      "Added the missing code-owned event types and payload version 2026-02-03 to 1 subscription(s).",
    );
    expect(mocks.linqUpdate).toHaveBeenCalledExactlyOnceWith("sub_murph", {
      subscribed_events: [...lacking, "message.edited"],
    });
  });
});

describe("Telegram adapter", () => {
  const WEBHOOK_URL = "https://app.example.test/api/hosted-onboarding/telegram/webhook";
  const info = (result: Record<string, unknown>) =>
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: true, result: { pending_update_count: 0, url: WEBHOOK_URL, ...result } });
  const probe = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", probe);
    probe.mockResolvedValue(new Response(JSON.stringify({ error: { code: "INVALID_JSON" } }), { status: 400 }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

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

  it("sync proves the secret on the live webhook, then adds the missing types and keeps the rest", async () => {
    mocks.callHostedTelegramApi
      .mockResolvedValueOnce({ ok: true, result: { allowed_updates: ["edited_message", "message"], max_connections: 80, pending_update_count: 0, url: WEBHOOK_URL } })
      .mockResolvedValueOnce({ ok: true, result: true });
    await expect(sync("Telegram")).resolves.toBe("Added the missing code-owned update types to the webhook.");
    expect(probe).toHaveBeenCalledExactlyOnceWith(WEBHOOK_URL, expect.objectContaining({
      body: "", headers: { "x-telegram-bot-api-secret-token": "telegram-secret" }, method: "POST", redirect: "manual",
    }));
    expect(mocks.callHostedTelegramApi).toHaveBeenLastCalledWith({
      body: {
        allowed_updates: withListed(["edited_message", "message"], HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES),
        max_connections: 80,
        secret_token: "telegram-secret",
        url: WEBHOOK_URL,
      },
      botToken: "telegram-token",
      method: "setWebhook",
      readJson: true,
    });
  });

  it("sync names exactly the listed types on a webhook left on Telegram's default set", async () => {
    // Telegram's default also sends types Murph does not handle, such as edits; naming the list stops those.
    mocks.callHostedTelegramApi
      .mockResolvedValueOnce({ ok: true, result: { pending_update_count: 0, url: WEBHOOK_URL } })
      .mockResolvedValueOnce({ ok: true, result: true });
    await expect(sync("Telegram")).resolves.toBe("Added the missing code-owned update types to the webhook.");
    const sent = mocks.callHostedTelegramApi.mock.lastCall?.[0] as { body: { allowed_updates: string[] }; method: string };
    expect(sent.method).toBe("setWebhook");
    expect([...sent.body.allowed_updates].sort()).toEqual([...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES].sort());
  });

  it("sync sends nothing when the webhook already has every listed type", async () => {
    info({ allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES] });
    await expect(sync("Telegram")).resolves.toBe("The webhook already has every code-owned update type; nothing sent.");
    expect(mocks.callHostedTelegramApi).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "getWebhookInfo" }));
    expect(probe).not.toHaveBeenCalled();
  });

  it("sync sends nothing when the live webhook rejects the secret, points elsewhere, or a credential is missing", async () => {
    info({});
    probe.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(sync("Telegram")).resolves.toBe("The live webhook did not accept TELEGRAM_WEBHOOK_SECRET (HTTP 401); nothing sent.");
    expect(mocks.callHostedTelegramApi).not.toHaveBeenCalledWith(expect.objectContaining({ method: "setWebhook" }));

    probe.mockClear();
    info({ url: "https://tunnel.example.test/api/hosted-onboarding/telegram/webhook" });
    await expect(sync("Telegram")).resolves.toBe(`The webhook is not at ${WEBHOOK_URL}; set it by hand. Nothing sent.`);
    expect(probe).not.toHaveBeenCalled();

    mocks.callHostedTelegramApi.mockClear();
    await expect(sync("Telegram", { ...ENV, TELEGRAM_WEBHOOK_SECRET: undefined })).resolves.toMatch(/nothing sent\.$/u);
    expect(mocks.callHostedTelegramApi).not.toHaveBeenCalled();
  });
});

describe("checkProviderWebhookSubscription", () => {
  const fake = (check: ProviderWebhookAdapter["check"]): ProviderWebhookAdapter =>
    ({ check, provider: "Stripe", sync: async () => "unused" });

  /** Runs a check to completion, skipping the pause before its retry. */
  async function settleCheck(adapterUnderTest: ProviderWebhookAdapter) {
    vi.useFakeTimers();
    try {
      const pending = checkProviderWebhookSubscription(adapterUnderTest, { env: ENV });
      await vi.runAllTimersAsync();
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  it("retries one failed read after a pause, and reports a second failure as one unavailable problem", async () => {
    const flaky = vi.fn<ProviderWebhookAdapter["check"]>()
      .mockRejectedValueOnce(new Error("Synthetic timeout."))
      .mockResolvedValueOnce([]);
    vi.useFakeTimers();
    try {
      const pending = checkProviderWebhookSubscription(fake(flaky), { env: ENV });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(flaky).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(mocks.logHostedOnboardingDiagnostic).not.toHaveBeenCalled();

    const down = vi.fn<ProviderWebhookAdapter["check"]>(async () => {
      throw Object.assign(new Error("This API key lacks webhook endpoint read access."), { name: "StripePermissionError", statusCode: 403 });
    });
    await expect(settleCheck(fake(down))).resolves.toEqual([{ kind: "unavailable", provider: "Stripe" }]);
    expect(down).toHaveBeenCalledTimes(2);
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "hosted-operational-alert.provider-webhook-subscription",
      { kind: "unavailable", provider: "Stripe", reason: "StripePermissionError (HTTP 403)" },
    );
    await expect(checkProviderWebhookSubscription(fake(async () => null), { env: ENV })).resolves.toBeNull();
  });

  it("reads Telegram's response strictly", async () => {
    mocks.callHostedTelegramApi.mockResolvedValue({ ok: false, description: "Unauthorized" });
    await expect(settleCheck(adapter("Telegram"))).resolves.toEqual([{ kind: "unavailable", provider: "Telegram" }]);
  });

  it("names a failure by its code or HTTP status, never its message", () => {
    expect(describeProviderWebhookError(Object.assign(new Error("Unauthorized token linq-secret"), { name: "AuthenticationError", status: 401 })))
      .toBe("AuthenticationError (HTTP 401)");
    expect(describeProviderWebhookError(Object.assign(new Error("Rate limited"), { name: "StripeRateLimitError", statusCode: 429 })))
      .toBe("StripeRateLimitError (HTTP 429)");
    expect(describeProviderWebhookError(new TypeError("fetch failed"))).toBe("TypeError");
    expect(describeProviderWebhookError("boom")).toBe("string");
  });

  it("describes each problem in one line", () => {
    expect([
      describeProviderWebhookProblem({ kind: "unavailable", provider: "Linq" }),
      describeProviderWebhookProblem({ kind: "no_endpoint", provider: "Stripe", target: "/api/hosted-onboarding/stripe/webhook" }),
      describeProviderWebhookProblem({ kind: "missing_types", provider: "Stripe", types: ["payment_intent.succeeded"] }),
      describeProviderWebhookProblem({ kind: "wrong_version", provider: "Linq", version: null }),
    ]).toEqual([
      "Linq: could not read the webhook subscription.",
      "Stripe: no active webhook targets /api/hosted-onboarding/stripe/webhook, so none of its webhooks reach Murph.",
      "Stripe: the webhook lacks 1 type Murph acts on: payment_intent.succeeded.",
      "Linq: the webhook URL pins payload version (none), not 2026-02-03, the version Murph parses.",
    ]);
  });
});

describe("repairProviderWebhookSubscription", () => {
  const MISSING: ProviderWebhookProblem[] = [{ kind: "missing_types", provider: "Stripe", types: ["payment_intent.succeeded"] }];
  const fake = (check: ProviderWebhookAdapter["check"], sync: ProviderWebhookAdapter["sync"]): ProviderWebhookAdapter =>
    ({ check, provider: "Stripe", sync });

  it("adds what is missing, reads again, and reports nothing left", async () => {
    const checkSpy = vi.fn<ProviderWebhookAdapter["check"]>().mockResolvedValueOnce([...MISSING]).mockResolvedValueOnce([]);
    const syncSpy = vi.fn(async () => "Added the missing code-owned event types to 1 endpoint(s).");
    await expect(repairProviderWebhookSubscription(fake(checkSpy, syncSpy), { env: ENV })).resolves.toEqual({
      problems: [],
      repair: "Added the missing code-owned event types to 1 endpoint(s).",
    });
    expect(syncSpy).toHaveBeenCalledExactlyOnceWith({ env: ENV });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "hosted-operational-alert.provider-webhook-subscription",
      { kind: "repaired", missingTypeCount: 1, provider: "Stripe", remainingProblemCount: 0, versionUnpinned: false },
    );
  });

  it("leaves a missing endpoint and an unconfigured or healthy provider alone", async () => {
    const syncSpy = vi.fn(async () => "unused");
    const noEndpoint: ProviderWebhookProblem[] = [{ kind: "no_endpoint", provider: "Stripe", target: "/api/hosted-onboarding/stripe/webhook" }];
    await expect(repairProviderWebhookSubscription(fake(async () => [...noEndpoint], syncSpy), { env: ENV }))
      .resolves.toEqual({ problems: noEndpoint, repair: null });
    await expect(repairProviderWebhookSubscription(fake(async () => [], syncSpy), { env: ENV }))
      .resolves.toEqual({ problems: [], repair: null });
    // A fixable gap beside one only a person can fix is left whole for the person.
    const mixed = [...noEndpoint, ...MISSING];
    await expect(repairProviderWebhookSubscription(fake(async () => mixed, syncSpy), { env: ENV }))
      .resolves.toEqual({ problems: mixed, repair: null });
    await expect(repairProviderWebhookSubscription(fake(async () => null, syncSpy), { env: ENV })).resolves.toBeNull();
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it("keeps the problem and names a failed write by its status, never its message", async () => {
    const failing = fake(async () => [...MISSING], async () => {
      throw Object.assign(new Error("This API key lacks webhook endpoint write access."), { name: "StripePermissionError", statusCode: 403 });
    });
    const repair = "Adding them failed: StripePermissionError (HTTP 403). Add them in Stripe's webhook settings, or give its production credential webhook write access; this clears on the next check.";
    await expect(repairProviderWebhookSubscription(failing, { env: ENV })).resolves.toEqual({ problems: MISSING, repair });
    expect(mocks.logHostedOnboardingDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "hosted-operational-alert.provider-webhook-subscription",
      { kind: "repair_incomplete", missingTypeCount: 1, provider: "Stripe", reason: repair, remainingProblemCount: 1, versionUnpinned: false },
    );
  });

  it("brings the live Linq subscription from Dec 7 in sync in one pass", async () => {
    const TARGET = "https://app.example.test/api/hosted-onboarding/linq/webhook";
    const lacking = HOSTED_LINQ_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("poll.") && !type.startsWith("chat.group_icon"));
    const live = { id: "sub_murph", is_active: true, subscribed_events: lacking, target_url: TARGET };
    mocks.linqList
      .mockResolvedValueOnce({ subscriptions: [live] })
      .mockResolvedValueOnce({ subscriptions: [live] })
      .mockResolvedValueOnce({ subscriptions: [{ ...live, subscribed_events: [...HOSTED_LINQ_WEBHOOK_EVENT_TYPES], target_url: `${TARGET}?version=2026-02-03` }] });
    await expect(repairProviderWebhookSubscription(adapter("Linq"), { env: ENV })).resolves.toEqual({
      problems: [],
      repair: "Added the missing code-owned event types and payload version 2026-02-03 to 1 subscription(s).",
    });
    expect(mocks.linqUpdate).toHaveBeenCalledExactlyOnceWith("sub_murph", {
      subscribed_events: withListed(lacking, HOSTED_LINQ_WEBHOOK_EVENT_TYPES),
      target_url: `${TARGET}?version=2026-02-03`,
    });
  });
});

describe("runHostedProviderWebhookSubscriptionAlertMonitor", () => {
  it("reads no provider when operator alerts are not configured", async () => {
    const checkSpy = vi.fn(async () => []);
    await expect(runHostedProviderWebhookSubscriptionAlertMonitor({ adapters: [{ check: checkSpy, provider: "Linq", sync: async () => "unused" }], env: ENV }))
      .resolves.toEqual({ configured: false, outcome: "disabled" });
    expect(checkSpy).not.toHaveBeenCalled();
  });
});
