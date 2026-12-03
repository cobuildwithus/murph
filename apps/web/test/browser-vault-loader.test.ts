import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

import { beforeEach, test, vi } from "vitest";
import type { HostedBrowserVaultReplicaMetricBucketSetRef } from "@murphai/hosted-execution/browser-vault";
import {
  BROWSER_VAULT_REPLICA_POLICY_ID,
  BROWSER_VAULT_REPLICA_SCHEMA,
  type BrowserVaultMetricBucketId,
} from "@murphai/query/browser-replica-client";

const runtimeMocks = vi.hoisted(() => ({
  decryptHostedStoragePayload: vi.fn(),
  generateHostedUserRecipientKeyPair: vi.fn(),
  unwrapHostedBrowserSessionKey: vi.fn(),
}));

vi.mock("@murphai/runtime-state", async () => {
  const actual = await vi.importActual<typeof import("@murphai/runtime-state")>(
    "@murphai/runtime-state",
  );
  return {
    ...actual,
    decryptHostedStoragePayload: runtimeMocks.decryptHostedStoragePayload,
    generateHostedUserRecipientKeyPair: runtimeMocks.generateHostedUserRecipientKeyPair,
    unwrapHostedBrowserSessionKey: runtimeMocks.unwrapHostedBrowserSessionKey,
  };
});

import {
  createBrowserVaultRouteQueryClient,
  decodeReadyBrowserVaultSession,
  parseBrowserVaultSessionResponse,
} from "@/src/lib/browser-vault/loader";
import { browserVaultReplicaRefsMatch } from "@/src/lib/browser-vault/ref";

beforeEach(() => {
  runtimeMocks.decryptHostedStoragePayload.mockReset();
  runtimeMocks.generateHostedUserRecipientKeyPair.mockReset();
  runtimeMocks.generateHostedUserRecipientKeyPair.mockResolvedValue({
    privateKeyJwk: { kty: "EC" },
    publicKeyJwk: { kty: "EC" },
  });
  runtimeMocks.unwrapHostedBrowserSessionKey.mockReset();
  runtimeMocks.unwrapHostedBrowserSessionKey.mockResolvedValue(new Uint8Array([1, 2, 3]));
});

test("companion decode rejects another member before private key unwrap", async () => {
  const fixture = createShardedReadyFixture(["core"]);
  const session = parseBrowserVaultSessionResponse(await fixture.response.json());
  assert.equal(session.state, "ready");
  if (session.state !== "ready") return;
  const keys = await import("@murphai/runtime-state").then((runtime) => runtime.generateHostedUserRecipientKeyPair());
  await assert.rejects(decodeReadyBrowserVaultSession({
    session, privateKeyJwk: keys.privateKeyJwk, expectedMemberId: "different_member",
  }), /did not match the authorized member/u);
  assert.equal(runtimeMocks.unwrapHostedBrowserSessionKey.mock.calls.length, 0);
});

