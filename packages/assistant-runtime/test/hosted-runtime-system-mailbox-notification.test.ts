import assert from "node:assert/strict";
import * as mailboxState from "../src/hosted-runtime/system-mailbox-state.ts";
import {
  access,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  buildHostedExecutionAssistantAskCompletedWake,
  buildHostedExecutionAssistantNotificationRequestedWake,
  buildHostedExecutionDeviceSyncWake,
  buildHostedExecutionMemberActivatedWake,
  buildHostedExecutionMemberChannelsUpdatedWake,
  buildHostedExecutionMemberPreferencesUpdatedWake,
  buildHostedExecutionPendingEffectsReconcileRequestedWake,
  buildHostedExecutionRuntimeControlWake,
} from "@murphai/hosted-execution";
import {
  HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
  hostedVaultShareProjectionKindToScope,
  type HostedVaultShareActiveProjectionKindsResponse,
} from "@murphai/hosted-execution/vault-share";
import {
  VAULT_LAYOUT,
} from "@murphai/contracts";
import {
  type HostedMailboxItem,
} from "@murphai/hosted-execution/runtime-control";
import type {
  AssistantExecutionContext,
} from "@murphai/assistant-engine";
import { VaultCliError } from "@murphai/operator-config/vault-cli-errors";
import { resolveAssistantStatePaths } from "@murphai/runtime-state/node/assistant-state-fs";
import {
  readPreferencesDocument,
  updateAssistantPreferences,
} from "@murphai/core";
import type {
  HostedRuntimeClinicalRecordsPort,
  HostedRuntimePlatform,
} from "../src/hosted-runtime/platform.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { drainHostedRuntimeLogWritesBestEffort } from "../src/hosted-runtime/runtime-logs.ts";
import type { HostedRuntimeLogEntry } from "@murphai/hosted-execution/runtime-control";
import { parseHostedRuntimeLogRequest } from "@murphai/hosted-execution/parsers";

const mocks = vi.hoisted(() => ({
  executeHostedMailboxEvent: vi.fn(),
}));

vi.mock("../src/hosted-runtime/events.ts", () => ({
  executeHostedMailboxEvent: mocks.executeHostedMailboxEvent,
}));

import {
  classifyLegacyHostedUsageReferralDirectLinqAuthority,
  prepareHostedAssistantNotificationSystemMailboxWake,
  type HostedLegacyUsageReferralAuthorityClassification,
} from "../src/hosted-runtime/events/assistant-notification.ts";
import type {
  HostedMailboxResolvedImportItem,
} from "../src/hosted-runtime/mailbox-import.ts";
import {
  createEmptyHostedMailboxImportState,
  readHostedMailboxImportState,
  writeHostedMailboxImportState,
} from "../src/hosted-runtime/mailbox-state.ts";
import {
  deferHostedBrowserVaultRefreshSystemMailboxItemAfterTimeout,
  deferHostedSystemMailboxItemAfterVaultShareProjectionFailure,
  enqueueHostedSystemMailboxItem,
  prepareHostedSystemMailboxItemForCheckpoint,
  resolveHostedDeviceSyncCompletionRecordInput,
  readHostedSystemMailboxCheckpointRollbackState,
  recordHostedDeviceSyncDirtyPostCheckpointRecord,
  recordHostedSystemMailboxItemAfterCheckpoint,
  retainHostedSystemMailboxItemAfterForegroundPreemption,
  resolveHostedBrowserVaultRefreshAttempt,
  resolveHostedSystemMailboxNextWakeAt,
  restoreHostedSystemMailboxCheckpointRollbackState,
} from "../src/hosted-runtime/system-mailbox.ts";
import {
  readHostedSystemMailboxState,
  setHostedDeviceSyncMaintenanceMailboxWakeAt,
  resolveHostedSystemMailboxHandledThroughSeq,
  resolveHostedSystemMailboxProgress,
  resolveHostedSystemMailboxWakeCandidates,
  type HostedSystemMailboxPendingItem,
  updateHostedSystemMailboxState,
  recoverHostedSystemMailboxClaims,
} from "../src/hosted-runtime/system-mailbox-state.ts";
import {
  createHostedRuntimeResolvedConfig,
  createHostedRuntimeWorkspace,
} from "./hosted-runtime-test-helpers.ts";

const FIXED_NOW = "2026-04-27T00:00:00.000Z";

const DIRECT_LINQ_NOTIFICATION_ROUTE = {
  actorId: "+15550001111",
  channel: "linq",
  delivery: {
    kind: "thread",
    target: "linq_thread_123",
  },
  identityId: "hbidx:phone:v1:test",
  threadId: "linq_thread_123",
  threadIsDirect: true,
} as const;


it.each([
  "pending", "recording", "unmarked", "sending", "unimported-owner", "duplicate-owner",
  "missing-record", "no-retained-jobs", "no-retention", "record-epoch", "record-connection",
  "connection", "provider", "epoch", "member", "manual", "webhook", "new-jobs",
  "equal-cadence", "newer-cadence", "future-occurrence", "missing-cadence", "barrier",
] as const)(
  "transfers only proven redundant device schedules during import (%s)",
  async (scenario) => {
    const status = scenario === "pending" ? "pending" : "recording";
    const workspace = await createHostedRuntimeWorkspace("device-schedule-import-");
    const retryAt = "2026-04-28T00:00:00.000Z";
    const wake = buildHostedExecutionDeviceSyncWake({
      connectionId: "synthetic_connection", eventId: "device-sync.wake:owner",
      expectedConnectedAt: FIXED_NOW, occurredAt: FIXED_NOW,
      provider: "junction", reason: "reconcile_due", userId: "member_123",
      hint: { nextReconcileAt: retryAt, jobs: [{
        kind: "resource", dedupeKey: "synthetic_retained_job", availableAt: retryAt,
      }] },
    });
    const recording = createDeviceSyncCompletionRecordingItem({
      itemId: "synthetic_owner", retainedWake: wake, retryAt,
    });
    const owner: HostedSystemMailboxPendingItem = {
      ...recording, deviceSyncContinuationOwner: true, preferenceCausalSeq: null, status,
      wake: status === "recording" ? { ...wake, hint: { ...wake.hint, nextReconcileAt: FIXED_NOW } } : wake,
      ...(status === "pending" ? { postCheckpointRecord: null, nextAttemptAt: retryAt } : {}),
    };
    const hint = { ...wake, eventId: "device-sync.wake:schedule",
      hint: { nextReconcileAt: FIXED_NOW } };
    if (scenario === "unmarked") delete owner.deviceSyncContinuationOwner;
    if (scenario === "sending") owner.status = "sending";
    if (scenario === "missing-record") owner.postCheckpointRecord = null;
    if (owner.postCheckpointRecord?.kind === "device-sync.dirty-processed-batch") {
      if (scenario === "no-retention") {
        delete owner.postCheckpointRecord.retainMailboxItemUntil;
        owner.postCheckpointRecord.nextWakeAt = retryAt;
      }
      if (scenario === "no-retained-jobs") owner.postCheckpointRecord.retainedWake = {
        ...wake, hint: { nextReconcileAt: retryAt, jobs: [] },
      };
      if (scenario === "record-epoch") owner.postCheckpointRecord.retainedWake = {
        ...wake, expectedConnectedAt: retryAt,
      };
      if (scenario === "record-connection") owner.postCheckpointRecord.retainedWake = {
        ...wake, connectionId: "synthetic_other_connection",
      };
    }
    if (scenario === "connection") hint.connectionId = "synthetic_other_connection";
    if (scenario === "provider") hint.provider = "garmin";
    if (scenario === "epoch") hint.expectedConnectedAt = retryAt;
    if (scenario === "member") hint.userId = "synthetic_other_member";
    if (scenario === "manual") Object.assign(hint.hint, { reason: "manual_reconcile" });
    if (scenario === "webhook") hint.reason = "webhook_hint";
    if (scenario === "new-jobs") Object.assign(hint.hint, { jobs: [{ kind: "reconcile" }] });
    if (scenario === "equal-cadence") hint.hint.nextReconcileAt = retryAt;
    if (scenario === "newer-cadence") hint.hint.nextReconcileAt = "2026-04-29T00:00:00.000Z";
    if (scenario === "future-occurrence") hint.occurredAt = "2099-01-01T00:00:00.000Z";
    if (scenario === "missing-cadence") Object.assign(hint, { hint: {} });
    const pending = [owner];
    if (scenario === "duplicate-owner") pending.push({ ...owner, itemId: "synthetic_other_owner" });
    if (scenario === "barrier") {
      const { deviceSyncContinuationOwner: _continuationOwner, ...base } = owner;
      pending.push({
        ...base, itemId: "synthetic_manual_barrier",
        mailboxLaneSeq: "2", mailboxDedupeKey: "device-sync.wake:manual-barrier",
        status: "pending", attemptCount: 0, lastAttemptAt: null, postCheckpointRecord: null,
        wake: { ...wake, eventId: "device-sync.wake:manual-barrier", hint: { reason: "manual_reconcile" } },
      });
    }
    const importedSeq = scenario === "unimported-owner" ? "0" : scenario === "barrier" ? "2" : "1";
    const hintSeq = scenario === "barrier" ? "3" : "2";
    const covered = scenario === "pending" || scenario === "recording";
    try {
      await writeHostedMailboxImportState({ vaultRoot: workspace.vaultRoot, state: {
        ...createEmptyHostedMailboxImportState(), watermarks: { conversation: "0", system: importedSeq },
      } });
      await updateHostedSystemMailboxState(workspace.vaultRoot, () => ({ pending }));
      // Restore the exact recording owner before importing the successor. No
      // provider pass, acknowledgement or assistant turn may be needed.
      await restoreHostedSystemMailboxCheckpointRollbackState({
        vaultRoot: workspace.vaultRoot, state: { pending },
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({ id: "synthetic_schedule", dedupeKey: hint.eventId, laneSeq: hintSeq }),
        vaultRoot: workspace.vaultRoot, wake: hint,
      });
      const state = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(state.pending.filter((item) => item.itemId !== "synthetic_schedule")).toEqual(pending);
      expect(state.pending.some((item) => item.itemId === "synthetic_schedule")).toBe(!covered);
      if (covered) expect(resolveHostedSystemMailboxProgress({ importedSeq: hintSeq, now: FIXED_NOW, state }))
        .toMatchObject({ handledThroughSeq: hintSeq, firstPendingSeq: null, deviceSyncContinuationSeqs: ["1"] });
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
    } finally {
      await workspace.cleanup();
    }
  },
);

it.each([false, true])("preserves accepted device continuations and reports rejected persistence (invalid: %s)", async (invalid) => {
  const workspace = await createHostedRuntimeWorkspace("device-continuation-persistence-");
  const entries: HostedRuntimeLogEntry[] = [];
  const runtime = createRuntime({
    deviceSyncPort: createDeviceSyncPortStub(),
    logPort: { async write(request) {
      const parsed = parseHostedRuntimeLogRequest(request);
      entries.push(...parsed.entries);
      return { loggedCount: parsed.entries.length };
    } },
  });
  const wake = buildHostedExecutionDeviceSyncWake({
    connectionId: "synthetic_continuation_connection", eventId: "synthetic-continuation",
    occurredAt: FIXED_NOW, provider: "junction", reason: "webhook_hint", userId: "member_123",
    hint: { jobs: [{ kind: "reconcile", dedupeKey: "synthetic-original" }] },
  });
  const retryAt = "2026-04-27T00:05:00.000Z";
  const jobs = Array.from({ length: 127 }, (_, index) => ({
    kind: index === 126 ? "resource" : "reconcile", dedupeKey: `synthetic-child-${index}`, availableAt: retryAt,
    payload: { windowStart: FIXED_NOW, windowEnd: retryAt,
      ...(index === 126 ? { calendarRefreshDay: "2026-04-27" } : {}),
      ...(invalid && index === 126 ? { unsupportedSyntheticField: "private-fixture-value" } : {}) },
  }));
  try {
    await enqueueHostedSystemMailboxItem({ item: createResolvedDeviceSyncItem(), vaultRoot: workspace.vaultRoot, wake });
    mocks.executeHostedMailboxEvent.mockResolvedValue({
      bootstrapResult: null, conversationMetrics: null, mailboxLane: "device-sync", nextWakeAt: retryAt,
      postCheckpointRecord: { kind: "device-sync.dirty-processed-batch", records: [],
        retainMailboxItemUntil: retryAt, nextWakeAt: retryAt, retainedWake: { ...wake, hint: { jobs } } },
    });
    const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
      now: () => FIXED_NOW, runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
      runtimeLogContext: { attemptId: "synthetic_attempt", leaseGeneration: "1", workspaceVersion: "1" },
    });
    assert.ok(prepared);
    await drainHostedRuntimeLogWritesBestEffort();
    if (invalid) {
      assert.equal(prepared.status, "retryable_failed");
      const [saved] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      assert.deepEqual(saved?.wake, wake);
      assert.equal(saved?.status, "pending");
      const failure = entries.find((entry) => entry.eventCode === "mailbox.system_processed");
      assert.ok(failure, "the dedicated system lane needs the persistence failure, not just pass_finished");
      assert.equal(failure.level, "warn");
      assert.equal(failure.attemptId, "synthetic_attempt");
      assert.equal(failure.redactedJson?.status, "retryable_failed");
      assert.match(String(failure.redactedJson?.safeErrorMessage), /unsupportedSyntheticField/);
      assert.doesNotMatch(JSON.stringify(failure), /private-fixture-value|synthetic-child/);
    } else {
      assert.equal(prepared.status, "processed");
      const result = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item, runtime, vaultRoot: workspace.vaultRoot,
      });
      assert.equal(result.failed, 0);
      const [saved] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      assert.equal(saved?.status, "pending");
      assert.deepEqual(saved?.wake.kind === "device-sync.wake" ? saved.wake.hint?.jobs : null, jobs);
    }
  } finally {
    await workspace.cleanup();
  }
});

type HostedSystemMailboxRuntimeForTest =
  Parameters<typeof prepareHostedSystemMailboxItemForCheckpoint>[0]["runtime"];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executeHostedMailboxEvent.mockResolvedValue(createAssistantNotificationMailboxMetrics());
});

describe("game recap generation retirement", () => {
  const eventId = "game-recap:synthetic_game";
  const wake = (kind: "recap" | "other" | "mismatch" = "recap") => buildHostedExecutionAssistantNotificationRequestedWake({
    eventId, memberId: "member_123", occurredAt: FIXED_NOW,
    notification: { instructions: "Write the synthetic recap.",
      route: { channel: "linq", delivery: { kind: "thread", target: "synthetic-chat" }, actorId: null, identityId: null, threadId: null, threadIsDirect: false },
      responsePolicy: kind === "other" ? { kind: "require_send" } : {
        kind: "require_game_recap", gameId: "synthetic_game", eventId: kind === "mismatch" ? "game-recap:other_game" : eventId,
        pairFingerprint: "synthetic-pair",
      } },
  });
  const response = (error?: string) => ({ action: "read_game" as const,
    result: error ? { status: "unavailable" as const, error } : { status: "ok" as const, state: { games: [] } } });

  it.each([false, true])("reads old lore checkpoints as a no-op before completing or resuming: resume=%s", async resume => {
    const workspace = await createHostedRuntimeWorkspace("recap-checkpoint-");
    const request = vi.fn<NonNullable<HostedRuntimePlatform["groupToolPort"]>["request"]>().mockResolvedValue(response());
    const runtime = createRuntime({ groupToolPort: { request } });
    const generationIds = ["game-recap:synthetic_prior"];
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      deliveryIntentIds: [],
      postCheckpointRecord: { kind: "game.recap-lore-checkpointed", gameId: "synthetic_game", eventId, generationIds, resume },
    });
    try {
      await enqueueHostedSystemMailboxItem({ item: createResolvedNotificationItem({ dedupeKey: eventId }), wake: wake(), vaultRoot: workspace.vaultRoot });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({ executionContext: null, now: () => FIXED_NOW,
        runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot });
      assert.equal(prepared?.status, "processed");
      expect(request).toHaveBeenCalledTimes(1);
      const persisted = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(persisted);
      expect(await recordHostedSystemMailboxItemAfterCheckpoint({ item: persisted, runtime, vaultRoot: workspace.vaultRoot })).toMatchObject({ failed: 0, recorded: 1 });
      expect(request).toHaveBeenCalledTimes(1);
      const remaining = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      expect(remaining).toEqual(resume ? [expect.objectContaining({ itemId: persisted.itemId, status: "pending", postCheckpointRecord: null })] : []);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
    } finally { await workspace.cleanup(); }
  });

  it.each([false, true])("carries a recap wake through saved pending state whole: video=%s", async video => {
    const workspace = await createHostedRuntimeWorkspace("recap-video-wake-");
    const responsePolicy = { kind: "require_game_recap" as const, gameId: "synthetic_game", eventId, pairFingerprint: "synthetic-pair", show: true as const, ...(video ? { video: true as const } : {}) };
    // The real builder, the real enqueue (which parses before it writes) and the real reload.
    const queued = buildHostedExecutionAssistantNotificationRequestedWake({ eventId, memberId: "member_123", occurredAt: FIXED_NOW,
      notification: { instructions: "Write the synthetic recap.", responsePolicy,
        route: { channel: "linq", delivery: { kind: "thread", target: "synthetic-chat" }, actorId: null, identityId: null, threadId: null, threadIsDirect: false } } });
    try {
      await enqueueHostedSystemMailboxItem({ item: createResolvedNotificationItem({ dedupeKey: eventId }), wake: queued, vaultRoot: workspace.vaultRoot });
      const [saved] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      assert.ok(saved);
      if (saved.wake.kind !== "assistant.notification.requested") throw new Error("Expected the recap wake");
      expect(saved.wake.notification.responsePolicy).toEqual(responsePolicy);
      expect("video" in (saved.wake.notification.responsePolicy ?? {})).toBe(video);
    } finally { await workspace.cleanup(); }
  });

  it("durably re-wakes the same recap at the capacity backoff without consuming it", async () => {
    const workspace = await createHostedRuntimeWorkspace("recap-capacity-");
    const notification = wake();
    if (notification.notification.responsePolicy?.kind !== "require_game_recap") throw new Error("Expected recap");
    notification.notification.responsePolicy.show = true;
    const runtime = createRuntime({ groupToolPort: { request: async () => response() } });
    mocks.executeHostedMailboxEvent.mockRejectedValue(new VaultCliError("ASSISTANT_CODEX_FAILED", "Synthetic capacity refusal", { codexErrorInfo: "flexUnavailable" }));
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(FIXED_NOW));
    try {
      await enqueueHostedSystemMailboxItem({ item: createResolvedNotificationItem({ dedupeKey: eventId }), wake: notification, vaultRoot: workspace.vaultRoot });
      const result = await prepareHostedSystemMailboxItemForCheckpoint({ executionContext: null, now: () => FIXED_NOW,
        runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot });
      const retryAt = "2026-04-27T00:05:00.000Z";
      expect(result).toMatchObject({ status: "retryable_failed", nextWakeAt: retryAt });
      const [retained] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      expect(retained).toMatchObject({ wake: notification, status: "pending", attemptCount: 1, nextAttemptAt: retryAt });
      expect(await prepareHostedSystemMailboxItemForCheckpoint({ executionContext: null, now: () => "2026-04-27T00:04:59.999Z",
        runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot })).toBeNull();
      vi.mocked(Date.now).mockReturnValue(Date.parse(retryAt));
      await prepareHostedSystemMailboxItemForCheckpoint({ executionContext: null, now: () => retryAt,
        runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot });
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
        expect.objectContaining({ itemId: retained.itemId, wake: notification, attemptCount: 2, nextAttemptAt: "2026-04-27T00:10:00.000Z" }),
      ]);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(2);
    } finally { vi.restoreAllMocks(); await workspace.cleanup(); }
  });

  it.each(["retired", "unavailable", "ok", "missing", "other", "mismatch"] as const)("prepares %s recap work before model execution", async scenario => {
    const request = vi.fn<NonNullable<HostedRuntimePlatform["groupToolPort"]>["request"]>().mockResolvedValue(
      response(scenario === "retired" ? "recap_generation_retired" : scenario === "unavailable" ? "recap_authority_unavailable" : undefined));
    const notification = wake(scenario === "other" || scenario === "mismatch" ? scenario : "recap");
    const signal = new AbortController().signal;
    const prepared = await prepareHostedAssistantNotificationSystemMailboxWake({
      assertExternalThreadRouteAuthority: undefined, executionContext: { hosted: { memberId: "member_123", userEnvKeys: [] } }, mailboxDedupeKey: eventId, signal, wake: notification,
      groupToolPort: scenario === "missing" ? undefined : { request },
    });
    if (scenario === "retired") {
      expect(prepared).toMatchObject({ kind: "terminal_no_send", reason: "game_recap_generation_retired",
        outcome: { conversationMetrics: null, deliveryIntentIds: [], mailboxLane: "assistant-notification", redactedLogEntries: [expect.objectContaining({
          redacted: expect.objectContaining({ eventCode: "assistant.notification.game_recap_generation_retired", terminalDisposition: "game_recap_generation_retired" }),
        })] } });
    } else expect(prepared).toEqual({ kind: "execute", wake: notification });
    if (["missing", "other", "mismatch"].includes(scenario)) expect(request).not.toHaveBeenCalled();
    else expect(request).toHaveBeenCalledExactlyOnceWith({ action: "read_game", origin: { kind: "game_recap", gameId: "synthetic_game", eventId } }, { signal });
  });

  it.each([false, true])("normal mailbox consumption handles retirement; port throws=%s", async throws => {
    const workspace = await createHostedRuntimeWorkspace("recap-retirement-");
    const request = vi.fn<NonNullable<HostedRuntimePlatform["groupToolPort"]>["request"]>();
    if (throws) request.mockRejectedValue(new Error("Synthetic storage unavailable"));
    else request.mockResolvedValue(response("recap_generation_retired"));
    try {
      await enqueueHostedSystemMailboxItem({ item: createResolvedNotificationItem({ dedupeKey: eventId }), wake: wake(), vaultRoot: workspace.vaultRoot });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({ executionContext: null, now: () => FIXED_NOW,
        runtime: createRuntime({ groupToolPort: { request } }), runtimeEnv: {}, vaultRoot: workspace.vaultRoot });
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      const state = await readHostedSystemMailboxState(workspace.vaultRoot);
      if (throws) {
        expect(prepared?.status).toBe("retryable_failed");
        expect(state.pending).toHaveLength(1);
        expect(state.pending[0]?.nextAttemptAt).not.toBeNull();
        expect(Date.parse(state.pending[0]!.nextAttemptAt!)).toBeGreaterThan(Date.parse(FIXED_NOW));
      } else {
        expect(prepared).toMatchObject({ status: "processed", metrics: { deliveryIntentIds: [], nextWakeAt: null } });
        expect(state.pending).toEqual([]);
        expect(await resolveHostedSystemMailboxNextWakeAt({ vaultRoot: workspace.vaultRoot, now: () => FIXED_NOW })).toBeNull();
      }
    } finally { await workspace.cleanup(); }
  });
});

