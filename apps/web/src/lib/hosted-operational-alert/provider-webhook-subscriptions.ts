import "server-only";

import * as z from "@murphai/contracts/zod-runtime";
import {
  HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
  HOSTED_LINQ_WEBHOOK_PATH,
  HOSTED_LINQ_WEBHOOK_VERSION,
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_PATH,
  HOSTED_TELEGRAM_OPT_IN_UPDATE_TYPES,
  HOSTED_TELEGRAM_WEBHOOK_PATH,
  HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
  listMissingProviderWebhookTypes,
} from "@murphai/hosted-execution/provider-webhook-events";

import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { logHostedOnboardingDiagnostic } from "../hosted-onboarding/logging";
import {
  getHostedOnboardingEnvironment,
  getHostedOnboardingStripe,
  requireHostedStripeApiMode,
} from "../hosted-onboarding/runtime";
import { callHostedTelegramApi } from "../hosted-onboarding/telegram-client";
import { resolveHostedPublicOrigin } from "../hosted-web/public-url";
import { runLinqApiRequest } from "../linq/api";

const PROVIDER_REQUEST_TIMEOUT_MS = 10_000;
/** Telegram keeps its last delivery error forever; only a recent one with updates waiting is live. */
const TELEGRAM_DELIVERY_ERROR_WINDOW_MS = 15 * 60_000;

export type ProviderWebhookProvider = "Linq" | "Stripe" | "Telegram";

/** One way a live subscription makes Murph miss webhooks it acts on. */
export type ProviderWebhookProblem =
  | { kind: "unavailable"; provider: ProviderWebhookProvider }
  | { kind: "no_endpoint"; provider: ProviderWebhookProvider; target: string }
  | { kind: "missing_types"; provider: ProviderWebhookProvider; types: string[] }
  | { kind: "wrong_version"; provider: "Linq"; version: string | null }
  | { error: string; kind: "delivery_failing"; pendingUpdates: number; provider: "Telegram" };

export type ProviderWebhookSubscriptionHealth = {
  anomalous: boolean;
  problems: ProviderWebhookProblem[];
};

/**
 * Compares one provider's live subscription with its code-owned list. Returns
 * no problems when this deployment has no credential for the provider, and
 * throws when the read fails.
 */
export type ProviderWebhookAdapter = {
  check(input: { now: Date; signal?: AbortSignal }): Promise<ProviderWebhookProblem[]>;
  provider: ProviderWebhookProvider;
};

const stripeAdapter: ProviderWebhookAdapter = {
  provider: "Stripe",
  async check() {
    if (!getHostedOnboardingStripe()) return [];
    const { stripe, stripeLiveMode } = requireHostedStripeApiMode();
    // Local and preview stacks use `stripe listen`, which has no endpoint.
    if (!stripeLiveMode) return [];
    const { data } = await stripe.webhookEndpoints.list({ limit: 100 }, { timeout: PROVIDER_REQUEST_TIMEOUT_MS });
    // A live account's endpoints are all production, so the path identifies Murph's.
    const murph = data.filter((endpoint) =>
      endpoint.status === "enabled" && readWebhookUrl(endpoint.url)?.pathname === HOSTED_STRIPE_WEBHOOK_PATH);
    if (murph.length === 0) {
      return [{ kind: "no_endpoint", provider: "Stripe", target: HOSTED_STRIPE_WEBHOOK_PATH }];
    }
    return missingTypes("Stripe", murph.map((endpoint) =>
      listMissingProviderWebhookTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES, endpoint.enabled_events)));
  },
};

const linqAdapter: ProviderWebhookAdapter = {
  provider: "Linq",
  async check({ signal }) {
    const { linqApiBaseUrl, linqApiToken } = getHostedOnboardingEnvironment();
    const target = readMurphWebhookUrl(HOSTED_LINQ_WEBHOOK_PATH);
    if (!linqApiToken || !target) return [];
    const { subscriptions } = await runLinqApiRequest({
      apiBaseUrl: linqApiBaseUrl,
      apiToken: linqApiToken,
      request: (client) => client.webhookSubscriptions.list({ signal }),
      signal,
      timeoutMessage: "Linq webhook subscription read timed out.",
    });
    // Local tunnels may share the account, so only the app's own origin counts.
    const murph = subscriptions.filter((subscription) =>
      subscription.is_active && isWebhookUrl(subscription.target_url, target));
    if (murph.length === 0) return [{ kind: "no_endpoint", provider: "Linq", target }];
    const wrongVersion = murph
      .map((subscription) => readWebhookUrl(subscription.target_url)?.searchParams.get("version") ?? null)
      .find((version) => version !== HOSTED_LINQ_WEBHOOK_VERSION);
    return [
      ...(wrongVersion === undefined ? [] : [{ kind: "wrong_version" as const, provider: "Linq" as const, version: wrongVersion }]),
      ...missingTypes("Linq", murph.map((subscription) =>
        listMissingProviderWebhookTypes(HOSTED_LINQ_WEBHOOK_EVENT_TYPES, subscription.subscribed_events))),
    ];
  },
};

