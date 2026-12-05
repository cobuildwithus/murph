import { readFile } from "node:fs/promises";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts";
import { unwrapHostedBrowserSessionKey, wrapHostedBrowserSessionKey } from "@murphai/runtime-state";

import {
  BROWSER_VAULT_METRIC_BUCKET_IDS,
  BROWSER_VAULT_REPLICA_POLICY_ID,
  BROWSER_VAULT_REPLICA_SCHEMA,
  parseBrowserVaultReplica,
  splitBrowserVaultReplica,
  type BrowserVaultReplica,
} from "@murphai/query/browser-replica-client";
import {
  HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT,
  HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA,
  HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA,
} from "@murphai/hosted-execution/browser-vault";

const runtimeMocks = vi.hoisted(() => ({
  decryptHostedStoragePayload: vi.fn(),
}));
const queryBucketLifetime = vi.hoisted(() => ({
  active: 0,
  parsed: 0,
  peak: 0,
  remainingByBucket: new WeakMap<object, { remaining: number }>(),
}));

vi.mock("@murphai/runtime-state", async () => {
  const actual = await vi.importActual<typeof import("@murphai/runtime-state")>(
    "@murphai/runtime-state",
  );
  return {
    ...actual,
    decryptHostedStoragePayload: runtimeMocks.decryptHostedStoragePayload,
    unwrapHostedBrowserSessionKey: vi.fn(actual.unwrapHostedBrowserSessionKey),
  };
});

vi.mock("@murphai/query/browser-replica-client", async () => {
  const actual = await vi.importActual<
    typeof import("@murphai/query/browser-replica-client")
  >("@murphai/query/browser-replica-client");
  return {
    ...actual,
    assembleBrowserVaultLoadedMetricRows: (
      ...args: Parameters<typeof actual.assembleBrowserVaultLoadedMetricRows>
    ) => {
      const rows = actual.assembleBrowserVaultLoadedMetricRows(...args);
      for (const bucket of Object.values(args[1])) {
        if (!bucket) continue;
        const lifetime = queryBucketLifetime.remainingByBucket.get(bucket);
        if (lifetime?.remaining === 0) {
          queryBucketLifetime.active -= 1;
          queryBucketLifetime.remainingByBucket.delete(bucket);
        }
      }
      return rows;
    },
    parseBrowserVaultMetricBucketShard: async (
      ...args: Parameters<typeof actual.parseBrowserVaultMetricBucketShard>
    ) => {
      const bucket = await actual.parseBrowserVaultMetricBucketShard(...args);
      const bucketRows = bucket.series.flatMap((series) => series.rows);
      const lifetime = { remaining: bucketRows.length };
      queryBucketLifetime.active += 1;
      queryBucketLifetime.parsed += 1;
      queryBucketLifetime.peak = Math.max(
        queryBucketLifetime.peak,
        queryBucketLifetime.active,
      );
      queryBucketLifetime.remainingByBucket.set(bucket, lifetime);
      for (const row of bucketRows) {
        Object.defineProperty(row, "toJSON", {
          configurable: true,
          enumerable: true,
          value(this: Record<string, unknown>) {
            lifetime.remaining -= 1;
            if (lifetime.remaining === 0) {
              queryBucketLifetime.active -= 1;
              queryBucketLifetime.remainingByBucket.delete(bucket);
            }
            const copy = { ...this };
            delete copy.toJSON;
            return copy;
          },
        });
      }
      return bucket;
    },
  };
});

import {
  loadBrowserVaultExport,
} from "@/src/lib/browser-vault/export";

beforeEach(() => {
  vi.clearAllMocks();
  queryBucketLifetime.active = 0;
  queryBucketLifetime.parsed = 0;
  queryBucketLifetime.peak = 0;
  queryBucketLifetime.remainingByBucket = new WeakMap();
});
afterEach(() => vi.restoreAllMocks());

const replicaKeyBytes = crypto.getRandomValues(new Uint8Array(32));

