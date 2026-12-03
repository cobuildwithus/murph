import type { webcrypto } from "node:crypto";
import { HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2, parseHostedBrowserSessionPublicKeyJwk, wrapHostedBrowserSessionKey } from "@murphai/runtime-state";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import { checkVector, makeVector } from "./pqc-interop.js";

const { NODE_PQC_PEER } = env as { NODE_PQC_PEER: Fetcher };
// The flag adds the modern WebCrypto methods to workerd's global subtle.
const subtle = crypto.subtle as webcrypto.SubtleCrypto;

it.each(["ML-KEM-768", "ML-DSA-65"] as const)(
  "exchanges %s keys and verifies both directions with Node",
  async (algorithm) => {
    const vector = await makeVector(subtle, algorithm);
    const response = await NODE_PQC_PEER.fetch("https://node.invalid/exchange", {
      method: "POST",
      body: JSON.stringify(vector),
    });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    const peer: typeof vector = JSON.parse(body);
    expect(peer.algorithm).toBe(algorithm);
    await checkVector(subtle, peer);
  },
);

it("wraps a real ML-KEM-768 vault session in workerd for Node to unwrap", async () => {
  const { NODE_VAULT_PEER } = env as { NODE_VAULT_PEER: Fetcher };
  const endpoint = "https://node.invalid/vault";
  const response = await NODE_VAULT_PEER.fetch(endpoint);
  expect(response.status).toBe(200);
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const envelope = await wrapHostedBrowserSessionKey({
    publicKeyJwk: parseHostedBrowserSessionPublicKeyJwk(await response.json()),
    keyBytes, keyId: "interop-replica", purpose: "browser-vault-replica", userId: "interop-member",
  });
  expect(envelope.schema).toBe(HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2);
  const recovered = await NODE_VAULT_PEER.fetch(endpoint, { method: "POST", body: JSON.stringify(envelope) });
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toEqual(Array.from(keyBytes));
});
