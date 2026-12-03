import { ContractValidationError } from "@murphai/contracts/validation-error";
import { RequestBodyTooLargeError, RequestInputError } from "@murphai/hosted-execution/request-input";
import {
  HOSTED_EXECUTION_USER_ID_HEADER,
} from "@murphai/hosted-execution/contracts";
import {
  decodeCallbackSignature,
  encodeHostedExecutionSignedRequestPayload,
  parseCallbackKeyJsonObject,
  parseCallbackVerificationKey,
  readCallbackVerificationKeyring,
  readHostedExecutionRuntimeAuthority,
  readHostedExecutionSignatureHeaders,
  verifyCallbackSignature,
  type CallbackVerificationKey,
} from "@murphai/hosted-execution/auth";

import { hostedOnboardingError } from "../hosted-onboarding/errors";
import { parseRequestJson, readRawBodyBuffer } from "../http";
import { getPrisma } from "../prisma";
import { requireHostedRuntimeCallback } from "./runtime-owner";
import {
  PrismaHostedCallbackRequestNonceStore,
  type HostedCallbackRequestNonceStore,
} from "./internal-request-nonces";

const DEFAULT_HOSTED_CLOUDFLARE_CALLBACK_KEY_ID = "v1";
const HOSTED_CLOUDFLARE_CALLBACK_MAX_TIMESTAMP_SKEW_MS = 60_000;
const HOSTED_CLOUDFLARE_CALLBACK_NONCE_MIN_LENGTH = 16;
const HOSTED_TEMPORAL_WORKER_BINDING_ADMISSION_NONCE_OWNER =
  "system:temporal-worker-binding-admission";
type EnvSource = Readonly<Record<string, string | undefined>>;