test.each(["ML-KEM-768", "P-256"])("Settings export decrypts all children sequentially with %s and preserves semantic rows", async (algorithm) => {
  if (algorithm === "P-256") vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new DOMException("Unsupported algorithm", "NotSupportedError"));
  const fixture = await createBucketedExportFixture();
  let activeDecrypts = 0;
  let maxActiveDecrypts = 0;
  const decryptOrder: string[] = [];
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(async ({
    envelope,
    key,
  }: {
    envelope: { ciphertext: string };
    key: Uint8Array;
  }) => {
    expect(key).toEqual(replicaKeyBytes);
    activeDecrypts += 1;
    maxActiveDecrypts = Math.max(maxActiveDecrypts, activeDecrypts);
    decryptOrder.push(envelope.ciphertext);
    await Promise.resolve();
    activeDecrypts -= 1;
    const bytes = fixture.plaintextByCiphertext.get(envelope.ciphertext);
    if (!bytes) {
      throw new Error("Unexpected encrypted export child.");
    }
    return bytes;
  });
  const fetchImpl = createExportFetch(fixture.session);

  const result = await loadBrowserVaultExport({
    authorization: createAuthorization(),
    fetchImpl,
  });

  expect(unwrapHostedBrowserSessionKey).toHaveBeenCalledTimes(1);
  expect(runtimeMocks.decryptHostedStoragePayload).toHaveBeenCalledTimes(35);
  expect(maxActiveDecrypts).toBe(1);
  expect(queryBucketLifetime.parsed).toBe(BROWSER_VAULT_METRIC_BUCKET_IDS.length);
  expect(queryBucketLifetime.peak).toBe(1);
  expect(queryBucketLifetime.active).toBe(0);
  expect(decryptOrder).toEqual([
    "shard:core",
    "shard:labs",
    "shard:metricsIndex",
    ...BROWSER_VAULT_METRIC_BUCKET_IDS.map((bucketId) => `bucket:${bucketId}`),
  ]);
  const requestBody = JSON.parse(
    String(fetchImpl.mock.calls[0]?.[1]?.body),
  ) as Record<string, unknown>;
  expect(requestBody).toMatchObject({
    authorization: createAuthorization(),
    browserPublicKeyJwk: algorithm === "P-256" ? { kty: "EC", crv: "P-256" } : { kty: "AKP", alg: "ML-KEM-768" },
    includeRecordedActivities: true,
    requestedMetricBuckets: BROWSER_VAULT_METRIC_BUCKET_IDS,
    requestedShards: ["core", "labs", "metricsIndex"],
  });
  expect(fetchImpl).toHaveBeenCalledWith(
    "/api/settings/vault-export/session",
    expect.objectContaining({ method: "POST" }),
  );
  const exportedReplica = JSON.parse(await result.blob.text()) as BrowserVaultReplica;
  expect(exportedReplica.metricRows).toEqual(fixture.replica.metricRows);
  expect(exportedReplica).toEqual({ ...fixture.replica, progressShares: [] });
  expect(result.generatedAt).toBe(fixture.replica.generatedAt);
  expect(result.blob.type).toBe("application/json; charset=utf-8");
});

test("includes streamed share metadata and JPEG bytes in the approved export", async () => {
  const fixture = await createBucketedExportFixture();
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(async ({ envelope }) => fixture.plaintextByCiphertext.get(envelope.ciphertext));
  const share = { awardId: 'opaque-award', status: 'ready', createdAt: '2026-11-01T00:00:00.000Z', failureCode: null, jpegBase64: 'AQID' };
  const result = await loadBrowserVaultExport({ authorization: createAuthorization(), fetchImpl: createExportFetch(fixture.session, [{ progressShare: share }]) });
  expect(JSON.parse(await result.blob.text())).toEqual({ ...fixture.replica, progressShares: [share] });
});

test("includes the medal photo after the shares in the approved export", async () => {
  const fixture = await createBucketedExportFixture();
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(async ({ envelope }) => fixture.plaintextByCiphertext.get(envelope.ciphertext));
  const share = { awardId: 'opaque-award', status: 'ready', createdAt: '2026-11-01T00:00:00.000Z', failureCode: null, jpegBase64: 'AQID' };
  const photo = { createdAt: '2026-11-02T00:00:00.000Z', jpegBase64: 'BAUG' };
  const activity = { id: "activity-a", day: "2032-03-04", kind: "lift", elapsedSec: 554 };
  const records = [{ recordedActivities: [activity] }, { progressShare: share }, { progressSharePhoto: photo }];
  const result = await loadBrowserVaultExport({ authorization: createAuthorization(), fetchImpl: createExportFetch(fixture.session, records) });
  expect(JSON.parse(await result.blob.text())).toEqual({ ...fixture.replica, recordedActivities: [activity], progressShares: [share], progressSharePhoto: photo });
});

