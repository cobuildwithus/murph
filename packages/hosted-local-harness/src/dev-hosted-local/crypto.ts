import { hostedRecipientPublicMaterial, parseHostedRecipientPrivateJwk } from "@murphai/runtime-state";
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";

export { parsePrivateCallbackSigningJwk, toPublicCallbackSigningJwk } from "@murphai/hosted-execution/auth";

export interface JwkPairJson {
  privateJwkJson: string;
  publicJwkJson: string;
}

export interface LocalAuthoritySigningKey {
  privateKeyPem: string;
  publicKeyPem: string;
}

export function createMlDsa65JwkPairJson(): JwkPairJson {
  const pair = generateKeyPairSync("ml-dsa-65", {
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
  const privateKey = createPrivateKey({ format: "raw-seed", asymmetricKeyType: "ml-kem-768", key: Buffer.from(key.priv, "base64url") });
  if (createPublicKey(privateKey).export({ format: "raw-public" }).toString("base64url") !== key.pub) {
    throw new Error("Hosted automation public key does not match its private seed.");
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
