import { RequestBodyTooLargeError, RequestInputError } from "@murphai/hosted-execution/request-input";

import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { requireGameMemberAuth } from "../game/http/auth";
import { runWithHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { describeKnownLoggedErrorType, InvalidJsonBodyError } from "../http";
import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { withJsonError } from "../hosted-onboarding/http";
import { assertHealthFeedEnabled } from "./flag";

export async function requireHealthFeedAuth(request: Request) {
  const auth = await requireGameMemberAuth(request);
  assertHealthFeedEnabled(auth.member.id);
  return auth;
}

const SAFE_DOM_EXCEPTION_NAMES = new Set([
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "QuotaExceededError",
  "DataCloneError",
  "InvalidStateError",
]);

function readSafeDomExceptionName(error: unknown): string | null {
  if (typeof DOMException === "undefined" || !(error instanceof DOMException)) {
    return null;
  }
  const name: unknown = Object.getOwnPropertyDescriptor(DOMException.prototype, "name")?.get?.call(error);
  return typeof name === "string" && SAFE_DOM_EXCEPTION_NAMES.has(name) ? name : null;
}

function isAbortLikeError(error: unknown): boolean {
  const domName = readSafeDomExceptionName(error);
  if (domName === "AbortError") {
    return true;
  }
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    const code: unknown = Object.getOwnPropertyDescriptor(DOMException.prototype, "code")?.get?.call(error);
    if (code === DOMException.ABORT_ERR) {
      return true;
    }
  }
  return error instanceof Error && error.name === "AbortError";
}

function isRequestAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.reason !== undefined && error === signal.reason) {
    return true;
  }
  return isAbortLikeError(error);
}

/** Gate before parsing even an upload. Every response, including denials, is private. */
export function withHealthRoute<Args extends unknown[]>(
  handler: (request: Request, auth: HostedNativeMemberAuth, ...args: Args) => Promise<Response>,
) {
  const route = withJsonError(async (request: Request, ...args: Args) => {
    try {
      return await runWithHostedDomainRootUnwrapCache(async () => {
        const auth = await requireHealthFeedAuth(request);
        return handler(request, auth, ...args);
      });
    } catch (error) {
      // The JSON parser's cause can quote the private request body in the route log.
      if (error instanceof InvalidJsonBodyError) throw new InvalidJsonBodyError("Request body is not valid JSON.");
      if (isHostedOnboardingError(error) || error instanceof RequestInputError || error instanceof RequestBodyTooLargeError) {
        throw error;
      }
      if (request.signal.aborted && isRequestAbortError(error, request.signal)) {
        return new Response(null, { status: 499 });
      }
      const errorName = readSafeDomExceptionName(error);
      console.error("Health wins request failed.", {
        errorClass: describeKnownLoggedErrorType(error),
        ...(errorName ? { errorName } : {}),
      });
      return Response.json({ error: {
        code: "HEALTH_FEED_UNAVAILABLE", retryable: true,
        message: "Health wins could not load. Try again.",
      } }, { status: 503 });
    }
  });
  return async (request: Request, ...args: Args): Promise<Response> => {
    const response = await route(request, ...args);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  };
}
