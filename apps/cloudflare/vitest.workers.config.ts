import { webcrypto } from "node:crypto";

import type { generateHostedUserRecipientMlKem768KeyPair } from "@murphai/runtime-state";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineProject } from "vitest/config";

import {
  resolveMurphAppVitestMaxWorkers,
  resolveMurphVitestConcurrency,
} from "../../config/vitest-parallelism.js";
import { murphVitestNoTimeouts } from "../../config/vitest-timeouts.js";
import { murphVitestTempGlobalSetup } from "../../config/vitest-temp-lifecycle.js";

import { cloudflareVitestAliases } from "./vitest.shared.js";
import { checkVector, makeVector, type PqcVector } from "./test/workers/pqc-interop.js";

let nodeRecipient: ReturnType<typeof generateHostedUserRecipientMlKem768KeyPair> | undefined;

export default defineProject({
  plugins: [
    cloudflareTest({
      main: "./apps/cloudflare/test/workers/worker-entry.ts",
      miniflare: {
        serviceBindings: {
          // Function bindings execute in the Node host, outside the workerd isolate.
          NODE_VAULT_PEER: async (request) => {
            const runtime = await import("@murphai/runtime-state");
            nodeRecipient ??= runtime.generateHostedUserRecipientMlKem768KeyPair();
            const keys = await nodeRecipient;
            if (request.method === "GET") return Response.json(keys.publicKeyJwk);
            const recovered = await runtime.unwrapHostedBrowserSessionKey({
              envelope: runtime.parseHostedBrowserSessionKeyEnvelope(await request.json()),
              recipientPrivateKeyJwk: keys.privateKeyJwk,
            });
            return Response.json(Array.from(recovered));
          },
          NODE_PQC_PEER: async (request) => {
            const vector = await request.json() as PqcVector;
            await checkVector(webcrypto.subtle, vector);
            return Response.json(await makeVector(webcrypto.subtle, vector.algorithm));
          },
        },
      },
      wrangler: {
        configPath: "./apps/cloudflare/test/workers/wrangler.vitest.jsonc",
      },
    }),
  ],
  resolve: {
    alias: cloudflareVitestAliases,
  },
  test: {
    ...murphVitestNoTimeouts,
    name: "cloudflare-workers",
    globalSetup: [murphVitestTempGlobalSetup],
    maxWorkers: resolveMurphAppVitestMaxWorkers(),
    ...resolveMurphVitestConcurrency(),
    include: ["apps/cloudflare/test/workers/**/*.test.ts"],
  },
});
