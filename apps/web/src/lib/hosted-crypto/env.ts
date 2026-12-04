import {
  createHostedAuthorityVerifyKeyring,
  createHostedRecipientPublicKeyring,
  parseHostedRecipientPublicJwk,
  selectActiveHostedRecipientPublicKey,
  type HostedCryptoEcdhRecipientKind,
  type HostedRecipientPublicJwk,
  type HostedAuthorityVerifyKeyring,
  type HostedRecipientPublicKeyring,
} from "@murphai/runtime-state";

import { createHostedGcpKmsClientFromEnv, type HostedGcpKmsClient } from "./gcp-kms";

export interface HostedWebCryptoConfig {
  authoritySignKeyVersionName: string;
  authoritySignPublicKeyPem: string;
  authorityVerifyKeyring: HostedAuthorityVerifyKeyring;
  cloudflareAutomationPublicKeyring: HostedRecipientPublicKeyring;
  cloudflareAutomationPublicJwk: HostedRecipientPublicJwk;
  cloudflareAutomationRecipientKeyId: string;
  env: string;
  gcpKms: HostedGcpKmsClient;
  recoveryPublicJwk: HostedRecipientPublicJwk | null;
  recoveryRecipientKeyId: string | null;
  teeRuntimeAttestedPolicyId: string | null;
  teeRuntimePublicJwk: HostedRecipientPublicJwk | null;
  teeRuntimeRecipientKeyId: string | null;
  webWrapKmsKeyName: string;
}

export interface HostedCloudflareAutomationRecipient {
  publicJwk: HostedRecipientPublicJwk;
  recipientKeyId: string;
}

let cachedConfig: HostedWebCryptoConfig | null = null;

export function getHostedWebCryptoConfig(
  source: NodeJS.ProcessEnv = process.env,
): HostedWebCryptoConfig {
  if (cachedConfig && source === process.env && process.env.NODE_ENV !== "test") {
    return cachedConfig;
  }
  const active = readHostedWebCryptoPublicConfig(source);
  const config: HostedWebCryptoConfig = {
    ...active,
    authorityVerifyKeyring: createHostedAuthorityVerifyKeyring({
      activeKeyVersionName: active.authoritySignKeyVersionName,
      activePublicKeyPem: active.authoritySignPublicKeyPem,
      keyringJson: readOptionalEnv(
        source,
        "HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON",
      ),
      keyringJson2: readOptionalEnv(
        source,
        "HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2",
      ),
    }),
    gcpKms: createHostedGcpKmsClientFromEnv(source),
    webWrapKmsKeyName: readRequiredEnv(source, "HOSTED_CRYPTO_GCP_WEB_WRAP_KEY_NAME"),
  };
  if (source === process.env && process.env.NODE_ENV !== "test") {
    cachedConfig = config;
  }
  return config;
}

export function readHostedWebCryptoPublicConfig(source: NodeJS.ProcessEnv = process.env) {
  const recoveryRecipient = readOptionalRecipientKeyPair(source, {
    recipient: "recovery-offline",
    keyringEnv: "HOSTED_CRYPTO_RECOVERY_PUBLIC_KEYRING_JSON",
    keyIdEnv: "HOSTED_CRYPTO_RECOVERY_KEY_ID",
    publicJwkEnv: "HOSTED_CRYPTO_RECOVERY_PUBLIC_JWK",
  });
  const teeRuntimeRecipient = readOptionalTeeRuntimeRecipient(source);
  const authoritySignKeyVersionName = readRequiredEnv(
    source,
    "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION",
  );
  const authoritySignPublicKeyPem = readRequiredEnv(
    source,
    "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM",
  ).replace(/\\n/g, "\n");
  const cloudflareAutomationPublicKeyring = createHostedRecipientPublicKeyring({
    activePublicJwk: readRequiredJsonWebKey(
      source,
      "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK",
    ),
    activeRecipient: "cloudflare-automation-secret",
    activeRecipientKeyId: readRequiredEnv(
      source,
      "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID",
    ),
    keyringJson: readOptionalEnv(
      source,
      "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_KEYRING_JSON",
    ),
  });
  const cloudflareAutomation = selectActiveHostedCloudflareAutomationRecipient({
    cloudflareAutomationPublicKeyring,
  });
  return {
    authoritySignKeyVersionName,
    authoritySignPublicKeyPem,
    cloudflareAutomationPublicKeyring,
    cloudflareAutomationPublicJwk: cloudflareAutomation.publicJwk,
    cloudflareAutomationRecipientKeyId: cloudflareAutomation.recipientKeyId,
    env: readHostedCryptoEnv(source),
    recoveryPublicJwk: recoveryRecipient.publicJwk,
    recoveryRecipientKeyId: recoveryRecipient.keyId,
    teeRuntimeAttestedPolicyId: teeRuntimeRecipient.policyId,
    teeRuntimePublicJwk: teeRuntimeRecipient.publicJwk,
    teeRuntimeRecipientKeyId: teeRuntimeRecipient.keyId,
  };
}

