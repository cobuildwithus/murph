import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CloudflareHostedControlMalformedResponseError,
  createCloudflareHostedControlClient,
} from "@murphai/cloudflare-hosted-control/client";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts";
import { generateHostedUserRecipientKeyPair, generateHostedUserRecipientMlKem768KeyPair, wrapHostedBrowserSessionKey } from "@murphai/runtime-state";
import { loadBrowserVaultExport } from "../src/lib/browser-vault/export";
import { createJsonPostRequest } from "./route-test-helpers";

vi.mock("server-only", () => ({}));

const TEST_BROWSER_VAULT_METRIC_BUCKET_IDS = Array.from(
  { length: 32 },
  (_, index) => index.toString(16).padStart(2, "0"),
);

const mocks = vi.hoisted(() => ({
  prepareProgressShareExport: vi.fn(),
  openHealthTexts: vi.fn(),
  assertHostedAppSessionCurrentTx: vi.fn(),
  afterResponse: vi.fn((callback: () => void | Promise<void>) => {
    void callback();
  }),
  assertHostedConsentScopeGranted: vi.fn(),
  assertHostedLaunchRequiredConsentGranted: vi.fn(),
  assertHostedOnboardingMutationOrigin: vi.fn(),
  getPrisma: vi.fn(),
  hasPendingDirtyConnectionForUser: vi.fn(),
  prismaClient: {
    label: "test-prisma",
  },
  readHostedExecutionControlClientIfConfigured: vi.fn(),
  readHostedHealthDataConsentState: vi.fn(),
  readHostedWorkspace: vi.fn(),
  requireActivePrivyMemberAuth: vi.fn(),
  requireHostedAppSessionFromRequest: vi.fn(),
  signalHostedBrowserVaultRefreshRuntime: vi.fn(),
  verifySensitiveActionChallenge: vi.fn(),
  consumeSensitiveActionChallenge: vi.fn(),
  readHostedWorkspaceBrowserVaultSourceStateHash: vi.fn<(snapshotRef: unknown) => string | null>(() => null),
}));

vi.mock("@/src/lib/health-wins/crypto", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/health-wins/crypto")>(),
  openHealthTexts: mocks.openHealthTexts,
}));

vi.mock("@/src/lib/game/progress/share-export", () => ({ prepareProgressShareExport: mocks.prepareProgressShareExport }));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: mocks.afterResponse,
  };
});

vi.mock("@/src/lib/hosted-execution/control", () => ({
  readHostedExecutionControlClientIfConfigured:
    mocks.readHostedExecutionControlClientIfConfigured,
}));

vi.mock("@/src/lib/hosted-orchestration/signal-runtime", () => ({
  signalHostedBrowserVaultRefreshRuntime:
    mocks.signalHostedBrowserVaultRefreshRuntime,
}));

vi.mock("@/src/lib/hosted-onboarding/app-session", () => ({
  assertHostedAppSessionCurrentTx: mocks.assertHostedAppSessionCurrentTx,
  requireActiveHostedAppSessionFromRequest: mocks.requireActivePrivyMemberAuth,
  requireHostedAppSessionFromRequest: mocks.requireHostedAppSessionFromRequest,
}));

vi.mock("@/src/lib/hosted-onboarding/csrf", () => ({
  assertHostedOnboardingMutationOrigin: mocks.assertHostedOnboardingMutationOrigin,
}));

vi.mock("@/src/lib/legal/consent", () => ({
  assertHostedConsentScopeGranted: mocks.assertHostedConsentScopeGranted,
  assertHostedLaunchRequiredConsentGranted: mocks.assertHostedLaunchRequiredConsentGranted,
  readHostedHealthDataConsentState: mocks.readHostedHealthDataConsentState,
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: mocks.getPrisma,
}));

vi.mock("@/src/lib/hosted-workspace/store", () => ({
  readHostedWorkspace: mocks.readHostedWorkspace,
  readHostedWorkspaceBrowserVaultSourceStateHash:
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash,
}));

vi.mock("@/src/lib/sensitive-actions/server", () => ({
  buildSettingsSensitiveActionBinding: vi.fn(() => "a".repeat(64)),
  verifySensitiveActionChallenge: mocks.verifySensitiveActionChallenge,
  consumeSensitiveActionChallenge: mocks.consumeSensitiveActionChallenge,
}));

