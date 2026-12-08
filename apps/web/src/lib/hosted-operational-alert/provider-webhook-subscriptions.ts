import "server-only";

import type { LinqAPIV3 } from "@linqapp/sdk";
import * as z from "@murphai/contracts/zod-runtime";
import {
  HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
  HOSTED_LINQ_WEBHOOK_PATH,
  HOSTED_LINQ_WEBHOOK_VERSION,
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_PATH,
  HOSTED_TELEGRAM_WEBHOOK_PATH,
  HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
  listMissingProviderWebhookTypes,
  type HostedTelegramWebhookUpdateType,
} from "@murphai/hosted-execution/provider-webhook-events";
import Stripe from "stripe";

import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { logHostedOnboardingDiagnostic } from "../hosted-onboarding/logging";
import { callHostedTelegramApi } from "../hosted-onboarding/telegram-client";
import { resolveHostedPublicOrigin } from "../hosted-web/public-url";
import { runLinqApiRequest } from "../linq/api";
import { readLinqEnvironment } from "../linq/env";
import { normalizeNullableString } from "../primitives";
import { probeTelegramWebhookSecret } from "./telegram-webhook-secret-probe";

const PROVIDER_REQUEST_TIMEOUT_MS = 10_000;
/** A failed read is tried again after this pause, so a brief provider blip is not reported. */
const PROVIDER_READ_RETRY_DELAY_MS = 2_000;
/** The listed types Telegram sends only when `allowed_updates` names them. */
const TELEGRAM_OPT_IN_UPDATE_TYPES: readonly HostedTelegramWebhookUpdateType[] = ["message_reaction", "message_reaction_count"];

export type ProviderWebhookProvider = "Linq" | "Stripe" | "Telegram";

/** One way a live subscription makes Murph miss webhooks it acts on. */
export type ProviderWebhookProblem =
  | { kind: "unavailable"; provider: ProviderWebhookProvider }
  | { kind: "no_endpoint"; provider: ProviderWebhookProvider; target: string }
  | { kind: "missing_types"; provider: ProviderWebhookProvider; types: string[] }
  | { kind: "wrong_version"; provider: "Linq"; version: string | null };

/** Only each provider's own credentials and the app's public origin are read. */
export type ProviderWebhookEnv = Readonly<Record<string, string | undefined>>;

/**
 * One provider's live subscription against its code-owned list. `check`
 * returns null when `env` has no credential for the provider and throws when
 * the read fails. `sync` only adds missing listed types to Murph's existing
 * subscription and never creates an endpoint, sends nothing when there is
 * nothing to change, and says what it did or why it did nothing. It never
 * removes a type the subscription names; a Telegram webhook on Telegram's
 * unnamed default set gets the listed types instead.
 */
export type ProviderWebhookAdapter = {
  check(input: { env: ProviderWebhookEnv; signal?: AbortSignal }): Promise<ProviderWebhookProblem[] | null>;
  provider: ProviderWebhookProvider;
  sync(input: { env: ProviderWebhookEnv }): Promise<string>;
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

const stripeAdapter: ProviderWebhookAdapter = {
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
      return `No enabled live endpoint at ${HOSTED_STRIPE_WEBHOOK_PATH}; nothing sent. Re-enable Murph's endpoint under Developers > Webhooks. A new endpoint has a new signing secret for STRIPE_WEBHOOK_SECRET.`;
    }
    const lacking = endpoints.murph.filter((endpoint) =>
      listMissingProviderWebhookTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES, endpoint.enabled_events).length > 0);
    for (const endpoint of lacking) {
      await endpoints.stripe.webhookEndpoints.update(endpoint.id, {
        enabled_events: withListedTypes(endpoint.enabled_events, HOSTED_STRIPE_WEBHOOK_EVENT_TYPES) as Stripe.WebhookEndpointUpdateParams.EnabledEvent[],
      });
    }
    return `Added the missing code-owned event types to ${lacking.length} endpoint(s).`;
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
  // Linq allows each target URL once per account, active or not.
  const pinnedUrlTaken = subscriptions.some((subscription) =>
    isWebhookUrl(subscription.target_url, target) && readLinqVersion(subscription) === HOSTED_LINQ_WEBHOOK_VERSION);
  return { murph, pinnedUrlTaken, run, target };
}

