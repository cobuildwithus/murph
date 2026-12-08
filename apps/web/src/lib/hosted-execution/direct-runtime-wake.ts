import { randomUUID } from "node:crypto";
import { parseHostedRuntimeOwnerResponse } from "@murphai/hosted-execution/runtime-owner";

import type {
  CloudflareHostedControlRuntimeEnsureProcessingTiming,
} from "@murphai/cloudflare-hosted-control/client";
import {
  HOSTED_RUNTIME_PROCESSING_COMMAND_RESPONSE_MARGIN_MS,
  MIN_HOSTED_RUNTIME_PROCESSING_TIMEOUT_MS,
} from "@murphai/hosted-execution/contracts";

import { getPrisma } from "../prisma";
import { readHostedRuntimeDirectWakeOwner } from "./runtime-owner";
import { projectHostedRuntimeOwner } from "./runtime-owner-snapshot";

import { createHostedExecutionVercelOidcBearerTokenProvider } from "./auth-adapter";
import { readHostedExecutionControlClientIfConfigured } from "./control";
import { describeHostedExecutionSafeLogErrorCode } from "./logging";

export type HostedDirectRuntimeWakeTiming = CloudflareHostedControlRuntimeEnsureProcessingTiming & {
  directWakeStartedAtEpochMs: number;
  directWakeAttemptCount: number;
  directWakeRetryWaitMs: number;
};

export type HostedDirectRuntimeWakeSource =
  | "assistant-ask-completion"
  | "assistant-ask-request"
  | "linq"
  | "telegram";

type HostedDirectRuntimeWakeTransportErrorCode =
  | "UND_ERR_CONNECT_TIMEOUT"
  | "UND_ERR_HEADERS_TIMEOUT"
  | "UND_ERR_BODY_TIMEOUT"
  | "UND_ERR_SOCKET"
  | "ECONNRESET"
  | "ECONNREFUSED"
  | "ENOTFOUND"
  | "EAI_AGAIN"
  | "ETIMEDOUT"
  | "unknown";

const HOSTED_DIRECT_RUNTIME_WAKE_DEADLINE_MS = 29_000;
const HOSTED_DIRECT_RUNTIME_WAKE_COMMAND_TIMEOUT_MS = 25_000;
const HOSTED_DIRECT_RUNTIME_WAKE_MAX_ATTEMPTS = 2;
// Optional owner reads must not stall dispatch behind database or pool delays.
const HOSTED_DIRECT_RUNTIME_WAKE_OWNER_READ_TIMEOUT_MS = 250;
const HOSTED_DIRECT_RUNTIME_WAKE_ERROR_MAX_NODES = 4;

/**
 * Starts the control-only Cloudflare latency hint and always settles. Temporal
 * must own the durable mailbox signal. A caller may overlap its acknowledgement
 * only after the signal owner has validated access and started the request.
 * Web may supply a read-only live-owner snapshot; otherwise the Worker claims
 * after dispatch. A failed hint must never leave a starting reservation.
 */
export function startHostedDirectRuntimeWakeBestEffort(input: {
  onTiming?: (
    timing: HostedDirectRuntimeWakeTiming,
  ) => Promise<void> | void;
  source: HostedDirectRuntimeWakeSource;
  userId: string;
}): Promise<void> {
  const wakeSource = input.source;
  let client: ReturnType<typeof readHostedExecutionControlClientIfConfigured>;
  try {
    client = readHostedExecutionControlClientIfConfigured();
  } catch (error) {
    console.warn("Hosted direct ensure wake client is misconfigured.", {
      errorName: describeHostedExecutionSafeLogErrorCode(error),
      source: wakeSource,
    });
    return Promise.resolve();
  }
  if (!client) {
    return Promise.resolve();
  }

  try {
    return runHostedDirectRuntimeWakeBestEffort({
      client,
      input,
      wakeSource,
    });
  } catch (error) {
    console.warn("Hosted direct ensure wake failed.", {
      errorName: describeHostedExecutionSafeLogErrorCode(error),
      transportErrorCode: readHostedDirectRuntimeWakeTransportErrorCode(error),
      source: wakeSource,
    });
    return Promise.resolve();
  }
}

