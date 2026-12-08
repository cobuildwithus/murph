import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { it } from "vitest";
import {
  attachHostedDomainRootEnvelopeSignature, buildHostedDomainRootEnvelopeSigningPayload,
  buildHostedDomainRootWrapContext, parseHostedDomainRootKeyEnvelope,
  serializeAdditionalAuthenticatedData, verifyHostedDomainRootEnvelopeSignatureWithPublicKey,
  type HostedDomainRootKeyEnvelopeBodyV1,
} from "@murphai/runtime-state";

it("verifies an ML-DSA-65 domain-root envelope with native workerd WebCrypto", async () => {
  const keys = await crypto.subtle.generateKey("ML-DSA-65", true, ["sign", "verify"]);
  if (!("privateKey" in keys)) throw new Error("Expected an authority key pair");
  const { privateKey, publicKey } = keys;
  const pem = Buffer.from(await crypto.subtle.exportKey("spki", publicKey)).toString("base64");
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${pem}\n-----END PUBLIC KEY-----`;
  const binding = { userId: "synthetic-worker", rootKeyId: "test-root", domain: "control" } as const;
  const context = buildHostedDomainRootWrapContext({ ...binding, env: "test", recipient: "web-control-kms" });
  const now = new Date().toISOString();
  const body: HostedDomainRootKeyEnvelopeBodyV1 = {
    ...binding, schema: "murph.hosted-domain-root-key-envelope.v1", generation: 1, createdAt: now, updatedAt: now,
    wraps: [{
      kind: "gcp-kms", recipient: "web-control-kms", kmsKeyName: "wrap", ciphertextBlob: "AQID",
      encryptionContext: context, additionalAuthenticatedData: serializeAdditionalAuthenticatedData(context),
    }],
  };
  const signature = await crypto.subtle.sign("ML-DSA-65", privateKey, Uint8Array.from(buildHostedDomainRootEnvelopeSigningPayload(body)));
  const envelope = parseHostedDomainRootKeyEnvelope(attachHostedDomainRootEnvelopeSignature({
    alg: "GCP-KMS-ML-DSA-65", body, keyVersionName: "worker-authority", signature: Buffer.from(signature).toString("base64"),
  }));
  assert.equal(await verifyHostedDomainRootEnvelopeSignatureWithPublicKey({ envelope, publicKeyPem }), true);
  assert.equal(await verifyHostedDomainRootEnvelopeSignatureWithPublicKey({
    envelope: { ...envelope, generation: 2 }, publicKeyPem,
  }), false);
});