test("includes retained profile choices and paged outgoing cheers in the approved download", async () => {
  const fixture = await createBucketedExportFixture();
  runtimeMocks.decryptHostedStoragePayload.mockImplementation(async ({ envelope }) => fixture.plaintextByCiphertext.get(envelope.ciphertext));
  const healthProfile = { workingOn: [{ factor: "steps", since: "2033-02-10" }], pins: [], cover: null };
  const cheers = [{ ownerId: "fixture-a", factor: "steps" }, { ownerId: "fixture-b", factor: "bedtime" }];
  const healthWeeklyGoals = { goals: [], putOff: [], texts: "off" };
  const receipts = [{ kind: "occurrence", sequence: 2, day: "2025-03-10", standard: [0, 10, 12] }, { kind: "week_seal", sequence: 3, day: "2025-03-16", standard: [0, 33, 57] }];
  const records = [{ healthProfile }, { healthWeeklyGoals }, ...receipts.map(receipt => ({ healthTimeEntries: [receipt] })), ...cheers.map(cheer => ({ workingOnCheers: [cheer] }))];
  const result = await loadBrowserVaultExport({ authorization: createAuthorization(), fetchImpl: createExportFetch(fixture.session, records) });
  expect(JSON.parse(await result.blob.text())).toMatchObject({ healthProfile, healthWeeklyGoals, healthTimeEntries: receipts, workingOnCheers: cheers });
});

test.each([
  {
    mutate(response: Record<string, unknown>) {
      const buckets = response.metricBuckets as Record<string, unknown>;
      delete buckets["1f"];
    },
    pattern: /must contain exactly the complete export set/u,
  },
  {
    mutate(response: Record<string, unknown>) {
      const shards = response.shards as Record<string, {
        shardAad: Record<string, unknown>;
      }>;
      shards.core!.shardAad.objectKey = "replicas/different.core.json";
    },
    pattern: /AAD did not match its atomic session ref/u,
  },
])("rejects incomplete or mismatched children before unwrapping %#", async ({
  mutate,
  pattern,
}) => {
  const fixture = await createBucketedExportFixture();
  mutate(fixture.session);

  await expect(loadBrowserVaultExport({
    authorization: createAuthorization(),
    fetchImpl: createExportFetch(fixture.session),
  })).rejects.toThrow(pattern);
  expect(unwrapHostedBrowserSessionKey).not.toHaveBeenCalled();
  expect(runtimeMocks.decryptHostedStoragePayload).not.toHaveBeenCalled();
});

test.each(["ML-KEM-768", "P-256"])("Settings export decrypts a monolithic replica with %s", async (algorithm) => {
  if (algorithm === "P-256") vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new DOMException("Unsupported algorithm", "NotSupportedError"));
  const originalDecompressionStream = globalThis.DecompressionStream;
  vi.stubGlobal("DecompressionStream", undefined);
  try {
    const replica = parseBrowserVaultReplica(createReplica());
    const plaintext = new TextEncoder().encode(JSON.stringify(replica));
    const ref = {
      ...createBaseReplicaRef(),
      byteLength: plaintext.byteLength,
    };
    runtimeMocks.decryptHostedStoragePayload.mockResolvedValue(plaintext);
    const fetchImpl = createExportFetch({
      encryptedReplica: createCipherEnvelope("legacy"),
      replicaAad: createBaseAad(ref, ref.objectKey, false),
      replicaRef: ref, state: "ready",
    });

    const result = await loadBrowserVaultExport({
      authorization: createAuthorization(),
      fetchImpl,
    });

    const requestBody = JSON.parse(
      String(fetchImpl.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(requestBody.browserPublicKeyJwk).toMatchObject({ kty: algorithm === "P-256" ? "EC" : "AKP" });
    expect(requestBody.browserPublicKeyJwk).not.toHaveProperty("priv");
    expect(requestBody.browserPublicKeyJwk).not.toHaveProperty("d");
    expect(requestBody.requestedShards).toBeUndefined();
    expect(requestBody.requestedMetricBuckets).toBeUndefined();
    expect(unwrapHostedBrowserSessionKey).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.decryptHostedStoragePayload).toHaveBeenCalledWith(expect.objectContaining({ key: replicaKeyBytes }));
    expect(JSON.parse(await result.blob.text())).toEqual({ ...replica, progressShares: [] });
  } finally {
    vi.stubGlobal("DecompressionStream", originalDecompressionStream);
  }
});

