import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readHostedSystemMailboxState,
  updateHostedSystemMailboxState,
  type HostedSystemMailboxPendingItem,
} from "../src/hosted-runtime/system-mailbox-state.ts";
import {
  prepareHostedSystemMailboxItemForCheckpoint,
  type HostedSystemMailboxRuntime,
} from "../src/hosted-runtime/system-mailbox.ts";
import { createHostedWorkspaceSystemWork } from "../src/hosted-runtime/workspace-system-work.ts";
import {
  createHostedWorkspaceSnapshotCheckpointRequestBuilder,
  type HostedWorkspaceRunnerInput,
} from "../src/hosted-runtime/workspace-runner.ts";
import { createWorkspaceState } from "./hosted-runtime-workspace-entrypoint.harness.ts";
import {
  drainHostedRuntimeLogWritesBestEffort,
} from "../src/hosted-runtime/runtime-logs.ts";
import {
  createHostedRuntimeResolvedConfig,
  createHostedRuntimeWorkspace,
} from "./hosted-runtime-test-helpers.ts";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../src/hosted-runtime/events.ts", () => ({ executeHostedMailboxEvent: mocks.execute }));
const now = "2026-09-11T12:00:00.000Z";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(cleanup.splice(0).map((dispose) => dispose()));
});

const syncItem: HostedSystemMailboxPendingItem = {
  attemptCount: 0,
  itemId: "mailbox_item_clinical_sync_yield",
  lastAttemptAt: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  mailboxDedupeKey: "clinical-sync-yield",
  mailboxLaneSeq: "1",
  nextAttemptAt: null,
  occurredAt: "2026-09-11T11:40:00.000Z",
  postCheckpointRecord: null,
  requestId: "clinical_sync_yield",
  routeAction: "run-clinical-records-sync",
  status: "pending",
  wake: {
    eventId: "clinical-records.sync-requested:yield",
    generation: 1,
    kind: "clinical-records.sync-requested",
    occurredAt: "2026-09-11T11:40:00.000Z",
    runId: "clinical_run_yield",
    userId: "member_synthetic",
  },
};

async function admit(attemptCount: number) {
  const workspace = await createHostedRuntimeWorkspace("clinical-records-yield-");
  cleanup.push(workspace.cleanup);
  await updateHostedSystemMailboxState(workspace.vaultRoot, () => ({
    pending: [{ ...syncItem, attemptCount }],
  }));
  return workspace.vaultRoot;
}

function runtime(): HostedSystemMailboxRuntime {
  return {
    commitTimeoutMs: null,
    forwardedEnv: {},
    platform: {
      artifactStore: { async get() { return null; }, async put() {} },
      effectsPort: { async readRawEmailMessage() { return null; }, async sendEmail() {} },
    },
    platformEnv: {},
    resolvedConfig: createHostedRuntimeResolvedConfig(),
    userEnv: {},
  };
}

function prepare(vaultRoot: string) {
  return prepareHostedSystemMailboxItemForCheckpoint({
    allowedRouteActions: ["run-clinical-records-sync"],
    now: () => now,
    runtime: runtime(),
    runtimeEnv: {},
    retainProcessedItemUntilRecorded: true,
    vaultRoot,
  });
}

