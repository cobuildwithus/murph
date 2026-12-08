import {
  buildHostedDomainRootWrapContext,
  createHostedAuthorityVerifyKeyring,
  createHostedRecipientPrivateKeyring,
  findHostedDomainRootWrap,
  parseHostedDomainRootKeyEnvelope,
  selectHostedAuthorityVerifyPublicKeyPem,
  selectHostedRecipientPrivateKeyForDecrypt,
  serializeAdditionalAuthenticatedData,
  unwrapHostedDomainRootKeyForRecipient,
  verifyHostedDomainRootEnvelopeSignatureWithPublicKey,
  type HostedDomainRootKeyEnvelopeV1,
} from "@murphai/runtime-state";

import {
  HOSTED_RUNTIME_CRYPTO_ROOT_PATH,
} from "@murphai/hosted-execution/routes";
import {
  fetchHostedExecutionWebControlPlaneResponse,
} from "../web-control-plane.ts";
import type {
  HostedWebCallbackSigningEnvironment,
} from "../web-callback-auth.ts";

export interface HostedWorkerCryptoEnv {
  HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION?: string;
  HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM: string;
  HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON?: string;
  HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2?: string;
  HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID: string;
  HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK: string;
  HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON?: string;
  HOSTED_CRYPTO_ENV: string;
  NODE_ENV?: string;
  VERCEL_ENV?: string;
}

export class HostedRuntimeCryptoRootUnavailableError extends Error {
  readonly rootKeyId: string;
  readonly status: number;

  constructor(input: { rootKeyId: string; status: number }) {
    super(`Hosted runtime crypto root ${input.rootKeyId} is unavailable.`);
    this.name = "HostedRuntimeCryptoRootUnavailableError";
    this.rootKeyId = input.rootKeyId;
    this.status = input.status;
  }
}

export interface HostedRuntimeCryptoContextResponse {
  cacheMaxAgeMs?: number;
  cryptoContextVersion?: string;
  envelopes: {
    ingress?: unknown;
    runtime?: unknown;
  };
  fetchedAt?: string;
  schema: "murph.hosted-runtime-crypto-context.v1";
  userId: string;
}

export interface HostedRuntimeCryptoRootResponse {
  cacheMaxAgeMs?: number;
  cryptoContextVersion?: string;
  domain: "ingress" | "runtime";
  envelope: unknown;
  fetchedAt?: string;
  rootKeyId: string;
  schema: "murph.hosted-runtime-crypto-root.v1";
  userId: string;
}

export async function fetchHostedWorkerRuntimeRootByRootKeyId(input: {
  baseUrl: string;
  callbackSigning: HostedWebCallbackSigningEnvironment;
  cryptoEnv: HostedWorkerCryptoEnv;
  domain: "ingress" | "runtime";
  rootKeyId: string;
  allowHttpHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  timeoutMs: number | null;
  userId: string;
}): Promise<{ envelope: HostedDomainRootKeyEnvelopeV1; rootKey: Uint8Array }> {
  const response = await fetchHostedExecutionWebControlPlaneResponse({
    baseUrl: input.baseUrl,
    body: JSON.stringify({
      domain: input.domain,
      rootKeyId: input.rootKeyId,
    }),
    boundUserId: input.userId,
    allowHttpHosts: input.allowHttpHosts,
    callbackSigning: input.callbackSigning,
    fetchImpl: input.fetchImpl,
    method: "POST",
    path: HOSTED_RUNTIME_CRYPTO_ROOT_PATH,
    timeoutMs: input.timeoutMs,
  });
  if (!response.ok) {
    if (response.status === 404) {
      throw new HostedRuntimeCryptoRootUnavailableError({
        rootKeyId: input.rootKeyId,
        status: response.status,
      });
    }
    throw new Error(`Hosted runtime crypto root fetch failed with HTTP ${response.status}.`);
  }
  const context = await response.json() as HostedRuntimeCryptoRootResponse;
  assertHostedRuntimeCryptoRootContext(context, {
    domain: input.domain,
    rootKeyId: input.rootKeyId,
    userId: input.userId,
  });
  return unwrapWorkerDomainRoot({
    domain: input.domain,
    envelope: parseHostedDomainRootKeyEnvelope(context.envelope),
    env: input.cryptoEnv,
    userId: input.userId,
  });
}

export async function unwrapHostedWorkerRuntimeRoot(input: {
  context: HostedRuntimeCryptoContextResponse;
  domain: "ingress" | "runtime";
  env: HostedWorkerCryptoEnv;
}): Promise<{ envelope: HostedDomainRootKeyEnvelopeV1; rootKey: Uint8Array }> {
  const envelope = requireHostedRuntimeCryptoContextEnvelope(input.context, input.domain);
  return unwrapWorkerDomainRoot({
    domain: input.domain,
    envelope: parseHostedDomainRootKeyEnvelope(envelope),
    env: input.env,
    userId: input.context.userId,
  });
}

