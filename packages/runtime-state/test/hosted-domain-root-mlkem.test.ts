import assert from "node:assert/strict";
import { createDecipheriv, createHmac, createPrivateKey, decapsulate, generateKeyPairSync } from "node:crypto";
import { expect, test } from "vitest";

import {
  assertHostedCryptoCompleteStandbyKeyringJsons,
  buildHostedDomainRootWrapContext,
  createHostedRecipientPrivateKeyring,
  createHostedRecipientPublicKeyring,
  generateHostedDomainRootKey,
  parseHostedRecipientPrivateJwk,
  parseHostedRecipientPublicJwk,
  parseHostedRecipientWrappedDomainRootKey,
  unwrapHostedDomainRootKeyForRecipient,
  wrapHostedDomainRootKeyForRecipient,
} from "../src/index.ts";

function kemKeys() {
  const pair = generateKeyPairSync("ml-kem-768");
  return {
    publicJwk: pair.publicKey.export({ format: "jwk" }),
    privateJwk: pair.privateKey.export({ format: "jwk" }),
  };
}

test("AKP recipients require the exact algorithm, canonical public bytes and a 64-byte private seed", () => {
  const keys = kemKeys();
  const pub = parseHostedRecipientPublicJwk(keys.publicJwk);
  const priv = parseHostedRecipientPrivateJwk(keys.privateJwk);
  assert.ok(pub.kty === "AKP" && priv.kty === "AKP");
  for (const invalid of [
    priv, { ...pub, priv: "" }, { ...pub, d: "" }, { ...pub, alg: "ML-KEM-512" },
    { ...pub, pub: pub.pub.slice(1) }, { ...pub, pub: pub.pub + "=" },
    { ...pub, pub: pub.pub.slice(0, -1) + "B" },
  ]) expect(() => parseHostedRecipientPublicJwk(invalid)).toThrow();
  for (const invalid of [
    pub, { ...priv, d: "" }, { ...priv, priv: priv.priv.slice(0, -1) },
    { ...priv, priv: priv.priv.slice(0, -1) + "B" }, { ...priv, pub: "" },
  ]) expect(() => parseHostedRecipientPrivateJwk(invalid)).toThrow();
});

test.each(["ML-KEM-768", "P-256"])("checks %s algorithm and encryption use on active and standby keys", algorithm => {
  const pair = algorithm === "P-256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ml-kem-768");
  const publicJwk = pair.publicKey.export({ format: "jwk" });
  const privateJwk = pair.privateKey.export({ format: "jwk" });
  const recipient = "cloudflare-automation-secret";
  const active = { activeRecipient: recipient, activeRecipientKeyId: "current" } as const;
  const current = kemKeys();
  for (const use of [undefined, "enc", "sig"]) {
    const publicInput = { ...publicJwk, use };
    const privateInput = { ...privateJwk, use };
    const publicRing = JSON.stringify({ next: { publicJwk: publicInput, recipient, status: "disabled" } });
    const privateRing = JSON.stringify({ next: { privateJwk: privateInput, recipient, status: "decrypt_only" } });
    for (const parse of [
      () => createHostedRecipientPublicKeyring({ ...active, activePublicJwk: publicInput }),
      () => createHostedRecipientPrivateKeyring({ ...active, activePrivateJwk: privateInput }),
      () => createHostedRecipientPublicKeyring({ ...active, activePublicJwk: current.publicJwk, keyringJson: publicRing }),
      () => createHostedRecipientPrivateKeyring({ ...active, activePrivateJwk: current.privateJwk, keyringJson: privateRing }),
    ]) {
      if (algorithm === "P-256") expect(parse).toThrow();
      else if (use === "sig") expect(parse).toThrow(/use/);
      else expect(parse).not.toThrow();
    }
  }
});