const linqAdapter: ProviderWebhookAdapter = {
  provider: "Linq",
  async check({ env, signal }) {
    const subscriptions = await readLinqSubscriptions(env, signal);
    if (!subscriptions) return null;
    const { murph, target } = subscriptions;
    if (murph.length === 0) return [{ kind: "no_endpoint", provider: "Linq", target }];
    const wrongVersion = murph.map(readLinqVersion).find((version) => version !== HOSTED_LINQ_WEBHOOK_VERSION);
    return [
      ...(wrongVersion === undefined ? [] : [{ kind: "wrong_version" as const, provider: "Linq" as const, version: wrongVersion }]),
      ...missingTypes("Linq", murph.map((subscription) =>
        listMissingProviderWebhookTypes(HOSTED_LINQ_WEBHOOK_EVENT_TYPES, subscription.subscribed_events))),
    ];
  },
  async sync({ env }) {
    const subscriptions = await readLinqSubscriptions(env, undefined);
    if (!subscriptions?.murph.length) {
      return "No active subscription at the app's Linq webhook; nothing sent. Re-activate Murph's subscription in Linq. A new one has a new signing secret for LINQ_WEBHOOK_SECRET.";
    }
    const targetUrl = `${subscriptions.target}?version=${HOSTED_LINQ_WEBHOOK_VERSION}`;
    let pinnedUrlTaken = subscriptions.pinnedUrlTaken;
    let updated = 0;
    let unmoved = 0;
    for (const subscription of subscriptions.murph) {
      const pinned = readLinqVersion(subscription) === HOSTED_LINQ_WEBHOOK_VERSION;
      // Only an unpinned subscription moves, and only while no subscription holds the pinned URL.
      const move = !pinned && !pinnedUrlTaken;
      unmoved += pinned || move ? 0 : 1;
      if (!move && listMissingProviderWebhookTypes(HOSTED_LINQ_WEBHOOK_EVENT_TYPES, subscription.subscribed_events).length === 0) {
        continue;
      }
      await subscriptions.run((client) => client.webhookSubscriptions.update(subscription.id, {
        subscribed_events: withListedTypes(subscription.subscribed_events, HOSTED_LINQ_WEBHOOK_EVENT_TYPES),
        ...(move ? { target_url: targetUrl } : {}),
      }));
      pinnedUrlTaken ||= move;
      updated += 1;
    }
    return [
      ...(updated === 0 ? [] : [`Added the missing code-owned event types and payload version ${HOSTED_LINQ_WEBHOOK_VERSION} to ${updated} subscription(s).`]),
      ...(unmoved === 0 ? [] : [`${unmoved} kept an unpinned URL because another Linq subscription already uses ${targetUrl}, and Linq allows a URL once per account; delete that one or pin this one by hand.`]),
    ].join(" ") || "Every subscription already has the code-owned types and version; nothing sent.";
  },
};

const telegramWebhookInfo = z.object({
  ok: z.literal(true),
  result: z.object({
    allowed_updates: z.array(z.string()).optional(),
    max_connections: z.number().optional(),
    url: z.string(),
  }),
});

const telegramAccepted = z.object({ ok: z.literal(true) });

function readTelegramAccess(env: ProviderWebhookEnv) {
  const botToken = normalizeNullableString(env.TELEGRAM_BOT_TOKEN);
  const target = readMurphWebhookUrl(env, HOSTED_TELEGRAM_WEBHOOK_PATH);
  return botToken && target ? { botToken, target } : null;
}

async function readTelegramWebhookInfo(botToken: string, signal: AbortSignal | undefined) {
  return telegramWebhookInfo.parse(await callHostedTelegramApi({
    body: {},
    botToken,
    method: "getWebhookInfo",
    readJson: true,
    ...(signal ? { signal } : {}),
  })).result;
}

/** Unset `allowed_updates` means Telegram's default, which leaves out the opt-in types. */
function readTelegramSubscribedTypes(allowedUpdates: readonly string[] | undefined): readonly string[] {
  return allowedUpdates?.length
    ? allowedUpdates
    : HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES.filter((type) => !TELEGRAM_OPT_IN_UPDATE_TYPES.includes(type));
}

const telegramAdapter: ProviderWebhookAdapter = {
  provider: "Telegram",
  async check({ env, signal }) {
    const access = readTelegramAccess(env);
    if (!access) return null;
    const info = await readTelegramWebhookInfo(access.botToken, signal);
    // A bot has one webhook; a tunnel or another host takes every update from production.
    if (!isWebhookUrl(info.url, access.target)) return [{ kind: "no_endpoint", provider: "Telegram", target: access.target }];
    return missingTypes("Telegram", [
      listMissingProviderWebhookTypes(HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES, readTelegramSubscribedTypes(info.allowed_updates)),
    ]);
  },
  async sync({ env }) {
    const access = readTelegramAccess(env);
    const secret = normalizeNullableString(env.TELEGRAM_WEBHOOK_SECRET);
    if (!access || !secret) {
      return "Needs TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and HOSTED_ONBOARDING_PUBLIC_BASE_URL; nothing sent.";
    }
    const info = await readTelegramWebhookInfo(access.botToken, undefined);
    // Only the type list changes here; pointing the bot at a URL is a person's call.
    if (!isWebhookUrl(info.url, access.target)) {
      return `The webhook is not at ${access.target}; set it by hand. Nothing sent.`;
    }
    const subscribed = readTelegramSubscribedTypes(info.allowed_updates);
    if (listMissingProviderWebhookTypes(HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES, subscribed).length === 0) {
      return "The webhook already has every code-owned update type; nothing sent.";
    }
    // setWebhook also resends the secret; a wrong one would lock Telegram out.
    const status = await probeTelegramWebhookSecret({ secret, timeoutMs: PROVIDER_REQUEST_TIMEOUT_MS, url: info.url });
    if (status !== 400) {
      return `The live webhook did not accept TELEGRAM_WEBHOOK_SECRET (HTTP ${status}); nothing sent.`;
    }
    telegramAccepted.parse(await callHostedTelegramApi({
      body: {
        // On Telegram's unnamed default set this names the listed types only, so
        // default types Murph does not handle (edits, channel posts) stop.
        allowed_updates: withListedTypes(subscribed, HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES),
        ...(info.max_connections ? { max_connections: info.max_connections } : {}),
        secret_token: secret,
        url: info.url,
      },
      botToken: access.botToken,
      method: "setWebhook",
      readJson: true,
    }));
    return "Added the missing code-owned update types to the webhook.";
  },
};