async function runHostedDirectRuntimeWakeBestEffort(input: {
  client: NonNullable<ReturnType<typeof readHostedExecutionControlClientIfConfigured>>;
  input: {
    onTiming?: (
      timing: HostedDirectRuntimeWakeTiming,
    ) => Promise<void> | void;
    source: HostedDirectRuntimeWakeSource;
    userId: string;
  };
  wakeSource: HostedDirectRuntimeWakeSource;
}): Promise<void> {
  const client = input.client;
  const onTiming = input.input.onTiming;
  const userId = input.input.userId;
  const wakeSource = input.wakeSource;
  const orchestrationAttemptId = `web-ingress-${randomUUID()}`;
  const directWakeStartedAtEpochMs = Date.now();
  const deadlineAtEpochMs = directWakeStartedAtEpochMs + HOSTED_DIRECT_RUNTIME_WAKE_DEADLINE_MS;
  let directWakeAttemptCount = 0;
  let directWakeRetryWaitMs = 0;
  const signal = AbortSignal.timeout(HOSTED_DIRECT_RUNTIME_WAKE_DEADLINE_MS);
  const timing: { latest: CloudflareHostedControlRuntimeEnsureProcessingTiming | null } = { latest: null };

  try {
    for (
      let attemptNumber = 1;
      attemptNumber <= HOSTED_DIRECT_RUNTIME_WAKE_MAX_ATTEMPTS;
      attemptNumber += 1
    ) {
      signal.throwIfAborted();
      // Overlap any cold OIDC bearer token refresh with the bounded advisory
      // owner lookup via the shared process-scoped refresh cache. Failures
      // still surface on the real ensure request below.
      void createHostedExecutionVercelOidcBearerTokenProvider()().catch(() => undefined);
      // A failed optional read must preserve the ordinary Worker admission path.
      let ownerReadTimeout: ReturnType<typeof setTimeout> | undefined;
      const owner = await Promise.race([
        readHostedRuntimeDirectWakeOwner({ prisma: getPrisma(), userId }).catch(() => null),
        new Promise<null>((resolve) => {
          ownerReadTimeout = setTimeout(() => resolve(null), HOSTED_DIRECT_RUNTIME_WAKE_OWNER_READ_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(ownerReadTimeout);
      signal.throwIfAborted();
      const commandTimeoutMs = Math.min(
        HOSTED_DIRECT_RUNTIME_WAKE_COMMAND_TIMEOUT_MS,
        deadlineAtEpochMs - Date.now()
          - HOSTED_RUNTIME_PROCESSING_COMMAND_RESPONSE_MARGIN_MS,
      );
      if (commandTimeoutMs < MIN_HOSTED_RUNTIME_PROCESSING_TIMEOUT_MS) {
        console.info("Hosted direct ensure wake retry skipped.", {
          attemptNumber,
          orchestrationAttemptId,
          reason: "deadline_exhausted",
          source: wakeSource,
        });
        return;
      }

      // Do not persist the previous parsed result if a later attempted request
      // fails before returning a parseable control response.
      timing.latest = null;
      directWakeAttemptCount = attemptNumber;
      let ensureResult: Awaited<ReturnType<typeof client.ensureRuntimeProcessing>>;
      try {
        ensureResult = await client.ensureRuntimeProcessing({
          ...(owner ? { admission: parseHostedRuntimeOwnerResponse({ cutover: "postgres", status: "existing", owner: projectHostedRuntimeOwner(owner) }) } : {}),
          commandTimeoutMs,
          onTiming: (value) => {
            timing.latest = value;
          },
          orchestrationAttemptId,
          signal,
          userId,
        });
      } catch (error) {
        // An idle Vercel instance can resume holding a pooled socket that the
        // far side already dropped. Resend once on a new connection; a repeated
        // ensure is harmless because Temporal sends the same one anyway.
        const transportErrorCode = readHostedDirectRuntimeWakeTransportErrorCode(error);
        if (
          attemptNumber === HOSTED_DIRECT_RUNTIME_WAKE_MAX_ATTEMPTS
          || (transportErrorCode !== "ECONNRESET" && transportErrorCode !== "UND_ERR_SOCKET")
        ) {
          throw error;
        }
        console.info("Hosted direct ensure wake resending on a new connection.", {
          attemptNumber,
          orchestrationAttemptId,
          source: wakeSource,
          transportErrorCode,
        });
        continue;
      }
      if (!("kind" in ensureResult)) {
        console.info("Hosted direct ensure wake accepted.", {
          accepted: ensureResult.accepted,
          attemptNumber,
          orchestrationAttemptId,
          source: wakeSource,
        });
        return;
      }

      console.info("Hosted direct ensure wake completed.", {
        attemptNumber,
        kind: ensureResult.kind,
        orchestrationAttemptId,
        ...(ensureResult.kind === "runtime_processing_accepted"
          ? { action: ensureResult.action }
          : {}),
        source: wakeSource,
      });
      if (
        ensureResult.kind !== "retry_later"
        || attemptNumber === HOSTED_DIRECT_RUNTIME_WAKE_MAX_ATTEMPTS
      ) {
        return;
      }

      const retryAtEpochMs = Date.parse(ensureResult.retryAt);
      const retryDelayMs = Number.isFinite(retryAtEpochMs)
        ? Math.max(0, retryAtEpochMs - Date.now())
        : Number.POSITIVE_INFINITY;
      const remainingAfterDelayMs = deadlineAtEpochMs - Date.now() - retryDelayMs;
      if (
        !Number.isFinite(retryDelayMs)
        || remainingAfterDelayMs
          < MIN_HOSTED_RUNTIME_PROCESSING_TIMEOUT_MS
            + HOSTED_RUNTIME_PROCESSING_COMMAND_RESPONSE_MARGIN_MS
      ) {
        console.info("Hosted direct ensure wake retry skipped.", {
          attemptNumber,
          orchestrationAttemptId,
          reason: "retry_outside_deadline",
          source: wakeSource,
        });
        return;
      }

      console.info("Hosted direct ensure wake retry scheduled.", {
        attemptNumber,
        orchestrationAttemptId,
        retryDelayMs,
        source: wakeSource,
      });
      const retryWaitStartedAtEpochMs = Date.now();
      try {
        await waitForHostedDirectRuntimeWakeRetry(retryDelayMs, signal);
      } finally {
        directWakeRetryWaitMs += Math.max(0, Date.now() - retryWaitStartedAtEpochMs);
      }
    }
  } catch (error) {
    console.warn("Hosted direct ensure wake failed.", {
      errorName: describeHostedExecutionSafeLogErrorCode(error),
      transportErrorCode: readHostedDirectRuntimeWakeTransportErrorCode(error),
      orchestrationAttemptId,
      source: wakeSource,
    });
  } finally {
    if (timing.latest && onTiming) {
      try {
        await onTiming({ ...timing.latest, directWakeStartedAtEpochMs, directWakeAttemptCount, directWakeRetryWaitMs });
      } catch (error) {
        console.warn("Hosted direct ensure wake timing callback failed.", {
          errorName: describeHostedExecutionSafeLogErrorCode(error),
          orchestrationAttemptId,
          source: wakeSource,
        });
      }
    }
  }
}

function readHostedDirectRuntimeWakeTransportErrorCode(
  error: unknown,
): HostedDirectRuntimeWakeTransportErrorCode {
  const seen = new Set<object>();
  let current: unknown = error;
  try {
    // Four nodes total, including the outer error; only own data code/cause.
    for (let depth = 0; depth < HOSTED_DIRECT_RUNTIME_WAKE_ERROR_MAX_NODES; depth += 1) {
      if (typeof current !== "object" || current === null || Array.isArray(current) || seen.has(current)) {
        return "unknown";
      }
      seen.add(current);
      const codeDescriptor = Object.getOwnPropertyDescriptor(current, "code");
      if (codeDescriptor) {
        if (!Object.hasOwn(codeDescriptor, "value")) return "unknown";
        const code: unknown = codeDescriptor.value;
        // https://github.com/nodejs/undici/blob/main/docs/docs/api/Errors.md
        // https://nodejs.org/api/errors.html#common-system-errors
        switch (code) {
          case "UND_ERR_CONNECT_TIMEOUT":
          case "UND_ERR_HEADERS_TIMEOUT":
          case "UND_ERR_BODY_TIMEOUT":
          case "UND_ERR_SOCKET":
          case "ECONNRESET":
          case "ECONNREFUSED":
          case "ENOTFOUND":
          case "EAI_AGAIN":
          case "ETIMEDOUT":
            return code;
          default:
            return "unknown";
        }
      }
      const causeDescriptor = Object.getOwnPropertyDescriptor(current, "cause");
      if (!causeDescriptor || !Object.hasOwn(causeDescriptor, "value")) return "unknown";
      current = causeDescriptor.value;
    }
  } catch {
    // Reflection failures must not turn diagnostics into another wake failure.
  }
  return "unknown";
}

function waitForHostedDirectRuntimeWakeRetry(
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  if (delayMs <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