vi.mock("@/src/lib/device-sync/prisma-store/dirty-connections", () => ({
  PrismaHostedDirtyConnectionStore: class PrismaHostedDirtyConnectionStore {
    async hasPendingDirtyConnectionForUser(userId: string): Promise<boolean> {
      return Boolean(await mocks.hasPendingDirtyConnectionForUser(userId));
    }
  },
}));

type SettingsVaultExportSessionRouteModule = typeof import("../app/api/settings/vault-export/session/route");

let settingsVaultExportSessionRoute: SettingsVaultExportSessionRouteModule;

describe("Settings vault export session route", () => {
  beforeAll(async () => {
    settingsVaultExportSessionRoute = await import("../app/api/settings/vault-export/session/route");
  });

  afterEach(async () => {
    await vi.dynamicImportSettled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prepareProgressShareExport.mockResolvedValue(async function* () {});
    mocks.signalHostedBrowserVaultRefreshRuntime.mockResolvedValue({
      signalAccepted: true,
      workflowId: "hosted-user-runtime:member_123",
    });
    mocks.afterResponse.mockImplementation((callback: () => void | Promise<void>) => {
      void callback();
    });
    mocks.assertHostedOnboardingMutationOrigin.mockReturnValue(undefined);
    mocks.getPrisma.mockReturnValue(mocks.prismaClient);
    mocks.hasPendingDirtyConnectionForUser.mockResolvedValue(false);
    mocks.assertHostedLaunchRequiredConsentGranted.mockResolvedValue(undefined);
    mocks.readHostedHealthDataConsentState.mockResolvedValue("granted");
    mocks.requireActivePrivyMemberAuth.mockResolvedValue({
      member: {
        id: "member_123",
      },
    });
    mocks.requireHostedAppSessionFromRequest.mockResolvedValue({
      member: {
        id: "member_123",
      },

      sessionId: "session_123",
    });
    mocks.verifySensitiveActionChallenge.mockResolvedValue({
      bindingHash: "a".repeat(64),
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      kind: "vault.export",
      memberId: "member_123",
      tokenHash: "b".repeat(64),
    });
    mocks.consumeSensitiveActionChallenge.mockResolvedValue(undefined);
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue(null);
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: null,
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: null,
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "1",
    });
  });

  it.each([generateHostedUserRecipientKeyPair, generateHostedUserRecipientMlKem768KeyPair])(
    "rejects a private recipient before verifying the export challenge", async (generateKeys) => {
      const { privateKeyJwk } = await generateKeys();
      const response = await settingsVaultExportSessionRoute.POST(createJsonPostRequest(
        "https://join.example.test/api/settings/vault-export/session", { browserPublicKeyJwk: privateKeyJwk },
      ));
      expect(response.status).toBe(400);
      expect(mocks.verifySensitiveActionChallenge).not.toHaveBeenCalled();
    },
  );

  it.each([generateHostedUserRecipientKeyPair, generateHostedUserRecipientMlKem768KeyPair])(
    "verifies and only then consumes the challenge for %s", async (generateKeys) => {
      const browser = await generateKeys();
      const replicaRef = createReplicaRef();
      mocks.readHostedWorkspace.mockResolvedValue({
        browserVaultReplicaRef: replicaRef,
        createdAt: "2026-04-20T08:00:00.000Z",
        checkpointedAt: "2026-04-20T08:00:00.000Z",
        redactedStatusJson: {},
        nextWakeAt: null,
        nextWakeReason: null,
        snapshotRef: createSnapshotRef("a"),
        updatedAt: "2026-04-20T08:00:00.000Z",
        userId: "member_123",
        version: "1",
      });
      mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue(replicaRef.sourceBundleHash);
      const createBrowserVaultExportSession = vi.fn().mockResolvedValue({
        encryptedReplica: createReplicaEnvelope(),
        replicaAad: createReplicaAad(),
        replicaKeyEnvelope: await wrapHostedBrowserSessionKey({
          keyBytes: new Uint8Array(32), keyId: replicaRef.keyId, publicKeyJwk: browser.publicKeyJwk,
          purpose: "browser-vault-replica", userId: "member_123",
        }),
        replicaRef,
        state: "ready",
      });
      const createBrowserVaultSession = vi.fn();
      mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
        createBrowserVaultExportSession,
        createBrowserVaultSession,
      });

      const response = await settingsVaultExportSessionRoute.POST(
        createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
          authorization: {
            signature: `0x${"11".repeat(65)}`,
            token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
          },
          browserPublicKeyJwk: browser.publicKeyJwk,
          requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS,
          requestedShards: ["core", "labs", "metricsIndex"],
        }),
      );

      expect(response.status).toBe(200);
      expect(mocks.requireHostedAppSessionFromRequest).toHaveBeenCalledWith(expect.any(Request));
      expect(mocks.requireActivePrivyMemberAuth).not.toHaveBeenCalled();
      expect(mocks.assertHostedLaunchRequiredConsentGranted).toHaveBeenCalledWith({
        memberId: "member_123",
        prisma: mocks.prismaClient,
      });
      expect(mocks.verifySensitiveActionChallenge).toHaveBeenCalledWith({
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        bindingHash: "a".repeat(64),
        kind: "vault.export",
        memberId: "member_123",
        prisma: mocks.prismaClient,

      });
      expect(createBrowserVaultExportSession).toHaveBeenCalledExactlyOnceWith({
        ...(browser.publicKeyJwk.kty === "EC" && { settingsExportP256Fallback: true }),
        acceptsBucketedReplica: true, browserPublicKeyJwk: browser.publicKeyJwk, replicaRef, userId: "member_123",
      });
      expect(createBrowserVaultSession).not.toHaveBeenCalled();
      expect(mocks.consumeSensitiveActionChallenge).toHaveBeenCalledTimes(1);
      // Consume must happen after the encrypted replica is fetched, so a fetch
      // failure aborts the response without releasing the one-time challenge.
      expect(
        mocks.consumeSensitiveActionChallenge.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        createBrowserVaultExportSession.mock.invocationCallOrder[0],
      );
    },
  );

  it.each(["missing", "revoked"])("exports retained data without processing when health consent is %s", async (consent) => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    mocks.readHostedHealthDataConsentState.mockResolvedValue(consent);
    mocks.hasPendingDirtyConnectionForUser.mockResolvedValueOnce(true);
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: createSnapshotRef("b"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "2",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue("c".repeat(64));
    const createBrowserVaultExportSession = vi.fn().mockResolvedValue({
      encryptedReplica: createReplicaEnvelope(),
      replicaAad: createReplicaAad(),
      replicaKeyEnvelope: createReplicaKeyEnvelope(),
      replicaRef,
      state: "ready",
    });
    const createBrowserVaultSession = vi.fn();
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession,
      createBrowserVaultSession,
    });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
        requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS,
        requestedShards: ["core", "labs", "metricsIndex"],
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.assertHostedLaunchRequiredConsentGranted).not.toHaveBeenCalled();
    if (consent === "missing") {
      expect(mocks.assertHostedConsentScopeGranted).toHaveBeenCalledWith(expect.objectContaining({ scope: "launch.legal" }));
    }
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
    expect(createBrowserVaultExportSession).toHaveBeenCalledWith({
      settingsExportP256Fallback: true,
      acceptsBucketedReplica: true,
      browserPublicKeyJwk: browser.publicKeyJwk,
      replicaRef,
      userId: "member_123",
    });
    expect(createBrowserVaultSession).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      deviceSyncImportPending: true,
      freshness: "stale",
      refreshPending: true,
      state: "ready",
    });
  });

  it.each([
    {
      requestedShards: ["core", "labs", "metricsIndex"],
    },
    {
      requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS,
    },
    {
      requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS.slice(1),
      requestedShards: ["core", "labs", "metricsIndex"],
    },
    {
      requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS,
      requestedShards: ["core", "metricsIndex"],
    },
  ])("rejects partial Settings export capability %#", async (capability) => {
    const browser = await generateHostedUserRecipientKeyPair();

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest(
        "https://join.example.test/api/settings/vault-export/session",
        {
          authorization: {
            signature: `0x${"11".repeat(65)}`,
            token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
          },
          browserPublicKeyJwk: browser.publicKeyJwk,
          ...capability,
        },
      ),
    );

    expect(response.status).toBe(400);
    expect(mocks.verifySensitiveActionChallenge).not.toHaveBeenCalled();
    expect(mocks.readHostedExecutionControlClientIfConfigured).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "BROWSER_VAULT_SESSION_INVALID_REQUEST" },
    });
  });

  it.each(["missing", "revoked"])("does not wake processing when consent becomes %s during export authorization", async (consent) => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    mocks.readHostedHealthDataConsentState
      .mockResolvedValueOnce("granted")
      .mockResolvedValueOnce(consent);
    mocks.hasPendingDirtyConnectionForUser.mockResolvedValueOnce(true);
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      createdAt: "2026-04-20T08:00:00.000Z",
      nextWakeAt: null,
      nextWakeReason: null,
      redactedStatusJson: {},
      snapshotRef: createSnapshotRef("c"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "3",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue("d".repeat(64));
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession: vi.fn().mockResolvedValue({
        encryptedReplica: createReplicaEnvelope(),
        replicaAad: createReplicaAad(),
        replicaKeyEnvelope: createReplicaKeyEnvelope(),
        replicaRef,
        state: "ready",
      }),
    });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.readHostedHealthDataConsentState).toHaveBeenCalledTimes(2);
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      deviceSyncImportPending: true,
      freshness: "stale",
      refreshPending: true,
      state: "ready",
    });
  });

  it("does not wake processing when consent is withdrawn before the deferred refresh runs", async () => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    let runAfterResponse: (() => void | Promise<void>) | undefined;
    mocks.afterResponse.mockImplementationOnce((callback: () => void | Promise<void>) => {
      runAfterResponse = callback;
    });
    mocks.hasPendingDirtyConnectionForUser.mockResolvedValueOnce(true);
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      createdAt: "2026-04-20T08:00:00.000Z",
      nextWakeAt: null,
      nextWakeReason: null,
      redactedStatusJson: {},
      snapshotRef: createSnapshotRef("d"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "4",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue("e".repeat(64));
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession: vi.fn().mockResolvedValue({
        encryptedReplica: createReplicaEnvelope(),
        replicaAad: createReplicaAad(),
        replicaKeyEnvelope: createReplicaKeyEnvelope(),
        replicaRef,
        state: "ready",
      }),
    });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(response.status).toBe(200);
    expect(runAfterResponse).toBeTypeOf("function");
    mocks.readHostedHealthDataConsentState.mockResolvedValue("revoked");
    await runAfterResponse?.();
    expect(mocks.readHostedHealthDataConsentState).toHaveBeenCalledTimes(3);
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
  });

  it("does not wake processing when consent is withdrawn while the retained replica is fetched", async () => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    const readySession = {
      encryptedReplica: createReplicaEnvelope(),
      replicaAad: createReplicaAad(),
      replicaKeyEnvelope: createReplicaKeyEnvelope(),
      replicaRef,
      state: "ready" as const,
    };
    let resolveBrowserVaultSession: ((session: typeof readySession) => void) | undefined;
    const browserVaultSession = new Promise<typeof readySession>((resolve) => {
      resolveBrowserVaultSession = resolve;
    });
    const createBrowserVaultExportSession = vi.fn(() => browserVaultSession);
    mocks.hasPendingDirtyConnectionForUser.mockResolvedValueOnce(true);
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      createdAt: "2026-04-20T08:00:00.000Z",
      nextWakeAt: null,
      nextWakeReason: null,
      redactedStatusJson: {},
      snapshotRef: createSnapshotRef("e"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "5",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue("f".repeat(64));
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession,
    });

    const responsePromise = settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );
    await vi.waitFor(() => {
      expect(createBrowserVaultExportSession).toHaveBeenCalledTimes(1);
    });
    mocks.readHostedHealthDataConsentState.mockResolvedValue("revoked");
    resolveBrowserVaultSession?.(readySession);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    await vi.waitFor(() => {
      expect(mocks.readHostedHealthDataConsentState).toHaveBeenCalledTimes(3);
    });
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
  });

  it.each(["granted", "revoked"])(
    "reports workspace read failures as server errors with %s consent",
    async (consent) => {
      const browser = await generateHostedUserRecipientKeyPair();
      mocks.readHostedHealthDataConsentState.mockResolvedValue(consent);
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const failure of [new Error("Database unavailable"), new TypeError("Decrypt failed")]) {
          mocks.readHostedWorkspace.mockRejectedValueOnce(failure);
          const response = await settingsVaultExportSessionRoute.POST(
            createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
              authorization: {
                signature: `0x${"11".repeat(65)}`,
                token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
              },
              browserPublicKeyJwk: browser.publicKeyJwk,
            }),
          );
          expect(response.status).toBe(500);
          await expect(response.json()).resolves.toMatchObject({ error: { code: "INTERNAL_ERROR" } });
        }
        expect(errorLog).toHaveBeenCalledTimes(2);
        expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
        expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("refuses Settings vault export sessions without consuming the challenge when the replica is missing", async () => {
    const browser = await generateHostedUserRecipientKeyPair();
    const createBrowserVaultExportSession = vi.fn();
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({ createBrowserVaultExportSession });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(response.status).toBe(409);
    expect(mocks.verifySensitiveActionChallenge).toHaveBeenCalledTimes(1);
    expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
    expect(createBrowserVaultExportSession).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "BROWSER_VAULT_SESSION_NOT_FRESH",
        retryable: true,
      },
    });
  });

  it("downloads saved summaries through Settings after withdrawal without a retained replica", async () => {
    const createdAt = new Date("2030-09-12T16:04:00.000Z");
    const memberId = "synthetic-recording-owner";
    const rows = Array.from({ length: 71 }, (_, index) => {
      const id = `b41bb55e-c1e5-411a-ba8a-${String(index).padStart(12, "0")}`;
      return { id, memberId, day: "2030-09-12", createdAt, postId: null, summaryEncrypted: `sealed-${id}` };
    });
    const receipt = { kind: "occurrence", standard: [0, 23, 39], class: "fixture-class", dose: 1, unit: "fixture-unit", reference: [0, 17, 31], personal: null,
      settlement: { version: 1, state: { expectedDates: 4 } }, sourceKind: "fixture-action", sourceId: "fixture-id", weekStart: "2030-09-09", modelVersion: "m1", catalogVersion: "c1" };
    const summary = (id: string) => ({ id, kind: "other", startedAt: "2030-09-12T15:08:00.000Z", elapsedSec: 711, movingSec: 710 });
    const findMany = vi.fn().mockImplementation(({ take, where }) => {
      const cursorId = where.OR?.[1].id.gt;
      return rows.filter(row => !cursorId || row.id > cursorId).slice(0, take);
    });
    mocks.requireHostedAppSessionFromRequest.mockResolvedValue({ member: { id: memberId }, sessionId: "export-session" });
    mocks.getPrisma.mockReturnValue({
      healthActivity: { findMany },
      healthNotificationRead: { findUnique: vi.fn().mockResolvedValue({ through: createdAt }) },
      healthProfilePin: { findMany: vi.fn().mockResolvedValue([{ sourceKey: "age", specEncrypted: "sealed-pin" }]) },
      gameProfile: { findUnique: vi.fn().mockResolvedValue({ coverKind: "art", coverArt: "gold" }) },
      healthWorkingOn: { findMany: vi.fn().mockResolvedValue([]) },
      healthWorkingOnCheer: { findMany: vi.fn().mockResolvedValue([]) },
      healthTimeEntry: { findMany: vi.fn().mockResolvedValue([{ lookup: "fixture-lookup", kind: "occurrence", sequence: 2, day: createdAt, createdAt, receiptEncrypted: "fixture-sealed" }]) },
      healthCommitment: { findMany: vi.fn().mockResolvedValue([]) },
      healthIdeaSnooze: { findMany: vi.fn().mockResolvedValue([]) },
      healthCommitmentReminder: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: (run: (tx: object) => Promise<void>) => run(mocks.prismaClient),
    });
    mocks.readHostedHealthDataConsentState.mockResolvedValue("revoked");
    mocks.openHealthTexts.mockImplementation((entries: { rowId: string }[]) => entries.map(entry =>
      JSON.stringify(entry.rowId === "age" ? { kind: "age" } : entry.rowId === "fixture-lookup" ? receipt : summary(entry.rowId))));

    const result = await loadBrowserVaultExport({
      authorization: {
        method: "passkey", token: "synthetic-export-token",
        assertion: { type: "public-key", id: "synthetic-proof", rawId: "synthetic-proof", clientExtensionResults: {},
          response: { authenticatorData: "proof", clientDataJSON: "proof", signature: "proof" } },
      },
      fetchImpl: (input, init) => settingsVaultExportSessionRoute.POST(new Request(new URL(String(input), "https://export.example.test"), init)),
    });

    expect(JSON.parse(await result.blob.text())).toEqual({
      browserVault: null, exportedAt: result.generatedAt, progressShares: [],
      healthProfile: { notificationsSeenThrough: createdAt.toISOString(), cover: { art: "gold" }, pins: [{ key: "age", kind: "age" }], workingOn: [] },
      healthTimeEntries: [{ ...receipt, sequence: 2, day: "2030-09-12", createdAt: createdAt.toISOString() }],
      recordedActivities: rows.map(row => ({ ...summary(row.id), day: row.day, createdAt: createdAt.toISOString(), postId: null })),
    });
    expect(findMany).toHaveBeenCalledTimes(2);
    for (const [query] of findMany.mock.calls) {
      expect(query.where).toMatchObject({ memberId, deletedAt: null });
    }
    const opened = mocks.openHealthTexts.mock.calls.flatMap(([entries]) => entries);
    expect(opened).toEqual([
      ...rows.map(row => ({ memberId, rowId: row.id, table: "health_activity", field: "summary", value: row.summaryEncrypted })),
      { memberId, rowId: "age", table: "health_profile_pin", field: "spec", value: "sealed-pin" },
      { memberId, rowId: "fixture-lookup", table: "health_time_entry", field: "receipt:occurrence:2030-09-12", value: "fixture-sealed" },
    ]);
    expect(mocks.assertHostedAppSessionCurrentTx).toHaveBeenCalledTimes(8);
    expect(mocks.consumeSensitiveActionChallenge.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.openHealthTexts.mock.invocationCallOrder[0]!);
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
  });

  it("asks an active member with saved summaries to retry while the replica is prepared", async () => {
    const findMany = vi.fn().mockResolvedValue([{
      memberId: "member_123", id: "c52cc66f-0d1e-4f4a-9a3b-000000000001", day: "2030-09-12",
      createdAt: new Date("2030-09-12T16:04:00.000Z"), postId: null, summaryEncrypted: "sealed-summary",
    }]);
    mocks.getPrisma.mockReturnValue({ healthActivity: { findMany } });
    const browser = await generateHostedUserRecipientKeyPair();
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({ createBrowserVaultExportSession: vi.fn() });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
        includeRecordedActivities: true,
      }),
    );

    expect(response.status).toBe(409);
    expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
    expect(mocks.openHealthTexts).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "BROWSER_VAULT_SESSION_NOT_FRESH", retryable: true },
    });
  });

  it("preserves the retained-replica response for an older export client after withdrawal", async () => {
    const healthActivity = { findMany: vi.fn() };
    mocks.getPrisma.mockReturnValue({ healthActivity });
    const browser = await generateHostedUserRecipientKeyPair();
    mocks.readHostedHealthDataConsentState.mockResolvedValue("revoked");
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession: vi.fn(),
    });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(healthActivity.findMany).not.toHaveBeenCalled();
    expect(response.status).toBe(409);
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).not.toHaveBeenCalled();
    expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "BROWSER_VAULT_RETAINED_REPLICA_UNAVAILABLE",
        message: expect.stringContaining("retained dashboard export"),
        retryable: true,
      },
    });
  });

  it("exports the retained replica and schedules refresh when the source state has moved", async () => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: createSnapshotRef("b"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "1",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue("c".repeat(64));
    const createBrowserVaultExportSession = vi.fn().mockResolvedValue({
      encryptedReplica: createReplicaEnvelope(),
      replicaAad: createReplicaAad(),
      replicaKeyEnvelope: createReplicaKeyEnvelope(),
      replicaRef,
      state: "ready",
    });
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({ createBrowserVaultExportSession });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.verifySensitiveActionChallenge).toHaveBeenCalledTimes(1);
    expect(mocks.consumeSensitiveActionChallenge).toHaveBeenCalledTimes(1);
    expect(createBrowserVaultExportSession).toHaveBeenCalledWith({
      settingsExportP256Fallback: true,
      acceptsBucketedReplica: false,
      browserPublicKeyJwk: browser.publicKeyJwk,
      replicaRef,
      userId: "member_123",
    });
    await vi.dynamicImportSettled();
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).toHaveBeenCalledWith({
      userId: "member_123",
    });
    await expect(response.json()).resolves.toMatchObject({
      deviceSyncImportPending: false,
      freshness: "stale",
      refreshPending: true,
      state: "ready",
    });
  });

  it("exports the retained replica and schedules refresh when device import is pending", async () => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: createSnapshotRef("a"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "1",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue(replicaRef.sourceBundleHash);
    mocks.hasPendingDirtyConnectionForUser.mockResolvedValueOnce(true);
    const createBrowserVaultExportSession = vi.fn().mockResolvedValue({
      encryptedReplica: createReplicaEnvelope(),
      replicaAad: createReplicaAad(),
      replicaKeyEnvelope: createReplicaKeyEnvelope(),
      replicaRef,
      state: "ready",
    });
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({ createBrowserVaultExportSession });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.verifySensitiveActionChallenge).toHaveBeenCalledTimes(1);
    expect(mocks.consumeSensitiveActionChallenge).toHaveBeenCalledTimes(1);
    expect(createBrowserVaultExportSession).toHaveBeenCalledTimes(1);
    await vi.dynamicImportSettled();
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).toHaveBeenCalledWith({
      userId: "member_123",
    });
    await expect(response.json()).resolves.toMatchObject({
      deviceSyncImportPending: true,
      freshness: "fresh",
      refreshPending: true,
      state: "ready",
    });
  });

  it("exports the retained replica conservatively when dirty-state lookup fails", async () => {
    const browser = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: replicaRef,
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: createSnapshotRef("a"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "1",
    });
    mocks.readHostedWorkspaceBrowserVaultSourceStateHash.mockReturnValue(replicaRef.sourceBundleHash);
    mocks.hasPendingDirtyConnectionForUser.mockRejectedValueOnce(
      new Error("dirty connection lookup failed"),
    );
    const createBrowserVaultExportSession = vi.fn().mockResolvedValue({
      encryptedReplica: createReplicaEnvelope(),
      replicaAad: createReplicaAad(),
      replicaKeyEnvelope: createReplicaKeyEnvelope(),
      replicaRef,
      state: "ready",
    });
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({ createBrowserVaultExportSession });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        authorization: {
          signature: `0x${"11".repeat(65)}`,
          token: "sac_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
        },
        browserPublicKeyJwk: browser.publicKeyJwk,
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.consumeSensitiveActionChallenge).toHaveBeenCalledTimes(1);
    expect(createBrowserVaultExportSession).toHaveBeenCalledTimes(1);
    await vi.dynamicImportSettled();
    expect(mocks.signalHostedBrowserVaultRefreshRuntime).toHaveBeenCalledWith({
      userId: "member_123",
    });
    await expect(response.json()).resolves.toMatchObject({
      deviceSyncImportPending: true,
      freshness: "fresh",
      refreshPending: true,
      state: "ready",
    });
  });

  it.each(["legacy export", "bucketed export"] as const)("returns a 502 for an invalid upstream %s session without consuming export approval", async (kind) => {
    const browser = await generateHostedUserRecipientKeyPair();
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: createReplicaRef(),
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: createSnapshotRef("a"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "1",
    });
    const createBrowserVaultExportSession = vi.fn().mockRejectedValue(
      new CloudflareHostedControlMalformedResponseError(
        new Error("Synthetic response validation failure."),
      ),
    );

    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession,
    });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        browserPublicKeyJwk: browser.publicKeyJwk,
        ...(kind === "bucketed export" ? {
          requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS,
          requestedShards: ["core", "labs", "metricsIndex"],
        } : {}),
      }),
    );

    expect(createBrowserVaultExportSession).toHaveBeenCalledTimes(1);
    expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_EXECUTION_CONTROL_INVALID_RESPONSE",
        message: "Hosted execution control plane returned an invalid browser vault session.",
        retryable: false,
      },
    });
  });

  it.each([
    ["x", Buffer.alloc(31).toString("base64url")],
    ["y", Buffer.alloc(33).toString("base64url")],
    ["x", "A".repeat(42) + "B"], // Nonzero padding bits in the final character.
    ["iv", Buffer.alloc(11).toString("base64")],
    ["ciphertext", Buffer.alloc(47).toString("base64")],
  ] as const)("preserves approval when a v1 envelope has an invalid %s", async (field, encoded) => {
    const { publicKeyJwk } = await generateHostedUserRecipientKeyPair();
    const replicaRef = createReplicaRef();
    const envelope = createReplicaKeyEnvelope();
    const recipient = envelope.recipients[0]!;
    if (field === "x" || field === "y") recipient.ephemeralPublicKeyJwk[field] = encoded;
    else recipient[field] = encoded;

    const client = createCloudflareHostedControlClient({
      baseUrl: "https://runner.example.test/",
      getBearerToken: async () => "fixture-token",
      fetchImpl: async () => Response.json({
        encryptedReplica: createReplicaEnvelope(), replicaAad: createReplicaAad(),
        replicaKeyEnvelope: envelope, replicaRef, state: "ready",
      }),
    });
    const fetchSession = vi.spyOn(client, "createBrowserVaultExportSession");
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue(client);
    mocks.readHostedWorkspace.mockResolvedValue({ browserVaultReplicaRef: replicaRef, version: "1" });
    const response = await settingsVaultExportSessionRoute.POST(createJsonPostRequest(
      "https://join.example.test/api/settings/vault-export/session", { browserPublicKeyJwk: publicKeyJwk },
    ));

    expect(response.status).toBe(502);
    await expect(fetchSession.mock.results[0]?.value).rejects.toMatchObject({
      cause: { message: expect.stringContaining(`.${field} must encode`) },
    });
    expect(mocks.verifySensitiveActionChallenge).toHaveBeenCalledOnce();
    expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
  });

  it.each(["legacy export", "bucketed export"] as const)("does not label a client bug as an invalid upstream %s session", async (kind) => {
    const browser = await generateHostedUserRecipientKeyPair();
    mocks.readHostedWorkspace.mockResolvedValue({
      browserVaultReplicaRef: createReplicaRef(),
      createdAt: "2026-04-20T08:00:00.000Z",
      checkpointedAt: "2026-04-20T08:00:00.000Z",
      redactedStatusJson: {},
      nextWakeAt: null,
      nextWakeReason: null,
      snapshotRef: createSnapshotRef("a"),
      updatedAt: "2026-04-20T08:00:00.000Z",
      userId: "member_123",
      version: "1",
    });
    const createBrowserVaultExportSession = vi.fn().mockRejectedValue(
      new TypeError("Synthetic client bug."),
    );

    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      createBrowserVaultExportSession,
    });

    const response = await settingsVaultExportSessionRoute.POST(
      createJsonPostRequest("https://join.example.test/api/settings/vault-export/session", {
        browserPublicKeyJwk: browser.publicKeyJwk,
        ...(kind === "bucketed export" ? {
          requestedMetricBuckets: TEST_BROWSER_VAULT_METRIC_BUCKET_IDS,
          requestedShards: ["core", "labs", "metricsIndex"],
        } : {}),
      }),
    );

    expect(createBrowserVaultExportSession).toHaveBeenCalledTimes(1);
    expect(mocks.consumeSensitiveActionChallenge).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
  });

});