interface HostedCloudflareCallbackRequestOptions {
  maxBodyBytes: number;
  maxTimestampSkewMs?: number;
  nonceStore?: HostedCallbackRequestNonceStore;
  nowMs?: number;
  payloadText?: string;
  // Canonical publication handlers check ownership while holding their own
  // database transaction. Other runtime effects receive fresh admission here.
  runtimeAuthority?: "caller_transaction";
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

export async function requireHostedCloudflareCallbackRequest(
  request: Request,
  options: HostedCloudflareCallbackRequestOptions,
): Promise<string> {
  const { userId } = await requireHostedCloudflareMemberCallback(request, options);
  return userId;
}

async function requireHostedCloudflareMemberCallback(
  request: Request,
  options: HostedCloudflareCallbackRequestOptions & { consumeBody?: boolean },
) {
  const userId = requireHostedExecutionUserId(request);
  const { payloadText } = await requireHostedCloudflareSignedRequest(request, options, {
    nonceOwner: userId,
    signatureUserId: userId,
  });
  const authority = readHostedExecutionRuntimeAuthority(new URL(request.url), request.headers);
  const legacyRuntimeHeaders = request.headers.has("x-hosted-runtime-attempt-id")
    || request.headers.has("x-hosted-runtime-lease-generation");
  if ((authority || legacyRuntimeHeaders) && options.runtimeAuthority !== "caller_transaction") {
    await requireHostedRuntimeCallback(getPrisma(), userId, authority ? { ...authority, userId } : null);
  }
  return { userId, payloadText };
}

export async function requireHostedCloudflareSystemCallbackRequest(
  request: Request,
  options: HostedCloudflareCallbackRequestOptions & { nonceOwner?: string },
): Promise<string> {
  if (request.headers.has(HOSTED_EXECUTION_USER_ID_HEADER)) {
    throw unauthorizedCloudflareCallbackError();
  }

  const { keyId } = await requireHostedCloudflareSignedRequest(request, options, {
    nonceOwner: options.nonceOwner ?? HOSTED_TEMPORAL_WORKER_BINDING_ADMISSION_NONCE_OWNER,
    signatureUserId: null,
  });
  return keyId;
}

async function requireHostedCloudflareSignedRequest(
  request: Request,
  options: HostedCloudflareCallbackRequestOptions & { consumeBody?: boolean },
  identity: {
    nonceOwner: string;
    signatureUserId: string | null;
  },
): Promise<{ keyId: string; payloadText: string }> {
  const publicKeysById = readHostedCloudflareCallbackKeyring(process.env);
  const url = new URL(request.url);
  const { keyId, nonce, signature, timestamp } = readHostedExecutionSignatureHeaders(request.headers);
  const normalizedNonce = normalizeOptionalString(nonce);
  const normalizedKeyId = normalizeOptionalString(keyId);
  const maxTimestampSkewMs =
    options.maxTimestampSkewMs ?? HOSTED_CLOUDFLARE_CALLBACK_MAX_TIMESTAMP_SKEW_MS;

  if (!normalizedKeyId) {
    throw unauthorizedCloudflareCallbackError();
  }

  const trustedKey = publicKeysById.get(normalizedKeyId);

  if (!trustedKey) {
    throw unauthorizedCloudflareCallbackError();
  }

  const signatureBytes = decodeCallbackSignature(signature, trustedKey.alg);
  if (!signatureBytes) {
    throw unauthorizedCloudflareCallbackError();
  }

  if (!normalizedNonce || normalizedNonce.length < HOSTED_CLOUDFLARE_CALLBACK_NONCE_MIN_LENGTH) {
    throw unauthorizedCloudflareCallbackError();
  }

  const timestampMs = parseCanonicalTimestampMs(timestamp);
  if (!timestamp || timestampMs === null) {
    throw unauthorizedCloudflareCallbackError();
  }

  const nowMs = options.nowMs ?? Date.now();
  if (Math.abs(nowMs - timestampMs) > maxTimestampSkewMs) {
    throw unauthorizedCloudflareCallbackError();
  }

  const payload = await readHostedCloudflareCallbackPayload(request, options);
  const verified = await verifyCallbackSignature(
    trustedKey,
    signatureBytes,
    encodeHostedExecutionSignedRequestPayload({
      method: request.method,
      nonce: normalizedNonce,
      path: url.pathname,
      payload,
      search: url.search,
      timestamp,
      userId: identity.signatureUserId,
    }),
  );

  if (!verified) {
    throw unauthorizedCloudflareCallbackError();
  }
  try {
    readHostedExecutionRuntimeAuthority(url, request.headers);
  } catch (error) {
    if (!(error instanceof ContractValidationError || error instanceof RequestInputError)) throw error;
    throw unauthorizedCloudflareCallbackError();
  }

  const consumed = await (options.nonceStore
    ?? new PrismaHostedCallbackRequestNonceStore(getPrisma())
  ).consumeHostedCallbackRequestNonce({
    expiresAt: new Date(timestampMs + maxTimestampSkewMs).toISOString(),
    method: request.method.toUpperCase(),
    nonceHash: await sha256Hex(normalizedNonce),
    now: new Date(nowMs).toISOString(),
    path: url.pathname,
    search: url.search,
    userId: identity.nonceOwner,
  });

  if (!consumed) {
    throw hostedOnboardingError({
      code: "HOSTED_CLOUDFLARE_CALLBACK_REPLAYED",
      message: "Hosted Cloudflare callback was already used and cannot be replayed.",
      httpStatus: 401,
    });
  }

  return { keyId: normalizedKeyId, payloadText: payload };
}

export async function requireHostedCloudflareCallbackJsonRequest(
  request: Request,
  options: Omit<HostedCloudflareCallbackRequestOptions, "payloadText">,
): Promise<{ payload: unknown; userId: string }> {
  const { userId, payloadText } = await requireHostedCloudflareMemberCallback(request, {
    ...options,
    consumeBody: true,
  });

  return {
    payload: payloadText.trim() ? parseRequestJson(payloadText) : {},
    userId,
  };
}

async function readHostedCloudflareCallbackPayload(
  request: Request,
  input: {
    consumeBody?: boolean;
    maxBodyBytes: number;
    payloadText?: string;
  },
): Promise<string> {
  const limit = { limitBytes: input.maxBodyBytes };
  const payloadText = input.consumeBody
    ? (await readRawBodyBuffer(request, limit)).toString("utf8")
    : input.payloadText;
  if (payloadText !== undefined) {
    if (Buffer.byteLength(payloadText, "utf8") > input.maxBodyBytes) {
      throw new RequestBodyTooLargeError(input.maxBodyBytes);
    }

    return payloadText;
  }

  return (await readRawBodyBuffer(request.clone(), limit)).toString("utf8");
}

function readHostedCloudflareCallbackKeyring(source: EnvSource): ReadonlyMap<string, CallbackVerificationKey> {
  const currentKeyId =
    normalizeOptionalString(source.HOSTED_WEB_CALLBACK_SIGNING_KEY_ID)
    ?? DEFAULT_HOSTED_CLOUDFLARE_CALLBACK_KEY_ID;
  const currentPublicKey = requirePublicJwk(
    normalizeOptionalString(source.HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK),
    "HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK",
  );
  return readCallbackVerificationKeyring(
    currentKeyId,
    currentPublicKey,
    normalizeOptionalString(source.HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON),
  );
}

function requirePublicJwk(value: string | null, label: string): CallbackVerificationKey {
  if (!value) {
    throw new TypeError(`${label} is required for hosted Cloudflare callback verification.`);
  }

  return parseCallbackVerificationKey(parseCallbackKeyJsonObject(value, label), label);
}

function requireHostedExecutionUserId(request: Request): string {
  const userId = normalizeOptionalString(request.headers.get(HOSTED_EXECUTION_USER_ID_HEADER));

  if (!userId) {
    throw hostedOnboardingError({
      code: "HOSTED_EXECUTION_USER_ID_REQUIRED",
      message: `${HOSTED_EXECUTION_USER_ID_HEADER} header is required for hosted Cloudflare callback routes.`,
      httpStatus: 400,
    });
  }

  return userId;
}

function parseCanonicalTimestampMs(value: string | null): number | null {
  if (typeof value !== "string" || value.trim() !== value) {
    return null;
  }

  const parsedMs = Date.parse(value);

  if (!Number.isFinite(parsedMs)) {
    return null;
  }

  return new Date(parsedMs).toISOString() === value ? parsedMs : null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function unauthorizedCloudflareCallbackError() {
  return hostedOnboardingError({
    code: "HOSTED_CLOUDFLARE_CALLBACK_UNAUTHORIZED",
    message: "Unauthorized hosted Cloudflare callback.",
    httpStatus: 401,
  });
}
