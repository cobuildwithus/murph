import { hostedRecipientPublicMaterial, parseHostedRecipientPrivateJwk } from "@murphai/runtime-state";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";

export { parsePrivateCallbackSigningJwk, toPublicCallbackSigningJwk } from "@murphai/hosted-execution/auth";

export interface JwkPairJson {
  privateJwkJson: string;
  publicJwkJson: string;
}

export interface LocalAuthoritySigningKey {
  privateJwkJson?: string;
  privateKeyPem?: string;
  publicKeyPem: string;
}

export function createEcP256JwkPairJson(): JwkPairJson {
  const pair = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { format: "jwk" },
    publicKeyEncoding: { format: "jwk" },
  });

  return {
    privateJwkJson: JSON.stringify(pair.privateKey),
    publicJwkJson: JSON.stringify(pair.publicKey),
  };
}

export function createMlKem768JwkPair(): JwkPairJson {
  const { privateKey, publicKey } = generateKeyPairSync("ml-kem-768");
  return {
    privateJwkJson: JSON.stringify(privateKey.export({ format: "jwk" })),
    publicJwkJson: JSON.stringify(publicKey.export({ format: "jwk" })),
  };
}

export function automationPublicJwkFromPrivateJson(value: string) {
  const key = parseHostedRecipientPrivateJwk(JSON.parse(value), "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK");
  if (key.kty === "AKP") {
    const privateKey = createPrivateKey({ format: "raw-seed", asymmetricKeyType: "ml-kem-768", key: Buffer.from(key.priv, "base64url") });
    if (createPublicKey(privateKey).export({ format: "raw-public" }).toString("base64url") !== key.pub) {
      throw new Error("Hosted automation public key does not match its private seed.");
    }
  }
  return hostedRecipientPublicMaterial(key);
}

export function createLocalAuthoritySigningKey(): LocalAuthoritySigningKey {
  const pair = generateKeyPairSync("ml-dsa-65", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  return { privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey };
}

export function parsePrivateEcP256Jwk(
  value: string,
  label = "HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK",
): Record<string, string> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(
      `${label} in apps/cloudflare/.dev.vars must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} in apps/cloudflare/.dev.vars must be a JSON object.`);
  }

  const record = Object.fromEntries(Object.entries(parsed));
  if (
    record.kty !== "EC"
    || record.crv !== "P-256"
    || typeof record.x !== "string"
    || typeof record.y !== "string"
    || typeof record.d !== "string"
  ) {
    throw new Error(`${label} in apps/cloudflare/.dev.vars must be an EC P-256 private JWK.`);
  }

  return {
    crv: record.crv,
    d: record.d,
    kty: record.kty,
    x: record.x,
    y: record.y,
  };
}