test("Settings export uses P-256 on browsers without WebCrypto decapsulation", async () => {
  const { subtle } = crypto;
  const generateKey = vi.fn(subtle.generateKey.bind(subtle));
  vi.stubGlobal("crypto", { subtle: { generateKey, exportKey: subtle.exportKey.bind(subtle) } });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 }));
  try {
    await expect(loadBrowserVaultExport({ authorization: createAuthorization(), fetchImpl })).rejects.toMatchObject({ status: 403 });
    expect(generateKey).toHaveBeenCalledExactlyOnceWith({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).browserPublicKeyJwk).toMatchObject({ kty: "EC", crv: "P-256" });
  } finally { vi.unstubAllGlobals(); }
});

test("Settings export propagates key generation failures without downgrading", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const generate = vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(new DOMException("Unavailable", "OperationError"));
  try {
    await expect(loadBrowserVaultExport({ authorization: createAuthorization(), fetchImpl })).rejects.toMatchObject({ name: "OperationError" });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally { generate.mockRestore(); }
});

test("Settings export rejects a legacy plaintext length mismatch", async () => {
  const originalDecompressionStream = globalThis.DecompressionStream;
  vi.stubGlobal("DecompressionStream", undefined);
  try {
    const replica = parseBrowserVaultReplica(createReplica());
    const plaintext = new TextEncoder().encode(JSON.stringify(replica));
    const ref = {
      ...createBaseReplicaRef(),
      byteLength: plaintext.byteLength + 1,
    };
    runtimeMocks.decryptHostedStoragePayload.mockResolvedValue(plaintext);

    await expect(loadBrowserVaultExport({
      authorization: createAuthorization(),
      fetchImpl: createExportFetch({
        encryptedReplica: createCipherEnvelope("legacy"),
        replicaAad: createBaseAad(ref, ref.objectKey, false),
        replicaRef: ref,
        state: "ready",
      }),
    })).rejects.toThrow(/length did not match its session ref/u);

    expect(unwrapHostedBrowserSessionKey).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.decryptHostedStoragePayload).toHaveBeenCalledTimes(1);
  } finally {
    vi.stubGlobal("DecompressionStream", originalDecompressionStream);
  }
});

test("Settings export stays independent of interactive query-client construction", async () => {
  const source = await readFile(
    new URL("../src/lib/browser-vault/export.ts", import.meta.url),
    "utf8",
  );

  expect(source).not.toMatch(
    /createBrowserVault(?:Loaded|Route)?QueryClient|loadBrowserVaultReplica/u,
  );
  expect(source).not.toMatch(
    /assembleBrowserVaultReplicaShards|BrowserVaultMetricBucketShards/u,
  );
});

async function createBucketedExportFixture() {
  const replica = parseBrowserVaultReplica(createReplica());
  const shardSet = await splitBrowserVaultReplica(replica);
  const ref = createBucketedReplicaRef(shardSet);
  const plaintextByCiphertext = new Map<string, Uint8Array>();
  const shards = {
    core: createEncryptedShard(
      "core",
      shardSet.core,
      ref,
      plaintextByCiphertext,
    ),
    labs: createEncryptedShard(
      "labs",
      shardSet.labs,
      ref,
      plaintextByCiphertext,
    ),
    metricsIndex: createEncryptedShard(
      "metricsIndex",
      shardSet.metrics,
      ref,
      plaintextByCiphertext,
    ),
  };
  const metricBuckets = Object.fromEntries(
    BROWSER_VAULT_METRIC_BUCKET_IDS.map((bucketId) => [
      bucketId,
      createEncryptedMetricBucket(
        bucketId,
        shardSet.metricBuckets[bucketId],
        ref,
        plaintextByCiphertext,
      ),
    ]),
  );

  return {
    plaintextByCiphertext,
    replica,
    session: {
      deviceSyncImportPending: true,
      freshness: "stale",
      metricBuckets,
      refreshPending: true,
      replicaRef: ref,
      shards,
      state: "ready",
      workspaceVersion: "7",
    },
  };
}

