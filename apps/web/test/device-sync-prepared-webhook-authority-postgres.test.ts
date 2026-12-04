import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";

import type { PrismaClient } from "@prisma/client";
import {
  createDeviceWebhookTransportPrivateKeyring,
  DEVICE_WEBHOOK_QUEUE_PAYLOAD_SCHEMA,
  DEVICE_WEBHOOK_TRANSPORT_USER_ID,
  openDeviceWebhookQueueEnvelope,
  sealDeviceWebhookQueueEnvelope,
  type DeviceWebhookQueuePayloadV1,
} from "@murphai/cloudflare-hosted-control/device-webhook-queue";
import {
  createDeviceSyncRegistry,
} from "@murphai/device-syncd/public-ingress";
import { createConfiguredDeviceSyncRegistryFromConfigs } from "@murphai/device-syncd/config";
import { buildJunctionProviderSourceInstanceKey } from "@murphai/device-syncd/connect-config";
import { deviceSyncError } from "@murphai/device-syncd/errors";
import {
  DEVICE_SYNC_SOURCE_DISCONNECT_IN_PROGRESS_ERROR_CODE,
} from "@murphai/device-syncd/public-account";
import {
  addJunctionExtendedTimeseriesHistoryBackfillCoverage,
  hasJunctionExtendedTimeseriesHistoryBackfillCoverage,
  JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS,
  resolveJunctionExtendedTimeseriesHistoryBackfillVersion,
} from "@murphai/device-syncd/junction-historical-backfill-progress";
import type { PreparedDeviceSyncWebhookV1 } from "@murphai/device-syncd/prepared-webhook";
import type { DeviceSyncRegistry } from "@murphai/device-syncd/types";
import {
  buildHostedSecureBoxAad,
  sealHostedSecureBox,
  unwrapHostedDomainRootKeyForRecipient,
} from "@murphai/runtime-state";
import { describe, expect, it, vi } from "vitest";

import type { HostedDeviceSyncControlPlaneContext } from "@/src/lib/device-sync/control-plane-context";
import {
  mapHostedConnectionRecord,
  PrismaDeviceSyncControlPlaneStore,
} from "@/src/lib/device-sync/prisma-store";
import { HostedDeviceSyncPublicIngressService } from "@/src/lib/device-sync/public-ingress-service";
import { admitHostedDeviceWebhookBatch } from "@/src/lib/device-sync/webhook-batch";
import {
  beginHostedDeviceSyncConnectionSourceReconnect,
  captureHostedDeviceSyncConnectionSourceReconnect,
  disconnectHostedDeviceSyncConnectionSource,
} from "@/src/lib/device-sync/wake-service";
import { HostedDeviceSyncWebhookAdminService } from "@/src/lib/device-sync/webhook-admin-service";
import { provisionActiveHostedDomainRootEnvelopeForUserOnly } from "@/src/lib/hosted-crypto/domain-root-store";
import { setHostedSecureBoxStringTestCodecForTests } from "@/src/lib/hosted-crypto/secure-box";
import { readHostedMailboxWakeByItemId } from "@/src/lib/hosted-mailbox/store";
import { runHostedPreferenceHandoffSweeper } from "@/src/lib/hosted-orchestration/preference-handoff-sweeper";
import { revokeHostedConsentScope } from "@/src/lib/legal/consent";
import { createPrismaClient } from "@/src/lib/prisma";
import { jsonError } from "@/src/lib/device-sync/http";

const runtimeMocks = vi.hoisted(() => ({
  signalHostedDeviceSyncMailboxRuntime: vi.fn(async () => ({
    signalAccepted: true as const,
    workflowId: "hosted-user-runtime:test",
  })),
}));

vi.mock("@/src/lib/hosted-orchestration/signal-runtime", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/src/lib/hosted-orchestration/signal-runtime")
  >()),
  signalHostedDeviceSyncMailboxRuntime: runtimeMocks.signalHostedDeviceSyncMailboxRuntime,
}));

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const runPostgresProof = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
const junctionWebhookSecret = "whsec_d2ViaG9vay10ZXN0LXNlY3JldA==";
const connectionCodec = {
  decrypt: (value: string) => value.replace(/^enc:/u, ""),
  encrypt: (value: string) => `enc:${value}`,
  keyVersion: "v1",
};

if (
  runPostgresProof
  && (!databaseUrl || !isClearlyLocalPostgresUrl(databaseUrl))
) {
  throw new Error(
    "The prepared device-webhook authority proof requires a local DATABASE_URL.",
  );
}

type Fixture = {
  connectionId: string;
  externalAccountId: string;
  memberId: string;
  observer: PrismaClient;
  prisma: PrismaClient;
  receivedAt: Date;
  restoreCryptoEnvironment: () => void;
  sourceId: string;
  store: PrismaDeviceSyncControlPlaneStore;
  traceIds: string[];
};

function createVoidDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

async function createFixture(input: {
  setupPhase?: "pending_link" | "source_confirmed";
  sourceLastErrorCode: string | null;
  sourceProviderSlug?: string;
}): Promise<Fixture> {
  const suffix = randomUUID().replaceAll("-", "");
  const restoreCryptoEnvironment = configureLocalCryptoForTest();
  const memberId = `member_prepared_webhook_authority_${suffix}`;
  const externalAccountId = `junction_prepared_webhook_${suffix}`;
  const receivedAt = new Date();
  const connectedAt = new Date(receivedAt.getTime() - 120_000).toISOString();
  const sourceObservedAt = new Date(receivedAt.getTime() - 60_000).toISOString();
  const setupPhase = input.setupPhase ?? "source_confirmed";
  const sourceProviderSlug = input.sourceProviderSlug ?? "apple_health_kit";
  const prisma = createPrismaClient({ databaseUrl, poolMax: 3 });
  const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
  const store = new PrismaDeviceSyncControlPlaneStore({
    codec: connectionCodec,
    prisma,
    providerAccountBlindIndexKey: Buffer.alloc(32, 17),
  });

  setHostedSecureBoxStringTestCodecForTests({
    decrypt: (codecInput) => codecInput.value,
    encrypt: (codecInput) => codecInput.value,
  });
  runtimeMocks.signalHostedDeviceSyncMailboxRuntime.mockClear();
  await prisma.hostedMember.create({ data: { id: memberId } });
  await provisionActiveHostedDomainRootEnvelopeForUserOnly({
    domain: "ingress",
    prisma,
    reason: "prepared-webhook-authority-test",
    userId: memberId,
  });
  await prisma.hostedConsentGrant.create({
    data: {
      createdAt: receivedAt,
      documentVersionsJson: {},
      grantedAt: receivedAt,
      memberId,
      scope: "launch.health-data",
      source: "prepared-webhook-authority-test",
      status: "granted",
      updatedAt: receivedAt,
    },
  });
  const connection = await store.upsertConnection({
    connectedAt,
    credential: {
      kind: "provider_config",
      providerConfigKey: "junction",
    },
    displayName: "Junction",
    existingAccountPolicy: "replace",
    externalAccountId,
    metadata: {},
    nextReconcileAt: null,
    ownerId: memberId,
    provider: "junction",
    scopes: [],
    setupExpiresAt: setupPhase === "pending_link"
      ? new Date(receivedAt.getTime() + 30 * 60_000).toISOString()
      : null,
    setupPhase,
    status: "active",
  });
  const sourceInstanceKey = buildJunctionProviderSourceInstanceKey({
    connectionId: connection.id,
    sourceProviderSlug,
  });
  if (!sourceInstanceKey) {
    throw new Error("Expected a Junction source instance key.");
  }
  const source = await store.upsertConnectionSource({
    connectionId: connection.id,
    firstSeenAt: sourceObservedAt,
    lastDataAt: null,
    lastErrorCode: input.sourceLastErrorCode,
    lastErrorMessage: null,
    lastSeenAt: sourceObservedAt,
    sourceInstanceKey,
    sourceProviderSlug,
    status: "disconnected",
  });

  return {
    connectionId: connection.id,
    externalAccountId,
    memberId,
    observer,
    prisma,
    receivedAt,
    restoreCryptoEnvironment,
    sourceId: source.id,
    store,
    traceIds: [],
  };
}

function createJunctionRegistry(
  fetchImpl: typeof fetch,
): DeviceSyncRegistry {
  return createConfiguredDeviceSyncRegistryFromConfigs({
    junction: {
      apiKey: "sk_us_test_123",
      clientUserIdSecret: "prepared-webhook-client-user-secret",
      environment: "sandbox",
      fetchImpl,
      region: "us",
      webhookSecret: junctionWebhookSecret,
    },
  });
}

function createIngressService(input: {
  headers: Headers;
  provider?: string;
  registry: DeviceSyncRegistry;
  store: PrismaDeviceSyncControlPlaneStore;
}): HostedDeviceSyncPublicIngressService {
  const request = new Request(
    `https://control.example.test/api/device-sync/webhooks/${input.provider ?? "junction"}`,
    {
      headers: input.headers,
      method: "POST",
    },
  );
  const context: HostedDeviceSyncControlPlaneContext = {
    allowedReturnOrigins: ["https://control.example.test"],
    env: {
      allowedMutationOrigins: ["https://control.example.test"],
      allowedReturnOrigins: ["https://control.example.test"],
      isProduction: false,
      publicBaseUrl: "https://control.example.test/api/device-sync",
      routingIndexKey: Buffer.alloc(32, 19),
      trustedUserAssertionHeader: "x-hosted-user-assertion",
      trustedUserSignatureHeader: "x-hosted-user-signature",
      trustedUserSigningSecret: null,
    },
    publicIngressBaseUrl: "https://control.example.test/api/device-sync",
    publicIngressBaseUrlSource: "configured",
    request,
    store: input.store,
  };

  return new HostedDeviceSyncPublicIngressService(
    context,
    new HostedDeviceSyncWebhookAdminService(context),
    input.registry,
  );
}

function signJunctionWebhook(input: {
  body: Record<string, unknown>;
  messageId: string;
  receivedAt: Date;
}): { headers: Headers; rawBody: Buffer } {
  const timestamp = Math.floor(input.receivedAt.getTime() / 1_000).toString();
  const rawBody = Buffer.from(JSON.stringify(input.body));
  const key = Buffer.from(
    junctionWebhookSecret.slice("whsec_".length),
    "base64",
  );
  const signature = createHmac("sha256", key)
    .update(Buffer.concat([
      Buffer.from(`${input.messageId}.${timestamp}.`),
      rawBody,
    ]))
    .digest("base64");

  return {
    headers: new Headers({
      "svix-id": input.messageId,
      "svix-signature": `v1,${signature}`,
      "svix-timestamp": timestamp,
    }),
    rawBody,
  };
}