test("native ML-KEM binds all recipient metadata and rejects mixed algorithms", async () => {
  const { publicJwk, privateJwk } = kemKeys();
  const recipient = "tee-runtime-attested";
  const encryptionContext = buildHostedDomainRootWrapContext({
    domain: "runtime", env: "test", recipient, rootKeyId: "test-root", userId: "synthetic",
  });
  const input = {
    encryptionContext, recipient, recipientKeyId: "tee-v2", rootKey: generateHostedDomainRootKey(), teePolicyId: "policy-v2",
  } as const;
  const wrap = await wrapHostedDomainRootKeyForRecipient({ ...input, recipientPublicJwk: publicJwk });
  assert.ok(wrap.kind === "ml-kem-768-hkdf-sha256-aes-256-gcm");
  expect(Buffer.from(wrap.kemCiphertext, "base64")).toHaveLength(1088);
  const open = (overrides: Partial<typeof wrap>) => unwrapHostedDomainRootKeyForRecipient({ privateJwk, wrap: { ...wrap, ...overrides } });
  await expect(open({})).resolves.toEqual(input.rootKey);
  for (const field of ["kemCiphertext", "iv", "ciphertext"] as const) {
    const bytes = Buffer.from(wrap[field], "base64");
    bytes[0] ^= 1;
    await expect(open({ [field]: bytes.toString("base64") })).rejects.toThrow();
    await expect(open({ [field]: bytes.subarray(1).toString("base64") })).rejects.toThrow();
  }
  for (const change of [
    { recipientKeyId: "tee-v1" }, { teePolicyId: "policy-v1" },
    { recipient: "recovery-offline", teePolicyId: undefined } as const,
    { encryptionContext: { ...encryptionContext, userId: "other" } },
  ]) await expect(open(change)).rejects.toThrow();
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  await expect(wrapHostedDomainRootKeyForRecipient({ ...input, recipientPublicJwk: ec.publicKey.export({ format: "jwk" }) })).rejects.toThrow(/ML-KEM/);
  expect(() => parseHostedRecipientWrappedDomainRootKey({ ...wrap, kind: "p256-ecdh-aesgcm" }, "wrap")).toThrow();
  await expect(unwrapHostedDomainRootKeyForRecipient({ privateJwk: ec.privateKey.export({ format: "jwk" }), wrap })).rejects.toThrow();
});

test("a recipient independently derives the envelope key from its full RFC 5869 transcript", async () => {
  const { publicJwk, privateJwk } = kemKeys();
  const rootKey = generateHostedDomainRootKey();
  const recipient = "recovery-offline";
  const wrap = await wrapHostedDomainRootKeyForRecipient({
    encryptionContext: { userId: "synthetic", domain: "runtime" },
    recipient, recipientKeyId: "offline", recipientPublicJwk: publicJwk, rootKey,
  });
  assert.ok(wrap.kind === "ml-kem-768-hkdf-sha256-aes-256-gcm");
  const secret = decapsulate(createPrivateKey({ key: privateJwk, format: "jwk" }), Buffer.from(wrap.kemCiphertext, "base64"));
  const info = Buffer.from(JSON.stringify({
    encryptionContext: { domain: "runtime", userId: "synthetic" },
    kemCiphertext: wrap.kemCiphertext, recipient, recipientKeyId: "offline",
    schema: "murph.hosted-domain-root-key-envelope.v1", teePolicyId: null,
    wrapAlg: "ML-KEM-768-HKDF-SHA256-AES-256-GCM",
  }));
  const prk = createHmac("sha256", "murph.hosted-domain-root-mlkem768-wrap.v1").update(secret).digest();
  const key = createHmac("sha256", prk).update(info).update(Buffer.of(1)).digest();
  const ciphertext = Buffer.from(wrap.ciphertext, "base64");
  const aes = createDecipheriv("aes-256-gcm", key, Buffer.from(wrap.iv, "base64"));
  aes.setAAD(info);
  aes.setAuthTag(ciphertext.subarray(-16));
  expect(Buffer.concat([aes.update(ciphertext.subarray(0, -16)), aes.final()])).toEqual(Buffer.from(rootKey));
});

test("complete standby preload challenges the ML-KEM seed against the declared public key", async () => {
  const keys = kemKeys();
  const authority = generateKeyPairSync("ml-dsa-65").publicKey.export({ format: "pem", type: "spki" });
  const recipient = "cloudflare-automation-secret";
  const verify = (privateJwk: JsonWebKey) => assertHostedCryptoCompleteStandbyKeyringJsons({
    activeAuthorityKeyVersionName: "a1", activeCloudflareRecipientKeyId: "k1",
    proposedAuthorityKeyVersionName: "a2", proposedCloudflareRecipientKeyId: "k2",
    authorityVerifyKeyringJson: JSON.stringify({ a2: { publicKeyPem: authority, status: "verify_only" } }),
    cloudflarePublicKeyringJson: JSON.stringify({ k2: { recipient, publicJwk: keys.publicJwk, status: "disabled" } }),
    cloudflarePrivateKeyringJson: JSON.stringify({ k2: { recipient, privateJwk, status: "decrypt_only" } }),
  });
  await expect(verify(keys.privateJwk)).resolves.toBeUndefined();
  await expect(verify({ ...kemKeys().privateJwk, ...keys.publicJwk })).rejects.toThrow(/matching recipient keypairs/);
});
