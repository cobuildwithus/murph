import "server-only";

import type { LinqAPIV3 } from "@linqapp/sdk";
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
import Stripe from "stripe";

import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { logHostedOnboardingDiagnostic } from "../hosted-onboarding/logging";
import { callHostedTelegramApi } from "../hosted-onboarding/telegram-client";
import { resolveHostedPublicOrigin } from "../hosted-web/public-url";
import { runLinqApiRequest } from "../linq/api";
import { readLinqEnvironment } from "../linq/env";
import { normalizeNullableString } from "../primitives";

const PROVIDER_REQUEST_TIMEOUT_MS = 10_000;
/** Telegram keeps its last delivery error forever; only a recent one with updates waiting is live. */
const TELEGRAM_DELIVERY_ERROR_WINDOW_MS = 15 * 60_000;

/** Prints each provider's gaps; `--apply` registers the code-owned lists. */
export const PROVIDER_WEBHOOK_SYNC_COMMAND = "pnpm --dir apps/web provider-webhooks:sync";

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

/** Only each provider's own credentials and the app's public origin are read. */
export type ProviderWebhookEnv = Readonly<Record<string, string | undefined>>;

/**
 * Compares one provider's live subscription with its code-owned list. Returns
 * null when `env` has no credential for the provider, and throws when the
 * read fails.
 */
export type ProviderWebhookAdapter = {
  check(input: { env: ProviderWebhookEnv; now: Date; signal?: AbortSignal }): Promise<ProviderWebhookProblem[] | null>;
  provider: ProviderWebhookProvider;
};

/** An adapter that can also register its code-owned list on the live subscription. */
export type ProviderWebhookSyncAdapter = ProviderWebhookAdapter & {
  /** Says what changed, or why it could not change anything. */
  sync(input: { env: ProviderWebhookEnv; signal?: AbortSignal }): Promise<string>;
};

async function readStripeEndpoints(env: ProviderWebhookEnv) {
  const key = normalizeNullableString(env.STRIPE_SECRET_KEY);
  // Local and preview stacks use a test key and `stripe listen`, which has no endpoint.
  if (!key || !/^[rs]k_live_/u.test(key)) return null;
  const stripe = new Stripe(key, { timeout: PROVIDER_REQUEST_TIMEOUT_MS });
  const { data } = await stripe.webhookEndpoints.list({ limit: 100 });
  // A live account's endpoints are all production, so the path identifies Murph's.
  const murph = data.filter((endpoint) =>
    endpoint.status === "enabled" && readWebhookUrl(endpoint.url)?.pathname === HOSTED_STRIPE_WEBHOOK_PATH);
  return { murph, stripe };
}

const stripeAdapter: ProviderWebhookSyncAdapter = {
  provider: "Stripe",
  async check({ env }) {
    const endpoints = await readStripeEndpoints(env);
    if (!endpoints) return null;
    if (endpoints.murph.length === 0) {
      return [{ kind: "no_endpoint", provider: "Stripe", target: HOSTED_STRIPE_WEBHOOK_PATH }];
    }
    return missingTypes("Stripe", endpoints.murph.map((endpoint) =>
      listMissingProviderWebhookTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES, endpoint.enabled_events)));
  },
  async sync({ env }) {
    const endpoints = await readStripeEndpoints(env);
    if (!endpoints?.murph.length) {
      return `No enabled live endpoint at ${HOSTED_STRIPE_WEBHOOK_PATH}. Create one under Developers > Webhooks and set its signing secret as STRIPE_WEBHOOK_SECRET.`;
    }
    for (const endpoint of endpoints.murph) {
      await endpoints.stripe.webhookEndpoints.update(endpoint.id, { enabled_events: [...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES] });
    }
    return `Set ${endpoints.murph.length} endpoint(s) to the ${HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.length} code-owned event types.`;
  },
};

async function readLinqSubscriptions(env: ProviderWebhookEnv, signal: AbortSignal | undefined) {
  const { apiBaseUrl, apiToken } = readLinqEnvironment(env as NodeJS.ProcessEnv);
  const target = readMurphWebhookUrl(env, HOSTED_LINQ_WEBHOOK_PATH);
  if (!apiToken || !target) return null;
  const run = <T>(request: (client: LinqAPIV3) => Promise<T>) => runLinqApiRequest({
    apiBaseUrl,
    apiToken,
    request,
    signal,
    timeoutMessage: "Linq webhook subscription request timed out.",
  });
  const { subscriptions } = await run((client) => client.webhookSubscriptions.list({ signal }));
  // Local tunnels may share the account, so only the app's own origin counts.
  const murph = subscriptions.filter((subscription) =>
    subscription.is_active && isWebhookUrl(subscription.target_url, target));
  return { murph, run, target };
}