export const PROVIDER_WEBHOOK_ADAPTERS: readonly ProviderWebhookAdapter[] = [linqAdapter, stripeAdapter, telegramAdapter];

/**
 * One provider's problems, null when unconfigured. A failed read is tried again
 * after a pause, so a brief blip is not reported; a second failure is one
 * "unavailable" problem.
 */
export async function checkProviderWebhookSubscription(
  adapter: ProviderWebhookAdapter,
  input: { env: ProviderWebhookEnv; signal?: AbortSignal },
): Promise<ProviderWebhookProblem[] | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await adapter.check({ env: input.env, signal: input.signal });
    } catch (error) {
      if (attempt < 2 && !input.signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, PROVIDER_READ_RETRY_DELAY_MS));
        continue;
      }
      logHostedOnboardingDiagnostic("hosted-operational-alert.provider-webhook-subscription", {
        kind: "unavailable",
        provider: adapter.provider,
        reason: describeProviderWebhookError(error),
      });
      return [{ kind: "unavailable", provider: adapter.provider }];
    }
  }
}

/**
 * One provider's problems after Murph fixes what it safely can, null when
 * unconfigured. Missing listed types and Linq's payload version are added to
 * the existing subscription, then read again; a missing endpoint or a failed
 * read is left to a person. `repair` says what the attempt did, or null when
 * none was made.
 */
export async function repairProviderWebhookSubscription(
  adapter: ProviderWebhookAdapter,
  input: { env: ProviderWebhookEnv; signal?: AbortSignal },
): Promise<{ problems: ProviderWebhookProblem[]; repair: string | null } | null> {
  const problems = await checkProviderWebhookSubscription(adapter, input);
  if (!problems?.length || !problems.every((problem) => problem.kind === "missing_types" || problem.kind === "wrong_version")) {
    return problems && { problems, repair: null };
  }
  let repair: string;
  try {
    repair = await adapter.sync({ env: input.env });
  } catch (error) {
    repair = `Adding them failed: ${describeProviderWebhookError(error)}. Add them in ${adapter.provider}'s webhook settings, or give its production credential webhook write access; this clears on the next check.`;
  }
  const remaining = await checkProviderWebhookSubscription(adapter, input) ?? [];
  // The audit trail for a production write: what was missing and what is left.
  logHostedOnboardingDiagnostic("hosted-operational-alert.provider-webhook-subscription", {
    kind: remaining.length === 0 ? "repaired" : "repair_incomplete",
    missingTypeCount: problems.reduce((count, problem) => count + (problem.kind === "missing_types" ? problem.types.length : 0), 0),
    provider: adapter.provider,
    remainingProblemCount: remaining.length,
    versionUnpinned: problems.some((problem) => problem.kind === "wrong_version"),
    ...(remaining.length === 0 ? {} : { reason: repair }),
  });
  return { problems: remaining, repair };
}

/** Why a provider call failed, without its message: an error code, or the error's name and HTTP status. */
export function describeProviderWebhookError(error: unknown): string {
  if (isHostedOnboardingError(error)) return error.code;
  if (!(error instanceof Error)) return typeof error;
  // Linq's SDK errors carry `status`, Stripe's `statusCode`.
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  const http = typeof status === "number" ? status : typeof statusCode === "number" ? statusCode : null;
  return http === null ? error.name : `${error.name} (HTTP ${http})`;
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
      return `Linq: the webhook URL pins payload version ${problem.version ?? "(none)"}, not ${HOSTED_LINQ_WEBHOOK_VERSION}, the version Murph parses.`;
  }
}

function missingTypes(provider: ProviderWebhookProvider, perSubscription: readonly string[][]): ProviderWebhookProblem[] {
  const types = [...new Set(perSubscription.flat())].sort();
  return types.length === 0 ? [] : [{ kind: "missing_types", provider, types }];
}

/** The current types plus any listed type they lack, so a sync never drops a type. */
function withListedTypes<Type extends string>(current: readonly Type[], listed: readonly Type[]): Type[] {
  return [...new Set([...current, ...listed])];
}

function readLinqVersion(subscription: { target_url: string }): string | null {
  return readWebhookUrl(subscription.target_url)?.searchParams.get("version") ?? null;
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
