import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";

import { parseCallbackVerificationKey, parsePrivateCallbackSigningJwk, readCallbackVerificationKeyring } from "../src/auth.ts";

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const privateJwk = pair.privateKey.export({ format: "jwk" });
const publicJwk = pair.publicKey.export({ format: "jwk" });

it("rejects P-256 callback keys with or without algorithm metadata", () => {
  for (const metadata of [{}, { alg: "ES256" }, { alg: "ML-DSA-65" }]) {
    expect(() => parsePrivateCallbackSigningJwk(JSON.stringify({ ...privateJwk, ...metadata }))).toThrow(/ML-DSA-65/);
    expect(() => parseCallbackVerificationKey({ ...publicJwk, ...metadata }, "key")).toThrow(/ML-DSA-65/);
  }
});

it("requires the ML-DSA-65 algorithm on AKP callback keys", () => {
  const pair = generateKeyPairSync("ml-dsa-65");
  const privateKey = pair.privateKey.export({ format: "jwk" });
  const publicKey = pair.publicKey.export({ format: "jwk" });
  expect(parsePrivateCallbackSigningJwk(JSON.stringify(privateKey)).alg).toBe("ML-DSA-65");
  expect(parseCallbackVerificationKey(publicKey, "key").alg).toBe("ML-DSA-65");
  for (const alg of [undefined, "ES256", "ML-DSA-44"]) {
    expect(() => parsePrivateCallbackSigningJwk(JSON.stringify({ ...privateKey, alg }))).toThrow();
    expect(() => parseCallbackVerificationKey({ ...publicKey, alg }, "key")).toThrow();
  }
});

it("rejects duplicate callback public key material aliased under distinct key IDs", () => {
  const mldsaPublicJwk = generateKeyPairSync("ml-dsa-65").publicKey.export({ format: "jwk" });
  const active = parseCallbackVerificationKey(mldsaPublicJwk, "active");
  expect(readCallbackVerificationKeyring("v1", active, JSON.stringify({ v1: mldsaPublicJwk })).size).toBe(1);
  expect(() => readCallbackVerificationKeyring("v1", active, JSON.stringify({ v2: mldsaPublicJwk }))).toThrow("reuses the same public key");
});