describe("hosted system mailbox notification execution context", () => {
  it.each(["approval", "device", "same-deadline", "retry-only"] as const)(
    "preserves the selected wake owner after a device callback fails (%s)",
    async (remaining) => {
      const workspace = await createHostedRuntimeWorkspace("murph-hosted-callback-owner-");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(FIXED_NOW);
      const retryAt = "2026-04-27T00:01:00.000Z";
      const runtime = createRuntime({
        deviceSyncPort: {
          ...createDeviceSyncPortStub(),
          ackDirtyStateProcessed: vi.fn().mockRejectedValue(new Error("Synthetic callback failure")),
        },
      });
      try {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem(),
          vaultRoot: workspace.vaultRoot,
          wake: buildHostedExecutionDeviceSyncWake({
            connectionId: "device_connection_failed_callback",
            eventId: "device-sync.wake:failed-callback",
            occurredAt: FIXED_NOW,
            reason: "webhook_hint",
            userId: "member_123",
          }),
        });
        await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
          pending: state.pending.map((item) => ({
            ...item,
            postCheckpointRecord: {
              connectionId: "device_connection_failed_callback",
              kind: "device-sync.dirty-processed" as const,
              processedRevision: "1",
            },
            status: "recording" as const,
          })),
        }));
        const failedItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
        assert.ok(failedItem);
        if (remaining === "approval") {
          const wake = buildHostedExecutionPendingEffectsReconcileRequestedWake({
            effectId: "effect_approved_callback_successor",
            eventId: "runtime-control:approved-callback-successor",
            occurredAt: FIXED_NOW,
            userId: "member_123",
          });
          await enqueueHostedSystemMailboxItem({
            item: createResolvedRuntimeControlItem({
              dedupeKey: wake.eventId,
              id: "mailbox_callback_successor",
              kind: wake.kind,
              laneSeq: "2",
            }),
            vaultRoot: workspace.vaultRoot,
            wake,
          });
        } else if (remaining !== "retry-only") {
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncItem({
              dedupeKey: "device-sync.wake:other-callback-owner",
              id: "mailbox_callback_successor",
              laneSeq: "2",
            }),
            vaultRoot: workspace.vaultRoot,
            wake: buildHostedExecutionDeviceSyncWake({
              connectionId: "device_connection_other",
              eventId: "device-sync.wake:other-callback-owner",
              occurredAt: FIXED_NOW,
              reason: "webhook_hint",
              userId: "member_123",
            }),
          });
          if (remaining === "same-deadline") {
            await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
              pending: state.pending.map((item) => item.itemId === "mailbox_callback_successor"
                ? { ...item, nextAttemptAt: retryAt }
                : item),
            }));
          }
        }
        const result = await recordHostedSystemMailboxItemAfterCheckpoint({
          item: failedItem,
          runtime,
          vaultRoot: workspace.vaultRoot,
        });
        expect(result).toMatchObject({
          failed: 1,
          nextWakeAt: remaining === "approval" || remaining === "device" ? FIXED_NOW : retryAt,
          nextWakeReason: remaining === "approval" ? "assistant" : "device-sync.reconcile",
          recorded: 0,
        });
        expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
          .toContainEqual(expect.objectContaining({
            itemId: failedItem.itemId,
            nextAttemptAt: retryAt,
            status: "recording",
          }));
        const next = await prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => result.nextWakeAt ?? FIXED_NOW,
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });
        expect(next).toMatchObject({
          itemId: remaining === "approval" || remaining === "device"
            ? "mailbox_callback_successor" : failedItem.itemId,
          status: remaining === "approval" || remaining === "device"
            ? "processed" : "recording",
        });
      } finally {
        vi.useRealTimers();
        await workspace.cleanup();
      }
    },
  );
  it("carries a closed validation reason without persisting private response text", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-validation-reason-",
    );
    const privateResponseMarker = "PRIVATE_NOTIFICATION_RESPONSE_b469d7_DO_NOT_EMIT";
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:validation-reason",
      memberId: "member_123",
      notification: {
        instructions: "Send the prepared account update.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    mocks.executeHostedMailboxEvent.mockRejectedValueOnce(new VaultCliError(
      "ASSISTANT_NOTIFICATION_INVALID_RESPONSE",
      "Assistant notification turn must return a single valid JSON decision object.",
      {
        assistantNotificationValidationFailureReason: "decision_json_unparseable",
        providerResponse: privateResponseMarker,
      },
    ));

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_notification_validation_reason",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const preparation = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      expect(preparation).toMatchObject({
        assistantNotificationValidationFailureReason: "decision_json_unparseable",
        attemptCount: 1,
        errorCode: "ASSISTANT_NOTIFICATION_INVALID_RESPONSE",
        errorMessage:
          "Assistant notification turn must return a single valid JSON decision object.",
        itemId: "mailbox_notification_validation_reason",
        nextWakeAt: "2026-04-27T00:01:00.000Z",
        nextWakeReason: null,
        routeAction: "dispatch-assistant-notification",
        status: "retryable_failed",
        wakeKind: "assistant.notification.requested",
      });
      expect(JSON.stringify(preparation)).not.toContain(privateResponseMarker);

      const state = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(state.pending).toEqual([
        expect.objectContaining({
          attemptCount: 1,
          itemId: "mailbox_notification_validation_reason",
          lastErrorCode: "ASSISTANT_NOTIFICATION_INVALID_RESPONSE",
          lastErrorMessage:
            "Assistant notification turn must return a single valid JSON decision object.",
          nextAttemptAt: "2026-04-27T00:01:00.000Z",
          status: "pending",
        }),
      ]);
      expect(state.pending[0]).not.toHaveProperty(
        "assistantNotificationValidationFailureReason",
      );
      expect(JSON.stringify(state)).not.toContain(privateResponseMarker);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    { label: "fresh", occurredAt: FIXED_NOW, expected: [...Array<number>(10).fill(1), 15, 15] },
    // A late import is old before it fails; it still gets ten fast retries.
    { label: "late-imported", occurredAt: "2026-04-26T23:00:00.000Z", expected: [...Array<number>(9).fill(1), 15, 15, 15] },
  ])("slows a persistently failing $label notification only after ten attempts and ten minutes", async ({ occurredAt, expected }) => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-retry-backoff-",
    );
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:retry-backoff",
      memberId: "member_123",
      notification: {
        instructions: "Send the prepared group update.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt,
    });
    mocks.executeHostedMailboxEvent.mockRejectedValue(
      new Error("Hosted group tool failed with HTTP 500."),
    );

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_notification_retry_backoff",
          occurredAt,
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const runtime = createRuntime({});
      let attemptAt = FIXED_NOW;
      const delaysMinutes: number[] = [];
      for (let attempt = 1; attempt <= expected.length; attempt += 1) {
        const startedAt = attemptAt;
        const preparation = await prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => startedAt,
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });
        expect(preparation).toMatchObject({
          attemptCount: attempt,
          errorCode: "HOSTED_SYSTEM_MAILBOX_AMBIGUOUS",
          status: "retryable_failed",
        });
        const [pending] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
        expect(pending).toMatchObject({ attemptCount: attempt, status: "pending" });
        delaysMinutes.push((Date.parse(pending!.nextAttemptAt!) - Date.parse(startedAt)) / 60_000);
        // The item stays asleep until its own retry time.
        await expect(prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => new Date(Date.parse(pending!.nextAttemptAt!) - 1).toISOString(),
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        })).resolves.toBeNull();
        attemptAt = pending!.nextAttemptAt!;
      }
      expect(delaysMinutes).toEqual(expected);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(expected.length);
    } finally {
      await workspace.cleanup();
    }
  });

  it("delivers a ten-minute notification that recovers at minute eight", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-retry-window-",
    );
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:retry-window",
      memberId: "member_123",
      notification: {
        instructions: "Send the operator message.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    const outage = new Error("Temporary provider failure.");
    for (let failure = 0; failure < 8; failure += 1) {
      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(outage);
    }

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_notification_retry_window",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const runtime = createRuntime({});
      // Failures at minutes 0 through 7; service is back for minute 8.
      for (let minute = 0; minute <= 8; minute += 1) {
        const preparation = await prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => new Date(Date.parse(FIXED_NOW) + minute * 60_000).toISOString(),
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });
        expect(preparation?.status).toBe(minute < 8 ? "retryable_failed" : "processed");
      }
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("queues no-welcome activation for the activation owner", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionMemberActivatedWake({
      eventId: "member.activated:bootstrap-before-maintenance",
      memberChannels: {
        email: false,
        linq: true,
        telegram: false,
      },
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      timeZone: "America/New_York",
    });

    try {
      await expect(enqueueHostedSystemMailboxItem({
        item: createResolvedActivationItem(),
        vaultRoot: workspace.vaultRoot,
        wake,
      })).resolves.toEqual({
        reasonCode: "system_mailbox.queued",
        status: "imported",
      });
      await access(path.join(workspace.vaultRoot, VAULT_LAYOUT.metadata));
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      expect(await readHostedSystemMailboxState(workspace.vaultRoot))
        .toMatchObject({
          pending: [
            {
              routeAction: "apply-member-activation",
              wake: {
                kind: "member.activated",
              },
            },
          ],
        });
    } finally {
      await workspace.cleanup();
    }
  });

  it("queues member activation when a welcome still needs delivery", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionMemberActivatedWake({
      eventId: "member.activated:signup-welcome",
      memberChannels: {
        email: false,
        linq: false,
        telegram: true,
      },
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      signupWelcome: {
        route: {
          actorId: null,
          channel: "telegram",
          delivery: {
            kind: "explicit",
            target: "12345",
          },
          identityId: "hbidx:telegram:v1:test",
          threadId: null,
          threadIsDirect: true,
        },
        text: "Welcome to Murph.",
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedActivationItem(),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      expect(await readHostedSystemMailboxState(workspace.vaultRoot))
        .toMatchObject({
          pending: [
            {
              routeAction: "apply-member-activation",
              wake: {
                kind: "member.activated",
                signupWelcome: expect.any(Object),
              },
            },
          ],
        });
    } finally {
      await workspace.cleanup();
    }
  });

  it("routes prepared group room setup through required initialization", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionMemberActivatedWake({
      eventId: "member.activated:prepared-group-room-model",
      initialGroupRoomModelMarkdown:
        "## Explicit setup\n\nKeep this room low-key.",
      memberChannels: {
        email: false,
        linq: true,
        telegram: false,
      },
      memberId: "member_group_runtime",
      onboardingFollowupEnrollment: false,
      occurredAt: FIXED_NOW,
      signupWelcome: null,
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedActivationItem(),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      expect(await readHostedSystemMailboxState(workspace.vaultRoot))
        .toMatchObject({
          pending: [
            {
              routeAction: "initialize-group-room-model",
              wake: {
                kind: "member.activated",
                onboardingFollowupEnrollment: false,
              },
            },
          ],
        });
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps hosted member context on queued notification wakes", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:member-context",
      memberId: "member_123",
      notification: {
        instructions: "Send the prepared account update.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    const executionContext: AssistantExecutionContext = {
      hosted: {
        memberId: "member_123",
        userEnvKeys: [],
      },
    };
    const groupRequest = vi.fn();

    try {
      assert.deepEqual(
        await enqueueHostedSystemMailboxItem({
          item: createResolvedNotificationItem(),
          vaultRoot: workspace.vaultRoot,
          wake,
        }),
        {
          reasonCode: "system_mailbox.queued",
          status: "imported",
        },
      );

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext,
        now: () => FIXED_NOW,
        runtime: createRuntime({
          groupToolPort: { request: groupRequest },
        }),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          executionContext: expect.objectContaining({
            hosted: expect.objectContaining({
              memberId: "member_123",
            }),
          }),
          forceQueueOnlyAssistantNotification: true,
          sourceMailboxItemId: "mailbox_item_system_notification",
          wake: expect.objectContaining({
            kind: "assistant.notification.requested",
          }),
        }),
      );
      expect(
        mocks.executeHostedMailboxEvent.mock.calls[0]?.[0]
          .executionContext.hosted,
      ).not.toHaveProperty("groupTool");
    } finally {
      await workspace.cleanup();
    }
  });

  it("selects an exact external-completion family ahead of an older generic notification", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const genericDedupeKey =
      "assistant.notification.requested:generic:older-notification";
    const referralDedupeKey =
      "assistant.notification.requested:usage-referral-reward:referral_123";
    const buildWake = (eventId: string, occurredAt: string) =>
      buildHostedExecutionAssistantNotificationRequestedWake({
        eventId,
        memberId: "member_123",
        notification: {
          deliveryDedupeToken: eventId,
          deliveryIdempotencyKey: eventId,
          instructions: "Send the prepared completion.",
          responsePolicy: {
            kind: "require_send_exact_text",
            text: "Mission complete.",
          },
          route: {
            actorId: null,
            channel: "linq",
            delivery: {
              kind: "thread",
              target: "linq_source_thread",
            },
            identityId: "hbidx:phone:v1:test",
            threadId: "linq_source_thread",
            threadIsDirect: false,
          },
        },
        occurredAt,
      });

    try {
      const genericOccurredAt = "2026-04-26T23:59:00.000Z";
      for (const entry of [
        {
          dedupeKey: genericDedupeKey,
          id: "mailbox_item_generic_notification",
          laneSeq: "1",
          occurredAt: genericOccurredAt,
        },
        {
          dedupeKey: referralDedupeKey,
          id: "mailbox_item_referral_completion",
          laneSeq: "2",
          occurredAt: FIXED_NOW,
        },
      ]) {
        expect((await enqueueHostedSystemMailboxItem({
          item: createResolvedNotificationItem(entry),
          vaultRoot: workspace.vaultRoot,
          wake: buildWake(entry.dedupeKey, entry.occurredAt),
        })).status).toBe("imported");
      }

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedMailboxDedupeKeyPrefixes: [
          "assistant.notification.requested:phone-call-result:",
          "assistant.notification.requested:usage-referral-reward:",
        ],
        allowedRouteActions: ["dispatch-assistant-notification"],
        allowedWakeKinds: ["assistant.notification.requested"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      expect(prepared).toEqual(expect.objectContaining({
        item: expect.objectContaining({
          itemId: "mailbox_item_referral_completion",
          mailboxDedupeKey: referralDedupeKey,
        }),
        status: "processed",
      }));
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          forceQueueOnlyAssistantNotification: true,
          sourceMailboxItemId: "mailbox_item_referral_completion",
          wake: expect.objectContaining({
            eventId: referralDedupeKey,
            kind: "assistant.notification.requested",
          }),
        }),
      );
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({
            itemId: "mailbox_item_generic_notification",
            status: "pending",
          }),
        ]));
    } finally {
      await workspace.cleanup();
    }
  });

  const legacyUsageReferralLookalikes: Array<{
    contextMemberId?: string;
    expectedClassification: Exclude<
      HostedLegacyUsageReferralAuthorityClassification,
      "eligible"
    >;
    label: string;
    mailboxDedupeKey?: string;
    mutate: (
      wake: ReturnType<typeof createLegacyUsageReferralNotificationWake>,
    ) => void;
  }> = [
    {
      expectedClassification: "identity_mismatch",
      label: "mismatched referral identity",
      mutate(wake) {
        wake.notification.deliveryDedupeToken =
          "usage-referral-reward:different-referral";
      },
    },
    {
      expectedClassification: "identity_mismatch",
      label: "mismatched mailbox identity",
      mailboxDedupeKey:
        "assistant.notification.requested:usage-referral-reward:other",
      mutate() {},
    },
    {
      expectedClassification: "route_mismatch",
      label: "wrong channel",
      mutate(wake) {
        wake.notification.route.channel = "telegram";
      },
    },
    {
      expectedClassification: "route_mismatch",
      label: "non-direct route",
      mutate(wake) {
        wake.notification.route.threadIsDirect = false;
      },
    },
    {
      expectedClassification: "route_mismatch",
      label: "non-explicit delivery",
      mutate(wake) {
        wake.notification.route.delivery.kind = "thread";
      },
    },
    {
      contextMemberId: "different-runtime-member",
      expectedClassification: "member_mismatch",
      label: "wrong runtime member",
      mutate() {},
    },
    {
      expectedClassification: "not_usage_referral",
      label: "non-referral notification key",
      mutate(wake) {
        wake.notification.deliveryDedupeToken =
          "phone-call-result:not-a-referral";
      },
    },
    {
      expectedClassification: "policy_mismatch",
      label: "unsupported delivery policy",
      mutate(wake) {
        wake.notification.deliveryDispatchMode = "immediate";
      },
    },
  ];

  it.each(legacyUsageReferralLookalikes)(
    "does not recover a legacy referral lookalike with $label",
    async ({
      contextMemberId = "member_123",
      expectedClassification,
      mailboxDedupeKey,
      mutate,
    }) => {
      const notificationKey = "usage-referral-reward:lookalike";
      const eventId = `assistant.notification.requested:${notificationKey}`;
      const wake = createLegacyUsageReferralNotificationWake({
        eventId,
        memberId: "member_123",
        notificationKey,
        target: "linq-frozen-lookalike",
      });
      mutate(wake);
      const assertExternalThreadRouteAuthority = vi.fn(async () => undefined);
      const executionContext: AssistantExecutionContext = {
        hosted: {
          memberId: contextMemberId,
          userEnvKeys: [],
        },
      };
      const resolvedMailboxDedupeKey = mailboxDedupeKey ?? eventId;

      expect(classifyLegacyHostedUsageReferralDirectLinqAuthority({
        executionContext,
        mailboxDedupeKey: resolvedMailboxDedupeKey,
        wake,
      })).toBe(expectedClassification);

      await expect(prepareHostedAssistantNotificationSystemMailboxWake({
        assertExternalThreadRouteAuthority,
        executionContext,
        mailboxDedupeKey: resolvedMailboxDedupeKey,
        signal: null,
        wake,
      })).resolves.toEqual({
        kind: "execute",
        wake,
      });
      expect(assertExternalThreadRouteAuthority).not.toHaveBeenCalled();
    },
  );

  it.each(["warm", "restored"] as const)(
    "recovers an already-imported authority-less referral on a %s runtime",
    async (runtimeState) => {
      const workspace = await createHostedRuntimeWorkspace(
        "murph-hosted-system-mailbox-referral-recovery-",
      );
      const memberId = "member_123";
      const notificationKey = `usage-referral-reward:${runtimeState}`;
      const eventId = `assistant.notification.requested:${notificationKey}`;
      const mailboxItemId = `mailbox_referral_${runtimeState}`;
      const target = `linq-frozen-${runtimeState}`;
      const wake = createLegacyUsageReferralNotificationWake({
        eventId,
        memberId,
        notificationKey,
        target,
      });
      const assertExternalThreadRouteAuthority = vi.fn(async () => undefined);
      const deliveredTargets: string[] = [];
      mocks.executeHostedMailboxEvent.mockImplementation(async (input) => {
        if (input.wake.kind !== "assistant.notification.requested") {
          throw new TypeError("Expected an assistant notification wake.");
        }
        deliveredTargets.push(input.wake.notification.route.delivery.target);
        expect(input.wake.notification.externalThreadRouteAuthority).toEqual({
          channel: "linq",
          containerMemberId: memberId,
          threadId: target,
        });
        return createAssistantNotificationMailboxMetrics();
      });

      try {
        await persistAlreadyImportedNotification({
          eventId,
          mailboxItemId,
          mailboxLaneSeq: "7",
          runtimeState,
          vaultRoot: workspace.vaultRoot,
          wake,
        });

        expect(
          (await readHostedMailboxImportState({
            vaultRoot: workspace.vaultRoot,
          })).watermarks.system,
        ).toBe("7");

        const runtime = createRuntimeWithExternalRouteAuthority(
          assertExternalThreadRouteAuthority,
        );
        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => FIXED_NOW,
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });

        expect(prepared).toMatchObject({
          itemId: mailboxItemId,
          status: "processed",
        });
        expect(assertExternalThreadRouteAuthority).toHaveBeenCalledExactlyOnceWith(
          {
            channel: "linq",
            containerMemberId: memberId,
            threadId: target,
          },
          { signal: null },
        );
        expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sourceMailboxItemId: mailboxItemId,
            wake: expect.objectContaining({
              eventId,
              notification: expect.objectContaining({
                externalThreadRouteAuthority: {
                  channel: "linq",
                  containerMemberId: memberId,
                  threadId: target,
                },
                route: expect.objectContaining({
                  delivery: {
                    kind: "explicit",
                    target,
                  },
                  threadIsDirect: true,
                }),
              }),
            }),
          }),
        );
        expect(deliveredTargets).toEqual([target]);
        expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
          .toEqual([]);
        expect(
          (await readHostedMailboxImportState({
            vaultRoot: workspace.vaultRoot,
          })).watermarks.system,
        ).toBe("7");

        await expect(prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => "2026-04-27T00:01:00.000Z",
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        })).resolves.toBeNull();
        expect(assertExternalThreadRouteAuthority).toHaveBeenCalledTimes(1);
        expect(deliveredTargets).toEqual([target]);
      } finally {
        await workspace.cleanup();
      }
    },
  );

  it("terminally advances a stale frozen referral target and then runs the next item", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-referral-stale-",
    );
    const memberId = "member_123";
    const staleNotificationKey = "usage-referral-reward:stale-frozen";
    const staleEventId =
      `assistant.notification.requested:${staleNotificationKey}`;
    const staleTarget = "linq-frozen-stale-target";
    const nextNotificationKey = "usage-referral-reward:next-authorized";
    const nextEventId = `assistant.notification.requested:${nextNotificationKey}`;
    const nextTarget = "linq-next-authorized-target";
    const staleWake = createLegacyUsageReferralNotificationWake({
      eventId: staleEventId,
      memberId,
      notificationKey: staleNotificationKey,
      target: staleTarget,
    });
    const nextWake = createLegacyUsageReferralNotificationWake({
      eventId: nextEventId,
      externalThreadRouteAuthority: {
        channel: "linq",
        containerMemberId: memberId,
        threadId: nextTarget,
      },
      memberId,
      notificationKey: nextNotificationKey,
      target: nextTarget,
    });
    const staleError = Object.assign(
      new Error("Hosted notification route is no longer authorized."),
      {
        code: "HOSTED_THREAD_ROUTE_EGRESS_UNAUTHORIZED",
        retryable: false,
      },
    );
    const assertExternalThreadRouteAuthority = vi.fn(async () => {
      throw staleError;
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: staleEventId,
          id: "mailbox_referral_stale",
          laneSeq: "8",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: staleWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: nextEventId,
          id: "mailbox_referral_next",
          laneSeq: "9",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: nextWake,
      });
      await writeHostedMailboxImportState({
        state: {
          ...createEmptyHostedMailboxImportState(),
          watermarks: {
            conversation: "0",
            system: "9",
          },
        },
        vaultRoot: workspace.vaultRoot,
      });
      const before = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "9",
        state: before,
      })).toBe("7");

      const runtime = createRuntimeWithExternalRouteAuthority(
        assertExternalThreadRouteAuthority,
      );
      const stale = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      expect(stale).toMatchObject({
        itemId: "mailbox_referral_stale",
        metrics: {
          deliveryIntentIds: [],
          mailboxLane: "assistant-notification",
          redactedLogEntries: [
            expect.objectContaining({
              redacted: expect.objectContaining({
                eventCode:
                  "assistant.notification.legacy_usage_referral_terminal_no_send",
                terminalDisposition: "external_route_authority_stale",
              }),
            }),
          ],
        },
        status: "processed",
      });
      expect(assertExternalThreadRouteAuthority).toHaveBeenCalledExactlyOnceWith(
        {
          channel: "linq",
          containerMemberId: memberId,
          threadId: staleTarget,
        },
        { signal: null },
      );
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      const afterStale = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(afterStale.pending).toEqual([
        expect.objectContaining({ itemId: "mailbox_referral_next" }),
      ]);
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "9",
        state: afterStale,
      })).toBe("8");

      const next = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => "2026-04-27T00:00:01.000Z",
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      expect(next).toMatchObject({
        itemId: "mailbox_referral_next",
        status: "processed",
      });
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sourceMailboxItemId: "mailbox_referral_next",
          wake: expect.objectContaining({
            notification: expect.objectContaining({
              route: expect.objectContaining({
                delivery: {
                  kind: "explicit",
                  target: nextTarget,
                },
              }),
            }),
          }),
        }),
      );
      expect(
        JSON.stringify(mocks.executeHostedMailboxEvent.mock.calls),
      ).not.toContain(staleTarget);
      expect(assertExternalThreadRouteAuthority).toHaveBeenCalledTimes(1);
      const afterNext = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(afterNext.pending).toEqual([]);
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "9",
        state: afterNext,
      })).toBe("9");
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps an authority-owner outage on the normal ordered retry path", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-referral-retry-",
    );
    const notificationKey = "usage-referral-reward:authority-retry";
    const eventId = `assistant.notification.requested:${notificationKey}`;
    const target = "linq-frozen-retry-target";
    const wake = createLegacyUsageReferralNotificationWake({
      eventId,
      memberId: "member_123",
      notificationKey,
      target,
    });
    const assertExternalThreadRouteAuthority = vi.fn()
      .mockRejectedValueOnce(new VaultCliError(
        "ASSISTANT_EXTERNAL_THREAD_ROUTE_AUTHORITY_UNAVAILABLE",
        "Temporary authority owner failure.",
        { retryable: true },
      ))
      .mockResolvedValueOnce(undefined);

    try {
      await persistAlreadyImportedNotification({
        eventId,
        mailboxItemId: "mailbox_referral_retry",
        mailboxLaneSeq: "12",
        runtimeState: "warm",
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const runtime = createRuntimeWithExternalRouteAuthority(
        assertExternalThreadRouteAuthority,
      );

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        attemptCount: 1,
        errorCode: "ASSISTANT_EXTERNAL_THREAD_ROUTE_AUTHORITY_UNAVAILABLE",
        itemId: "mailbox_referral_retry",
        legacyUsageReferralAuthorityClassification: "eligible",
        nextWakeAt: "2026-04-27T00:01:00.000Z",
        routeAction: "dispatch-assistant-notification",
        status: "retryable_failed",
        wakeKind: "assistant.notification.requested",
      });
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([
          expect.objectContaining({
            itemId: "mailbox_referral_retry",
            lastErrorCode:
              "ASSISTANT_EXTERNAL_THREAD_ROUTE_AUTHORITY_UNAVAILABLE",
            nextAttemptAt: "2026-04-27T00:01:00.000Z",
            status: "pending",
          }),
        ]);

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => "2026-04-27T00:00:59.999Z",
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toBeNull();
      expect(assertExternalThreadRouteAuthority).toHaveBeenCalledTimes(1);

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        itemId: "mailbox_referral_retry",
        status: "processed",
      });
      expect(assertExternalThreadRouteAuthority).toHaveBeenCalledTimes(2);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          wake: expect.objectContaining({
            notification: expect.objectContaining({
              externalThreadRouteAuthority: {
                channel: "linq",
                containerMemberId: "member_123",
                threadId: target,
              },
            }),
          }),
        }),
      );
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    ["retryable provider error", Object.assign(new Error("Temporary provider failure."), {
      code: "ASSISTANT_PROVIDER_UNAVAILABLE",
      retryable: true,
    })],
    ["network TypeError", new TypeError("fetch failed")],
    ["bug TypeError", new TypeError("Cannot read properties of undefined (reading 'result')")],
    ["explicitly retryable TypeError", Object.assign(new TypeError("fetch failed"), {
      retryable: true,
    })],
  ])("persists the context handoff two-attempt fuse across mailbox state reload for %s", async (_case, transientError) => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-context-handoff-fuse-",
    );
    const firstAttemptAt = new Date().toISOString();
    const secondAttemptAt = new Date(
      Date.parse(firstAttemptAt) + 60_000,
    ).toISOString();
    const wake = createGroupContextHandoffWake("d", firstAttemptAt);
    mocks.executeHostedMailboxEvent
      .mockRejectedValueOnce(transientError)
      .mockRejectedValueOnce(transientError);

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_context_handoff_fuse",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const runtime = createRuntime({});

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => firstAttemptAt,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        attemptCount: 1,
        itemId: "mailbox_context_handoff_fuse",
        status: "retryable_failed",
      });
      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves
        .toMatchObject({
          pending: [{
            attemptCount: 1,
            itemId: "mailbox_context_handoff_fuse",
            status: "pending",
          }],
        });

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => secondAttemptAt,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        item: {
          attemptCount: 2,
          itemId: "mailbox_context_handoff_fuse",
        },
        status: "processed",
      });

      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(2);
      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves
        .toEqual({ pending: [] });
      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => new Date(Date.parse(secondAttemptAt) + 60_000).toISOString(),
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toBeNull();
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(2);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    ["context retryability", new VaultCliError(
      "invalid_payload",
      "Synthetic permanent output failure.",
      { retryable: false },
    )],
    ["top-level retryability", Object.assign(new TypeError("Synthetic permanent validation failure."), {
      retryable: false,
    })],
  ])("terminally removes a context handoff after a non-retryable first failure with %s", async (_case, error) => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-context-handoff-terminal-",
    );
    const attemptedAt = new Date().toISOString();
    const wake = createGroupContextHandoffWake("e", attemptedAt);
    mocks.executeHostedMailboxEvent.mockRejectedValueOnce(error);

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_context_handoff_terminal",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => attemptedAt,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        item: {
          attemptCount: 1,
          itemId: "mailbox_context_handoff_terminal",
        },
        status: "processed",
      });
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves
        .toEqual({ pending: [] });
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    "direct route",
    "mismatched authority",
    "invalid occurrence time",
    "operator-task authority",
    "game-bootstrap authority",
  ])("terminally removes a context handoff with %s on its first attempt", async (failure) => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-context-handoff-invalid-",
    );
    const attemptedAt = new Date().toISOString();
    const wake = createGroupContextHandoffWake("a", attemptedAt);
    if (failure === "direct route") {
      wake.notification.route.threadIsDirect = true;
    } else if (failure === "mismatched authority") {
      wake.notification.externalThreadRouteAuthority!.threadId = "thread_other";
    } else if (failure === "invalid occurrence time") {
      wake.occurredAt = "invalid-time";
    } else if (failure === "operator-task authority") {
      wake.notification.operatorTask = {
        taskId: "opt_synthetic",
        expiresAt: new Date(Date.parse(attemptedAt) + 60_000).toISOString(),
      };
    } else {
      wake.notification.gameChatBootstrap = {
        eventId: wake.eventId,
        gameId: "game_synthetic",
      };
    }

    try {
      await expect(prepareHostedAssistantNotificationSystemMailboxWake({
        assertExternalThreadRouteAuthority: undefined,
        executionContext: { hosted: null },
        mailboxDedupeKey: wake.eventId,
        signal: null,
        wake,
      })).rejects.toMatchObject({
        name: "ContractValidationError",
        retryable: false,
        message: failure === "invalid occurrence time"
          ? "Hosted group context handoff occurrence time is invalid."
          : "Hosted group context handoff notification proof is invalid.",
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_context_handoff_invalid",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => attemptedAt,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        item: { attemptCount: 1, itemId: "mailbox_context_handoff_invalid" },
        status: "processed",
      });
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves
        .toEqual({ pending: [] });
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps ordinary notifications pending beyond the handoff limit even for an explicitly non-retryable TypeError", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-ordinary-type-error-",
    );
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:ordinary-type-error",
      memberId: "member_synthetic",
      notification: {
        instructions: "Send the synthetic update.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    mocks.executeHostedMailboxEvent.mockRejectedValue(Object.assign(
      new TypeError("Synthetic validation failure."), { retryable: false },
    ));
    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({ dedupeKey: wake.eventId }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await expect(prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => new Date(Date.parse(FIXED_NOW) + (attempt - 1) * 60_000).toISOString(),
          runtime: createRuntime({}),
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        })).resolves.toMatchObject({ attemptCount: attempt, status: "retryable_failed" });
        await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves
          .toMatchObject({ pending: [{ attemptCount: attempt, status: "pending" }] });
      }
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(3);
    } finally {
      await workspace.cleanup();
    }
  });

  it("does not enter the provider after restoring a second in-flight handoff attempt", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-context-handoff-restored-limit-",
    );
    const attemptedAt = new Date().toISOString();
    const wake = createGroupContextHandoffWake("f", attemptedAt);

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          dedupeKey: wake.eventId,
          id: "mailbox_context_handoff_restored_limit",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item) => ({
          ...item,
          attemptCount: 2,
          lastAttemptAt: attemptedAt,
          status: "sending",
        })),
      }));

      await recoverHostedSystemMailboxClaims(workspace.vaultRoot);

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => new Date(Date.parse(attemptedAt) + 1_000).toISOString(),
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        item: {
          attemptCount: 2,
          itemId: "mailbox_context_handoff_restored_limit",
        },
        status: "processed",
      });
      expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves
        .toEqual({ pending: [] });
    } finally {
      await workspace.cleanup();
    }
  });

  it("leaves a referral lookalike authority-less for the unchanged audience guard", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-referral-lookalike-",
    );
    const notificationKey = "usage-referral-reward:dedupe-mismatch";
    const eventId = `assistant.notification.requested:${notificationKey}`;
    const wake = createLegacyUsageReferralNotificationWake({
      eventId,
      memberId: "member_123",
      notificationKey,
      target: "linq-lookalike-target",
    });
    wake.notification.deliveryDedupeToken =
      "usage-referral-reward:different-referral";
    const assertExternalThreadRouteAuthority = vi.fn(async () => undefined);
    mocks.executeHostedMailboxEvent.mockImplementationOnce(async (input) => {
      if (input.wake.kind !== "assistant.notification.requested") {
        throw new TypeError("Expected an assistant notification wake.");
      }
      expect(
        input.wake.notification.externalThreadRouteAuthority,
      ).toBeUndefined();
      throw new VaultCliError(
        "ASSISTANT_AUDIENCE_UNVERIFIED",
        "Assistant target audience could not be verified.",
        { retryable: false },
      );
    });

    try {
      await persistAlreadyImportedNotification({
        eventId,
        mailboxItemId: "mailbox_referral_lookalike",
        mailboxLaneSeq: "13",
        runtimeState: "warm",
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntimeWithExternalRouteAuthority(
          assertExternalThreadRouteAuthority,
        ),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        errorCode: "ASSISTANT_AUDIENCE_UNVERIFIED",
        legacyUsageReferralAuthorityClassification: "identity_mismatch",
        status: "retryable_failed",
      });

      expect(assertExternalThreadRouteAuthority).not.toHaveBeenCalled();
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
    } finally {
      await workspace.cleanup();
    }
  });

  it("does not rescope the group tool for a late scheduled completion", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-",
    );
    const wake = buildHostedExecutionAssistantAskCompletedWake({
      ask: {
        expiresAt: "2026-04-27T00:10:00.000Z",
        origin: {
          automationId: "automation_call_circle",
          kind: "automation_occurrence",
          occurrenceAt: FIXED_NOW,
        },
        question: "Which coarse call windows work over the next week?",
        requestId: "aask_req_system_internal",
        result: {
          answer: "Tuesday evening.",
          outcome: "answered",
        },
        targetLabel: null,
      },
      eventId: "aask_done_system_internal",
      memberId: "member_group_runtime",
      occurredAt: FIXED_NOW,
    });
    const groupRequest = vi.fn();

    try {
      assert.deepEqual(
        await enqueueHostedSystemMailboxItem({
          item: createResolvedAssistantAskCompletionItem(),
          vaultRoot: workspace.vaultRoot,
          wake,
        }),
        {
          reasonCode: "system_mailbox.queued",
          status: "imported",
        },
      );

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({
          groupToolPort: { request: groupRequest },
        }),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      const executionInput = mocks.executeHostedMailboxEvent.mock.calls[0]?.[0];
      expect(executionInput).toEqual(
        expect.objectContaining({
          executionContext: expect.objectContaining({
            hosted: expect.objectContaining({
              memberId: "member_group_runtime",
            }),
          }),
          sourceMailboxItemId: "mailbox_item_system_assistant_ask_completed",
          wake: expect.objectContaining({
            kind: "assistant.ask.completed",
          }),
        }),
      );
      expect(executionInput?.executionContext.hosted).not.toHaveProperty(
        "groupTool",
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("prioritizes only Ask completions strictly older than pending personal input", async () => {
    const workspace = await createHostedRuntimeWorkspace(
      "murph-hosted-system-mailbox-",
    );
    const wake = buildHostedExecutionAssistantAskCompletedWake({
      ask: {
        expiresAt: "2026-04-27T00:10:00.000Z",
        origin: {
          automationId: "automation_call_circle",
          kind: "automation_occurrence",
          occurrenceAt: FIXED_NOW,
        },
        question: "Which coarse call windows work over the next week?",
        requestId: "aask_req_causal_order",
        result: {
          answer: "Tuesday evening.",
          outcome: "answered",
        },
        targetLabel: null,
      },
      eventId: "aask_done_causal_order",
      memberId: "member_group_runtime",
      occurredAt: FIXED_NOW,
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskCompletionItem({
          dedupeKey: wake.eventId,
          id: wake.eventId,
          occurredAt: wake.occurredAt,
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      // A stale positive read is not execution authority.
      const originalRead = mailboxState.readHostedSystemMailboxState;
      const snapshot = await originalRead(workspace.vaultRoot);
      const stalePositive = vi.spyOn(mailboxState, "readHostedSystemMailboxState")
        .mockImplementationOnce(async (vaultRoot) => {
          await updateHostedSystemMailboxState(vaultRoot, () => ({ pending: [] }));
          return snapshot;
        });
      try {
        await expect(prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["continue-assistant-ask"],
          now: () => "2026-04-27T00:01:00.000Z",
          runtime: createRuntime({}), runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        })).resolves.toBeNull();
        expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      } finally {
        stalePositive.mockRestore();
      }
      // A candidate committed after a negative snapshot survives for the next pass.
      const staleNegative = vi.spyOn(mailboxState, "readHostedSystemMailboxState")
        .mockImplementationOnce(async (vaultRoot) => {
          await updateHostedSystemMailboxState(vaultRoot, () => snapshot);
          return { pending: [] };
        });
      try {
        await expect(prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["continue-assistant-ask"],
          now: () => "2026-04-27T00:01:00.000Z",
          runtime: createRuntime({}), runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        })).resolves.toBeNull();
        expect(await originalRead(workspace.vaultRoot)).toEqual(snapshot);
      } finally {
        staleNegative.mockRestore();
      }

      for (const cutoff of [
        "2026-04-26T23:59:59.000Z",
        FIXED_NOW,
        "not-a-timestamp",
        null,
      ]) {
        const resolveCutoff = vi.fn(async () => cutoff);
        for (const cutoffInput of [cutoff, resolveCutoff]) {
          const blocked = await prepareHostedSystemMailboxItemForCheckpoint({
            allowedRouteActions: ["continue-assistant-ask"],
            allowedWakeKinds: ["assistant.ask.completed"],
            assistantAskCompletionOccurredBefore: cutoffInput,
            now: () => "2026-04-27T00:01:00.000Z",
            runtime: createRuntime({}),
            runtimeEnv: {},
            vaultRoot: workspace.vaultRoot,
          });

          assert.equal(blocked, null);
        }
        expect(resolveCutoff).toHaveBeenCalledTimes(1);
      }
      assert.equal(mocks.executeHostedMailboxEvent.mock.calls.length, 0);
      assert.equal((await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0]?.attemptCount, 0);

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["continue-assistant-ask"],
        allowedWakeKinds: ["assistant.ask.completed"],
        assistantAskCompletionOccurredBefore: async () => "2026-04-27T00:00:01.000Z",
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
    } finally {
      await workspace.cleanup();
    }
  });

  it("rollback discards only failed imported system items and preserves concurrent enqueues", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:rollback",
      memberId: "member_123",
      notification: {
        instructions: "Send the prepared account update.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });

    try {
      const rollbackState = await readHostedSystemMailboxCheckpointRollbackState({
        vaultRoot: workspace.vaultRoot,
      });
      const failedImportItem = createResolvedNotificationItem({
        id: "mailbox_item_failed_import",
      });
      const concurrentItem = createResolvedNotificationItem({
        id: "mailbox_item_concurrent_import",
      });
      await enqueueHostedSystemMailboxItem({
        item: failedImportItem,
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      await enqueueHostedSystemMailboxItem({
        item: concurrentItem,
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      await restoreHostedSystemMailboxCheckpointRollbackState({
        discardItemIds: [failedImportItem.item.id],
        state: rollbackState,
        vaultRoot: workspace.vaultRoot,
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceMailboxItemId: concurrentItem.item.id,
        }),
      );
      const next = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(next, null);
    } finally {
      await workspace.cleanup();
    }
  });

  it("records device-sync dirty processed revisions only after the checkpoint boundary", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const ackDirtyStateProcessed = vi.fn(async () => ({
      connectionId: "dsc_dirty_123",
      dirtyRevision: "12",
      nextWakeAt: null,
      processedRevision: "12",
      recorded: true,
      stillDirty: false,
      userId: "member_123",
    }));
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:dirty-ack",
      memberId: "member_123",
      notification: {
        instructions: "Process the dirty ack.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "device-sync",
      postCheckpointRecord: {
        completedImports: [{
          dirtyPayloadId: "dsp_payload_1",
          importCompletedAt: "2026-08-20T09:00:00.000Z",
          resource: "steps",
          sourceProviderSlug: "apple_health_kit",
        }],
        connectionId: "dsc_dirty_123",
        kind: "device-sync.dirty-processed",
        nextWakeAt: null,
        processedDirtyPayloadIds: ["dsp_payload_1"],
        processedRevision: "12",
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          id: "mailbox_item_system_dirty_ack",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const runtime = createRuntime({
        deviceSyncPort: {
          ...createDeviceSyncPortStub(),
          ackDirtyStateProcessed,
        },
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(ackDirtyStateProcessed).not.toHaveBeenCalled();
      assert.ok(prepared?.item.postCheckpointRecord);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 1,
      });
      expect(ackDirtyStateProcessed).toHaveBeenCalledWith({
        completedImports: [{
          dirtyPayloadId: "dsp_payload_1",
          importCompletedAt: "2026-08-20T09:00:00.000Z",
          resource: "steps",
          sourceProviderSlug: "apple_health_kit",
        }],
        connectionId: "dsc_dirty_123",
        processedDirtyPayloadIds: ["dsp_payload_1"],
        processedRevision: "12",
      });
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps an immediate wake when a newer dirty revision arrives before acknowledgement", async () => {
    const immediateWakeAt = "2026-04-05T00:00:01.000Z";
    const localRetryAt = "2026-04-05T00:05:00.000Z";
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        async ackDirtyStateProcessed() {
          return {
            connectionId: "dsc_dirty_newer_revision",
            dirtyRevision: "13",
            nextWakeAt: immediateWakeAt,
            processedRevision: "12",
            recorded: true,
            stillDirty: true,
            userId: "member_123",
          };
        },
      },
    });

    await expect(recordHostedDeviceSyncDirtyPostCheckpointRecord({
      record: {
        connectionId: "dsc_dirty_newer_revision",
        kind: "device-sync.dirty-processed",
        nextWakeAt: localRetryAt,
        processedRevision: "12",
      },
      runtime,
    })).resolves.toEqual({
      newerRevisionPending: true,
      nextWakeAt: immediateWakeAt,
      recorded: 1,
      stillDirty: true,
    });
  });

  it.each([null, "CLINICAL_RECORD_OUTCOME_CONFLICT", "CLINICAL_RECORD_OUTCOME_COUNT_MISMATCH", "CLINICAL_RECORD_RUN_STALE"].flatMap(
    (errorCode) => [false, true].map((remainingDevice) => ({ errorCode, remainingDevice })),
  ))("settles a durable clinical outcome once (error=$errorCode, remainingDevice=$remainingDevice)", async ({ errorCode, remainingDevice }) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const recordOutcome = vi.fn(async () => { if (errorCode) throw Object.assign(new Error("Outcome rejected"), { code: errorCode }); });
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:clinical-outcome",
      memberId: "member_123",
      notification: {
        instructions: "Reconcile the prepared clinical outcome.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    const request = {retrievalProtocol: "query-slices-v2" as const, retrievalSlices: [{ queryScopeId: "observation", sliceId: "whole" }],
      counts: {
        createdCount: 1,
        executableDecisionCount: 1,
        fetchedPageCount: 1,
        fetchedResourceFamilyCount: 1,
        rawFileCount: 2,
        retractedCount: 0,
        reviewDecisionCount: 0,
        skippedExistingCount: 0,
        supersededCount: 0,
      },
      generation: 1,
      runId: "clinical_run_1",
      status: "completed" as const,
    };
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "clinical-records",
      postCheckpointRecord: {
        kind: "clinical-records.outcome-recorded",
        request,
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          id: "mailbox_item_system_clinical_outcome",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const runtime = createRuntime({
        clinicalRecordsPort: {
          searchDirectory: vi.fn(),
          async fetchPage() {
            throw new Error("fetchPage should not be called");
          },
          async readRun() {
            throw new Error("readRun should not be called");
          },
          recordOutcome,
        },
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(recordOutcome).not.toHaveBeenCalled();
      assert.equal(
        prepared.item.postCheckpointRecord?.kind,
        "clinical-records.outcome-recorded",
      );

      if (remainingDevice) {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({ laneSeq: "2" }),
          vaultRoot: workspace.vaultRoot,
          wake: buildHostedExecutionDeviceSyncWake({
            eventId: "device-sync.wake:after-clinical-record",
            occurredAt: FIXED_NOW,
            reason: "webhook_hint",
            userId: "member_123",
          }),
        });
      }

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        failed: errorCode ? 1 : 0,
        nextWakeAt: remainingDevice ? expect.any(String) : null,
        ...(remainingDevice ? { nextWakeReason: "device-sync.reconcile" } : {}),
        recorded: errorCode ? 0 : 1,
      });
      const pending = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      expect(pending).toHaveLength(remainingDevice ? 1 : 0);
      if (remainingDevice) {
        expect(pending[0]?.routeAction).toBe("run-device-sync-wake");
        const next = await prepareHostedSystemMailboxItemForCheckpoint({
          executionContext: null,
          now: () => new Date().toISOString(),
          runtime,
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });
        expect(next).toMatchObject({
          itemId: "mailbox_item_system_device_sync",
          status: "processed",
        });
      }
      expect(recordOutcome).toHaveBeenCalledOnce();
      expect(recordOutcome).toHaveBeenCalledWith(request);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    { status: 403, more: true }, { status: 400, more: false }, { status: 503, more: true }, { status: 503, more: false },
  ])("keeps enrichment independent of proof rejection ($status, more=$more)", async ({ status, more }) => {
    const workspace = await createHostedRuntimeWorkspace("clinical-proof-");
    const changeRun = { runId: "synthetic-run", generation: 2 };
    const item: HostedSystemMailboxPendingItem = {
      attemptCount: 1, itemId: "synthetic-enrichment", lastAttemptAt: FIXED_NOW, lastErrorCode: null,
      lastErrorMessage: null, mailboxDedupeKey: "synthetic-enrichment", mailboxLaneSeq: null,
      nextAttemptAt: null, occurredAt: FIXED_NOW, requestId: null, routeAction: "apply-clinical-enrichment", status: "recording",
      wake: { kind: "clinical-records.enrichment-requested", jobId: "a".repeat(64), eventId: "synthetic-enrichment",
        userId: "synthetic-member", occurredAt: FIXED_NOW, changeRun },
      postCheckpointRecord: { kind: "clinical-records.outcome-recorded", request: { kind: "change-receipt", ...changeRun },
        ...(more ? { resumeEnrichmentAt: FIXED_NOW } : {}) },
    };
    const recordOutcome = vi.fn().mockRejectedValue(Object.assign(new Error("Synthetic refusal"), { status }));
    const runtime = createRuntime({ clinicalRecordsPort: { recordOutcome, fetchPage: vi.fn(), readRun: vi.fn(), searchDirectory: vi.fn() } });
    try {
      await updateHostedSystemMailboxState(workspace.vaultRoot, () => ({ pending: [item] }));
      const [stored] = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
      if (!stored) throw new Error("Expected the stored enrichment checkpoint.");
      const result = await recordHostedSystemMailboxItemAfterCheckpoint({ item: stored, runtime, vaultRoot: workspace.vaultRoot });
      const { pending } = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(result).toMatchObject({ failed: !more && status >= 500 ? 1 : 0, recorded: 0 });
      if (more) {
        expect(pending).toMatchObject([{ status: "pending", nextAttemptAt: FIXED_NOW, postCheckpointRecord: null }]);
        expect(pending[0]?.wake).toHaveProperty("jobId", "a".repeat(64));
        if (status < 500) expect(pending[0]?.wake).not.toHaveProperty("changeRun");
        else expect(pending[0]?.wake).toHaveProperty("changeRun", changeRun);
      } else if (status < 500) expect(pending).toEqual([]);
      else expect(pending).toMatchObject([{ status: "recording", postCheckpointRecord: item.postCheckpointRecord }]);
      expect(recordOutcome).toHaveBeenCalledOnce();
    } finally { await workspace.cleanup(); }
  });

  it("aborts a stalled clinical outcome record and preserves it for retry", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const controller = new AbortController();
    const request = {retrievalProtocol: "query-slices-v2" as const, retrievalSlices: [{ queryScopeId: "observation", sliceId: "whole" }],
      counts: {
        createdCount: 0,
        executableDecisionCount: 0,
        fetchedPageCount: 1,
        fetchedResourceFamilyCount: 1,
        rawFileCount: 2,
        retractedCount: 0,
        reviewDecisionCount: 0,
        skippedExistingCount: 0,
        supersededCount: 0,
      },
      generation: 1,
      runId: "clinical_run_1",
      status: "completed" as const,
    };
    const recordOutcome = vi.fn<HostedRuntimeClinicalRecordsPort["recordOutcome"]>(
      async (_request, options) => await new Promise<never>((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) {
          reject(new Error("Expected a Clinical Records cancellation signal."));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    );
    const item: HostedSystemMailboxPendingItem = {
      attemptCount: 1,
      itemId: "mailbox_item_clinical_record_cancel",
      lastAttemptAt: FIXED_NOW,
      lastErrorCode: null,
      lastErrorMessage: null,
      mailboxDedupeKey: "clinical-record-cancel",
      mailboxLaneSeq: "1",
      nextAttemptAt: null,
      occurredAt: FIXED_NOW,
      postCheckpointRecord: {
        kind: "clinical-records.outcome-recorded" as const,
        request,
      },
      requestId: "clinical_record_cancel",
      routeAction: "run-clinical-records-sync" as const,
      status: "recording" as const,
      wake: {
        eventId: "clinical-records.sync-requested:cancel",
        generation: 1,
        kind: "clinical-records.sync-requested" as const,
        occurredAt: FIXED_NOW,
        runId: "clinical_run_1",
        userId: "member_123",
      },
    };
    const runtime = createRuntime({
      clinicalRecordsPort: {
        searchDirectory: vi.fn(),
        async fetchPage() {
          throw new Error("fetchPage should not be called");
        },
        async readRun() {
          throw new Error("readRun should not be called");
        },
        recordOutcome,
      },
    });

    try {
      await restoreHostedSystemMailboxCheckpointRollbackState({
        state: { pending: [item] },
        vaultRoot: workspace.vaultRoot,
      });
      const recording = recordHostedSystemMailboxItemAfterCheckpoint({
        item,
        runtime,
        signal: controller.signal,
        vaultRoot: workspace.vaultRoot,
      });
      await vi.waitFor(() => expect(recordOutcome).toHaveBeenCalledOnce());
      controller.abort(new DOMException("Foreground work arrived.", "AbortError"));

      await expect(recording).resolves.toEqual(expect.objectContaining({
        failed: 1,
        recorded: 0,
      }));
      expect(recordOutcome).toHaveBeenCalledWith(
        request,
        { signal: controller.signal },
      );
      await expect(readHostedSystemMailboxCheckpointRollbackState({
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        pending: [expect.objectContaining({
          itemId: item.itemId,
          status: "recording",
        })],
      });
    } finally {
      await workspace.cleanup();
    }
  });

  it("records batched device-sync dirty processed revisions after the checkpoint boundary", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const ackDirtyStateProcessed = vi.fn()
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_batch_1",
        dirtyRevision: "21",
        nextWakeAt: "2026-04-05T00:03:00.000Z",
        processedRevision: "21",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      })
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_batch_2",
        dirtyRevision: "22",
        nextWakeAt: null,
        processedRevision: "22",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      });
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:dirty-ack-batch",
      memberId: "member_123",
      notification: {
        instructions: "Process the dirty ack batch.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "device-sync",
      postCheckpointRecord: {
        kind: "device-sync.dirty-processed-batch",
        nextWakeAt: "2026-04-05T00:07:00.000Z",
        records: [
          {
            connectionId: "dsc_dirty_batch_1",
            nextWakeAt: "2026-04-05T00:07:00.000Z",
            processedDirtyPayloadIds: ["dsp_payload_21"],
            processedRevision: "21",
          },
          {
            connectionId: "dsc_dirty_batch_2",
            nextWakeAt: null,
            processedDirtyPayloadIds: ["dsp_payload_22", "dsp_payload_23"],
            processedRevision: "22",
          },
        ],
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          id: "mailbox_item_system_dirty_ack_batch",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const runtime = createRuntime({
        deviceSyncPort: {
          ...createDeviceSyncPortStub(),
          ackDirtyStateProcessed,
        },
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(ackDirtyStateProcessed).not.toHaveBeenCalled();
      assert.equal(prepared?.item.postCheckpointRecord?.kind, "device-sync.dirty-processed-batch");

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 2,
      });
      expect(ackDirtyStateProcessed).toHaveBeenNthCalledWith(1, {
        connectionId: "dsc_dirty_batch_1",
        processedDirtyPayloadIds: ["dsp_payload_21"],
        processedRevision: "21",
        stagedDirtyAcks: [
          {
            connectionId: "dsc_dirty_batch_2",
            processedDirtyPayloadIds: ["dsp_payload_22", "dsp_payload_23"],
            processedRevision: "22",
          },
        ],
      });
      expect(ackDirtyStateProcessed).toHaveBeenNthCalledWith(2, {
        connectionId: "dsc_dirty_batch_2",
        processedDirtyPayloadIds: ["dsp_payload_22", "dsp_payload_23"],
        processedRevision: "22",
      });
    } finally {
      await workspace.cleanup();
    }
  });

  it("preserves a batched dirty ack wake when an earlier ack remains dirty", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const ackDirtyStateProcessed = vi.fn()
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_batch_still_dirty_1",
        dirtyRevision: "41",
        nextWakeAt: "2026-04-05T00:03:00.000Z",
        processedRevision: "41",
        recorded: true,
        stillDirty: true,
        userId: "member_123",
      })
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_batch_still_dirty_2",
        dirtyRevision: "42",
        nextWakeAt: null,
        processedRevision: "42",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      });
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:dirty-ack-batch-still-dirty",
      memberId: "member_123",
      notification: {
        instructions: "Process the still-dirty ack batch.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "device-sync",
      postCheckpointRecord: {
        kind: "device-sync.dirty-processed-batch",
        records: [
          {
            connectionId: "dsc_dirty_batch_still_dirty_1",
            processedDirtyPayloadIds: ["dsp_payload_41"],
            processedRevision: "41",
          },
          {
            connectionId: "dsc_dirty_batch_still_dirty_2",
            processedDirtyPayloadIds: ["dsp_payload_42"],
            processedRevision: "42",
          },
        ],
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          id: "mailbox_item_system_dirty_ack_batch_still_dirty",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const runtime = createRuntime({
        deviceSyncPort: {
          ...createDeviceSyncPortStub(),
          ackDirtyStateProcessed,
        },
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: "2026-04-05T00:03:00.000Z",
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: "2026-04-05T00:03:00.000Z",
        nextWakeReason: "device-sync.reconcile",
        recorded: 2,
      });
    } finally {
      await workspace.cleanup();
    }
  });

  it("retries a partially recorded device-sync dirty ack batch idempotently", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const ackDirtyStateProcessed = vi.fn()
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_retry_1",
        dirtyRevision: "31",
        nextWakeAt: "2026-04-05T00:03:00.000Z",
        processedRevision: "31",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      })
      .mockRejectedValueOnce(new Error("temporary ack failure"))
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_retry_1",
        dirtyRevision: "31",
        nextWakeAt: "2026-04-05T00:03:00.000Z",
        processedRevision: "31",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      })
      .mockResolvedValueOnce({
        connectionId: "dsc_dirty_retry_2",
        dirtyRevision: "32",
        nextWakeAt: null,
        processedRevision: "32",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      });
    const wake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:dirty-ack-batch-retry",
      memberId: "member_123",
      notification: {
        instructions: "Process the dirty ack batch retry.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: FIXED_NOW,
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "device-sync",
      postCheckpointRecord: {
        kind: "device-sync.dirty-processed-batch",
        records: [
          {
            connectionId: "dsc_dirty_retry_1",
            processedDirtyPayloadIds: ["dsp_payload_31"],
            processedRevision: "31",
          },
          {
            connectionId: "dsc_dirty_retry_2",
            processedDirtyPayloadIds: ["dsp_payload_32"],
            processedRevision: "32",
          },
        ],
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          id: "mailbox_item_system_dirty_ack_batch_retry",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const runtime = createRuntime({
        deviceSyncPort: {
          ...createDeviceSyncPortStub(),
          ackDirtyStateProcessed,
        },
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      const failedRecord = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      });
      expect(failedRecord).toMatchObject({
        failed: 1,
        recorded: 0,
      });
      expect(ackDirtyStateProcessed).toHaveBeenCalledTimes(2);

      const retryPrepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => failedRecord.nextWakeAt ?? FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retryPrepared?.status, "recording");

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: retryPrepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 2,
      });
      expect(ackDirtyStateProcessed).toHaveBeenCalledTimes(4);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
    } finally {
      await workspace.cleanup();
    }
  });

  it("imports runtime control requests as durable no-op system work", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:manual",
      kind: "runtime.manual-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });

    try {
      assert.deepEqual(
        await enqueueHostedSystemMailboxItem({
          item: createResolvedRuntimeControlItem(),
          vaultRoot: workspace.vaultRoot,
          wake,
        }),
        {
          reasonCode: "system_mailbox.queued",
          status: "imported",
        },
      );

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceMailboxItemId: "mailbox_item_system_runtime_control",
          wake: expect.objectContaining({
            kind: "runtime.manual-requested",
          }),
        }),
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("retries vault-share maintenance after projection fails and advances only after success", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:vault-share-projection",
      kind: "runtime.maintenance-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const deliver = vi.fn()
      .mockRejectedValueOnce(new Error("synthetic projection failure"))
      .mockResolvedValueOnce({ status: "delivered" });
    const runtime = createRuntime({
      vaultSharePort: {
        deliver,
        async listActiveProjectionScopes() {
          return {
            generationTokensByProjectionScopeKey: {
              "sleep-times.v0": "a".repeat(43),
            },
            projectionKinds: ["sleep-times.v0" as const],
            projectionScopes: [hostedVaultShareProjectionKindToScope("sleep-times.v0")],
            projectionMode: HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
          };
        },
      },
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "runtime-control",
      postCheckpointRecord: { kind: "vault-share.projection" },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: "runtime-control:vault-share-projection",
          id: "mailbox_item_vault_share_projection",
          kind: "runtime.maintenance-requested",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");
      assert.equal(prepared.item.postCheckpointRecord?.kind, "vault-share.projection");
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "1",
        state: await readHostedSystemMailboxState(workspace.vaultRoot),
      })).toBe("0");

      const failed = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultShareProjectionResult: { outcome: "error" },
        vaultRoot: workspace.vaultRoot,
      });
      expect(failed).toEqual(expect.objectContaining({
        failed: 1,
        recorded: 0,
      }));
      const failedState = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(failedState.pending).toEqual([
        expect.objectContaining({
          itemId: "mailbox_item_vault_share_projection",
          status: "recording",
        }),
      ]);
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "1",
        state: failedState,
      })).toBe("0");

      const retry = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => failed.nextWakeAt ?? FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retry?.status, "recording");
      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: retry.item,
        runtime,
        vaultShareProjectionResult: { outcome: "delivered" },
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 1,
      });
      expect(deliver).not.toHaveBeenCalled();
      expect(await readHostedSystemMailboxState(workspace.vaultRoot)).toEqual({ pending: [] });
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "1",
        state: await readHostedSystemMailboxState(workspace.vaultRoot),
      })).toBe("1");
    } finally {
      await workspace.cleanup();
    }
  });

  it("lets later runtime controls proceed while approved vault-share work is deferred", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const projectionWake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:group-share-projection:generation_1",
      kind: "runtime.maintenance-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const manualWake = buildHostedExecutionRuntimeControlWake({
      kind: "runtime.manual-requested",
      eventId: "runtime-control:manual:disconnect",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const deliver = vi.fn();
    const runtime = createRuntime({
      vaultSharePort: {
        deliver,
        async listActiveProjectionScopes() {
          return {
            hasDeferredProjectionWork: true,
            projectionKinds: [],
            projectionScopes: [],
            projectionMode: HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
          };
        },
      },
    });
    mocks.executeHostedMailboxEvent
      .mockResolvedValueOnce({
        ...createAssistantNotificationMailboxMetrics(),
        mailboxLane: "runtime-control",
        postCheckpointRecord: { kind: "vault-share.projection" },
      })
      .mockResolvedValueOnce({
        ...createAssistantNotificationMailboxMetrics(),
        mailboxLane: "runtime-control",
      });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: projectionWake.eventId,
          id: "mailbox_item_vault_share_projection",
          kind: "runtime.maintenance-requested",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: projectionWake,
      });
      const projection = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(projection?.status, "processed");

      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({ id: "mailbox_item_system_manual", kind: "runtime.manual-requested", laneSeq: "2" }),
        vaultRoot: workspace.vaultRoot,
        wake: manualWake,
      });
      const failed = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: projection.item,
        runtime,
        vaultShareProjectionResult: { outcome: "deferred" },
        vaultRoot: workspace.vaultRoot,
      });
      expect(failed).toMatchObject({
        failed: 1,
        nextWakeAt: expect.any(String),
        recorded: 0,
      });
      expect(failed.nextWakeAt).not.toBeNull();
      expect(Date.parse(failed.nextWakeAt ?? "")).toBeLessThanOrEqual(Date.now());

      const manual = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => new Date().toISOString(),
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      expect(manual).toEqual(expect.objectContaining({
        itemId: "mailbox_item_system_manual",
        status: "processed",
      }));
      const deferredState = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(deferredState.pending).toEqual([
        expect.objectContaining({
          itemId: "mailbox_item_vault_share_projection",
          lastErrorCode: "HOSTED_VAULT_SHARE_PROJECTION_DEFERRED",
          nextAttemptAt: expect.any(String),
          status: "recording",
        }),
      ]);
      const deferredRetryAt = deferredState.pending[0]?.nextAttemptAt;
      expect(Date.parse(deferredRetryAt ?? "") - Date.now())
        .toBeGreaterThan(4 * 60_000);
      expect(deliver).not.toHaveBeenCalled();
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "2",
        state: await readHostedSystemMailboxState(workspace.vaultRoot),
      })).toBe("0");
    } finally {
      await workspace.cleanup();
    }
  });

  it("retries inactive-grantor projection without input and terminates after restored access sees revocation", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:group-share-projection:generation_inactive",
      kind: "runtime.maintenance-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    let grantorAccessRestored = false;
    const listActiveProjectionScopes = vi.fn(
      async (): Promise<HostedVaultShareActiveProjectionKindsResponse> => ({
        hasDeferredProjectionWork: !grantorAccessRestored,
        projectionKinds: [],
        projectionScopes: [],
        projectionMode: HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
      }),
    );
    const runtime = createRuntime({
      vaultSharePort: {
        deliver: vi.fn(),
        listActiveProjectionScopes,
      },
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "runtime-control",
      postCheckpointRecord: { kind: "vault-share.projection" },
    });
    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: wake.eventId,
          id: "mailbox_item_vault_share_projection_inactive",
          kind: "runtime.maintenance-requested",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");
      const deferred = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultShareProjectionResult: { outcome: "deferred" },
        vaultRoot: workspace.vaultRoot,
      });
      const deferredState = await readHostedSystemMailboxState(workspace.vaultRoot);
      const retryAt = deferredState.pending[0]?.nextAttemptAt;
      expect(deferred).toMatchObject({ failed: 1, recorded: 0 });
      expect(retryAt).toEqual(expect.any(String));
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "1",
        state: deferredState,
      })).toBe("0");

      grantorAccessRestored = true;
      const retry = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => retryAt ?? FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retry?.status, "recording");
      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: retry.item,
        runtime,
        vaultShareProjectionResult: { outcome: "no-active-share" },
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 0,
      });
      expect(listActiveProjectionScopes).not.toHaveBeenCalled();
      expect(await readHostedSystemMailboxState(workspace.vaultRoot)).toEqual({ pending: [] });
      expect(resolveHostedSystemMailboxHandledThroughSeq({
        importedSeq: "1",
        state: await readHostedSystemMailboxState(workspace.vaultRoot),
      })).toBe("1");
    } finally {
      await workspace.cleanup();
    }
  });

  it("continues bounded vault-share pages promptly without completing the maintenance item", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:group-share-projection:generation_bounded",
      kind: "runtime.maintenance-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const deliver = vi.fn().mockResolvedValue({ status: "delivered" });
    const runtime = createRuntime({
      vaultSharePort: {
        deliver,
        async listActiveProjectionScopes() {
          const projectionScope = hostedVaultShareProjectionKindToScope("sleep-times.v0");
          return {
            generationTokensByProjectionScopeKey: {
              "sleep-times.v0": "a".repeat(43),
            },
            hasDeferredProjectionWork: true,
            projectionKinds: ["sleep-times.v0" as const],
            projectionScopes: [projectionScope],
            projectionMode: HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
          };
        },
      },
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      ...createAssistantNotificationMailboxMetrics(),
      mailboxLane: "runtime-control",
      postCheckpointRecord: { kind: "vault-share.projection" },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: wake.eventId,
          id: "mailbox_item_vault_share_projection_bounded",
          kind: "runtime.maintenance-requested",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");

      const recordedAfterMs = Date.now();
      const continued = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultShareProjectionResult: { outcome: "continued" },
        vaultRoot: workspace.vaultRoot,
      });
      expect(continued).toMatchObject({
        failed: 1,
        nextWakeAt: expect.any(String),
        recorded: 0,
      });
      expect(Date.parse(continued.nextWakeAt ?? "") - recordedAfterMs)
        .toBeLessThanOrEqual(5_000);
      expect(deliver).not.toHaveBeenCalled();
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
        expect.objectContaining({
          itemId: "mailbox_item_vault_share_projection_bounded",
          lastErrorCode: "HOSTED_VAULT_SHARE_PROJECTION_CONTINUE",
          status: "recording",
        }),
      ]);

      const foregroundWake = buildHostedExecutionRuntimeControlWake({
        kind: "runtime.manual-requested",
        eventId: "runtime-control:manual:bounded-page-foreground",
        occurredAt: FIXED_NOW,
        userId: "member_123",
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({ id: "mailbox_item_system_manual", kind: "runtime.manual-requested", laneSeq: "2" }),
        vaultRoot: workspace.vaultRoot,
        wake: foregroundWake,
      });
      const foreground = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => new Date(recordedAfterMs).toISOString(),
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      expect(foreground).toEqual(expect.objectContaining({
        itemId: "mailbox_item_system_manual",
        status: "processed",
      }));
    } finally {
      await workspace.cleanup();
    }
  });

  it("retains processed no-record work until its post-checkpoint owner finalizes it", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:retained-until-recorded",
      kind: "runtime.manual-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const runtime = createRuntime({});

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: wake.eventId,
          id: "mailbox_item_system_retained_until_recorded",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      assert.equal(prepared.item.postCheckpointRecord, null);
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
        expect.objectContaining({
          itemId: "mailbox_item_system_retained_until_recorded",
          postCheckpointRecord: null,
          status: "recording",
        }),
      ]);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 0,
      });
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("selects only a pending-effects reconciliation from the shared runtime-control lane", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const manualWake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:manual-before-pending-effects",
      kind: "runtime.manual-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const pendingEffectsWake = buildHostedExecutionPendingEffectsReconcileRequestedWake({
      effectId: "effect_approved_vault_export",
      eventId: "runtime-control:pending-effects",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem(),
        vaultRoot: workspace.vaultRoot,
        wake: manualWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: "runtime-control:pending-effects",
          id: "mailbox_item_system_pending_effects",
          kind: "runtime.pending-effects-reconcile-requested",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: pendingEffectsWake,
      });

      await expect(resolveHostedSystemMailboxNextWakeAt({
        allowedRouteActions: ["apply-runtime-control-request"],
        allowedWakeKinds: ["runtime.pending-effects-reconcile-requested"],
        now: () => FIXED_NOW,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toBe(FIXED_NOW);

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-runtime-control-request"],
        allowedWakeKinds: ["runtime.pending-effects-reconcile-requested"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      expect(prepared).toEqual(expect.objectContaining({
        itemId: "mailbox_item_system_pending_effects",
        status: "processed",
      }));
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceMailboxItemId: "mailbox_item_system_pending_effects",
          wake: expect.objectContaining({
            effectId: "effect_approved_vault_export",
            kind: "runtime.pending-effects-reconcile-requested",
          }),
        }),
      );
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
        expect.objectContaining({
          itemId: "mailbox_item_system_runtime_control",
          status: "pending",
          wake: expect.objectContaining({
            kind: "runtime.manual-requested",
          }),
        }),
      ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("restores prepared no-op control work after foreground preemption", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime-control:manual-preempted",
      kind: "runtime.manual-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem(),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([]);

      await retainHostedSystemMailboxItemAfterForegroundPreemption({
        item: prepared.item,
        vaultRoot: workspace.vaultRoot,
      });

      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([
          expect.objectContaining({
            itemId: prepared.item.itemId,
            nextAttemptAt: null,
            status: "pending",
          }),
        ]);
      await expect(prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      })).resolves.toMatchObject({
        itemId: prepared.item.itemId,
        status: "processed",
      });
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(2);
    } finally {
      await workspace.cleanup();
    }
  });

  it("forwards foreground-yield hooks to queued device-sync wakes", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const shouldYieldBackgroundMaintenance = vi.fn(() => false);
    const wake = buildHostedExecutionDeviceSyncWake({
      eventId: "device-sync.wake:yield",
      occurredAt: FIXED_NOW,
      reason: "webhook_hint",
      userId: "member_123",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem(),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        shouldYieldBackgroundMaintenance,
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          shouldYieldBackgroundMaintenance,
          sourceMailboxItemId: "mailbox_item_system_device_sync",
          wake: expect.objectContaining({
            kind: "device-sync.wake",
          }),
        }),
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("retains the exact device-sync wake across its local retry checkpoint", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const retryAt = "2026-04-27T00:00:15.000Z";
    const wake = buildHostedExecutionDeviceSyncWake({
      connectionId: "dsc_exact_retry",
      eventId: "device-sync.wake:exact-retry",
      expectedConnectedAt: FIXED_NOW,
      hint: {
        jobs: [{
          dedupeKey: "initial-history",
          kind: "resource",
          maxAttempts: 5,
          payload: {
            windowEnd: FIXED_NOW,
            windowStart: "2025-10-29T00:00:00.000Z",
          },
        }],
      },
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "connected",
      userId: "member_123",
    });
    const runtime = createRuntime({
      deviceSyncPort: createDeviceSyncPortStub(),
    });
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      ...wake,
      hint: {
        jobs: [{
          availableAt: retryAt,
          dedupeKey: "initial-history",
          kind: "resource",
          maxAttempts: 4,
          payload: {
            windowEnd: FIXED_NOW,
            windowStart: "2025-10-29T00:00:00.000Z",
          },
        }],
      },
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      bootstrapResult: null,
      conversationMetrics: null,
      mailboxLane: "device-sync",
      nextWakeAt: retryAt,
      postCheckpointRecord: {
        kind: "device-sync.dirty-processed-batch",
        records: [],
        retainMailboxItemUntil: retryAt,
        retainedWake,
      },
      redactedLogEntries: [],
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          dedupeKey: wake.eventId,
          id: "mailbox_item_system_device_sync_exact_retry",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeLogContext: {
          attemptId: "attempt_device_sync_mailbox",
          leaseGeneration: "13",
          workspaceVersion: "14",
        },
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeLogContext: {
            attemptId: "attempt_device_sync_mailbox",
            leaseGeneration: "13",
            workspaceVersion: "14",
          },
        }),
      );

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: retryAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: retryAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 0,
      });

      const retainedState = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(retainedState.pending).toEqual([
        expect.objectContaining({
          attemptCount: 1,
          deviceSyncContinuationOwner: true,
          itemId: "mailbox_item_system_device_sync_exact_retry",
          nextAttemptAt: retryAt,
          postCheckpointRecord: null,
          status: "pending",
          wake: retainedWake,
        }),
      ]);

      const blockingWake = buildHostedExecutionDeviceSyncWake({
        connectionId: "dsc_exact_retry_blocker",
        eventId: "device-sync.wake:exact-retry-blocker",
        expectedConnectedAt: FIXED_NOW,
        occurredAt: FIXED_NOW,
        provider: "oura",
        reason: "reconcile_due",
        userId: "member_123",
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          dedupeKey: blockingWake.eventId,
          id: "mailbox_item_system_device_sync_exact_retry_blocker",
          laneSeq: "9",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: blockingWake,
      });
      expect(resolveHostedSystemMailboxProgress({
        importedSeq: "9",
        now: retryAt,
        state: await readHostedSystemMailboxState(workspace.vaultRoot),
      })).toEqual({
        deviceSyncContinuationSeqs: ["1"],
        firstPendingClassifierFailures: ["continuation_owner_missing"],
        firstPendingSeq: "9",
        handledThroughSeq: "8",
      });

      const retryPrepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => retryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retryPrepared?.status, "processed");
      assert.equal(retryPrepared.item.attemptCount, 2);
      assert.equal(retryPrepared.item.deviceSyncContinuationOwner, true);
      assert.deepEqual(retryPrepared.item.wake, retainedWake);
      expect(resolveHostedSystemMailboxProgress({
        importedSeq: "9",
        now: retryAt,
        state: await readHostedSystemMailboxState(workspace.vaultRoot),
      })).toEqual({
        deviceSyncContinuationSeqs: ["1"],
        firstPendingClassifierFailures: ["continuation_owner_missing"],
        firstPendingSeq: "9",
        handledThroughSeq: "8",
      });

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: retryPrepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: expect.any(String),
        nextWakeReason: "device-sync.reconcile",
        recorded: 0,
      });
      const completedState = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(completedState.pending.map((item) => item.itemId)).toEqual([
        "mailbox_item_system_device_sync_exact_retry_blocker",
      ]);
      expect(resolveHostedSystemMailboxProgress({
        importedSeq: "9",
        now: retryAt,
        state: completedState,
      })).toEqual({
        deviceSyncContinuationSeqs: [],
        firstPendingClassifierFailures: ["continuation_owner_missing"],
        firstPendingSeq: "9",
        handledThroughSeq: "8",
      });
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    { boundary: "stale", maintenanceRetryAt: null },
    { boundary: "stale", maintenanceRetryAt: "2026-04-27T00:00:30.000Z" },
    ...["webhook", "manual", "equal-cadence", "future-cadence", "new-epoch", "other-connection", "unknown-hint", "webhook-barrier"].map((boundary) => ({ boundary, maintenanceRetryAt: null })),
  ])("publishes device cadence and retires only covered schedules ($boundary, maintenance: $maintenanceRetryAt)", async ({ boundary, maintenanceRetryAt }) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = "dsc_completion_same_admission";
    const connectedAt = "2026-04-01T00:00:00.000Z";
    const updatedAt = "2026-04-26T00:00:00.000Z";
    const retryAt = "2026-04-27T00:00:30.000Z";
    const nextReconcileAt = "2026-04-27T06:00:00.000Z";
    const wake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:completion-same-admission",
      expectedConnectedAt: connectedAt,
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      ...wake,
      hint: {
        jobs: [],
        nextReconcileAt,
        reason: "retained_completion_fence",
      },
    });
    const fetchSnapshot = vi.fn(async () => createDeviceSyncCompletionSnapshot({
      connectedAt,
      connectionId,
      nextReconcileAt: FIXED_NOW,
      updatedAt,
    }));
    const applyUpdates = vi.fn(async () => ({
      appliedAt: FIXED_NOW,
      updates: [{
        connection: null,
        connectionId,
        status: "updated" as const,
        tokenUpdate: "unchanged" as const,
        writeUpdate: "applied" as const,
      }],
      userId: "member_123",
    }));
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        applyUpdates,
        fetchSnapshot,
      },
    });
    mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
      bootstrapResult: null,
      conversationMetrics: null,
      mailboxLane: "device-sync",
      nextWakeAt: retryAt,
      postCheckpointRecord: {
        kind: "device-sync.dirty-processed-batch",
        records: [],
        retainMailboxItemUntil: retryAt,
        retainedWake,
      },
      redactedLogEntries: [],
    });

    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(FIXED_NOW);
      if (maintenanceRetryAt) {
        await setHostedDeviceSyncMaintenanceMailboxWakeAt({
          nextWakeAt: maintenanceRetryAt,
          now: () => FIXED_NOW,
          userId: "member_123",
          vaultRoot: workspace.vaultRoot,
        });
      }
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          dedupeKey: wake.eventId,
          id: "mailbox_item_system_device_sync_completion_same_admission",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");

      // A sweep can enqueue the old cadence while this pass is checkpointing.
      const staleSchedule = buildHostedExecutionDeviceSyncWake({
        ...wake,
        connectionId: boundary === "other-connection" ? "dsc_other_connection" : connectionId,
        eventId: "device-sync.wake:completed-cadence-duplicate",
        expectedConnectedAt: boundary === "new-epoch" ? FIXED_NOW : connectedAt,
        reason: boundary === "webhook" ? "webhook_hint" : "reconcile_due",
        hint: {
          nextReconcileAt: boundary === "equal-cadence" ? nextReconcileAt
            : boundary === "future-cadence" ? "2026-04-27T07:00:00.000Z" : FIXED_NOW,
          ...(boundary === "manual" ? { reason: "manual_reconcile" } : {}),
          ...(boundary === "unknown-hint" ? { reason: "future_work_kind" } : {}),
        },
      });
      if (boundary === "webhook-barrier") {
        const webhook = buildHostedExecutionDeviceSyncWake({
          ...wake, eventId: "device-sync.wake:new-dirty-work", reason: "webhook_hint",
        });
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({
            dedupeKey: webhook.eventId, id: "mailbox_item_new_dirty_work", laneSeq: "2",
          }),
          vaultRoot: workspace.vaultRoot,
          wake: webhook,
        });
      }
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          dedupeKey: staleSchedule.eventId,
          id: "mailbox_item_completed_cadence_duplicate",
          laneSeq: "3",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: staleSchedule,
      });

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        deviceSyncCompletionAcceptedInCurrentAdmission: true,
        item: prepared.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: undefined,
        failed: 0,
        nextWakeAt: boundary === "stale" ? maintenanceRetryAt : expect.any(String),
        ...(maintenanceRetryAt || boundary !== "stale" ? { nextWakeReason: "device-sync.reconcile" } : {}),
        recorded: 0,
      });
      expect(fetchSnapshot).toHaveBeenCalledWith({
        connectionId,
        includeCredentialMaterial: false,
        limit: 1,
      });
      expect(applyUpdates).toHaveBeenCalledWith({
        occurredAt: FIXED_NOW,
        updates: [{
          connectionId,
          localState: { nextReconcileAt },
          observedConnectedAt: connectedAt,
          observedUpdatedAt: updatedAt,
        }],
      });
      const completedState = await readHostedSystemMailboxState(workspace.vaultRoot);
      const remaining = completedState.pending;
      if (boundary === "stale" && !maintenanceRetryAt) {
        expect(resolveHostedSystemMailboxHandledThroughSeq({
          importedSeq: "3", now: FIXED_NOW, state: completedState,
        })).toBe("3");
      }
      expect(remaining.filter((item) => item.itemId === "mailbox_item_completed_cadence_duplicate"))
        .toHaveLength(boundary === "stale" ? 0 : 1);
      expect(remaining.filter((item) => item.itemId === "mailbox_item_new_dirty_work"))
        .toHaveLength(boundary === "webhook-barrier" ? 1 : 0);
      expect(remaining.some((item) => item.itemId === "mailbox_item_system_device_sync_completion_same_admission")).toBe(false);
      if (maintenanceRetryAt) expect(remaining.map((item) => item.nextAttemptAt)).toEqual([maintenanceRetryAt]);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await workspace.cleanup();
    }
  });

  it("retains a restored device-sync completion for the full reconciliation path", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = "dsc_completion_checkpoint_replay";
    const connectedAt = "2026-04-01T00:00:00.000Z";
    const retryAt = "2026-04-27T00:00:30.000Z";
    const nextReconcileAt = "2026-04-27T06:00:00.000Z";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:completion-checkpoint-replay",
      expectedConnectedAt: connectedAt,
      hint: {
        jobs: [],
        nextReconcileAt,
        reason: "retained_completion_fence",
      },
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const applyUpdates = vi.fn();
    const fetchSnapshot = vi.fn();
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        applyUpdates,
        fetchSnapshot,
      },
    });
    const item = createDeviceSyncCompletionRecordingItem({
      itemId: "mailbox_item_system_device_sync_completion_checkpoint_replay",
      retainedWake,
      retryAt,
    });

    try {
      await restoreHostedSystemMailboxCheckpointRollbackState({
        state: { pending: [item] },
        vaultRoot: workspace.vaultRoot,
      });
      const restoredItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(restoredItem);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: restoredItem,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: retryAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: retryAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 0,
      });
      expect(fetchSnapshot).not.toHaveBeenCalled();
      expect(applyUpdates).not.toHaveBeenCalled();
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
        expect.objectContaining({
          itemId: item.itemId,
          nextAttemptAt: retryAt,
          postCheckpointRecord: null,
          status: "pending",
          wake: retainedWake,
        }),
      ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("retains a freshly accepted device-sync completion when its cadence version fence moves", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = "dsc_completion_version_retry";
    const connectedAt = "2026-04-01T00:00:00.000Z";
    const updatedAt = "2026-04-26T00:00:00.000Z";
    const retryAt = "2026-04-27T00:00:30.000Z";
    const nextReconcileAt = "2026-04-27T06:00:00.000Z";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:completion-version-retry",
      expectedConnectedAt: connectedAt,
      hint: {
        jobs: [],
        nextReconcileAt,
        reason: "retained_completion_fence",
      },
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const fetchSnapshot = vi.fn()
      .mockResolvedValueOnce(createDeviceSyncCompletionSnapshot({
        connectedAt,
        connectionId,
        nextReconcileAt: FIXED_NOW,
        updatedAt,
      }))
      .mockResolvedValueOnce(createDeviceSyncCompletionSnapshot({
        connectedAt,
        connectionId,
        nextReconcileAt,
        updatedAt: "2026-04-26T00:01:00.000Z",
      }));
    const applyUpdates = vi.fn(async () => ({
      appliedAt: FIXED_NOW,
      updates: [{
        connection: null,
        connectionId,
        status: "updated" as const,
        tokenUpdate: "unchanged" as const,
        writeUpdate: "skipped_version_mismatch" as const,
      }],
      userId: "member_123",
    }));
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        applyUpdates,
        fetchSnapshot,
      },
    });
    const item = createDeviceSyncCompletionRecordingItem({
      itemId: "mailbox_item_system_device_sync_completion_version_retry",
      retainedWake,
      retryAt,
    });

    try {
      await restoreHostedSystemMailboxCheckpointRollbackState({
        state: { pending: [item] },
        vaultRoot: workspace.vaultRoot,
      });
      const restoredItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(restoredItem);

      const failed = await recordHostedSystemMailboxItemAfterCheckpoint({
        deviceSyncCompletionAcceptedInCurrentAdmission: true,
        item: restoredItem,
        runtime,
        vaultRoot: workspace.vaultRoot,
      });
      expect(failed).toMatchObject({ failed: 1, recorded: 0 });
      const retryItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(retryItem);
      expect(retryItem).toMatchObject({
        itemId: item.itemId,
        postCheckpointRecord: item.postCheckpointRecord,
        status: "recording",
      });

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        deviceSyncCompletionAcceptedInCurrentAdmission: true,
        item: retryItem,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: undefined,
        failed: 0,
        nextWakeAt: null,
        recorded: 0,
      });
      expect(fetchSnapshot).toHaveBeenCalledTimes(2);
      expect(applyUpdates).toHaveBeenCalledTimes(1);
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each(["fresh", "yielded", "restored"])("publishes only checkpointed cadence and retains future jobs: %s", async (admission) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const retryAt = "2026-04-27T00:05:00.000Z";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId: "dsc_completion_with_retry",
      eventId: "device-sync.wake:completion-with-retry",
      expectedConnectedAt: "2026-04-01T00:00:00.000Z",
      hint: {
        jobs: [{
          availableAt: retryAt,
          dedupeKey: "completion-origin-retry",
          kind: "reconcile",
          maxAttempts: 2,
          priority: 25,
        }],
        nextReconcileAt: "2026-04-27T06:00:00.000Z",
        reason: "retained_completion_fence",
      },
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const fetchSnapshot = vi.fn(async () => createDeviceSyncCompletionSnapshot({
      connectionId: "dsc_completion_with_retry", connectedAt: "2026-04-01T00:00:00.000Z",
      nextReconcileAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }));
    const applyUpdates = vi.fn(async () => ({
      appliedAt: FIXED_NOW, userId: "member_123", updates: [{
        connection: null, connectionId: "dsc_completion_with_retry", status: "updated" as const,
        tokenUpdate: "unchanged" as const, writeUpdate: "applied" as const,
      }],
    }));
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        applyUpdates,
        fetchSnapshot,
      },
    });
    const item = createDeviceSyncCompletionRecordingItem({
      itemId: "mailbox_item_system_device_sync_completion_with_retry",
      retainedWake,
      retryAt,
    });

    try {
      await restoreHostedSystemMailboxCheckpointRollbackState({
        state: { pending: [item] },
        vaultRoot: workspace.vaultRoot,
      });
      const restoredItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(restoredItem);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        ...resolveHostedDeviceSyncCompletionRecordInput({
          item: restoredItem,
          preparation: admission === "restored" ? null : {
            status: "processed", item: restoredItem, itemId: restoredItem.itemId,
            metrics: { bootstrapResult: null, conversationMetrics: null, mailboxLane: "device-sync",
              nextWakeAt: retryAt, redactedLogEntries: [],
              ...(admission === "yielded" ? { backgroundMaintenanceYielded: true } : {}) },
          },
        }),
        item: restoredItem,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: retryAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: retryAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 0,
      });
      expect(fetchSnapshot).toHaveBeenCalledTimes(admission === "fresh" ? 1 : 0);
      expect(applyUpdates).toHaveBeenCalledTimes(admission === "fresh" ? 1 : 0);
      if (admission === "fresh") {
        expect(applyUpdates).toHaveBeenCalledWith(expect.objectContaining({ updates: [expect.objectContaining({
          localState: { nextReconcileAt: "2026-04-27T06:00:00.000Z" },
        })] }));
      }
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
        expect.objectContaining({
          itemId: item.itemId,
          nextAttemptAt: retryAt,
          postCheckpointRecord: null,
          status: "pending",
          wake: retainedWake,
        }),
      ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    {
      expectedConnectedAt: undefined,
      label: "a missing connection epoch",
      snapshotStatus: "active" as const,
      suffix: "missing_epoch",
    },
    {
      expectedConnectedAt: "2026-03-01T00:00:00.000Z",
      label: "a replaced connection epoch",
      snapshotStatus: "active" as const,
      suffix: "replaced_epoch",
    },
    {
      expectedConnectedAt: "2026-04-01T00:00:00.000Z",
      label: "a disconnected connection",
      snapshotStatus: "disconnected" as const,
      suffix: "disconnected_connection",
    },
    {
      expectedConnectedAt: "2026-04-01T00:00:00.000Z",
      label: "a connection requiring reauthorization",
      snapshotStatus: "reauthorization_required" as const,
      suffix: "reauthorization_required",
    },
  ])("drains completion for $label without publishing cadence", async (scenario) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = `dsc_completion_${scenario.suffix}`;
    const retryAt = "2026-04-27T00:00:30.000Z";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: `device-sync.wake:completion-${scenario.suffix}`,
      ...(scenario.expectedConnectedAt
        ? { expectedConnectedAt: scenario.expectedConnectedAt }
        : {}),
      hint: {
        jobs: [],
        nextReconcileAt: "2026-04-27T06:00:00.000Z",
        reason: "retained_completion_fence",
      },
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const applyUpdates = vi.fn(async () => {
      throw new Error("An authorityless completion must not write cadence.");
    });
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        applyUpdates,
        async fetchSnapshot() {
          return createDeviceSyncCompletionSnapshot({
            connectedAt: "2026-04-01T00:00:00.000Z",
            connectionId,
            nextReconcileAt: FIXED_NOW,
            status: scenario.snapshotStatus,
            updatedAt: "2026-04-26T00:00:00.000Z",
          });
        },
      },
    });
    const item = createDeviceSyncCompletionRecordingItem({
      itemId: `mailbox_item_system_device_sync_completion_${scenario.suffix}`,
      retainedWake,
      retryAt,
    });

    try {
      await restoreHostedSystemMailboxCheckpointRollbackState({
        state: { pending: [item] },
        vaultRoot: workspace.vaultRoot,
      });
      const restoredItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(restoredItem);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        deviceSyncCompletionAcceptedInCurrentAdmission: true,
        item: restoredItem,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        failed: 0,
        nextWakeAt: null,
        recorded: 0,
      });
      expect(applyUpdates).not.toHaveBeenCalled();
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps recovered connection-job identity through failed admission and cold restore", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-connection-retry-");
    const retryAt = "2026-04-28T00:00:00.000Z";
    const legacyKey = `hosted-device-sync:${"a".repeat(64)}`;
    const retainedJob = { kind: "reconcile" as const, dedupeKey: legacyKey,
      availableAt: retryAt, maxAttempts: 2,
      payload: { windowStart: "2026-04-20T00:00:00.000Z", windowEnd: "2026-04-27T00:00:00.000Z" } };
    const ownerWake = buildHostedExecutionDeviceSyncWake({
      connectionId: "synthetic_connection", eventId: "device-sync.wake:synthetic-owner",
      expectedConnectedAt: FIXED_NOW, occurredAt: FIXED_NOW,
      provider: "junction", reason: "reconcile_due", userId: "member_123",
      hint: { jobs: [retainedJob] },
    });
    const connectedWake = { ...ownerWake, eventId: "device-sync.wake:synthetic-reconnected",
      reason: "connected" as const, hint: { scopes: ["sleep"], jobs: [{
        kind: "reconcile" as const, dedupeKey: legacyKey, payload: retainedJob.payload,
      }] } };
    try {
      for (const [index, wake] of [ownerWake, connectedWake].entries()) {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({ id: `synthetic_connection_item_${index}`,
            dedupeKey: wake.eventId, laneSeq: String(index + 1) }),
          vaultRoot: workspace.vaultRoot, wake,
        });
      }
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item, index) => index === 0 ? {
          ...item, deviceSyncContinuationOwner: true, attemptCount: 1,
          lastAttemptAt: FIXED_NOW, nextAttemptAt: retryAt,
        } : item),
      }));
      await writeHostedMailboxImportState({
        state: { ...createEmptyHostedMailboxImportState(), watermarks: { conversation: "0", system: "2" } },
        vaultRoot: workspace.vaultRoot,
      });
      mocks.executeHostedMailboxEvent.mockRejectedValue(new Error("Synthetic interruption after the durable claim"));
      const runtime = createRuntime({});
      await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"], now: () => FIXED_NOW,
        runtime, runtimeEnv: {}, retainProcessedItemUntilRecorded: true, vaultRoot: workspace.vaultRoot,
      });
      const checkpoint = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(checkpoint.pending).toHaveLength(1);
      const retained = checkpoint.pending[0];
      assert.ok(retained?.wake.kind === "device-sync.wake");
      const jobs = retained.wake.hint?.jobs;
      expect(jobs).toHaveLength(2);
      expect(jobs?.[0]).toEqual(retainedJob);
      expect(jobs?.[1]?.dedupeKey).not.toBe(legacyKey);
      expect(jobs?.[1]?.availableAt).toBe(FIXED_NOW);
      await restoreHostedSystemMailboxCheckpointRollbackState({ state: checkpoint, vaultRoot: workspace.vaultRoot });
      assert.ok(retained.nextAttemptAt);
      await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"], now: () => retained.nextAttemptAt!,
        runtime, runtimeEnv: {}, retainProcessedItemUntilRecorded: true, vaultRoot: workspace.vaultRoot,
      });
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(2);
      expect(mocks.executeHostedMailboxEvent.mock.calls[0]?.[0].wake).toEqual(retained.wake);
      expect(mocks.executeHostedMailboxEvent.mock.calls[1]?.[0].wake).toEqual(retained.wake);
      expect(resolveHostedSystemMailboxProgress({ importedSeq: "2", state: checkpoint }))
        .toMatchObject({ handledThroughSeq: "2", deviceSyncContinuationSeqs: ["1"], firstPendingSeq: null });
    } finally {
      await workspace.cleanup();
    }
  });

  it("uses a fresh webhook to admit the older exact local device retry", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const retryAt = "2026-04-28T00:00:00.000Z";
    const connectionId = "dsc_webhook_admits_retained_retry";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:retained-local-retry",
      hint: {
        jobs: [{
          availableAt: retryAt,
          dedupeKey: "retained-historical-job",
          kind: "resource",
          maxAttempts: 1,
          payload: {},
          priority: 30,
        }],
      },
      occurredAt: FIXED_NOW,
      provider: "junction",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const webhookWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:fresh-webhook",
      occurredAt: "2026-04-27T00:00:01.000Z",
      provider: "junction",
      reason: "webhook_hint",
      userId: "member_123",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_retained_local_retry",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: retainedWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_fresh_webhook",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: webhookWake,
      });
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item) =>
          item.itemId === "mailbox_item_retained_local_retry"
            ? {
                ...item,
                attemptCount: 1,
                lastAttemptAt: FIXED_NOW,
                nextAttemptAt: retryAt,
              }
            : item
        ),
      }));

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      assert.equal(prepared.itemId, "mailbox_item_retained_local_retry");
      assert.equal(prepared.item.nextAttemptAt, null);
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          wake: retainedWake,
        }),
      );
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([
          expect.objectContaining({
            itemId: "mailbox_item_fresh_webhook",
            wake: webhookWake,
          }),
        ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each(["default", "model-free", "route", "wake", "prefix", "unimported", "unvalidated", "recording-owner", "future-maintenance", "device-barrier"])(
    "keeps retained-owner maintenance ordering within %s authority", async (boundary) => {
      const workspace = await createHostedRuntimeWorkspace("murph-retained-maintenance-order-");
      const ownerId = "synthetic_due_owner";
      const maintenanceId = "synthetic_independent_maintenance";
      const ownerWake = buildHostedExecutionDeviceSyncWake({
        connectionId: "synthetic_due_connection", eventId: "device-sync.wake:due-owner",
        expectedConnectedAt: FIXED_NOW, occurredAt: FIXED_NOW,
        provider: "junction", reason: "reconcile_due", userId: "member_123",
        hint: { jobs: [{ kind: "resource", dedupeKey: "synthetic_due_job", availableAt: FIXED_NOW }] },
      });
      try {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({ id: ownerId, dedupeKey: ownerWake.eventId, laneSeq: "1" }),
          vaultRoot: workspace.vaultRoot, wake: ownerWake,
        });
        await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
          pending: state.pending.map((item) => ({ ...item,
            ...(boundary === "unvalidated" ? {} : { deviceSyncContinuationOwner: true as const }),
            attemptCount: 1, lastAttemptAt: FIXED_NOW,
            nextAttemptAt: boundary === "unvalidated" ? null : FIXED_NOW,
            status: boundary === "recording-owner" ? "recording" as const : "pending" as const })),
        }));
        if (boundary === "device-barrier") {
          const wake = { ...ownerWake, eventId: "device-sync.wake:substantive", reason: "connected" as const };
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncItem({ id: "synthetic_device_barrier", dedupeKey: wake.eventId, laneSeq: "2" }),
            vaultRoot: workspace.vaultRoot, wake,
          });
        }
        const maintenanceSeq = boundary === "device-barrier" ? "3" : "2";
        const maintenanceWake = buildHostedExecutionRuntimeControlWake({
          eventId: "runtime.maintenance-requested:independent", kind: "runtime.maintenance-requested",
          occurredAt: FIXED_NOW, userId: "member_123",
        });
        await enqueueHostedSystemMailboxItem({
          item: createResolvedRuntimeControlItem({ id: maintenanceId, kind: maintenanceWake.kind,
            dedupeKey: maintenanceWake.eventId, laneSeq: maintenanceSeq }),
          vaultRoot: workspace.vaultRoot, wake: maintenanceWake,
        });
        if (boundary === "future-maintenance") {
          await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
            pending: state.pending.map((item) => item.itemId === maintenanceId
              ? { ...item, nextAttemptAt: "2026-04-28T00:00:00.000Z" } : item),
          }));
        }
        await writeHostedMailboxImportState({
          state: { ...createEmptyHostedMailboxImportState(), watermarks: {
            conversation: "0", system: boundary === "unimported" ? "0" : maintenanceSeq,
          } }, vaultRoot: workspace.vaultRoot,
        });
        const before = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending;
        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          ...(boundary === "model-free" || boundary === "device-barrier" ? {
            allowedRouteActions: ["run-device-sync-wake", "apply-runtime-control-request", "dispatch-assistant-notification"] as const,
            allowedWakeKinds: ["device-sync.wake", "runtime.maintenance-requested", "assistant.notification.requested"] as const,
          } : {}),
          ...(boundary === "route" ? { allowedRouteActions: ["run-device-sync-wake"] as const } : {}),
          ...(boundary === "wake" ? { allowedWakeKinds: ["device-sync.wake"] as const } : {}),
          ...(boundary === "prefix" ? { allowedMailboxDedupeKeyPrefixes: ["device-sync.wake:"] } : {}),
          now: () => FIXED_NOW, runtime: createRuntime({}), runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        });
        const maintenanceSelected = boundary === "default" || boundary === "model-free";
        expect(prepared?.itemId).toBe(maintenanceSelected ? maintenanceId : ownerId);
        expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(boundary === "recording-owner" ? 0 : 1);
        if (maintenanceSelected) {
          expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
            .toEqual(before.filter((item) => item.itemId !== maintenanceId));
        }
      } finally {
        await workspace.cleanup();
      }
    },
  );

  it.each([...[false, true].flatMap((newerDirtyRevision) =>
    [undefined, "companion_health_metadata", "companion_hrv_rmssd"].flatMap((hintReason) =>
      [false, true].map((allDeferred) => ({
        newerDirtyRevision, hintReason, allDeferred, futureSource: "none",
      }))
    )
  ), ...["hint", "owner"].map((futureSource) => ({
    newerDirtyRevision: false, hintReason: "webhook_dirty_transition",
    allDeferred: true, futureSource,
  }))])("drains admitted wake hints across checkpoint restore (new dirty revision: $newerDirtyRevision, reason: $hintReason, deferred: $allDeferred, future source: $futureSource)", async ({ newerDirtyRevision, hintReason, allDeferred, futureSource }) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = "dsc_synthetic_retained_drain";
    const retryAt = "2026-04-28T00:00:00.000Z";
    const admittedAt = "2026-04-27T00:10:00.000Z";
    const expectedConnectedAt = "2026-04-01T00:00:00.000Z";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:synthetic-retained-drain",
      expectedConnectedAt,
      hint: { nextReconcileAt: retryAt, jobs: [{ availableAt: retryAt, dedupeKey: "synthetic-history-retry",
        kind: "resource", maxAttempts: 1, payload: {}, priority: 30 }] },
      occurredAt: futureSource === "owner" ? retryAt : FIXED_NOW,
      provider: "junction",
      reason: futureSource === "owner" ? "webhook_hint" : "reconcile_due",
      userId: "member_123",
    });
    const immediateAt = "2026-04-27T00:10:01.000Z";
    const cleanAck = { connectionId, dirtyRevision: "8", nextWakeAt: null,
      processedRevision: "8", recorded: true, stillDirty: false, userId: "member_123" };
    const ackDirtyStateProcessed = vi.fn().mockResolvedValue(cleanAck)
      .mockRejectedValueOnce(new Error("Synthetic dirty acknowledgement unavailable"))
      .mockResolvedValueOnce(
      newerDirtyRevision ? { ...cleanAck, processedRevision: "7", stillDirty: true, nextWakeAt: immediateAt } : cleanAck,
    );
    const runtime = createRuntime({ deviceSyncPort: {
      ...createDeviceSyncPortStub(), ackDirtyStateProcessed,
    } });
    try {
      for (const [index, reason] of (["reconcile_due", "reconcile_due", "webhook_hint", "webhook_hint"] as const).entries()) {
        const wake = index === 0 ? retainedWake : buildHostedExecutionDeviceSyncWake({
          connectionId, eventId: `device-sync.wake:synthetic-hint-${index}`,
          expectedConnectedAt,
          occurredAt: futureSource === "hint" && index === 2 ? retryAt : FIXED_NOW,
          provider: "junction",
          reason, userId: "member_123",
          hint: reason === "reconcile_due" ? { nextReconcileAt: FIXED_NOW }
            : { reason: hintReason },
        });
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({ dedupeKey: wake.eventId,
            id: `mailbox_synthetic_drain_${index}`, laneSeq: String(index + 1),
            occurredAt: wake.occurredAt }),
          vaultRoot: workspace.vaultRoot, wake,
        });
      }
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item, index) => index === 0
          ? { ...item, deviceSyncContinuationOwner: true, attemptCount: 2,
              lastAttemptAt: FIXED_NOW, nextAttemptAt: retryAt }
          : index === 2 || allDeferred ? { ...item, nextAttemptAt: retryAt } : item),
      }));
      await writeHostedMailboxImportState({
        state: { ...createEmptyHostedMailboxImportState(), watermarks: { conversation: "0", system: "4" } },
        vaultRoot: workspace.vaultRoot,
      });
      mocks.executeHostedMailboxEvent.mockResolvedValue({
        bootstrapResult: null, conversationMetrics: null, mailboxLane: "device-sync",
        nextWakeAt: retryAt, postCheckpointRecord: {
          kind: "device-sync.dirty-processed-batch", records: [{ connectionId, processedRevision: "7" }],
          retainMailboxItemUntil: retryAt, retainedWake,
        }, redactedLogEntries: [],
      });
      if (allDeferred) {
        const checkpoint = await readHostedSystemMailboxState(workspace.vaultRoot);
        await restoreHostedSystemMailboxCheckpointRollbackState({ state: checkpoint, vaultRoot: workspace.vaultRoot });
        for (const scope of [{ allowedRouteActions: ["run-device-sync-wake"] as const }, {
          allowedRouteActions: ["run-device-sync-wake", "apply-runtime-control-request", "dispatch-assistant-notification"] as const,
          allowedWakeKinds: ["device-sync.wake", "runtime.maintenance-requested", "assistant.notification.requested"] as const,
        }]) {
          const wake = await resolveHostedSystemMailboxWakeCandidates({
            ...scope, now: () => admittedAt, vaultRoot: workspace.vaultRoot,
          });
          expect(wake).toMatchObject({
            defaultOwned: { at: null, reason: null },
            next: { at: retryAt, executionClass: null, reason: "device-sync.reconcile" },
          });
          expect(await readHostedSystemMailboxState(workspace.vaultRoot)).toEqual(checkpoint);
        }
        // An early invocation retires transferred hints without executing the
        // deferred owner or changing its provider retry.
        await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["run-device-sync-wake"], now: () => admittedAt,
          runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        });
        expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
        expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
          .toEqual([checkpoint.pending[0]]);
        // Fresh accepted work can admit the retained owner while the older
        // jobs keep their exact retry deadline and future source metadata.
        const freshWake = buildHostedExecutionDeviceSyncWake({
          connectionId, eventId: "device-sync.wake:synthetic-fresh-after-deferral",
          expectedConnectedAt, occurredAt: admittedAt, provider: "junction",
          reason: "webhook_hint", userId: "member_123",
        });
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({ dedupeKey: freshWake.eventId,
            id: "mailbox_synthetic_fresh_after_deferral", laneSeq: "5", occurredAt: admittedAt }),
          vaultRoot: workspace.vaultRoot, wake: freshWake,
        });
        await writeHostedMailboxImportState({
          state: { ...createEmptyHostedMailboxImportState(), watermarks: { conversation: "0", system: "5" } },
          vaultRoot: workspace.vaultRoot,
        });
      }
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"], executionContext: null,
        now: () => admittedAt, retainProcessedItemUntilRecorded: true,
        runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
      });
      assert.equal(prepared?.status, "processed");
      assert.equal(prepared.itemId, "mailbox_synthetic_drain_0");
      const failedRecord = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: prepared.item, runtime, vaultRoot: workspace.vaultRoot,
      });
      expect(failedRecord.failed).toBe(1);
      const retryCheckpoint = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(retryCheckpoint.pending).toEqual([expect.objectContaining({
        deviceSyncContinuationOwner: true, status: "recording", postCheckpointRecord: prepared.item.postCheckpointRecord,
      })]);
      await restoreHostedSystemMailboxCheckpointRollbackState({ state: retryCheckpoint, vaultRoot: workspace.vaultRoot });
      const retryItem = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(retryItem);
      const recorded = await recordHostedSystemMailboxItemAfterCheckpoint({
        item: retryItem, runtime, vaultRoot: workspace.vaultRoot,
      });
      const expectedRetryAt = newerDirtyRevision ? immediateAt : retryAt;
      expect(recorded).toMatchObject({ failed: 0, recorded: 1, nextWakeAt: expectedRetryAt });
      const checkpoint = await readHostedSystemMailboxState(workspace.vaultRoot);
      await restoreHostedSystemMailboxCheckpointRollbackState({ state: checkpoint, vaultRoot: workspace.vaultRoot });
      const restored = await readHostedSystemMailboxState(workspace.vaultRoot);
      expect(restored.pending).toEqual([expect.objectContaining({
        itemId: "mailbox_synthetic_drain_0", deviceSyncContinuationOwner: true,
        nextAttemptAt: expectedRetryAt, wake: retainedWake,
      })]);
      expect(resolveHostedSystemMailboxProgress({ importedSeq: allDeferred ? "5" : "4", now: admittedAt, state: restored }))
        .toEqual({ deviceSyncContinuationSeqs: ["1"], firstPendingClassifierFailures: null, firstPendingSeq: null, handledThroughSeq: allDeferred ? "5" : "4" });
      expect(await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"], executionContext: null,
        now: () => admittedAt, retainProcessedItemUntilRecorded: true,
        runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
      })).toBeNull();
      if (newerDirtyRevision) {
        const continuation = await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["run-device-sync-wake"], executionContext: null,
          now: () => immediateAt, retainProcessedItemUntilRecorded: true,
          runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        });
        assert.equal(continuation?.status, "processed");
        expect(continuation.item.wake).toEqual(retainedWake);
        await recordHostedSystemMailboxItemAfterCheckpoint({ item: continuation.item, runtime, vaultRoot: workspace.vaultRoot });
        expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([
          expect.objectContaining({ nextAttemptAt: retryAt, wake: retainedWake }),
        ]);
      }
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(newerDirtyRevision ? 2 : 1);
      expect(ackDirtyStateProcessed).toHaveBeenCalledTimes(newerDirtyRevision ? 3 : 2);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each(["all", "route", "wake", "prefix", "selected-prefixes", "unimported"])(
    "retires covered schedules only within the idle invocation filters (%s)", async (filter) => {
      const workspace = await createHostedRuntimeWorkspace("murph-covered-schedule-filters-");
      const retryAt = "2026-04-28T00:00:00.000Z";
      const owner = buildHostedExecutionDeviceSyncWake({
        connectionId: "dsc_synthetic_filtered_schedules",
        eventId: "device-sync.wake:owner", expectedConnectedAt: FIXED_NOW,
        occurredAt: FIXED_NOW, provider: "junction", reason: "reconcile_due",
        userId: "member_123", hint: { nextReconcileAt: retryAt, jobs: [{
          availableAt: retryAt, dedupeKey: "synthetic-filtered-retry", kind: "resource",
        }] },
      });
      try {
        for (const index of [0, 1, 2, 3]) {
          const wake = index === 0 ? owner : buildHostedExecutionDeviceSyncWake({
            ...owner, eventId: `device-sync.wake:hint-${index}`,
            hint: { nextReconcileAt: FIXED_NOW },
          });
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncItem({ dedupeKey: wake.eventId,
              id: `synthetic_filtered_schedule_${index}`, laneSeq: String(index + 1) }),
            vaultRoot: workspace.vaultRoot, wake,
          });
        }
        await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
          pending: state.pending.map((item, index) => index === 0 ? {
            ...item, deviceSyncContinuationOwner: true, attemptCount: 1,
            lastAttemptAt: FIXED_NOW, nextAttemptAt: retryAt,
          } : item),
        }));
        await writeHostedMailboxImportState({
          state: { ...createEmptyHostedMailboxImportState(),
            watermarks: { conversation: "0", system: filter === "unimported" ? "0" : "4" } },
          vaultRoot: workspace.vaultRoot,
        });
        const before = await readHostedSystemMailboxState(workspace.vaultRoot);
        const result = await prepareHostedSystemMailboxItemForCheckpoint({
          ...(filter === "route" ? { allowedRouteActions: ["apply-runtime-control-request" as const] } : {}),
          ...(filter === "wake" ? { allowedWakeKinds: ["runtime.maintenance-requested" as const] } : {}),
          ...(filter === "prefix" ? { allowedMailboxDedupeKeyPrefixes: ["unrelated:"] } : {}),
          ...(filter === "selected-prefixes" ? { allowedMailboxDedupeKeyPrefixes: [
            "device-sync.wake:owner", "device-sync.wake:hint-1", "device-sync.wake:hint-3",
          ] } : {}),
          now: () => FIXED_NOW, runtime: createRuntime({}), runtimeEnv: {},
          retainProcessedItemUntilRecorded: true, vaultRoot: workspace.vaultRoot,
        });
        const expectedIndexes = filter === "all" ? [0]
          : filter === "selected-prefixes" ? [0, 2] : [0, 1, 2, 3];
        expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
          .toEqual(expectedIndexes.map((index) => before.pending[index]));
        expect(result?.status ?? null).toBe(expectedIndexes.length < 4 ? "processed" : null);
        expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
      } finally {
        await workspace.cleanup();
      }
    },
  );

  it.each(["due", "epoch", "future", "manual", "unbound"])(
    "admits a queued schedule through the same future cadence owner (%s)", async (boundary) => {
      const workspace = await createHostedRuntimeWorkspace("murph-scheduled-admission-");
      const expectedConnectedAt = "2026-04-01T00:00:00.000Z";
      const wake = buildHostedExecutionDeviceSyncWake({
        connectionId: "dsc_synthetic_cadence_admission", eventId: "device-sync.wake:cadence-owner",
        expectedConnectedAt, occurredAt: FIXED_NOW, provider: "junction",
        reason: "reconcile_due", userId: "member_123",
        hint: { nextReconcileAt: FIXED_NOW, jobs: [{
          availableAt: "2026-04-28T00:00:00.000Z", dedupeKey: "waiting-history", kind: "resource",
        }] },
      });
      const scheduled = buildHostedExecutionDeviceSyncWake({
        ...wake, eventId: "device-sync.wake:cadence-successor", hint: { nextReconcileAt: FIXED_NOW },
      });
      if (boundary === "epoch") scheduled.expectedConnectedAt = "2026-04-02T00:00:00.000Z";
      if (boundary === "future") scheduled.hint = { nextReconcileAt: "2026-04-29T00:00:00.000Z" };
      if (boundary === "manual") scheduled.hint = { reason: "manual_reconcile", nextReconcileAt: FIXED_NOW };
      if (boundary === "unbound") delete wake.expectedConnectedAt;
      try {
        for (const [index, entry] of [wake, scheduled].entries()) {
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncItem({ dedupeKey: entry.eventId,
              id: `mailbox_synthetic_cadence_${index}`, laneSeq: String(index + 1) }),
            vaultRoot: workspace.vaultRoot, wake: entry,
          });
        }
        await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
          pending: state.pending.map((item, index) => index === 0 ? {
            ...item, deviceSyncContinuationOwner: true, attemptCount: 1,
            // The new owner's cadence timer precedes the actual history retry.
            nextAttemptAt: "2026-04-27T06:00:00.000Z",
          } : item),
        }));
        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["run-device-sync-wake"], now: () => FIXED_NOW,
          runtime: createRuntime({}), runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
          retainProcessedItemUntilRecorded: true,
        });
        if (boundary === "due") {
          assert.equal(prepared?.status, "processed");
          assert.equal(prepared.itemId, "mailbox_synthetic_cadence_0");
        } else {
          assert.equal(prepared, null);
        }
        // Admission alone is never proof that the equal schedule executed.
        assert.equal((await readHostedSystemMailboxState(workspace.vaultRoot)).pending.length, 2);
      } finally {
        await workspace.cleanup();
      }
    },
  );

  it.each([false, true])("keeps cadence progress and failed-scheduler backoff on one retained owner (advanced: %s)", async (advanced) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = "dsc_synthetic_renewing_history";
    const expectedConnectedAt = "2026-04-01T00:00:00.000Z";
    const cadenceAt = "2026-04-27T00:00:00.000Z";
    let retryAt = "2026-04-28T00:00:00.000Z";
    let retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId, eventId: "device-sync.wake:synthetic-renewing-history",
      expectedConnectedAt, occurredAt: cadenceAt, provider: "junction",
      reason: "reconcile_due", userId: "member_123",
      hint: { nextReconcileAt: cadenceAt, jobs: [{
        availableAt: retryAt, dedupeKey: "synthetic-history", kind: "resource",
        payload: { resource: "weight" }, priority: 30,
      }] },
    });
    const scheduledWake = buildHostedExecutionDeviceSyncWake({
      connectionId, eventId: "device-sync.wake:synthetic-waiting-cadence",
      expectedConnectedAt, occurredAt: cadenceAt, provider: "junction",
      reason: "reconcile_due", userId: "member_123",
      hint: { nextReconcileAt: cadenceAt },
    });
    const runtime = createRuntime({ deviceSyncPort: createDeviceSyncPortStub() });
    try {
      for (const [index, wake] of [retainedWake, scheduledWake].entries()) {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedDeviceSyncItem({
            dedupeKey: wake.eventId, id: `mailbox_synthetic_renewal_${index}`,
            laneSeq: String(index + 1),
          }),
          vaultRoot: workspace.vaultRoot, wake,
        });
      }
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item, index) => index === 0
          ? { ...item, deviceSyncContinuationOwner: true, attemptCount: 1, nextAttemptAt: retryAt }
          : item),
      }));
      await writeHostedMailboxImportState({
        state: { ...createEmptyHostedMailboxImportState(), watermarks: { conversation: "0", system: "2" } },
        vaultRoot: workspace.vaultRoot,
      });
      for (let day = 0; day < 3; day += 1) {
        const admittedAt = day === 0 ? cadenceAt : retryAt;
        retryAt = new Date(Date.parse(admittedAt) + 86_400_000).toISOString();
        retainedWake = {
          ...retainedWake,
          hint: {
            ...retainedWake.hint,
            ...(advanced ? { nextReconcileAt: retryAt } : {}),
            jobs: [{ availableAt: retryAt, dedupeKey: "synthetic-history",
              kind: "resource", payload: { resource: "weight" }, priority: 30 }],
          },
        };
        mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
          bootstrapResult: null, conversationMetrics: null, mailboxLane: "device-sync",
          nextWakeAt: retryAt, postCheckpointRecord: {
            kind: "device-sync.dirty-processed-batch", records: [],
            retainMailboxItemUntil: retryAt, retainedWake,
          }, redactedLogEntries: [],
        });
        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["run-device-sync-wake"], executionContext: null,
          now: () => admittedAt, retainProcessedItemUntilRecorded: true,
          runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        });
        assert.equal(prepared?.status, "processed");
        assert.equal(prepared.itemId, "mailbox_synthetic_renewal_0");
        await recordHostedSystemMailboxItemAfterCheckpoint({
          item: prepared.item, runtime, vaultRoot: workspace.vaultRoot,
        });
        const checkpoint = await readHostedSystemMailboxState(workspace.vaultRoot);
        await restoreHostedSystemMailboxCheckpointRollbackState({
          state: checkpoint, vaultRoot: workspace.vaultRoot,
        });
        expect(resolveHostedSystemMailboxProgress({
          importedSeq: "2", now: admittedAt, state: checkpoint,
        })).toMatchObject({
          deviceSyncContinuationSeqs: ["1"],
          firstPendingSeq: advanced ? null : "2",
          handledThroughSeq: advanced ? "2" : "1",
        });
        expect(await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["run-device-sync-wake"], executionContext: null,
          now: () => admittedAt, retainProcessedItemUntilRecorded: true,
          runtime, runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
        })).toBeNull();
      }
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledTimes(3);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each([
    "epoch", "jobs", "scopes", "revoke", "unknown_reason", "attempted", "recording", "disconnect",
    "reauthorization", "connected", "future_schedule", "future_occurrence", "equal_schedule", "undated_schedule", "unbound_owner", "other_connection",
  ].flatMap((boundary) => [false, true].map((deferred) => ({ boundary, deferred }))))(
    "preserves $boundary work when a retained device owner admits hints (deferred: $deferred)", async ({ boundary, deferred }) => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const connectionId = "dsc_synthetic_hint_boundary";
    const expectedConnectedAt = "2026-04-01T00:00:00.000Z";
    const wake = buildHostedExecutionDeviceSyncWake({
      connectionId, eventId: "device-sync.wake:synthetic-boundary-owner", expectedConnectedAt,
      hint: { nextReconcileAt: FIXED_NOW, jobs: [{ availableAt: "2026-04-28T00:00:00.000Z", dedupeKey: "synthetic-job", kind: "resource" }] },
      occurredAt: FIXED_NOW, provider: "junction", reason: "reconcile_due", userId: "member_123",
    });
    const candidate = buildHostedExecutionDeviceSyncWake({
      connectionId, eventId: "device-sync.wake:synthetic-boundary-candidate", expectedConnectedAt,
      occurredAt: FIXED_NOW, provider: "junction", reason: "webhook_hint", userId: "member_123",
    });
    if (boundary === "epoch") candidate.expectedConnectedAt = "2026-04-02T00:00:00.000Z";
    if (boundary === "jobs") candidate.hint = { jobs: [{ kind: "resource", dedupeKey: "synthetic-distinct-job" }] };
    if (boundary === "scopes") candidate.hint = { reason: "companion_health_metadata", scopes: [] };
    if (boundary === "revoke") candidate.hint = { reason: "companion_hrv_rmssd", revokeWarning: { code: "synthetic_warning", message: "Synthetic warning" } };
    if (boundary === "unknown_reason") candidate.hint = { reason: "synthetic_unrecognized_reason" };
    if (boundary === "disconnect") candidate.reason = "disconnected";
    if (boundary === "reauthorization") candidate.reason = "reauthorization_required";
    if (boundary === "connected") candidate.reason = "connected";
    if (boundary === "future_schedule") { candidate.reason = "reconcile_due"; candidate.hint = { nextReconcileAt: "2026-04-29T00:00:00.000Z" }; }
    if (boundary === "future_occurrence") {
      candidate.reason = "reconcile_due";
      candidate.hint = { nextReconcileAt: "2026-04-26T00:00:00.000Z" };
      candidate.occurredAt = "2026-04-29T00:00:00.000Z";
    }
    if (boundary === "equal_schedule") { candidate.reason = "reconcile_due"; candidate.hint = { nextReconcileAt: FIXED_NOW }; }
    if (boundary === "undated_schedule") { candidate.reason = "reconcile_due"; candidate.hint = {}; }
    if (boundary === "other_connection") candidate.connectionId = "dsc_synthetic_other";
    if (boundary === "unbound_owner") delete wake.expectedConnectedAt;
    try {
      for (const [index, entry] of [wake, candidate, { ...candidate, ...wake,
        eventId: "device-sync.wake:synthetic-after-barrier", hint: undefined, reason: "webhook_hint" as const,
        expectedConnectedAt,
      }].entries()) {
        await enqueueHostedSystemMailboxItem({ item: createResolvedDeviceSyncItem({
          dedupeKey: entry.eventId, id: `mailbox_synthetic_boundary_${index}`, laneSeq: String(index + 1),
        }), vaultRoot: workspace.vaultRoot, wake: entry });
      }
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item, index) => index === 0 ? {
          ...item, deviceSyncContinuationOwner: true, attemptCount: 1, nextAttemptAt: FIXED_NOW,
        } : index === 1 && boundary === "attempted" ? { ...item, attemptCount: 1 }
          : index === 1 && boundary === "recording" ? { ...item, status: "recording" as const }
          : item),
      }));
      if (deferred) {
        await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
          pending: state.pending.map((item) => ({ ...item, nextAttemptAt: "2026-04-28T00:00:00.000Z" })),
        }));
      }
      await writeHostedMailboxImportState({
        state: { ...createEmptyHostedMailboxImportState(), watermarks: { conversation: "0", system: "3" } },
        vaultRoot: workspace.vaultRoot,
      });
      const before = await readHostedSystemMailboxState(workspace.vaultRoot);
      if (deferred) {
        const wake = await resolveHostedSystemMailboxWakeCandidates({
          allowedRouteActions: ["run-device-sync-wake"], now: () => FIXED_NOW, vaultRoot: workspace.vaultRoot,
        });
        expect(wake.next.at).toBe("2026-04-28T00:00:00.000Z");
        expect(await readHostedSystemMailboxState(workspace.vaultRoot)).toEqual(before);
      }
      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"], executionContext: null,
        now: () => FIXED_NOW, retainProcessedItemUntilRecorded: true,
        runtime: createRuntime({}), runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
      });
      if (!deferred) {
        assert.equal(prepared?.status, "processed");
        assert.equal(prepared.itemId, "mailbox_synthetic_boundary_0");
      } else {
        expect(prepared?.itemId ?? null).toBe(boundary === "other_connection"
          ? "mailbox_synthetic_boundary_2" : null);
        expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
        expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
          .toEqual(boundary === "other_connection" ? before.pending.slice(0, 2) : before.pending);
      }
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending.map((item) => item.itemId))
        .toEqual(boundary === "other_connection"
          ? ["mailbox_synthetic_boundary_0", "mailbox_synthetic_boundary_1"]
          : ["mailbox_synthetic_boundary_0", "mailbox_synthetic_boundary_1", "mailbox_synthetic_boundary_2"]);
    } finally {
      await workspace.cleanup();
    }
  });

  it.each(["route", "wake", "owner-prefix", "hint-prefix", "unimported", "duplicate-owner"])(
    "does not admit deferred dirty hints outside %s authority", async (boundary) => {
      const workspace = await createHostedRuntimeWorkspace("murph-deferred-hint-boundary-");
      const retryAt = "2026-04-28T00:00:00.000Z";
      try {
        for (const index of [0, 1]) {
          const wake = buildHostedExecutionDeviceSyncWake({
            connectionId: "synthetic_deferred_connection",
            eventId: `device-sync.wake:deferred-boundary-${index}`,
            expectedConnectedAt: FIXED_NOW, occurredAt: FIXED_NOW,
            provider: "junction", userId: "member_123",
            reason: index === 0 ? "reconcile_due" : "webhook_hint",
            hint: index === 0 ? { nextReconcileAt: retryAt,
              jobs: [{ kind: "resource", availableAt: retryAt, dedupeKey: "synthetic_future_job" }] }
              : { reason: "companion_health_metadata" },
          });
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncItem({ dedupeKey: wake.eventId,
              id: `synthetic_deferred_boundary_${index}`, laneSeq: String(index + 1) }),
            vaultRoot: workspace.vaultRoot, wake,
          });
        }
        await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
          pending: state.pending.map((item, index) => ({ ...item, nextAttemptAt: retryAt,
            ...(index === 0 || boundary === "duplicate-owner" ? { deviceSyncContinuationOwner: true } : {}),
          })),
        }));
        await writeHostedMailboxImportState({
          state: { ...createEmptyHostedMailboxImportState(), watermarks: {
            conversation: "0", system: boundary === "unimported" ? "0" : "2",
          } }, vaultRoot: workspace.vaultRoot,
        });
        const before = await readHostedSystemMailboxState(workspace.vaultRoot);
        if (!boundary.endsWith("prefix")) {
          const wake = await resolveHostedSystemMailboxWakeCandidates({
            ...(boundary === "route" ? { allowedRouteActions: ["apply-runtime-control-request" as const] } : {}),
            ...(boundary === "wake" ? { allowedWakeKinds: ["runtime.maintenance-requested" as const] } : {}),
            now: () => FIXED_NOW, vaultRoot: workspace.vaultRoot,
          });
          expect(wake.next.at).toBe(boundary === "route" || boundary === "wake" ? null : retryAt);
          expect(await readHostedSystemMailboxState(workspace.vaultRoot)).toEqual(before);
        }
        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          ...(boundary === "route" ? { allowedRouteActions: ["apply-runtime-control-request" as const] } : {}),
          ...(boundary === "wake" ? { allowedWakeKinds: ["runtime.maintenance-requested" as const] } : {}),
          ...(boundary.endsWith("prefix") ? { allowedMailboxDedupeKeyPrefixes: [
            `device-sync.wake:deferred-boundary-${boundary === "owner-prefix" ? 0 : 1}`,
          ] } : {}),
          now: () => FIXED_NOW, runtime: createRuntime({}), runtimeEnv: {},
          retainProcessedItemUntilRecorded: true, vaultRoot: workspace.vaultRoot,
        });
        expect(prepared).toBeNull();
        expect(mocks.executeHostedMailboxEvent).not.toHaveBeenCalled();
        expect(await readHostedSystemMailboxState(workspace.vaultRoot)).toEqual(before);
      } finally {
        await workspace.cleanup();
      }
    },
  );

  it("keeps a retained webhook admission edge only while a newer revision remains", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const retryAt = "2026-04-28T00:00:00.000Z";
    const beforeRetryAt = "2026-04-27T00:10:00.000Z";
    const immediateWakeAt = "2026-04-27T00:00:03.000Z";
    const beforePayloadRetryAt = "2026-04-27T00:15:00.000Z";
    const payloadRetryAt = "2026-04-27T00:20:00.000Z";
    const connectionId = "dsc_webhook_edge_once";
    const retainedWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:retained-retry-once",
      hint: {
        jobs: [{
          availableAt: retryAt,
          dedupeKey: "retained-historical-job",
          kind: "resource",
          maxAttempts: 1,
          payload: {},
          priority: 30,
        }],
      },
      occurredAt: FIXED_NOW,
      provider: "junction",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const payloadRetainedWake = buildHostedExecutionDeviceSyncWake({
      ...retainedWake,
      hint: {
        jobs: [
          ...(retainedWake.hint?.jobs ?? []),
          {
            availableAt: payloadRetryAt,
            dedupeKey: "retained-payload-job",
            kind: "resource",
            maxAttempts: 1,
            payload: {},
            priority: 30,
          },
        ],
      },
    });
    const scheduledWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:scheduled-successor",
      occurredAt: "2026-04-27T00:00:01.000Z",
      provider: "junction",
      reason: "reconcile_due",
      userId: "member_123",
    });
    const webhookWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:first-webhook-edge",
      occurredAt: "2026-04-27T00:00:02.000Z",
      provider: "junction",
      reason: "webhook_hint",
      userId: "member_123",
    });
    const laterWebhookWake = buildHostedExecutionDeviceSyncWake({
      connectionId,
      eventId: "device-sync.wake:later-webhook-edge",
      occurredAt: beforeRetryAt,
      provider: "junction",
      reason: "webhook_hint",
      userId: "member_123",
    });
    const ackDirtyStateProcessed = vi.fn()
      .mockResolvedValueOnce({
        connectionId,
        dirtyRevision: "2",
        nextWakeAt: immediateWakeAt,
        processedRevision: "1",
        recorded: true,
        stillDirty: true,
        userId: "member_123",
      })
      .mockResolvedValueOnce({
        connectionId,
        dirtyRevision: "2",
        nextWakeAt: null,
        processedRevision: "2",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      })
      .mockResolvedValueOnce({
        connectionId,
        dirtyRevision: "3",
        nextWakeAt: immediateWakeAt,
        processedRevision: "3",
        recorded: true,
        stillDirty: true,
        userId: "member_123",
      })
      .mockResolvedValueOnce({
        connectionId,
        dirtyRevision: "3",
        nextWakeAt: null,
        processedRevision: "3",
        recorded: true,
        stillDirty: false,
        userId: "member_123",
      });
    const runtime = createRuntime({
      deviceSyncPort: {
        ...createDeviceSyncPortStub(),
        ackDirtyStateProcessed,
      },
    });
    const mockRetainedPass = (processedRevision: string) => {
      mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
        bootstrapResult: null,
        conversationMetrics: null,
        mailboxLane: "device-sync",
        nextWakeAt: retryAt,
        postCheckpointRecord: {
          kind: "device-sync.dirty-processed-batch",
          records: [{ connectionId, processedRevision }],
          retainMailboxItemUntil: retryAt,
          retainedWake,
        },
        redactedLogEntries: [],
      });
    };

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_retained_retry_once",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: retainedWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_scheduled_successor",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: scheduledWake,
      });
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item) =>
          item.itemId === "mailbox_item_retained_retry_once"
            ? {
                ...item,
                attemptCount: 1,
                lastAttemptAt: FIXED_NOW,
                nextAttemptAt: retryAt,
              }
            : item
        ),
      }));

      const scheduledOnly = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(scheduledOnly, null);

      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_first_webhook_edge",
          laneSeq: "3",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: webhookWake,
      });
      mockRetainedPass("1");

      const firstPass = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(firstPass?.status, "processed");
      assert.equal(firstPass.itemId, "mailbox_item_retained_retry_once");
      assert.equal(firstPass.item.nextAttemptAt, null);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: firstPass.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: immediateWakeAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: immediateWakeAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 1,
      });

      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([
          expect.objectContaining({
            itemId: "mailbox_item_retained_retry_once",
            nextAttemptAt: immediateWakeAt,
            wake: retainedWake,
          }),
          expect.objectContaining({
            itemId: "mailbox_item_scheduled_successor",
            nextAttemptAt: null,
            wake: scheduledWake,
          }),
          expect.objectContaining({
            itemId: "mailbox_item_first_webhook_edge",
            nextAttemptAt: null,
            wake: webhookWake,
          }),
        ]);

      mockRetainedPass("2");
      const remainingDirtyPass = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => beforeRetryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(remainingDirtyPass?.status, "processed");
      assert.equal(remainingDirtyPass.itemId, "mailbox_item_retained_retry_once");

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: remainingDirtyPass.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: retryAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: retryAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 1,
      });

      const repeatBeforeRetry = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => beforeRetryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(repeatBeforeRetry, null);

      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_later_webhook_edge",
          laneSeq: "4",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: laterWebhookWake,
      });
      mocks.executeHostedMailboxEvent.mockResolvedValueOnce({
        bootstrapResult: null,
        conversationMetrics: null,
        mailboxLane: "device-sync",
        nextWakeAt: payloadRetryAt,
        postCheckpointRecord: {
          kind: "device-sync.dirty-processed-batch",
          records: [{
            connectionId,
            nextWakeAt: payloadRetryAt,
            processedRevision: "3",
          }],
          retainMailboxItemUntil: payloadRetryAt,
          retainedWake: payloadRetainedWake,
        },
        redactedLogEntries: [],
      });

      const payloadBackoffPass = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => beforeRetryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(payloadBackoffPass?.status, "processed");
      assert.equal(payloadBackoffPass.itemId, "mailbox_item_retained_retry_once");

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: payloadBackoffPass.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: payloadRetryAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: payloadRetryAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 1,
      });

      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending)
        .toEqual([
          expect.objectContaining({
            itemId: "mailbox_item_retained_retry_once",
            nextAttemptAt: payloadRetryAt,
            wake: payloadRetainedWake,
          }),
          expect.objectContaining({
            itemId: "mailbox_item_scheduled_successor",
            nextAttemptAt: null,
          }),
          expect.objectContaining({
            itemId: "mailbox_item_first_webhook_edge",
            nextAttemptAt: retryAt,
          }),
          expect.objectContaining({
            itemId: "mailbox_item_later_webhook_edge",
            nextAttemptAt: payloadRetryAt,
          }),
        ]);

      const repeatBeforePayloadRetry = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => beforePayloadRetryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(repeatBeforePayloadRetry, null);

      mockRetainedPass("3");
      const payloadRetryPass = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => payloadRetryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(payloadRetryPass?.status, "processed");
      assert.deepEqual(payloadRetryPass.item.wake, payloadRetainedWake);

      await expect(recordHostedSystemMailboxItemAfterCheckpoint({
        item: payloadRetryPass.item,
        runtime,
        vaultRoot: workspace.vaultRoot,
      })).resolves.toEqual({
        deviceSyncWake: {
          at: retryAt,
          reason: "device-sync.reconcile",
        },
        failed: 0,
        nextWakeAt: retryAt,
        nextWakeReason: "device-sync.reconcile",
        recorded: 1,
      });

      const repeatAfterPayloadRetry = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => beforePayloadRetryAt,
        retainProcessedItemUntilRecorded: true,
        runtime,
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(repeatAfterPayloadRetry, null);
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "device-sync.wake:retained-retry-once",
        "device-sync.wake:retained-retry-once",
        "device-sync.wake:retained-retry-once",
        "device-sync.wake:retained-retry-once",
      ]);
      expect(ackDirtyStateProcessed.mock.calls.map((call) =>
        call[0]?.processedRevision
      )).toEqual(["1", "2", "3", "3"]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("lets another connection run around a retained device-sync retry", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const olderWake = buildHostedExecutionDeviceSyncWake({
      connectionId: "dsc_retrying_connection",
      eventId: "device-sync.wake:retrying-connection",
      occurredAt: FIXED_NOW,
      provider: "oura",
      reason: "webhook_hint",
      userId: "member_123",
    });
    const otherConnectionWake = buildHostedExecutionDeviceSyncWake({
      connectionId: "dsc_due_connection",
      eventId: "device-sync.wake:due-connection",
      occurredAt: "2026-04-27T00:00:01.000Z",
      provider: "whoop",
      reason: "webhook_hint",
      userId: "member_123",
    });
    const newerSameConnectionWake = buildHostedExecutionDeviceSyncWake({
      connectionId: "dsc_retrying_connection",
      eventId: "device-sync.wake:newer-same-connection",
      occurredAt: "2026-04-27T00:00:02.000Z",
      provider: "oura",
      reason: "webhook_hint",
      userId: "member_123",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_system_device_sync_retrying",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: olderWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_system_device_sync_due",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: otherConnectionWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_system_device_sync_same_connection",
          laneSeq: "3",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: newerSameConnectionWake,
      });
      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(
        Object.assign(new Error("transient device sync failure"), {
          code: "HOSTED_DEVICE_SYNC_TRANSIENT",
        }),
      );

      const failed = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(failed?.status, "retryable_failed");
      assert.equal(failed.itemId, "mailbox_item_system_device_sync_retrying");

      const otherConnection = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(otherConnection?.status, "processed");
      assert.equal(otherConnection.itemId, "mailbox_item_system_device_sync_due");

      const sameConnectionBlocked = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(sameConnectionBlocked, null);

      const retried = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retried?.status, "processed");
      assert.equal(retried.itemId, "mailbox_item_system_device_sync_retrying");

      const sameConnection = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["run-device-sync-wake"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(sameConnection?.status, "processed");
      assert.equal(sameConnection.itemId, "mailbox_item_system_device_sync_same_connection");
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "device-sync.wake:retrying-connection",
        "device-sync.wake:due-connection",
        "device-sync.wake:retrying-connection",
        "device-sync.wake:newer-same-connection",
      ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("backs off a recording item when vault-share projection fails", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionDeviceSyncWake({
      eventId: "device-sync.wake:projection-failure",
      occurredAt: FIXED_NOW,
      reason: "webhook_hint",
      userId: "member_123",
    });
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(Date.parse(FIXED_NOW));

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem(),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const pending = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(pending);

      await expect(
        deferHostedSystemMailboxItemAfterVaultShareProjectionFailure({
          item: {
            ...pending,
            postCheckpointRecord: {
              connectionId: "device_sync_connection_projection_failure",
              kind: "device-sync.dirty-processed",
              processedRevision: "7",
            },
            status: "recording",
          },
          vaultRoot: workspace.vaultRoot,
        }),
      ).resolves.toEqual({
        at: "2026-04-27T00:01:00.000Z",
        reason: "device-sync.reconcile",
      });

      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves.toMatchObject({
        pending: [{
          lastErrorCode: "HOSTED_VAULT_SHARE_PROJECTION_FAILED",
          nextAttemptAt: "2026-04-27T00:01:00.000Z",
          status: "recording",
        }],
      });
    } finally {
      dateNow.mockRestore();
      await workspace.cleanup();
    }
  });

  it("keeps Browser Vault timeout-retry ownership distinct from projection backoff", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionRuntimeControlWake({
      eventId: "runtime.browser-vault-refresh-requested:projection-timeout-owner",
      kind: "runtime.browser-vault-refresh-requested",
      occurredAt: FIXED_NOW,
      userId: "member_123",
    });
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(Date.parse(FIXED_NOW));
    const readRetained = async () => {
      const retained = (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0];
      assert.ok(retained);
      return retained;
    };
    const deferProjectionAt = async (now: string) => {
      dateNow.mockReturnValue(Date.parse(now));
      await deferHostedSystemMailboxItemAfterVaultShareProjectionFailure({
        item: await readRetained(),
        vaultRoot: workspace.vaultRoot,
      });
      return await readRetained();
    };

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlItem({
          dedupeKey: wake.eventId,
          id: "mailbox_item_browser_vault_projection_timeout_owner",
          kind: wake.kind,
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      await updateHostedSystemMailboxState(workspace.vaultRoot, (state) => ({
        pending: state.pending.map((item) => ({
          ...item,
          attemptCount: 1,
          lastAttemptAt: FIXED_NOW,
          status: "recording" as const,
        })),
      }));

      let retained = await readRetained();
      assert.equal(resolveHostedBrowserVaultRefreshAttempt(retained), "initial");

      retained = await deferProjectionAt(FIXED_NOW);
      assert.equal(retained.nextAttemptAt, "2026-04-27T00:01:00.000Z");
      assert.equal(
        retained.lastErrorCode,
        "HOSTED_VAULT_SHARE_PROJECTION_FAILED",
      );
      assert.equal(resolveHostedBrowserVaultRefreshAttempt(retained), "initial");

      retained = await deferProjectionAt("2026-04-27T00:01:00.000Z");
      assert.equal(retained.nextAttemptAt, "2026-04-27T00:02:00.000Z");
      assert.equal(resolveHostedBrowserVaultRefreshAttempt(retained), "initial");

      dateNow.mockReturnValue(Date.parse("2026-04-27T00:02:00.000Z"));
      await expect(
        deferHostedBrowserVaultRefreshSystemMailboxItemAfterTimeout({
          item: retained,
          vaultRoot: workspace.vaultRoot,
        }),
      ).resolves.toEqual({
        at: "2026-04-27T00:03:00.000Z",
        reason: "assistant",
      });
      retained = await readRetained();
      assert.equal(retained.lastErrorCode, null);
      assert.equal(retained.lastErrorMessage, null);
      assert.equal(resolveHostedBrowserVaultRefreshAttempt(retained), "retry");

      retained = await deferProjectionAt("2026-04-27T00:03:00.000Z");
      assert.equal(retained.nextAttemptAt, "2026-04-27T00:04:00.000Z");
      assert.equal(retained.lastErrorCode, null);
      assert.equal(retained.lastErrorMessage, null);
      assert.equal(resolveHostedBrowserVaultRefreshAttempt(retained), "retry");

      retained = await deferProjectionAt("2026-04-27T00:04:00.000Z");
      assert.equal(retained.nextAttemptAt, "2026-04-27T00:05:00.000Z");
      assert.equal(retained.lastErrorCode, null);
      assert.equal(retained.lastErrorMessage, null);
      assert.equal(resolveHostedBrowserVaultRefreshAttempt(retained), "retry");
      dateNow.mockReturnValue(Date.parse("2026-04-27T00:05:00.000Z"));
      await expect(
        deferHostedBrowserVaultRefreshSystemMailboxItemAfterTimeout({
          item: retained,
          vaultRoot: workspace.vaultRoot,
        }),
      ).resolves.toBeNull();
      assert.deepEqual(await readRetained(), retained);
    } finally {
      dateNow.mockRestore();
      await workspace.cleanup();
    }
  });

  it("keeps general system maintenance from blocking unrelated due work behind a backed-off route", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const deviceSyncWake = buildHostedExecutionDeviceSyncWake({
      eventId: "device-sync.wake:backoff",
      occurredAt: FIXED_NOW,
      reason: "webhook_hint",
      userId: "member_123",
    });
    const notificationWake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: "assistant.notification.requested:after-device-sync-backoff",
      memberId: "member_123",
      notification: {
        instructions: "Send the prepared account update.",
        route: DIRECT_LINQ_NOTIFICATION_ROUTE,
      },
      occurredAt: "2026-04-27T00:00:01.000Z",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncItem({
          id: "mailbox_item_system_device_sync_backoff",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: deviceSyncWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedNotificationItem({
          id: "mailbox_item_system_notification_after_backoff",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: notificationWake,
      });

      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(
        Object.assign(
          new Error(
            "transient device sync failure for "
              + "https://r2.example.test/private?X-Amz-Signature=fixture-secret "
              + "with TOKEN=fixture-token",
            {
              cause: new TypeError(
                "local scratch /tmp/hosted-runtime/snapshot.enc for member_123",
              ),
            },
          ),
          {
            code: "HOSTED_DEVICE_SYNC_TRANSIENT",
          },
        ),
      );
      const first = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(first?.status, "retryable_failed");
      assert.equal(first.itemId, "mailbox_item_system_device_sync_backoff");
      const safeErrorMessage =
        "transient device sync failure for <redacted-url> with TOKEN=<redacted>"
        + " | local scratch <redacted-path> for <redacted-user-id>";
      assert.equal(first.errorCode, "HOSTED_DEVICE_SYNC_TRANSIENT");
      assert.equal(first.errorMessage, safeErrorMessage);
      const persistedFailure = (
        await readHostedSystemMailboxState(workspace.vaultRoot)
      ).pending.find((item) => item.itemId === first.itemId);
      assert.equal(persistedFailure?.lastErrorCode, "HOSTED_DEVICE_SYNC_TRANSIENT");
      assert.equal(persistedFailure?.lastErrorMessage, safeErrorMessage);
      assert.doesNotMatch(
        first.errorMessage ?? "",
        /fixture-secret|fixture-token|member_123|\/tmp\//u,
      );

      const second = await prepareHostedSystemMailboxItemForCheckpoint({
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(second?.status, "processed");
      assert.equal(second.itemId, "mailbox_item_system_notification_after_backoff");
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.sourceMailboxItemId
      )).toEqual([
        "mailbox_item_system_device_sync_backoff",
        "mailbox_item_system_notification_after_backoff",
      ]);
      assert.equal(
        await resolveHostedSystemMailboxNextWakeAt({
          now: () => FIXED_NOW,
          vaultRoot: workspace.vaultRoot,
        }),
        "2026-04-27T00:01:00.000Z",
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("blocks newer member-channel snapshots behind the oldest matching queued item", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const olderWake = buildHostedExecutionMemberChannelsUpdatedWake({
      eventId: "member.channels.updated:older-enable",
      memberId: "member_123",
      memberChannels: {
        email: false,
        linq: false,
        telegram: true,
      },
      occurredAt: FIXED_NOW,
    });
    const newerWake = buildHostedExecutionMemberChannelsUpdatedWake({
      eventId: "member.channels.updated:newer-disable",
      memberId: "member_123",
      memberChannels: {
        email: false,
        linq: false,
        telegram: false,
      },
      occurredAt: "2026-04-27T00:00:01.000Z",
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberChannelsItem({
          id: "mailbox_item_system_member_channels_001",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: olderWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberChannelsItem({
          id: "mailbox_item_system_member_channels_002",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: newerWake,
      });

      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(
        Object.assign(new Error("transient member channel failure"), {
          code: "HOSTED_MEMBER_CHANNELS_TRANSIENT",
        }),
      );
      const first = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-channels-update"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(first?.status, "retryable_failed");
      assert.equal(first.itemId, "mailbox_item_system_member_channels_001");
      expect(mocks.executeHostedMailboxEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          wake: expect.objectContaining({
            eventId: "member.channels.updated:older-enable",
          }),
        }),
      );

      const blocked = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-channels-update"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(blocked, null);
      assert.equal(mocks.executeHostedMailboxEvent.mock.calls.length, 1);
      assert.equal(
        await resolveHostedSystemMailboxNextWakeAt({
          allowedRouteActions: ["apply-member-channels-update"],
          now: () => FIXED_NOW,
          vaultRoot: workspace.vaultRoot,
        }),
        "2026-04-27T00:01:00.000Z",
      );

      const retry = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-channels-update"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retry?.status, "processed");
      assert.equal(retry.itemId, "mailbox_item_system_member_channels_001");

      const next = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-channels-update"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(next?.status, "processed");
      assert.equal(next.itemId, "mailbox_item_system_member_channels_002");
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "member.channels.updated:older-enable",
        "member.channels.updated:older-enable",
        "member.channels.updated:newer-disable",
      ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("selects an imported channel update around queued Assistant Ask work", async () => {
    for (const [askLaneSeq, channelLaneSeq] of [["1", "2"], ["2", "1"]] as const) {
      const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
      const askWake = buildHostedExecutionAssistantAskCompletedWake({
        ask: {
          expiresAt: "2026-04-27T00:10:00.000Z",
          origin: {
            assistantInputId: `ain_${"a".repeat(32)}`,
            kind: "accepted_input",
            sessionId: "asst_session_channel_authority",
          },
          question: "What did the group decide?",
          requestId: `aask_req_channel_authority_${askLaneSeq}`,
          result: {
            answer: "The group answered.",
            outcome: "answered",
          },
          targetLabel: null,
        },
        eventId: `aask_done_channel_authority_${askLaneSeq}`,
        memberId: "member_123",
        occurredAt: FIXED_NOW,
      });
      const channelWake = buildHostedExecutionMemberChannelsUpdatedWake({
        eventId: `member.channels.updated:authority:${channelLaneSeq}`,
        memberId: "member_123",
        memberChannels: {
          email: false,
          linq: false,
          telegram: false,
        },
        occurredAt: FIXED_NOW,
      });

      try {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedAssistantAskCompletionItem({
            dedupeKey: askWake.eventId,
            id: askWake.eventId,
            laneSeq: askLaneSeq,
          }),
          vaultRoot: workspace.vaultRoot,
          wake: askWake,
        });
        await enqueueHostedSystemMailboxItem({
          item: createResolvedMemberChannelsItem({
            id: `mailbox_item_system_member_channels_authority_${channelLaneSeq}`,
            laneSeq: channelLaneSeq,
          }),
          vaultRoot: workspace.vaultRoot,
          wake: channelWake,
        });

        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["apply-member-channels-update"],
          executionContext: null,
          now: () => FIXED_NOW,
          runtime: createRuntime({}),
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });

        assert.equal(
          prepared?.itemId,
          `mailbox_item_system_member_channels_authority_${channelLaneSeq}`,
        );
        assert.equal(prepared.status, "processed");
        assert.equal(
          (await readHostedSystemMailboxState(workspace.vaultRoot)).pending[0]
            ?.routeAction,
          "continue-assistant-ask",
        );
      } finally {
        await workspace.cleanup();
      }
    }
  });

  it("applies sparse member preference deltas in mailbox order", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const olderWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:older",
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      preferences: {
        personality: {
          humor: 8,
        },
      },
    });
    const newerWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:newer",
      memberId: "member_123",
      occurredAt: "2026-04-27T00:00:01.000Z",
      preferences: {
        personality: {
          detail: 7,
        },
      },
    });

    try {
      await mkdir(workspace.vaultRoot, { recursive: true });
      await writeFile(path.join(workspace.vaultRoot, VAULT_LAYOUT.metadata), "{}", "utf8");
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          id: "mailbox_item_system_member_preferences_001",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: olderWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          id: "mailbox_item_system_member_preferences_002",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: newerWake,
      });

      const first = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(first?.status, "processed");
      assert.equal(first.itemId, "mailbox_item_system_member_preferences_001");
      assert.equal(first.item.mailboxLaneSeq, "1");

      const second = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(second?.status, "processed");
      assert.equal(second.itemId, "mailbox_item_system_member_preferences_002");
      assert.equal(second.item.mailboxLaneSeq, "2");
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "member.preferences.updated:older",
        "member.preferences.updated:newer",
      ]);
      assert.equal(
        await resolveHostedSystemMailboxNextWakeAt({
          allowedRouteActions: ["apply-member-preferences"],
          now: () => FIXED_NOW,
          vaultRoot: workspace.vaultRoot,
        }),
        null,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("orders a Web-approved preference wake by its own mailbox sequence", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionMemberPreferencesUpdatedWake({
      causalOrigin: "turn",
      eventId: "member.preferences.updated:turn-10",
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      preferenceCausalSeq: "10",
      preferences: {
        personality: {
          humor: 8,
        },
      },
    });

    try {
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          causalSeq: "12",
          id: "mailbox_item_system_member_preferences_turn_10",
          laneSeq: "12",
        }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      await expect(readHostedSystemMailboxState(workspace.vaultRoot)).resolves.toMatchObject({
        pending: [{
          preferenceCausalSeq: "12",
        }],
      });
      mocks.executeHostedMailboxEvent.mockImplementationOnce(async (input) => {
        expect(input.preferenceCausalSeq).toBe("12");
        return {
          ...createAssistantNotificationMailboxMetrics(),
          mailboxLane: "member-preferences-updated",
        };
      });

      const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(prepared?.status, "processed");
      assert.deepEqual(
        (await readHostedSystemMailboxState(workspace.vaultRoot)).pending,
        [],
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("converges the canonical bank to Web-approved order when source sequences run backward", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const scheduledWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      causalOrigin: "turn",
      eventId: "member.preferences.updated:scheduled-approved",
      memberId: "member_123",
      occurredAt: "2026-04-27T00:00:00.000Z",
      preferenceCausalSeq: "21",
      preferences: { tone: "casual" },
    });
    const acceptedWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      causalOrigin: "turn",
      eventId: "member.preferences.updated:accepted-approved",
      memberId: "member_123",
      occurredAt: "2026-04-27T00:05:00.000Z",
      preferenceCausalSeq: "20",
      preferences: { tone: "formal" },
    });

    try {
      await mkdir(workspace.vaultRoot, { recursive: true });
      await writeFile(
        path.join(workspace.vaultRoot, VAULT_LAYOUT.metadata),
        "{}",
        "utf8",
      );
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          causalSeq: "41",
          id: "mailbox_item_scheduled_approved",
          laneSeq: "41",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: scheduledWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          causalSeq: "42",
          id: "mailbox_item_accepted_approved",
          laneSeq: "42",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: acceptedWake,
      });
      mocks.executeHostedMailboxEvent.mockImplementation(async (input) => {
        if (input.wake.kind !== "member.preferences.updated") {
          throw new TypeError("Expected a member preferences wake.");
        }
        const { applyHostedMemberPreferences } = await import(
          "../src/hosted-runtime/context.ts"
        );
        await applyHostedMemberPreferences(
          input.vaultRoot,
          input.wake,
          input.preferenceCausalSeq ?? "0",
          input.preferenceAppliedAt,
        );
        return {
          ...createAssistantNotificationMailboxMetrics(),
          mailboxLane: "member-preferences-updated",
        };
      });

      for (let index = 0; index < 2; index += 1) {
        const prepared = await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["apply-member-preferences"],
          executionContext: null,
          now: () => "2026-04-27T00:06:00.000Z",
          runtime: createRuntime({}),
          runtimeEnv: {},
          vaultRoot: workspace.vaultRoot,
        });
        assert.equal(prepared?.status, "processed");
      }

      assert.equal(
        (await readPreferencesDocument(workspace.vaultRoot)).assistant?.tone,
        "formal",
      );
      expect(mocks.executeHostedMailboxEvent.mock.calls.map(
        (call) => call[0]?.preferenceCausalSeq,
      )).toEqual(["41", "42"]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("preserves mailbox order when rollback restores multiple preference deltas", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const lowerSeqNewerTimestampWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:lower-seq-newer-timestamp",
      memberId: "member_123",
      occurredAt: "2026-04-27T00:00:05.000Z",
      preferences: {
        personality: {
          humor: 9,
        },
      },
    });
    const higherSeqOlderTimestampWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:higher-seq-older-timestamp",
      memberId: "member_123",
      occurredAt: "2026-04-27T00:00:01.000Z",
      preferences: {
        personality: {
          push: 8,
        },
      },
    });

    try {
      await restoreHostedSystemMailboxCheckpointRollbackState({
        state: {
          pending: [
            createPendingMemberPreferencesItem({
              itemId: "mailbox_item_system_member_preferences_lower_seq",
              laneSeq: "41",
              occurredAt: "2026-04-27T00:00:05.000Z",
              wake: lowerSeqNewerTimestampWake,
            }),
            createPendingMemberPreferencesItem({
              itemId: "mailbox_item_system_member_preferences_higher_seq",
              laneSeq: "42",
              occurredAt: "2026-04-27T00:00:01.000Z",
              wake: higherSeqOlderTimestampWake,
            }),
          ],
        },
        vaultRoot: workspace.vaultRoot,
      });

      const first = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(first?.status, "processed");
      assert.equal(first.itemId, "mailbox_item_system_member_preferences_lower_seq");
      assert.equal(first.item.mailboxLaneSeq, "41");

      const second = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(second?.status, "processed");
      assert.equal(second.itemId, "mailbox_item_system_member_preferences_higher_seq");
      assert.equal(second.item.mailboxLaneSeq, "42");
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "member.preferences.updated:lower-seq-newer-timestamp",
        "member.preferences.updated:higher-seq-older-timestamp",
      ]);
      assert.deepEqual(
        (await readHostedSystemMailboxState(workspace.vaultRoot)).pending,
        [],
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("unblocks a replacement bootstrap when the cancelled wake returns terminal no-send", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-bootstrap-mailbox-");
    const wakeFor = (proposal: string) => {
      const eventId = `game-change:synthetic-game:${proposal}`;
      return buildHostedExecutionAssistantNotificationRequestedWake({
        eventId, memberId: "member_123", occurredAt: FIXED_NOW,
        notification: { instructions: "Ask about this proposal.", responsePolicy: { kind: "require_send" },
          gameChatBootstrap: { gameId: "synthetic-game", eventId },
          route: { channel: "linq", actorId: null, identityId: "member_123", threadId: null,
            threadIsDirect: false, delivery: { kind: "bootstrap", target: "member_123" } } },
      });
    };
    const oldWake = wakeFor("cancelled-proposal"), nextWake = wakeFor("replacement-proposal");
    const prepare = (now: string) => prepareHostedSystemMailboxItemForCheckpoint({
      allowedRouteActions: ["dispatch-assistant-notification"], executionContext: null,
      now: () => now, runtime: createRuntime({}), runtimeEnv: {}, vaultRoot: workspace.vaultRoot,
    });
    try {
      await enqueueHostedSystemMailboxItem({ vaultRoot: workspace.vaultRoot, wake: oldWake,
        item: createResolvedNotificationItem({ id: "bootstrap-old", dedupeKey: oldWake.eventId, laneSeq: "1" }) });
      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(new Error("Temporary model failure before freezing"));
      expect(await prepare(FIXED_NOW)).toMatchObject({ status: "retryable_failed", itemId: "bootstrap-old" });
      await enqueueHostedSystemMailboxItem({ vaultRoot: workspace.vaultRoot, wake: nextWake,
        item: createResolvedNotificationItem({ id: "bootstrap-next", dedupeKey: nextWake.eventId, laneSeq: "2" }) });
      expect(await prepare(FIXED_NOW)).toBeNull();
      // Web's skipped empty reservation yields unavailable. The real engine's
      // recovery maps it to skip; the notification owner returns these no-send
      // metrics (covered separately at both boundaries), not a retryable error.
      mocks.executeHostedMailboxEvent.mockResolvedValue(createAssistantNotificationMailboxMetrics());
      const retryAt = "2026-04-27T00:01:00.000Z";
      expect(await prepare(retryAt)).toMatchObject({ status: "processed", itemId: "bootstrap-old" });
      expect(await prepare(retryAt)).toMatchObject({ status: "processed", itemId: "bootstrap-next" });
      expect((await readHostedSystemMailboxState(workspace.vaultRoot)).pending).toEqual([]);
      expect(mocks.executeHostedMailboxEvent.mock.calls.map(([input]) => input.wake.eventId)).toEqual([
        oldWake.eventId, oldWake.eventId, nextWake.eventId,
      ]);
    } finally { await workspace.cleanup(); }
  });

  it("retries an older preference delta before applying a newer delta", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const olderWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:older-retry",
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      preferences: {
        personality: {
          humor: 8,
        },
      },
    });
    const newerWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:newer-due",
      memberId: "member_123",
      occurredAt: "2026-04-27T00:00:01.000Z",
      preferences: {
        personality: {
          detail: 7,
        },
      },
    });

    try {
      await mkdir(workspace.vaultRoot, { recursive: true });
      await writeFile(path.join(workspace.vaultRoot, VAULT_LAYOUT.metadata), "{}", "utf8");
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          id: "mailbox_item_system_member_preferences_retry_001",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: olderWake,
      });

      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(
        Object.assign(new Error("transient preference failure"), {
          code: "HOSTED_MEMBER_PREFERENCES_TRANSIENT",
        }),
      );
      const failed = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(failed?.status, "retryable_failed");

      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          id: "mailbox_item_system_member_preferences_retry_002",
          laneSeq: "2",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: newerWake,
      });

      const blocked = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(blocked, null);
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "member.preferences.updated:older-retry",
      ]);
      assert.equal(
        await resolveHostedSystemMailboxNextWakeAt({
          allowedRouteActions: ["apply-member-preferences"],
          now: () => FIXED_NOW,
          vaultRoot: workspace.vaultRoot,
        }),
        "2026-04-27T00:01:00.000Z",
      );

      const retried = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(retried?.status, "processed");
      assert.equal(retried.itemId, "mailbox_item_system_member_preferences_retry_001");

      const newer = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(newer?.status, "processed");
      assert.equal(newer.itemId, "mailbox_item_system_member_preferences_retry_002");
      expect(mocks.executeHostedMailboxEvent.mock.calls.map((call) =>
        call[0]?.wake?.eventId
      )).toEqual([
        "member.preferences.updated:older-retry",
        "member.preferences.updated:older-retry",
        "member.preferences.updated:newer-due",
      ]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("replays a canonical preference commit after a mailbox crash without regressing siblings", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const olderWake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:older-cross-lane-retry",
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      preferences: {
        personality: {
          detail: 7,
          humor: 2,
        },
      },
    });

    try {
      await mkdir(workspace.vaultRoot, { recursive: true });
      await writeFile(path.join(workspace.vaultRoot, VAULT_LAYOUT.metadata), "{}", "utf8");
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({
          id: "mailbox_item_system_member_preferences_cross_lane",
          laneSeq: "1",
        }),
        vaultRoot: workspace.vaultRoot,
        wake: olderWake,
      });
      mocks.executeHostedMailboxEvent.mockRejectedValueOnce(
        Object.assign(new Error("transient preference failure"), {
          code: "HOSTED_MEMBER_PREFERENCES_TRANSIENT",
        }),
      );

      const failed = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(failed?.status, "retryable_failed");

      await updateAssistantPreferences({
        causalSeq: "2",
        preferences: {
          personality: {
            humor: 9,
          },
        },
        updatedAt: "2026-04-27T00:00:30.000Z",
        vaultRoot: workspace.vaultRoot,
      });

      mocks.executeHostedMailboxEvent.mockImplementationOnce(async (input) => {
        const { applyHostedMemberPreferences } = await import(
          "../src/hosted-runtime/context.ts"
        );
        await applyHostedMemberPreferences(
          input.vaultRoot,
          olderWake,
          input.preferenceCausalSeq ?? "0",
          input.preferenceAppliedAt,
        );
        throw Object.assign(new Error("crash after canonical preference commit"), {
          code: "HOSTED_MEMBER_PREFERENCES_POST_COMMIT_CRASH",
        });
      });

      const crashed = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => "2026-04-27T00:01:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(crashed?.status, "retryable_failed");
      const afterCrash = await readPreferencesDocument(workspace.vaultRoot);
      assert.deepEqual(afterCrash.assistant?.personality, {
        detail: 7,
        humor: 9,
      });
      assert.equal(afterCrash.updatedAt, "2026-04-27T00:01:00.000Z");
      assert.equal(
        (await readHostedSystemMailboxState(workspace.vaultRoot)).pending.length,
        1,
      );

      mocks.executeHostedMailboxEvent.mockImplementationOnce(async (input) => {
        const { applyHostedMemberPreferences } = await import(
          "../src/hosted-runtime/context.ts"
        );
        await applyHostedMemberPreferences(
          input.vaultRoot,
          olderWake,
          input.preferenceCausalSeq ?? "0",
          input.preferenceAppliedAt,
        );
        return {
          ...createAssistantNotificationMailboxMetrics(),
          mailboxLane: "member-preferences-updated",
        };
      });

      const retried = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => "2026-04-27T00:02:00.000Z",
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });

      assert.equal(retried?.status, "processed");
      const preferences = await readPreferencesDocument(workspace.vaultRoot);
      assert.deepEqual(
        preferences.assistant?.personality,
        {
          detail: 7,
          humor: 9,
        },
      );
      assert.equal(preferences.updatedAt, "2026-04-27T00:01:00.000Z");
      assert.deepEqual(
        (await readHostedSystemMailboxState(workspace.vaultRoot)).pending,
        [],
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it("drains a restored legacy preference item without a causal token", async () => {
    const workspace = await createHostedRuntimeWorkspace("murph-hosted-system-mailbox-");
    const wake = buildHostedExecutionMemberPreferencesUpdatedWake({
      eventId: "member.preferences.updated:legacy-v1",
      memberId: "member_123",
      occurredAt: FIXED_NOW,
      preferences: { personality: { humor: 2 } },
    });

    try {
      await mkdir(workspace.vaultRoot, { recursive: true });
      await writeFile(path.join(workspace.vaultRoot, VAULT_LAYOUT.metadata), "{}", "utf8");
      await updateAssistantPreferences({
        causalOrigin: "turn",
        causalSeq: "0",
        preferences: { personality: { humor: 9 } },
        vaultRoot: workspace.vaultRoot,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedMemberPreferencesItem({ causalSeq: null }),
        vaultRoot: workspace.vaultRoot,
        wake,
      });
      const statePath = path.join(
        resolveAssistantStatePaths(workspace.vaultRoot).assistantStateRoot,
        "hosted-system-mailbox.json",
      );
      const restoredState: {
        value: { pending: Array<Record<string, unknown>> };
      } = JSON.parse(await readFile(statePath, "utf8"));
      delete restoredState.value.pending[0]?.preferenceCausalSeq;
      await writeFile(statePath, `${JSON.stringify(restoredState, null, 2)}\n`, "utf8");
      mocks.executeHostedMailboxEvent.mockImplementationOnce(async (input) => {
        const { applyHostedMemberPreferences } = await import(
          "../src/hosted-runtime/context.ts"
        );
        await applyHostedMemberPreferences(
          input.vaultRoot,
          wake,
          input.preferenceCausalSeq ?? "0",
          input.preferenceAppliedAt,
        );
        return {
          ...createAssistantNotificationMailboxMetrics(),
          mailboxLane: "member-preferences-updated",
        };
      });

      const result = await prepareHostedSystemMailboxItemForCheckpoint({
        allowedRouteActions: ["apply-member-preferences"],
        executionContext: null,
        now: () => FIXED_NOW,
        runtime: createRuntime({}),
        runtimeEnv: {},
        vaultRoot: workspace.vaultRoot,
      });
      assert.equal(result?.status, "processed");
      assert.equal(
        (await readPreferencesDocument(workspace.vaultRoot))
          .assistant?.personality?.humor,
        9,
      );
      assert.deepEqual(
        (await readHostedSystemMailboxState(workspace.vaultRoot)).pending,
        [],
      );
    } finally {
      await workspace.cleanup();
    }
  });
});

