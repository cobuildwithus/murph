import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";

import {
  createHostedWebCallbackSignatureHeaders,
  verifyHostedWebCallbackSignatureHeaders,
} from "../src/web-callback-auth.ts";
import { readHostedExecutionEnvironment } from "../src/env.ts";
import { createHostedExecutionTestEnv } from "./hosted-execution-fixtures.ts";
import { checkCallbackRoundTrip } from "./helpers/web-callback-round-trip.ts";

it.each(["ML-DSA-65", "ES256"] as const)("authenticates %s callbacks in Node", checkCallbackRoundTrip);

it("accepts both callback key IDs before and after the Worker signer rotates", async () => {
  const keys = { v1: generateKeyPairSync("ec", { namedCurve: "P-256" }), v2: generateKeyPairSync("ml-dsa-65") };
  const keyring = {
    v1: keys.v1.publicKey.export({ format: "jwk" }),
    v2: keys.v2.publicKey.export({ format: "jwk" }),
  };
  const consume = vi.fn(async () => true);
  for (const currentId of ["v1", "v2"] as const) {
    const environment = readHostedExecutionEnvironment(createHostedExecutionTestEnv({
      HOSTED_WEB_CALLBACK_SIGNING_KEY_ID: currentId,
      HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK: JSON.stringify(keys[currentId].privateKey.export({ format: "jwk" })),
      HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON: JSON.stringify(keyring),
    })).webCallbackSigning;
    for (const signerId of ["v1", "v2"] as const) {
      const headers = await createHostedWebCallbackSignatureHeaders({
        environment: { keyId: signerId, privateKeyJwkJson: JSON.stringify(keys[signerId].privateKey.export({ format: "jwk" })) },
        payload: "",
      });
      const request = new Request("https://callback.invalid", { headers });
      const input = { environment, nonceStore: { consume }, payload: "", request };
      expect(await verifyHostedWebCallbackSignatureHeaders(input)).toBe(true);
      expect(consume).toHaveBeenLastCalledWith(expect.objectContaining({ keyId: signerId }));
    }
  }
  expect(consume).toHaveBeenCalledTimes(4);
});

it("fails closed when the active key ID has different material or a different algorithm", async () => {
  const privateKeyJwkJson = JSON.stringify(generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "jwk" }));
  const environment = { keyId: "v2", privateKeyJwkJson };
  const headers = await createHostedWebCallbackSignatureHeaders({ environment, payload: "" });
  const request = new Request("https://callback.invalid", { headers });
  const consume = vi.fn(async () => true);
  for (const pair of [generateKeyPairSync("ml-dsa-65"), generateKeyPairSync("ec", { namedCurve: "P-256" })]) {
    const publicKeyringJson = JSON.stringify({ v2: pair.publicKey.export({ format: "jwk" }) });
    await expect(verifyHostedWebCallbackSignatureHeaders({
      environment: { ...environment, publicKeyringJson }, nonceStore: { consume }, payload: "", request,
    })).rejects.toThrow("must match");
  }
  expect(consume).not.toHaveBeenCalled();
});

it("rejects an in-flight duplicate that finishes after its consumed nonce expires and is cleaned up", async () => {
  const privateKeyJwkJson = JSON.stringify(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }));
  const environment = { privateKeyJwkJson, keyId: "expiry" };
  let time = Date.UTC(2026, 0, 1);
  const input = { environment, now: () => new Date(time), payload: "", timestampToleranceMs: 100 };
  async function sign() {
    const headers = await createHostedWebCallbackSignatureHeaders({ ...input, timestamp: input.now().toISOString() });
    return new Request("https://callback.invalid", { headers });
  }
  const request = await sign();
  expect(await verifyHostedWebCallbackSignatureHeaders({ ...input, request })).toBe(true);

  time += 100;
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
    time++;
    expect(await verifyHostedWebCallbackSignatureHeaders({ ...input, request: await sign() })).toBe(true);
    return verify(...args);
  });
  try {
    expect(await verifyHostedWebCallbackSignatureHeaders({ ...input, request })).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
});

it("consumes a still-valid nonce using the clock at the end of verification", async () => {
  const privateKeyJwkJson = JSON.stringify(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }));
  const environment = { keyId: "boundary", privateKeyJwkJson };
  const issued = Date.UTC(2026, 0, 1);
  const headers = await createHostedWebCallbackSignatureHeaders({ environment, payload: "", timestamp: new Date(issued).toISOString() });
  const consume = vi.fn(async () => true);
  const now = vi.fn(() => new Date(issued + 100)).mockReturnValueOnce(new Date(issued));
  expect(await verifyHostedWebCallbackSignatureHeaders({
    environment, now, nonceStore: { consume }, payload: "", timestampToleranceMs: 100,
    request: new Request("https://callback.invalid", { headers }),
  })).toBe(true);
  expect(consume).toHaveBeenCalledWith(expect.objectContaining({ now: issued + 100, expiresAt: issued + 100 }));
});

it("rejects malformed ML-DSA-65 private keys before importing them", async () => {
  const jwk = generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "jwk" });
  const importKey = vi.spyOn(crypto.subtle, "importKey");
  try {
    for (const override of [
      { d: "" }, { extra: true }, { alg: "ES256" }, { priv: "AA" }, { pub: "AA" },
      { priv: "A".repeat(42) + "B" }, { pub: "A".repeat(2602) + "B" },
    ]) {
      await expect(createHostedWebCallbackSignatureHeaders({
        environment: { keyId: "current", privateKeyJwkJson: JSON.stringify({ ...jwk, ...override }) },
        payload: "",
      })).rejects.toThrow("HOSTED_WEB_CALLBACK_SIGNING_PRIVATE_JWK");
    }
    expect(importKey).not.toHaveBeenCalled();
  } finally {
    importKey.mockRestore();
  }
});

it("retries private and public imports after transient failures", async () => {
  const jwk = generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "jwk" });
  const input = { environment: { keyId: "retry", privateKeyJwkJson: JSON.stringify(jwk) }, payload: "" };
  const importKey = vi.spyOn(crypto.subtle, "importKey");
  try {
    importKey.mockRejectedValueOnce(new Error("temporarily unavailable"));
    await expect(createHostedWebCallbackSignatureHeaders(input)).rejects.toThrow("temporarily unavailable");
    const headers = await createHostedWebCallbackSignatureHeaders(input);
    const request = new Request("https://callback.invalid", { headers });
    importKey.mockRejectedValueOnce(new Error("temporarily unavailable"));
    await expect(verifyHostedWebCallbackSignatureHeaders({ ...input, request })).rejects.toThrow("temporarily unavailable");
    expect(await verifyHostedWebCallbackSignatureHeaders({ ...input, request })).toBe(true);
  } finally {
    importKey.mockRestore();
  }
});
