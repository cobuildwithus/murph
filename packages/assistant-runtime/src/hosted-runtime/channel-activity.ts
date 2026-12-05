import type {
  AssistantChannelTypingDependencies,
} from "@murphai/assistant-engine";
import {
  createAssistantChannelTypingHandle,
  getAssistantChannelAdapter,
  startLinqTypingIndicator,
  startTelegramTypingIndicator,
} from "@murphai/assistant-engine/assistant-channel-adapters";
import {
  HOSTED_ELEVENLABS_ENV_NAMES,
} from "@murphai/hosted-execution/assistant-capabilities";
import { MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV } from "@murphai/operator-config/hosted-assistant-config-constants";

import {
  requireHostedProviderFetchDependencies,
} from "./provider-fetch.ts";
import {
  resolveHostedAssistantLinqDeliveryContextFromCandidatesForRequest,
  type HostedAssistantLinqDeliveryContext,
} from "./linq-delivery-context.ts";
import {
  recordHostedAssistantMilestonesBestEffort,
  type HostedAssistantMilestoneTraceContext,
} from "./assistant-latency-trace.ts";

import type { HostedRuntimeEffectsPort } from "./platform.ts";

const HOSTED_TELEGRAM_CHANNEL_ENV_KEYS = [
  "TELEGRAM_API_BASE_URL",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_FILE_BASE_URL",
] as const;

const HOSTED_LINQ_TYPING_MAX_SESSION_MS = 5 * 60_000;
const HOSTED_LINQ_TYPING_REFRESH_MS = 45_000;
const HOSTED_LINQ_TYPING_RESTART_COOLDOWN_MS = 10 * 60_000;

type HostedLinqTypingTargetState = {
  activeUntilMs: number;
  cooldownUntilMs: number;
  cleanup?: () => void;
  preparation?: {
    inputId: string;
    runtimeAttemptId: string | null;
    cancel(): Promise<void>;
    providerFetch: typeof fetch;
    take(signal?: AbortSignal): Promise<HostedLinqTypingHandle | undefined>;
  };
};

type HostedLinqTypingHandle = NonNullable<Awaited<ReturnType<typeof startLinqTypingIndicator>>>;
type HostedChannelTypingInput = Parameters<typeof createHostedAssistantChannelTypingDependencies>[0];

const hostedLinqTypingTargets = new Map<string, HostedLinqTypingTargetState>();
export function buildHostedLinqChannelEnv(input: {
  forwardedEnv: Readonly<Record<string, string>>;
  userEnv: Readonly<Record<string, string>>;
}): Record<string, string> {
  const env: Record<string, string> = {};
  if (input.forwardedEnv[MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV] === "1") {
    env[MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV] = "1";
  }

  const userToken = readHostedChannelEnvValue(input.userEnv, "LINQ_API_TOKEN");
  if (userToken) {
    const userBaseUrl = readHostedChannelEnvValue(input.userEnv, "LINQ_API_BASE_URL");
    const forwardedBaseUrl = readHostedChannelEnvValue(input.forwardedEnv, "LINQ_API_BASE_URL");
    const baseUrl = userBaseUrl ?? forwardedBaseUrl;
    if (baseUrl) {
      env.LINQ_API_BASE_URL = baseUrl;
    }
    env.LINQ_API_TOKEN = userToken;
    return env;
  }

  const forwardedBaseUrl = readHostedChannelEnvValue(input.forwardedEnv, "LINQ_API_BASE_URL");
  const forwardedToken = readHostedChannelEnvValue(input.forwardedEnv, "LINQ_API_TOKEN");
  if (forwardedBaseUrl) {
    env.LINQ_API_BASE_URL = forwardedBaseUrl;
  }
  if (forwardedToken) {
    env.LINQ_API_TOKEN = forwardedToken;
  }
  return env;
}