async function prepareRegistration(input: {
  eventType?: "provider.connection.created" | "provider.connection.updated";
  fixture: Fixture;
  receivedAt?: Date;
  registry: DeviceSyncRegistry;
  sourceProviderSlug?: string;
}): Promise<PreparedDeviceSyncWebhookV1> {
  const eventType = input.eventType ?? "provider.connection.updated";
  const receivedAt = input.receivedAt ?? input.fixture.receivedAt;
  const sourceProviderSlug = input.sourceProviderSlug ?? "apple_health_kit";
  const signed = signJunctionWebhook({
    body: {
      data: eventType === "provider.connection.created"
        ? {
            provider: {
              name: sourceProviderSlug,
              slug: sourceProviderSlug,
            },
            user_id: input.fixture.externalAccountId,
          }
        : {
            provider: sourceProviderSlug,
            updated_at: receivedAt.toISOString(),
          },
      event_type: eventType,
      user_id: input.fixture.externalAccountId,
    },
    messageId: `msg_prepared_authority_${randomUUID().replaceAll("-", "")}`,
    receivedAt,
  });
  const service = createIngressService({
    headers: signed.headers,
    registry: input.registry,
    store: input.fixture.store,
  });
  const prepared = await service.prepareWebhookForDurableEnqueue(
    "junction",
    signed.rawBody,
    receivedAt,
  );
  input.fixture.traceIds.push(prepared.traceId);
  return prepared;
}

async function prepareDailyData(input: {
  eventAt?: Date;
  fixture: Fixture;
  messageId?: string;
  receivedAt?: Date;
  registry: DeviceSyncRegistry;
  sourceProviderSlug: string;
}): Promise<PreparedDeviceSyncWebhookV1> {
  const eventAt = input.eventAt ?? input.fixture.receivedAt;
  const receivedAt = input.receivedAt ?? input.fixture.receivedAt;
  const signed = signJunctionWebhook({
    body: {
      data: {
        data: [{
          end: eventAt.toISOString(),
          start: new Date(eventAt.getTime() - 60_000).toISOString(),
          unit: "count",
          value: 321,
        }],
        source: {
          provider: input.sourceProviderSlug,
          type: "watch",
        },
        user_id: input.fixture.externalAccountId,
      },
      event_type: "daily.data.steps.created",
      user_id: input.fixture.externalAccountId,
    },
    messageId: input.messageId
      ?? `msg_prepared_daily_${randomUUID().replaceAll("-", "")}`,
    receivedAt,
  });
  const service = createIngressService({
    headers: signed.headers,
    registry: input.registry,
    store: input.fixture.store,
  });
  const prepared = await service.prepareWebhookForDurableEnqueue(
    "junction",
    signed.rawBody,
    receivedAt,
  );
  input.fixture.traceIds.push(prepared.traceId);
  return prepared;
}

async function prepareTimestampLessDailyHint(input: {
  fixture: Fixture;
  messageId?: string;
  objectId?: string;
  receivedAt: Date;
  registry: DeviceSyncRegistry;
  sourceProviderSlug: string;
}): Promise<PreparedDeviceSyncWebhookV1> {
  const signed = signJunctionWebhook({
    body: {
      data: {
        id: input.objectId ?? `sleep-hint-${randomUUID().replaceAll("-", "")}`,
        source: {
          provider: input.sourceProviderSlug,
          type: "watch",
        },
        user_id: input.fixture.externalAccountId,
      },
      event_type: "daily.data.sleep.created",
      user_id: input.fixture.externalAccountId,
    },
    messageId: input.messageId
      ?? `msg_prepared_daily_hint_${randomUUID().replaceAll("-", "")}`,
    receivedAt: input.receivedAt,
  });
  const service = createIngressService({
    headers: signed.headers,
    registry: input.registry,
    store: input.fixture.store,
  });
  const prepared = await service.prepareWebhookForDurableEnqueue(
    "junction",
    signed.rawBody,
    input.receivedAt,
  );
  input.fixture.traceIds.push(prepared.traceId);
  return prepared;
}

function queuePreparedWebhook(
  preparedWebhook: PreparedDeviceSyncWebhookV1,
): DeviceWebhookQueuePayloadV1 {
  return {
    preparedWebhook,
    schema: DEVICE_WEBHOOK_QUEUE_PAYLOAD_SCHEMA,
    transportId: randomUUID(),
  };
}

async function openRetainedQueueEntry(preparedWebhook: PreparedDeviceSyncWebhookV1) {
  const keys = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { format: "jwk" },
    publicKeyEncoding: { format: "jwk" },
  });
  const recipientKeyId = "automation:retained-fixture";
  const envelope = await sealDeviceWebhookQueueEnvelope({
    env: "test", preparedWebhook, recipientKeyId, recipientPublicJwk: keys.publicKey,
  });
  // Today's writer projects away the legacy field before sealing. Seal its V1
  // plaintext directly to model ciphertext that was already on the queue.
  const { domain, lane, rootKeyId, scope } = envelope.encryptedPayload;
  const rootKey = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: keys.privateKey, wrap: envelope.rootKeyWrap });
  const valueHash = createHash("sha256").update(preparedWebhook.externalAccountId).digest("hex");
  const legacyDiagnostic = {
    candidates: [{ kind: "external_account_id", path: "$.user_id", selected: true, valueHash }],
    selectedExternalAccountIdHash: valueHash,
    selectedPath: "$.user_id",
  };
  try {
    envelope.encryptedPayload = await sealHostedSecureBox({
      aad: buildHostedSecureBoxAad({
        domain, lane, scope, purpose: "device-webhook-queue-transport", userId: DEVICE_WEBHOOK_TRANSPORT_USER_ID,
      }),
      domain, lane, rootKey, rootKeyId, scope,
      plaintext: new TextEncoder().encode(JSON.stringify({
        schema: DEVICE_WEBHOOK_QUEUE_PAYLOAD_SCHEMA,
        transportId: envelope.transportId,
        preparedWebhook: { ...preparedWebhook, externalAccountDiagnostic: legacyDiagnostic },
      })),
    });
  } finally {
    rootKey.fill(0);
  }
  return openDeviceWebhookQueueEnvelope({
    env: "test", envelope,
    privateKeyring: createDeviceWebhookTransportPrivateKeyring({ activePrivateJwk: keys.privateKey, activeRecipientKeyId: recipientKeyId }),
  });
}

async function expectNoWebhookEffects(
  fixture: Fixture,
  input: {
    connectionUpdatedAt: Date;
    expectedSource: {
      lastDataAt: Date | null;
      lastErrorCode: string | null;
      lastErrorMessage: string | null;
      lastSeenAt: Date;
      status: string;
      updatedAt: Date;
    };
    traceId: string;
  },
): Promise<void> {
  await expect(fixture.prisma.deviceWebhookTrace.findUniqueOrThrow({
    select: {
      claimToken: true,
      processingExpiresAt: true,
      status: true,
    },
    where: {
      provider_traceId: {
        provider: "junction",
        traceId: input.traceId,
      },
    },
  })).resolves.toEqual({
    claimToken: null,
    processingExpiresAt: null,
    status: "processed",
  });
  await expect(fixture.prisma.deviceConnection.findUniqueOrThrow({
    select: { lastWebhookAt: true, updatedAt: true },
    where: { id: fixture.connectionId },
  })).resolves.toEqual({
    lastWebhookAt: null,
    updatedAt: input.connectionUpdatedAt,
  });
  await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
    select: {
      lastDataAt: true,
      lastErrorCode: true,
      lastErrorMessage: true,
      lastSeenAt: true,
      status: true,
      updatedAt: true,
    },
    where: { id: fixture.sourceId },
  })).resolves.toEqual(input.expectedSource);
  await expect(fixture.prisma.deviceSyncDirtyConnection.count({
    where: { connectionId: fixture.connectionId },
  })).resolves.toBe(0);
  await expect(fixture.prisma.deviceSyncDirtyPayload.count({
    where: { connectionId: fixture.connectionId },
  })).resolves.toBe(0);
  await expect(fixture.prisma.deviceSyncSignal.count({
    where: { connectionId: fixture.connectionId },
  })).resolves.toBe(0);
  await expect(fixture.prisma.hostedMailboxItem.count({
    where: { userId: fixture.memberId },
  })).resolves.toBe(0);
}

async function cleanupFixture(fixture: Fixture): Promise<void> {
  await fixture.prisma.deviceWebhookTrace.deleteMany({
    where: {
      provider: "junction",
      traceId: { in: fixture.traceIds },
    },
  });
  await fixture.prisma.deviceOauthSession.deleteMany({
    where: { userId: fixture.memberId },
  });
  await fixture.prisma.hostedMember.deleteMany({
    where: { id: fixture.memberId },
  });
  await Promise.all([
    fixture.observer.$disconnect(),
    fixture.prisma.$disconnect(),
  ]);
  setHostedSecureBoxStringTestCodecForTests(null);
  fixture.restoreCryptoEnvironment();
}

async function readSourceEstablishmentJobs(fixture: Fixture) {
  const mailboxItems = await fixture.prisma.hostedMailboxItem.findMany({
    orderBy: { createdAt: "asc" },
    select: { id: true },
    where: { userId: fixture.memberId },
  });
  const wakes = await Promise.all(mailboxItems.map((item) =>
    readHostedMailboxWakeByItemId({
      mailboxItemId: item.id,
      prisma: fixture.prisma,
    })
  ));
  const sourceWake = wakes.find((wake) =>
    wake?.kind === "device-sync.wake" && wake.reason === "connected"
  );
  if (!sourceWake || sourceWake.kind !== "device-sync.wake") {
    throw new TypeError("Expected source-establishment mailbox work.");
  }
  return sourceWake.hint?.jobs ?? [];
}

function historyCoverageVersion(resource: string): number {
  const version = resolveJunctionExtendedTimeseriesHistoryBackfillVersion(resource);
  if (version === null) {
    throw new TypeError(`Expected an extended-history version for ${resource}.`);
  }
  return version;
}

function addHistoryCoverage(
  metadata: Record<string, unknown>,
  providerSlug: string,
  resource: string,
  version: number,
): Record<string, unknown> {
  const update = addJunctionExtendedTimeseriesHistoryBackfillCoverage({
    metadata,
    providerSlug,
    resource,
    version,
  });
  if (!update) {
    throw new TypeError("Expected representable Junction history coverage.");
  }
  return { ...metadata, [update.metadataKey]: update.value };
}

