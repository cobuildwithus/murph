import {
  decodeCallbackSignature,
  encodeHostedExecutionSignedRequestPayload,
  parseCallbackVerificationKey,
  parsePrivateCallbackSigningJwk,
  readCallbackVerificationKeyring,
  readHostedExecutionSignatureHeaders,
  toPublicCallbackSigningJwk,
  verifyCallbackSignature,
  type HostedWebCallbackSigningEnvironment,
} from "@murphai/hosted-execution/auth";
import { normalizeHostedExecutionString } from "@murphai/hosted-execution/env";

export { readHostedWebCallbackSigningEnvironment } from "./hosted-execution-worker-env.ts";
export {
  createHostedWebCallbackSignatureHeaders,
  type HostedWebCallbackSigningEnvironment,
} from "@murphai/hosted-execution/auth";

const DEFAULT_SIGNATURE_TIMESTAMP_TOLERANCE_MS = 60_000;
const HOSTED_WEB_CALLBACK_NONCE_MIN_LENGTH = 16;

type HostedWebCallbackNonceStoreConsumeInput = {
  expiresAt: number;
  keyId: string;
  method: string;
  nonceHash: string;
  now: number;
  path: string;
  search: string;
  userId: string | null;
};

export interface HostedWebCallbackNonceStore {
  consume(input: HostedWebCallbackNonceStoreConsumeInput): Promise<boolean>;
}

export async function verifyHostedWebCallbackSignatureHeaders(input: {
  environment: HostedWebCallbackSigningEnvironment;
  method?: string;
  nonceStore?: HostedWebCallbackNonceStore;
  now?: () => Date;
  path?: string;
  payload: string;
  request: Request;
  search?: string;
  timestampToleranceMs?: number;
  userId?: string | null;
}): Promise<boolean> {
  const headers = readHostedExecutionSignatureHeaders(input.request.headers);

  if (!headers.keyId) {
    return false;
  }

  const nonce = normalizeHostedExecutionString(headers.nonce);

  if (!nonce || nonce.length < HOSTED_WEB_CALLBACK_NONCE_MIN_LENGTH) {
    return false;
  }

  const now = input.now ?? (() => new Date());
  const timestampMs = parseCanonicalTimestampMs(headers.timestamp);
  const toleranceMs = input.timestampToleranceMs ?? DEFAULT_SIGNATURE_TIMESTAMP_TOLERANCE_MS;

  if (timestampMs === null || Math.abs(now().getTime() - timestampMs) > toleranceMs) {
    return false;
  }

  const { keyId, privateKeyJwkJson, publicKeyringJson } = input.environment;
  const publicJwk = toPublicCallbackSigningJwk(parsePrivateCallbackSigningJwk(privateKeyJwkJson));
  const currentKey = parseCallbackVerificationKey(publicJwk, "HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK");
  const key = readCallbackVerificationKeyring(keyId, currentKey, publicKeyringJson).get(headers.keyId);
  if (!key) return false;
  const signature = decodeCallbackSignature(headers.signature, key.alg);
  if (!signature) return false;
  const verified = await verifyCallbackSignature(
    key,
    signature,
    encodeHostedExecutionSignedRequestPayload({
      method: input.method,
      nonce,
      path: input.path,
      payload: input.payload,
      search: input.search,
      timestamp: headers.timestamp ?? "",
      userId: input.userId,
    }),
  );

  if (!verified) {
    return false;
  }

  const nonceHash = await sha256Hex(nonce);
  const consumeNow = now().getTime();
  if (Math.abs(consumeNow - timestampMs) > toleranceMs) return false;
  return await (input.nonceStore ?? defaultNonceStore).consume({
    expiresAt: timestampMs + toleranceMs,
    keyId: headers.keyId,
    method: input.method?.toUpperCase() ?? "",
    nonceHash,
    now: consumeNow,
    path: input.path ?? "",
    search: input.search ?? "",
    userId: normalizeHostedExecutionString(input.userId),
  });
}

class InMemoryHostedWebCallbackNonceStore implements HostedWebCallbackNonceStore {
  private readonly seenNonces = new Map<string, number>();

  async consume(input: HostedWebCallbackNonceStoreConsumeInput): Promise<boolean> {
    for (const [key, expiresAt] of this.seenNonces) {
      // A signature is still valid at the timestamp tolerance boundary.
      if (expiresAt < input.now) {
        this.seenNonces.delete(key);
      }
    }

    const key = [
      input.keyId,
      input.method,
      input.path,
      input.search,
      input.userId ?? "",
      input.nonceHash,
    ].join("\u0000");
    if (this.seenNonces.has(key)) {
      return false;
    }

    this.seenNonces.set(key, input.expiresAt);
    return true;
  }
}

const defaultNonceStore = new InMemoryHostedWebCallbackNonceStore();

function parseCanonicalTimestampMs(value: string | null): number | null {
  if (typeof value !== "string" || value.trim() !== value) {
    return null;
  }

  const timestampMs = Date.parse(value);

  if (!Number.isFinite(timestampMs) || new Date(timestampMs).toISOString() !== value) {
    return null;
  }

  return timestampMs;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