export function buildHostedTelegramChannelEnv(input: {
  forwardedEnv: Readonly<Record<string, string>>;
  platformEnv?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const source = {
    ...input.forwardedEnv,
    ...(input.platformEnv ?? {}),
  };
  return pickHostedChannelEnv(source, HOSTED_TELEGRAM_CHANNEL_ENV_KEYS);
}

export function buildHostedTelegramVoiceMemoChannelEnv(input: {
  forwardedEnv: Readonly<Record<string, string>>;
  platformEnv?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const source = {
    ...input.forwardedEnv,
    ...(input.platformEnv ?? {}),
  };
  return {
    ...pickHostedChannelEnv(source, HOSTED_TELEGRAM_CHANNEL_ENV_KEYS),
    ...pickHostedChannelEnv(source, HOSTED_ELEVENLABS_ENV_NAMES),
  };
}

export function createHostedAssistantChannelTypingDependencies(input: {
  effectsPort?: Pick<HostedRuntimeEffectsPort, "assertLinqRecentInboundEngagement">;
  forwardedEnv: Readonly<Record<string, string>>;
  latencyTraceContext?: HostedAssistantMilestoneTraceContext | null;
  linqDeliveryContexts?: readonly HostedAssistantLinqDeliveryContext[] | null;
  platformEnv?: Readonly<Record<string, string>>;
  providerFetch?: typeof fetch | null;
  signal?: AbortSignal;
  userEnv: Readonly<Record<string, string>>;
}): AssistantChannelTypingDependencies {
  return {
    onTypingAccepted: ({ acceptedInputIds, at, channel }) => {
      if ((channel !== "linq" && channel !== "telegram") || input.signal?.aborted) return;
      recordHostedAssistantMilestonesBestEffort({
        context: input.latencyTraceContext ? {
          ...input.latencyTraceContext,
          assistantInputIds: acceptedInputIds,
          source: channel,
        } : null,
        milestones: [{
          at,
          milestone: channel === "telegram" ? "telegram_typing_accepted" : "linq_typing_accepted",
        }],
      });
    },
    startLinqTyping: async (request) => {
      const linqDeliveryContexts = input.linqDeliveryContexts ?? [];
      const deliveryContext = resolveHostedAssistantLinqDeliveryContextFromCandidatesForRequest({
        contexts: linqDeliveryContexts,
        replyToMessageId: request.replyToMessageId ?? null,
        target: request.target,
        targetKind: request.targetKind ?? "thread",
      });
      if (!deliveryContext) {
        return undefined;
      }
      if (!input.providerFetch) {
        return undefined;
      }
      const target = deliveryContext.target?.trim() ?? "";
      if (!target) {
        return undefined;
      }
      const existing = hostedLinqTypingTargets.get(target);
      if (existing?.preparation
        && existing.preparation.providerFetch === input.providerFetch) {
        const handle = await existing.preparation.take(input.signal);
        if (handle) return handle;
      }
      const typingTarget = claimHostedLinqTypingTarget(target);
      return typingTarget ? prepareHostedLinqTyping(input, typingTarget, deliveryContext) : undefined;
    },
    startTelegramTyping: async (request) => {
      const dependencies = requireHostedProviderFetchDependencies({
        env: buildHostedTelegramChannelEnv({
          forwardedEnv: input.forwardedEnv,
          platformEnv: input.platformEnv,
        }) as NodeJS.ProcessEnv,
        fetchImplementation: input.providerFetch,
        signal: input.signal,
      }, "Hosted Telegram typing indicator");
      return startTelegramTypingIndicator(request, dependencies);
    },
  };
}

// The existing per-chat claim owns preparation and the turn's single refresh
// loop. The importer can cancel only until a validated turn takes the handle.
export function startHostedLinqInputTyping(input: Omit<
  HostedChannelTypingInput, "linqDeliveryContexts"
> & {
  inputId: string;
  runtimeAttemptId?: string | null;
  linqDeliveryContext: HostedAssistantLinqDeliveryContext | null;
}): (() => void) | null {
  const context = input.linqDeliveryContext;
  const target = context?.target?.trim();
  if (!context || !target || !input.providerFetch || input.signal?.aborted) {
    return null;
  }
  if (
    // This is the inbound directness used to build the assistant audience.
    context.threadIsDirect === false
    || (context.routeAuthority && context.routeAuthority.threadId !== target)
    || getAssistantChannelAdapter("linq")?.canAutoReply({
      externalThreadRouteAuthorityPresent: context.routeAuthority != null,
      source: "linq",
      threadIsDirect: context.threadIsDirect,
    }) !== null
  ) {
    return null;
  }
  const typingTarget = claimHostedLinqTypingTarget(target);
  if (!typingTarget) {
    return null;
  }

  const controller = new AbortController();
  let ownerSignal: AbortSignal | undefined;
  let handedOff = false;
  let stopped = false;
  let teardown: Promise<void> | undefined;
  const detach = () => ownerSignal?.removeEventListener("abort", stop);
  typingTarget.state.cleanup = detach;
  const ready = prepareHostedLinqTyping({
    ...input,
    signal: controller.signal,
  }, typingTarget, context).catch(() => undefined);

  function cancel(): Promise<void> {
    stopped = true;
    detach();
    // Let an in-flight start settle before stopping it. Aborting an accepted
    // request can lose its handle and leave the provider indicator running.
    return teardown ??= ready.then((handle) => handle?.stop()).catch(() => {});
  }
  function stop(): void {
    controller.abort(ownerSignal?.reason);
    void cancel();
  }
  function bindSignal(signal?: AbortSignal): void {
    detach();
    ownerSignal = signal;
    if (stopped) return;
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  }

  typingTarget.state.preparation = {
    inputId: input.inputId,
    runtimeAttemptId: input.runtimeAttemptId ?? null,
    cancel,
    providerFetch: input.providerFetch,
    async take(signal) {
      if (stopped) {
        await teardown;
        return undefined;
      }
      if (typingTarget.state.activeUntilMs <= Date.now()) return undefined;
      handedOff = true;
      delete typingTarget.state.preparation;
      bindSignal(signal);
      return ready.then((handle) => stopped ? undefined : handle);
    },
  };
  bindSignal(input.signal);
  void ready.then(async (handle) => {
    if (!handle) {
      detach();
      return;
    }
    const acceptedAt = handle.ready ? await handle.ready : handle.acceptedAt;
    // After handoff, only the turn can observe acceptance for its admitted inputs.
    if (handedOff || stopped || handle.isActive?.() === false || !acceptedAt) return;
    recordHostedAssistantMilestonesBestEffort({
      context: input.latencyTraceContext,
      milestones: [{ at: acceptedAt, milestone: "linq_typing_accepted" }],
    });
  }).catch(() => {});
  return () => { if (!handedOff) stop(); };
}

// Only preparations remain here after import; taking a handle removes it.
export async function cancelHostedLinqInputTyping(input: {
  runtimeAttemptId?: string | null;
  inputIds?: readonly string[];
}): Promise<void> {
  if (!input.runtimeAttemptId) return;
  const stops: Promise<void>[] = [];
  for (const state of hostedLinqTypingTargets.values()) {
    const preparation = state.preparation;
    if (preparation?.runtimeAttemptId === input.runtimeAttemptId
      && (!input.inputIds || input.inputIds.includes(preparation.inputId))) {
      stops.push(preparation.cancel());
    }
  }
  await Promise.all(stops);
}

async function prepareHostedLinqTyping(
  input: HostedChannelTypingInput,
  claim: HostedLinqTypingClaim,
  context: HostedAssistantLinqDeliveryContext,
) {
  const read = input.effectsPort?.assertLinqRecentInboundEngagement;
  if (!read || context.threadIsDirect !== true || context.service?.toLowerCase() !== "imessage") {
    return startHostedLinqTypingForTarget(input, claim);
  }
  const handle = createAssistantChannelTypingHandle({
    start: () => startHostedLinqTypingForTarget(input, claim),
    onStoppedBeforeStart: () => releaseHostedLinqTypingTarget(claim, { completedMaxSession: false }),
    readAckCoverage: async (signal: AbortSignal) => {
      const mailboxItemId = context.mailboxItemId?.trim() ?? "";
      const result = await read({
        ...(mailboxItemId ? { answeredMailboxItemIds: [mailboxItemId] } : {}),
        authorityCheckOnly: true,
        deliveryPurpose: "typing",
        directRecipientPhoneNumber: context.directRecipientPhoneNumber,
        fromPhoneNumber: context.fromPhoneNumber,
        replyToMessageId: context.replyToMessageId,
        target: context.target,
        targetKind: "thread",
      }, { signal });
      return result?.ackCovered === true;
    },
  });
  const stopHandle = handle.stop;
  const stop = () => { void handle.stop(); };
  handle.stop = async (options) => {
    input.signal?.removeEventListener("abort", stop);
    await stopHandle(options);
  };
  if (input.signal?.aborted) stop();
  else input.signal?.addEventListener("abort", stop, { once: true });
  void handle.ready.then((at) => { if (!at) input.signal?.removeEventListener("abort", stop); });
  return handle;
}

async function startHostedLinqTypingForTarget(
  input: HostedChannelTypingInput,
  typingTarget: HostedLinqTypingClaim,
): Promise<HostedLinqTypingHandle | undefined> {
  const typingRequestStartedAt = new Date().toISOString();
  try {
    const dependencies = requireHostedProviderFetchDependencies({
      env: buildHostedLinqChannelEnv({
        forwardedEnv: input.forwardedEnv,
        userEnv: input.userEnv,
      }) as NodeJS.ProcessEnv,
      fetchImplementation: input.providerFetch,
      signal: input.signal,
    }, "Hosted Linq typing indicator");
    const handle = await startLinqTypingIndicator({
      target: typingTarget.target,
    }, {
      ...dependencies,
      maxSessionMs: HOSTED_LINQ_TYPING_MAX_SESSION_MS,
      refreshMs: HOSTED_LINQ_TYPING_REFRESH_MS,
    });
    if (!handle) {
      releaseHostedLinqTypingTarget(typingTarget, {
        completedMaxSession: false,
      });
      return undefined;
    }
    return wrapHostedLinqTypingHandle({
      handle: { ...handle, acceptedAt: handle.acceptedAt ?? new Date().toISOString() },
      target: typingTarget,
    });
  } catch (error) {
    releaseHostedLinqTypingTarget(typingTarget, {
      completedMaxSession: false,
    });
    throw error;
  } finally {
    recordHostedAssistantMilestonesBestEffort({
      context: input.latencyTraceContext,
      milestones: [{
        at: typingRequestStartedAt,
        milestone: "linq_typing_request_started",
      }],
    });
  }
}

type HostedLinqTypingClaim = {
  target: string;
  state: HostedLinqTypingTargetState;
};

function claimHostedLinqTypingTarget(target: string): HostedLinqTypingClaim | null {
  const normalized = target.trim();
  if (!normalized) {
    return null;
  }

  const now = Date.now();
  for (const [key, state] of hostedLinqTypingTargets) {
    if (state.activeUntilMs <= now && state.cooldownUntilMs <= now) {
      state.cleanup?.();
      hostedLinqTypingTargets.delete(key);
    }
  }

  const existing = hostedLinqTypingTargets.get(normalized);
  if (existing && (existing.activeUntilMs > now || existing.cooldownUntilMs > now)) {
    return null;
  }

  const state: HostedLinqTypingTargetState = {
    activeUntilMs: now + HOSTED_LINQ_TYPING_MAX_SESSION_MS,
    cooldownUntilMs: now + HOSTED_LINQ_TYPING_MAX_SESSION_MS
      + HOSTED_LINQ_TYPING_RESTART_COOLDOWN_MS,
  };
  hostedLinqTypingTargets.set(normalized, state);
  return { target: normalized, state };
}

function wrapHostedLinqTypingHandle(input: {
  handle: NonNullable<Awaited<ReturnType<typeof startLinqTypingIndicator>>>;
  target: HostedLinqTypingClaim;
}): NonNullable<Awaited<ReturnType<typeof startLinqTypingIndicator>>> {
  let released = false;
  return {
    ...input.handle,
    stop: async (options) => {
      const ownsTarget = !released
        && hostedLinqTypingTargets.get(input.target.target) === input.target.state;
      const completedMaxSession = Date.now() >= input.target.state.activeUntilMs;
      try {
        await input.handle.stop(ownsTarget ? options : { ...options, providerStop: false });
      } finally {
        if (ownsTarget) {
          released = true;
          releaseHostedLinqTypingTarget(input.target, { completedMaxSession });
        }
      }
    },
  };
}

function releaseHostedLinqTypingTarget(input: HostedLinqTypingClaim, options: {
  completedMaxSession: boolean;
}): void {
  if (hostedLinqTypingTargets.get(input.target) !== input.state) {
    return;
  }
  input.state.cleanup?.();
  delete input.state.preparation;
  if (!options.completedMaxSession) {
    hostedLinqTypingTargets.delete(input.target);
    return;
  }

  input.state.activeUntilMs = Date.now();
  input.state.cooldownUntilMs = Date.now() + HOSTED_LINQ_TYPING_RESTART_COOLDOWN_MS;
}

function pickHostedChannelEnv(
  source: Readonly<Record<string, string>>,
  keys: readonly string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = readHostedChannelEnvValue(source, key);
    if (value) {
      env[key] = value;
    }
  }
  return env;
}

function readHostedChannelEnvValue(
  env: Readonly<Record<string, string>>,
  key: string,
): string | null {
  const value = env[key];
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}