export function selectActiveHostedCloudflareAutomationRecipient(
  config: Pick<HostedWebCryptoConfig, "cloudflareAutomationPublicKeyring">,
): HostedCloudflareAutomationRecipient {
  const active = selectActiveHostedRecipientPublicKey({
    keyring: config.cloudflareAutomationPublicKeyring,
    recipient: "cloudflare-automation-secret",
  });

  return {
    publicJwk: active.publicJwk,
    recipientKeyId: active.recipientKeyId,
  };
}

function readHostedCryptoEnv(source: NodeJS.ProcessEnv): string {
  return readRequiredEnv(source, "HOSTED_CRYPTO_ENV");
}

function readRequiredJsonWebKey(source: NodeJS.ProcessEnv, key: string): HostedRecipientPublicJwk {
  const jwk = readOptionalJsonWebKey(source, key);
  if (!jwk) {
    throw new TypeError(`${key} must be configured for hosted crypto.`);
  }
  return jwk;
}

function readOptionalTeeRuntimeRecipient(source: NodeJS.ProcessEnv): {
  keyId: string | null;
  policyId: string | null;
  publicJwk: HostedRecipientPublicJwk | null;
} {
  const recipient = readOptionalRecipientKeyPair(source, {
    recipient: "tee-runtime-attested",
    keyringEnv: "HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_KEYRING_JSON",
    keyIdEnv: "HOSTED_CRYPTO_TEE_RUNTIME_KEY_ID",
    publicJwkEnv: "HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_JWK",
  });
  const policyId = readOptionalEnv(source, "HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID");
  if (recipient.publicJwk && recipient.keyId && !policyId) {
    throw new TypeError(
      "HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID must be configured with hosted crypto TEE runtime recipient keys.",
    );
  }
  if ((!recipient.publicJwk || !recipient.keyId) && policyId) {
    throw new TypeError(
      "HOSTED_CRYPTO_TEE_RUNTIME_PUBLIC_JWK, HOSTED_CRYPTO_TEE_RUNTIME_KEY_ID, and HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID must be configured together for hosted crypto.",
    );
  }
  return {
    keyId: recipient.keyId,
    policyId,
    publicJwk: recipient.publicJwk,
  };
}

function readOptionalRecipientKeyPair(
  source: NodeJS.ProcessEnv,
  keys: { keyIdEnv: string; keyringEnv: string; publicJwkEnv: string; recipient: HostedCryptoEcdhRecipientKind },
): { keyId: string | null; publicJwk: HostedRecipientPublicJwk | null } {
  const publicJwk = readOptionalJsonWebKey(source, keys.publicJwkEnv);
  const keyId = readOptionalEnv(source, keys.keyIdEnv);
  const keyringJson = readOptionalEnv(source, keys.keyringEnv);
  if (!publicJwk && !keyId && !keyringJson) return { keyId: null, publicJwk: null };
  if (!publicJwk || !keyId) {
    throw new TypeError(
      `${keys.publicJwkEnv} and ${keys.keyIdEnv} must be configured together for hosted crypto.`,
    );
  }
  const keyring = createHostedRecipientPublicKeyring({
    activePublicJwk: publicJwk, activeRecipient: keys.recipient, activeRecipientKeyId: keyId, keyringJson,
  });
  const active = selectActiveHostedRecipientPublicKey({ keyring, recipient: keys.recipient });
  return { keyId: active.recipientKeyId, publicJwk: active.publicJwk };
}

function readOptionalJsonWebKey(source: NodeJS.ProcessEnv, key: string): HostedRecipientPublicJwk | null {
  const raw = readOptionalEnv(source, key);
  if (!raw) {
    return null;
  }
  return parseHostedRecipientPublicJwk(JSON.parse(raw), key);
}

function readRequiredEnv(source: NodeJS.ProcessEnv, ...keys: string[]): string {
  const value = readOptionalEnv(source, ...keys);
  if (!value) {
    throw new TypeError(`${keys.join(" or ")} must be configured for hosted crypto.`);
  }
  return value;
}

function readOptionalEnv(source: NodeJS.ProcessEnv, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}