function createReplicaRef() {
  return {
    byteLength: 128,
    dataVersion: "d".repeat(64),
    generatedAt: "2999-04-20T08:00:00.000Z",
    generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
    keyId: "browser-vault-replica:d",
    objectKey: "users/browser-vault-replicas/opaque/replica.json",
    replicaSchema: "murph.browser-vault-replica" as const,
    runtimeRootKeyId: "udrk:runtime:test-root",
    schema: "murph.hosted-browser-vault-replica-ref.v1" as const,
    sourceBundleHash: "a".repeat(64),
  };
}

function createSnapshotRef(hashCharacter: string) {
  const hash = hashCharacter.repeat(64);
  return {
    hash,
    key: `cloudflare-workspace-snapshots/${hash}.bundle`,
    size: 1024,
    updatedAt: "2026-04-20T08:00:00.000Z",
  };
}

function createReplicaAad() {
  return {
    dataVersion: "d".repeat(64),
    objectKey: "users/browser-vault-replicas/opaque/replica.json",
    purpose: "browser-vault-replica" as const,
    runtimeRootKeyId: "udrk:runtime:test-root",
    schema: "murph.browser-vault-replica" as const,
    sourceBundleHash: "a".repeat(64),
    userId: "member_123",
  };
}

function createReplicaEnvelope() {
  return {
    algorithm: "AES-GCM" as const,
    ciphertext: "ciphertext",
    iv: "iv",
    keyId: "browser-vault-replica:d",
    schema: "murph.hosted-cipher.v1",
    scope: "browser-vault-replica" as const,
  };
}

function createReplicaKeyEnvelope() {
  return {
    createdAt: "2026-04-20T08:00:00.000Z",
    keyId: "browser-vault-replica:d",
    purpose: "browser-vault-replica" as const,
    recipients: [
      {
        ciphertext: Buffer.alloc(48).toString("base64"),
        ephemeralPublicKeyJwk: {
          crv: "P-256",
          kty: "EC",
          x: Buffer.alloc(32, 1).toString("base64url"),
          y: Buffer.alloc(32, 2).toString("base64url"),
        },
        iv: Buffer.alloc(12).toString("base64"),
        keyId: "browser-vault-replica:d",
        kind: "browser-session" as const,
      },
    ],
    schema: "murph.hosted-browser-session-key-envelope.v1" as const,
    userId: "member_123",
  };
}