function createLegacyUsageReferralNotificationWake(input: {
  eventId: string;
  externalThreadRouteAuthority?: {
    channel: "linq";
    containerMemberId: string;
    threadId: string;
  };
  memberId: string;
  notificationKey: string;
  target: string;
}) {
  return buildHostedExecutionAssistantNotificationRequestedWake({
    eventId: input.eventId,
    memberId: input.memberId,
    notification: {
      deliveryDedupeToken: input.notificationKey,
      deliveryDispatchMode: "queue-only",
      deliveryIdempotencyKey: input.notificationKey,
      ...(input.externalThreadRouteAuthority
        ? {
            externalThreadRouteAuthority:
              input.externalThreadRouteAuthority,
          }
        : {}),
      instructions: "Celebrate the completed referral reward.",
      responsePolicy: { kind: "require_send" },
      route: {
        actorId: "linq-participant",
        channel: "linq",
        delivery: {
          kind: "explicit",
          target: input.target,
        },
        identityId: "direct-identity",
        threadId: "direct-thread",
        threadIsDirect: true,
      },
    },
    occurredAt: FIXED_NOW,
  });
}

async function persistAlreadyImportedNotification(input: {
  eventId: string;
  mailboxItemId: string;
  mailboxLaneSeq: string;
  runtimeState: "restored" | "warm";
  vaultRoot: string;
  wake: ReturnType<typeof createLegacyUsageReferralNotificationWake>;
}): Promise<void> {
  if (input.runtimeState === "warm") {
    await enqueueHostedSystemMailboxItem({
      item: createResolvedNotificationItem({
        dedupeKey: input.eventId,
        id: input.mailboxItemId,
        laneSeq: input.mailboxLaneSeq,
      }),
      vaultRoot: input.vaultRoot,
      wake: input.wake,
    });
  } else {
    await restoreHostedSystemMailboxCheckpointRollbackState({
      state: {
        pending: [
          {
            attemptCount: 0,
            itemId: input.mailboxItemId,
            lastAttemptAt: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            mailboxDedupeKey: input.eventId,
            mailboxLaneSeq: input.mailboxLaneSeq,
            nextAttemptAt: null,
            occurredAt: input.wake.occurredAt,
            postCheckpointRecord: null,
            requestId: null,
            routeAction: "dispatch-assistant-notification",
            status: "pending",
            wake: input.wake,
          },
        ],
      },
      vaultRoot: input.vaultRoot,
    });
  }

  await writeHostedMailboxImportState({
    state: {
      ...createEmptyHostedMailboxImportState(),
      watermarks: {
        conversation: "0",
        system: input.mailboxLaneSeq,
      },
    },
    vaultRoot: input.vaultRoot,
  });
}

