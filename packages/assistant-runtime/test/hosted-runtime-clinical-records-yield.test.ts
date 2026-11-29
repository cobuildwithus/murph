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
});
