import assert from "node:assert/strict";

import { expect, test, vi } from "vitest";

import {
  generateHostedUserRecipientMlKem768KeyPair,
  nativeMlKemSubtle,
  parseHostedBrowserSessionPrivateKeyJwk,
  parseHostedBrowserSessionPublicKeyJwk,
} from "../src/hosted-browser-session-jwk.ts";

import {
  generateHostedUserRecipientKeyPair,
} from "../src/hosted-ecdh-jwk.ts";
import {
  HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA,
  HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2,
  HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND,
  parseHostedBrowserSessionKeyEnvelope,
  unwrapHostedBrowserSessionKey,
  wrapHostedBrowserSessionKey,
} from "../src/hosted-browser-session-keys.ts";

test("hosted browser session keys wrap, parse, and unwrap for the browser-session recipient", async () => {
  const recipient = await generateHostedUserRecipientKeyPair();
  const keyBytes = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const envelope = await wrapHostedBrowserSessionKey({
    keyBytes,
    keyId: "browser-session:v1",
    publicKeyJwk: recipient.publicKeyJwk,
    purpose: "browser-vault-replica",
    userId: "user-123",
  });

  const parsed = parseHostedBrowserSessionKeyEnvelope(envelope);

  assert.equal(parsed.schema, HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA);
  assert.equal(parsed.purpose, "browser-vault-replica");
  assert.equal(parsed.recipients[0]?.kind, HOSTED_BROWSER_SESSION_KEY_RECIPIENT_KIND);
  assert.equal(parsed.recipients[0]?.keyId, "browser-session:v1");
  assert.deepEqual(
    await unwrapHostedBrowserSessionKey({
      envelope: parsed,
      recipientPrivateKeyJwk: recipient.privateKeyJwk,
    }),
    keyBytes,
  );
});

test("hosted browser session key helpers reject malformed envelopes, missing recipients, and tampered payloads", async () => {
  const recipient = await generateHostedUserRecipientKeyPair();
  const otherRecipient = await generateHostedUserRecipientKeyPair();
  const keyBytes = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
  const envelope = await wrapHostedBrowserSessionKey({
    keyBytes,
    keyId: "browser-session:v2",
    publicKeyJwk: recipient.publicKeyJwk,
    purpose: "browser-vault-replica",
    userId: "user-456",
  });

  await expect(
    wrapHostedBrowserSessionKey({
      keyBytes: new Uint8Array(31),
      keyId: "browser-session:v2",
      publicKeyJwk: recipient.publicKeyJwk,
      purpose: "browser-vault-replica",
      userId: "user-456",
    }),
  ).rejects.toThrow(/Hosted browser session key must be 32 bytes\./u);

  expect(() =>
    parseHostedBrowserSessionKeyEnvelope({
      ...envelope,
      schema: "wrong",
    }),
  ).toThrow(/schema is unsupported/u);
  expect(() =>
    parseHostedBrowserSessionKeyEnvelope({
      ...envelope,
      purpose: "other-purpose",
    }),
  ).toThrow(/Hosted browser session key envelope\.purpose must be browser-vault-replica\./u);
  expect(() =>
    parseHostedBrowserSessionKeyEnvelope({
      ...envelope,
      recipients: "not-an-array",
    }),
  ).toThrow(/Hosted browser session key envelope\.recipients must be an array\./u);
  expect(() =>
    parseHostedBrowserSessionKeyEnvelope({
      ...envelope,
      recipients: [{ ...envelope.recipients[0], kind: "other" }],
    }),
  ).toThrow(/Hosted browser session key envelope\.recipients\[0\]\.kind must be browser-session\./u);

  await expect(
    unwrapHostedBrowserSessionKey({
      envelope: {
        ...envelope,
        recipients: [],
      },
      recipientPrivateKeyJwk: recipient.privateKeyJwk,
    }),
  ).rejects.toThrow(/Hosted browser session key envelope is missing a browser-session recipient\./u);

  assert.equal(envelope.schema, HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA);
  const tamperedCiphertext = Buffer.from(envelope.recipients[0].ciphertext, "base64");
  tamperedCiphertext[0] ^= 1;

  await expect(
    unwrapHostedBrowserSessionKey({
      envelope: {
        ...envelope,
        recipients: [{
          ...envelope.recipients[0],
          ciphertext: tamperedCiphertext.toString("base64"),
        }],
      },
      recipientPrivateKeyJwk: recipient.privateKeyJwk,
    }),
  ).rejects.toThrow();

  await expect(
    unwrapHostedBrowserSessionKey({
      envelope,
      recipientPrivateKeyJwk: otherRecipient.privateKeyJwk,
    }),
  ).rejects.toThrow();
});

