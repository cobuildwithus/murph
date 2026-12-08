import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, vi } from "vitest";
import { initializeVault, runCanonicalWrite } from "@murphai/core";
import type {
  HostedRuntimeLogRequest,
  HostedWorkspaceCheckpointRequest,
  HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";
import type { HostedRuntimeDeviceSyncPort } from "../src/hosted-runtime-contracts.ts";
import {
  HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD,
} from "../src/hosted-runtime/canonical-write-receipt-log.ts";
import { enqueueHostedSystemMailboxItem } from "../src/hosted-runtime/system-mailbox.ts";
import { readHostedSystemMailboxState } from "../src/hosted-runtime/system-mailbox-state.ts";
import { createEmptyHostedMailboxImportState } from "../src/hosted-runtime/mailbox-state.ts";
import {
  TEST_NOW, TEST_USER_ID, createCanonicalReceiptLogArtifacts,
  createDeviceSyncResolvedConfig, createMailboxItem,
  createMailboxPort, createPlatform, createResolvedDeviceSyncSystemMailboxItem,
  createSnapshotDeviceSyncPort, createVaultSnapshotBundle, createWorkspacePort,
  createWorkspaceRuntimeJobInput, createWorkspaceState, removeTempRoot,
  runHostedWorkspaceRuntimeJobInProcess, writeMailboxImportStateFile,
} from "./hosted-runtime-workspace-entrypoint.harness.ts";

test.each(["progress", "unblocked_progress", "future", "failure", "checkpoint_failure"] as const)(
  "system mailbox history recheck follows committed runnable progress: %s",
  async (scenario) => {
    const expectsProgress = scenario === "progress" || scenario === "unblocked_progress";
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-device-continuation-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const connectionId = "synthetic_junction_history";
    const futureAt = new Date(Date.parse(TEST_NOW) + 86_400_000).toISOString();
    const windowEnd = new Date(Date.parse(TEST_NOW) - 2 * 86_400_000).toISOString();
    const windowStart = new Date(Date.parse(windowEnd) - 1_601 * 86_400_000).toISOString();
    const requestedDays: string[] = [];
    const baseDeviceSyncPort = createSnapshotDeviceSyncPort({ connectionId, nextReconcileAt: futureAt });
    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      ...baseDeviceSyncPort,
      async fetchSnapshot(request) {
        const snapshot = await baseDeviceSyncPort.fetchSnapshot(request);
        return { ...snapshot, connections: snapshot.connections.map((entry) => ({
          ...entry, sources: [],
          connection: { ...entry.connection, provider: "junction", externalAccountId: "synthetic-junction-account" },
          credential: { kind: "provider_config" as const, providerConfigKey: "junction", credentialMetadata: {} },
        })) };
      },
    };
    const resolvedConfig = createDeviceSyncResolvedConfig();
    resolvedConfig.deviceSync!.providerConfigs = { junction: {
      environment: "sandbox", region: "us",
    } };
    const deviceItem = createMailboxItem({
      id: "synthetic_history_item", dedupeKey: "device-sync.wake:synthetic-history",
      kind: "device-sync.wake", lane: "system", laneSeq: "1",
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(TEST_NOW));
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.includes("/user/providers/")) {
        return Response.json({ providers: [] });
      }
      assert.match(url.pathname, /\/hrv\/grouped$/u);
      requestedDays.push(url.searchParams.get("start_date")!);
      return scenario === "failure"
        ? Response.json({ detail: "Synthetic rejected request" }, { status: 400 })
        : Response.json({ groups: {} });
    });
    try {
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncSystemMailboxItem(deviceItem), vaultRoot,
        wake: { connectionId, eventId: deviceItem.dedupeKey, expectedConnectedAt: TEST_NOW,
          kind: "device-sync.wake", occurredAt: TEST_NOW, provider: "junction",
          reason: "reconcile_due", userId: TEST_USER_ID,
          hint: { nextReconcileAt: futureAt, jobs: [{
            availableAt: scenario === "future" ? futureAt : TEST_NOW,
            dedupeKey: "synthetic-history-window", kind: "resource", maxAttempts: 1, priority: 30,
            payload: { eventType: "historical.data.hrv.created", resource: "hrv",
              resourceCategory: "timeseries", windowStart, windowEnd },
          }] },
        },
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const snapshot = await createVaultSnapshotBundle({ vaultRoot });
      const artifactBytesByHash = new Map([[snapshot.hash, snapshot.bytes]]);
      const run = () => runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({ request: {
          attemptId: "attempt_synthetic_history_continuation", processingMode: "system_mailbox",
          ...(scenario === "unblocked_progress" ? {} : { assistantExecutionBlocked: true as const }),
          workspaceVersion: "0",
        }, resolvedConfig, platformEnv: {
          JUNCTION_API_KEY: "sk_us_test_123", JUNCTION_CLIENT_USER_ID_SECRET: "synthetic-junction-secret",
          JUNCTION_ENV: "sandbox", JUNCTION_REGION: "us",
        } }),
        {
          async importItem() { return { status: "imported" }; },
          async createCheckpointSnapshot() {
            if (scenario === "checkpoint_failure" && requestedDays.length > 0) throw new Error("Synthetic checkpoint failure");
            const next = await createVaultSnapshotBundle({ vaultRoot });
            artifactBytesByHash.set(next.hash, next.bytes);
            return { snapshotRef: next.snapshotRef };
          },
          platform: createPlatform({ artifactBytesByHash, deviceSyncPort,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({ checkpointRequests, events,
              workspace: createWorkspaceState({ snapshotRef: snapshot.snapshotRef, version: "0",
                nextWakeAt: TEST_NOW, nextWakeReason: "device-sync.reconcile",
                systemMailboxProgressGeneration: "9" }),
            }),
          }),
          async runAssistantPhase() { throw new Error("History must remain model-free"); },
          vaultRoot,
        },
      );
      if (scenario === "checkpoint_failure") {
        await assert.rejects(run, /Synthetic checkpoint failure/u);
        return;
      }
      const result = await run();
      assert.equal(result.immediateRecheckRequested, expectsProgress ? true : undefined);
      if (expectsProgress) {
        assert.equal(requestedDays.length, 1_600);
        assert.equal(new Set(requestedDays).size, 1_600);
        assert.equal(result.nextWakeReason, "device-sync.reconcile");
        assert.ok(Date.parse(result.nextWakeAt!) <= Date.parse(TEST_NOW));
        assert.ok(BigInt(checkpointRequests.at(-1)?.systemMailboxProgressGeneration ?? "0") > 9n);
        const retained = (await readHostedSystemMailboxState(vaultRoot)).pending[0];
        assert.equal(retained?.wake.kind, "device-sync.wake");
        if (retained?.wake.kind !== "device-sync.wake") throw new Error("Missing history owner");
        assert.equal(retained.wake.hint?.jobs?.[0]?.payload?.windowStart,
          new Date(Date.parse(windowStart) + 1_600 * 86_400_000).toISOString());
      } else if (scenario === "future") {
        assert.equal(requestedDays.length, 0);
        assert.equal(result.nextWakeAt, futureAt);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  },
);

