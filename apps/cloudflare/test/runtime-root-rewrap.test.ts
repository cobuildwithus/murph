import * as roots from "@murphai/runtime-state";
import { beforeAll, expect, it, vi } from "vitest";
import {
  hostedCryptoSha256, parseRuntimeRootRewrapResponse, verifyRuntimeRootRewrapReceipt,
} from "@murphai/cloudflare-hosted-control/runtime-root-rewrap";
import { generateKeyPairSync } from "node:crypto";
import { handleRuntimeRootRewrap } from "../src/worker/route-handlers/runtime-root-rewrap.ts";
import { runtimeRewrapFixture } from "./helpers/runtime-root-rewrap.ts";

let fixture: Awaited<ReturnType<typeof runtimeRewrapFixture>>;
beforeAll(async () => { fixture = await runtimeRewrapFixture(); });
function submit(body: unknown, env = fixture.environment) {
  return handleRuntimeRootRewrap(new Request("https://worker.invalid", {
    method: "POST", body: JSON.stringify(body),
  }), env);
}

it.each([
  { operation: "other" }, { domain: "device" }, { expectedStatus: "active" }, { generation: 0 },
  { generation: Number.MAX_SAFE_INTEGER + 1 }, { generation: 3 }, { extra: true },
  { expiresAt: new Date(0).toISOString() }, { expiresAt: "tomorrow" }, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
  { env: "other" }, { nonce: "short" }, { userId: "other" }, { rootKeyId: "other" }, { targetRecipientKeyId: "other" },
  { sourceRecipientKeyId: "other" }, { sourceEnvelopeSha256: "0".repeat(64) }, { targetPublicKeySha256: "0".repeat(64) },
])("rejects an invalid capability %j", async changes => {
  expect((await submit({ envelope: fixture.envelope, capability: { ...fixture.capability, ...changes } })).status).toBe(400);
});

it("rejects unknown request fields", async () => {
  expect((await submit({ envelope: fixture.envelope, capability: fixture.capability, status: "decrypt_only" })).status).toBe(400);
});

it.each(["wrong domain", "classical authority", "invalid signature", "optional recovery wrap", "foreign context"])(
  "rejects a digest-matched envelope with %s", async kind => {
    const { body, wrap, signBody } = fixture;
    let envelope = fixture.envelope;
    if (kind === "classical authority") envelope = { ...envelope, authoritySignature: { ...envelope.authoritySignature, alg: "GCP-KMS-EC-P256-SHA256" } };
    if (kind === "invalid signature") envelope = { ...envelope, generation: 7 };
    if (kind === "wrong domain") envelope = await signBody({ ...body, domain: "ingress" });
    if (kind === "optional recovery wrap") envelope = await signBody({ ...body, wraps: [wrap, { ...wrap, recipient: "recovery-offline" }] });
    if (kind === "foreign context") envelope = await signBody({ ...body, wraps: [{ ...wrap, encryptionContext: { ...wrap.encryptionContext, env: "other" } }] });
    const capability = { ...fixture.capability, generation: envelope.generation, sourceEnvelopeSha256: hostedCryptoSha256(envelope) };
    expect((await submit({ capability, envelope })).status).toBe(400);
  },
);

it.each(["active source", "disabled source", "classical target", "classical callback", "untrusted authority", "missing authority version"])(
  "rejects %s", async kind => {
    const env = structuredClone(fixture.environment);
    const keys = env.hostedCrypto;
    const capability = { ...fixture.capability };
    if (kind === "active source") {
      keys.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID = capability.targetRecipientKeyId = "source";
      keys.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON = "{}";
    }
    if (kind === "disabled source") keys.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON =
      keys.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_KEYRING_JSON.replace("decrypt_only", "disabled");
    if (kind === "active source" || kind === "classical target") keys.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PRIVATE_JWK = JSON.stringify(fixture.source.privateKeyJwk);
    if (kind === "missing authority version") keys.HOSTED_CRYPTO_AUTHORITY_SIGN_KEY_VERSION = "";
    if (kind === "untrusted authority") keys.HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON_2 = "{}";
    if (kind === "classical callback") env.webCallbackSigning.privateKeyJwkJson = JSON.stringify(
      generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }),
    );
    expect((await submit({ capability, envelope: fixture.envelope }, env)).status).toBe(400);
  },
);

it.each([false, true])("clears both root buffers after the active-key self-check (mismatch=%s)", async mismatch => {
  const unwrap = roots.unwrapHostedDomainRootKeyForRecipient;
  const buffers: Uint8Array[] = [];
  const spy = vi.spyOn(roots, "unwrapHostedDomainRootKeyForRecipient").mockImplementation(async input => {
    const key = await unwrap(input);
    if (mismatch && input.wrap.kind === "ml-kem-768-hkdf-sha256-aes-256-gcm") key[0] ^= 1;
    buffers.push(key);
    return key;
  });
  try {
    const response = await submit({ capability: fixture.capability, envelope: fixture.envelope });
    expect(response.status).toBe(mismatch ? 400 : 200);
    expect(buffers).toEqual([new Uint8Array(32), new Uint8Array(32)]);
    if (mismatch) expect(await response.json()).not.toHaveProperty("receipt");
  } finally {
    spy.mockRestore();
  }
});

it("binds expiresAt into the signed receipt and rejects expired capabilities on verification", async () => {
  const response = await submit({ capability: fixture.capability, envelope: fixture.envelope });
  expect(response.status).toBe(200);
  const parsed = parseRuntimeRootRewrapResponse(await response.json());
  const keyring = new Map([["worker", fixture.callbackPublic]]);
  await expect(verifyRuntimeRootRewrapReceipt(fixture.capability, parsed, keyring)).resolves.toBeDefined();
  await expect(verifyRuntimeRootRewrapReceipt({
    ...fixture.capability,
    expiresAt: new Date(Date.parse(fixture.capability.expiresAt) + 1_000).toISOString(),
  }, parsed, keyring)).rejects.toThrow("Invalid runtime rewrap receipt.");
  await expect(verifyRuntimeRootRewrapReceipt({
    ...fixture.capability,
    expiresAt: new Date(Date.now() - 1_000).toISOString(),
  }, parsed, keyring)).rejects.toThrow("Runtime rewrap capability expired.");
});