describe.skipIf(!runPostgresProof)(
  "prepared device-webhook authority revalidation (real PostgreSQL)",
  () => {
    it.each(["before_commit", "after_commit"] as const)(
      "redelivers a server failure %s without duplicating durable webhook effects",
      async (failurePoint) => {
        const fixture = await createFixture({ sourceLastErrorCode: null, sourceProviderSlug: "garmin" });
        const registry = createJunctionRegistry(async () => {
          throw new Error("An established source must not fetch provider state.");
        });
        vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await fixture.prisma.deviceConnectionSource.update({
            where: { id: fixture.sourceId }, data: { status: "connected" },
          });
          const prepared = await prepareDailyData({ fixture, registry, sourceProviderSlug: "garmin" });
          const service = createIngressService({ headers: new Headers(), registry, store: fixture.store });
          const failure = new TypeError("Synthetic admission failure.");
          if (failurePoint === "before_commit") {
            // Signal insertion follows dirty payload/receipt/trace writes in
            // the same transaction. All of those writes must roll back.
            vi.spyOn(fixture.store, "createSignal").mockRejectedValueOnce(failure);
          } else {
            const lock = fixture.store.withHealthDataAdmissionLock.bind(fixture.store);
            let failed = false;
            vi.spyOn(fixture.store, "withHealthDataAdmissionLock").mockImplementation(async (...args) => {
              const result = await lock(...args);
              const trace = await fixture.observer.deviceWebhookTrace.findUnique({
                where: { provider_traceId: { provider: "junction", traceId: prepared.traceId } },
              });
              if (!failed && trace?.status === "processed") {
                failed = true;
                throw failure;
              }
              return result;
            });
          }
          await expect(service.handlePreparedWebhook(prepared)).rejects.toBe(failure);
          expect(jsonError(failure).status).toBe(500);
          const where = { connectionId: fixture.connectionId };
          if (failurePoint === "before_commit") {
            expect(await fixture.prisma.deviceSyncDirtyConnection.count({ where })).toBe(0);
            expect(await fixture.prisma.deviceSyncDirtyPayload.count({ where })).toBe(0);
            expect(await fixture.prisma.deviceSyncSignal.count({ where })).toBe(0);
            expect(await fixture.prisma.hostedMailboxItem.count({ where: { userId: fixture.memberId } })).toBe(0);
          }
          const replay = createIngressService({ headers: new Headers(), registry, store: fixture.store });
          await expect(replay.handlePreparedWebhook(prepared)).resolves.toMatchObject({
            accepted: true, duplicate: failurePoint === "after_commit",
          });
          const dirty = await fixture.prisma.deviceSyncDirtyConnection.findUniqueOrThrow({ where });
          expect(dirty.dirtyRevision).toBe(1n);
          expect(dirty.eventCount).toBe(1n);
          expect(await fixture.prisma.deviceSyncDirtyPayload.count({ where })).toBe(1);
          expect(await fixture.prisma.deviceSyncSignal.count({ where })).toBe(1);
          const mailboxCount = await fixture.prisma.hostedMailboxItem.count({ where: { userId: fixture.memberId } });
          // A second resend models a lost successful HTTP response. It must
          // observe the processed trace even through a fresh service instance.
          await expect(replay.handlePreparedWebhook(prepared)).resolves.toMatchObject({ duplicate: true });
          expect(await fixture.prisma.deviceSyncDirtyConnection.findUniqueOrThrow({ where })).toEqual(dirty);
          expect(await fixture.prisma.deviceSyncDirtyPayload.count({ where })).toBe(1);
          expect(await fixture.prisma.deviceSyncSignal.count({ where })).toBe(1);
          expect(await fixture.prisma.hostedMailboxItem.count({ where: { userId: fixture.memberId } })).toBe(mailboxCount);
        } finally {
          vi.restoreAllMocks();
          await cleanupFixture(fixture);
        }
      },
    );

    it("admits a retained encrypted empty Junction webhook and suppresses redelivery without runtime work", async () => {
      const fixture = await createFixture({
        setupPhase: "pending_link",
        sourceLastErrorCode: null,
        sourceProviderSlug: "google_health",
      });
      const providerFetch = vi.fn(async () => {
        throw new Error("An empty webhook must not read provider state.");
      });
      const registry = createJunctionRegistry(providerFetch);
      try {
        const connectionBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { nextReconcileAt: true, updatedAt: true },
          where: { id: fixture.connectionId },
        });
        const expectedSource = await fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            status: true,
            updatedAt: true,
          },
          where: { id: fixture.sourceId },
        });
        const signed = signJunctionWebhook({
          body: {
            event_type: "provider.device.updated",
            user_id: fixture.externalAccountId,
            data: { provider: "google_health", type: "activity" },
          },
          messageId: `msg_no_work_${randomUUID()}`,
          receivedAt: fixture.receivedAt,
        });
        const service = createIngressService({ headers: signed.headers, registry, store: fixture.store });
        const prepared = await service.prepareWebhookForDurableEnqueue(
          "junction", signed.rawBody, fixture.receivedAt,
        );
        fixture.traceIds.push(prepared.traceId);
        expect(prepared.jobs).toEqual([]);

        const retained = await openRetainedQueueEntry(prepared);
        expect(retained.preparedWebhook).toEqual(prepared);
        expect(retained.preparedWebhook).not.toHaveProperty("externalAccountDiagnostic");
        const result = await admitHostedDeviceWebhookBatch({
          entries: [retained, queuePreparedWebhook(prepared)],
          handle: (entry) => service.handlePreparedWebhook(entry.preparedWebhook),
        });
        expect(result.entries.map((entry) => entry.disposition)).toEqual(["accepted", "duplicate"]);
        await expectNoWebhookEffects(fixture, {
          connectionUpdatedAt: connectionBefore.updatedAt,
          expectedSource,
          traceId: prepared.traceId,
        });
        await expect(fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { nextReconcileAt: true },
          where: { id: fixture.connectionId },
        })).resolves.toEqual({ nextReconcileAt: connectionBefore.nextReconcileAt });
        expect(providerFetch).not.toHaveBeenCalled();
        expect(runtimeMocks.signalHostedDeviceSyncMailboxRuntime).not.toHaveBeenCalled();
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("keeps a reconstructed Junction source retryable until live provider proof succeeds", async () => {
      const sourceProviderSlug = "apple_health_kit";
      const fixture = await createFixture({ sourceLastErrorCode: null });
      const sourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug,
      });
      if (!sourceInstanceKey) {
        throw new TypeError("Expected a canonical Junction source identity.");
      }
      let providerStatus: "connected" | "unknown" = "unknown";
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [{ slug: sourceProviderSlug, status: providerStatus }],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);

      try {
        await fixture.prisma.deviceConnectionSource.delete({
          where: { id: fixture.sourceId },
        });
        const prepared = await prepareRegistration({ fixture, registry });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });
        const connectionBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            lastWebhookAt: true,
            setupExpiresAt: true,
            setupPhase: true,
            updatedAt: true,
          },
          where: { id: fixture.connectionId },
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).rejects.toMatchObject({
          code: "WEBHOOK_SOURCE_NOT_READY",
          retryable: true,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            lastWebhookAt: true,
            setupExpiresAt: true,
            setupPhase: true,
            updatedAt: true,
          },
          where: { id: fixture.connectionId },
        })).resolves.toEqual(connectionBefore);
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            firstSeenAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            lifecycleEpoch: true,
            status: true,
          },
          where: {
            connectionId_sourceInstanceKey: {
              connectionId: fixture.connectionId,
              sourceInstanceKey,
            },
          },
        })).resolves.toEqual({
          firstSeenAt: fixture.receivedAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          lastSeenAt: fixture.receivedAt,
          lifecycleEpoch: 1,
          status: "disconnected",
        });
        await expect(fixture.prisma.deviceWebhookTrace.findUnique({
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toBeNull();
        await expect(fixture.prisma.deviceSyncDirtyConnection.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(0);

        providerStatus = "connected";

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).toHaveBeenCalledTimes(2);
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            firstSeenAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            lifecycleEpoch: true,
            status: true,
          },
          where: {
            connectionId_sourceInstanceKey: {
              connectionId: fixture.connectionId,
              sourceInstanceKey,
            },
          },
        })).resolves.toEqual({
          firstSeenAt: fixture.receivedAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          lastSeenAt: fixture.receivedAt,
          lifecycleEpoch: 2,
          status: "connected",
        });
        await expect(fixture.prisma.deviceWebhookTrace.findUniqueOrThrow({
          select: { status: true },
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toEqual({ status: "processed" });
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(1);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(1);
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("admits reconstructed Google Health history without a legacy Fitbit migration hold", async () => {
      const sourceProviderSlug = "google_health";
      const fixture = await createFixture({
        sourceLastErrorCode: null,
        sourceProviderSlug,
      });
      const googleSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug,
      });
      const fitbitSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug: "fitbit",
      });
      if (!googleSourceInstanceKey || !fitbitSourceInstanceKey) {
        throw new TypeError("Expected canonical Google Health and Fitbit source identities.");
      }
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [
          { slug: "fitbit", status: "connected" },
          { slug: sourceProviderSlug, status: "connected" },
        ],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);

      try {
        await fixture.prisma.deviceConnectionSource.delete({
          where: { id: fixture.sourceId },
        });
        await fixture.store.upsertConnectionSource({
          connectionId: fixture.connectionId,
          firstSeenAt: new Date(fixture.receivedAt.getTime() - 86_400_000).toISOString(),
          lastSeenAt: fixture.receivedAt.toISOString(),
          sourceInstanceKey: fitbitSourceInstanceKey,
          sourceProviderSlug: "fitbit",
          status: "connected",
        });
        const prepared = await prepareDailyData({
          fixture,
          registry,
          sourceProviderSlug,
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            firstSeenAt: true,
            status: true,
          },
          where: {
            connectionId_sourceInstanceKey: {
              connectionId: fixture.connectionId,
              sourceInstanceKey: googleSourceInstanceKey,
            },
          },
        })).resolves.toEqual({
          firstSeenAt: fixture.receivedAt,
          status: "connected",
        });
        const jobs = await readSourceEstablishmentJobs(fixture);
        expect(jobs).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: "backfill",
            payload: expect.objectContaining({
              historicalProofFirstSeenAt: fixture.receivedAt.toISOString(),
              historicalProofSourceProviderSlug: sourceProviderSlug,
              sourceProviderSlug,
            }),
          }),
        ]));
        expect(jobs).not.toEqual(expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({ sourceProviderSlug: "fitbit" }),
          }),
        ]));
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("admits Google Health history with an existing legacy Fitbit disconnect fence", async () => {
      const sourceProviderSlug = "google_health";
      const fixture = await createFixture({
        sourceLastErrorCode: null,
        sourceProviderSlug,
      });
      const googleSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug,
      });
      const fitbitSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug: "fitbit",
      });
      if (!googleSourceInstanceKey || !fitbitSourceInstanceKey) {
        throw new TypeError("Expected canonical Google Health and Fitbit source identities.");
      }
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [
          { slug: "fitbit", status: "connected" },
          { slug: sourceProviderSlug, status: "connected" },
        ],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);
      try {
        await fixture.prisma.deviceConnectionSource.delete({
          where: { id: fixture.sourceId },
        });
        await fixture.store.upsertConnectionSource({
          connectionId: fixture.connectionId,
          firstSeenAt: new Date(fixture.receivedAt.getTime() - 86_400_000).toISOString(),
          lastErrorCode: DEVICE_SYNC_SOURCE_DISCONNECT_IN_PROGRESS_ERROR_CODE,
          lastSeenAt: fixture.receivedAt.toISOString(),
          sourceInstanceKey: fitbitSourceInstanceKey,
          sourceProviderSlug: "fitbit",
          status: "connected",
        });
        const prepared = await prepareDailyData({
          fixture,
          registry,
          sourceProviderSlug,
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: { firstSeenAt: true, status: true },
          where: {
            connectionId_sourceInstanceKey: {
              connectionId: fixture.connectionId,
              sourceInstanceKey: googleSourceInstanceKey,
            },
          },
        })).resolves.toEqual({
          firstSeenAt: fixture.receivedAt,
          status: "connected",
        });
        const jobs = await readSourceEstablishmentJobs(fixture);
        expect(jobs).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: "backfill",
            payload: expect.objectContaining({
              historicalProofFirstSeenAt: fixture.receivedAt.toISOString(),
              historicalProofSourceProviderSlug: sourceProviderSlug,
              sourceProviderSlug,
            }),
          }),
        ]));
        expect(jobs).not.toEqual(expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({ sourceProviderSlug: "fitbit" }),
          }),
        ]));
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("retains an older queued webhook when a newer missing-source candidate is still pending", async () => {
      const sourceProviderSlug = "apple_health_kit";
      const fixture = await createFixture({ sourceLastErrorCode: null });
      const newerReceivedAt = new Date(fixture.receivedAt.getTime() + 1_000);
      let providerStatus: "connected" | "unknown" = "unknown";
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [{ slug: sourceProviderSlug, status: providerStatus }],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);

      try {
        await fixture.prisma.deviceConnectionSource.delete({
          where: { id: fixture.sourceId },
        });
        const older = await prepareDailyData({
          eventAt: fixture.receivedAt,
          fixture,
          receivedAt: fixture.receivedAt,
          registry,
          sourceProviderSlug,
        });
        const newer = await prepareDailyData({
          eventAt: newerReceivedAt,
          fixture,
          receivedAt: newerReceivedAt,
          registry,
          sourceProviderSlug,
        });
        const olderEntry = queuePreparedWebhook(older);
        const newerEntry = queuePreparedWebhook(newer);
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        const firstBatch = await admitHostedDeviceWebhookBatch({
          entries: [olderEntry, newerEntry],
          async handle(entry) {
            if (entry.transportId === olderEntry.transportId) {
              throw deviceSyncError({
                code: "WEBHOOK_ACCOUNT_NOT_READY",
                httpStatus: 503,
                message: "Synthetic earlier admission timeout.",
                retryable: true,
              });
            }
            return consumeService.handlePreparedWebhook(entry.preparedWebhook);
          },
        });

        expect(firstBatch.entries.map((entry) => entry.disposition)).toEqual([
          "retry",
          "retry",
        ]);
        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(consumeService.handlePreparedWebhook(older)).rejects.toMatchObject({
          code: "WEBHOOK_SOURCE_NOT_READY",
          retryable: true,
        });
        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceWebhookTrace.count({
          where: {
            provider: "junction",
            traceId: { in: [older.traceId, newer.traceId] },
          },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(0);

        providerStatus = "connected";
        await expect(consumeService.handlePreparedWebhook(newer)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });
        await expect(consumeService.handlePreparedWebhook(older)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).toHaveBeenCalledTimes(2);
        await expect(fixture.prisma.deviceWebhookTrace.count({
          where: {
            provider: "junction",
            status: "processed",
            traceId: { in: [older.traceId, newer.traceId] },
          },
        })).resolves.toBe(2);
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(2);
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("settles an unsupported missing Junction source without creating state", async () => {
      const sourceProviderSlug = "future_sensor";
      const fixture = await createFixture({ sourceLastErrorCode: null });
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [{ slug: sourceProviderSlug, status: "connected" }],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);

      try {
        await fixture.prisma.deviceConnectionSource.delete({
          where: { id: fixture.sourceId },
        });
        const prepared = await prepareDailyData({
          fixture,
          registry,
          sourceProviderSlug,
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).not.toHaveBeenCalled();
        await expect(fixture.prisma.deviceConnectionSource.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceWebhookTrace.findUniqueOrThrow({
          select: { claimToken: true, status: true },
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toMatchObject({
          claimToken: null,
          status: "processed",
        });
        await expect(fixture.prisma.deviceSyncDirtyConnection.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(0);
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("keeps one established Apple lifecycle through native connect, webhook, disconnect, and reconnect", async () => {
      const fixture = await createFixture({ sourceLastErrorCode: null });
      const canonicalSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug: "apple_health_kit",
      });
      const siblingSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug: "garmin",
      });
      if (!canonicalSourceInstanceKey || !siblingSourceInstanceKey) {
        throw new TypeError("Expected canonical Junction source identities.");
      }
      const opaqueSourceInstanceKey = "opaque-established-apple-health";
      let metadata: Record<string, unknown> = {};
      for (const [resource, version] of JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS) {
        metadata = addHistoryCoverage(metadata, "apple_health_kit", resource, version);
      }
      metadata = addHistoryCoverage(
        metadata,
        "apple_health_kit",
        "blood_pressure",
        historyCoverageVersion("blood_pressure"),
      );
      metadata = addHistoryCoverage(
        metadata,
        "garmin",
        "weight",
        historyCoverageVersion("weight"),
      );
      expect(JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS).toHaveLength(12);

      const providerFetch = vi.fn(async (requestInput: string | URL | Request, init?: RequestInit) => {
        const request = requestInput instanceof Request
          ? requestInput
          : new Request(requestInput, init);
        if (request.method === "DELETE") {
          return new Response(JSON.stringify({ success: true }), {
            headers: { "content-type": "application/json" },
            status: 200,
          });
        }
        return new Response(JSON.stringify({
          data: [{ slug: "apple_health_kit", status: "connected" }],
        }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      });
      const registry = createJunctionRegistry(providerFetch);

      try {
        await fixture.store.syncDurableConnectionMetadata(fixture.connectionId, metadata);
        await fixture.prisma.deviceConnectionSource.update({
          data: {
            firstSeenAt: new Date(fixture.receivedAt.getTime() - 120_000),
            sourceInstanceKey: opaqueSourceInstanceKey,
            // A connected, unfenced source keeps its epoch on explicit
            // connect, so this reconnect starts from one that stopped.
            status: "error",
          },
          where: { id: fixture.sourceId },
        });
        await fixture.store.upsertConnectionSource({
          connectionId: fixture.connectionId,
          firstSeenAt: fixture.receivedAt.toISOString(),
          lastSeenAt: fixture.receivedAt.toISOString(),
          sourceInstanceKey: siblingSourceInstanceKey,
          sourceProviderSlug: "garmin",
          status: "connected",
        });

        const firstParentBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        const firstReconnect = await captureHostedDeviceSyncConnectionSourceReconnect({
          connectionId: fixture.connectionId,
          sourceProviderSlug: "apple_health_kit",
          store: fixture.store,
          userId: fixture.memberId,
        });
        await beginHostedDeviceSyncConnectionSourceReconnect({
          proof: firstReconnect,
          store: fixture.store,
          userId: fixture.memberId,
        });
        const firstParentAfter = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        expect(firstParentAfter.updatedAt.getTime()).toBeGreaterThan(
          firstParentBefore.updatedAt.getTime(),
        );

        fixture.receivedAt = new Date(Date.now() + 1_000);
        const firstPrepared = await prepareRegistration({ fixture, registry });
        await expect(createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        }).handlePreparedWebhook(firstPrepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        let rows = await fixture.prisma.deviceConnectionSource.findMany({
          orderBy: { sourceInstanceKey: "asc" },
          where: { connectionId: fixture.connectionId },
        });
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({
            lifecycleEpoch: 2,
            sourceInstanceKey: opaqueSourceInstanceKey,
            sourceProviderSlug: "apple_health_kit",
            status: "connected",
          }),
          expect.objectContaining({
            sourceInstanceKey: siblingSourceInstanceKey,
            sourceProviderSlug: "garmin",
            status: "connected",
          }),
        ]));
        expect(rows).toHaveLength(2);

        // Signing the phone back in leaves a connected source exactly as it was.
        const connectedSource = await fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          where: { id: fixture.sourceId },
        });
        const connectedParent = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        await beginHostedDeviceSyncConnectionSourceReconnect({
          proof: await captureHostedDeviceSyncConnectionSourceReconnect({
            connectionId: fixture.connectionId,
            sourceProviderSlug: "apple_health_kit",
            store: fixture.store,
            userId: fixture.memberId,
          }),
          store: fixture.store,
          userId: fixture.memberId,
        });
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          where: { id: fixture.sourceId },
        })).resolves.toEqual(connectedSource);
        await expect(fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        })).resolves.toEqual(connectedParent);

        await expect(disconnectHostedDeviceSyncConnectionSource({
          connectionId: fixture.connectionId,
          registry,
          sourceProviderSlug: "apple_health_kit",
          store: fixture.store,
          userId: fixture.memberId,
        })).resolves.toEqual({
          sourceProviderSlug: "apple_health_kit",
          status: "disconnected",
        });
        await fixture.store.upsertConnectionSource({
          connectionId: fixture.connectionId,
          firstSeenAt: fixture.receivedAt.toISOString(),
          lastSeenAt: fixture.receivedAt.toISOString(),
          lifecycleEpoch: 1,
          sourceInstanceKey: canonicalSourceInstanceKey,
          sourceProviderSlug: "apple_health_kit",
          status: "connected",
        });
        await expect(fixture.store.resolveConnectionSourceAdmissionCandidate({
          connectionId: fixture.connectionId,
          sourceProviderSlug: "apple_health_kit",
        })).resolves.toEqual(expect.objectContaining({
          lifecycleEpoch: 2,
          sourceInstanceKey: canonicalSourceInstanceKey,
          status: "disconnected",
        }));

        const secondParentBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        const secondReconnect = await captureHostedDeviceSyncConnectionSourceReconnect({
          connectionId: fixture.connectionId,
          sourceProviderSlug: "apple_health_kit",
          store: fixture.store,
          userId: fixture.memberId,
        });
        await beginHostedDeviceSyncConnectionSourceReconnect({
          proof: secondReconnect,
          store: fixture.store,
          userId: fixture.memberId,
        });
        const secondParentAfter = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        expect(secondParentAfter.updatedAt.getTime()).toBeGreaterThan(
          secondParentBefore.updatedAt.getTime(),
        );

        const currentRecord = await fixture.store.getConnectionRecordForUser(
          fixture.memberId,
          fixture.connectionId,
        );
        if (!currentRecord) {
          throw new TypeError("Expected the Junction account before reconnect admission.");
        }
        let reopenedMetadata = mapHostedConnectionRecord(currentRecord).metadata;
        for (const [resource, version] of JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS) {
          reopenedMetadata = addHistoryCoverage(
            reopenedMetadata,
            "apple_health_kit",
            resource,
            version,
          );
        }
        await fixture.store.syncDurableConnectionMetadata(
          fixture.connectionId,
          reopenedMetadata,
        );

        fixture.receivedAt = new Date(Date.now() + 3_000);
        const secondPrepared = await prepareRegistration({ fixture, registry });
        await expect(createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        }).handlePreparedWebhook(secondPrepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        rows = await fixture.prisma.deviceConnectionSource.findMany({
          orderBy: { sourceInstanceKey: "asc" },
          where: { connectionId: fixture.connectionId },
        });
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({
            lifecycleEpoch: 3,
            sourceInstanceKey: canonicalSourceInstanceKey,
            status: "connected",
          }),
          expect.objectContaining({
            sourceInstanceKey: siblingSourceInstanceKey,
            status: "connected",
          }),
        ]));
        expect(rows).toHaveLength(2);

        const finalRecord = await fixture.store.getConnectionRecordForUser(
          fixture.memberId,
          fixture.connectionId,
        );
        if (!finalRecord) {
          throw new TypeError("Expected the Junction account after reconnect admission.");
        }
        const finalMetadata = mapHostedConnectionRecord(finalRecord).metadata;
        for (const [resource, version] of JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS) {
          expect(hasJunctionExtendedTimeseriesHistoryBackfillCoverage(
            finalMetadata,
            "apple_health_kit",
            resource,
            version,
          )).toBe(false);
        }
        expect(hasJunctionExtendedTimeseriesHistoryBackfillCoverage(
          finalMetadata,
          "apple_health_kit",
          "blood_pressure",
          historyCoverageVersion("blood_pressure"),
        )).toBe(true);
        expect(hasJunctionExtendedTimeseriesHistoryBackfillCoverage(
          finalMetadata,
          "garmin",
          "weight",
          historyCoverageVersion("weight"),
        )).toBe(true);
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("recovers a lost Junction callback from provider.connection.created after the production start path", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-26T12:00:00.000Z"));
      const sourceProviderSlug = "garmin";
      let fixture: Fixture | null = null;

      try {
        fixture = await createFixture({
          setupPhase: "pending_link",
          sourceLastErrorCode: null,
          sourceProviderSlug,
        });
        const activeFixture = fixture;
        await activeFixture.prisma.deviceConnectionSource.delete({
          where: { id: activeFixture.sourceId },
        });
        await activeFixture.prisma.deviceConnection.delete({
          where: { id: activeFixture.connectionId },
        });

        const startAt = new Date("2026-03-26T12:01:00.000Z");
        const receivedAt = new Date("2026-03-26T12:02:00.000Z");
        const providerFetch = vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
          if (url.startsWith("https://api.sandbox.us.junction.com/v2/user/resolve/")) {
            return new Response(JSON.stringify({ id: activeFixture.externalAccountId }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          if (url === "https://api.sandbox.us.junction.com/v2/link/token") {
            return new Response(JSON.stringify({
              link_web_url: "https://link.junction.com/session/prepared-authority",
            }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          if (
            url
            === `https://api.sandbox.us.junction.com/v2/user/providers/${activeFixture.externalAccountId}`
          ) {
            return new Response(JSON.stringify({
              data: [{ slug: sourceProviderSlug, status: "connected" }],
            }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          throw new Error(`Unexpected Junction request: ${url}`);
        });
        const registry = createJunctionRegistry(providerFetch);

        vi.setSystemTime(startAt);
        const started = await createIngressService({
          headers: new Headers(),
          registry,
          store: activeFixture.store,
        }).startConnection(activeFixture.memberId, "junction", null, {
          sourceProviderSlug,
        });
        const connection = await activeFixture.prisma.deviceConnection.findFirstOrThrow({
          select: { id: true },
          where: {
            provider: "junction",
            userId: activeFixture.memberId,
          },
        });
        const source = await activeFixture.prisma.deviceConnectionSource.findFirstOrThrow({
          select: { id: true },
          where: {
            connectionId: connection.id,
            sourceProviderSlug,
          },
        });
        activeFixture.connectionId = connection.id;
        activeFixture.sourceId = source.id;
        activeFixture.receivedAt = receivedAt;
        await expect(activeFixture.prisma.deviceOauthSession.findUniqueOrThrow({
          select: { consumedAt: true },
          where: { state: started.state },
        })).resolves.toEqual({ consumedAt: null });

        vi.setSystemTime(receivedAt);
        const prepared = await prepareRegistration({
          eventType: "provider.connection.created",
          fixture: activeFixture,
          receivedAt,
          registry,
          sourceProviderSlug,
        });
        expect(prepared).toMatchObject({
          eventType: "provider.connection.created",
          sourceProviderSlug,
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: activeFixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });
        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: true,
        });

        expect(providerFetch).toHaveBeenCalledTimes(3);
        await expect(activeFixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            setupExpiresAt: true,
            setupPhase: true,
          },
          where: { id: activeFixture.connectionId },
        })).resolves.toEqual({
          setupExpiresAt: null,
          setupPhase: "source_confirmed",
        });
        await expect(activeFixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            status: true,
          },
          where: { id: activeFixture.sourceId },
        })).resolves.toEqual({
          lastDataAt: null,
          status: "connected",
        });
        await expect(activeFixture.prisma.deviceOauthSession.findUniqueOrThrow({
          select: { consumedAt: true },
          where: { state: started.state },
        })).resolves.toEqual({ consumedAt: null });
        await expect(readSourceEstablishmentJobs(activeFixture)).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "backfill",
              payload: expect.objectContaining({ sourceProviderSlug }),
            }),
            expect.objectContaining({
              kind: "reconcile",
              payload: expect.objectContaining({ sourceProviderSlug }),
            }),
          ]),
        );
        await expect(activeFixture.prisma.hostedMailboxItem.count({
          where: { userId: activeFixture.memberId },
        })).resolves.toBe(1);
      } finally {
        vi.useRealTimers();
        if (fixture) {
          await cleanupFixture(fixture);
        }
      }
    });

    it("finishes an app-started Junction connection from the forwarded return query, once, for its owner only", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-26T12:00:00.000Z"));
      const sourceProviderSlug = "garmin";
      let fixture: Fixture | null = null;

      try {
        fixture = await createFixture({
          setupPhase: "pending_link",
          sourceLastErrorCode: null,
          sourceProviderSlug,
        });
        const activeFixture = fixture;
        await activeFixture.prisma.deviceConnectionSource.delete({
          where: { id: activeFixture.sourceId },
        });
        await activeFixture.prisma.deviceConnection.delete({
          where: { id: activeFixture.connectionId },
        });

        const redirectUrls: string[] = [];
        const providerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : null;
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith("https://api.sandbox.us.junction.com/v2/user/resolve/")) {
            return Response.json({ id: activeFixture.externalAccountId });
          }
          if (url === "https://api.sandbox.us.junction.com/v2/link/token") {
            const body = JSON.parse(request ? await request.clone().text() : String(init?.body)) as {
              redirect_url: string;
            };
            redirectUrls.push(body.redirect_url);
            return Response.json({ link_web_url: "https://link.junction.com/session/app-started" });
          }
          if (
            url
            === `https://api.sandbox.us.junction.com/v2/user/providers/${activeFixture.externalAccountId}`
          ) {
            return Response.json({ data: [{ slug: sourceProviderSlug, status: "connected" }] });
          }
          throw new Error(`Unexpected Junction request: ${url}`);
        });
        const registry = createJunctionRegistry(providerFetch);
        const service = () => createIngressService({
          headers: new Headers(),
          registry,
          store: activeFixture.store,
        });

        vi.setSystemTime(new Date("2026-03-26T12:01:00.000Z"));
        const started = await service().startConnection(activeFixture.memberId, "junction", null, {
          appReturn: "ios",
          sourceProviderSlug,
        });
        expect(redirectUrls).toEqual([
          `https://control.example.test/api/device-sync/companion/connect-return/ios?murph_state=${started.state}`,
        ]);
        const readState = () => activeFixture.prisma.deviceOauthSession.findUnique({
          select: { consumedAt: true },
          where: { state: started.state },
        });
        await expect(readState()).resolves.toEqual({ consumedAt: null });

        // The query the bridge handed to the app, forwarded in a request body.
        const query = () => new URLSearchParams(
          `murph_state=${started.state}&state=success&provider=${sourceProviderSlug}&isMobile=false`,
        );
        vi.setSystemTime(new Date("2026-03-26T12:02:00.000Z"));
        await expect(service().handleConnectionCallback("junction", {
          expectedOwnerId: "another-member",
          query: query(),
        })).rejects.toMatchObject({ code: "OAUTH_STATE_OWNER_MISMATCH" });
        await expect(readState()).resolves.toEqual({ consumedAt: null });

        const completed = await service().handleConnectionCallback("junction", {
          expectedOwnerId: activeFixture.memberId,
          query: query(),
        });
        const connection = await activeFixture.prisma.deviceConnection.findFirstOrThrow({
          select: { id: true, setupPhase: true, status: true },
          where: { provider: "junction", userId: activeFixture.memberId },
        });
        activeFixture.connectionId = connection.id;
        expect(completed.account.id).toBe(connection.id);
        expect(connection).toMatchObject({ setupPhase: "source_confirmed", status: "active" });
        const source = await activeFixture.prisma.deviceConnectionSource.findFirstOrThrow({
          select: { id: true, lastDataAt: true, status: true },
          where: { connectionId: connection.id, sourceProviderSlug },
        });
        activeFixture.sourceId = source.id;
        expect(source).toMatchObject({ lastDataAt: null, status: "connected" });

        await expect(service().handleConnectionCallback("junction", {
          expectedOwnerId: activeFixture.memberId,
          query: query(),
        })).rejects.toMatchObject({ code: expect.stringMatching(/^OAUTH_STATE_(INVALID|REPLAYED)$/u) });
      } finally {
        vi.useRealTimers();
        if (fixture) {
          await cleanupFixture(fixture);
        }
      }
    });

    it("confirms pending setup and recovers a missed runtime handoff from durable mailbox state", async () => {
      const sourceProviderSlug = "garmin";
      const fixture = await createFixture({
        setupPhase: "pending_link",
        sourceLastErrorCode: null,
        sourceProviderSlug,
      });
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [{ slug: sourceProviderSlug, status: "connected" }],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);
      const warningSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const prepared = await prepareDailyData({
          fixture,
          registry,
          sourceProviderSlug,
        });
        expect(prepared).toMatchObject({
          dataSourceProviderSlug: sourceProviderSlug,
          eventType: "daily.data.steps.created",
          sourceProviderSlug,
        });
        await fixture.prisma.deviceSyncDirtyConnection.create({
          data: {
            connectionId: fixture.connectionId,
            dirtyRevision: 1n,
            eventCount: 1n,
            firstDirtyAt: new Date(fixture.receivedAt.getTime() - 1_000),
            latestDirtyAt: new Date(fixture.receivedAt.getTime() - 1_000),
            processedRevision: 0n,
            provider: "junction",
            userId: fixture.memberId,
          },
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });
        runtimeMocks.signalHostedDeviceSyncMailboxRuntime.mockRejectedValueOnce(
          new Error("Synthetic Temporal signal outage."),
        );

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });
        const replayService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });
        await expect(replayService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: true,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            lastWebhookAt: true,
            setupExpiresAt: true,
            setupPhase: true,
          },
          where: { id: fixture.connectionId },
        })).resolves.toEqual({
          lastWebhookAt: fixture.receivedAt,
          setupExpiresAt: null,
          setupPhase: "source_confirmed",
        });
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lifecycleEpoch: true,
            lastSeenAt: true,
            status: true,
          },
          where: { id: fixture.sourceId },
        })).resolves.toEqual({
          lastDataAt: fixture.receivedAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          lifecycleEpoch: 2,
          lastSeenAt: fixture.receivedAt,
          status: "connected",
        });
        await expect(fixture.prisma.deviceWebhookTrace.findUniqueOrThrow({
          select: { status: true },
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toEqual({ status: "processed" });
        await expect(fixture.prisma.deviceSyncDirtyConnection.findUniqueOrThrow({
          select: {
            dirtyRevision: true,
            eventCount: true,
            latestEventType: true,
          },
          where: { connectionId: fixture.connectionId },
        })).resolves.toEqual({
          // One accepted hint advances the seeded marker, including when a
          // source-establishment wake owns the runtime handoff.
          dirtyRevision: 2n,
          eventCount: 2n,
          latestEventType: "daily.data.steps.created",
        });
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(1);
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(2);
        const mailboxItem = await fixture.prisma.hostedMailboxItem.findFirstOrThrow({
          select: { id: true },
          where: { userId: fixture.memberId },
        });
        const sourceWake = await readHostedMailboxWakeByItemId({
          mailboxItemId: mailboxItem.id,
          prisma: fixture.prisma,
        });
        expect(sourceWake).toMatchObject({
          connectionId: fixture.connectionId,
          hint: {
            jobs: [
              expect.objectContaining({
                kind: "backfill",
                payload: expect.objectContaining({ sourceProviderSlug }),
              }),
              expect.objectContaining({
                kind: "reconcile",
                payload: expect.objectContaining({ sourceProviderSlug }),
              }),
            ],
          },
          reason: "connected",
        });
        expect(runtimeMocks.signalHostedDeviceSyncMailboxRuntime).toHaveBeenCalledWith({
          mailboxItemId: mailboxItem.id,
        });
        expect(runtimeMocks.signalHostedDeviceSyncMailboxRuntime).toHaveBeenCalledTimes(1);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(1);

        const requestHandoff = vi.fn(async () => ({
          signalAccepted: true as const,
          workflowId: "hosted-user-runtime:test",
        }));
        await expect(runHostedPreferenceHandoffSweeper({
          hasActiveAccess: vi.fn(async () => true),
          logger: {
            info: vi.fn(),
            warn: vi.fn(),
          },
          requestHandoff,
          store: {
            listCandidates: vi.fn(async () => [{
              mailboxItemId: mailboxItem.id,
              userId: fixture.memberId,
            }]),
          },
        })).resolves.toMatchObject({
          handoffAccepted: 1,
          handoffFailed: 0,
        });
        expect(requestHandoff).toHaveBeenCalledWith({
          abortSignal: expect.any(AbortSignal),
          expectedUserId: fixture.memberId,
          mailboxItemId: mailboxItem.id,
        });
      } finally {
        warningSpy.mockRestore();
        await cleanupFixture(fixture);
      }
    });

    it("keeps pending setup retryable when the exact source status is ambiguous", async () => {
      const sourceProviderSlug = "garmin";
      const fixture = await createFixture({
        setupPhase: "pending_link",
        sourceLastErrorCode: null,
        sourceProviderSlug,
      });
      const providerFetch = vi.fn(async () => new Response(JSON.stringify({
        data: [{ slug: sourceProviderSlug, status: "active" }],
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }));
      const registry = createJunctionRegistry(providerFetch);

      try {
        const prepared = await prepareDailyData({
          fixture,
          registry,
          sourceProviderSlug,
        });
        const connectionBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            lastWebhookAt: true,
            setupExpiresAt: true,
            setupPhase: true,
            updatedAt: true,
          },
          where: { id: fixture.connectionId },
        });
        const sourceBefore = await fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            status: true,
            updatedAt: true,
          },
          where: { id: fixture.sourceId },
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).rejects.toMatchObject({
          code: "WEBHOOK_SOURCE_NOT_READY",
          retryable: true,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            lastWebhookAt: true,
            setupExpiresAt: true,
            setupPhase: true,
            updatedAt: true,
          },
          where: { id: fixture.connectionId },
        })).resolves.toEqual(connectionBefore);
        await expect(fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            status: true,
            updatedAt: true,
          },
          where: { id: fixture.sourceId },
        })).resolves.toEqual(sourceBefore);
        await expect(fixture.prisma.deviceWebhookTrace.findUnique({
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toBeNull();
        await expect(fixture.prisma.deviceSyncDirtyConnection.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(0);
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("retries durable daily data when concurrent source admission supersedes live proof", async () => {
      const sourceProviderSlug = "garmin";
      const fixture = await createFixture({
        setupPhase: "pending_link",
        sourceLastErrorCode: null,
        sourceProviderSlug,
      });
      const supersedingLastSeenAt = new Date(fixture.receivedAt.getTime() + 1_000);
      const providerFetch = vi.fn(async () => {
        await fixture.observer.$transaction([
          fixture.observer.deviceConnectionSource.update({
            data: {
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSeenAt: supersedingLastSeenAt,
              status: "connected",
            },
            where: { id: fixture.sourceId },
          }),
          fixture.observer.deviceConnection.update({
            data: {
              setupExpiresAt: null,
              setupPhase: "source_confirmed",
            },
            where: { id: fixture.connectionId },
          }),
        ]);
        return new Response(JSON.stringify({
          data: [{ slug: sourceProviderSlug, status: "connected" }],
        }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      });
      const registry = createJunctionRegistry(providerFetch);

      try {
        const prepared = await prepareDailyData({
          fixture,
          registry,
          sourceProviderSlug,
        });
        expect(prepared.acceptanceMode).toBe("durable_webhook_work");
        await fixture.prisma.deviceSyncDirtyConnection.create({
          data: {
            connectionId: fixture.connectionId,
            dirtyRevision: 1n,
            eventCount: 1n,
            firstDirtyAt: new Date(fixture.receivedAt.getTime() - 1_000),
            latestDirtyAt: new Date(fixture.receivedAt.getTime() - 1_000),
            processedRevision: 0n,
            provider: "junction",
            userId: fixture.memberId,
          },
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).rejects.toMatchObject({
          code: "WEBHOOK_SOURCE_NOT_READY",
          retryable: true,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceWebhookTrace.findUnique({
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toBeNull();
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(0);

        await expect(fixture.prisma.deviceSyncDirtyConnection.findUniqueOrThrow({
          select: { dirtyRevision: true, eventCount: true, latestEventType: true },
          where: { connectionId: fixture.connectionId },
        })).resolves.toEqual({
          dirtyRevision: 1n,
          eventCount: 1n,
          latestEventType: null,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        await expect(fixture.prisma.deviceSyncDirtyPayload.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(1);
        const dirty = await fixture.store.getDirtyConnection({
          connectionId: fixture.connectionId,
          userId: fixture.memberId,
        });
        expect(Object.values(dirty?.dirtyResources ?? {})).toEqual([
          expect.objectContaining({
            jobKind: "resource",
            payload: expect.objectContaining({
              eventType: "daily.data.steps.created",
              resource: "steps",
              resourceCategory: "timeseries",
              sourceProviderSlug,
            }),
          }),
        ]);
        await expect(fixture.prisma.deviceSyncDirtyConnection.findUniqueOrThrow({
          select: {
            dirtyRevision: true,
            eventCount: true,
            latestEventType: true,
          },
          where: { connectionId: fixture.connectionId },
        })).resolves.toEqual({
          // One accepted hint advances the seeded marker, including when a
          // source-establishment wake owns the runtime handoff.
          dirtyRevision: 2n,
          eventCount: 2n,
          latestEventType: "daily.data.steps.created",
        });
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(1);
        await expect(fixture.prisma.deviceWebhookTrace.findUniqueOrThrow({
          select: { status: true },
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toEqual({ status: "processed" });
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("terminally settles a delayed signed Junction registration after consent is revoked during source cleanup", async () => {
      const fixture = await createFixture({
        sourceLastErrorCode: DEVICE_SYNC_SOURCE_DISCONNECT_IN_PROGRESS_ERROR_CODE,
      });
      const providerFetch = vi.fn(async () => {
        throw new Error("Revoked prepared work must not call Junction.");
      });
      const registry = createJunctionRegistry(providerFetch);

      try {
        const prepared = await prepareRegistration({ fixture, registry });
        const connectionBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        const sourceBefore = await fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            status: true,
            updatedAt: true,
          },
          where: { id: fixture.sourceId },
        });
        await revokeHostedConsentScope({
          memberId: fixture.memberId,
          now: new Date(fixture.receivedAt.getTime() + 1_000),
          prisma: fixture.prisma,
          scope: "launch.health-data",
          source: "prepared-webhook-authority-test",
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).not.toHaveBeenCalled();
        await expectNoWebhookEffects(fixture, {
          connectionUpdatedAt: connectionBefore.updatedAt,
          expectedSource: sourceBefore,
          traceId: prepared.traceId,
        });
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("bounds a delayed signed setup-A registration by the real replacement setup lifecycle", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-26T12:00:00.000Z"));
      let fixture: Fixture | null = null;
      const providerReadStarted = createVoidDeferred();
      const releaseProviderRead = createVoidDeferred();
      let startPromise: Promise<unknown> | null = null;

      try {
        fixture = await createFixture({ sourceLastErrorCode: null });
        const activeFixture = fixture;
        const providerRequests: string[] = [];
        const startAt = new Date(activeFixture.receivedAt.getTime() + 60_000);
        const receivedAt = new Date(startAt.getTime() + 60_000);
        const setupExpiresAt = new Date(startAt.getTime() + 30 * 60_000);
        const providerFetch = vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
          providerRequests.push(url);
          if (url.startsWith("https://api.sandbox.us.junction.com/v2/user/resolve/")) {
            providerReadStarted.resolve();
            await releaseProviderRead.promise;
            return new Response(JSON.stringify({ id: activeFixture.externalAccountId }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          if (url === "https://api.sandbox.us.junction.com/v2/link/token") {
            return new Response(JSON.stringify({
              link_web_url: "https://link.junction.com/session/prepared-authority",
            }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          if (
            url
            === `https://api.sandbox.us.junction.com/v2/user/providers/${activeFixture.externalAccountId}`
          ) {
            return new Response(JSON.stringify({
              data: [{ slug: "apple_health_kit", status: "unknown" }],
            }), {
              headers: { "content-type": "application/json" },
              status: 200,
            });
          }
          throw new Error(`Unexpected Junction request: ${url}`);
        });
        const registry = createJunctionRegistry(providerFetch);

        await activeFixture.store.upsertConnection({
          connectedAt: new Date(activeFixture.receivedAt.getTime() - 120_000).toISOString(),
          credential: {
            kind: "provider_config",
            providerConfigKey: "junction",
          },
          displayName: "Junction",
          existingAccountPolicy: "replace",
          externalAccountId: activeFixture.externalAccountId,
          metadata: {},
          nextReconcileAt: null,
          ownerId: activeFixture.memberId,
          provider: "junction",
          scopes: [],
          setupExpiresAt: new Date(startAt.getTime() - 1).toISOString(),
          setupPhase: "pending_link",
          status: "active",
        });
        const original = await activeFixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { connectedAt: true },
          where: { id: activeFixture.connectionId },
        });

        vi.setSystemTime(startAt);
        const startService = createIngressService({
          headers: new Headers(),
          registry,
          store: activeFixture.store,
        });
        startPromise = startService.startConnection(
          activeFixture.memberId,
          "junction",
          null,
        );
        await providerReadStarted.promise;
        await expect(activeFixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { connectedAt: true },
          where: { id: activeFixture.connectionId },
        })).resolves.toEqual(original);

        vi.setSystemTime(receivedAt);
        const prepared = await prepareRegistration({
          fixture: activeFixture,
          receivedAt,
          registry,
        });
        await expect(activeFixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { connectedAt: true },
          where: { id: activeFixture.connectionId },
        })).resolves.toEqual(original);

        releaseProviderRead.resolve();
        await startPromise;
        const replacement = await activeFixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            connectedAt: true,
            lastWebhookAt: true,
            setupExpiresAt: true,
            setupPhase: true,
            updatedAt: true,
          },
          where: { id: activeFixture.connectionId },
        });
        expect(replacement).toMatchObject({
          connectedAt: startAt,
          lastWebhookAt: null,
          setupExpiresAt,
          setupPhase: "pending_link",
        });
        expect(replacement.connectedAt.getTime()).toBeLessThan(receivedAt.getTime());
        const sourceBefore = await activeFixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            status: true,
            updatedAt: true,
          },
          where: { id: activeFixture.sourceId },
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: activeFixture.store,
        });

        vi.setSystemTime(new Date(setupExpiresAt.getTime() - 1));
        await expect(consumeService.handlePreparedWebhook(prepared)).rejects.toMatchObject({
          code: "WEBHOOK_SOURCE_NOT_READY",
          httpStatus: 503,
          retryable: true,
        });
        expect(providerRequests).toHaveLength(3);
        await expect(activeFixture.prisma.deviceWebhookTrace.count({
          where: {
            provider: "junction",
            traceId: prepared.traceId,
          },
        })).resolves.toBe(0);

        vi.setSystemTime(setupExpiresAt);
        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerRequests).toHaveLength(3);
        await expectNoWebhookEffects(activeFixture, {
          connectionUpdatedAt: replacement.updatedAt,
          expectedSource: sourceBefore,
          traceId: prepared.traceId,
        });
        await expect(activeFixture.prisma.deviceConnection.findUniqueOrThrow({
          select: {
            connectedAt: true,
            setupExpiresAt: true,
            setupPhase: true,
          },
          where: { id: activeFixture.connectionId },
        })).resolves.toEqual({
          connectedAt: startAt,
          setupExpiresAt,
          setupPhase: "pending_link",
        });
        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: true,
        });
      } finally {
        releaseProviderRead.resolve();
        await startPromise?.catch(() => undefined);
        vi.useRealTimers();
        if (fixture) {
          await cleanupFixture(fixture);
        }
      }
    });

    it("keeps a newer source epoch when it supersedes delayed authority during provider I/O", async () => {
      const fixture = await createFixture({ sourceLastErrorCode: null });
      const supersedingLastSeenAt = new Date(fixture.receivedAt.getTime() + 1_000);
      const providerFetch = vi.fn(async () => {
        await fixture.observer.deviceConnectionSource.update({
          data: {
            lastErrorCode: DEVICE_SYNC_SOURCE_DISCONNECT_IN_PROGRESS_ERROR_CODE,
            lastSeenAt: supersedingLastSeenAt,
            status: "disconnected",
          },
          where: { id: fixture.sourceId },
        });
        return new Response(JSON.stringify({
          data: [{ slug: "apple_health_kit", status: "connected" }],
        }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      });
      const registry = createJunctionRegistry(providerFetch);

      try {
        const prepared = await prepareRegistration({ fixture, registry });
        const connectionBefore = await fixture.prisma.deviceConnection.findUniqueOrThrow({
          select: { updatedAt: true },
          where: { id: fixture.connectionId },
        });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        const supersededSource = await fixture.prisma.deviceConnectionSource.findUniqueOrThrow({
          select: {
            lastDataAt: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastSeenAt: true,
            status: true,
            updatedAt: true,
          },
          where: { id: fixture.sourceId },
        });
        expect(supersededSource).toMatchObject({
          lastDataAt: null,
          lastErrorCode: DEVICE_SYNC_SOURCE_DISCONNECT_IN_PROGRESS_ERROR_CODE,
          lastSeenAt: supersedingLastSeenAt,
          status: "disconnected",
        });
        await expectNoWebhookEffects(fixture, {
          connectionUpdatedAt: connectionBefore.updatedAt,
          expectedSource: supersededSource,
          traceId: prepared.traceId,
        });
      } finally {
        await cleanupFixture(fixture);
      }
    });

    it("admits a registration when the source owner physically canonicalizes the same Apple lifecycle during provider I/O", async () => {
      const fixture = await createFixture({ sourceLastErrorCode: null });
      const canonicalSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug: "apple_health_kit",
      });
      const siblingSourceInstanceKey = buildJunctionProviderSourceInstanceKey({
        connectionId: fixture.connectionId,
        sourceProviderSlug: "garmin",
      });
      if (!canonicalSourceInstanceKey || !siblingSourceInstanceKey) {
        throw new TypeError("Expected canonical Junction source identities.");
      }

      let metadata: Record<string, unknown> = {};
      for (const [resource, version] of JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS) {
        metadata = addHistoryCoverage(metadata, "apple_health_kit", resource, version);
      }
      metadata = addHistoryCoverage(
        metadata,
        "apple_health_kit",
        "blood_pressure",
        historyCoverageVersion("blood_pressure"),
      );
      metadata = addHistoryCoverage(
        metadata,
        "garmin",
        "weight",
        historyCoverageVersion("weight"),
      );

      await fixture.store.syncDurableConnectionMetadata(fixture.connectionId, metadata);
      await fixture.prisma.deviceConnectionSource.update({
        data: {
          sourceInstanceKey: "jxn_src_legacy_apple_health",
          sourceProviderSlug: "apple_health",
        },
        where: { id: fixture.sourceId },
      });
      await fixture.store.upsertConnectionSource({
        connectionId: fixture.connectionId,
        firstSeenAt: fixture.receivedAt.toISOString(),
        lastSeenAt: fixture.receivedAt.toISOString(),
        sourceInstanceKey: siblingSourceInstanceKey,
        sourceProviderSlug: "garmin",
        status: "connected",
      });

      const providerFetch = vi.fn(async () => {
        await fixture.store.withHealthDataAdmissionLock(
          fixture.memberId,
          fixture.connectionId,
          async (tx) => {
            const sources = await fixture.store.listConnectionSources(
              fixture.connectionId,
              tx,
            );
            expect(sources).toEqual(expect.arrayContaining([
              expect.objectContaining({
                lifecycleEpoch: 1,
                sourceInstanceKey: canonicalSourceInstanceKey,
                sourceProviderSlug: "apple_health_kit",
                status: "disconnected",
              }),
            ]));
          },
        );
        await expect(fixture.prisma.deviceConnectionSource.findUnique({
          where: { id: fixture.sourceId },
        })).resolves.toBeNull();
        return new Response(JSON.stringify({
          data: [{ slug: "apple_health_kit", status: "connected" }],
        }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      });
      const registry = createJunctionRegistry(providerFetch);

      try {
        const prepared = await prepareRegistration({ fixture, registry });
        const consumeService = createIngressService({
          headers: new Headers(),
          registry,
          store: fixture.store,
        });

        await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
          accepted: true,
          duplicate: false,
        });

        expect(providerFetch).toHaveBeenCalledOnce();
        const sources = await fixture.prisma.deviceConnectionSource.findMany({
          orderBy: { sourceProviderSlug: "asc" },
          where: { connectionId: fixture.connectionId },
        });
        expect(sources).toEqual(expect.arrayContaining([
          expect.objectContaining({
            lifecycleEpoch: 2,
            sourceInstanceKey: canonicalSourceInstanceKey,
            sourceProviderSlug: "apple_health_kit",
            status: "connected",
          }),
          expect.objectContaining({
            sourceInstanceKey: siblingSourceInstanceKey,
            sourceProviderSlug: "garmin",
            status: "connected",
          }),
        ]));
        expect(sources).toHaveLength(2);

        const connectionRecord = await fixture.store.getConnectionRecordForUser(
          fixture.memberId,
          fixture.connectionId,
        );
        if (!connectionRecord) {
          throw new TypeError("Expected the Junction account after webhook admission.");
        }
        const durableMetadata = mapHostedConnectionRecord(connectionRecord).metadata;
        for (const [resource, version] of JUNCTION_SCHEDULE_TIME_EXTENDED_HISTORY_RESOURCE_VERSIONS) {
          expect(hasJunctionExtendedTimeseriesHistoryBackfillCoverage(
            durableMetadata,
            "apple_health_kit",
            resource,
            version,
          )).toBe(false);
        }
        expect(hasJunctionExtendedTimeseriesHistoryBackfillCoverage(
          durableMetadata,
          "apple_health_kit",
          "blood_pressure",
          historyCoverageVersion("blood_pressure"),
        )).toBe(true);
        expect(hasJunctionExtendedTimeseriesHistoryBackfillCoverage(
          durableMetadata,
          "garmin",
          "weight",
          historyCoverageVersion("weight"),
        )).toBe(true);
        await expect(fixture.prisma.deviceWebhookTrace.findUniqueOrThrow({
          select: { claimToken: true, processingExpiresAt: true, status: true },
          where: {
            provider_traceId: {
              provider: "junction",
              traceId: prepared.traceId,
            },
          },
        })).resolves.toEqual({
          claimToken: null,
          processingExpiresAt: null,
          status: "processed",
        });
        await expect(fixture.prisma.deviceSyncDirtyConnection.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(1);
        await expect(fixture.prisma.deviceSyncSignal.count({
          where: { connectionId: fixture.connectionId },
        })).resolves.toBe(1);
        await expect(fixture.prisma.hostedMailboxItem.count({
          where: { userId: fixture.memberId },
        })).resolves.toBe(1);
        expect(runtimeMocks.signalHostedDeviceSyncMailboxRuntime).toHaveBeenCalledOnce();
      } finally {
        await cleanupFixture(fixture);
      }
    });
    it(
      "terminally settles a prepared pre-reconnect synthetic deauthorization against the replacement connection",
      async () => {
        const suffix = randomUUID().replaceAll("-", "");
        const memberId = `member_prepared_synthetic_authority_${suffix}`;
        const externalAccountId = (BigInt(`0x${suffix.slice(0, 12)}`) + 1_000_000n).toString();
        const receivedAt = new Date(Date.now() - 120_000);
        const originalConnectedAt = new Date(receivedAt.getTime() - 60_000);
        const replacementConnectedAt = new Date(receivedAt.getTime() + 60_000);
        const replacementTokenExpiresAt = new Date(receivedAt.getTime() + 24 * 60 * 60_000);
        const prisma = createPrismaClient({ databaseUrl, poolMax: 3 });
        const store = new PrismaDeviceSyncControlPlaneStore({
          codec: connectionCodec,
          prisma,
          providerAccountBlindIndexKey: Buffer.alloc(32, 23),
        });
        const providerFetch = vi.fn(async () => {
          throw new Error("Superseded Synthetic work must not call the provider.");
        });
        const rawBody = Buffer.from(JSON.stringify({ externalAccountId, event: "deauthorize" }));
        const registry = createDeviceSyncRegistry([{
          provider: "synthetic",
          descriptor: {
            provider: "synthetic", displayName: "Synthetic", transportModes: ["webhook_push"],
            connection: { kind: "oauth2", callbackPath: "/oauth/synthetic/callback", defaultScopes: [] },
            webhook: { path: "/webhooks/synthetic", deliveryMode: "notification", supportsAdmin: false },
            normalization: { metricFamilies: ["activity"], snapshotParser: "schema" },
            sourcePriorityHints: { defaultPriority: 50, metricFamilies: { activity: 50 } },
          },
          connectionHandler: {
            beginConnection: providerFetch, completeConnection: providerFetch, refreshTokens: providerFetch,
          },
          webhookHandler: {
            async verifyAndParseWebhook(context) {
              expect(context.rawBody).toEqual(rawBody);
              return {
                acceptanceMode: "durable_webhook_work", eventType: "athlete.deauthorized", externalAccountId,
                traceId: `synthetic_deauthorization_${suffix}`, occurredAt: receivedAt.toISOString(),
                jobs: [{ kind: "deauthorize", priority: 100, dedupeKey: `deauthorize:${externalAccountId}`,
                  payload: { eventType: "athlete.deauthorized", occurredAt: receivedAt.toISOString(), resourceId: externalAccountId, resourceType: "athlete" } }],
              };
            },
          },
          jobExecutor: { executeJob: providerFetch },
        }]);
        let traceId: string | null = null;

        setHostedSecureBoxStringTestCodecForTests({
          decrypt: (codecInput) => codecInput.value,
          encrypt: (codecInput) => codecInput.value,
        });
        try {
          await prisma.hostedMember.create({ data: { id: memberId } });
          await prisma.hostedConsentGrant.create({
            data: {
              createdAt: receivedAt,
              documentVersionsJson: {},
              grantedAt: receivedAt,
              memberId,
              scope: "launch.health-data",
              source: "prepared-webhook-authority-test",
              status: "granted",
              updatedAt: receivedAt,
            },
          });
          const original = await store.upsertConnection({
            connectedAt: originalConnectedAt.toISOString(),
            displayName: "Synthetic A",
            existingAccountPolicy: "replace",
            externalAccountId,
            metadata: { connectionEpoch: "a" },
            nextReconcileAt: null,
            ownerId: memberId,
            provider: "synthetic",
            scopes: ["activity:read_all"],
            status: "active",
            tokens: {
              accessToken: "access-token-a",
              accessTokenExpiresAt: replacementTokenExpiresAt.toISOString(),
              refreshToken: "refresh-token-a",
            },
          });
          const prepareService = createIngressService({
            headers: new Headers(),
            provider: "synthetic",
            registry,
            store,
          });
          const prepared = await prepareService.prepareWebhookForDurableEnqueue(
            "synthetic",
            rawBody,
            receivedAt,
          );
          traceId = prepared.traceId;
          expect(prepared).toMatchObject({
            acceptanceMode: "durable_webhook_work",
            eventType: "athlete.deauthorized",
            externalAccountId,
            jobs: [expect.objectContaining({ kind: "deauthorize" })],
            receivedAt: receivedAt.toISOString(),
          });

          const replacement = await store.upsertConnection({
            connectedAt: replacementConnectedAt.toISOString(),
            displayName: "Synthetic B",
            existingAccountPolicy: "replace",
            externalAccountId,
            metadata: { connectionEpoch: "b" },
            nextReconcileAt: null,
            ownerId: memberId,
            provider: "synthetic",
            scopes: ["activity:read_all"],
            status: "active",
            tokens: {
              accessToken: "access-token-b",
              accessTokenExpiresAt: replacementTokenExpiresAt.toISOString(),
              refreshToken: "refresh-token-b",
            },
          });
          expect(replacement.id).toBe(original.id);
          expect(replacement.connectedAt).toBe(replacementConnectedAt.toISOString());
          expect(replacementConnectedAt.getTime()).toBeGreaterThan(receivedAt.getTime());

          const connectionSelect = {
            accessTokenEncrypted: true,
            accessTokenExpiresAt: true,
            connectedAt: true,
            credentialKind: true,
            keyVersion: true,
            lastErrorCode: true,
            lastErrorMessage: true,
            lastWebhookAt: true,
            metadataJson: true,
            nextReconcileAt: true,

            refreshTokenEncrypted: true,
            scopesJson: true,
            setupExpiresAt: true,
            setupPhase: true,
            status: true,
            tokenVersion: true,
            updatedAt: true,
          } as const;
          const replacementBefore = await prisma.deviceConnection.findUniqueOrThrow({
            select: connectionSelect,
            where: { id: replacement.id },
          });
          expect(replacementBefore).toMatchObject({
            accessTokenEncrypted: "enc:access-token-b",
            connectedAt: replacementConnectedAt,
            lastWebhookAt: null,
            metadataJson: { connectionEpoch: "b" },
            refreshTokenEncrypted: "enc:refresh-token-b",
            setupExpiresAt: null,
            setupPhase: null,
            status: "active",
          });

          const consumeService = createIngressService({
            headers: new Headers(),
            provider: "synthetic",
            registry,
            store,
          });
          await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
            accepted: true,
            duplicate: false,
          });

          expect(providerFetch).not.toHaveBeenCalled();
          await expect(prisma.deviceWebhookTrace.findUniqueOrThrow({
            select: {
              claimToken: true,
              processingExpiresAt: true,
              receivedAt: true,
              status: true,
            },
            where: {
              provider_traceId: {
                provider: "synthetic",
                traceId: prepared.traceId,
              },
            },
          })).resolves.toEqual({
            claimToken: null,
            processingExpiresAt: null,
            receivedAt,
            status: "processed",
          });
          await expect(prisma.deviceConnection.findUniqueOrThrow({
            select: connectionSelect,
            where: { id: replacement.id },
          })).resolves.toEqual(replacementBefore);
          await expect(prisma.deviceConnectionSource.count({
            where: { connectionId: replacement.id },
          })).resolves.toBe(0);
          await expect(prisma.deviceSyncDirtyConnection.count({
            where: { connectionId: replacement.id },
          })).resolves.toBe(0);
          await expect(prisma.deviceSyncDirtyPayload.count({
            where: { connectionId: replacement.id },
          })).resolves.toBe(0);
          await expect(prisma.deviceSyncSignal.count({
            where: { connectionId: replacement.id },
          })).resolves.toBe(0);
          await expect(prisma.hostedMailboxItem.count({
            where: { userId: memberId },
          })).resolves.toBe(0);

          await expect(consumeService.handlePreparedWebhook(prepared)).resolves.toMatchObject({
            accepted: true,
            duplicate: true,
          });
          await expect(prisma.deviceConnection.findUniqueOrThrow({
            select: connectionSelect,
            where: { id: replacement.id },
          })).resolves.toEqual(replacementBefore);
        } finally {
          try {
            if (traceId) {
              await prisma.deviceWebhookTrace.deleteMany({
                where: { provider: "synthetic", traceId },
              });
            }
            await prisma.deviceOauthSession.deleteMany({ where: { userId: memberId } });
            await prisma.hostedMember.deleteMany({ where: { id: memberId } });
          } finally {
            await prisma.$disconnect();
            setHostedSecureBoxStringTestCodecForTests(null);
          }
        }
      },
    );

  },
);

function isClearlyLocalPostgresUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "postgresql:"
      && ["127.0.0.1", "::1", "localhost"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

const LOCAL_CRYPTO_ENV_KEYS = [
  "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID",
  "HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK",
  "HOSTED_CRYPTO_ENV",
  "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION",
  "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM",
  "HOSTED_CRYPTO_GCP_KMS_API_ROOT",
  "HOSTED_CRYPTO_GCP_WEB_WRAP_KEY_NAME",
  "HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_JWK",
  "HOSTED_CRYPTO_LOCAL_KMS_WRAP_KEY",
] as const;

function configureLocalCryptoForTest(): () => void {
  const previous = new Map(
    LOCAL_CRYPTO_ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  const authorityKey = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { format: "jwk" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const automationKey = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { format: "jwk" },
    publicKeyEncoding: { format: "jwk" },
  });
  Object.assign(process.env, {
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID: "prepared-webhook-authority-test-key",
    HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK:
      JSON.stringify(automationKey.publicKey),
    HOSTED_CRYPTO_ENV: "test",
    HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION:
      "projects/murph-test/locations/global/keyRings/test/cryptoKeys/authority/cryptoKeyVersions/1",
    HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM: authorityKey.publicKey,
    HOSTED_CRYPTO_GCP_KMS_API_ROOT: "local://murph-hosted-kms",
    HOSTED_CRYPTO_GCP_WEB_WRAP_KEY_NAME:
      "projects/murph-test/locations/global/keyRings/test/cryptoKeys/web-wrap",
    HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_JWK:
      JSON.stringify(authorityKey.privateKey),
    HOSTED_CRYPTO_LOCAL_KMS_WRAP_KEY: Buffer.alloc(32, 23).toString("base64"),
  });
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}