function createAssistantNotificationMailboxMetrics() {
  return {
    bootstrapResult: null,
    conversationMetrics: null,
    mailboxLane: "assistant-notification" as const,
    nextWakeAt: null,
    postCheckpointRecord: null,
    redactedLogEntries: [],
  };
}

function createRuntimeWithExternalRouteAuthority(
  assertExternalThreadRouteAuthority: NonNullable<
    HostedRuntimePlatform["effectsPort"]["assertExternalThreadRouteAuthority"]
  >,
): HostedSystemMailboxRuntimeForTest {
  return createRuntime({
    effectsPort: {
      assertExternalThreadRouteAuthority,
      async readRawEmailMessage() {
        return null;
      },
      async sendEmail() {},
    },
  });
}

function createRuntime(
  platformOverrides: Partial<HostedRuntimePlatform>,
): HostedSystemMailboxRuntimeForTest {
  const platform: HostedRuntimePlatform = {
    artifactStore: {
      async get() {
        return null;
      },
      async put() {},
    },
    effectsPort: {
      async readRawEmailMessage() {
        return null;
      },
      async sendEmail() {},
    },
    ...platformOverrides,
  };

  return {
    commitTimeoutMs: null,
    forwardedEnv: {},
    platform,
    platformEnv: {},
    resolvedConfig: createHostedRuntimeResolvedConfig(),
    userEnv: {},
  };
}

