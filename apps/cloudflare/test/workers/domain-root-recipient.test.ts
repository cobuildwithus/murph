import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import type { webcrypto } from "node:crypto";
import { it } from "vitest";
import {
  attachHostedDomainRootEnvelopeSignature, buildHostedDomainRootEnvelopeSigningPayload,
  buildHostedDomainRootWrapContext, generateHostedDomainRootKey, wrapHostedDomainRootKeyForRecipient,
  type HostedDomainRootKeyEnvelopeBodyV1,
} from "@murphai/runtime-state";
import { unwrapHostedWorkerRuntimeRoot } from "../../src/hosted-crypto/runtime-crypto-context.ts";

it("opens signed active and standby ML-KEM automation envelopes in workerd", async () => {
  const subtle = crypto.subtle as webcrypto.SubtleCrypto;
  const kem = await subtle.generateKey("ML-KEM-768", true, ["encapsulateBits", "decapsulateBits"]);
  assert.ok("privateKey" in kem);
  const standby = await subtle.generateKey("ML-KEM-768", true, ["encapsulateBits", "decapsulateBits"]);
  assert.ok("privateKey" in standby);
  const authority = await subtle.generateKey("ML-DSA-65", true, ["sign", "verify"]);
  assert.ok("privateKey" in authority);
  const spki = Buffer.from(await subtle.exportKey("spki", authority.publicKey)).toString("base64");
  const recipient = "cloudflare-automation-secret";
  const env = {
    HOSTED_CRYPTO_ENV: "test",
    HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION: "authority",
    HOSTED_CRYPTO_AUTHORITY_SIGN_PUBLIC_KEY_PEM: `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----`,
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID: "active",
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK: JSON.stringify(await subtle.exportKey("jwk", kem.privateKey)),
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON: JSON.stringify({
      standby: { recipient, status: "decrypt_only", privateJwk: await subtle.exportKey("jwk", standby.privateKey) },
    }),
  };
  for (const [id, pair] of [["active", kem], ["standby", standby]] as const) {
    const rootKey = generateHostedDomainRootKey();
    const binding = { domain: "runtime", rootKeyId: `root-${id}`, userId: "worker-test" } as const;
    const publicJwk = await subtle.exportKey("jwk", pair.publicKey);
    const wrap = await wrapHostedDomainRootKeyForRecipient({
      encryptionContext: buildHostedDomainRootWrapContext({ ...binding, recipient, env: "test" }),
      recipient, recipientKeyId: id, recipientPublicJwk: publicJwk, rootKey,
    });
    assert.equal(wrap.kind, "ml-kem-768-hkdf-sha256-aes-256-gcm");
    const now = new Date().toISOString();
    const body: HostedDomainRootKeyEnvelopeBodyV1 = {
      ...binding, createdAt: now, updatedAt: now, schema: "murph.hosted-domain-root-key-envelope.v1",
      generation: id === "active" ? 2 : 1, wraps: [wrap],
    };
    const signature = await subtle.sign("ML-DSA-65", authority.privateKey, Uint8Array.from(buildHostedDomainRootEnvelopeSigningPayload(body)));
    const envelope = attachHostedDomainRootEnvelopeSignature({
      alg: "GCP-KMS-ML-DSA-65", body, keyVersionName: "authority", signature: Buffer.from(signature).toString("base64"),
    });
    const opened = await unwrapHostedWorkerRuntimeRoot({
      context: { envelopes: { runtime: envelope }, schema: "murph.hosted-runtime-crypto-context.v1", userId: binding.userId },
      domain: "runtime", env,
    });
    assert.deepEqual(opened.rootKey, rootKey);
  }
});