test("system mailbox yield clears the stale retry fence and resumes the connection wake without a ghost pass", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-device-yield-fence-"));
  const resumedVaultRoot = await mkdtemp(path.join(tmpdir(), "murph-device-yield-fence-resumed-"));
  const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
  const logRequests: HostedRuntimeLogRequest[] = [];
  const events: string[] = [];
  const connectionId = "synthetic_junction_yield_fence";
  const futureAt = new Date(Date.parse(TEST_NOW) + 86_400_000).toISOString();
  const yieldedAt = new Date(Date.parse(TEST_NOW) + 300_000).toISOString();
  const expectedResumeAt = new Date(Date.parse(yieldedAt) + 30_000).toISOString();
  const dayStart = new Date(Date.parse(TEST_NOW) - 2 * 86_400_000).toISOString();
  const dayEnd = new Date(Date.parse(dayStart) + 86_400_000).toISOString();
  const requestedDays: string[] = [];
  let shouldYieldOnSnapshot = true;

  const baseDeviceSyncPort = createSnapshotDeviceSyncPort({
    connectionId,
    nextReconcileAt: futureAt,
    onFetchSnapshot: async () => {
      if (!shouldYieldOnSnapshot) return;
      shouldYieldOnSnapshot = false;
      vi.setSystemTime(new Date(yieldedAt));
      await runCanonicalWrite({
        mutate: async ({ batch }) => {
          await batch.stageTextWrite(
            "audit/device-yield-fence.md",
            "Synthetic import progress before yield.\n",
          );
        },
        occurredAt: yieldedAt,
        operationType: "device_yield_fence_test",
        summary: "Persist synthetic progress before yield",
        vaultRoot,
      });
    },
  });
  const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
    ...baseDeviceSyncPort,
    async fetchSnapshot(request) {
      const snapshot = await baseDeviceSyncPort.fetchSnapshot(request);
      return {
        ...snapshot,
        connections: snapshot.connections.map((entry) => ({
          ...entry,
          sources: [],
          connection: {
            ...entry.connection,
            provider: "junction",
            externalAccountId: "synthetic-junction-yield-account",
          },
          credential: {
            kind: "provider_config" as const,
            providerConfigKey: "junction",
            credentialMetadata: {},
          },
        })),
      };
    },
  };
  const resolvedConfig = createDeviceSyncResolvedConfig();
  resolvedConfig.deviceSync!.providerConfigs = {
    junction: { environment: "sandbox", region: "us" },
  };
  const deviceItem = createMailboxItem({
    id: "synthetic_yield_fence_item",
    dedupeKey: "device-sync.wake:synthetic-yield-fence",
    kind: "device-sync.wake",
    lane: "system",
    laneSeq: "1",
  });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TEST_NOW));
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname.includes("/user/providers/")) {
      return Response.json({ providers: [] });
    }
    assert.match(url.pathname, /\/hrv\/grouped$/u);
    requestedDays.push(url.searchParams.get("start_date")!);
    return Response.json({ groups: {} });
  });

  try {
    await initializeVault({ createdAt: TEST_NOW, vaultRoot });
    await enqueueHostedSystemMailboxItem({
      item: createResolvedDeviceSyncSystemMailboxItem(deviceItem),
      vaultRoot,
      wake: {
        connectionId,
        eventId: deviceItem.dedupeKey,
        expectedConnectedAt: TEST_NOW,
        kind: "device-sync.wake",
        occurredAt: TEST_NOW,
        provider: "junction",
        reason: "reconcile_due",
        userId: TEST_USER_ID,
        hint: {
          nextReconcileAt: futureAt,
          jobs: [{
            availableAt: TEST_NOW,
            dedupeKey: "synthetic-yield-fence-window",
            kind: "resource",
            maxAttempts: 2,
            priority: 30,
            payload: {
              eventType: "historical.data.hrv.created",
              resource: "hrv",
              resourceCategory: "timeseries",
              windowStart: dayStart,
              windowEnd: dayEnd,
            },
          }],
        },
      },
    });
    const importState = createEmptyHostedMailboxImportState();
    importState.watermarks.system = "1";
    await writeMailboxImportStateFile(vaultRoot, importState);
    const initialSnapshot = await createVaultSnapshotBundle({ vaultRoot });
    const receipts = createCanonicalReceiptLogArtifacts(
      HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD - 1,
    );
    const artifactBytesByHash = receipts.artifactBytesByHash;
    artifactBytesByHash.set(initialSnapshot.hash, initialSnapshot.bytes);

    let currentWorkspace: HostedWorkspaceState = createWorkspaceState({
      nextWakeAt: TEST_NOW,
      nextWakeReason: "device-sync.reconcile",
      redactedStatus: {
        hostedCanonicalWriteReceiptLogByteSize: receipts.receiptLogBytes.byteLength,
        hostedCanonicalWriteReceiptLogSha256: receipts.receiptLogHash,
      },
      snapshotRef: initialSnapshot.snapshotRef,
      systemMailboxProgressGeneration: "0",
      version: "0",
    });

    const runSystemPass = async (input: { attemptId: string; targetVaultRoot: string }) => {
      const baseWorkspacePort = createWorkspacePort({
        checkpointRequests,
        events,
        workspace: currentWorkspace,
      });
      return await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: input.attemptId,
            assistantExecutionBlocked: true,
            processingMode: "system_mailbox",
            workspaceVersion: currentWorkspace.version,
          },
          resolvedConfig,
          platformEnv: {
            JUNCTION_API_KEY: "sk_us_test_123",
            JUNCTION_CLIENT_USER_ID_SECRET: "synthetic-junction-secret",
            JUNCTION_ENV: "sandbox",
            JUNCTION_REGION: "us",
          },
        }),
        {
          async importItem() {
            throw new Error("No new mailbox rows are expected.");
          },
          async createCheckpointSnapshot() {
            const next = await createVaultSnapshotBundle({ vaultRoot: input.targetVaultRoot });
            artifactBytesByHash.set(next.hash, next.bytes);
            return { snapshotRef: next.snapshotRef };
          },
          platform: createPlatform({
            artifactBytesByHash,
            deviceSyncPort,
            logRequests,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: {
              ...baseWorkspacePort,
              async read() {
                return { fetchedAt: new Date().toISOString(), workspace: currentWorkspace };
              },
              async checkpoint(request) {
                const response = await baseWorkspacePort.checkpoint(request);
                currentWorkspace = response.workspace;
                return response;
              },
            },
          }),
          async runAssistantPhase() {
            throw new Error("Device sync continuation must remain model-free.");
          },
          vaultRoot: input.targetVaultRoot,
        },
      );
    };

    const pass1Result = await runSystemPass({
      attemptId: "attempt_synthetic_yield_fence_pass_1",
      targetVaultRoot: vaultRoot,
    });
    const pass1Finished = logRequests
      .flatMap(({ entries }) => entries)
      .filter(({ eventCode }) => eventCode === "device-sync.pass_finished");
    assert.equal(pass1Finished.length, 1);
    assert.equal(pass1Finished[0]?.redactedJson?.outcome, "yielded");
    assert.equal(pass1Finished[0]?.redactedJson?.yieldReason, "canonical_receipt_capacity");
    assert.equal(pass1Result.nextWakeReason, "device-sync.reconcile");
    assert.equal(pass1Result.nextWakeAt, expectedResumeAt);
    assert.equal(currentWorkspace.nextWakeAt, expectedResumeAt);
    const pendingAfterPass1 = (await readHostedSystemMailboxState(vaultRoot)).pending;
    assert.equal(
      pendingAfterPass1.some((item) => item.mailboxDedupeKey === "device-sync.wake:dense-raw-retention"),
      false,
    );
    assert.equal(pendingAfterPass1.length, 1);
    assert.equal(pendingAfterPass1[0]?.itemId, deviceItem.id);
    assert.equal(pendingAfterPass1[0]?.nextAttemptAt, expectedResumeAt);
    assert.equal(requestedDays.length, 0);

    // Restore Pass 1's committed checkpoint snapshot at the scheduled resume
    // timestamp and confirm it resumes the connection wake directly with zero
    // connectionless ghost passes.
    logRequests.length = 0;
    vi.setSystemTime(new Date(expectedResumeAt));
    const pass2Result = await runSystemPass({
      attemptId: "attempt_synthetic_yield_fence_pass_2",
      targetVaultRoot: resumedVaultRoot,
    });
    const pass2Finished = logRequests
      .flatMap(({ entries }) => entries)
      .filter(({ eventCode }) => eventCode === "device-sync.pass_finished");
    assert.equal(pass2Finished.length, 1);
    assert.equal(pass2Finished[0]?.redactedJson?.outcome, "completed");
    assert.equal(requestedDays.length, 1);
    assert.equal(pass2Result.status, "idle");
    assert.equal(pass2Result.nextWakeAt, null);
    assert.deepEqual((await readHostedSystemMailboxState(resumedVaultRoot)).pending, []);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await removeTempRoot(vaultRoot);
    await removeTempRoot(resumedVaultRoot);
  }
});