describe("clinical records retrieval yield", () => {
  it("keeps a yielded retrieval pass due without counting it as a failure", async () => {
    // Past ten attempts and ten minutes, a failure would wait 15 minutes.
    const vaultRoot = await admit(12);
    mocks.execute.mockResolvedValue({
      backgroundMaintenanceYielded: true,
      bootstrapResult: null,
      conversationMetrics: null,
      deliveryIntentIds: [],
      mailboxLane: "clinical-records",
      nextWakeAt: now,
      postCheckpointRecord: null,
      redactedLogEntries: [],
    });
    expect(await prepare(vaultRoot)).toMatchObject({
      status: "preempted",
      item: { status: "pending", nextAttemptAt: now },
    });
    expect((await readHostedSystemMailboxState(vaultRoot)).pending).toEqual([
      expect.objectContaining({
        itemId: syncItem.itemId,
        lastErrorCode: null,
        nextAttemptAt: now,
        postCheckpointRecord: null,
        status: "pending",
      }),
    ]);
  });

  it("keeps the retry backoff for a real retrieval failure", async () => {
    const vaultRoot = await admit(12);
    mocks.execute.mockRejectedValue(Object.assign(
      new Error("Hosted clinical records run is temporarily unavailable."),
      { code: "CLINICAL_RECORDS_RUN_RETRYABLE" },
    ));
    expect(await prepare(vaultRoot)).toMatchObject({ status: "retryable_failed" });
    const [retained] = (await readHostedSystemMailboxState(vaultRoot)).pending;
    expect(retained).toMatchObject({ status: "pending", lastErrorCode: expect.any(String) });
    expect(Date.parse(retained!.nextAttemptAt ?? "") - Date.parse(now)).toBe(15 * 60_000);
  });

  it("backs off repeated apply-clinical-enrichment failures, logs them, and resets streak on yield", async () => {
    const workspace = await createHostedRuntimeWorkspace("clinical-enrichment-backoff-");
    cleanup.push(workspace.cleanup);
    const enrichItem: HostedSystemMailboxPendingItem = {
      attemptCount: 25,
      consecutiveFailureCount: 9,
      itemId: "mailbox_item_clinical_enrich_backoff",
      lastAttemptAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      mailboxDedupeKey: "clinical-enrich-backoff",
      mailboxLaneSeq: "2",
      nextAttemptAt: null,
      occurredAt: "2026-09-11T11:40:00.000Z",
      postCheckpointRecord: null,
      requestId: "clinical_enrich_backoff",
      routeAction: "apply-clinical-enrichment",
      status: "pending",
      wake: {
        eventId: "clinical-records.enrichment-requested:backoff",
        jobId: "a".repeat(64),
        kind: "clinical-records.enrichment-requested",
        occurredAt: "2026-09-11T11:40:00.000Z",
        userId: "member_synthetic",
      },
    };
    await updateHostedSystemMailboxState(workspace.vaultRoot, () => ({ pending: [enrichItem] }));
    const logged: Array<{ eventCode: string; level: string; errorCode?: string | null; redactedJson?: Record<string, unknown> | null }> = [];
    const runtimeWithLogs: HostedSystemMailboxRuntime = {
      ...runtime(),
      platform: {
        ...runtime().platform,
        logPort: {
          async write(request) {
            logged.push(...request.entries);
            return { loggedCount: request.entries.length };
          },
        },
      },
    };
    mocks.execute.mockRejectedValueOnce(Object.assign(
      new Error("Synthetic clinical apply validation failed."),
      { code: "EVENT_BATCH_INVALID" },
    ));
    expect(await prepareHostedSystemMailboxItemForCheckpoint({
      allowedRouteActions: ["apply-clinical-enrichment"],
      now: () => now,
      runtime: runtimeWithLogs,
      runtimeEnv: {},
      runtimeLogContext: { attemptId: "synthetic_attempt", leaseGeneration: "1", workspaceVersion: "1" },
      retainProcessedItemUntilRecorded: false,
      vaultRoot: workspace.vaultRoot,
    })).toMatchObject({ status: "retryable_failed", errorCode: "EVENT_BATCH_INVALID" });
    await drainHostedRuntimeLogWritesBestEffort();

    const [backedOff] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
    expect(backedOff).toMatchObject({
      consecutiveFailureCount: 10,
      lastErrorCode: "EVENT_BATCH_INVALID",
      status: "pending",
    });
    expect(Date.parse(backedOff!.nextAttemptAt ?? "") - Date.parse(now)).toBe(15 * 60_000);
    expect(logged).toContainEqual(expect.objectContaining({
      eventCode: "mailbox.system_processed",
      level: "warn",
      errorCode: "runtime_error",
      redactedJson: expect.objectContaining({
        consecutiveFailureCount: 10,
        nextAttemptAt: backedOff!.nextAttemptAt,
        routeAction: "apply-clinical-enrichment",
        status: "retryable_failed",
      }),
    }));
    expect(JSON.stringify(logged)).not.toContain("Synthetic clinical apply validation failed.");

    // A yielded pass clears the consecutive failure streak so a later error starts at 60s.
    const later = "2026-09-11T12:20:00.000Z";
    const yieldedWake = "2026-09-11T12:21:00.000Z";
    mocks.execute.mockResolvedValueOnce({
      backgroundMaintenanceYielded: true,
      bootstrapResult: null,
      conversationMetrics: null,
      deliveryIntentIds: [],
      mailboxLane: "clinical-records",
      nextWakeAt: yieldedWake,
      postCheckpointRecord: null,
      redactedLogEntries: [],
    });
    expect(await prepareHostedSystemMailboxItemForCheckpoint({
      allowedRouteActions: ["apply-clinical-enrichment"],
      now: () => later,
      runtime: runtimeWithLogs,
      runtimeEnv: {},
      retainProcessedItemUntilRecorded: false,
      vaultRoot: workspace.vaultRoot,
    })).toMatchObject({ status: "preempted", item: { nextAttemptAt: yieldedWake } });
    const [afterYield] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
    expect(afterYield?.consecutiveFailureCount).toBeUndefined();

    const nextTick = "2026-09-11T12:22:00.000Z";
    mocks.execute.mockRejectedValueOnce(Object.assign(
      new Error("Synthetic transient clinical failure."),
      { code: "EVENT_BATCH_INVALID" },
    ));
    expect(await prepareHostedSystemMailboxItemForCheckpoint({
      allowedRouteActions: ["apply-clinical-enrichment"],
      now: () => nextTick,
      runtime: runtimeWithLogs,
      runtimeEnv: {},
      retainProcessedItemUntilRecorded: false,
      vaultRoot: workspace.vaultRoot,
    })).toMatchObject({ status: "retryable_failed" });
    const [afterFirstFreshFailure] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
    expect(afterFirstFreshFailure?.consecutiveFailureCount).toBe(1);
    expect(Date.parse(afterFirstFreshFailure!.nextAttemptAt ?? "") - Date.parse(nextTick)).toBe(60_000);
  });

  it("preempts clinical retrieval before execution when background maintenance must yield", async () => {
    const vaultRoot = await admit(0);
    expect(await prepareHostedSystemMailboxItemForCheckpoint({
      allowedRouteActions: ["run-clinical-records-sync"],
      now: () => now,
      runtime: runtime(),
      runtimeEnv: {},
      retainProcessedItemUntilRecorded: true,
      shouldYieldBackgroundMaintenance: () => true,
      vaultRoot,
    })).toMatchObject({ status: "preempted", itemId: syncItem.itemId });
    expect(mocks.execute).not.toHaveBeenCalled();
    const [retained] = (await readHostedSystemMailboxState(vaultRoot)).pending;
    expect(retained).toMatchObject({
      itemId: syncItem.itemId,
      lastErrorCode: null,
      status: "pending",
    });
  });

  it("defers workspace system-work kicks during foreground admission and flushes them once admission closes", async () => {
    const vaultRoot = await admit(0);
    let admittingForeground = true;
    const completed = vi.fn();
    const mutations: Promise<void>[] = [];
    const workspaceState = createWorkspaceState({ userId: "member_synthetic", version: "1" });
    mocks.execute.mockResolvedValueOnce({
      bootstrapResult: null,
      conversationMetrics: null,
      deliveryIntentIds: [],
      mailboxLane: "clinical-records",
      nextWakeAt: null,
      postCheckpointRecord: null,
      redactedLogEntries: [],
    });
    const runnerInput: HostedWorkspaceRunnerInput = {
      checkpointRequestBuilder: createHostedWorkspaceSnapshotCheckpointRequestBuilder({
        createSnapshot: async () => { throw new Error("Unexpected snapshot."); },
        metadata: {
          attemptId: "attempt_synthetic",
          currentSnapshotRef: null,
          expectedWorkspaceVersion: workspaceState.version,
          leaseGeneration: "1",
          requestId: "request_synthetic",
        },
        workspace: workspaceState,
      }),
      checkpointRuntimeRedactedStatus: async () => ({ checkpointed: true, workspace: workspaceState }),
      expectedUserId: "member_synthetic",
      importItem: async () => ({ status: "imported" }),
      limitPerLane: 10,
      now: () => now,
      platform: {
        artifactStore: { async get() { return null; }, async put() {} },
        mailboxPort: {
          async ack() { return { ackedCount: 0, consumedSeq: "0", lane: "system", userId: "member_synthetic" }; },
          async fetch() { return { hasMore: false, items: [], laneHighWaters: { conversation: "0", system: "0" } }; },
        },
        workspacePort: {
          async checkpointWorkspace() { return { checkpointed: true, workspace: workspaceState }; },
          async readWorkspace() { return { workspace: workspaceState }; },
        },
      },
      requestId: "request_synthetic",
      shouldYieldDeviceImportPreparation: () => admittingForeground,
      trackLocalWorkspaceMutationCompletion(promise) {
        if (promise) mutations.push(promise);
      },
      vaultRoot,
      workspace: workspaceState,
    };
    const systemWork = createHostedWorkspaceSystemWork({
      preparation: {
        assistantExecutionBlocked: false,
        now: () => now,
        operatorHomeRoot: null,
        runtime: runtime(),
        runtimeEnv: {},
        vaultRoot,
      },
      runnerInput,
      onCompleted: completed,
      onFailure: vi.fn(),
      settleOwnedMutations: async () => {
        await Promise.allSettled(mutations);
      },
    });
    systemWork.resume();
    systemWork.kick(["run-clinical-records-sync"]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(mocks.execute).not.toHaveBeenCalled();

    admittingForeground = false;
    systemWork.flushDeferredKick();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(mocks.execute).toHaveBeenCalledOnce();
    await systemWork.quiesce();
  });
});