async function unwrapWorkerDomainRoot(input: {
  domain: "ingress" | "runtime";
  envelope: HostedDomainRootKeyEnvelopeV1;
  env: HostedWorkerCryptoEnv;
  userId: string;
}): Promise<{ envelope: HostedDomainRootKeyEnvelopeV1; rootKey: Uint8Array }> {
  assertEnvelopeMatches({
    domain: input.domain,
    envelope: input.envelope,
    userId: input.userId,
  });
  await verifyWorkerDomainRootAuthority(input.envelope, input.env);
  const wrap = findHostedDomainRootWrap({
    envelope: input.envelope,
    recipient: "cloudflare-automation-secret",
  });
  if (!wrap || wrap.recipient !== "cloudflare-automation-secret") {
    throw new Error(`Hosted ${input.domain} root envelope is missing Cloudflare automation wrap.`);
  }
  const expectedContext = buildHostedDomainRootWrapContext({
    domain: input.domain,
    env: input.env.HOSTED_CRYPTO_ENV,
    recipient: "cloudflare-automation-secret",
    rootKeyId: input.envelope.rootKeyId,
    userId: input.envelope.userId,
  });
  if (serializeAdditionalAuthenticatedData(expectedContext) !== serializeAdditionalAuthenticatedData(wrap.encryptionContext)) {
    throw new Error(`Hosted ${input.domain} root envelope wrap context mismatch.`);
  }
  const recipientPrivateKeyring = workerAutomationPrivateKeyring(input.env);
  const recipientPrivateKey = selectHostedRecipientPrivateKeyForDecrypt({
    keyring: recipientPrivateKeyring,
    recipient: "cloudflare-automation-secret",
    recipientKeyId: wrap.recipientKeyId,
  });
  const rootKey = await unwrapHostedDomainRootKeyForRecipient({
    privateJwk: recipientPrivateKey.privateJwk,
    wrap,
  });
  if (rootKey.byteLength !== 32) {
    throw new Error(`Hosted ${input.domain} root envelope decrypted to an invalid root length.`);
  }
  return { envelope: input.envelope, rootKey };
}

export async function verifyWorkerDomainRootAuthority(envelope: HostedDomainRootKeyEnvelopeV1, env: HostedWorkerCryptoEnv) {
  if (!env.HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION && isHostedCryptoProductionEnv(env)) {
    throw new Error("HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION is required in production.");
  }
  const authorityVerifyKeyring = createHostedAuthorityVerifyKeyring({
    activeKeyVersionName: env.HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION
      ?? envelope.authoritySignature.keyVersionName,
    activePublicKeyPem: env.HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM.replace(/\\n/g, "\n"),
    keyringJson: env.HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON,
    keyringJson2: env.HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2,
  });
  const authorityPublicKeyPem = selectHostedAuthorityVerifyPublicKeyPem({
    keyring: authorityVerifyKeyring,
    keyVersionName: envelope.authoritySignature.keyVersionName,
  });
  const valid = await verifyHostedDomainRootEnvelopeSignatureWithPublicKey({
    envelope,
    publicKeyPem: authorityPublicKeyPem,
  });
  if (!valid) {
    throw new Error(`Hosted ${envelope.domain} root envelope authority signature is invalid.`);
  }
}

export function workerAutomationPrivateKeyring(env: HostedWorkerCryptoEnv) {
  return createHostedRecipientPrivateKeyring({
    activePrivateJwk: JSON.parse(
      env.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK,
    ),
    activeRecipient: "cloudflare-automation-secret",
    activeRecipientKeyId: env.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID,
    keyringJson: env.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON,
  });
}

function isHostedCryptoProductionEnv(env: HostedWorkerCryptoEnv): boolean {
  const hostedCryptoEnv = normalizeProductionEnvValue(env.HOSTED_CRYPTO_ENV);
  return normalizeProductionEnvValue(env.NODE_ENV) === "production"
    || normalizeProductionEnvValue(env.VERCEL_ENV) === "production"
    || hostedCryptoEnv === "prod"
    || hostedCryptoEnv === "production";
}

function normalizeProductionEnvValue(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function assertEnvelopeMatches(input: {
  domain: "ingress" | "runtime";
  envelope: HostedDomainRootKeyEnvelopeV1;
  userId: string;
}): void {
  if (input.envelope.userId !== input.userId) {
    throw new Error("Hosted worker runtime crypto context userId mismatch.");
  }
  if (input.envelope.domain !== input.domain) {
    throw new Error(`Hosted worker runtime crypto context expected ${input.domain} envelope.`);
  }
}

function assertHostedRuntimeCryptoContext(value: HostedRuntimeCryptoContextResponse): void {
  if (value.schema !== "murph.hosted-runtime-crypto-context.v1") {
    throw new TypeError("Hosted runtime crypto context schema mismatch.");
  }
  if (!value.userId) {
    throw new TypeError("Hosted runtime crypto context userId is required.");
  }
  if (!value.envelopes || typeof value.envelopes !== "object") {
    throw new TypeError("Hosted runtime crypto context envelopes must be an object.");
  }
}

function assertHostedRuntimeCryptoRootContext(
  value: HostedRuntimeCryptoRootResponse,
  expected: { domain: "ingress" | "runtime"; rootKeyId: string; userId: string },
): void {
  if (value.schema !== "murph.hosted-runtime-crypto-root.v1") {
    throw new TypeError("Hosted runtime crypto root schema mismatch.");
  }
  if (value.userId !== expected.userId) {
    throw new TypeError("Hosted runtime crypto root userId mismatch.");
  }
  if (value.domain !== expected.domain) {
    throw new TypeError(`Hosted runtime crypto root expected ${expected.domain} envelope.`);
  }
  if (value.rootKeyId !== expected.rootKeyId) {
    throw new TypeError("Hosted runtime crypto root rootKeyId mismatch.");
  }
  if (!value.envelope) {
    throw new TypeError("Hosted runtime crypto root envelope is required.");
  }
}

function requireHostedRuntimeCryptoContextEnvelope(
  value: HostedRuntimeCryptoContextResponse,
  domain: "ingress" | "runtime",
): unknown {
  assertHostedRuntimeCryptoContext(value);
  const envelope = value.envelopes[domain];
  if (!envelope) {
    throw new TypeError(`Hosted runtime crypto context must include ${domain} envelope.`);
  }
  return envelope;
}