function createBucketedReplicaRef(
  shardSet: Awaited<ReturnType<typeof splitBrowserVaultReplica>>,
) {
  const ref = createBaseReplicaRef();
  const childRef = (objectKey: string, value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    return {
      byteLength: bytes.byteLength,
      contentEncoding: "identity" as const,
      encodedByteLength: bytes.byteLength,
      objectKey,
    };
  };
  return {
    ...ref,
    metricBuckets: {
      bucketCount: HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT,
      buckets: Object.fromEntries(BROWSER_VAULT_METRIC_BUCKET_IDS.map((bucketId) => [
        bucketId,
        childRef(
          `replicas/export.metric.${bucketId}.json`,
          shardSet.metricBuckets[bucketId],
        ),
      ])),
      schema: HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA,
    },
    shards: {
      core: childRef("replicas/export.core.json", shardSet.core),
      labs: childRef("replicas/export.labs.json", shardSet.labs),
      metricsIndex: childRef(
        "replicas/export.metrics-index.json",
        shardSet.metrics,
      ),
      schema: HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA,
    },
  };
}

function createEncryptedShard(
  shard: "core" | "labs" | "metricsIndex",
  value: unknown,
  ref: ReturnType<typeof createBucketedReplicaRef>,
  plaintextByCiphertext: Map<string, Uint8Array>,
) {
  const ciphertext = `shard:${shard}`;
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  plaintextByCiphertext.set(ciphertext, plaintext);
  const childRef = ref.shards[shard];
  return {
    encryptedShard: createCipherEnvelope(ciphertext),
    shardAad: {
      ...createBaseAad(ref, childRef.objectKey, true),
      byteLength: childRef.byteLength,
      contentEncoding: childRef.contentEncoding,
      encodedByteLength: childRef.encodedByteLength,
      shard,
      shardSchema: shard === "core"
        ? "murph.browser-vault-replica.core.v1"
        : shard === "labs"
          ? "murph.browser-vault-replica.labs.v1"
          : "murph.browser-vault-replica.metrics-index.v1",
      shardSetRefSchema: HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA,
    },
  };
}

function createEncryptedMetricBucket(
  bucketId: (typeof BROWSER_VAULT_METRIC_BUCKET_IDS)[number],
  value: unknown,
  ref: ReturnType<typeof createBucketedReplicaRef>,
  plaintextByCiphertext: Map<string, Uint8Array>,
) {
  const ciphertext = `bucket:${bucketId}`;
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  plaintextByCiphertext.set(ciphertext, plaintext);
  const childRef = ref.metricBuckets.buckets[bucketId];
  return {
    encryptedMetricBucket: createCipherEnvelope(ciphertext),
    metricBucketAad: {
      ...createBaseAad(ref, childRef.objectKey, true),
      byteLength: childRef.byteLength,
      contentEncoding: childRef.contentEncoding,
      encodedByteLength: childRef.encodedByteLength,
      metricBucketCount: HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT,
      metricBucketId: bucketId,
      metricBucketSchema: "murph.browser-vault-replica.metric-bucket.v1",
      metricBucketSetRefSchema:
        HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA,
    },
  };
}

function createBaseReplicaRef() {
  return {
    byteLength: 1024,
    dataVersion: "data-version",
    generatedAt: "2026-08-13T12:00:00.000Z",
    generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
    keyId: "browser-vault-replica:test",
    objectKey: "replicas/export.json",
    replicaSchema: BROWSER_VAULT_REPLICA_SCHEMA,
    runtimeRootKeyId: "runtime-root-key:test",
    schema: "murph.hosted-browser-vault-replica-ref.v1" as const,
    sourceBundleHash: "source-bundle-hash",
  };
}

function createBaseAad(
  ref: ReturnType<typeof createBaseReplicaRef>,
  objectKey: string,
  includeReplicaTime: boolean,
) {
  return {
    dataVersion: ref.dataVersion,
    ...(includeReplicaTime
      ? { generatedAt: ref.generatedAt, generation: ref.generation }
      : {}),
    objectKey,
    purpose: "browser-vault-replica",
    runtimeRootKeyId: ref.runtimeRootKeyId,
    schema: BROWSER_VAULT_REPLICA_SCHEMA,
    sourceBundleHash: ref.sourceBundleHash,
    userId: "member_123",
  };
}

function createExportFetch(
  session: Record<string, unknown> & { replicaRef: { keyId: string } },
  records: readonly unknown[] = [],
) {
  return vi.fn<typeof fetch>(async (_url, init) => {
    const { browserPublicKeyJwk } = JSON.parse(String(init?.body));
    const replicaKeyEnvelope = await wrapHostedBrowserSessionKey({
      keyBytes: replicaKeyBytes,
      keyId: session.replicaRef.keyId,
      publicKeyJwk: browserPublicKeyJwk,
      purpose: "browser-vault-replica",
      userId: "member_123",
    });
    const ready = { ...session, replicaKeyEnvelope };
    if (!records.length) return jsonResponse(ready);
    const body = [ready, ...records].map(record => JSON.stringify(record)).join("\n") + "\n";
    const encoded = new TextEncoder().encode(body);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoded.slice(0, 37));
      controller.enqueue(encoded.slice(37));
      controller.close();
    } }));
  });
}