function createDeviceSyncPortStub(): NonNullable<HostedRuntimePlatform["deviceSyncPort"]> {
  return {
    async ackDirtyStateProcessed() {
      throw new Error("ackDirtyStateProcessed should not be called");
    },
    async applyUpdates() {
      throw new Error("applyUpdates should not be called");
    },
    async createConnectLink() {
      throw new Error("createConnectLink should not be called");
    },
    async fetchDirtyStates() {
      return {
        hasMore: false,
        items: [],
        nextWakeAt: null,
        userId: "member_123",
      };
    },
    async fetchSnapshot() {
      throw new Error("fetchSnapshot should not be called");
    },
  };
}

function createDeviceSyncCompletionSnapshot(input: {
  connectedAt: string;
  connectionId: string;
  nextReconcileAt: string | null;
  status?: "active" | "disconnected" | "reauthorization_required";
  updatedAt: string;
}) {
  return {
    connections: [{
      connection: {
        accessTokenExpiresAt: null,
        connectedAt: input.connectedAt,
        createdAt: input.connectedAt,
        displayName: "Synthetic device",
        externalAccountId: "synthetic-account",
        id: input.connectionId,
        metadata: {},
        provider: "oura",
        scopes: [],
        status: input.status ?? "active",
        updatedAt: input.updatedAt,
      },
      credential: {
        credentialMetadata: {},
        kind: "none" as const,
      },
      localState: {
        lastErrorCode: null,
        lastErrorMessage: null,
        lastSyncCompletedAt: FIXED_NOW,
        lastSyncErrorAt: null,
        lastSyncStartedAt: FIXED_NOW,
        lastWebhookAt: null,
        nextReconcileAt: input.nextReconcileAt,
      },
    }],
    generatedAt: FIXED_NOW,
    nextCursor: null,
    userId: "member_123",
  };
}

