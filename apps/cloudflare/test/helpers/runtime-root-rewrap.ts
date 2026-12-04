import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import {
  hostedCryptoSha256, parseRuntimeRootRewrapResponse, verifyRuntimeRootRewrapReceipt,
  type RuntimeRootRewrapCapability,
} from "@murphai/cloudflare-hosted-control/runtime-root-rewrap";
import { parseCallbackVerificationKey } from "@murphai/hosted-execution/auth";
import {
  attachHostedDomainRootEnvelopeSignature, buildHostedDomainRootEnvelopeSigningPayload, buildHostedDomainRootWrapContext,
  generateHostedDomainRootKey, generateHostedUserRecipientKeyPair, hostedRecipientPublicMaterial, parseHostedRecipientPrivateJwk,
  HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA, unwrapHostedDomainRootKeyForRecipient, wrapHostedDomainRootKeyForRecipient,
  type HostedDomainRootKeyEnvelopeBodyV1,
} from "@murphai/runtime-state";

export async function runtimeRewrapFixture() {
  const subtle = crypto.subtle as webcrypto.SubtleCrypto;
  const authority = await subtle.generateKey("ML-DSA-65", true, ["sign", "verify"]);
  const callback = await subtle.generateKey("ML-DSA-65", true, ["sign", "verify"]);
  assert.ok("publicKey" in authority && "publicKey" in callback);
  const signingKey = authority.privateKey;
  const source = await generateHostedUserRecipientKeyPair();
  const kem = await subtle.generateKey("ML-KEM-768", true, ["encapsulateBits", "decapsulateBits"]);
  assert.ok("privateKey" in kem);
  const target = { privateKeyJwk: parseHostedRecipientPrivateJwk(await subtle.exportKey("jwk", kem.privateKey)) };
  const pem = async (key: webcrypto.CryptoKey) =>
    `-----BEGIN PUBLIC KEY-----\n${Buffer.from(await subtle.exportKey("spki", key)).toString("base64")}\n-----END PUBLIC KEY-----`;
  const recipient = "cloudflare-automation-secret";
  const identity = { domain: "runtime", env: "test", userId: "fixture-member", rootKeyId: "fixture-root" } as const;
  const rootKey = generateHostedDomainRootKey();
  const wrap = await wrapHostedDomainRootKeyForRecipient({
    encryptionContext: buildHostedDomainRootWrapContext({ ...identity, recipient }), rootKey,
    recipient, recipientKeyId: "source", recipientPublicJwk: source.publicKeyJwk,
  });
  const now = new Date().toISOString();
  const body: HostedDomainRootKeyEnvelopeBodyV1 = {
    createdAt: now, updatedAt: now, generation: 2, domain: identity.domain, userId: identity.userId,
    rootKeyId: identity.rootKeyId, schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA, wraps: [wrap],
  };
  async function signBody(body: HostedDomainRootKeyEnvelopeBodyV1) {
    const signature = await subtle.sign("ML-DSA-65", signingKey, Uint8Array.from(buildHostedDomainRootEnvelopeSigningPayload(body)));
    return attachHostedDomainRootEnvelopeSignature({
      alg: "GCP-KMS-ML-DSA-65", body, keyVersionName: "standby-authority", signature: Buffer.from(signature).toString("base64"),
    });
  }
  const envelope = await signBody(body);
  const capability: RuntimeRootRewrapCapability = {
    ...identity, generation: body.generation, operation: "rewrap-decrypt-only-runtime-root", expectedStatus: "decrypt_only",
    sourceEnvelopeSha256: hostedCryptoSha256(envelope), sourceRecipientKeyId: "source", targetRecipientKeyId: "target",
    targetPublicKeySha256: hostedCryptoSha256(hostedRecipientPublicMaterial(target.privateKeyJwk)),
    nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const callbackPublic = parseCallbackVerificationKey(JSON.parse(JSON.stringify(await subtle.exportKey("jwk", callback.publicKey))), "test callback");
  const environment = {
    hostedCrypto: {
      HOSTED_CRYPTO_ENV: identity.env,
      HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION: "current-authority",
      HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM: await pem(callback.publicKey),
      HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2: JSON.stringify({
        "standby-authority": { status: "verify_only", publicKeyPem: await pem(authority.publicKey) },
      }),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID: "target",
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK: JSON.stringify(target.privateKeyJwk),
      HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON: JSON.stringify({
        source: { status: "decrypt_only", recipient, privateJwk: source.privateKeyJwk },
      }),
    },
    webCallbackSigning: { keyId: "worker", privateKeyJwkJson: JSON.stringify(await subtle.exportKey("jwk", callback.privateKey)) },
  };
  return { capability, envelope, environment, wrap, body, signBody, rootKey, source, target, callbackPublic };
}

export async function assertRuntimeRewrapRoundTrip(fixture: Awaited<ReturnType<typeof runtimeRewrapFixture>>, response: Response) {
  assert.equal(response.status, 200);
  const result = parseRuntimeRootRewrapResponse(await response.json());
  const wrap = await verifyRuntimeRootRewrapReceipt(fixture.capability, result, new Map([["worker", fixture.callbackPublic]]));
  const recovered = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: fixture.target.privateKeyJwk, wrap });
  assert.deepEqual(recovered, fixture.rootKey);
}
