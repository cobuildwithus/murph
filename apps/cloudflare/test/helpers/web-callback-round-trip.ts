import assert from "node:assert/strict";

import {
  HOSTED_EXECUTION_NONCE_HEADER,
  HOSTED_EXECUTION_SIGNATURE_HEADER,
  HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER,
  HOSTED_EXECUTION_TIMESTAMP_HEADER,
} from "@murphai/hosted-execution/contracts";

import {
  createHostedWebCallbackSignatureHeaders,
  verifyHostedWebCallbackSignatureHeaders,
} from "../../src/web-callback-auth.ts";

export async function checkCallbackRoundTrip() {
  const algorithm = "ML-DSA-65";
  const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  if (!("privateKey" in pair)) throw new Error("Expected a signing key pair");
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const environment = { keyId: "active", privateKeyJwkJson: JSON.stringify(jwk) };
  const input = { environment, method: "POST", path: "/callback", payload: "sample", search: "?batch=2" };
  const headers = await createHostedWebCallbackSignatureHeaders(input);
  function verify(overrides: Record<string, string> = {}, payload = input.payload, now = Date.now()) {
    const request = new Request("https://worker.invalid/callback?batch=2", {
      method: input.method,
      headers: { ...headers, ...overrides },
    });
    return verifyHostedWebCallbackSignatureHeaders({ ...input, payload, now: () => new Date(now), request });
  }

  const length = 3309;
  assert.equal(Buffer.from(headers[HOSTED_EXECUTION_SIGNATURE_HEADER], "base64url").byteLength, length);
  assert.equal(await verify({}, "changed"), false);
  assert.equal(await verify({ [HOSTED_EXECUTION_NONCE_HEADER]: crypto.randomUUID() }), false);
  assert.equal(await verify({ [HOSTED_EXECUTION_SIGNING_KEY_ID_HEADER]: "other" }), false);
  for (const size of [length - 1, length + 1]) {
    assert.equal(await verify({ [HOSTED_EXECUTION_SIGNATURE_HEADER]: Buffer.alloc(size).toString("base64url") }), false);
  }
  assert.equal(await verify(), true);
  assert.equal(await verify(), false);
  const lastValidTime = Date.parse(headers[HOSTED_EXECUTION_TIMESTAMP_HEADER]) + 60_000;
  assert.equal(await verify({}, input.payload, lastValidTime), false);
}