const linqAdapter: ProviderWebhookSyncAdapter = {
  provider: "Linq",
  async check({ env, signal }) {
    const subscriptions = await readLinqSubscriptions(env, signal);
    if (!subscriptions) return null;
    const { murph, target } = subscriptions;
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
  async sync({ env, signal }) {
    const subscriptions = await readLinqSubscriptions(env, signal);
    if (!subscriptions?.murph.length) {
      return "No active subscription at the app's Linq webhook. Create one in Linq and set its signing secret as LINQ_WEBHOOK_SECRET.";
    }
    const targetUrl = `${subscriptions.target}?version=${HOSTED_LINQ_WEBHOOK_VERSION}`;
    for (const subscription of subscriptions.murph) {
      await subscriptions.run((client) => client.webhookSubscriptions.update(subscription.id, {
        subscribed_events: [...HOSTED_LINQ_WEBHOOK_EVENT_TYPES],
        target_url: targetUrl,
      }, { signal }));
    }
    return `Set ${subscriptions.murph.length} subscription(s) to ${targetUrl} with the ${HOSTED_LINQ_WEBHOOK_EVENT_TYPES.length} code-owned event types.`;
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

const telegramAccepted = z.object({ ok: z.literal(true) });

function readTelegramAccess(env: ProviderWebhookEnv) {
  const botToken = normalizeNullableString(env.TELEGRAM_BOT_TOKEN);
  const target = readMurphWebhookUrl(env, HOSTED_TELEGRAM_WEBHOOK_PATH);
  return botToken && target ? { botToken, target } : null;
}

const telegramAdapter: ProviderWebhookSyncAdapter = {
  provider: "Telegram",
  async check({ env, now, signal }) {
    const access = readTelegramAccess(env);
    if (!access) return null;
    const info = telegramWebhookInfo.parse(await callHostedTelegramApi({
      body: {},
      botToken: access.botToken,
      method: "getWebhookInfo",
      readJson: true,
      ...(signal ? { signal } : {}),
    })).result;
    // A bot has one webhook; a tunnel or another host takes every update from production.
    if (!isWebhookUrl(info.url, access.target)) return [{ kind: "no_endpoint", provider: "Telegram", target: access.target }];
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
  async sync({ env, signal }) {
    const access = readTelegramAccess(env);
    const secret = normalizeNullableString(env.TELEGRAM_WEBHOOK_SECRET);
    if (!access || !secret) {
      return "Needs TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and HOSTED_ONBOARDING_PUBLIC_BASE_URL; nothing sent.";
    }
    // setWebhook replaces url, secret and allowed_updates together, so all three always go.
    telegramAccepted.parse(await callHostedTelegramApi({
      body: { allowed_updates: [...HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES], secret_token: secret, url: access.target },
      botToken: access.botToken,
      method: "setWebhook",
      readJson: true,
      ...(signal ? { signal } : {}),
    }));
    return `Set the webhook to ${access.target} with the ${HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES.length} code-owned update types.`;
  },
};

export const PROVIDER_WEBHOOK_ADAPTERS: readonly ProviderWebhookSyncAdapter[] = [linqAdapter, stripeAdapter, telegramAdapter];

/** Every provider's problems; a provider whose read fails is one "unavailable" problem. */
export async function readProviderWebhookSubscriptionHealth(input: {
  adapters?: readonly ProviderWebhookAdapter[];
  env: ProviderWebhookEnv;
  now: Date;
  signal?: AbortSignal;
}): Promise<ProviderWebhookSubscriptionHealth> {
  const problems = (await Promise.all((input.adapters ?? PROVIDER_WEBHOOK_ADAPTERS).map(async (adapter) =>
    await checkProviderWebhookSubscription(adapter, input) ?? []))).flat();
  return { anomalous: problems.length > 0, problems };
}

/** One provider's problems, null when unconfigured; a failed read is one "unavailable" problem. */
export async function checkProviderWebhookSubscription(
  adapter: ProviderWebhookAdapter,
  input: { env: ProviderWebhookEnv; now: Date; signal?: AbortSignal },
): Promise<ProviderWebhookProblem[] | null> {
  try {
    return await adapter.check({ env: input.env, now: input.now, signal: input.signal });
  } catch (error) {
    logHostedOnboardingDiagnostic("hosted-operational-alert.provider-webhook-subscription", {
      kind: "unavailable",
      provider: adapter.provider,
      reason: isHostedOnboardingError(error) ? error.code : "unhandled",
    });
    return [{ kind: "unavailable", provider: adapter.provider }];
  }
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

function readMurphWebhookUrl(env: ProviderWebhookEnv, path: string): string | null {
  const origin = resolveHostedPublicOrigin(env);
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