function createDeviceSyncCompletionRecordingItem(input: {
  itemId: string;
  retainedWake: ReturnType<typeof buildHostedExecutionDeviceSyncWake>;
  retryAt: string;
}): HostedSystemMailboxPendingItem {
  return {
    attemptCount: 1,
    itemId: input.itemId,
    lastAttemptAt: FIXED_NOW,
    lastErrorCode: null,
    lastErrorMessage: null,
    mailboxDedupeKey: input.retainedWake.eventId,
    mailboxLaneSeq: "1",
    nextAttemptAt: null,
    occurredAt: FIXED_NOW,
    postCheckpointRecord: {
      kind: "device-sync.dirty-processed-batch",
      records: [],
      retainMailboxItemUntil: input.retryAt,
      retainedWake: input.retainedWake,
    },
    requestId: null,
    routeAction: "run-device-sync-wake",
    status: "recording",
    wake: input.retainedWake,
  };
}

function createResolvedNotificationItem(overrides: Partial<{
  dedupeKey: string;
  id: string;
  laneSeq: string;
  occurredAt: string;
}> = {}): HostedMailboxResolvedImportItem {
  const occurredAt = overrides.occurredAt ?? FIXED_NOW;
  const item: HostedMailboxItem = {
    createdAt: occurredAt,
    dedupeKey:
      overrides.dedupeKey
      ?? "assistant.notification.requested:openai-billing",
    expiresAt: null,
    id: overrides.id ?? "mailbox_item_system_notification",
    kind: "assistant.notification.requested",
    lane: "system",
    laneSeq: overrides.laneSeq ?? "1",
    occurredAt,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: occurredAt,
    userId: "member_123",
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: null,
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "dispatch-assistant-notification",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}

function createGroupContextHandoffWake(seed: string, occurredAt = FIXED_NOW) {
  const eventId =
    `assistant.notification.requested:group-context-handoff:${seed.repeat(64)}`;
  return buildHostedExecutionAssistantNotificationRequestedWake({
    eventId,
    memberId: "member_123",
    notification: {
      deliveryDedupeToken: eventId,
      deliveryDispatchMode: "queue-only",
      deliveryIdempotencyKey: eventId,
      externalThreadRouteAuthority: {
        accountLookupKey: "account_synthetic",
        channel: "linq",
        containerMemberId: "member_123",
        threadId: "thread_synthetic",
      },
      groupContextHandoff: {
        membershipId: "membership_synthetic",
        originAssistantInputId: `ain_${seed.repeat(32)}`,
      },
      instructions: "Use bounded synthetic context.",
      notificationPromptProfile: "context-handoff",
      responsePolicy: { kind: "require_send" },
      route: {
        actorId: null,
        channel: "linq",
        delivery: { kind: "thread", target: "thread_synthetic" },
        identityId: "identity_synthetic",
        threadId: "thread_synthetic",
        threadIsDirect: false,
      },
    },
    occurredAt,
  });
}

function createResolvedAssistantAskCompletionItem(overrides: Partial<{
  dedupeKey: string;
  id: string;
  laneSeq: string;
  occurredAt: string;
  requestId: string;
}> = {}): HostedMailboxResolvedImportItem {
  const item: HostedMailboxItem = {
    createdAt: FIXED_NOW,
    dedupeKey: overrides.dedupeKey ?? "aask_done_system_internal",
    expiresAt: null,
    id: overrides.id ?? "mailbox_item_system_assistant_ask_completed",
    kind: "assistant.ask.completed",
    lane: "system",
    laneSeq: overrides.laneSeq ?? "1",
    occurredAt: overrides.occurredAt ?? FIXED_NOW,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: FIXED_NOW,
    userId: "member_group_runtime",
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: overrides.requestId ?? "aask_req_system_internal",
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "continue-assistant-ask",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}

function createResolvedMemberPreferencesItem(overrides: Partial<{
  causalSeq: string | null;
  id: string;
  laneSeq: string;
}> = {}): HostedMailboxResolvedImportItem {
  const item: HostedMailboxItem = {
    causalSeq: overrides.causalSeq === undefined
      ? (overrides.laneSeq ?? "1")
      : overrides.causalSeq,
    createdAt: FIXED_NOW,
    dedupeKey: "member.preferences.updated:member_123",
    expiresAt: null,
    id: overrides.id ?? "mailbox_item_system_member_preferences",
    kind: "member.preferences.updated",
    lane: "system",
    laneSeq: overrides.laneSeq ?? "1",
    occurredAt: FIXED_NOW,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: FIXED_NOW,
    userId: "member_123",
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: null,
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "apply-member-preferences",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}

function createPendingMemberPreferencesItem(input: {
  itemId: string;
  laneSeq: string;
  occurredAt: string;
  wake: HostedSystemMailboxPendingItem["wake"];
}): HostedSystemMailboxPendingItem {
  return {
    attemptCount: 0,
    itemId: input.itemId,
    lastAttemptAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    mailboxDedupeKey: "member.preferences.updated:member_123",
    mailboxLaneSeq: input.laneSeq,
    nextAttemptAt: null,
    occurredAt: input.occurredAt,
    postCheckpointRecord: null,
    requestId: null,
    routeAction: "apply-member-preferences",
    status: "pending",
    wake: input.wake,
  };
}

function createResolvedActivationItem(): HostedMailboxResolvedImportItem {
  const item: HostedMailboxItem = {
    createdAt: FIXED_NOW,
    dedupeKey: "member.activated:bootstrap-before-maintenance",
    expiresAt: null,
    id: "mailbox_item_system_activation",
    kind: "member.activated",
    lane: "system",
    laneSeq: "1",
    occurredAt: FIXED_NOW,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: FIXED_NOW,
    userId: "member_123",
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: null,
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "apply-member-activation",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}

function createResolvedMemberChannelsItem(input: {
  id: string;
  laneSeq: string;
}): HostedMailboxResolvedImportItem {
  const item: HostedMailboxItem = {
    createdAt: FIXED_NOW,
    dedupeKey: `member.channels.updated:${input.laneSeq}`,
    expiresAt: null,
    id: input.id,
    kind: "member.channels.updated",
    lane: "system",
    laneSeq: input.laneSeq,
    occurredAt: FIXED_NOW,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: FIXED_NOW,
    userId: "member_123",
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: null,
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "apply-member-channels-update",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}

function createResolvedRuntimeControlItem(
  overrides: Partial<Pick<
    HostedMailboxItem,
    "dedupeKey" | "id" | "kind" | "laneSeq"
  >> = {},
): HostedMailboxResolvedImportItem {
  const item: HostedMailboxItem = {
    createdAt: FIXED_NOW,
    dedupeKey: "runtime-control:manual",
    expiresAt: null,
    id: "mailbox_item_system_runtime_control",
    kind: "runtime.manual-requested",
    lane: "system",
    laneSeq: "1",
    occurredAt: FIXED_NOW,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: FIXED_NOW,
    userId: "member_123",
    ...overrides,
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: null,
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "apply-runtime-control-request",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}

function createResolvedDeviceSyncItem(overrides: Partial<{
  dedupeKey: string;
  id: string;
  laneSeq: string;
  occurredAt: string;
}> = {}): HostedMailboxResolvedImportItem {
  const item: HostedMailboxItem = {
    createdAt: FIXED_NOW,
    dedupeKey: overrides.dedupeKey ?? "device-sync.wake:yield",
    expiresAt: null,
    id: overrides.id ?? "mailbox_item_system_device_sync",
    kind: "device-sync.wake",
    lane: "system",
    laneSeq: overrides.laneSeq ?? "1",
    occurredAt: overrides.occurredAt ?? FIXED_NOW,
    payloadBytes: 64,
    payloadInlineCiphertext: "ciphertext",
    payloadRef: null,
    payloadSchema: "murph.hosted-mailbox-item.v1",
    updatedAt: FIXED_NOW,
    userId: "member_123",
  };

  return {
    item,
    payload: {
      payloadCiphertext: "ciphertext",
      payloadSchema: "murph.hosted-mailbox-payload.v1",
      requestId: null,
      source: "inline",
      status: "resolved",
    },
    route: {
      action: "run-device-sync-wake",
      advanceProgress: true,
      itemRef: {
        id: item.id,
        kind: item.kind,
        lane: item.lane,
        laneSeq: item.laneSeq,
      },
      state: "route",
    },
  };
}