test("replica decode rejects canceled work and invalid metric demand before key unwrap", async () => {
  const fixture = createShardedReadyFixture(["core"]);
  const session = parseBrowserVaultSessionResponse(await fixture.response.json());
  assert.equal(session.state, "ready");
  if (session.state !== "ready") return;
  const keys = await import("@murphai/runtime-state").then((runtime) => runtime.generateHostedUserRecipientKeyPair());
  const input = { session, privateKeyJwk: keys.privateKeyJwk, expectedMemberId: "member_123" };
  await assert.rejects(decodeReadyBrowserVaultSession({ ...input, signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(decodeReadyBrowserVaultSession({ ...input, requestedMetricBuckets: ["00"] }), /requires the metrics index/u);
  assert.equal(runtimeMocks.unwrapHostedBrowserSessionKey.mock.calls.length, 0);
});

test.each(["v1", "v2"])("loader opens a %s session for its matching recipient", async (version) => {
  const runtime = await vi.importActual<typeof import("@murphai/runtime-state")>("@murphai/runtime-state");
  const keys = version === "v2" ? await runtime.generateHostedUserRecipientMlKem768KeyPair() : await runtime.generateHostedUserRecipientKeyPair();
  const fixture = createShardedReadyFixture(["core"]);
  const response = await fixture.response.json();
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  response.replicaKeyEnvelope = await runtime.wrapHostedBrowserSessionKey({
    keyBytes, keyId: response.replicaKeyEnvelope.keyId, publicKeyJwk: keys.publicKeyJwk,
    purpose: "browser-vault-replica", userId: "member_123",
  });
  runtimeMocks.unwrapHostedBrowserSessionKey.mockImplementationOnce(runtime.unwrapHostedBrowserSessionKey);
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(async ({ envelope, key }) => {
    assert.deepEqual(key, keyBytes);
    return readFixtureEncodedPayload(fixture, envelope.ciphertext);
  });
  const session = parseBrowserVaultSessionResponse(response);
  assert.equal(session.state, "ready");
  const result = await decodeReadyBrowserVaultSession({
    session, expectedMemberId: "member_123", privateKeyJwk: keys.privateKeyJwk, requestedShards: ["core"],
  });
  assert.equal(result.state, "ready");
});

test("route query construction ignores loaded capabilities outside the route demand", async () => {
  const fixture = createShardedReadyFixture(["core", "metricsIndex"]);
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(async ({ envelope }) =>
    readFixtureEncodedPayload(fixture, envelope.ciphertext),
  );
  const result = await decodeFixture({
    response: fixture.response,
    knownReplicaRef: null,
    requestedShards: ["core", "metricsIndex"],
  });
  assert.equal(result.state, "ready");
  if (result.state !== "ready") return;
  const coreOnly = createBrowserVaultRouteQueryClient({
    core: result.shards.core,
    get metrics(): never { throw new Error("Unused metrics must not be initialized."); },
    get labs(): never { throw new Error("Unused labs must not be initialized."); },
  }, ["core"]);
  assert.equal(coreOnly.capability, "core");
  const metricsOnly = createBrowserVaultRouteQueryClient({
    core: result.shards.core,
    metrics: result.shards.metrics,
    get labs(): never { throw new Error("Unused labs must not be initialized."); },
  }, ["core", "metricsIndex"]);
  assert.equal(metricsOnly.capability, "core+metrics-partial");
});

test("browser vault session parser rejects encrypted payloads on not_modified responses", () => {
  assert.throws(
    () => parseBrowserVaultSessionResponse({
      encryptedReplica: createReplicaEnvelope(),
      replicaAad: null,
      replicaKeyEnvelope: null,
      replicaRef: createReplicaRef(),
      state: "not_modified",
    }),
    /Browser vault session response\.encryptedReplica must be null\./u,
  );
});

test.each(["empty", "not_modified"] as const)(
  "browser vault session parser rejects %s responses without member proof",
  (state) => {
    const replicaRef = state === "not_modified" ? createReplicaRef() : null;
    assert.throws(
      () => parseBrowserVaultSessionResponse({
        encryptedReplica: null,
        replicaAad: null,
        replicaKeyEnvelope: null,
        replicaRef,
        state,
      }),
      /Browser vault session response\.memberId must be a non-empty string\./u,
    );
  },
);

test("browser vault session parser requires empty responses to carry only null payload fields", () => {
  assert.throws(
    () => parseBrowserVaultSessionResponse({
      encryptedReplica: null,
      replicaAad: null,
      replicaKeyEnvelope: null,
      replicaRef: createReplicaRef(),
      state: "empty",
    }),
    /Browser vault session response\.replicaRef must be null\./u,
  );
});

test("browser vault replica ref matching is exact across immutable object fields", () => {
  const ref = createReplicaRef();

  assert.equal(browserVaultReplicaRefsMatch(ref, { ...ref }), true);
  assert.equal(
    browserVaultReplicaRefsMatch(ref, {
      ...ref,
      objectKey: "users/browser-vault-replicas/opaque/other-replica.json",
    }),
    false,
  );
  assert.equal(
    browserVaultReplicaRefsMatch(ref, {
      ...ref,
      shards: {
        schema: "murph.hosted-browser-vault-replica-shards.v1",
        core: {
          byteLength: 512,
          contentEncoding: "gzip",
          encodedByteLength: 128,
          objectKey: "users/browser-vault-replicas/opaque/replica.core.json",
        },
        labs: {
          byteLength: 256,
          contentEncoding: "gzip",
          encodedByteLength: 64,
          objectKey: "users/browser-vault-replicas/opaque/replica.labs.json",
        },
        metricsIndex: {
          byteLength: 256,
          contentEncoding: "gzip",
          encodedByteLength: 64,
          objectKey: "users/browser-vault-replicas/opaque/replica.metrics-index.json",
        },
      },
    }),
    false,
  );
  assert.equal(
    browserVaultReplicaRefsMatch(ref, {
      ...ref,
      generation: ref.generation + 1,
    }),
    false,
  );
  assert.equal(
    browserVaultReplicaRefsMatch(ref, {
      ...ref,
      dataKeyEnvelope: {
        ...ref.dataKeyEnvelope,
        dataKeyId: "hdk:browser-vault-replica:other",
      },
    }),
    false,
  );
  assert.equal(browserVaultReplicaRefsMatch(ref, null), false);
});

test("browser vault session parser accepts freshness metadata and defaults optional fields safely", () => {
  assert.deepEqual(parseBrowserVaultSessionResponse({
    encryptedReplica: null,
    memberId: "member_123",
    replicaAad: null,
    replicaKeyEnvelope: null,
    replicaRef: null,
    state: "empty",
  }), {
    deviceSyncImportPending: false,
    encryptedReplica: null,
    freshness: "stale",
    memberId: "member_123",
    replicaAad: null,
    replicaKeyEnvelope: null,
    replicaRef: null,
    refreshPending: false,
    state: "empty",
    workspaceVersion: null,
  });

  assert.deepEqual(parseBrowserVaultSessionResponse({
    encryptedReplica: null,
    deviceSyncImportPending: true,
    freshness: "stale",
    memberId: "member_123",
    replicaAad: null,
    replicaKeyEnvelope: null,
    replicaRef: createReplicaRef(),
    refreshPending: true,
    state: "not_modified",
    workspaceVersion: "7",
  }), {
    encryptedReplica: null,
    deviceSyncImportPending: true,
    freshness: "stale",
    memberId: "member_123",
    replicaAad: null,
    replicaKeyEnvelope: null,
    replicaRef: createReplicaRef(),
    refreshPending: true,
    state: "not_modified",
    workspaceVersion: "7",
  });
});

test("replica decoder rejects a decrypted shard whose generatedAt differs from its replica ref", async () => {
  const fixture = createShardedReadyFixture(["core"], {
    coreGeneratedAt: "2026-04-20T07:59:59.000Z",
  });
  runtimeMocks.decryptHostedStoragePayload.mockResolvedValue(fixture.encoded.core);

  await assert.rejects(
    decodeFixture({
      response: fixture.response,
      knownReplicaRef: null,
      requestedShards: ["core"],
    }),
    /Browser vault replica generatedAt did not match its session ref\./u,
  );
});

test("replica decoder decrypts selected shards concurrently", async () => {
  const fixture = createShardedReadyFixture(["core", "metricsIndex"]);
  const core = createDeferred<Uint8Array>();
  const metricsIndex = createDeferred<Uint8Array>();
  const bothStarted = createDeferred<void>();
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(
    ({ envelope }: { envelope: { ciphertext: string } }) => {
      if (runtimeMocks.decryptHostedStoragePayload.mock.calls.length === 2) {
        bothStarted.resolve();
      }
      if (envelope.ciphertext === "core") return core.promise;
      if (envelope.ciphertext === "metricsIndex") return metricsIndex.promise;
      throw new Error("Unexpected shard envelope.");
    },
  );

  const load = decodeFixture({
    response: fixture.response,
    knownReplicaRef: null,
    requestedShards: ["core", "metricsIndex"],
  });
  await bothStarted.promise;
  assert.equal(runtimeMocks.decryptHostedStoragePayload.mock.calls.length, 2);

  core.resolve(fixture.encoded.core);
  metricsIndex.resolve(fixture.encoded.metricsIndex);
  const result = await load;
  assert.equal(result.state, "ready");
  if (result.state === "ready") {
    assert.deepEqual(result.loadedShards, ["core", "metricsIndex"]);
  }
});

test("replica decoder bounds concurrent fixed and metric-bucket decrypts at four", async () => {
  const bucketIds = ["00", "01", "02", "03"] as const;
  const fixture = createShardedReadyFixture(["core", "metricsIndex"], {
    selectedMetricBuckets: bucketIds,
  });
  const release = createDeferred<void>();
  const fourStarted = createDeferred<void>();
  let active = 0;
  let maxActive = 0;
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(
    async ({ envelope }: { envelope: { ciphertext: string } }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (runtimeMocks.decryptHostedStoragePayload.mock.calls.length === 4) {
        fourStarted.resolve();
      }
      await release.promise;
      active -= 1;
      return readFixtureEncodedPayload(fixture, envelope.ciphertext);
    },
  );

  const load = decodeFixture({
    response: fixture.response,
    knownReplicaRef: null,
    requestedMetricBuckets: bucketIds,
    requestedShards: ["core", "metricsIndex"],
  });
  await fourStarted.promise;
  assert.equal(runtimeMocks.decryptHostedStoragePayload.mock.calls.length, 4);
  assert.equal(maxActive, 4);
  release.resolve();
  const result = await load;
  assert.equal(result.state, "ready");
  assert.equal(runtimeMocks.decryptHostedStoragePayload.mock.calls.length, 6);
  assert.equal(maxActive, 4);
});

test("replica decoder rejects an aggregate route demand above the replica byte cap", async () => {
  const fixture = createShardedReadyFixture(["core", "metricsIndex"], {
    inflateAggregateBudget: true,
  });
  await assert.rejects(
    decodeFixture({
      response: fixture.response,
      knownReplicaRef: null,
      requestedShards: ["core", "metricsIndex"],
    }),
    /aggregate byte limit/u,
  );
  assert.equal(runtimeMocks.decryptHostedStoragePayload.mock.calls.length, 0);
});

test("replica decoder binds child identity to the key envelope before decrypt", async () => {
  const fixture = createShardedReadyFixture(["core"], {
    envelopeMemberId: "different_member",
  });
  await assert.rejects(
    decodeFixture({
      response: fixture.response,
      knownReplicaRef: null,
      requestedShards: ["core"],
    }),
    /envelope identity did not match/u,
  );
  assert.equal(runtimeMocks.unwrapHostedBrowserSessionKey.mock.calls.length, 0);
  assert.equal(runtimeMocks.decryptHostedStoragePayload.mock.calls.length, 0);
});

test("replica decoder rejects a legacy plaintext length mismatch before parsing", async () => {
  const ref = createReplicaRef();
  runtimeMocks.decryptHostedStoragePayload.mockResolvedValue(new Uint8Array([123]));
  const response = new Response(JSON.stringify({
    encryptedReplica: createReplicaEnvelope(),
    replicaAad: {
      dataKeyId: ref.dataKeyEnvelope.dataKeyId,
      dataKeyRootKeyId: ref.dataKeyEnvelope.rootKeyId,
      dataVersion: ref.dataVersion,
      objectKey: ref.objectKey,
      purpose: "browser-vault-replica",
      runtimeRootKeyId: ref.runtimeRootKeyId,
      schema: "murph.browser-vault-replica",
      sourceBundleHash: ref.sourceBundleHash,
      userId: "member_123",
    },
    replicaKeyEnvelope: createReplicaKeyEnvelope(ref.dataKeyEnvelope.dataKeyId),
    replicaRef: ref,
    state: "ready",
  }), { status: 200 });
  await assert.rejects(
    decodeFixture({
      response: response,
      knownReplicaRef: null,
      requestedShards: ["core"],
    }),
    /legacy replica byte length/u,
  );
});

test("replica decoder ignores run cards persisted in legacy replicas by older producers", async () => {
  const legacyReplica = {
    assistantSummary: { highlights: [], latestDate: null },
    entities: [],
    // Shape written before run cards were removed; the loader must not depend on it.
    experimentRunCards: [{
      id: "run_legacy",
      schema: "murph.browser-vault.experiment-run-card.v1",
      title: "Legacy protocol",
    }],
    generatedAt: createReplicaRef().generatedAt,
    generation: createReplicaRef().generation,
    labResultRows: [],
    metricGoalProgressRows: [],
    metricRows: [],
    metricSelectionRows: [],
    policy: {
      bodyPreviewChars: 280,
      excludedFamilies: [],
      id: BROWSER_VAULT_REPLICA_POLICY_ID,
      includedFamilies: [],
      metricLookbackDays: 365,
    },
    schema: BROWSER_VAULT_REPLICA_SCHEMA,
    searchRows: [],
    source: {
      dataVersion: createReplicaRef().dataVersion,
      sourceBundleHash: createReplicaRef().sourceBundleHash,
    },
    sourceHealthRows: [],
    timelineRows: [],
    weeklySampleSummaries: [],
  };
  const plaintext = new TextEncoder().encode(JSON.stringify(legacyReplica));
  const ref = {
    ...createReplicaRef(),
    byteLength: plaintext.byteLength,
  };
  runtimeMocks.decryptHostedStoragePayload.mockResolvedValue(plaintext);
  const response = new Response(JSON.stringify({
    encryptedReplica: createReplicaEnvelope(),
    replicaAad: {
      dataKeyId: ref.dataKeyEnvelope.dataKeyId,
      dataKeyRootKeyId: ref.dataKeyEnvelope.rootKeyId,
      dataVersion: ref.dataVersion,
      objectKey: ref.objectKey,
      purpose: "browser-vault-replica",
      runtimeRootKeyId: ref.runtimeRootKeyId,
      schema: BROWSER_VAULT_REPLICA_SCHEMA,
      sourceBundleHash: ref.sourceBundleHash,
      userId: "member_123",
    },
    replicaKeyEnvelope: createReplicaKeyEnvelope(ref.dataKeyEnvelope.dataKeyId),
    replicaRef: ref,
    state: "ready",
  }), { status: 200 });

  const result = await decodeFixture({
    response: response,
    knownReplicaRef: null,
    requestedMetricBuckets: ["00"],
    requestedShards: ["core", "metricsIndex"],
  });

  assert.equal(result.state, "ready");
  if (result.state !== "ready") return;
  assert.deepEqual(result.loadedMetricBuckets, ["00"]);
  assert.equal(result.client.capability, "core+metrics-partial");
  assert.equal("experimentRunCards" in result.client, false);
  assert.equal("experimentRunCards" in result.client.replica, false);
});

test("replica decoder reuses only the active same-ref bucket intersection and resets on a new ref", async () => {
  const firstFixture = createShardedReadyFixture(["core", "metricsIndex"], {
    selectedMetricBuckets: ["00"],
  });
  const secondFixture = createShardedReadyFixture([], {
    selectedMetricBuckets: ["01"],
  });
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(
    ({ envelope }: { envelope: { ciphertext: string } }) => Promise.resolve(
      readFixtureEncodedPayload(
        envelope.ciphertext === "bucket:01" ? secondFixture : firstFixture,
        envelope.ciphertext,
      ),
    ),
  );
  const first = await decodeFixture({
    response: firstFixture.response,
    knownReplicaRef: null,
    requestedMetricBuckets: ["00"],
    requestedShards: ["core", "metricsIndex"],
  });
  assert.equal(first.state, "ready");
  if (first.state !== "ready") return;

  const accumulated = await decodeFixture({
    response: secondFixture.response,
    knownReplicaRef: first.replicaRef,
    knownReplicaShards: first.shards,
    requestedMetricBuckets: ["00", "01"],
    requestedShards: ["core", "metricsIndex"],
  });
  assert.equal(accumulated.state, "ready");
  if (accumulated.state !== "ready") return;
  assert.deepEqual(accumulated.loadedMetricBuckets, ["00", "01"]);

  const activeOnlyFixture = createShardedReadyFixture([], {
    selectedMetricBuckets: ["01"],
  });
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(
    ({ envelope }: { envelope: { ciphertext: string } }) => Promise.resolve(
      readFixtureEncodedPayload(activeOnlyFixture, envelope.ciphertext),
    ),
  );
  const activeOnly = await decodeFixture({
    response: activeOnlyFixture.response,
    knownReplicaRef: accumulated.replicaRef,
    knownReplicaShards: accumulated.shards,
    requestedMetricBuckets: ["01"],
    requestedShards: ["core", "metricsIndex"],
  });
  assert.equal(activeOnly.state, "ready");
  if (activeOnly.state !== "ready") return;
  assert.deepEqual(activeOnly.loadedMetricBuckets, ["01"]);
  assert.equal(activeOnly.shards.metricBuckets?.["00"], undefined);

  const replacementFixture = createShardedReadyFixture(["core", "metricsIndex"], {
    generatedAt: "2026-05-01T08:00:00.000Z",
    selectedMetricBuckets: ["01"],
  });
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(
    ({ envelope }: { envelope: { ciphertext: string } }) => Promise.resolve(
      readFixtureEncodedPayload(replacementFixture, envelope.ciphertext),
    ),
  );
  const replacement = await decodeFixture({
    response: replacementFixture.response,
    knownReplicaRef: activeOnly.replicaRef,
    knownReplicaShards: activeOnly.shards,
    requestedMetricBuckets: ["01"],
    requestedShards: ["core", "metricsIndex"],
  });
  assert.equal(replacement.state, "ready");
  if (replacement.state === "ready") {
    assert.deepEqual(replacement.loadedMetricBuckets, ["01"]);
    assert.equal(replacement.replicaRef.generatedAt, "2026-05-01T08:00:00.000Z");
  }
});

async function decodeFixture({ response, ...input }: {
  response: Response;
} & Omit<Parameters<typeof decodeReadyBrowserVaultSession>[0], "session" | "privateKeyJwk" | "expectedMemberId">) {
  const session = parseBrowserVaultSessionResponse(await response.json());
  assert.equal(session.state, "ready");
  if (session.state !== "ready") throw new Error("Expected a ready fixture.");
  const keys = await import("@murphai/runtime-state").then((runtime) => runtime.generateHostedUserRecipientKeyPair());
  return decodeReadyBrowserVaultSession({
    ...input, session, privateKeyJwk: keys.privateKeyJwk, expectedMemberId: "member_123",
  });
}

function createReplicaRef() {
  return {
    byteLength: 128,
    dataKeyEnvelope: {
      alg: "AES-256-GCM-HKDF-SHA256" as const,
      dataKeyId: "hdk:browser-vault-replica:d",
      domain: "runtime" as const,
      lane: "browser-vault-replica" as const,
      resource: {
        objectKey: "users/browser-vault-replicas/opaque/replica.json",
        purpose: "browser-vault-replica",
        userId: "user_123",
      },
      rootKeyId: "udrk:runtime:test-root",
      schema: "murph.hosted-data-key-envelope.v1" as const,
      wraps: [{
        ciphertext: "wrapped-data-key",
        iv: "wrap-iv",
        kind: "domain-root" as const,
        rootKeyId: "udrk:runtime:test-root",
      }],
    },
    dataVersion: "d".repeat(64),
    generatedAt: "2026-04-20T08:00:00.000Z",
    generation: 1,
    keyId: "browser-vault-replica:d",
    objectKey: "users/browser-vault-replicas/opaque/replica.json",
    replicaSchema: "murph.browser-vault-replica" as const,
    runtimeRootKeyId: "udrk:runtime:test-root",
    schema: "murph.hosted-browser-vault-replica-ref.v1" as const,
    sourceBundleHash: "a".repeat(64),
  };
}

function createShardedReplicaRef() {
  const ref = createReplicaRef();
  return {
    ...ref,
    shards: {
      schema: "murph.hosted-browser-vault-replica-shards.v1" as const,
      core: createShardRef("core", 32),
      labs: createShardRef("labs", 34),
      metricsIndex: createShardRef("metricsIndex", 36),
    },
    metricBuckets: createMetricBucketRefs(),
  };
}

function createShardRef(shard: "core" | "labs" | "metricsIndex", encodedByteLength: number) {
  return {
    byteLength: encodedByteLength + 64,
    contentEncoding: "gzip" as const,
    encodedByteLength,
    objectKey: `users/browser-vault-replicas/opaque/replica.${shard}.json`,
  };
}

function createShardedReadyFixture(
  selectedShards: readonly ("core" | "labs" | "metricsIndex")[],
  options: {
    coreGeneratedAt?: string;
    envelopeMemberId?: string;
    inflateAggregateBudget?: boolean;
    generatedAt?: string;
    selectedMetricBuckets?: readonly BrowserVaultMetricBucketId[];
  } = {},
) {
  const baseRef = {
    ...createReplicaRef(),
    generatedAt: options.generatedAt ?? createReplicaRef().generatedAt,
  };
  const identity = {
    dataVersion: baseRef.dataVersion,
    generatedAt: baseRef.generatedAt,
    generation: baseRef.generation,
    replicaSchema: "murph.browser-vault-replica" as const,
    sourceBundleHash: baseRef.sourceBundleHash,
  };
  const values = {
    core: {
      assistantSummary: { highlights: [], latestDate: null },
      entities: [],
      experimentRunCards: [],
      hasLabBiomarkers: false,
      identity: {
        ...identity,
        generatedAt: options.coreGeneratedAt ?? identity.generatedAt,
      },
      policy: {
        bodyPreviewChars: 280,
        excludedFamilies: [],
        id: "health-vault-browser",
        includedFamilies: [],
        metricLookbackDays: 365,
      },
      schema: "murph.browser-vault-replica.core.v1",
      timelineRows: [],
      weeklySampleSummaries: [],
    },
    labs: {
      identity,
      labResultRows: [],
      schema: "murph.browser-vault-replica.labs.v1",
    },
    metricsIndex: {
      experimentOutcomes: [],
      identity,
      metricGoalProgressRows: [],
      metricDirectory: [],
      metricRowCount: 0,
      metricSelectionRows: [],
      schema: "murph.browser-vault-replica.metrics-index.v1",
      sourceHealthRows: [],
    },
  };
  const plaintext = {
    core: new TextEncoder().encode(JSON.stringify(values.core)),
    labs: new TextEncoder().encode(JSON.stringify(values.labs)),
    metricsIndex: new TextEncoder().encode(JSON.stringify(values.metricsIndex)),
  };
  const encoded = {
    core: Uint8Array.from(gzipSync(plaintext.core)),
    labs: Uint8Array.from(gzipSync(plaintext.labs)),
    metricsIndex: Uint8Array.from(gzipSync(plaintext.metricsIndex)),
    metricBuckets: {} as Partial<Record<BrowserVaultMetricBucketId, Uint8Array>>,
  };
  const metricBucketPlaintext: Partial<Record<BrowserVaultMetricBucketId, Uint8Array>> = {};
  const allMetricBucketIds = Array.from(
    { length: 32 },
    (_, index) => index.toString(16).padStart(2, "0") as BrowserVaultMetricBucketId,
  );
  for (const bucketId of allMetricBucketIds) {
    const bytes = new TextEncoder().encode(JSON.stringify({
      bucketId,
      identity,
      schema: "murph.browser-vault-replica.metric-bucket.v1",
      series: [],
    }));
    metricBucketPlaintext[bucketId] = bytes;
    encoded.metricBuckets[bucketId] = Uint8Array.from(gzipSync(bytes));
  }
  const ref = {
    ...baseRef,
    shards: {
      schema: "murph.hosted-browser-vault-replica-shards.v1" as const,
      core: createExactShardRef(
        "core",
        options.inflateAggregateBudget ? 30 * 1024 * 1024 : plaintext.core.byteLength,
        encoded.core.byteLength,
      ),
      labs: createExactShardRef("labs", plaintext.labs.byteLength, encoded.labs.byteLength),
      metricsIndex: createExactShardRef(
        "metricsIndex",
        options.inflateAggregateBudget
          ? 30 * 1024 * 1024
          : plaintext.metricsIndex.byteLength,
        encoded.metricsIndex.byteLength,
      ),
    },
    metricBuckets: createMetricBucketRefs(metricBucketPlaintext, encoded.metricBuckets),
  };
  const shards = Object.fromEntries(selectedShards.map((shard) => {
    const shardRef = ref.shards[shard];
    const shardSchema = values[shard].schema;
    return [shard, {
      encryptedShard: {
        ...createReplicaEnvelope(),
        ciphertext: shard,
        keyId: ref.dataKeyEnvelope.dataKeyId,
      },
      shardAad: {
        byteLength: shardRef.byteLength,
        contentEncoding: shardRef.contentEncoding,
        dataKeyId: ref.dataKeyEnvelope.dataKeyId,
        dataKeyRootKeyId: ref.dataKeyEnvelope.rootKeyId,
        dataVersion: ref.dataVersion,
        encodedByteLength: shardRef.encodedByteLength,
        generatedAt: ref.generatedAt,
        generation: ref.generation,
        objectKey: shardRef.objectKey,
        purpose: "browser-vault-replica",
        runtimeRootKeyId: ref.runtimeRootKeyId,
        schema: "murph.browser-vault-replica",
        shard,
        shardSchema,
        shardSetRefSchema: ref.shards.schema,
        sourceBundleHash: ref.sourceBundleHash,
        userId: "member_123",
      },
    }];
  }));
  const metricBuckets = Object.fromEntries(
    (options.selectedMetricBuckets ?? []).map((bucketId) => {
      const bucketRef = ref.metricBuckets.buckets[bucketId];
      return [bucketId, {
        encryptedMetricBucket: {
          ...createReplicaEnvelope(),
          ciphertext: `bucket:${bucketId}`,
          keyId: ref.dataKeyEnvelope.dataKeyId,
        },
        metricBucketAad: {
          byteLength: bucketRef.byteLength,
          contentEncoding: bucketRef.contentEncoding,
          dataKeyId: ref.dataKeyEnvelope.dataKeyId,
          dataKeyRootKeyId: ref.dataKeyEnvelope.rootKeyId,
          dataVersion: ref.dataVersion,
          encodedByteLength: bucketRef.encodedByteLength,
          generatedAt: ref.generatedAt,
          generation: ref.generation,
          metricBucketCount: 32,
          metricBucketId: bucketId,
          metricBucketSchema: "murph.browser-vault-replica.metric-bucket.v1",
          metricBucketSetRefSchema: ref.metricBuckets.schema,
          objectKey: bucketRef.objectKey,
          purpose: "browser-vault-replica",
          runtimeRootKeyId: ref.runtimeRootKeyId,
          schema: "murph.browser-vault-replica",
          sourceBundleHash: ref.sourceBundleHash,
          userId: "member_123",
        },
      }];
    }),
  );

  return {
    encoded,
    response: new Response(JSON.stringify({
      replicaKeyEnvelope: createReplicaKeyEnvelope(
        ref.dataKeyEnvelope.dataKeyId,
        options.envelopeMemberId,
      ),
      replicaRef: ref,
      ...(Object.keys(metricBuckets).length === 0 ? {} : { metricBuckets }),
      shards,
      state: "ready",
    }), {
      headers: { "content-type": "application/json; charset=utf-8" },
      status: 200,
    }),
  };
}

function createExactShardRef(
  shard: "core" | "labs" | "metricsIndex",
  byteLength: number,
  encodedByteLength: number,
) {
  return {
    byteLength,
    contentEncoding: "gzip" as const,
    encodedByteLength,
    objectKey: `users/browser-vault-replicas/opaque/replica.${shard}.json`,
  };
}

function createMetricBucketRefs(
  plaintext: Partial<Record<BrowserVaultMetricBucketId, Uint8Array>> = {},
  encoded: Partial<Record<BrowserVaultMetricBucketId, Uint8Array>> = {},
): HostedBrowserVaultReplicaMetricBucketSetRef {
  const buckets = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => {
      const bucketId = index.toString(16).padStart(2, "0");
      const plaintextBytes = plaintext[bucketId as BrowserVaultMetricBucketId];
      const encodedBytes = encoded[bucketId as BrowserVaultMetricBucketId];
      return [bucketId, {
        byteLength: plaintextBytes?.byteLength ?? 1,
        contentEncoding: plaintextBytes ? "gzip" as const : "identity" as const,
        encodedByteLength: encodedBytes?.byteLength ?? 1,
        objectKey: `users/browser-vault-replicas/opaque/replica.metric-${bucketId}.json`,
      }];
    }),
  );
  return {
    bucketCount: 32 as const,
    buckets: buckets as HostedBrowserVaultReplicaMetricBucketSetRef["buckets"],
    schema: "murph.hosted-browser-vault-replica-metric-buckets.v1" as const,
  };
}

function createReplicaKeyEnvelope(keyId: string, userId = "member_123") {
  return {
    createdAt: "2026-04-20T08:00:00.000Z",
    keyId,
    purpose: "browser-vault-replica",
    recipients: [{
      ciphertext: Buffer.alloc(48).toString("base64"),
      ephemeralPublicKeyJwk: {
        crv: "P-256",
        kty: "EC",
        x: Buffer.alloc(32, 1).toString("base64url"),
        y: Buffer.alloc(32, 2).toString("base64url"),
      },
      iv: Buffer.alloc(12).toString("base64"),
      keyId,
      kind: "browser-session",
    }],
    schema: "murph.hosted-browser-session-key-envelope.v1",
    userId,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function readFixtureEncodedPayload(
  fixture: ReturnType<typeof createShardedReadyFixture>,
  ciphertext: string,
): Uint8Array {
  if (ciphertext === "core") return fixture.encoded.core;
  if (ciphertext === "labs") return fixture.encoded.labs;
  if (ciphertext === "metricsIndex") return fixture.encoded.metricsIndex;
  if (ciphertext.startsWith("bucket:")) {
    const bucketId = ciphertext.slice("bucket:".length) as BrowserVaultMetricBucketId;
    const bytes = fixture.encoded.metricBuckets[bucketId];
    if (bytes) return bytes;
  }
  throw new Error(`Unexpected encrypted test payload ${ciphertext}.`);
}

function createReplicaEnvelope() {
  return {
    algorithm: "AES-GCM" as const,
    ciphertext: "ciphertext",
    iv: "iv",
    keyId: "browser-vault-replica:d",
    schema: "murph.hosted-cipher.v1" as const,
    scope: "browser-vault-replica" as const,
  };
}
