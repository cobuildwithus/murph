import { createHash } from "node:crypto";

import * as z from "@murphai/contracts/zod-runtime";
import { decodeCallbackSignature, verifyCallbackSignature, type CallbackVerificationKey } from "@murphai/hosted-execution/auth";
import {
  buildHostedDomainRootWrapContext, canonicalHostedCryptoJson, parseHostedDomainRootKeyEnvelope,
  parseHostedRecipientWrappedDomainRootKey, type HostedRecipientWrappedDomainRootKey,
} from "@murphai/runtime-state";

export const RUNTIME_ROOT_REWRAP_PATH = "/internal/hosted-crypto/rewrap-decrypt-only-runtime-root";
export const RUNTIME_ROOT_REWRAP_SCHEMA = "murph.hosted-crypto.rewrap-decrypt-only-runtime-root.v1";
const capabilitySchema = z.strictObject({
  operation: z.literal("rewrap-decrypt-only-runtime-root"),
  env: z.string().min(1),
  userId: z.string().min(1),
  domain: z.literal("runtime"),
  rootKeyId: z.string().min(1),
  generation: z.number().int().positive(),
  expectedStatus: z.literal("decrypt_only"),
  sourceEnvelopeSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sourceRecipientKeyId: z.string().min(1),
  targetRecipientKeyId: z.string().min(1),
  targetPublicKeySha256: z.string().regex(/^[a-f0-9]{64}$/u),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32,}$/u),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type RuntimeRootRewrapCapability = z.infer<typeof capabilitySchema>;

const requestSchema = z.strictObject({ capability: capabilitySchema, envelope: z.unknown() });
const responseSchema = z.strictObject({
  schema: z.literal(RUNTIME_ROOT_REWRAP_SCHEMA),
  wrap: z.unknown(),
  receipt: z.strictObject({ signingKeyId: z.string().min(1), alg: z.enum(["ML-DSA-65", "ES256"]), signature: z.string().min(1) }),
});

export function hostedCryptoSha256(value: unknown): string {
  return createHash("sha256").update(canonicalHostedCryptoJson(value)).digest("hex");
}

export function parseRuntimeRootRewrapRequest(value: unknown) {
  const request = requestSchema.parse(value);
  const { capability } = request;
  const remainingMs = Date.parse(capability.expiresAt) - Date.now();
  if (!(remainingMs > 0 && remainingMs <= 300_000)) throw new Error("Invalid rewrap expiry.");
  const envelope = parseHostedDomainRootKeyEnvelope(request.envelope);
  if (canonicalHostedCryptoJson(request.envelope) !== canonicalHostedCryptoJson(envelope)
    || hostedCryptoSha256(envelope) !== capability.sourceEnvelopeSha256) {
    throw new Error("Invalid rewrap source digest.");
  }
  if (envelope.domain !== capability.domain || envelope.userId !== capability.userId
    || envelope.rootKeyId !== capability.rootKeyId || envelope.generation !== capability.generation
    || envelope.authoritySignature.alg !== "GCP-KMS-ML-DSA-65") {
    throw new Error("Invalid rewrap source envelope.");
  }
  return { capability, envelope };
}

export type RuntimeRootRewrapRequest = ReturnType<typeof parseRuntimeRootRewrapRequest>;

export function assertRuntimeRootWrapContext(wrap: HostedRecipientWrappedDomainRootKey, capability: RuntimeRootRewrapCapability) {
  const expected = buildHostedDomainRootWrapContext({ ...capability, recipient: "cloudflare-automation-secret" });
  if (wrap.recipient !== "cloudflare-automation-secret"
    || canonicalHostedCryptoJson(wrap.encryptionContext) !== canonicalHostedCryptoJson(expected)) {
    throw new Error("Invalid runtime rewrap context.");
  }
}

export function parseRuntimeRootRewrapResponse(value: unknown) {
  const response = responseSchema.parse(value);
  const wrap = parseHostedRecipientWrappedDomainRootKey(response.wrap, "Runtime root rewrap");
  if (wrap.kind !== "ml-kem-768-hkdf-sha256-aes-256-gcm" || canonicalHostedCryptoJson(wrap) !== canonicalHostedCryptoJson(response.wrap)) {
    throw new Error("Invalid runtime root rewrap.");
  }
  return { ...response, wrap };
}

export function runtimeRootRewrapReceiptPayload(capability: RuntimeRootRewrapCapability, wrap: HostedRecipientWrappedDomainRootKey) {
  return new TextEncoder().encode(canonicalHostedCryptoJson({
    domainSeparator: "murph.hosted-crypto.rewrap-receipt.v1",
    capability: capabilitySchema.parse(capability),
    wrapSha256: hostedCryptoSha256(wrap),
  })).buffer;
}

export async function verifyRuntimeRootRewrapReceipt(
  capability: RuntimeRootRewrapCapability,
  response: ReturnType<typeof parseRuntimeRootRewrapResponse>,
  keyring: ReadonlyMap<string, CallbackVerificationKey>,
) {
  const { wrap, receipt } = response;
  if (!(Date.parse(capability.expiresAt) > Date.now())) throw new Error("Runtime rewrap capability expired.");
  assertRuntimeRootWrapContext(wrap, capability);
  if (wrap.recipientKeyId !== capability.targetRecipientKeyId) throw new Error("Invalid runtime rewrap target.");
  const key = keyring.get(receipt.signingKeyId);
  const allowReceiptAlg = receipt.alg === "ML-DSA-65"
    || Array.from(keyring.values()).some((entry) => entry.alg === "ML-DSA-65");
  const signature = key && key.alg === receipt.alg && allowReceiptAlg
    ? decodeCallbackSignature(receipt.signature, key.alg)
    : null;
  if (!key || !signature
    || !await verifyCallbackSignature(key, signature, runtimeRootRewrapReceiptPayload(capability, wrap))) {
    throw new Error("Invalid runtime rewrap receipt.");
  }
  return wrap;
}
