import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";

import { parseCallbackVerificationKey, parsePrivateCallbackSigningJwk } from "../src/auth.ts";

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const privateJwk = pair.privateKey.export({ format: "jwk" });
const publicJwk = pair.publicKey.export({ format: "jwk" });

it.each(["x", "y", "d"])("requires a canonical 32-byte base64url P-256 %s field", (field) => {
  const canonical = Buffer.alloc(32).toString("base64url");
  for (const value of [
    Buffer.alloc(31).toString("base64url"), Buffer.alloc(33).toString("base64url"),
    canonical + "=", canonical.slice(0, -1) + "B",
  ]) {
    expect(() => parsePrivateCallbackSigningJwk(JSON.stringify({ ...privateJwk, [field]: value }))).toThrow();
    if (field !== "d") {
      expect(() => parseCallbackVerificationKey({ ...publicJwk, [field]: value }, "key")).toThrow();
    }
  }
});

it("accepts absent or explicit ES256 and rejects conflicting P-256 algorithms", () => {
  for (const metadata of [{}, { alg: "ES256" }]) {
    expect(parsePrivateCallbackSigningJwk(JSON.stringify({ ...privateJwk, ...metadata }))).toEqual(privateJwk);
    expect(parseCallbackVerificationKey({ ...publicJwk, ...metadata }, "key").alg).toBe("ES256");
  }
  for (const alg of ["ML-DSA-65", null, ""]) {
    expect(() => parsePrivateCallbackSigningJwk(JSON.stringify({ ...privateJwk, alg }))).toThrow("ES256");
    expect(() => parseCallbackVerificationKey({ ...publicJwk, alg }, "key")).toThrow("ES256");
  }
});