test("ML-KEM-768 authenticates the session context and encapsulation", async () => {
  const { publicKeyJwk, privateKeyJwk } = await generateHostedUserRecipientMlKem768KeyPair();
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const envelope = await wrapHostedBrowserSessionKey({
    keyBytes, keyId: "replica-fixture", publicKeyJwk, purpose: "browser-vault-replica", userId: "member-fixture",
  });
  assert.equal(envelope.schema, HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2);
  const [recipient] = envelope.recipients;
  const encapsulation = Buffer.from(recipient.kemCiphertext, "base64");
  expect(encapsulation.length).toBe(1088);
  const unwrap = (wire: unknown) => unwrapHostedBrowserSessionKey({
    envelope: parseHostedBrowserSessionKeyEnvelope(wire), recipientPrivateKeyJwk: privateKeyJwk,
  });
  expect(await unwrap(JSON.parse(JSON.stringify(envelope)))).toEqual(keyBytes);
  encapsulation[0] ^= 1;
  for (const changed of [
    { userId: "other-member" }, { createdAt: "2026-10-01T09:03:00.000Z" },
    { keyId: "other-key", recipients: [{ ...recipient, keyId: "other-key" }] },
    { recipients: [{ ...recipient, kemCiphertext: encapsulation.toString("base64") }] },
    { recipients: [{ ...recipient, iv: Buffer.alloc(12).toString("base64") }] },
  ]) {
    await expect(unwrap({ ...envelope, ...changed })).rejects.toThrow();
  }
  expect(() => parseHostedBrowserSessionKeyEnvelope({
    ...envelope, recipients: [{ ...recipient, kemCiphertext: "AQ==" }],
  })).toThrow(/1088 bytes/);
});

test("session schemas, recipient kinds and public/private JWK algorithms must agree", async () => {
  const kem = await generateHostedUserRecipientMlKem768KeyPair();
  const ec = await generateHostedUserRecipientKeyPair();
  const input = { keyBytes: new Uint8Array(32), keyId: "test-key", userId: "test-member", purpose: "browser-vault-replica" as const };
  const v1 = await wrapHostedBrowserSessionKey({ ...input, publicKeyJwk: ec.publicKeyJwk });
  const v2 = await wrapHostedBrowserSessionKey({ ...input, publicKeyJwk: kem.publicKeyJwk });
  for (const [envelope, wrongKey, schema] of [
    [v1, kem.privateKeyJwk, v2.schema], [v2, ec.privateKeyJwk, v1.schema],
  ] as const) {
    await expect(unwrapHostedBrowserSessionKey({ envelope, recipientPrivateKeyJwk: wrongKey })).rejects.toThrow(/algorithm/);
    expect(() => parseHostedBrowserSessionKeyEnvelope({ ...envelope, schema })).toThrow();
  }
  for (const jwk of [ec.privateKeyJwk, kem.privateKeyJwk]) {
    await expect(wrapHostedBrowserSessionKey({ ...input, publicKeyJwk: jwk })).rejects.toThrow();
  }
  for (const jwk of [
    { ...ec.publicKeyJwk, alg: "ML-KEM-768" }, { ...kem.publicKeyJwk, alg: "ECDH-ES" },
    { ...kem.publicKeyJwk, d: "fixture" }, { ...ec.publicKeyJwk, priv: "fixture" },
    { ...kem.publicKeyJwk, pub: "AA" },
    { ...ec.publicKeyJwk, key_ops: ["encapsulateBits"] },
    { ...kem.publicKeyJwk, key_ops: ["encapsulateBits", "deriveBits"] },
  ]) expect(() => parseHostedBrowserSessionPublicKeyJwk(jwk)).toThrow();
});

test("ML-KEM-768 JWKs accept encryption use and reject conflicting use", async () => {
  const { publicKeyJwk, privateKeyJwk } = await generateHostedUserRecipientMlKem768KeyPair();
  for (const [jwk, parse] of [
    [publicKeyJwk, parseHostedBrowserSessionPublicKeyJwk],
    [privateKeyJwk, parseHostedBrowserSessionPrivateKeyJwk],
  ] as const) {
    expect(parse({ ...jwk, use: "enc" })).toEqual(jwk);
    expect(() => parse({ ...jwk, use: "sig" })).toThrow(/use must be enc/);
  }
});

test("ML-KEM shared buffers are cleared on success and on authentication or encryption failure", async () => {
  const keys = await generateHostedUserRecipientMlKem768KeyPair();
  const encapsulate = vi.spyOn(nativeMlKemSubtle(), "encapsulateBits");
  const decapsulate = vi.spyOn(nativeMlKemSubtle(), "decapsulateBits");
  const input = {
    keyBytes: crypto.getRandomValues(new Uint8Array(32)), keyId: "fixture-key", publicKeyJwk: keys.publicKeyJwk,
    purpose: "browser-vault-replica" as const, userId: "fixture-member",
  };
  try {
    const envelope = await wrapHostedBrowserSessionKey(input);
    await unwrapHostedBrowserSessionKey({ envelope, recipientPrivateKeyJwk: keys.privateKeyJwk });
    await expect(unwrapHostedBrowserSessionKey({
      envelope: { ...envelope, userId: "another-member" }, recipientPrivateKeyJwk: keys.privateKeyJwk,
    })).rejects.toThrow();
    vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new Error("Fixture encryption failure"));
    await expect(wrapHostedBrowserSessionKey(input)).rejects.toThrow("Fixture encryption failure");
    expect(encapsulate).toHaveBeenCalledTimes(2);
    expect(decapsulate).toHaveBeenCalledTimes(2);
    for (const result of encapsulate.mock.results) {
      expect(new Uint8Array((await result.value).sharedKey)).toEqual(new Uint8Array(32));
    }
    for (const result of decapsulate.mock.results) {
      expect(new Uint8Array(await result.value)).toEqual(new Uint8Array(32));
    }
  } finally {
    vi.restoreAllMocks();
  }
});
