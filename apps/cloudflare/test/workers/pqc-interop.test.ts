import type { webcrypto } from "node:crypto";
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