const telegramWebhookInfo = z.object({
  ok: z.literal(true),
  result: z.object({
    allowed_updates: z.array(z.string()).optional(),
    last_error_date: z.number().optional(),
    last_error_message: z.string().optional(),
    pending_update_count: z.number(),
    url: z.string(),
  }),
});

const telegramAdapter: ProviderWebhookAdapter = {
  provider: "Telegram",
  async check({ now, signal }) {
    const target = readMurphWebhookUrl(HOSTED_TELEGRAM_WEBHOOK_PATH);
    if (!getHostedOnboardingEnvironment().telegramBotToken || !target) return [];
    const info = telegramWebhookInfo.parse(await callHostedTelegramApi({
      body: {},
      method: "getWebhookInfo",
      readJson: true,
      ...(signal ? { signal } : {}),
    })).result;
    // A bot has one webhook; a tunnel or another host takes every update from production.
    if (!isWebhookUrl(info.url, target)) return [{ kind: "no_endpoint", provider: "Telegram", target }];
    const subscribed = info.allowed_updates?.length
      ? info.allowed_updates
      : HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES.filter((type) => !(HOSTED_TELEGRAM_OPT_IN_UPDATE_TYPES as readonly string[]).includes(type));
    const error = info.pending_update_count > 0
      && (info.last_error_date ?? 0) * 1000 >= now.getTime() - TELEGRAM_DELIVERY_ERROR_WINDOW_MS
      ? info.last_error_message
      : undefined;
    return [
      ...missingTypes("Telegram", [listMissingProviderWebhookTypes(HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES, subscribed)]),
      ...(error ? [{
        error: error.replace(/\s+/gu, " ").slice(0, 200),
        kind: "delivery_failing" as const,
        pendingUpdates: info.pending_update_count,
        provider: "Telegram" as const,
      }] : []),
    ];
  },
};

export const PROVIDER_WEBHOOK_ADAPTERS: readonly ProviderWebhookAdapter[] = [linqAdapter, stripeAdapter, telegramAdapter];

/** Every provider's problems; a provider whose read fails is one "unavailable" problem. */
export async function readProviderWebhookSubscriptionHealth(input: {
  adapters?: readonly ProviderWebhookAdapter[];
  now: Date;
  signal?: AbortSignal;
}): Promise<ProviderWebhookSubscriptionHealth> {
  const problems = (await Promise.all((input.adapters ?? PROVIDER_WEBHOOK_ADAPTERS).map(async (adapter) => {
    try {
      return await adapter.check({ now: input.now, signal: input.signal });
    } catch (error) {
      logHostedOnboardingDiagnostic("hosted-operational-alert.provider-webhook-subscription", {
        kind: "unavailable",
        provider: adapter.provider,
        reason: isHostedOnboardingError(error) ? error.code : "unhandled",
      });
      return [{ kind: "unavailable" as const, provider: adapter.provider }];
    }
  }))).flat();
  return { anomalous: problems.length > 0, problems };
}

export function describeProviderWebhookProblem(problem: ProviderWebhookProblem): string {
  switch (problem.kind) {
    case "unavailable":
      return `${problem.provider}: could not read the webhook subscription.`;
    case "no_endpoint":
      return `${problem.provider}: no active webhook targets ${problem.target}, so none of its webhooks reach Murph.`;
    case "missing_types":
      return `${problem.provider}: the webhook lacks ${problem.types.length} type${problem.types.length === 1 ? "" : "s"} Murph acts on: ${problem.types.join(", ")}.`;
    case "wrong_version":
      return `Linq: the webhook asks for payload version ${problem.version ?? "(none)"}, not ${HOSTED_LINQ_WEBHOOK_VERSION}, so edited messages and poll votes never arrive.`;
    case "delivery_failing":
      return `Telegram: ${problem.pendingUpdates} update${problem.pendingUpdates === 1 ? "" : "s"} waiting; last delivery error: ${problem.error}`;
  }
}

function missingTypes(provider: ProviderWebhookProvider, perSubscription: readonly string[][]): ProviderWebhookProblem[] {
  const types = [...new Set(perSubscription.flat())].sort();
  return types.length === 0 ? [] : [{ kind: "missing_types", provider, types }];
}

function readMurphWebhookUrl(path: string): string | null {
  const origin = resolveHostedPublicOrigin();
  return origin ? `${origin}${path}` : null;
}

function isWebhookUrl(value: string, target: string): boolean {
  const url = readWebhookUrl(value);
  return url !== null && `${url.origin}${url.pathname}` === target;
}

function readWebhookUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