function createCipherEnvelope(ciphertext: string) {
  return {
    algorithm: "AES-GCM",
    ciphertext,
    iv: "cipher-iv",
    keyId: "browser-vault-replica:test",
    schema: "murph.hosted-cipher.v1",
    scope: "browser-vault-replica",
  };
}

function createAuthorization() {
  return {
    method: "passkey" as const,
    assertion: { id: "synthetic-passkey", rawId: "synthetic-passkey", type: "public-key" as const, clientExtensionResults: {}, response: { authenticatorData: "synthetic", clientDataJSON: "synthetic", signature: "synthetic" } },
    token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json; charset=utf-8" },
    status: 200,
  });
}

function createReplica(): BrowserVaultReplica {
  return {
    assistantSummary: {
      highlights: ["A compact core summary."],
      latestDate: "2026-08-12",
    },
    entities: [],
    experimentOutcomes: [createExportOutcome()],
    generatedAt: "2026-08-13T12:00:00.000Z",
    generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
    hasLabBiomarkers: false,
    labResultRows: [],
    metricGoalProgressRows: [],
    metricRows: [
      createMetricRow("estimated-vo2-max", 1),
      createMetricRow("lowest-spo2", 2),
      createMetricRow("resting-heart-rate", 3),
      createMetricRow("spo2", 4),
    ],
    metricSelectionRows: [],
    policy: {
      bodyPreviewChars: 280,
      excludedFamilies: ["audit"],
      id: BROWSER_VAULT_REPLICA_POLICY_ID,
      includedFamilies: ["journal"],
      metricLookbackDays: 365,
    },
    schema: BROWSER_VAULT_REPLICA_SCHEMA,
    searchRows: [],
    source: {
      dataVersion: "data-version",
      sourceBundleHash: "source-bundle-hash",
    },
    sourceHealthRows: [],
    timelineRows: [],
    weeklySampleSummaries: [],
  };
}

function createMetricRow(
  metricKey: string,
  sequence: number,
): BrowserVaultReplica["metricRows"][number] {
  return {
    biomarkerKey: null,
    comparator: null,
    confidence: "high",
    context: { preserved: true, sequence },
    date: `2026-08-${String(8 + sequence).padStart(2, "0")}`,
    grain: "day",
    id: `metric-row-${sequence}`,
    metricKey,
    observedAt: `2026-08-${String(8 + sequence).padStart(2, "0")}T09:00:00.000Z`,
    pointIds: [`point-${sequence}`],
    recordIds: [`record-${sequence}`],
    rowSchema: "murph.browser-vault.metric-row.v1",
    sourceFamily: "sample",
    sourceKind: "activity-summary",
    sourceLabel: "Device",
    statistic: "value",
    unit: "count",
    value: sequence,
    valueLabel: null,
  };
}

function createExportOutcome(): NonNullable<BrowserVaultReplica["experimentOutcomes"]>[number] {
  return {
    adherenceSummary: {
      completedSessions: 1,
      minimumUsefulSessions: 1,
      status: "met_target",
      targetSessions: 1,
    },
    asOf: "2026-08-12",
    commonsProtocolRef: null,
    conclusion: {
      caveats: [],
      headline: "Saved export result",
      plainLanguage: "The complete export preserves the saved result.",
    },
    confidence: { level: "medium", reasons: ["Saved evidence."] },
    confounders: [],
    experiment: {
      id: "exp_01ARZ3NDEKTSV4RRFFQ69G5FA6",
      slug: "saved-export-result",
      status: "completed",
      title: "Saved export result",
    },
    generatedAt: "2026-08-13T12:00:00.000Z",
    metricResults: [],
    outcomeId: "outcome-export-result",
    protocolRef: null,
    schemaVersion: "murph.experiment-outcome.v1",
    windows: {
      baselineEnd: "2026-08-11",
      baselineStart: "2026-08-11",
      interventionEnd: "2026-08-12",
      interventionStart: "2026-08-12",
    },
  };
}
