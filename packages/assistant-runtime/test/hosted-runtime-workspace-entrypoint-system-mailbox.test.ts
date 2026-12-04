import {
  createWorkspaceRunRequest,
  TEST_NOW,
  TEST_USER_ID,
  createBrowserVaultReplicaRef,
  createSnapshotFixtureRef,
  createAssistantAskRequestedWake,
  createConsentedMemberAssistantAskRequestedWake,
  createDeferred,
  createDeviceSyncResolvedConfig,
  createDeviceSyncSystemWakeForMailboxItem,
  createEmptyDeviceSyncPort,
  createMailboxItem,
  createMailboxPort,
  createOperatorTaskAssistantAskRequestedWake,
  createPlatform,
  createResolvedAssistantAskSystemMailboxItem,
  createResolvedDeviceSyncSystemMailboxItem,
  createResolvedRuntimeControlSystemMailboxItem,
  createSnapshotDeviceSyncPort,
  buildJunctionSleepFixtureResponse,
  createVaultSnapshotBundle,
  createWorkspacePort,
  createWorkspaceRuntimeJobInput,
  createWorkspaceSnapshotV2Ref,
  createWorkspaceState,
  enqueueDeviceSyncSystemMailboxItemForTest,
  enqueuePendingEffectsSystemMailboxItemForTest,
  mocks,
  readCapturedRuntimePhaseLogs,
  readCheckpointConversationWatermark,
  removeTempRoot,
  requireEventIndex,
  runHostedWorkspaceRuntimeJobInProcess,
  stageAssistantInputEventForMailboxItem,
  stagePendingLinqAssistantInputForMailboxItem,
  withRealTimeout,
  writeSyntheticAssistantAutoReplyTerminalEvidence,
  writeMailboxImportStateFile,
} from "./hosted-runtime-workspace-entrypoint.harness.ts";

import {
  parseHostedWorkspaceCheckpointRequest,
  parseHostedWorkspaceInvocationResult,
  parseHostedRuntimeLogRequest,
} from "@murphai/hosted-execution/parsers";

import {
  drainHostedRuntimeLogWritesBestEffort,
} from "../src/hosted-runtime/runtime-logs.ts";

import assert from "node:assert/strict";
import { listCanonicalEntities } from "@murphai/query";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  addMeal,
  findEventByExternalRef,
  initializeVault,
  applyCanonicalWriteBatch,
  patchAutomation,
  runCanonicalWrite,
  showAutomation,
  upsertAutomation,
} from "@murphai/core";
import {
  buildHostedExecutionAssistantNotificationRequestedWake,
  buildHostedExecutionDailyMetricReportedWake,
  buildHostedExecutionGroupJournalFactRecordedWake,
  buildHostedExecutionMemberActionRequestedWake,
  buildHostedExecutionMemberChannelsUpdatedWake,
  buildHostedExecutionRuntimeControlWake,
  type HostedExecutionWake,
} from "@murphai/hosted-execution";
import { clinicalChangeDeliveryKey, CLINICAL_REPLY_DEFERRED } from "@murphai/hosted-execution/clinical-records-boundary";
import { HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON } from "@murphai/hosted-execution/orchestration-control";
import {
  HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
  type HostedVaultShareDeliverRequest,
} from "@murphai/hosted-execution/vault-share";
import {
  createAssistantOutboxIntent,
  ensureAutomaticMealCloseoutAutomation,
  getAssistantCronStatus,
  MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
  listAssistantOutboxIntents,
  markAssistantOutboxIntentSentById,
  saveAssistantOutboxIntent,
  type RunAssistantAutomationPassInput,
} from "@murphai/assistant-engine";
import {
  resolveAssistantStatePaths,
  sha256HostedBundleHex,
  listPendingAssistantRuntimeIssueRecords,
  restoreHostedBundleRoots,
  writePendingAssistantRuntimeIssueRecord,
} from "@murphai/runtime-state/node";
import {
  HOSTED_MAILBOX_PAYLOAD_SCHEMA,
  type HostedMailboxFetchRequest,
  type HostedMailboxItem,
  type HostedRuntimeLogRequest,
  type HostedWorkspaceCheckpointRequest,
  type HostedWorkspaceCheckpointResponse,
  type HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";
import {
  buildHostedWorkspaceSnapshotV2Aad,
  HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
  HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";
import {
  isHostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/parsers";
import { describe, expect, test, vi } from "vitest";
import * as hostedExecution from "@murphai/hosted-execution";
import {
  createCoalescingRuntimeWakeSignal,
} from "../src/hosted-runtime.ts";
import {
  runHostedWorkspaceAssistantPhase,
} from "../src/hosted-runtime/workspace-assistant-phase.ts";
import {
  createHostedWorkspaceRuntimeBridgeJobOptions,
  type HostedWorkspaceSnapshotArchiveBuilder,
} from "../src/hosted-runtime/snapshot-bridge.ts";
import {
  writeHostedWorkspaceCleanCheckpointMarkerBestEffort,
} from "../src/hosted-runtime/workspace-restore.ts";
import {
  createEmptyHostedMailboxImportState,
  readHostedMailboxImportState,
} from "../src/hosted-runtime/mailbox-state.ts";
import type {
  HostedMailboxResolvedImportItem,
} from "../src/hosted-runtime/mailbox-import.ts";
import {
  enqueueHostedSystemMailboxItem,
  prepareHostedSystemMailboxItemForCheckpoint,
} from "../src/hosted-runtime/system-mailbox.ts";
import {
  importHostedReportedDailyMetricMailboxItem,
} from "../src/hosted-runtime/reported-daily-metric-import.ts";
import {
  findNextHostedSystemMailboxQueueItem,
  isHostedSystemMailboxModelFreeExactNotificationItem,
  readHostedSystemMailboxState,
  updateHostedSystemMailboxState,
} from "../src/hosted-runtime/system-mailbox-state.ts";
import {
  type HostedRuntimeDeviceSyncPort,
  type HostedRuntimeWorkspacePort,
  type HostedRuntimeWorkspaceSnapshotPort,
} from "../src/hosted-runtime-contracts.ts";

describe("hosted workspace runtime entrypoint", () => {test("reads workspace, imports mailbox prefix, snapshots through the semantic checkpoint builder, and checkpoints", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const events: string[] = [];
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const items = [
      createMailboxItem({}),
    ];
    const workspacePort = createWorkspacePort({
      checkpointRequests,
      events,
      workspace: createWorkspaceState({ version: "0" }),
    });
    const mailboxPort = createMailboxPort({ events, items });
    const imported: Array<{ id: string; route: string }> = [];
    const importContextMilestones: unknown[] = [];
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    runtimeWakeSignal.notify({
      notifiedAtEpochMs: 1_777_000_000_075,
      orchestration: {
        activeFenceObservedAtEpochMs: 1_777_000_000_060,
        activeFenceTargetWasPriorVersion: false,
        activeWakeAccepted: true,
        activeWakeFinishedAtEpochMs: 1_777_000_000_075,
        activeWakeStartedAtEpochMs: 1_777_000_000_065,
        triggeredByWebDirect: true,
      },
    });

    try {
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_workspace_entrypoint",
            budget: {
              maxMailboxItems: 10,
            },
            leaseGeneration: "7",
          },
        }),
        {
          async createCheckpointSnapshot(snapshotInput) {
            const state = await readHostedMailboxImportState({ vaultRoot });
            events.push(`snapshot:${state.watermarks.conversation}`);
            assert.equal(await readCheckpointConversationWatermark(snapshotInput, vaultRoot), "1");
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "a".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item, context) {
            imported.push({
              id: item.item.id,
              route: item.route.action,
            });
            events.push(`import:${item.item.id}`);
            // Snapshot at call time: the milestone object is shared and mutated
            // by the runtime across the post-restore phase-breakdown rebuild.
            importContextMilestones.push(structuredClone(context?.latencyMilestones ?? null));
            return { status: "imported" };
          },
          // Incoming container-side milestones: the post-restore rebuild must
          // PRESERVE the dispatch sub-object alongside the rebuilt restore/boot
          // (a dropped dispatch here previously killed the instrumentation
          // end-to-end despite valid headers and a valid parser).
          latencyMilestones: {
            phaseBreakdown: {
              schemaVersion: 1,
              orchestration: {
                activeFenceObservedAtEpochMs: 1_776_999_999_910,
                activeFenceTargetWasPriorVersion: true,
                activeWakeAccepted: false,
                activeWakeElapsedMs: 20,
                activeWakeFinishedAtEpochMs: 1_776_999_999_940,
                activeWakeFoundNoActiveChild: true,
                activeWakeStartedAtEpochMs: 1_776_999_999_920,
                freshStartInvocationAcceptedAtEpochMs: 1_776_999_999_990,
                freshStartRequestedAtEpochMs: 1_776_999_999_900,
                replacedStaleFence: true,
                replacementFenceClearElapsedMs: 5,
                replacementFenceClearedAtEpochMs: 1_776_999_999_950,
                replacementFenceClearStartedAtEpochMs: 1_776_999_999_945,
                triggeredByWebDirect: false,
              },
              dispatch: {
                invokeReceivedAtEpochMs: 1_777_000_000_000,
                containerEnsureReadyStartedAtEpochMs: 1_777_000_000_050,
              },
              boot: { nodeStartupMs: 4321 },
            },
            runnerJobAcceptedAt: "2026-04-27T00:00:00.100Z",
          },
          platform: createPlatform({
            mailboxPort,
            workspacePort,
          }),
          runtimeWakeSignal,
          vaultRoot,
        });
      assert.deepEqual(events, [
        "workspace.read",
        "mailbox.fetch",
        "import:mailbox_item_entrypoint_001",
        "snapshot:1",
        "workspace.checkpoint",
      ]);
      assert.deepEqual(imported, [
        {
          id: "mailbox_item_entrypoint_001",
          route: "import-conversation-message",
        },
      ]);
      expect(importContextMilestones).toEqual([
        expect.objectContaining({
          phaseBreakdown: expect.objectContaining({
            schemaVersion: 1,
            orchestration: {
              activeFenceObservedAtEpochMs: 1_776_999_999_910,
              activeFenceTargetWasPriorVersion: true,
              activeWakeAccepted: false,
              activeWakeElapsedMs: 20,
              activeWakeFinishedAtEpochMs: 1_776_999_999_940,
              activeWakeFoundNoActiveChild: true,
              activeWakeStartedAtEpochMs: 1_776_999_999_920,
              freshStartInvocationAcceptedAtEpochMs: 1_776_999_999_990,
              freshStartRequestedAtEpochMs: 1_776_999_999_900,
              replacedStaleFence: true,
              replacementFenceClearElapsedMs: 5,
              replacementFenceClearedAtEpochMs: 1_776_999_999_950,
              replacementFenceClearStartedAtEpochMs: 1_776_999_999_945,
              triggeredByWebDirect: false,
            },
            dispatch: {
              invokeReceivedAtEpochMs: 1_777_000_000_000,
              containerEnsureReadyStartedAtEpochMs: 1_777_000_000_050,
            },
            boot: expect.objectContaining({
              nodeStartupMs: 4321,
              restoreWasCold: expect.any(Boolean),
            }),
            wake: expect.objectContaining({
              runtimeWakeNotifiedAtEpochMs: 1_777_000_000_075,
              foregroundWaitResolvedAtEpochMs: expect.any(Number),
              foregroundImportStartedAtEpochMs: expect.any(Number),
            }),
          }),
          runnerJobAcceptedAt: "2026-04-27T00:00:00.100Z",
          runtimePhaseStartedAt: expect.any(String),
          workspaceRestoreDoneAt: expect.any(String),
        }),
      ]);
      assert.deepEqual(checkpointRequests.map((request) => request.reason), [
        "idle_shutdown",
      ]);
      assert.deepEqual(result, {
        nextWakeAt: null,
        redactedStatus: {
          hostedMailboxBlockedCount: 0,
          hostedMailboxConversationImportedSeq: "1",
          hostedMailboxFetchedCount: 1,
          hostedMailboxImportedCount: 1,
          hostedMailboxRetryableBlockedCount: 0,
          hostedMailboxSystemFirstPendingDiagnostics: null,
          hostedMailboxSystemFirstPendingClassifierFailures: null,
          hostedMailboxSystemFirstPendingSeq: null,
          hostedMailboxSystemHandledThroughSeq: "0",
          hostedMailboxSystemImportedSeq: "0",
          hostedMailboxSystemModelFreeWakeAt: null,
          hostedMailboxSystemModelFreeWakeVersion: "1",
          hostedMailboxSystemDeviceSyncContinuationSeqs: [],
        },
        status: "idle",
      });
    } finally {
      await removeTempRoot(vaultRoot);
    }
  });

  test("exports pending assistant runtime issues after an idle checkpoint", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const events: string[] = [];
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const exportedIssueIds: string[] = [];
    const exportedIssues: unknown[] = [];
    const issueRecord = {
      component: "assistant.codex-action",
      details: {
        actionKind: "command.execution",
        durationMsBucket: "lt_1s",
        exitCode: 1,
        outputBytesBucket: "0",
      },
      environment: "hosted" as const,
      errorCode: "CODEX_COMMAND_EXIT_NONZERO",
      fingerprint: "abcdef123456abcdef123456",
      issueId: "ari_0123456789abcdef_abcdef123456abcdef123456",
      issueKind: "tool_error" as const,
      occurredAt: "2026-04-27T00:00:00.000Z",
      operation: "command.execution",
      phase: "provider_turn" as const,
      releaseSha: "0123456789abcdef0123456789abcdef01234567",
      runtimeAttemptId:
        "runtime-write-e2cfcf20-f792-4133-b40b-3f381b371dda",
      runtimeName: "cloudflare-hosted-runner",
      schema: "murph.assistant-runtime-issue.v1" as const,
      severity: "warning" as const,
      summary: "Codex command execution failed during provider turn.",
      surface: null,
    };

    try {
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });

      await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_issue_export",
            budget: {
              maxMailboxItems: 10,
            },
            leaseGeneration: "7",
          },
        }),
        {
          async createCheckpointSnapshot(snapshotInput) {
            events.push("snapshot");
            assert.equal(await readCheckpointConversationWatermark(snapshotInput, vaultRoot), "1");
            assert.deepEqual(
              (await listPendingAssistantRuntimeIssueRecords({ vault: vaultRoot }))
                .map((record) => record.issueId),
              [issueRecord.issueId],
            );
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "b".repeat(64),
                size: 256,
              }),
            };
          },
          async importItem() {
            events.push("import");
            await writePendingAssistantRuntimeIssueRecord({
              record: issueRecord,
              vault: vaultRoot,
            });
            return { status: "imported" };
          },
          platform: createPlatform({
            events,
            issueExportPort: {
              async recordIssues(issues) {
                events.push("issue.export");
                exportedIssues.push(...issues);
                const issueIds = issues.map((issue) => {
                  const issueId = (issue as { issueId?: unknown }).issueId;
                  if (typeof issueId !== "string") {
                    throw new Error("expected exported issue id");
                  }
                  return issueId;
                });
                exportedIssueIds.push(...issueIds);
                return {
                  issueIds,
                  recorded: issues.length,
                };
              },
            },
            mailboxPort: createMailboxPort({
              events,
              items: [
                createMailboxItem({
                  id: "mailbox_item_issue_export_001",
                  laneSeq: "1",
                }),
              ],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({ version: "0" }),
            }),
          }),
          vaultRoot,
        },
      );

      assert.deepEqual(checkpointRequests.map((request) => request.reason), [
        "idle_shutdown",
      ]);
      assert.deepEqual(exportedIssueIds, [issueRecord.issueId]);
      assert.deepEqual(exportedIssues, [issueRecord]);
      assert.ok(
        events.indexOf("snapshot") < events.indexOf("workspace.checkpoint"),
        "workspace checkpoint should commit the dirty workspace snapshot before telemetry",
      );
      assert.ok(
        events.indexOf("workspace.checkpoint") < events.indexOf("issue.export"),
        "issue export should run after the durable workspace checkpoint",
      );
      assert.deepEqual(await listPendingAssistantRuntimeIssueRecords({ vault: vaultRoot }), []);
    } finally {
      await removeTempRoot(vaultRoot);
    }
  });

  test("imports system bootstrap before initial conversation import for cold vaults", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const events: string[] = [];
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const imported: string[] = [];
    const assistantWorkspaceVersions: string[] = [];
    let bootstrapImported = false;
    mocks.prepareHostedCodexAssistantProcess.mockClear();
    mocks.cancelPendingWarmCodexPreinitialization.mockClear();

    const conversationItem = createMailboxItem({
      id: "mailbox_item_entrypoint_image_only_001",
    });
    const systemItem = createMailboxItem({
      id: "mailbox_item_entrypoint_member_activated_001",
      kind: "member.activated",
      lane: "system",
      laneSeq: "1",
    });

    try {
      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_cold_conversation_bootstrap",
            budget: {
              maxMailboxItems: 10,
            },
            leaseGeneration: "7",
          },
        }),
        {
          async createCheckpointSnapshot(snapshotInput) {
            assert.equal(snapshotInput.reason, "idle_shutdown");
            assert.equal(await readCheckpointConversationWatermark(snapshotInput, vaultRoot), "1");
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "c".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item, context) {
            imported.push(`${item.item.lane}:${item.item.kind}`);
            if (item.item.kind === "member.activated") {
              await initializeVault({ createdAt: TEST_NOW, vaultRoot });
              bootstrapImported = true;
              return { status: "imported" };
            }

            assert.equal(bootstrapImported, true);
            context?.onConversationInputStaged?.("linq");
            return {
              assistantInputId: await stageAssistantInputEventForMailboxItem({
                item: item.item,
                vaultRoot,
              }),
              status: "imported",
            };
          },
          platform: createPlatform({
            mailboxPort: createMailboxPort({
              events,
              fetchRequests,
              items: [conversationItem, systemItem],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({ version: "0" }),
            }),
          }),
          async runAssistantPhase(input) {
            const workspaceVersion = input.workspace?.version ?? "missing";
            assistantWorkspaceVersions.push(workspaceVersion);
            assert.equal(
              typeof input.workspace?.redactedStatus?.hostedCanonicalWriteReceiptLogSha256,
              workspaceVersion === "1" ? "string" : "undefined",
            );
            assert.equal(input.initialMailboxImport.state.watermarks.system, "1");
            assert.equal(input.initialMailboxImport.state.watermarks.conversation, "1");
            return {
              progressed: false,
              redactedStatus: {
                hostedAssistantProgressed: false,
              },
            };
          },
          vaultRoot,
        },
      );

      assert.deepEqual(fetchRequests.map((request) => request.lanes.map((lane) => lane.lane)), [
        ["system", "conversation"],
      ]);
      assert.deepEqual(imported, [
        "system:member.activated",
        "conversation:conversation.message",
      ]);
      assert.deepEqual(assistantWorkspaceVersions, ["1"]);
      assert.deepEqual(checkpointRequests.map((request) => request.reason), [
        "canonical_runtime_commit",
        "idle_shutdown",
      ]);
      assert.deepEqual(
        checkpointRequests.map((request) => request.expectedWorkspaceVersion),
        ["0", "1"],
      );
      assert.equal(
        checkpointRequests[0]?.redactedStatus?.hostedMailboxSystemImportedSeq,
        "1",
      );
      assert.equal(
        checkpointRequests[0]?.redactedStatus?.hostedMailboxConversationImportedSeq,
        "1",
      );
      assert.equal(
        typeof checkpointRequests[0]?.redactedStatus?.hostedCanonicalWriteReceiptLogSha256,
        "string",
      );
      assert.match(checkpointRequests[0]?.nextWakeAt ?? "", /^\d{4}-\d{2}-\d{2}T/u);
      assert.equal(checkpointRequests[0]?.nextWakeReason, "assistant");
      assert.equal(checkpointRequests[1]?.nextWakeAt, checkpointRequests[0]?.nextWakeAt);
      assert.equal(checkpointRequests[1]?.nextWakeReason, "assistant");
      assert.equal(result.nextWakeAt, checkpointRequests[0]?.nextWakeAt);
      assert.equal(result.nextWakeReason, "assistant");
      assert.equal(result.status, "scheduled");
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(
        mocks.cancelPendingWarmCodexPreinitialization.mock.calls.length,
        0,
      );
    } finally {
      await removeTempRoot(vaultRoot);
    }
  });

  test.each([
    {
      expectedStatus: "idle" as const,
      expectedWakeReason: null,
      initialWakeAt: null,
      initialWakeReason: null,
      name: "terminal system import does not invent assistant work",
      retrySecondItem: false,
    },
    {
      expectedStatus: "scheduled" as const,
      expectedWakeReason: "alarm",
      initialWakeAt: "2099-04-27T00:05:00.000Z",
      initialWakeReason: "alarm",
      name: "terminal system import preserves the committed wake",
      retrySecondItem: false,
    },
    {
      expectedStatus: "scheduled" as const,
      expectedWakeReason: "mailbox",
      initialWakeAt: null,
      initialWakeReason: null,
      name: "terminal system import preserves its mailbox retry",
      retrySecondItem: true,
    },
  ])("canonical checkpoint: $name", async (scenario) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const mailboxItems = [
      createMailboxItem({
        id: "mailbox_item_terminal_system_import",
        kind: "meal-photo.captured",
        lane: "system",
        laneSeq: "1",
      }),
      ...(scenario.retrySecondItem
        ? [createMailboxItem({
            id: "mailbox_item_retryable_system_import",
            kind: "meal-photo.captured",
            lane: "system",
            laneSeq: "2",
          })]
        : []),
    ];

    try {
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput(),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "d".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item) {
            if (item.item.laneSeq === "2") {
              return {
                reasonCode: "synthetic_retryable_system_import",
                retryable: true,
                status: "blocked" as const,
              };
            }
            await runCanonicalWrite({
              mutate: async ({ batch }) => {
                await batch.stageTextWrite(
                  "bank/terminal-system-import.md",
                  "terminal system import\n",
                );
              },
              occurredAt: TEST_NOW,
              operationType: "hosted_terminal_system_import_test",
              summary: "Persist terminal system mailbox import",
              vaultRoot,
            });
            return { status: "imported" as const };
          },
          platform: createPlatform({
            mailboxPort: createMailboxPort({
              events,
              items: mailboxItems,
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                nextWakeAt: scenario.initialWakeAt,
                nextWakeReason: scenario.initialWakeReason,
                version: "0",
              }),
            }),
          }),
          vaultRoot,
        },
      );

      const canonicalCheckpoint = checkpointRequests.find(
        (request) => request.reason === "canonical_runtime_commit",
      );
      assert.ok(canonicalCheckpoint);
      assert.equal(
        typeof canonicalCheckpoint.redactedStatus?.hostedCanonicalWriteReceiptLogSha256,
        "string",
      );
      assert.equal(canonicalCheckpoint.redactedStatus?.hostedMailboxSystemImportedSeq, "1");
      assert.equal(canonicalCheckpoint.nextWakeReason, scenario.expectedWakeReason);
      if (scenario.expectedWakeReason === "mailbox") {
        assert.match(canonicalCheckpoint.nextWakeAt ?? "", /^\d{4}-\d{2}-\d{2}T/u);
      } else {
        assert.equal(canonicalCheckpoint.nextWakeAt, scenario.initialWakeAt);
      }
      assert.equal(checkpointRequests.at(-1)?.nextWakeAt, canonicalCheckpoint.nextWakeAt);
      assert.equal(checkpointRequests.at(-1)?.nextWakeReason, scenario.expectedWakeReason);
      assert.equal(result.nextWakeAt, canonicalCheckpoint.nextWakeAt);
      assert.equal(result.nextWakeReason ?? null, scenario.expectedWakeReason);
      assert.equal(result.status, scenario.expectedStatus);
    } finally {
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode checkpoints the imported meal automation before cleaning staging", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const imported: string[] = [];
    mocks.prepareHostedCodexAssistantProcess.mockClear();
    mocks.cancelPendingWarmCodexPreinitialization.mockClear();
    const mealPhotoItem = createMailboxItem({
      dedupeKey: "meal-photo:system-mailbox-only",
      id: "mailbox_item_system_mailbox_only_meal",
      kind: "meal-photo.captured",
      lane: "system",
      laneSeq: "1",
    });

    try {
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_only",
            processingMode: "system_mailbox",
          },
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "f".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item) {
            imported.push(`${item.item.lane}:${item.item.kind}`);
            const photoStagingDir = await mkdtemp(path.join(tmpdir(), "murph-meal-photo-"));
            try {
              const photoPath = path.join(photoStagingDir, "synthetic-meal.jpg");
              await writeFile(photoPath, "synthetic meal photo");
              await addMeal({
                externalRef: {
                  resourceId: "synthetic-system-mailbox-meal-photo",
                  resourceType: "photo",
                  system: "meal-photo-capture",
                },
                occurredAt: TEST_NOW,
                photoPath,
                source: "device",
                vaultRoot,
              });
            } finally {
              await removeTempRoot(photoStagingDir);
            }
            await ensureAutomaticMealCloseoutAutomation({
              defaultRoute: {
                channel: "linq",
                deliverySource: null,
                deliveryTarget: null,
                identityId: null,
                participantId: null,
                threadId: "linq_home_thread",
                threadIsDirect: true,
              },
              routeValidationProfile: "hosted",
              vaultRoot,
            });
            return {
              afterCheckpoint: async () => {
                events.push("meal-photo.delete");
                return {
                  attachmentEvidenceUpdated: null,
                  kind: "meal_photo_cleanup" as const,
                  projectionUpdated: null,
                  reasonCode: "meal_photo.deleted",
                  status: "succeeded" as const,
                };
              },
              reasonCode: "meal_photo.imported",
              status: "imported",
            };
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            mailboxPort: createMailboxPort({
              events,
              fetchRequests,
              items: [
                mealPhotoItem,
                createMailboxItem({
                  id: "mailbox_item_system_mailbox_only_conversation",
                }),
              ],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox processing must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      assert.deepEqual(
        fetchRequests.map((request) => request.lanes.map((lane) => lane.lane)),
        [["system"]],
      );
      assert.deepEqual(imported, ["system:meal-photo.captured"]);
      const importCheckpoint = checkpointRequests
        .slice()
        .reverse()
        .find((request) =>
          request.redactedStatus?.hostedMailboxSystemImportedSeq === "1"
        );
      assert.equal(
        importCheckpoint?.redactedStatus?.hostedMailboxSystemImportedSeq,
        "1",
      );
      assert.equal(
        importCheckpoint?.redactedStatus?.hostedMailboxConversationImportedSeq,
        "0",
      );
      const cronStatus = await getAssistantCronStatus(vaultRoot, {
        turnEnvironment: {
          currentWorkingDirectory: null,
          env: {
            MURPH_HOSTED_RUNTIME_PROCESS: "1",
            VAULT: vaultRoot,
          },
        },
      });
      assert.ok(cronStatus.nextRunAt);
      assert.ok(importCheckpoint?.nextWakeAt);
      assert.equal(importCheckpoint?.nextWakeReason, "assistant");
      assert.equal(result.nextWakeAt, importCheckpoint?.nextWakeAt);
      assert.equal(result.nextWakeReason, "assistant");
      assert.equal(result.status, "scheduled");
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(
        mocks.cancelPendingWarmCodexPreinitialization.mock.calls.length,
        0,
      );
      assert.ok(
        requireEventIndex(events, "workspace.checkpoint")
          < requireEventIndex(events, "meal-photo.delete"),
        JSON.stringify(events),
      );
      await expect(showAutomation({
        automationId: MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID,
        vaultRoot,
      })).resolves.toMatchObject({
        schedule: {
          kind: "dailyLocal",
          localTime: "21:00",
        },
        status: "active",
      });
    } finally {
      await removeTempRoot(vaultRoot);
    }
  });

  test.each(["current", "source_changed", "expired", "old_generation"] as const)(
    "system mailbox device-sync respects %s Browser Vault freshness without new mailbox rows",
    async (replicaState) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const refreshImplementation =
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.getMockImplementation();
    const staleAssistantWakeAt = "2026-04-26T23:59:59.000Z";
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:already-imported",
      id: "mailbox_item_system_mailbox_device_already_imported",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      assert.ok(mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime);
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
        mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime,
      );
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } = await import(
        "@murphai/contracts/browser-vault"
      );
      const { hashHostedBrowserVaultReplicaSources } = await import(
        "../src/hosted-runtime/browser-vault-replica.ts"
      );
      const source = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      const publishedReplicaRef = {
        byteLength: 128,
        dataVersion: "browser-data-current",
        generatedAt: TEST_NOW,
        generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
        keyId: "browser-vault-replica:synthetic",
        objectKey: "users/browser-vault-replicas/member-synthetic/current.json",
        replicaSchema: "murph.browser-vault-replica" as const,
        runtimeRootKeyId: "udrk:runtime:synthetic",
        schema: "murph.hosted-browser-vault-replica-ref.v1" as const,
        sourceBundleHash: source.hash,
      };
      const browserVaultReplicaRef = {
        ...publishedReplicaRef,
        generatedAt: replicaState === "expired" ? "2026-04-25T00:00:00.000Z" : TEST_NOW,
        generation: replicaState === "old_generation" ? 1 : publishedReplicaRef.generation,
        sourceBundleHash: replicaState === "source_changed" ? "a".repeat(64) : source.hash,
      };
      const writeReplica = vi.fn(async ({ replica }: { replica: unknown }) => ({
        ...publishedReplicaRef,
        byteLength: Buffer.byteLength(JSON.stringify(replica), "utf8"),
      }));
      const publishReplica = vi.fn(async () => ({
        published: true as const,
        workspace: createWorkspaceState({ browserVaultReplicaRef: publishedReplicaRef }),
      }));
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_already_imported_device",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot(snapshotInput) {
            events.push(`snapshot:${snapshotInput.reason}`);
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "b".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Already-imported system mailbox work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            browserVaultReplicaPort: { write: writeReplica, publishRef: publishReplica },
            deviceSyncPort,
            mailboxPort: createMailboxPort({
              events,
              fetchRequests,
              items: [],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              checkpointWorkspace: (request) => createWorkspaceState({
                browserVaultReplicaRef,
                nextWakeAt: request.nextWakeAt ?? null,
                nextWakeReason: request.nextWakeReason ?? null,
                nextDefaultProcessingWakeAt: request.nextDefaultProcessingWakeAt ?? null,
                nextDefaultProcessingWakeReason: request.nextDefaultProcessingWakeReason ?? null,
                redactedStatus: request.redactedStatus ?? null,
                snapshotRef: request.snapshotRef,
                systemMailboxProgressGeneration: request.systemMailboxProgressGeneration,
                version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
              }),
              workspace: createWorkspaceState({
                browserVaultReplicaRef,
                nextWakeAt: staleAssistantWakeAt,
                nextWakeReason: "assistant",
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox device-sync must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      assert.deepEqual(
        fetchRequests.map((request) => request.lanes.map((lane) => lane.lane)),
        [["system"], ["system"]],
      );
      assert.equal(fetchRequests[0]?.lanes[0]?.importedSeq, "1");
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(mocks.prepareHostedCodexRuntimeEnvironment.mock.calls.length, 0);
      assert.equal(
        mocks.cancelPendingWarmCodexPreinitialization.mock.calls.length,
        0,
      );
      assert.equal(checkpointRequests.at(-1)?.nextWakeAt, null);
      assert.equal(checkpointRequests.at(-1)?.nextWakeReason, null);
      assert.ok(checkpointRequests.length > 0);
      assert.equal(
        checkpointRequests.every((request) =>
          request.systemMailboxProgressGeneration === "0"
        ),
        true,
      );
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.equal(result.status, "idle");
      assert.equal(result.nextWakeAt, null);
      assert.equal(result.nextWakeReason ?? null, null);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      expect(mocks.refreshHostedBrowserVaultReplicaFromRuntime).toHaveBeenCalledTimes(1);
      const expectedPublications = replicaState === "current" ? 0 : 1;
      expect(writeReplica).toHaveBeenCalledTimes(expectedPublications);
      expect(publishReplica).toHaveBeenCalledTimes(expectedPublications);
      await expect(mocks.refreshHostedBrowserVaultReplicaFromRuntime.mock.results[0]?.value)
        .resolves.toMatchObject({
          status: replicaState === "current" ? "skipped_current" : "published",
        });
    } finally {
      if (refreshImplementation) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(refreshImplementation);
      }
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each(["handled progress", "model-free wake"])("system mailbox mode converges restored %s exactly once without new mailbox rows", async (projection) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const previousStdIoLogSetting = process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
    let snapshotOrdinal = 0;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = "1";
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      let currentWorkspace = createWorkspaceState({
        redactedStatus: {
          hostedMailboxBlockedCount: 0,
          hostedMailboxConversationImportedSeq: "0",
          hostedMailboxFetchedCount: 0,
          hostedMailboxImportedCount: 0,
          hostedMailboxRetryableBlockedCount: 0,
          hostedMailboxSystemHandledThroughSeq: "1",
          hostedMailboxSystemImportedSeq: "1",
        },
        snapshotRef: restoredWorkspace.snapshotRef,
        version: "0",
      });
      const workspacePort: HostedRuntimeWorkspacePort = {
        async checkpoint(request) {
          events.push("workspace.checkpoint");
          checkpointRequests.push(request);
          currentWorkspace = createWorkspaceState({
            inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
            nextDefaultProcessingWakeAt:
              request.nextDefaultProcessingWakeAt ?? null,
            nextDefaultProcessingWakeReason:
              request.nextDefaultProcessingWakeReason ?? null,
            nextWakeAt: request.nextWakeAt ?? null,
            nextWakeReason: request.nextWakeReason ?? null,
            redactedStatus: request.redactedStatus ?? null,
            snapshotRef: request.snapshotRef,
            systemMailboxProgressGeneration:
              request.systemMailboxProgressGeneration ?? null,
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
          });
          return {
            checkpointed: true,
            workspace: currentWorkspace,
          };
        },
        async read() {
          events.push("workspace.read");
          return {
            fetchedAt: TEST_NOW,
            workspace: currentWorkspace,
          };
        },
      };
      const runSystemMailboxPass = async (attemptId: string) =>
        await runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: {
              assistantExecutionBlocked: true,
              attemptId,
              processingMode: "system_mailbox",
              workspaceVersion: currentWorkspace.version,
            },
            resolvedConfig: createDeviceSyncResolvedConfig(),
          }),
          {
            async createCheckpointSnapshot() {
              snapshotOrdinal += 1;
              const snapshot = await createVaultSnapshotBundle({
                vaultRoot,
              });
              artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
              return { snapshotRef: snapshot.snapshotRef };
            },
            async importItem() {
              throw new Error("Restored system mailbox progress must not import a new row.");
            },
            platform: createPlatform({
              artifactBytesByHash,
              deviceSyncPort,
              mailboxPort: createMailboxPort({
                events,
                fetchRequests,
                items: [],
              }),
              workspacePort,
            }),
            async runAssistantPhase() {
              throw new Error("System mailbox progress convergence must not enter assistant phase.");
            },
            vaultRoot,
          },
        );

      await runSystemMailboxPass(
        "attempt_synthetic_system_mailbox_progress_convergence_stabilize",
      );
      checkpointRequests.length = 0;
      events.length = 0;
      fetchRequests.length = 0;
      currentWorkspace = {
        ...currentWorkspace,
        redactedStatus: {
          ...currentWorkspace.redactedStatus,
          hostedMailboxSystemHandledThroughSeq: projection === "handled progress" ? "0" : "1",
          hostedMailboxSystemImportedSeq: "1",
        },
      };

      if (projection === "model-free wake") {
        delete currentWorkspace.redactedStatus!.hostedMailboxSystemModelFreeWakeAt;
        delete currentWorkspace.redactedStatus!.hostedMailboxSystemModelFreeWakeVersion;
      }

      const firstResult = await runSystemMailboxPass(
        "attempt_synthetic_system_mailbox_progress_convergence_first",
      );

      assert.equal(firstResult.status, "idle");
      assert.equal(
        checkpointRequests.length,
        1,
        JSON.stringify({
          events,
          checkpoints: checkpointRequests.map((request) => ({
            handled: request.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
            imported: request.redactedStatus?.hostedMailboxSystemImportedSeq,
            nextWakeAt: request.nextWakeAt,
            nextWakeReason: request.nextWakeReason,
          })),
        }),
      );
      assert.equal(
        checkpointRequests[0]?.redactedStatus?.hostedMailboxSystemImportedSeq,
        "1",
      );
      assert.equal(
        checkpointRequests[0]?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.equal(checkpointRequests[0]?.redactedStatus?.hostedMailboxSystemModelFreeWakeAt, null);
      assert.equal(checkpointRequests[0]?.redactedStatus?.hostedMailboxSystemModelFreeWakeVersion,
        currentWorkspace.version);
      assert.equal(checkpointRequests[0]?.nextWakeAt, null);
      assert.equal(checkpointRequests[0]?.nextWakeReason, null);
      const repairCheckpointLog = readCapturedRuntimePhaseLogs({
        attemptId: "attempt_synthetic_system_mailbox_progress_convergence_first",
        spy: consoleInfo,
      }).find((entry) =>
        entry.details.runtimePhase === "workspace.checkpoint.idle_shutdown"
        && entry.details.runtimePhaseStatus === "done"
        && entry.details.restoredSystemMailboxProgressAheadAtCheckpoint === true
      );
      assert.equal(repairCheckpointLog?.details.checkpointed, true);
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 0);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(mocks.prepareHostedCodexRuntimeEnvironment.mock.calls.length, 0);

      const secondResult = await runSystemMailboxPass(
        "attempt_synthetic_system_mailbox_progress_convergence_aligned",
      );

      assert.equal(secondResult.status, "idle");
      assert.equal(checkpointRequests.length, 1);
      assert.deepEqual(
        fetchRequests.map((request) => request.lanes.map((lane) => lane.lane)),
        [["system"], ["system"]],
      );
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);

      for (const [scenario, importedSeq, handledThroughSeq] of [
        ["canonical_ahead", "2", "2"],
        ["crossed", "2", "0"],
        ["missing_imported", null, "1"],
        ["malformed_handled", "1", "01"],
      ] as const) {
        const redactedStatus = { ...currentWorkspace.redactedStatus };
        delete redactedStatus.hostedMailboxSystemHandledThroughSeq;
        delete redactedStatus.hostedMailboxSystemImportedSeq;
        if (importedSeq !== null) {
          redactedStatus.hostedMailboxSystemImportedSeq = importedSeq;
        }
        if (handledThroughSeq !== null) {
          redactedStatus.hostedMailboxSystemHandledThroughSeq = handledThroughSeq;
        }
        currentWorkspace = {
          ...currentWorkspace,
          redactedStatus,
        };

        const attemptId =
          `attempt_synthetic_system_mailbox_progress_convergence_${scenario}`;
        const result = await runSystemMailboxPass(attemptId);

        assert.equal(result.status, "idle", scenario);
        assert.equal(checkpointRequests.length, 1, scenario);
        assert.equal(
          readCapturedRuntimePhaseLogs({ attemptId, spy: consoleInfo }).some((entry) =>
            entry.details.restoredSystemMailboxProgressAheadAtCheckpoint === true
          ),
          false,
          scenario,
        );
      }
    } finally {
      if (previousStdIoLogSetting === undefined) {
        delete process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
      } else {
        process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = previousStdIoLogSetting;
      }
      consoleInfo.mockRestore();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each(["maintenance", "maintenance-due", "covered-schedule", "covered-schedules"])("checkpoints independent work behind a transferred device retry (%s)", async (kind) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-independent-maintenance-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const handledThrough = kind === "covered-schedules" ? "4" : "2";
    const events: string[] = [];
    const retryAt = kind === "maintenance-due" ? TEST_NOW
      : new Date(Date.parse(TEST_NOW) + 86_400_000).toISOString();
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:retained-independent", id: "retained_independent",
      kind: "device-sync.wake", lane: "system", laneSeq: "1",
    });
    const maintenance = createMailboxItem({
      dedupeKey: "runtime.maintenance-requested:independent", id: "maintenance_independent",
      kind: kind.startsWith("maintenance") ? "runtime.maintenance-requested" : "device-sync.wake",
      lane: "system", laneSeq: "2",
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(TEST_NOW));
    try {
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncSystemMailboxItem(deviceItem), vaultRoot,
        wake: { connectionId: "device_connection_independent", eventId: deviceItem.dedupeKey,
          expectedConnectedAt: TEST_NOW, kind: "device-sync.wake", occurredAt: TEST_NOW,
          provider: "junction", reason: "reconcile_due", userId: TEST_USER_ID,
          hint: { nextReconcileAt: retryAt, jobs: [{ availableAt: retryAt, dedupeKey: "future_history", kind: "resource",
            maxAttempts: 1, payload: { resource: "sleep", resourceCategory: "summary", sourceProviderSlug: "whoop_v2" }, priority: 30 }] } },
      });
      await updateHostedSystemMailboxState(vaultRoot, (state) => ({ pending: state.pending.map(
        (item) => ({ ...item, deviceSyncContinuationOwner: true, attemptCount: 1,
          lastAttemptAt: TEST_NOW, nextAttemptAt: retryAt }),
      ) }));
      const retainedBefore = (await readHostedSystemMailboxState(vaultRoot)).pending[0];
      await enqueueHostedSystemMailboxItem({
        item: kind.startsWith("maintenance") ? createResolvedRuntimeControlSystemMailboxItem(maintenance)
          : createResolvedDeviceSyncSystemMailboxItem(maintenance), vaultRoot,
        wake: kind.startsWith("maintenance") ? { eventId: maintenance.dedupeKey, kind: "runtime.maintenance-requested",
          occurredAt: TEST_NOW, userId: TEST_USER_ID }
          : { connectionId: "device_connection_independent", eventId: maintenance.dedupeKey,
            expectedConnectedAt: TEST_NOW, kind: "device-sync.wake", occurredAt: TEST_NOW,
            provider: "junction", reason: "reconcile_due", userId: TEST_USER_ID,
            hint: { nextReconcileAt: TEST_NOW } },
      });
      if (kind === "covered-schedules") {
        for (const seq of ["3", "4"]) {
          const hint = createMailboxItem({
            dedupeKey: `device-sync.wake:covered-${seq}`,
            id: `covered_schedule_${seq}`,
            kind: "device-sync.wake",
            lane: "system",
            laneSeq: seq,
          });
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncSystemMailboxItem(hint),
            vaultRoot,
            wake: {
              connectionId: "device_connection_independent",
              eventId: hint.dedupeKey,
              expectedConnectedAt: TEST_NOW,
              kind: "device-sync.wake",
              occurredAt: TEST_NOW,
              provider: "junction",
              reason: "reconcile_due",
              userId: TEST_USER_ID,
              hint: { nextReconcileAt: TEST_NOW },
            },
          });
        }
      }
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = handledThrough;
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restored = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const artifactBytesByHash = new Map([[restored.hash, restored.bytes]]);
      let currentWorkspace = createWorkspaceState({ snapshotRef: restored.snapshotRef, version: "0" });
      let snapshotOrdinal = 0;
      const baseWorkspacePort = createWorkspacePort({ checkpointRequests, events, workspace: currentWorkspace });
      const runPass = async () => await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({ request: { assistantExecutionBlocked: true,
          attemptId: "attempt_independent_maintenance", processingMode: "system_mailbox",
          workspaceVersion: currentWorkspace.version }, resolvedConfig: createDeviceSyncResolvedConfig() }),
        { async createCheckpointSnapshot() {
            const snapshot = await createVaultSnapshotBundle({
              vaultRoot,
            });
            artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
            return { snapshotRef: snapshot.snapshotRef };
          },
          async importItem() { throw new Error("Already imported"); },
          platform: createPlatform({ artifactBytesByHash,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: { ...baseWorkspacePort,
              async read() { return { fetchedAt: TEST_NOW, workspace: currentWorkspace }; },
              async checkpoint(request) {
                const response = await baseWorkspacePort.checkpoint(request);
                currentWorkspace = response.workspace;
                return response;
              },
            } }),
          async runAssistantPhase() { throw new Error("Model-free maintenance cannot run the assistant"); }, vaultRoot },
      );
      const result = await runPass();
      if (kind === "maintenance-due") {
        // Both families run. Without an injected device port, the due device
        // attempt retains its existing bounded retry while maintenance completes.
        assert.equal(result.nextWakeAt, "2026-04-27T00:00:30.000Z");
        const pending = (await readHostedSystemMailboxState(vaultRoot)).pending;
        assert.equal(pending.length, 2);
        assert.deepEqual(pending.find((item) => item.itemId === deviceItem.id), {
          ...retainedBefore, attemptCount: 2, consecutiveFailureCount: 1,
          lastErrorCode: "HOSTED_SYSTEM_MAILBOX_AMBIGUOUS",
          lastErrorMessage: "Hosted device-sync control-plane sync requires a configured hosted device-sync control-plane port.",
          nextAttemptAt: "2026-04-27T00:01:00.000Z",
        });
        assert.equal(pending.find((item) => item.mailboxDedupeKey === "device-sync.wake:dense-raw-retention")?.nextAttemptAt,
          "2026-04-27T00:00:30.000Z");
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, handledThrough);
        return;
      }
      assert.equal(result.nextWakeAt, retryAt);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, [retainedBefore]);
      assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, handledThrough);
      assert.deepEqual(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemDeviceSyncContinuationSeqs, ["1"]);
      const checkpointCount = checkpointRequests.length;
      const restoredResult = await runPass();
      assert.equal(restoredResult.nextWakeAt, retryAt);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, [retainedBefore]);
      assert.equal(currentWorkspace.redactedStatus?.hostedMailboxSystemHandledThroughSeq, handledThrough);
      assert.equal(checkpointRequests.length, checkpointCount);
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each(["covered", "during_checkpoint", "during_publication", "equal", "manual", "new_epoch", "other_connection", "after_bound", "budget", "foreground_fetch", "abort_fetch", "checkpoint_failure", "followup_failure"] as const)("system mailbox completion imports one bounded late device prefix: %s", async (scenario) => {
    const timingLog = vi.spyOn(hostedExecution, "emitHostedExecutionStructuredLog");
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const events: string[] = [];
    const remoteItems: HostedMailboxItem[] = [];
    const connectionId = "device_sync_connection_completion_tail";
    const cadenceAt = "2026-04-27T06:00:00.000Z";
    const retryAt = "2026-04-28T00:00:00.000Z";
    const futureJobs = [{ availableAt: retryAt, dedupeKey: "synthetic-future-resource",
      kind: "resource" as const, maxAttempts: 1, priority: 30,
      payload: { resource: "sleep", resourceCategory: "summary", sourceProviderSlug: "whoop_v2", objectId: "synthetic-future-sleep" } }];
    const owner = createMailboxItem({
      dedupeKey: "device-sync.wake:completion-tail-owner", id: "mailbox_completion_tail_owner",
      kind: "device-sync.wake", lane: "system", laneSeq: "1",
    });
    const makeScheduledItem = (seq: string) => createMailboxItem({
      dedupeKey: `device-sync:scheduled-reconcile:v3:${connectionId}:${TEST_NOW}:${TEST_NOW}:${seq}`,
      id: `mailbox_completion_tail_${seq}`, kind: "device-sync.wake", lane: "system", laneSeq: seq,
    });
    const lateItem = makeScheduledItem(scenario === "budget" ? "3" : "2");
    let canonicalNextReconcileAt = TEST_NOW;
    let lateArrived = false;
    let effectsFinished = 0;
    let snapshotCount = 0;
    let failureEnabled = true;
    let tailFetchInterrupted = false;
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const abortController = new AbortController();
    const baseDeviceSyncPort = createSnapshotDeviceSyncPort({ connectionId, nextReconcileAt: TEST_NOW });
    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      ...baseDeviceSyncPort,
      async fetchSnapshot(request) {
        const snapshot = await baseDeviceSyncPort.fetchSnapshot(request);
        for (const entry of snapshot.connections) entry.localState.nextReconcileAt = canonicalNextReconcileAt;
        return snapshot;
      },
      async applyUpdates(request) {
        for (const update of request.updates) {
          if (typeof update.localState?.nextReconcileAt === "string") {
            canonicalNextReconcileAt = update.localState.nextReconcileAt;
            if (scenario === "during_publication" && canonicalNextReconcileAt === cadenceAt && !lateArrived) {
              remoteItems.push(lateItem); lateArrived = true;
            }
          }
        }
        return { appliedAt: TEST_NOW, userId: TEST_USER_ID, updates: request.updates.map((update) => ({
          connection: null, connectionId: update.connectionId, status: "updated" as const,
          tokenUpdate: "unchanged" as const, writeUpdate: "applied" as const,
        })) };
      },
    };
    const providerFetch = vi.fn(async (request: string | URL | Request) => {
      const pathname = new URL(request instanceof Request ? request.url : String(request)).pathname;
      if (!lateArrived && scenario !== "during_checkpoint" && scenario !== "during_publication") { remoteItems.push(lateItem); lateArrived = true; }
      return new Response(JSON.stringify(pathname.includes("/user/providers/")
        ? { providers: [{ slug: "whoop_v2", name: "WHOOP", status: "connected", resource_availability: { sleep: true, activity: true, workouts: true } }] }
        : { sleep: [], activity: [], workouts: [] }), {
        headers: { "content-type": "application/json" }, status: 200,
      });
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", providerFetch);
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncSystemMailboxItem(owner), vaultRoot,
        wake: { connectionId, eventId: owner.dedupeKey, expectedConnectedAt: TEST_NOW,
          hint: { jobs: futureJobs, nextReconcileAt: TEST_NOW }, kind: "device-sync.wake",
          occurredAt: TEST_NOW, provider: "junction", reason: "reconcile_due", userId: TEST_USER_ID },
      });
      await updateHostedSystemMailboxState(vaultRoot, (state) => ({ pending: state.pending.map((item) => ({
        ...item, attemptCount: 1, deviceSyncContinuationOwner: true, lastAttemptAt: TEST_NOW, nextAttemptAt: TEST_NOW,
      })) }));
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      if (scenario === "budget") remoteItems.push(makeScheduledItem("2"));
      const restoredWorkspace = await createVaultSnapshotBundle({ vaultRoot });
      const artifactBytesByHash = new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]);
      let currentWorkspace = createWorkspaceState({ snapshotRef: restoredWorkspace.snapshotRef, version: "0" });
      const baseWorkspacePort = createWorkspacePort({ checkpointRequests, events, workspace: currentWorkspace });
      const baseMailboxPort = createMailboxPort({ events, fetchRequests, items: remoteItems });
      const runPass = () => runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({ request: {
          attemptId: "attempt_synthetic_completion_tail", processingMode: "system_mailbox", workspaceVersion: currentWorkspace.version,
          ...(scenario === "budget" ? { budget: { maxMailboxItems: 1 } } : {}),
        }, resolvedConfig: createDeviceSyncResolvedConfig() }),
        {
          async createCheckpointSnapshot() {
            snapshotCount += 1;
            if (failureEnabled && ((scenario === "checkpoint_failure" && snapshotCount === 1)
              || (scenario === "followup_failure" && snapshotCount === 2))) {
              throw new Error("Synthetic completion checkpoint failure");
            }
            if (scenario === "during_checkpoint" && snapshotCount === 1 && !lateArrived) {
              remoteItems.push(lateItem); lateArrived = true;
            }
            if (scenario === "after_bound" && snapshotCount === 2 && lateArrived && !remoteItems.some((item) => item.laneSeq === "3")) {
              remoteItems.push(makeScheduledItem("3"));
            }
            const snapshot = await createVaultSnapshotBundle({ vaultRoot });
            artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
            return { snapshotRef: snapshot.snapshotRef };
          },
          async importItem(item) {
            const scheduledAt = scenario === "equal" ? cadenceAt : TEST_NOW;
            await enqueueHostedSystemMailboxItem({
              item: createResolvedDeviceSyncSystemMailboxItem(item.item), vaultRoot,
              wake: { connectionId: scenario === "other_connection" ? "device_sync_connection_other" : connectionId,
                eventId: item.item.dedupeKey,
                expectedConnectedAt: scenario === "new_epoch" ? "2026-04-26T00:00:00.000Z" : TEST_NOW,
                hint: scenario === "manual" ? { reason: "manual_reconcile", occurredAt: TEST_NOW }
                  : { nextReconcileAt: scheduledAt, occurredAt: TEST_NOW },
                kind: "device-sync.wake", occurredAt: TEST_NOW, provider: "junction", reason: "reconcile_due", userId: TEST_USER_ID },
            });
            return { status: "imported", reasonCode: "device_sync.queued", afterCheckpoint: async () => {
              assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemImportedSeq, "2");
              effectsFinished += 1;
              return { kind: "inbox_projection", projectionUpdated: false, attachmentEvidenceUpdated: false, status: "succeeded", reasonCode: null };
            } };
          },
          platform: createPlatform({ artifactBytesByHash, deviceSyncPort,
            mailboxPort: { ...baseMailboxPort, async fetch(request, context) {
              if (request.requestId.endsWith(":system-mailbox-completion-tail")
                && (scenario === "foreground_fetch" || scenario === "abort_fetch")) {
                if (scenario === "abort_fetch") abortController.abort(new Error("Synthetic tail abort"));
                else runtimeWakeSignal.notify({ notifiedAtEpochMs: Date.now(), requestedProcessingMode: "default" });
                assert.ok(context?.signal);
                await new Promise<void>((resolve) => {
                  if (context?.signal?.aborted) resolve();
                  else context?.signal?.addEventListener("abort", () => resolve(), { once: true });
                });
                tailFetchInterrupted = true;
                context?.signal.throwIfAborted();
              }
              return await baseMailboxPort.fetch(request);
            } },
            workspacePort: { ...baseWorkspacePort,
              async read() { return { fetchedAt: TEST_NOW, workspace: currentWorkspace }; },
              async checkpoint(request) {
                const response = await baseWorkspacePort.checkpoint(request);
                currentWorkspace = response.workspace;
                return response;
              },
            },
          }),
          runtimeWakeSignal,
          signal: abortController.signal,
          async runAssistantPhase() { throw new Error("Completion tail must not start assistant work."); },
          vaultRoot,
        },
      );
      if (scenario === "abort_fetch" || scenario === "checkpoint_failure" || scenario === "followup_failure") {
        await assert.rejects(runPass(), /Synthetic (tail abort|completion checkpoint failure)/u);
        assert.equal(lateArrived, true);
        if (scenario === "abort_fetch") {
          assert.equal(tailFetchInterrupted, true);
          assert.equal(effectsFinished, 0);
          return;
        }
        assert.equal(effectsFinished, 0, "late import effects wait for the final covering checkpoint");
        assert.equal(canonicalNextReconcileAt, scenario === "followup_failure" ? cadenceAt : TEST_NOW);
        failureEnabled = false;
        await rm(vaultRoot, { recursive: true, force: true });
        await mkdir(vaultRoot, { recursive: true });
        await runPass();
        const recovered = (await readHostedSystemMailboxState(vaultRoot)).pending;
        assert.ok(recovered.some((item) => item.itemId === owner.id));
        const recoveredOwner = recovered.find((item) => item.itemId === owner.id);
        assert.deepEqual(recoveredOwner?.wake.kind === "device-sync.wake" ? recoveredOwner.wake.hint?.jobs : null,
          futureJobs.map((job) => ({ ...job, attempts: 0 })));
        assert.equal(currentWorkspace.redactedStatus?.hostedMailboxSystemImportedSeq, "2");
        if (scenario === "followup_failure") {
          assert.equal(providerFetch.mock.calls.length, 3, "restored recording must not rerun admitted device work");
          assert.equal(effectsFinished, 1, "restored import progress must not repeat effects");
          assert.equal(recovered.length, 1, "recovered recording compacts the checkpointed late request");
        }
        return;
      }
      const result = await runPass();
      if (scenario === "foreground_fetch") {
        assert.equal(tailFetchInterrupted, true);
        assert.equal(effectsFinished, 0);
        assert.equal(result.redactedStatus?.hostedMailboxSystemImportedSeq, "1");
        assert.equal(remoteItems.at(-1)?.laneSeq, "2");
        return;
      }
      const returnTiming = timingLog.mock.results.map((entry) => entry.value)
        .find((entry) => entry?.message === "Hosted system mailbox return timing.");
      assert.ok(returnTiming);
      assert.equal(typeof returnTiming.details?.totalMs, "number");
      for (const field of ["totalMs", "completionTailImportMs", "checkpointMs"]) {
        const value = returnTiming.details?.[field];
        if (value === undefined) continue;
        assert.ok(typeof value === "number" && Number.isInteger(value) && value >= 0, field);
      }
      assert.equal(typeof returnTiming.details?.checkpointStage,
        returnTiming.details?.checkpointMs === undefined ? "undefined" : "string");
      assert.equal(lateArrived, true);
      assert.equal(providerFetch.mock.calls.length, 3, "one Junction summary pass plus source authority and historical status reads");
      assert.equal(canonicalNextReconcileAt, cadenceAt);
      assert.equal(effectsFinished, 1, "each imported prefix finishes effects once after checkpoint");
      assert.equal(result.redactedStatus?.hostedMailboxSystemImportedSeq, "2");
      assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemImportedSeq, "2");
      const pending = (await readHostedSystemMailboxState(vaultRoot)).pending;
      const retained = pending.find((item) => item.itemId === owner.id);
      assert.ok(retained);
      assert.deepEqual(retained.wake.kind === "device-sync.wake" ? retained.wake.hint?.jobs : null,
        futureJobs.map((job) => ({ ...job, attempts: 0 })));
      const uncovered = ["equal", "manual", "new_epoch", "other_connection"].includes(scenario);
      assert.deepEqual(pending.filter((item) => item.itemId !== owner.id).map((item) => item.itemId), uncovered ? [lateItem.id] : []);
      assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, uncovered ? "1" : "2");
      assert.equal(fetchRequests.filter((request) => request.lanes.some((lane) => lane.lane === "system")).length, 2);
      if (scenario === "after_bound" || scenario === "budget") {
        assert.equal(remoteItems.at(-1)?.laneSeq, "3", "unread work remains durable for owner-release reconciliation");
      }
      if (scenario === "budget") assert.equal(result.status, "budget_exhausted");
      if (scenario === "covered" || scenario === "during_checkpoint" || scenario === "during_publication") {
        await rm(vaultRoot, { recursive: true, force: true });
        await mkdir(vaultRoot, { recursive: true });
        const restored = await runPass();
        assert.equal(providerFetch.mock.calls.length, 3);
        assert.equal(effectsFinished, 1);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, pending);
        assert.equal(restored.redactedStatus?.hostedMailboxSystemImportedSeq, "2");
      }
    } finally {
      timingLog.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each(["none", "superseded", "equal", "deferred", "connected", "manual"])("system mailbox retains only necessary device work across restore (schedule: %s)", async (schedule) => {
    const retainedRetry = schedule !== "none";
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const connectionId = "device_sync_connection_webhook_dirty";
    const retryAt = new Date(Date.parse(TEST_NOW) + 24 * 60 * 60_000).toISOString();
    const scheduledAt = schedule === "superseded" || schedule === "deferred"
      ? new Date(Date.parse(TEST_NOW) - 60_000).toISOString()
      : TEST_NOW;
    let canonicalNextReconcileAt = TEST_NOW;
    const futureJobs = [{ availableAt: retryAt, dedupeKey: "synthetic-future-resource",
      kind: "resource" as const, maxAttempts: 1, priority: 30,
      payload: { resource: "sleep", resourceCategory: "summary", sourceProviderSlug: "whoop_v2", objectId: "synthetic-retained-sleep", windowStart: retryAt, windowEnd: new Date(Date.parse(retryAt) + 86_400_000).toISOString() } }];
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:webhook-dirty",
      id: "mailbox_item_system_mailbox_device_webhook_dirty",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const baseDeviceSyncPort = createSnapshotDeviceSyncPort({
      connectionId,
      nextReconcileAt: TEST_NOW,
    });
    let fetchDirtyStatesCalls = 0;
    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      ...baseDeviceSyncPort,
      async fetchSnapshot(request) {
        const snapshot = await baseDeviceSyncPort.fetchSnapshot(request);
        for (const entry of snapshot.connections) {
          entry.localState.nextReconcileAt = canonicalNextReconcileAt;
        }
        return snapshot;
      },
      async applyUpdates(request) {
        for (const update of request.updates) {
          if (typeof update.localState?.nextReconcileAt === "string") {
            canonicalNextReconcileAt = update.localState.nextReconcileAt;
          }
        }
        return {
          appliedAt: request.occurredAt ?? new Date().toISOString(),
          updates: request.updates.map((update) => ({
            connection: null, connectionId: update.connectionId, status: "updated" as const,
            tokenUpdate: "unchanged" as const, writeUpdate: "applied" as const,
          })),
          userId: TEST_USER_ID,
        };
      },
      async fetchDirtyStates() {
        fetchDirtyStatesCalls += 1;
        return {
          hasMore: false,
          items: [],
          nextWakeAt: null,
          userId: TEST_USER_ID,
        };
      },
    };
    const providerPaths: string[] = [];
    const providerFetch = vi.fn(async (request: string | URL | Request) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      const pathname = url.pathname;
      providerPaths.push(url.href);
      const body = buildJunctionSleepFixtureResponse(pathname,
        url.searchParams.get("start_date") === "2026-04-26T00:30:00.000Z" ? {
          id: "synthetic-new-sleep", start: "2026-04-26T00:30:00.000Z", end: "2026-04-26T07:30:00.000Z",
          updated_at: "2026-04-26T08:00:00.000Z",
        } : undefined);
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" }, status: 200,
      });
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", providerFetch);
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncSystemMailboxItem(deviceItem),
        vaultRoot,
        wake: {
          connectionId,
          eventId: deviceItem.dedupeKey,
          expectedConnectedAt: TEST_NOW,
          hint: {
            occurredAt: TEST_NOW,
            reason: "webhook_dirty_transition",
            ...(retainedRetry ? { jobs: futureJobs, nextReconcileAt: TEST_NOW } : {}),
          },
          kind: "device-sync.wake",
          occurredAt: TEST_NOW,
          provider: "junction",
          reason: "webhook_hint",
          userId: TEST_USER_ID,
        },
      });
      if (retainedRetry) {
        await updateHostedSystemMailboxState(vaultRoot, (state) => ({
          pending: state.pending.map((item) => ({ ...item, attemptCount: 1,
            deviceSyncContinuationOwner: true, lastAttemptAt: TEST_NOW, nextAttemptAt: retryAt })),
        }));
        for (const [index, reason] of ([schedule === "connected" ? "connected" : "reconcile_due", "webhook_hint"] as const).entries()) {
          const queuedItem = createMailboxItem({
            dedupeKey: reason === "reconcile_due"
              ? `device-sync:scheduled-reconcile:v3:${connectionId}:${TEST_NOW}:${scheduledAt}`
              : `device-sync.wake:synthetic-queued-${index}`,
            id: `mailbox_synthetic_queued_${index}`,
            kind: "device-sync.wake", lane: "system", laneSeq: String(index + 2),
          });
          await enqueueHostedSystemMailboxItem({
            item: createResolvedDeviceSyncSystemMailboxItem(queuedItem), vaultRoot,
            wake: { connectionId, eventId: queuedItem.dedupeKey, expectedConnectedAt: TEST_NOW,
              kind: "device-sync.wake", occurredAt: reason === "reconcile_due" ? scheduledAt : TEST_NOW,
              ...(reason === "reconcile_due" ? { hint: { nextReconcileAt: scheduledAt, occurredAt: scheduledAt } } : {}),
              ...(reason === "reconcile_due" && schedule === "manual"
                ? { hint: { reason: "manual_reconcile", occurredAt: TEST_NOW } } : {}),
              ...(reason === "connected" ? { hint: { scopes: ["read:sleep"], jobs: [{
                dedupeKey: "synthetic-new-source-job", kind: "resource" as const,
                payload: { resource: "sleep", resourceCategory: "summary", sourceProviderSlug: "whoop_v2", objectId: "synthetic-new-sleep", windowStart: "2026-04-26T00:30:00.000Z", windowEnd: "2026-04-26T07:30:00.000Z" },
              }] } } : {}),
              provider: "junction", reason, userId: TEST_USER_ID },
          });
        }
      }
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = retainedRetry ? "3" : "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      if (schedule === "deferred") {
        await updateHostedSystemMailboxState(vaultRoot, (state) => ({
          pending: state.pending.map((item) => ({ ...item, nextAttemptAt: retryAt })),
        }));
      }
      if (schedule === "connected" || schedule === "manual") {
        const preempted = await prepareHostedSystemMailboxItemForCheckpoint({
          allowedRouteActions: ["run-device-sync-wake"],
          now: () => TEST_NOW,
          runtime: {
            commitTimeoutMs: null, forwardedEnv: {}, platformEnv: {}, userEnv: {},
            resolvedConfig: createDeviceSyncResolvedConfig(),
            platform: createPlatform({ deviceSyncPort, mailboxPort: null, workspacePort: null }),
          },
          runtimeEnv: {}, shouldYieldBackgroundMaintenance: () => true, vaultRoot,
        });
        assert.equal(preempted?.status, "preempted");
        const accepted = (await readHostedSystemMailboxState(vaultRoot)).pending;
        assert.equal(accepted.length, 1);
        const acceptedWake = accepted[0]?.wake;
        assert.equal(acceptedWake?.kind, "device-sync.wake");
        if (acceptedWake?.kind !== "device-sync.wake") throw new Error("Missing synthetic device owner");
        assert.deepEqual(acceptedWake.hint?.jobs?.[0], futureJobs[0]);
        if (schedule === "connected") {
          assert.equal(acceptedWake.hint?.jobs?.[1]?.availableAt, TEST_NOW);
          assert.deepEqual(acceptedWake.hint?.scopes, ["read:sleep"]);
        } else {
          assert.deepEqual(acceptedWake.hint?.jobs, futureJobs);
          assert.equal(acceptedWake.hint?.reason, "manual_reconcile_pending");
        }
        assert.equal(providerPaths.length, 0);
      }
      const runPass = async () => {
        const restoredWorkspace = await createVaultSnapshotBundle({
          vaultRoot,
        });

        return await runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: {
              attemptId: "attempt_synthetic_system_mailbox_webhook_dirty",
              processingMode: "system_mailbox",
              workspaceVersion: "0",
            },
            resolvedConfig: createDeviceSyncResolvedConfig(),
          }),
          {
            async createCheckpointSnapshot() {
              return {
                snapshotRef: createSnapshotFixtureRef({
                  hash: "8".repeat(64),
                  size: 512,
                }),
              };
            },
            async importItem() {
              throw new Error("Already-imported system mailbox work should not import a new row.");
            },
            platform: createPlatform({
              artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
              deviceSyncPort,
              mailboxPort: createMailboxPort({ events, items: [] }),
              workspacePort: createWorkspacePort({
                checkpointRequests,
                events,
                workspace: createWorkspaceState({
                  snapshotRef: restoredWorkspace.snapshotRef,
                  version: "0",
                }),
              }),
            }),
            async runAssistantPhase() {
              throw new Error("System mailbox device-sync must not enter assistant phase.");
            },
            vaultRoot,
          },
        );
      };
      const result = await runPass();
      if (schedule === "deferred") {
        assert.equal(result.status, "scheduled");
        assert.equal(result.nextWakeAt, retryAt);
        assert.equal(baseDeviceSyncPort.fetchSnapshotCalls, 0);
        assert.equal(fetchDirtyStatesCalls, 0);
        assert.equal(providerPaths.length, 0);
        const waiting = (await readHostedSystemMailboxState(vaultRoot)).pending;
        assert.deepEqual(waiting.map((item) => item.itemId), [deviceItem.id]);
        assert.deepEqual(waiting[0]?.wake.kind === "device-sync.wake" ? waiting[0].wake.hint?.jobs : null, futureJobs);
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, "3");
        const early = await runPass();
        assert.equal(early.nextWakeAt, retryAt);
        assert.equal(fetchDirtyStatesCalls, 0);
        assert.equal(providerPaths.length, 0);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, waiting);
        vi.setSystemTime(new Date(retryAt));
        await runPass();
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date")?.startsWith(retryAt.slice(0, 10))).length, 1);
        assert.ok(fetchDirtyStatesCalls > 0);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, "3");
        return;
      }
      assert.equal(baseDeviceSyncPort.fetchSnapshotCalls, schedule === "connected" ? 5 : retainedRetry ? 4 : 1);
      assert.equal(fetchDirtyStatesCalls, 1);
      assert.equal(providerFetch.mock.calls.length, schedule === "connected" ? 5 : retainedRetry ? 3 : 0);
      assert.equal(result.status, retainedRetry ? "scheduled" : "idle");
      if (retainedRetry) {
        assert.ok(result.nextWakeAt);
        assert.ok(Date.parse(result.nextWakeAt) > Date.parse(TEST_NOW));
        assert.ok(Date.parse(result.nextWakeAt) < Date.parse(retryAt));
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date")?.startsWith(retryAt.slice(0, 10))).length, 0);
      } else {
        assert.equal(result.nextWakeAt, null);
      }
      assert.equal(result.nextWakeReason ?? null, retainedRetry ? "device-sync.reconcile" : null);
      const pending = (await readHostedSystemMailboxState(vaultRoot)).pending;
      const checkpointedReconcileAt = pending[0]?.wake.kind === "device-sync.wake"
        ? pending[0].wake.hint?.nextReconcileAt : null;
      if (retainedRetry) {
        assert.equal(canonicalNextReconcileAt, checkpointedReconcileAt);
        assert.ok(Date.parse(canonicalNextReconcileAt) > Date.parse(TEST_NOW));
        assert.ok(Date.parse(canonicalNextReconcileAt) < Date.parse(retryAt));
        assert.equal(pending.length, 1);
        assert.equal(pending[0]?.itemId, deviceItem.id);
        assert.equal(pending[0]?.deviceSyncContinuationOwner, true);
        if (schedule === "equal") {
          assert.ok(Date.parse(pending[0]?.nextAttemptAt ?? "") > Date.parse(TEST_NOW));
        } else assert.equal(pending[0]?.nextAttemptAt, result.nextWakeAt);
        assert.deepEqual(pending[0]?.wake.kind === "device-sync.wake" ? pending[0].wake.hint?.jobs : null,
          futureJobs.map((job) => ({ ...job, attempts: 0 })));
        assert.deepEqual(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemDeviceSyncContinuationSeqs, ["1"]);
      } else {
        assert.deepEqual(pending, []);
      }
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        retainedRetry ? "3" : "1",
      );
      if (schedule === "manual") {
        assert.equal(pending[0]?.wake.kind === "device-sync.wake" ? pending[0].wake.hint?.reason : null,
          "manual_reconcile");
        const fetchCount = providerPaths.length;
        await runPass();
        assert.equal(providerPaths.length, fetchCount);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, pending);
        vi.setSystemTime(new Date(retryAt));
        await runPass();
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date")?.startsWith(retryAt.slice(0, 10))).length, 1);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, "3");
      }
      if (schedule === "connected") {
        const sleepRows = (await listCanonicalEntities(vaultRoot, { family: "event" }))
          .filter((row) => row.kind === "sleep_session");
        assert.equal(sleepRows.length, 1);
        assert.equal(sleepRows[0]?.occurredAt, "2026-04-26T07:30:00.000Z");
        assert.equal(sleepRows[0]?.attributes.durationMinutes, 420);
        const fetchCount = providerPaths.length;
        await runPass();
        assert.equal(providerPaths.length, fetchCount);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, pending);
        vi.setSystemTime(new Date(retryAt));
        await runPass();
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date")?.startsWith(retryAt.slice(0, 10))).length, 1);
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date") === "2026-04-26T00:30:00.000Z").length, 1);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, "3");
      }
      if (schedule === "equal") {
        // Cadence advancement and deferred webhook transfer are acknowledged
        // in the same pass; history remains owned and cannot run early.
        const beforeEarlyFetchCount = fetchDirtyStatesCalls;
        await runPass();
        assert.equal(fetchDirtyStatesCalls, beforeEarlyFetchCount);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, pending);
        assert.equal(canonicalNextReconcileAt, checkpointedReconcileAt);
        assert.ok(result.nextWakeAt);
        vi.setSystemTime(new Date(result.nextWakeAt));
        const drained = await runPass();
        // The next cadence admission leaves the historical retry untouched.
        const continued = (await readHostedSystemMailboxState(vaultRoot)).pending;
        assert.equal(continued.length, 1);
        assert.equal(continued[0]?.itemId, deviceItem.id);
        assert.deepEqual(continued[0]?.wake.kind === "device-sync.wake" ? continued[0].wake.hint?.jobs : null,
          futureJobs.map((job) => ({ ...job, attempts: 0 })));
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date")?.startsWith(retryAt.slice(0, 10))).length, 0);
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, "3");
        assert.equal(canonicalNextReconcileAt, continued[0]?.wake.kind === "device-sync.wake"
          ? continued[0].wake.hint?.nextReconcileAt : null);
        assert.ok(Date.parse(canonicalNextReconcileAt) > Date.parse(checkpointedReconcileAt ?? ""));
        assert.ok(Date.parse(drained.nextWakeAt ?? "") > Date.parse(TEST_NOW));
        const drainedFetchCount = fetchDirtyStatesCalls;
        await runPass();
        assert.equal(fetchDirtyStatesCalls, drainedFetchCount);
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, continued);
        vi.setSystemTime(new Date(retryAt));
        await runPass();
        assert.equal(providerPaths.filter((entry) => new URL(entry).searchParams.get("start_date")?.startsWith(retryAt.slice(0, 10))).length, 1);
        assert.ok(Date.parse(canonicalNextReconcileAt) > Date.parse(retryAt));
        assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
        const completedFetchCount = providerPaths.length;
        await runPass();
        assert.equal(providerPaths.length, completedFetchCount);
        assert.equal(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq, "3");
      }
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("blocked system mailbox mode imports a Group Journal fact and drains later model-free work", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const groupFactItem = createMailboxItem({
      causalSeq: "1",
      dedupeKey: "group_journal_model_free_fact",
      id: "mailbox_item_group_journal_model_free_fact",
      kind: "journal.group-fact.recorded",
      lane: "system",
      laneSeq: "1",
    });
    const refreshItem = createMailboxItem({
      causalSeq: "2",
      dedupeKey: "runtime.browser-vault-refresh-requested:after-group-journal",
      id: "mailbox_item_browser_vault_after_group_journal",
      kind: "runtime.browser-vault-refresh-requested",
      lane: "system",
      laneSeq: "2",
    });
    const groupFactWake = buildHostedExecutionGroupJournalFactRecordedWake({
      eventId: groupFactItem.dedupeKey,
      journalFact: {
        date: "2026-04-26",
        factIndex: 1,
        note: "Completed an afternoon walk.",
        noteType: "journal-factor",
        title: "Afternoon walk",
      },
      memberId: TEST_USER_ID,
      occurredAt: groupFactItem.occurredAt,
    });
    const refreshWake = buildHostedExecutionRuntimeControlWake({
      eventId: refreshItem.dedupeKey,
      kind: "runtime.browser-vault-refresh-requested",
      occurredAt: refreshItem.occurredAt,
      userId: TEST_USER_ID,
    });
    const wakesByItemId = new Map<string, HostedExecutionWake>([
      [groupFactItem.id, groupFactWake],
      [refreshItem.id, refreshWake],
    ]);
    let browserPublishCalls = 0;
    let browserWriteCalls = 0;
    let currentWorkspace: HostedWorkspaceState | null = null;
    let snapshotOrdinal = 0;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      currentWorkspace = createWorkspaceState({
        snapshotRef: restoredWorkspace.snapshotRef,
        version: "0",
      });
      const workspacePort: HostedRuntimeWorkspacePort = {
        async checkpoint(request) {
          events.push("workspace.checkpoint");
          checkpointRequests.push(request);
          currentWorkspace = createWorkspaceState({
            browserVaultReplicaRef: currentWorkspace?.browserVaultReplicaRef ?? null,
            inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
            nextDefaultProcessingWakeAt:
              request.nextDefaultProcessingWakeAt ?? null,
            nextDefaultProcessingWakeReason:
              request.nextDefaultProcessingWakeReason ?? null,
            nextWakeAt: request.nextWakeAt ?? null,
            nextWakeReason: request.nextWakeReason ?? null,
            redactedStatus: request.redactedStatus ?? null,
            snapshotRef: request.snapshotRef,
            systemMailboxProgressGeneration:
              request.systemMailboxProgressGeneration ?? null,
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
          });
          return {
            checkpointed: true,
            workspace: currentWorkspace,
          };
        },
        async read() {
          events.push("workspace.read");
          return {
            fetchedAt: TEST_NOW,
            workspace: currentWorkspace,
          };
        },
      };
      const platform = createPlatform({
        artifactBytesByHash,
        browserVaultReplicaPort: {
          async publishRef({ replicaRef }) {
            browserPublishCalls += 1;
            events.push(`browser-vault.publish:${browserPublishCalls}`);
            assert.ok(currentWorkspace);
            currentWorkspace = {
              ...currentWorkspace,
              browserVaultReplicaRef: replicaRef,
            };
            return {
              published: true,
              workspace: currentWorkspace,
            };
          },
          async write({ replica }) {
            browserWriteCalls += 1;
            events.push(`browser-vault.write:${browserWriteCalls}`);
            return createBrowserVaultReplicaRef(replica);
          },
        },
        mailboxPort: createMailboxPort({
          events,
          fetchRequests,
          items: [groupFactItem, refreshItem],
        }),
        workspacePort,
      });
      const runSystemPass = async (attemptId: string) => {
        const runtimeJobInput = createWorkspaceRuntimeJobInput({
          request: {
            assistantExecutionBlocked: true,
            attemptId,
            processingMode: "system_mailbox",
            workspaceVersion: currentWorkspace?.version ?? "0",
          },
        });
        const runtime = runtimeJobInput.runtime;
        assert.ok(runtime);
        const bridgeOptions = createHostedWorkspaceRuntimeBridgeJobOptions({
          decodeMailboxPayload: {
            async decode({ itemRef }) {
              const wake = wakesByItemId.get(itemRef.id);
              assert.ok(wake);
              return { status: "decoded", wake };
            },
          },
          platform,
          request: runtimeJobInput.request,
          runtime,
          snapshotArchiveBuilder: {
            async buildEncryptedSnapshot() {
              throw new Error("The focused bridge test overrides snapshot construction.");
            },
          },
          vaultRoot,
          async waitForBackgroundAssistantWork() {},
        });
        return await runHostedWorkspaceRuntimeJobInProcess(runtimeJobInput, {
          ...bridgeOptions,
          async createCheckpointSnapshot() {
            snapshotOrdinal += 1;
            const snapshot = await createVaultSnapshotBundle({
              vaultRoot,
            });
            artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
            return { snapshotRef: snapshot.snapshotRef };
          },
          async runAssistantPhase() {
            throw new Error("Blocked Group Journal work must not enter assistant execution.");
          },
        });
      };

      const firstResult = await runSystemPass(
        "attempt_group_journal_model_free_first",
      );

      await expect(findEventByExternalRef({
        resourceId: groupFactItem.dedupeKey,
        resourceType: "group-journal-fact",
        system: "manual",
        vaultRoot,
      })).resolves.toMatchObject({
        kind: "note",
        note: "Completed an afternoon walk.",
        title: "Afternoon walk",
      });
      assert.deepEqual(
        fetchRequests.map((request) => request.lanes.map((lane) => lane.lane)),
        [["system"]],
      );
      assert.ok(browserWriteCalls >= 1);
      assert.ok(browserPublishCalls >= 1);
      assert.ok(
        requireEventIndex(events, "workspace.checkpoint")
          < requireEventIndex(events, "browser-vault.publish:1"),
      );
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "2",
      );
      expect(mocks.prepareHostedCodexRuntimeEnvironment).not.toHaveBeenCalled();
      expect(mocks.prepareHostedCodexAssistantProcess).not.toHaveBeenCalled();
      assert.equal(firstResult.status, "idle");
      assert.equal(firstResult.nextWakeAt, null);
      assert.equal(firstResult.nextWakeReason ?? null, null);
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each(["group join", "age ready", "age ready overnight", "health win", "health win link fallback", "health goals"])("blocked system mailbox mode delivers one exact %s while a generic notification and a records review wait for allowance", async (kind) => {
    const ageReady = kind.startsWith("age ready");
    const overnight = kind === "age ready overnight";
    const healthWin = kind.startsWith("health win");
    const linkFallback = kind === "health win link fallback";
    const healthGoals = kind === "health goals";
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const winQuestion = "Would you like to share your new win?";
    const winLink = `https://www.withmurph.ai/wins/${"a".repeat(43)}`;
    const exactText = healthWin
      ? `${winQuestion}\n${winLink}`
      : ageReady ? "Your estimate is ready in Health."
      : healthGoals ? "New week: 8k steps on 5 days." : "You are now part of the synthetic group.";
    const deliveryBodies: unknown[] = [];
    const exactDeliveryKey = healthWin
      ? `health-win:v1:${TEST_USER_ID}:${TEST_NOW.slice(0, 10)}`
      : ageReady ? `health-age-ready:v1:${TEST_USER_ID}`
      : healthGoals ? `health-commitments:v1:${TEST_USER_ID}:${TEST_NOW}` : "group-join:membership_blocked_exact";
    const exactDedupeKey = `assistant.notification.requested:${exactDeliveryKey}`;
    const genericDeliveryKey = "generic:blocked_after_group_join";
    const genericDedupeKey =
      `assistant.notification.requested:${genericDeliveryKey}`;
    const exactItem = createMailboxItem({
      dedupeKey: exactDedupeKey,
      id: "mailbox_item_group_join_blocked_exact",
      kind: "assistant.notification.requested",
      lane: "system",
      laneSeq: "1",
    });
    const genericItem = createMailboxItem({
      dedupeKey: genericDedupeKey,
      id: "mailbox_item_group_join_later_generic",
      kind: "assistant.notification.requested",
      lane: "system",
      laneSeq: "2",
    });
    const clinicalRunId = "synthetic-daily-run";
    const clinicalDedupeKey = `clinical-change:v1:${clinicalRunId}`;
    const clinicalItem = createMailboxItem({
      dedupeKey: clinicalDedupeKey,
      id: "mailbox_item_clinical_waiting",
      kind: "clinical-records.change-recorded",
      lane: "system",
      laneSeq: "3",
    });
    const readNotification = vi.fn().mockResolvedValue({ mode: "detail", threadId: "synthetic-private" });
    const buildResolvedNotificationItem = (
      item: HostedMailboxItem,
    ): HostedMailboxResolvedImportItem => ({
      item,
      payload: {
        payloadCiphertext: "ciphertext",
        payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
        requestId: `request_${item.id}`,
        source: "inline",
        status: "resolved",
      },
      route: {
        action: item.kind === "clinical-records.change-recorded" ? "consume-clinical-change" : "dispatch-assistant-notification",
        advanceProgress: true,
        itemRef: {
          id: item.id,
          kind: item.kind,
          lane: item.lane,
          laneSeq: item.laneSeq,
        },
        state: "route",
      },
    });
    const buildNotificationWake = (input: {
      deliveryKey: string;
      eventId: string;
      text: string;
    }) =>
      buildHostedExecutionAssistantNotificationRequestedWake({
        eventId: input.eventId,
        memberId: TEST_USER_ID,
        notification: {
          deliveryDispatchMode: "queue-only",
          deliveryDedupeToken: input.deliveryKey,
          deliveryIdempotencyKey: input.deliveryKey,
          ...(ageReady && input.deliveryKey === exactDeliveryKey ? {
            externalThreadRouteAuthority: { channel: "linq" as const, containerMemberId: TEST_USER_ID, threadId: "linq_private_group_join_thread" },
          } : {}),
          instructions: "Send the exact private confirmation text.",
          responsePolicy: {
            kind: "require_send_exact_text",
            text: input.text,
          },
          route: {
            actorId: null,
            channel: "linq",
            delivery: {
              kind: ageReady && input.deliveryKey === exactDeliveryKey ? "explicit" : "thread",
              target: "linq_private_group_join_thread",
            },
            identityId: "hbidx:phone:v1:group-join-test",
            threadId: "hbidx:thread:v1:group-join-test",
            threadIsDirect: true,
          },
        },
        occurredAt: TEST_NOW,
      });
    const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
      const method =
        init?.method
        ?? (request instanceof Request ? request.method : "GET");
      const url = request instanceof Request ? request.url : String(request);
      if (method === "POST" && url.includes("/messages")) {
        deliveryBodies.push(JSON.parse(String(init?.body)));
        if (linkFallback && deliveryBodies.length === 2) {
          return Response.json({ error: { code: "LINK_REJECTED" } }, { status: 400 });
        }
        return new Response(JSON.stringify({
          message: { id: `provider_exact_${deliveryBodies.length}` },
        }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response(null, { status: 204 });
    });

    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.runAssistantAutomationPass.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot, ...(ageReady ? { timezone: overnight ? "UTC" : "Pacific/Honolulu" } : {}) });
      await enqueueHostedSystemMailboxItem({
        item: buildResolvedNotificationItem(exactItem),
        vaultRoot,
        wake: buildNotificationWake({
          deliveryKey: exactDeliveryKey,
          eventId: exactDedupeKey,
          text: exactText,
        }),
      });
      await enqueueHostedSystemMailboxItem({
        item: buildResolvedNotificationItem(genericItem),
        vaultRoot,
        wake: buildNotificationWake({
          deliveryKey: genericDeliveryKey,
          eventId: genericDedupeKey,
          text: "Generic automatic message.",
        }),
      });
      await enqueueHostedSystemMailboxItem({
        item: buildResolvedNotificationItem(clinicalItem),
        vaultRoot,
        wake: {
          kind: "clinical-records.change-recorded",
          runId: clinicalRunId,
          generation: 1,
          eventId: clinicalDedupeKey,
          occurredAt: TEST_NOW,
          userId: TEST_USER_ID,
        },
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "3";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const completedResult = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          platformEnv: {
            TELEGRAM_BOT_TOKEN: "",
          },
          forwardedEnv: {
            LINQ_API_TOKEN: "synthetic-linq-token",
          },
          request: {
            assistantExecutionBlocked: true,
            attemptId: "attempt_synthetic_blocked_group_join_exact",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: {
            channelCapabilities: {
              emailSendReady: false,
              telegramBotConfigured: false,
            },
            deviceSync: null,
            managedAutoReplyChannels: [{
              capabilityReady: true,
              channel: "linq",
              memberChannel: "linq",
            }],
          },
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "c".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Already-imported notifications must not import a new row.");
          },
          platform: {
            ...createPlatform({
              artifactBytesByHash: new Map([
                [restoredWorkspace.hash, restoredWorkspace.bytes],
              ]),
              mailboxPort: createMailboxPort({ events, items: [] }),
              workspacePort: createWorkspacePort({
                checkpointRequests,
                events,
                workspace: createWorkspaceState({
                  snapshotRef: restoredWorkspace.snapshotRef,
                  version: "0",
                }),
              }),
            }),
            clinicalRecordsPort: { readNotification, readRun: vi.fn(), fetchPage: vi.fn(), recordOutcome: vi.fn() },
            effectsPort: {
              async assertExternalThreadRouteAuthority(authority) {
                expect(authority).toEqual({ channel: "linq", containerMemberId: TEST_USER_ID, threadId: "linq_private_group_join_thread" });
                return { threadIsDirect: true };
              },
              async assertLinqRecentInboundEngagement(request) {
                assert.equal(request.target, "linq_private_group_join_thread");
                if (healthWin && !request.authorityCheckOnly) {
                  assert.equal(request.idempotencyKey, exactDeliveryKey);
                  events.push("health-win.dispatch");
                }
                return {
                  providerDispatchClaimed: true,
                  resolvedRoute: {
                    conversationThreadId: null,
                    directRecipientPhoneNumber: null,
                    fromPhoneNumber: null,
                    target: "linq_private_group_join_thread",
                    targetKind: "thread",
                    threadIsDirect: true,
                  },
                };
              },
              async readRawEmailMessage() {
                return null;
              },
              async recordLinqDeliveryOutcome(request) {
                events.push(
                  `provider.record:${request.providerMessageId ?? "missing"}`,
                );
              },
              async sendEmail() {},
            },
            providerFetch,
          },
          async runAssistantPhase() {
            throw new Error("Blocked exact notification must not enter assistant execution.");
          },
          vaultRoot,
        },
      );

      const pendingAfter = await readHostedSystemMailboxState(vaultRoot);
      const outboxAfter = await listAssistantOutboxIntents(vaultRoot);
      if (overnight) {
        expect(deliveryBodies).toEqual([]);
        expect(outboxAfter).toMatchObject([{ deliveryIdempotencyKey: exactDeliveryKey,
          nextAttemptAt: "2026-04-27T09:00:00.000Z" }]);
        return;
      }
      expect(deliveryBodies, JSON.stringify({
        events,
        outbox: outboxAfter.map((intent) => ({
          deliveryIdempotencyKey: intent.deliveryIdempotencyKey,
          status: intent.status,
        })),
        pending: pendingAfter.pending.map((item) => ({
          itemId: item.itemId,
          mailboxDedupeKey: item.mailboxDedupeKey,
          status: item.status,
        })),
        result: completedResult,
      })).toMatchObject([
        { message: { idempotency_key: exactDeliveryKey, parts: [{ type: "text", value: healthWin ? winQuestion : exactText }] } },
        ...(healthWin ? [
          { message: { idempotency_key: `${exactDeliveryKey}:link`, parts: [{ type: "link", value: winLink }] } },
        ] : []),
        ...(linkFallback ? [
          { message: { idempotency_key: `${exactDeliveryKey}:link:fallback`, parts: [{ type: "text", value: winLink }] } },
        ] : []),
      ]);
      if (healthWin) {
        expect(events.filter((event) => event === "health-win.dispatch")).toHaveLength(1);
      }
      assert.deepEqual(
        outboxAfter.map((intent) => ({
          deliveryIdempotencyKey: intent.deliveryIdempotencyKey,
          status: intent.status,
        })),
        [{
          deliveryIdempotencyKey: exactDeliveryKey,
          status: "sent",
        }],
      );
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(mocks.prepareHostedCodexRuntimeEnvironment.mock.calls.length, 0);
      assert.equal(mocks.runAssistantAutomationPass.mock.calls.length, 0);
      expect(readNotification).toHaveBeenCalledOnce();
      expect(await getAssistantCronStatus(vaultRoot)).toMatchObject({ dueJobs: 1, runningJobs: 0 });
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus
          ?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.deepEqual(
        pendingAfter.pending.map((item) => ({
          itemId: item.itemId,
          mailboxDedupeKey: item.mailboxDedupeKey,
          mailboxLaneSeq: item.mailboxLaneSeq,
        })),
        [{
          itemId: genericItem.id,
          mailboxDedupeKey: genericDedupeKey,
          mailboxLaneSeq: "2",
        }],
      );
      assert.equal(completedResult.status, "scheduled", JSON.stringify(completedResult));
      assert.equal(completedResult.nextWakeAt, TEST_NOW);
      assert.equal(completedResult.nextWakeReason, "assistant");
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("blocked system mailbox mode resumes a held saved records review for delivery without the model", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const runId = "synthetic-held-review";
    const threadId = "synthetic-private-review-thread";
    const savedTurnId = `turn_${"c".repeat(32)}`;
    const root = `${clinicalChangeDeliveryKey(runId)}:${savedTurnId}`;
    const dedupeKey = `clinical-resume:v1:${runId}:1`;
    const item = createMailboxItem({ dedupeKey, id: "mailbox_item_clinical_resume",
      kind: "clinical-records.change-recorded", lane: "system", laneSeq: "1" });
    const readNotification = vi.fn().mockResolvedValue({ mode: "detail", threadId, savedTurnId });
    const stage = async (key: string, message: string) => createAssistantOutboxIntent({
      bindingDelivery: { kind: "thread", target: threadId }, channel: "linq", createdAt: TEST_NOW,
      dedupeToken: key, deliveryIdempotencyKey: key, message, sessionId: "session_synthetic_review",
      threadId, threadIsDirect: true, turnId: savedTurnId, turnTrigger: "automation-cron", vault: vaultRoot,
    });
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.runAssistantAutomationPass.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      // Bubble zero went out before quiet hours. The final bubble waits for Web's resume wake.
      const first = await stage(`${root}:bubble:0`, "Synthetic first part.");
      await markAssistantOutboxIntentSentById({ intentId: first.intentId, vault: vaultRoot, delivery: {
        channel: "linq", idempotencyKey: first.deliveryIdempotencyKey, messageLength: 21, providerMessageId: "provider_synthetic_first",
        providerThreadId: threadId, sentAt: TEST_NOW, target: threadId, targetKind: "thread" } });
      const held = await stage(root, "Synthetic final part.");
      await saveAssistantOutboxIntent(vaultRoot, { ...held, status: "retryable", nextAttemptAt: null, updatedAt: TEST_NOW,
        lastError: { code: CLINICAL_REPLY_DEFERRED, message: "Synthetic quiet hours." } });
      await enqueueHostedSystemMailboxItem({
        item: { item, payload: { payloadCiphertext: "ciphertext", payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
          requestId: `request_${item.id}`, source: "inline", status: "resolved" },
        route: { action: "consume-clinical-change", advanceProgress: true, state: "route",
          itemRef: { id: item.id, kind: item.kind, lane: item.lane, laneSeq: item.laneSeq } } },
        vaultRoot,
        wake: { kind: "clinical-records.change-recorded", runId, generation: 1, eventId: dedupeKey,
          occurredAt: TEST_NOW, userId: TEST_USER_ID },
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({ vaultRoot });
      const completedResult = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: { assistantExecutionBlocked: true, attemptId: "attempt_synthetic_blocked_review_resume",
            processingMode: "system_mailbox", workspaceVersion: "0" },
        }),
        {
          async createCheckpointSnapshot() {
            return { snapshotRef: createSnapshotFixtureRef({ hash: "d".repeat(64), size: 512 }) };
          },
          async importItem() {
            throw new Error("Already-imported records wakes must not import a new row.");
          },
          platform: {
            ...createPlatform({
              artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
              mailboxPort: createMailboxPort({ events, items: [] }),
              workspacePort: createWorkspacePort({ checkpointRequests, events,
                workspace: createWorkspaceState({ snapshotRef: restoredWorkspace.snapshotRef, version: "0" }) }),
            }),
            clinicalRecordsPort: { readNotification, readRun: vi.fn(), fetchPage: vi.fn(), recordOutcome: vi.fn() },
          },
          async runAssistantPhase() {
            throw new Error("A saved records review must not start assistant execution.");
          },
          vaultRoot,
        },
      );

      expect(readNotification).toHaveBeenCalledExactlyOnceWith({ generation: 1, runId }, expect.anything());
      expect((await listAssistantOutboxIntents(vaultRoot)).map(({ deliveryIdempotencyKey, status }) =>
        ({ deliveryIdempotencyKey, status })).sort((a, b) => String(a.deliveryIdempotencyKey).localeCompare(String(b.deliveryIdempotencyKey))))
        .toEqual([{ deliveryIdempotencyKey: root, status: "pending" }, { deliveryIdempotencyKey: `${root}:bubble:0`, status: "sent" }]);
      expect(await getAssistantCronStatus(vaultRoot)).toMatchObject({ dueJobs: 0, runningJobs: 0 });
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(mocks.runAssistantAutomationPass.mock.calls.length, 0);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      // Cloudflare keeps a due delivery wake on the outbox-owning phase while metered egress stays denied.
      assert.equal(completedResult.status, "scheduled", JSON.stringify(completedResult));
      assert.equal(completedResult.nextWakeAt, TEST_NOW);
      assert.equal(completedResult.nextWakeReason, HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON);
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each([
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: false,
      expectedProviderSends: 1,
      initialOutboxState: "pending" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: false,
      expectedProviderSends: 1,
      initialOutboxState: "pending" as const,
      providerOutcome: "success_with_post_provider_canonical_write" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: true,
      expectedProviderSends: 0,
      initialOutboxState: "pending" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: true,
      expectedProviderSends: 0,
      initialOutboxState: "due_retryable" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: false,
      expectedProviderSends: 0,
      initialOutboxState: "retryable" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: false,
      expectedProviderSends: 0,
      initialOutboxState: "sent" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "telegram" as const,
      checkpointConversationInputAhead: true,
      expectedProviderSends: 0,
      initialOutboxState: "pending" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "telegram" as const,
      checkpointConversationInputAhead: true,
      expectedProviderSends: 0,
      initialOutboxState: "due_retryable" as const,
      providerOutcome: "success" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: false,
      expectedProviderSends: 3,
      initialOutboxState: "pending" as const,
      providerOutcome: "retryable_failure" as const,
    },
    {
      channel: "linq" as const,
      checkpointConversationInputAhead: false,
      expectedProviderSends: 3,
      initialOutboxState: "pending" as const,
      providerOutcome: "retryable_failure_with_host_abort" as const,
    },
    ...(["pending", "due_retryable"] as const).map((initialOutboxState) => ({
      channel: "telegram" as const,
      checkpointConversationInputAhead: true,
      expectedProviderSends: 0,
      initialOutboxState,
      providerOutcome: "success" as const,
      interruptPreparation: true,
    })),
  ].map((scenario) => ({ interruptPreparation: false, ...scenario })))("system mailbox mode resumes a restored exact group-join delivery from its durable identity ($channel, $initialOutboxState outbox, provider: $providerOutcome, foreground checkpoint: $checkpointConversationInputAhead, preparation interrupt: $interruptPreparation)", async ({
    channel,
    interruptPreparation,
    checkpointConversationInputAhead,
    expectedProviderSends,
    initialOutboxState,
    providerOutcome,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deliveryBodies: unknown[] = [];
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const shutdown = new AbortController();
    const foregroundItem = createMailboxItem({
      id: "synthetic-checkpoint-conversation",
      laneSeq: "1",
    });
    const foregroundItems: HostedMailboxItem[] = [];
    let interrupted = false;
    let checkpointsAtInterruption = 0;
    let foregroundAdmitted = false;
    const retryCheckpointAbortController = new AbortController();
    const retryCheckpointAbortReason = new Error(
      "Synthetic host abort during exact delivery retry checkpoint.",
    );
    const exactText = "You are now part of the synthetic group.";
    const exactDeliveryKey = "group-join:membership_restored_exact";
    const exactTarget = channel === "telegram"
      ? "123456789"
      : "linq_private_group_join_thread";
    const exactIdentityId = channel === "telegram"
      ? "telegram-bot"
      : "hbidx:phone:v1:group-join-restored-test";
    const exactThreadId = channel === "telegram"
      ? exactTarget
      : "hbidx:thread:v1:group-join-restored-test";
    const exactDedupeKey =
      `assistant.notification.requested:${exactDeliveryKey}`;
    let providerFailuresRemaining =
      providerOutcome === "retryable_failure"
        || providerOutcome === "retryable_failure_with_host_abort"
        ? 3
        : 0;
    const providerRetries = providerFailuresRemaining > 0;
    const actualDrainHostedPreparedAssistantDeliveries =
      mocks.actualDrainHostedPreparedAssistantDeliveries;
    const retryWakeAt = new Date(
      Date.parse(TEST_NOW) + 5 * 60_000,
    ).toISOString();
    const exactItem = createMailboxItem({
      dedupeKey: exactDedupeKey,
      id: "mailbox_item_group_join_restored_exact",
      kind: "assistant.notification.requested",
      lane: "system",
      laneSeq: "1",
    });
    const exactWake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: exactDedupeKey,
      memberId: TEST_USER_ID,
      notification: {
        deliveryDispatchMode: "queue-only",
        deliveryDedupeToken: exactDeliveryKey,
        deliveryIdempotencyKey: exactDeliveryKey,
        instructions: "Send the exact private confirmation text.",
        responsePolicy: {
          kind: "require_send_exact_text",
          text: exactText,
        },
        route: {
          actorId: null,
          channel,
          delivery: {
            kind: "thread",
            target: exactTarget,
          },
          identityId: exactIdentityId,
          threadId: exactThreadId,
          threadIsDirect: true,
        },
      },
      occurredAt: TEST_NOW,
    });
    const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
      const method =
        init?.method
        ?? (request instanceof Request ? request.method : "GET");
      const url = request instanceof Request ? request.url : String(request);
      if (
        method === "POST"
        && (
          (channel === "linq" && url.includes("/messages"))
          || (channel === "telegram" && url.endsWith("/sendMessage"))
        )
      ) {
        deliveryBodies.push(JSON.parse(String(init?.body)));
        if (providerFailuresRemaining > 0) {
          providerFailuresRemaining -= 1;
          return new Response(JSON.stringify({
            error: { message: "Synthetic retryable provider failure." },
          }), {
            headers: { "content-type": "application/json" },
            status: 503,
          });
        }
        return new Response(JSON.stringify(
          channel === "telegram"
            ? {
                ok: true,
                result: { message_id: 123 },
              }
            : {
                message: { id: "provider_group_join_restored_confirmation" },
              },
        ), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response(null, { status: 204 });
    });
    const effectsPort = {
      async assertLinqRecentInboundEngagement() {
        assert.equal(channel, "linq");
        return {
          providerDispatchClaimed: true,
          resolvedRoute: {
            conversationThreadId: null,
            directRecipientPhoneNumber: null,
            fromPhoneNumber: null,
            target: exactTarget,
            targetKind: "thread" as const,
            threadIsDirect: true,
          },
        };
      },
      async readRawEmailMessage() {
        return null;
      },
      async recordLinqDeliveryOutcome(request: {
        providerMessageId?: string | null;
      }) {
        events.push(
          `provider.record:${request.providerMessageId ?? "missing"}`,
        );
      },
      async sendEmail() {},
    };

    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.runAssistantAutomationPass.mockClear();
      if (
        providerOutcome === "success_with_post_provider_canonical_write"
      ) {
        assert.ok(actualDrainHostedPreparedAssistantDeliveries);
        mocks.drainHostedPreparedAssistantDeliveries.mockImplementation(
          async (input) => {
            const outcomes =
              await actualDrainHostedPreparedAssistantDeliveries(input);
            await applyCanonicalWriteBatch({
              audit: {
                action: "document_import",
                commandName: "test.exactDeliveryPostProviderCanonicalWrite",
                summary: "Synthetic post-provider exact-delivery write.",
              },
              operationType: "hosted_canonical_write_test",
              summary: "Synthetic post-provider exact-delivery write",
              textWrites: [{
                content: "post-provider exact-delivery write\n",
                overwrite: true,
                relativePath:
                  "bank/exact-delivery-post-provider-canonical-write.md",
              }],
              vaultRoot,
            });
            return outcomes;
          },
        );
      }
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: {
          item: exactItem,
          payload: {
            payloadCiphertext: "ciphertext",
            payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
            requestId: `request_${exactItem.id}`,
            source: "inline",
            status: "resolved",
          },
          route: {
            action: "dispatch-assistant-notification",
            advanceProgress: true,
            itemRef: {
              id: exactItem.id,
              kind: exactItem.kind,
              lane: exactItem.lane,
              laneSeq: exactItem.laneSeq,
            },
            state: "route",
          },
        },
        vaultRoot,
        wake: exactWake,
      });
      if (!interruptPreparation) {
        await updateHostedSystemMailboxState(vaultRoot, (state) => ({
          pending: state.pending.map((item) =>
            item.itemId === exactItem.id
              ? {
                  ...item,
                  attemptCount: 1,
                  lastAttemptAt: TEST_NOW,
                  status: "recording",
                }
              : item
          ),
        }));
      }
      const exactIntent = interruptPreparation ? null : await createAssistantOutboxIntent({
        channel,
        createdAt: TEST_NOW,
        dedupeToken: exactDeliveryKey,
        deliveryIdempotencyKey: exactDeliveryKey,
        deliveryTransportIdempotent: channel === "linq",
        explicitTarget: exactTarget,
        identityId: exactIdentityId,
        message: exactText,
        sessionId: "session_group_join_restored_exact",
        threadId: exactThreadId,
        threadIsDirect: true,
        turnId: "turn_group_join_restored_exact",
        vault: vaultRoot,
      });
      if (
        exactIntent
        && (initialOutboxState === "retryable" || initialOutboxState === "due_retryable")
      ) {
        await saveAssistantOutboxIntent(vaultRoot, {
          ...exactIntent,
          attemptCount: 1,
          lastAttemptAt: TEST_NOW,
          lastError: {
            code: "ASSISTANT_DELIVERY_RETRYABLE",
            message: "Synthetic retry window.",
          },
          nextAttemptAt:
            initialOutboxState === "due_retryable" ? TEST_NOW : retryWakeAt,
          status: "retryable",
          updatedAt: TEST_NOW,
        });
      }
      if (initialOutboxState === "sent") {
        assert.ok(exactIntent);
        const sentIntent = await markAssistantOutboxIntentSentById({
          delivery: {
            channel,
            idempotencyKey: exactDeliveryKey,
            messageLength: exactText.length,
            providerMessageId: "provider_group_join_already_sent",
            providerThreadId: exactTarget,
            sentAt: TEST_NOW,
            target: exactTarget,
            targetKind: "explicit",
          },
          intentId: exactIntent.intentId,
          vault: vaultRoot,
        });
        assert.equal(sentIntent?.status, "sent");
      }
      if (interruptPreparation && initialOutboxState === "due_retryable") {
        // Seed a due retry at the existing delivery-collection boundary, after
        // system work has been selected and before dispatch is prepared.
        const collect = mocks.actualCollectHostedAssistantDeliverySideEffects;
        assert.ok(collect);
        mocks.collectHostedAssistantDeliverySideEffects.mockImplementationOnce(async (input) => {
          const [intent] = await listAssistantOutboxIntents(vaultRoot);
          assert.ok(intent);
          await saveAssistantOutboxIntent(vaultRoot, {
            ...intent,
            status: "retryable",
            attemptCount: 1,
            lastAttemptAt: TEST_NOW,
            nextAttemptAt: TEST_NOW,
            updatedAt: TEST_NOW,
            lastError: {
              code: "ASSISTANT_DELIVERY_RETRYABLE",
              message: "Synthetic due retry.",
            },
          });
          return await collect(input);
        });
      }
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const checkpointBundles: Array<Awaited<
        ReturnType<typeof createVaultSnapshotBundle>
      >> = [];

      const resultPromise = runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          platformEnv: {
            TELEGRAM_BOT_TOKEN:
              channel === "telegram" ? "synthetic-telegram-token" : "",
          },
          forwardedEnv: {
            LINQ_API_TOKEN:
              channel === "linq" ? "synthetic-linq-token" : "",
          },
          request: {
            ...(interruptPreparation ? {} : { assistantExecutionBlocked: true as const }),
            attemptId: "attempt_synthetic_blocked_group_join_restored_exact",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: {
            channelCapabilities: {
              emailSendReady: false,
              telegramBotConfigured: channel === "telegram",
            },
            deviceSync: null,
            managedAutoReplyChannels: [{
              capabilityReady: true,
              channel,
              memberChannel: channel,
            }],
          },
        }),
        {
          runtimeWakeSignal,
          shutdownSignal: shutdown.signal,
          async createCheckpointSnapshot(_input, context) {
            if (interruptPreparation && !interrupted) {
              interrupted = true;
              checkpointsAtInterruption = checkpointRequests.length;
              assert.equal((await listAssistantOutboxIntents(vaultRoot))[0]?.status, "sending");
              foregroundItems.push(foregroundItem);
              runtimeWakeSignal.notify({ requestedProcessingMode: "default" });
              assert.ok(context?.signal);
              const signal = context.signal;
              await withRealTimeout(new Promise<never>((_resolve, reject) => {
                if (signal.aborted) reject(signal.reason);
                else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              }), 3_000, () => "Notification preparation checkpoint did not cancel.");
            }
            const checkpointBundle = await createVaultSnapshotBundle({
              vaultRoot,
            });
            checkpointBundles.push(checkpointBundle);
            if (
              providerOutcome === "retryable_failure_with_host_abort"
              && checkpointRequests.length === 1
            ) {
              retryCheckpointAbortController.abort(
                retryCheckpointAbortReason,
              );
            }
            return {
              snapshotRef: checkpointBundle.snapshotRef,
            };
          },
          async importItem({ item }) {
            assert.ok(interruptPreparation);
            assert.equal(item.id, foregroundItem.id);
            const assistantInputId = await stagePendingLinqAssistantInputForMailboxItem({
              item,
              vaultRoot,
            });
            return { assistantInputId, status: "imported" };
          },
          platform: {
            ...createPlatform({
              artifactBytesByHash: new Map([
                [restoredWorkspace.hash, restoredWorkspace.bytes],
              ]),
              mailboxPort: createMailboxPort({ events, items: foregroundItems }),
              workspacePort: createWorkspacePort({
                checkpointRequests,
                ...(checkpointConversationInputAhead
                  ? {
                      checkpointResponse(request) {
                        return {
                          checkpointed: true,
                          conversationInputAhead: checkpointRequests.length === 1,
                          workspace: createWorkspaceState({
                            inboxMediaRetentionWakeAt:
                              request.inboxMediaRetentionWakeAt ?? null,
                            ...(request.systemMailboxProgressGeneration === undefined
                              ? {}
                              : {
                                  nextDefaultProcessingWakeAt:
                                    request.nextDefaultProcessingWakeAt ?? null,
                                  nextDefaultProcessingWakeReason:
                                    request.nextDefaultProcessingWakeReason ?? null,
                                  systemMailboxProgressGeneration:
                                    request.systemMailboxProgressGeneration,
                                }),
                            nextWakeAt: request.nextWakeAt ?? null,
                            nextWakeReason: request.nextWakeReason ?? null,
                            redactedStatus: request.redactedStatus ?? null,
                            snapshotRef: request.snapshotRef,
                            version: String(
                              BigInt(request.expectedWorkspaceVersion) + 1n,
                            ),
                          }),
                        };
                      },
                    }
                  : {}),
                events,
                workspace: createWorkspaceState({
                  snapshotRef: restoredWorkspace.snapshotRef,
                  version: "0",
                }),
              }),
            }),
            effectsPort,
            providerFetch,
          },
          async runAssistantPhase() {
            assert.ok(interruptPreparation);
            assert.ok(interrupted, "Foreground entry must follow checkpoint cancellation.");
            assert.equal(
              checkpointRequests.length,
              checkpointsAtInterruption,
              "Foreground admission must precede a replacement snapshot.",
            );
            assert.equal(deliveryBodies.length, 0, "The notification has not reached its provider.");
            const [intent] = await listAssistantOutboxIntents(vaultRoot);
            assert.equal(intent?.status, initialOutboxState === "due_retryable" ? "retryable" : "pending");
            assert.equal(intent?.preparedDispatchToken, null);
            assert.equal(intent?.nextAttemptAt, TEST_NOW);
            assert.equal(intent?.attemptCount, initialOutboxState === "due_retryable" ? 1 : 0);
            foregroundAdmitted = true;
            shutdown.abort();
            return { progressed: false };
          },
          signal: retryCheckpointAbortController.signal,
          vaultRoot,
        },
      );

      if (providerOutcome === "retryable_failure_with_host_abort") {
        await assert.rejects(resultPromise, retryCheckpointAbortReason);
        assert.equal(deliveryBodies.length, expectedProviderSends);
        const abortedOutbox = await listAssistantOutboxIntents(vaultRoot);
        const abortedRetryWakeAt = abortedOutbox.at(0)?.nextAttemptAt ?? null;
        assert.ok(abortedRetryWakeAt);
        assert.deepEqual(
          abortedOutbox.map((intent) => ({
            nextAttemptAt: intent.nextAttemptAt,
            status: intent.status,
          })),
          [{
            nextAttemptAt: abortedRetryWakeAt,
            status: "retryable",
          }],
        );
        const durableRetryWorkspace = checkpointBundles.at(-1);
        assert.ok(durableRetryWorkspace);
        const durableRetryRoot = await mkdtemp(
          path.join(tmpdir(), "murph-workspace-entrypoint-aborted-retry-"),
        );
        try {
          await restoreHostedBundleRoots({
            bytes: durableRetryWorkspace.bytes,
            expectedKind: "vault",
            roots: { vault: durableRetryRoot },
          });
          assert.deepEqual(
            (await listAssistantOutboxIntents(durableRetryRoot)).map(
              (intent) => ({
                nextAttemptAt: intent.nextAttemptAt,
                status: intent.status,
              }),
            ),
            [{
              nextAttemptAt: abortedRetryWakeAt,
              status: "retryable",
            }],
          );
          assert.deepEqual(
            (await readHostedSystemMailboxState(durableRetryRoot)).pending.map(
              (item) => ({
                nextAttemptAt: item.nextAttemptAt,
                status: item.status,
              }),
            ),
            [{
              nextAttemptAt: abortedRetryWakeAt,
              status: "recording",
            }],
          );
        } finally {
          await removeTempRoot(durableRetryRoot);
        }
        return;
      }

      const result = await resultPromise;

      if (interruptPreparation) assert.ok(foregroundAdmitted);
      if (!interruptPreparation && channel === "telegram" && checkpointConversationInputAhead) {
        const preparedWorkspace = checkpointBundles.at(0);
        assert.ok(preparedWorkspace);
        const preparedCheckpointRoot = await mkdtemp(
          path.join(tmpdir(), "murph-workspace-entrypoint-prepared-checkpoint-"),
        );
        try {
          await restoreHostedBundleRoots({
            bytes: preparedWorkspace.bytes,
            expectedKind: "vault",
            roots: { vault: preparedCheckpointRoot },
          });
          assert.deepEqual(
            (await listAssistantOutboxIntents(preparedCheckpointRoot)).map(
              (intent) => ({
                preparedDispatchTokenPresent:
                  intent.preparedDispatchToken !== null,
                status: intent.status,
              }),
            ),
            [{
              preparedDispatchTokenPresent: true,
              status: "sending",
            }],
          );
        } finally {
          await removeTempRoot(preparedCheckpointRoot);
        }
      }

      assert.equal(deliveryBodies.length, expectedProviderSends, JSON.stringify({
        outbox: (await listAssistantOutboxIntents(vaultRoot)).map((intent) => ({
          deliveryIdempotencyKey: intent.deliveryIdempotencyKey,
          status: intent.status,
        })),
        pending: (await readHostedSystemMailboxState(vaultRoot)).pending.map(
          (item) => ({ itemId: item.itemId, status: item.status }),
        ),
        result,
      }));
      if (expectedProviderSends === 1) {
        expect(JSON.stringify(deliveryBodies[0])).toContain(exactText);
      }
      const outboxAfter = await listAssistantOutboxIntents(vaultRoot);
      const providerRetryWakeAt = providerRetries
        ? outboxAfter.at(0)?.nextAttemptAt ?? null
        : null;
      if (providerRetries) {
        assert.ok(providerRetryWakeAt);
        assert.deepEqual(
          outboxAfter.map((intent) => ({
            nextAttemptAt: intent.nextAttemptAt,
            status: intent.status,
          })),
          [{
            nextAttemptAt: providerRetryWakeAt,
            status: "retryable",
          }],
        );
      }
      if (checkpointConversationInputAhead) {
        assert.deepEqual(
          outboxAfter.map((intent) => ({
            nextAttemptAt: intent.nextAttemptAt,
            status: intent.status,
          })),
          [{
            nextAttemptAt: TEST_NOW,
            status:
              initialOutboxState === "due_retryable" ? "retryable" : "pending",
          }],
        );
      }
      const pendingAfter = (await readHostedSystemMailboxState(vaultRoot)).pending;
      if (providerRetries) {
        assert.deepEqual(
          pendingAfter.map((item) => ({
            nextAttemptAt: item.nextAttemptAt,
            status: item.status,
          })),
          [{
            nextAttemptAt: providerRetryWakeAt,
            status: "recording",
          }],
        );
        assert.notEqual(
          checkpointRequests.at(-1)?.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "1",
        );
      } else if (initialOutboxState === "retryable") {
        assert.deepEqual(
          pendingAfter.map((item) => ({
            nextAttemptAt: item.nextAttemptAt,
            status: item.status,
          })),
          [{
            nextAttemptAt: retryWakeAt,
            status: "recording",
          }],
        );
        assert.notEqual(
          checkpointRequests.at(-1)?.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "1",
        );
      } else if (checkpointConversationInputAhead) {
        assert.deepEqual(
          pendingAfter.map((item) => ({
            nextAttemptAt: item.nextAttemptAt,
            status: item.status,
          })),
          [{
            nextAttemptAt: null,
            status: "recording",
          }],
        );
        assert.notEqual(
          checkpointRequests.at(-1)?.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "1",
        );
      } else {
        assert.deepEqual(pendingAfter, []);
        assert.equal(
          checkpointRequests.at(-1)?.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "1",
        );
      }
      if (!interruptPreparation) {
        assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
        assert.equal(mocks.prepareHostedCodexRuntimeEnvironment.mock.calls.length, 0);
      }
      assert.equal(mocks.runAssistantAutomationPass.mock.calls.length, 0);
      if (
        providerOutcome === "success_with_post_provider_canonical_write"
      ) {
        const canonicalCheckpointIndex = checkpointRequests.findIndex(
          (request) => request.reason === "canonical_runtime_commit",
        );
        const finalCheckpointIndex = checkpointRequests
          .map((request) => request.reason)
          .lastIndexOf("idle_shutdown");
        assert.ok(canonicalCheckpointIndex >= 0);
        assert.ok(canonicalCheckpointIndex < finalCheckpointIndex);
      }
      if (providerRetries) {
        assert.equal(result.status, "scheduled");
        assert.equal(result.nextWakeAt, providerRetryWakeAt);
        assert.equal(result.nextWakeReason, "assistant_delivery");
      } else if (initialOutboxState === "retryable") {
        assert.equal(result.status, "scheduled");
        assert.equal(result.nextWakeAt, retryWakeAt);
        assert.equal(result.nextWakeReason, "assistant_delivery");
      } else if (checkpointConversationInputAhead && !interruptPreparation) {
        assert.equal(result.immediateRecheckRequested, true);
        assert.equal(result.status, "scheduled");
        assert.equal(result.nextWakeAt, TEST_NOW);
        assert.equal(result.nextWakeReason, "assistant");
      } else if (!interruptPreparation) {
        assert.equal(result.status, "idle");
        assert.equal(result.nextWakeAt, null);
      }
      if (providerRetries) {
        const durableRetryWorkspace = checkpointBundles.at(-1);
        assert.ok(durableRetryWorkspace);
        const durableRetryRoot = await mkdtemp(
          path.join(tmpdir(), "murph-workspace-entrypoint-durable-retry-"),
        );
        try {
          await restoreHostedBundleRoots({
            bytes: durableRetryWorkspace.bytes,
            expectedKind: "vault",
            roots: { vault: durableRetryRoot },
          });
          assert.deepEqual(
            (await listAssistantOutboxIntents(durableRetryRoot)).map(
              (intent) => ({
                nextAttemptAt: intent.nextAttemptAt,
                status: intent.status,
              }),
            ),
            [{
              nextAttemptAt: providerRetryWakeAt,
              status: "retryable",
            }],
          );
          assert.deepEqual(
            (await readHostedSystemMailboxState(durableRetryRoot)).pending.map(
              (item) => ({
                nextAttemptAt: item.nextAttemptAt,
                status: item.status,
              }),
            ),
            [{
              nextAttemptAt: providerRetryWakeAt,
              status: "recording",
            }],
          );
        } finally {
          await removeTempRoot(durableRetryRoot);
        }

        const durableRetryWorkspaceVersion = String(
          BigInt(
            checkpointRequests.at(-1)?.expectedWorkspaceVersion ?? "0",
          ) + 1n,
        );
        const runColdRetryWorkspace = async (input: {
          attemptId: string;
          workspace: Awaited<ReturnType<typeof createVaultSnapshotBundle>>;
          workspaceVersion: string;
        }) => {
          const coldCheckpointRequests: HostedWorkspaceCheckpointRequest[] = [];
          const coldCheckpointBundles: Array<Awaited<
            ReturnType<typeof createVaultSnapshotBundle>
          >> = [];
          const coldResult = await runHostedWorkspaceRuntimeJobInProcess(
            createWorkspaceRuntimeJobInput({
              platformEnv: { TELEGRAM_BOT_TOKEN: "" },
              forwardedEnv: { LINQ_API_TOKEN: "synthetic-linq-token" },
              request: {
                assistantExecutionBlocked: true,
                attemptId: input.attemptId,
                processingMode: "system_mailbox",
                workspaceVersion: input.workspaceVersion,
              },
              resolvedConfig: {
                channelCapabilities: {
                  emailSendReady: false,
                  telegramBotConfigured: false,
                },
                deviceSync: null,
                managedAutoReplyChannels: [{
                  capabilityReady: true,
                  channel: "linq",
                  memberChannel: "linq",
                }],
              },
            }),
            {
              async createCheckpointSnapshot() {
                const checkpointBundle = await createVaultSnapshotBundle({
                  vaultRoot,
                });
                coldCheckpointBundles.push(checkpointBundle);
                return { snapshotRef: checkpointBundle.snapshotRef };
              },
              async importItem() {
                throw new Error(
                  "Cold-restored retry notification must not import a new row.",
                );
              },
              platform: {
                ...createPlatform({
                  artifactBytesByHash: new Map([
                    [input.workspace.hash, input.workspace.bytes],
                  ]),
                  mailboxPort: createMailboxPort({ events, items: [] }),
                  workspacePort: createWorkspacePort({
                    checkpointRequests: coldCheckpointRequests,
                    events,
                    workspace: createWorkspaceState({
                      snapshotRef: input.workspace.snapshotRef,
                      version: input.workspaceVersion,
                    }),
                  }),
                }),
                effectsPort,
                providerFetch,
              },
              async runAssistantPhase() {
                throw new Error(
                  "Cold-restored retry notification must not enter assistant execution.",
                );
              },
              vaultRoot,
            },
          );
          return {
            checkpointBundles: coldCheckpointBundles,
            checkpointRequests: coldCheckpointRequests,
            result: coldResult,
          };
        };

        const sendsAfterProviderFailure = deliveryBodies.length;
        const beforeRetry = await runColdRetryWorkspace({
          attemptId: "attempt_synthetic_group_join_cold_before_retry",
          workspace: durableRetryWorkspace,
          workspaceVersion: durableRetryWorkspaceVersion,
        });
        assert.equal(deliveryBodies.length, sendsAfterProviderFailure);
        assert.equal(beforeRetry.checkpointRequests.length, 1);
        assert.equal(
          beforeRetry.checkpointRequests[0]?.nextWakeAt,
          providerRetryWakeAt,
        );
        assert.equal(
          beforeRetry.checkpointRequests[0]?.nextWakeReason,
          "assistant_delivery",
        );
        assert.equal(beforeRetry.result.status, "scheduled");
        assert.equal(beforeRetry.result.nextWakeAt, providerRetryWakeAt);
        assert.deepEqual(
          (await listAssistantOutboxIntents(vaultRoot)).map((intent) => ({
            nextAttemptAt: intent.nextAttemptAt,
            status: intent.status,
          })),
          [{
            nextAttemptAt: providerRetryWakeAt,
            status: "retryable",
          }],
        );

        if (!providerRetryWakeAt) {
          throw new Error("Provider retry wake must be available after failure.");
        }
        vi.setSystemTime(new Date(providerRetryWakeAt));
        const beforeRetryWorkspace = beforeRetry.checkpointBundles.at(-1);
        assert.ok(beforeRetryWorkspace);
        const beforeRetryWorkspaceVersion = String(
          BigInt(
            beforeRetry.checkpointRequests.at(-1)
              ?.expectedWorkspaceVersion ?? durableRetryWorkspaceVersion,
          ) + 1n,
        );
        const atRetry = await runColdRetryWorkspace({
          attemptId: "attempt_synthetic_group_join_cold_at_retry",
          workspace: beforeRetryWorkspace,
          workspaceVersion: beforeRetryWorkspaceVersion,
        });
        assert.equal(deliveryBodies.length, sendsAfterProviderFailure + 1);
        assert.deepEqual(
          (await listAssistantOutboxIntents(vaultRoot)).map((intent) =>
            intent.status
          ),
          ["sent"],
        );
        assert.deepEqual(
          (await readHostedSystemMailboxState(vaultRoot)).pending,
          [],
        );
        assert.equal(
          atRetry.checkpointRequests.at(-1)?.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "1",
        );
        assert.equal(atRetry.result.status, "idle");
      }
      if (checkpointConversationInputAhead) {
        if (!interruptPreparation) {
          assert.deepEqual(
            checkpointRequests.map((request) => request.expectedWorkspaceVersion),
            ["0", "1"],
          );
        }
        if (!interruptPreparation && channel === "telegram") {
          const ambiguousWorkspace = checkpointBundles.at(0);
          assert.ok(ambiguousWorkspace);
          const ambiguousCheckpointRequests: HostedWorkspaceCheckpointRequest[] = [];
          const ambiguousResult = await runHostedWorkspaceRuntimeJobInProcess(
            createWorkspaceRuntimeJobInput({
              platformEnv: {
                TELEGRAM_BOT_TOKEN: "synthetic-telegram-token",
              },
              forwardedEnv: { LINQ_API_TOKEN: "" },
              request: {
                assistantExecutionBlocked: true,
                attemptId:
                  "attempt_synthetic_blocked_group_join_restored_telegram_ambiguous",
                processingMode: "system_mailbox",
                workspaceVersion: "1",
              },
              resolvedConfig: {
                channelCapabilities: {
                  emailSendReady: false,
                  telegramBotConfigured: true,
                },
                deviceSync: null,
                managedAutoReplyChannels: [{
                  capabilityReady: true,
                  channel: "telegram",
                  memberChannel: "telegram",
                }],
              },
            }),
            {
              async createCheckpointSnapshot() {
                return {
                  snapshotRef: createSnapshotFixtureRef({
                    hash: "f".repeat(64),
                    size: 512,
                  }),
                };
              },
              async importItem() {
                throw new Error(
                  "Ambiguous Telegram notification must not import a new row.",
                );
              },
              platform: {
                ...createPlatform({
                  artifactBytesByHash: new Map([
                    [ambiguousWorkspace.hash, ambiguousWorkspace.bytes],
                  ]),
                  mailboxPort: createMailboxPort({ events, items: [] }),
                  workspacePort: createWorkspacePort({
                    checkpointRequests: ambiguousCheckpointRequests,
                    events,
                    workspace: createWorkspaceState({
                      snapshotRef: ambiguousWorkspace.snapshotRef,
                      version: "1",
                    }),
                  }),
                }),
                effectsPort,
                providerFetch,
              },
              async runAssistantPhase() {
                throw new Error(
                  "Ambiguous Telegram notification must not enter assistant execution.",
                );
              },
              vaultRoot,
            },
          );

          assert.equal(deliveryBodies.length, 0);
          assert.deepEqual(
            (await listAssistantOutboxIntents(vaultRoot)).map((intent) => ({
              preparedDispatchTokenPresent:
                intent.preparedDispatchToken !== null,
              status: intent.status,
            })),
            [{
              preparedDispatchTokenPresent: true,
              status: "sending",
            }],
          );
          assert.equal(ambiguousResult.status, "scheduled");
          assert.ok(ambiguousResult.nextWakeAt);
          assert.ok(ambiguousResult.nextWakeAt > TEST_NOW);
        }
        const resumedWorkspaceVersion = String(
          BigInt(
            checkpointRequests.at(-1)?.expectedWorkspaceVersion ?? "0",
          ) + 1n,
        );
        const resumedWorkspace = checkpointBundles.at(-1);
        assert.ok(resumedWorkspace);
        const resumedCheckpointRequests: HostedWorkspaceCheckpointRequest[] = [];
        const resumedResult = await runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            platformEnv: {
              TELEGRAM_BOT_TOKEN:
                channel === "telegram" ? "synthetic-telegram-token" : "",
            },
            forwardedEnv: {
              LINQ_API_TOKEN:
                channel === "linq" ? "synthetic-linq-token" : "",
            },
            request: {
              assistantExecutionBlocked: true,
              attemptId:
                "attempt_synthetic_blocked_group_join_restored_after_foreground",
              processingMode: "system_mailbox",
              workspaceVersion: resumedWorkspaceVersion,
            },
            resolvedConfig: {
              channelCapabilities: {
                emailSendReady: false,
                telegramBotConfigured: channel === "telegram",
              },
              deviceSync: null,
              managedAutoReplyChannels: [{
                capabilityReady: true,
                channel,
                memberChannel: channel,
              }],
            },
          }),
          {
            async createCheckpointSnapshot() {
              return {
                snapshotRef: createSnapshotFixtureRef({
                  hash: "e".repeat(64),
                  size: 512,
                }),
              };
            },
            async importItem() {
              throw new Error(
                "Foreground-preempted notification must not import a new row.",
              );
            },
            platform: {
              ...createPlatform({
                artifactBytesByHash: new Map([
                  [resumedWorkspace.hash, resumedWorkspace.bytes],
                ]),
                mailboxPort: createMailboxPort({ events, items: [] }),
                workspacePort: createWorkspacePort({
                  checkpointRequests: resumedCheckpointRequests,
                  events,
                  workspace: createWorkspaceState({
                    snapshotRef: resumedWorkspace.snapshotRef,
                    version: resumedWorkspaceVersion,
                  }),
                }),
              }),
              effectsPort,
              providerFetch,
            },
            async runAssistantPhase() {
              throw new Error(
                "Resumed exact notification must not enter assistant execution.",
              );
            },
            vaultRoot,
          },
        );

        assert.equal(deliveryBodies.length, 1);
        expect(JSON.stringify(deliveryBodies[0])).toContain(exactText);
        assert.deepEqual(
          (await listAssistantOutboxIntents(vaultRoot)).map((intent) =>
            intent.status
          ),
          ["sent"],
        );
        assert.deepEqual(
          (await readHostedSystemMailboxState(vaultRoot)).pending,
          [],
        );
        assert.equal(
          resumedCheckpointRequests.at(-1)?.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "1",
        );
        if (!interruptPreparation) assert.equal(resumedResult.status, "idle");
      }
    } finally {
      if (actualDrainHostedPreparedAssistantDeliveries) {
        mocks.drainHostedPreparedAssistantDeliveries.mockImplementation(
          actualDrainHostedPreparedAssistantDeliveries,
        );
      }
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode delivers ready approvals while independent device work runs", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const approvalEffectIds = [
      "effect_system_mailbox_approval_a",
      "effect_system_mailbox_approval_b",
    ];
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:before-system-mailbox-approvals",
      id: "mailbox_item_system_mailbox_device_before_approvals",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
      occurredAt: "2026-04-26T23:59:00.000Z",
    });
    const approvalItems = approvalEffectIds.map((effectId, index) =>
      createMailboxItem({
        dedupeKey: `runtime.pending-effects-reconcile-requested:${effectId}`,
        id: `mailbox_item_system_mailbox_approval_${index + 1}`,
        kind: "runtime.pending-effects-reconcile-requested",
        lane: "system",
        laneSeq: String(index + 2),
      })
    );
    let assistantPhaseCalls = 0;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.collectHostedAssistantDeliverySideEffects.mockClear();
      mocks.drainHostedPreparedAssistantDeliveries.mockClear();
      mocks.prepareHostedAssistantDeliveryEffectsForDispatch.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      mocks.collectHostedAssistantDeliverySideEffects.mockImplementation(
        async (input) => {
          const effectId = input.preferredEffectIds?.[0] ?? null;
          if (!effectId || !approvalEffectIds.includes(effectId)) {
            return [];
          }
          return [{
            deliveryPhase: "foreground_current_turn",
            effectId,
            fingerprint: `fingerprint_${effectId}`,
            kind: "assistant.delivery",
            payload: {
              actorId: null,
              answeredMailboxItemIds: [],
              bindingDeliveryKind: null,
              bindingDeliveryTarget: null,
              channel: "linq",
              deliverySourceKey: null,
              explicitTarget: null,
              identityId: null,
              idempotencyKey: `assistant-outbox:${effectId}`,
              media: [],
              message: `Synthetic approved delivery ${effectId}`,
              replyToMessageId: null,
              sessionId: "session_system_mailbox_approval_owner",
              subject: null,
              threadId: null,
              threadIsDirect: true,
              transportIdempotent: true,
              turnId: "turn_system_mailbox_approval_owner",
            },
          }];
        },
      );
      mocks.prepareHostedAssistantDeliveryEffectsForDispatch.mockResolvedValue({
        preparedDispatches: [],
      });
      mocks.drainHostedPreparedAssistantDeliveries.mockImplementation(async (input) => {
        assert.ok(deviceSyncPort.fetchSnapshotCalls <= 1);
        for (const effect of input.assistantDeliveryEffects) {
          events.push(`approval.delivery:${effect.effectId}`);
        }
        return [];
      });
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      for (const [index, item] of approvalItems.entries()) {
        await enqueuePendingEffectsSystemMailboxItemForTest({
          effectId: approvalEffectIds[index]!,
          item,
          vaultRoot,
        });
      }
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "3";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const artifactBytesByHash = new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]);
      const runtimeJob = createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_approval_owner",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        });
      const runtimeOptions: Parameters<typeof runHostedWorkspaceRuntimeJobInProcess>[1] = {
          async createCheckpointSnapshot() {
            const snapshot = await createVaultSnapshotBundle({ vaultRoot });
            artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
            return { snapshotRef: snapshot.snapshotRef };
          },
          async importItem() {
            throw new Error("Already-imported approval work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash,
            deviceSyncPort,
            mailboxPort: createMailboxPort({
              events,
              fetchRequests,
              items: [],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase(input) {
            assistantPhaseCalls += 1;
            events.push("approval.foreground-owner");
            return await runHostedWorkspaceAssistantPhase({
              ...input,
              now: () => TEST_NOW,
            });
          },
          vaultRoot,
        };
      const firstResult = await runHostedWorkspaceRuntimeJobInProcess(runtimeJob, runtimeOptions);
      assert.equal(assistantPhaseCalls, 1);
      assert.equal(firstResult.status, "scheduled");
      const checkpoint = checkpointRequests.at(-1);
      assert.ok(checkpoint?.snapshotRef);
      const workspace = createWorkspaceState({
        version: String(BigInt(checkpoint.expectedWorkspaceVersion) + 1n),
        snapshotRef: checkpoint.snapshotRef,
        nextWakeAt: checkpoint.nextWakeAt ?? null,
        nextWakeReason: checkpoint.nextWakeReason ?? null,
        redactedStatus: checkpoint.redactedStatus ?? null,
      });
      const result = await runHostedWorkspaceRuntimeJobInProcess({ ...runtimeJob,
        request: { ...runtimeJob.request, attemptId: "attempt_approval_successor",
          processingMode: "default", workspaceVersion: workspace.version },
      }, { ...runtimeOptions, platform: { ...runtimeOptions.platform,
        workspacePort: createWorkspacePort({ checkpointRequests, events, workspace }) } });
      assert.equal(assistantPhaseCalls, 2);
      assert.deepEqual(
        mocks.collectHostedAssistantDeliverySideEffects.mock.calls.map(
          ([input]) => input.preferredEffectIds ?? [],
        ),
        approvalEffectIds.map((effectId) => [effectId]),
        events.join(","),
      );
      assert.equal(
        mocks.drainHostedPreparedAssistantDeliveries.mock.calls.length,
        2,
        events.join(","),
      );
      assert.deepEqual(
        events.filter((event) => event.startsWith("approval.delivery:")),
        approvalEffectIds.map((effectId) => `approval.delivery:${effectId}`),
        events.join(","),
      );
      assert.ok(events.includes("workspace.checkpoint"), events.join(","));
      assert.ok(deviceSyncPort.fetchSnapshotCalls <= 1);
      const remainingWakeKinds = (await readHostedSystemMailboxState(vaultRoot))
        .pending.map((item) => item.wake.kind);
      assert.equal(
        remainingWakeKinds.includes("runtime.pending-effects-reconcile-requested"),
        false,
      );
      if (deviceSyncPort.fetchSnapshotCalls === 0) {
        assert.ok(remainingWakeKinds.includes("device-sync.wake"));
        assert.equal(result.nextWakeReason, "device-sync.reconcile");
      }
    } finally {
      if (mocks.actualCollectHostedAssistantDeliverySideEffects) {
        mocks.collectHostedAssistantDeliverySideEffects.mockImplementation(
          mocks.actualCollectHostedAssistantDeliverySideEffects,
        );
      }
      if (mocks.actualDrainHostedPreparedAssistantDeliveries) {
        mocks.drainHostedPreparedAssistantDeliveries.mockImplementation(
          mocks.actualDrainHostedPreparedAssistantDeliveries,
        );
      }
      if (mocks.actualPrepareHostedAssistantDeliveryEffectsForDispatch) {
        mocks.prepareHostedAssistantDeliveryEffectsForDispatch.mockImplementation(
          mocks.actualPrepareHostedAssistantDeliveryEffectsForDispatch,
        );
      }
      mocks.collectHostedAssistantDeliverySideEffects.mockClear();
      mocks.drainHostedPreparedAssistantDeliveries.mockClear();
      mocks.prepareHostedAssistantDeliveryEffectsForDispatch.mockClear();
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode schedules retained model-free work when browser refresh defers to a runtime wake", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:browser-refresh-runtime-wake",
      id: "mailbox_item_system_mailbox_device_browser_refresh_runtime_wake",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const refreshImplementation =
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.getMockImplementation();

    mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(async (input) => {
      assert.equal(input.force, false);
      runtimeWakeSignal.notify();
      return {
        source: { fileCount: 0, totalBytes: 0 },
        status: "deferred_runtime_wake",
      };
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_device_browser_refresh_wake",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "f".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Already-imported system mailbox work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            deviceSyncPort,
            mailboxPort: createMailboxPort({
              events,
              fetchRequests,
              items: [],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          runtimeWakeSignal,
          async runAssistantPhase() {
            throw new Error("System mailbox device-sync must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      assert.equal(result.immediateRecheckRequested, undefined);
      assert.equal(result.status, "scheduled");
      assert.equal(result.nextWakeAt, TEST_NOW);
      assert.equal(result.nextWakeReason, "device-sync.reconcile");
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      expect(mocks.refreshHostedBrowserVaultReplicaFromRuntime).toHaveBeenCalledTimes(1);
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "0",
      );
      const state = await readHostedSystemMailboxState(vaultRoot);
      const retained = state.pending.find((item) => item.itemId === deviceItem.id);
      assert.equal(retained?.status, "recording");
      assert.equal(retained?.postCheckpointRecord, null);
    } finally {
      const restoreRefreshImplementation =
        refreshImplementation
        ?? mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime;
      if (restoreRefreshImplementation) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
          restoreRefreshImplementation,
        );
      }
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("recovers a running canonical claim after concurrent device completion and a durable restart", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const artifactGetCalls: string[] = [];
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const staleDefaultWakeAt = "2026-04-26T23:59:00.000Z";
    const staleDeviceWakeAt = "2026-04-26T23:58:00.000Z";
    const runningAt = "2026-04-26T23:59:30.000Z";
    const recoveryWakeAt = "2026-04-27T00:59:30.001Z";
    const automationId = "automation_01JQ8PWXP5A68SQM1W0GYM41XZ";
    const deviceHead = createMailboxItem({
      dedupeKey: "device-sync.wake:stale-default-projection-head",
      id: "mailbox_item_stale_default_projection_device_head",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const deviceSyncPort = createEmptyDeviceSyncPort();
    let assistantPhaseCalls = 0;
    let snapshotOrdinal = 0;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.runAssistantAutomationPass.mockClear();
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await upsertAutomation({
        automationId,
        continuityPolicy: "fresh",
        instructions: "Record one synthetic scheduled check-in.",
        now: new Date(staleDefaultWakeAt),
        route: {
          channel: "linq",
          deliveryTarget: "synthetic_direct_chat",
          identityId: null,
          participantId: null,
          threadId: "synthetic_direct_chat",
          threadIsDirect: true,
        },
        schedule: { at: staleDefaultWakeAt, kind: "at" },
        status: "active",
        title: "Synthetic stale projection check-in",
        vaultRoot,
      });
      const cronAutomationStatePath = resolveAssistantStatePaths(
        vaultRoot,
      ).cronAutomationStatePath;
      await mkdir(path.dirname(cronAutomationStatePath), { recursive: true });
      await writeFile(
        cronAutomationStatePath,
        `${JSON.stringify({
          jobs: [{
            alias: null,
            createdAt: staleDefaultWakeAt,
            jobId: automationId,
            schema: "murph.assistant-canonical-cron-runtime-state.v1",
            sessionId: null,
            state: {
              activatedAt: staleDefaultWakeAt,
              consecutiveFailures: 0,
              lastError: null,
              lastFailedAt: null,
              lastRunAt: null,
              lastSucceededAt: null,
              pendingDeliveryIntentId: null,
              pendingOccurrenceAt: staleDefaultWakeAt,
              retryAfterAt: null,
              runningAt,
              runningClaimId: "claim_synthetic_stale_default",
              runningPid: process.pid,
            },
            updatedAt: runningAt,
          }],
          version: 1,
        }, null, 2)}\n`,
      );
      assert.deepEqual(await getAssistantCronStatus(vaultRoot), {
        dueJobs: 0,
        enabledJobs: 1,
        nextRunAt: recoveryWakeAt,
        runningJobs: 1,
        totalJobs: 1,
      });

      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceHead,
        vaultRoot,
      });
      const pendingBeforeInvocation = structuredClone(
        (await readHostedSystemMailboxState(vaultRoot)).pending,
      );
      assert.deepEqual(
        pendingBeforeInvocation.map((item) => item.mailboxLaneSeq),
        ["1"],
      );
      assert.equal(
        findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: null,
          now: TEST_NOW,
          state: { pending: pendingBeforeInvocation },
        })?.itemId,
        deviceHead.id,
      );
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      let currentWorkspace = createWorkspaceState({
        nextDefaultProcessingWakeAt: staleDefaultWakeAt,
        nextDefaultProcessingWakeReason: "assistant",
        nextWakeAt: staleDeviceWakeAt,
        nextWakeReason: "device-sync.reconcile",
        redactedStatus: {
          hostedMailboxBlockedCount: 0,
          hostedMailboxConversationImportedSeq: "0",
          hostedMailboxFetchedCount: 0,
          hostedMailboxImportedCount: 0,
          hostedMailboxRetryableBlockedCount: 0,
          hostedMailboxSystemHandledThroughSeq: "0",
          hostedMailboxSystemImportedSeq: "1",
        },
        snapshotRef: restoredWorkspace.snapshotRef,
        systemMailboxProgressGeneration: "1",
        version: "0",
      });
      const workspacePort: HostedRuntimeWorkspacePort = {
        async checkpoint(request) {
          events.push("workspace.checkpoint");
          checkpointRequests.push(request);
          currentWorkspace = createWorkspaceState({
            inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
            nextDefaultProcessingWakeAt:
              request.nextDefaultProcessingWakeAt ?? null,
            nextDefaultProcessingWakeReason:
              request.nextDefaultProcessingWakeReason ?? null,
            nextWakeAt: request.nextWakeAt ?? null,
            nextWakeReason: request.nextWakeReason ?? null,
            redactedStatus: request.redactedStatus ?? null,
            snapshotRef: request.snapshotRef,
            systemMailboxProgressGeneration:
              request.systemMailboxProgressGeneration ?? null,
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
          });
          return {
            checkpointed: true,
            workspace: currentWorkspace,
          };
        },
        async read() {
          events.push("workspace.read");
          return {
            fetchedAt: TEST_NOW,
            workspace: currentWorkspace,
          };
        },
      };
      const platform = createPlatform({
        artifactBytesByHash,
        artifactGetCalls,
        deviceSyncPort,
        mailboxPort: createMailboxPort({
          events,
          fetchRequests,
          items: [],
        }),
        workspacePort,
      });
      const createCheckpointSnapshot = async () => {
        snapshotOrdinal += 1;
        const snapshot = await createVaultSnapshotBundle({
          vaultRoot,
        });
        artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
        return { snapshotRef: snapshot.snapshotRef };
      };

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_stale_default_projection",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          createCheckpointSnapshot,
          async importItem() {
            throw new Error("The restored 0/1/1 mailbox must not import a new row.");
          },
          platform,
          async runAssistantPhase(input) {
            assistantPhaseCalls += 1;
            const phaseResult = await runHostedWorkspaceAssistantPhase({
              ...input,
              now: () => TEST_NOW,
            });
            assert.equal(phaseResult.progressed, false);
            assert.equal(phaseResult.nextWakeAt, recoveryWakeAt);
            assert.equal(phaseResult.nextWakeReason, undefined);
            return phaseResult;
          },
          vaultRoot,
        },
      );

      assert.equal(assistantPhaseCalls, 1);
      assert.equal(checkpointRequests.length, 3);
      const checkpoint = checkpointRequests.at(-1);
      assert.ok(checkpoint);
      assert.equal(checkpoint.reason, "canonical_runtime_commit");
      assert.equal(checkpoint.expectedWorkspaceVersion, "2");
      assert.equal(checkpoint.nextWakeAt, null);
      assert.equal(checkpoint.nextWakeReason, null);
      assert.equal(
        checkpoint.nextDefaultProcessingWakeAt,
        recoveryWakeAt,
      );
      assert.equal(checkpoint.nextDefaultProcessingWakeReason, "assistant");
      assert.equal(checkpoint.systemMailboxProgressGeneration, "1");
      assert.equal(
        checkpoint.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.equal(
        checkpoint.redactedStatus?.hostedMailboxSystemImportedSeq,
        "1",
      );
      assert.equal(checkpoint.redactedStatus?.hostedMailboxFetchedCount, 0);
      assert.equal(checkpoint.redactedStatus?.hostedMailboxImportedCount, 0);
      assert.equal(result.status, "idle");
      assert.equal(result.immediateRecheckRequested, undefined);
      assert.equal(result.nextWakeAt, null);
      assert.equal(result.nextWakeReason, undefined);
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.equal(mocks.runAssistantAutomationPass.mock.calls.length, 0);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending,
        [],
      );
      assert.equal(currentWorkspace.version, "3");
      assert.deepEqual(currentWorkspace.snapshotRef, checkpoint.snapshotRef);
      const checkpointSnapshotRef = checkpoint.snapshotRef;
      assert.ok(isHostedWorkspaceSnapshotV2Ref(checkpointSnapshotRef));
      assert.equal(
        artifactBytesByHash.has(checkpointSnapshotRef.archive.plaintextArchiveSha256),
        true,
      );

      const checkpointCountBeforeSystemPass = checkpointRequests.length;
      const artifactGetCountBeforeSystemPass = artifactGetCalls.length;
      const fetchCountBeforeSystemPass = fetchRequests.length;
      const systemResult = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_stale_default_projection_system_handoff",
            processingMode: "system_mailbox",
            workspaceVersion: currentWorkspace.version,
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          createCheckpointSnapshot,
          async importItem() {
            throw new Error("The handed-off 0/1/1 mailbox must not import a new row.");
          },
          platform,
          async runAssistantPhase() {
            throw new Error("The system owner handoff must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      const systemPassCheckpoints = checkpointRequests.slice(
        checkpointCountBeforeSystemPass,
      );
      assert.ok(systemPassCheckpoints.length > 0);
      const systemCheckpoint = systemPassCheckpoints.at(-1);
      assert.ok(systemCheckpoint);
      assert.equal(
        systemCheckpoint.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.equal(
        systemCheckpoint.redactedStatus?.hostedMailboxSystemImportedSeq,
        "1",
      );
      assert.equal(
        systemPassCheckpoints.every((request) =>
          request.systemMailboxProgressGeneration === "1"
        ),
        true,
      );
      assert.equal(currentWorkspace.systemMailboxProgressGeneration, "1");
      assert.equal(
        artifactGetCalls.slice(artifactGetCountBeforeSystemPass).includes(
          checkpointSnapshotRef.archive.plaintextArchiveSha256,
        ),
        true,
      );
      assert.deepEqual(
        fetchRequests.slice(fetchCountBeforeSystemPass).map((request) =>
          request.lanes.map((lane) => ({
            importedSeq: lane.importedSeq,
            lane: lane.lane,
          }))
        ),
        [[{ importedSeq: "1", lane: "system" }], [{ importedSeq: "1", lane: "system" }]],
      );
      assert.equal(systemResult.status, "scheduled");
      assert.equal(systemResult.nextWakeAt, recoveryWakeAt);
      assert.equal(systemResult.nextWakeReason, "assistant");
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.equal(assistantPhaseCalls, 1);
      assert.equal(mocks.runAssistantAutomationPass.mock.calls.length, 0);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending,
        [],
      );

      vi.setSystemTime(new Date(recoveryWakeAt));
      const recoveryResult = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_running_claim_recovery",
            workspaceVersion: currentWorkspace.version,
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          createCheckpointSnapshot,
          async importItem() {
            throw new Error("The recovery pass must not import a mailbox row.");
          },
          platform,
          async runAssistantPhase(input) {
            assistantPhaseCalls += 1;
            return await runHostedWorkspaceAssistantPhase({
              ...input,
              now: () => recoveryWakeAt,
            });
          },
          vaultRoot,
        },
      );

      assert.equal(recoveryResult.status, "idle");
      assert.equal(recoveryResult.nextWakeAt, null);
      assert.equal(recoveryResult.nextWakeReason, undefined);
      assert.equal(assistantPhaseCalls, 2);
      assert.equal(mocks.runAssistantAutomationPass.mock.calls.length, 1);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.deepEqual(await getAssistantCronStatus(vaultRoot), {
        dueJobs: 0,
        enabledJobs: 0,
        nextRunAt: null,
        runningJobs: 0,
        totalJobs: 0,
      });
      await expect(showAutomation({ automationId, vaultRoot })).resolves.toMatchObject({
        status: "archived",
      });
    } finally {
      mocks.runAssistantAutomationPass.mockClear();
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("default foreground hands a timed-out browser refresh to the model-free system owner", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const conversationItem = createMailboxItem({
      id: "mailbox_item_default_browser_vault_foreground",
    });
    const refreshItem = createMailboxItem({
      dedupeKey: "runtime.browser-vault-refresh-requested:default-timeout-retry",
      id: "mailbox_item_default_browser_vault_timeout_retry",
      kind: "runtime.browser-vault-refresh-requested",
      lane: "system",
      laneSeq: "1",
    });
    const refreshWake = buildHostedExecutionRuntimeControlWake({
      eventId: refreshItem.dedupeKey,
      kind: "runtime.browser-vault-refresh-requested",
      occurredAt: refreshItem.occurredAt,
      userId: TEST_USER_ID,
    });
    const refreshImplementation =
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.getMockImplementation();
    const automationImplementation =
      mocks.runAssistantAutomationPass.getMockImplementation();
    const foregroundAssistantInputIds: string[] = [];
    const importedRefreshRecords: Array<
      Awaited<ReturnType<typeof readHostedSystemMailboxState>>["pending"][number]
    > = [];
    let importedForegroundAssistantInputId: string | null = null;
    let forcedRefreshCalls = 0;
    let snapshotIndex = 0;

    mocks.runAssistantAutomationPass.mockImplementation(
      async (automationInput: RunAssistantAutomationPassInput) => {
        const candidates = await automationInput.inputSource?.listInputCandidates({
          afterCursor: null,
          limit: 10,
          sourceId: "linq",
        });
        const inputIds = candidates?.inputs.map((candidate) => candidate.event.inputId) ?? [];
        if (inputIds.length === 0) {
          return {
            currentTurnDeliveryIntentIds: [],
            nextWakeAt: null,
            progressed: false,
          };
        }

        events.push("foreground.default-work");
        foregroundAssistantInputIds.push(...inputIds);
        for (const inputId of inputIds) {
          await writeSyntheticAssistantAutoReplyTerminalEvidence({
            inputId,
            vaultRoot,
          });
        }
        return {
          currentTurnDeliveryIntentIds: [],
          nextWakeAt: null,
          progressed: true,
        };
      },
    );
    mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(async (input) => {
      if (input.force !== true) {
        return { status: "skipped_no_port" };
      }
      forcedRefreshCalls += 1;
      events.push(`browser-vault.refresh:${forcedRefreshCalls}`);
      if (forcedRefreshCalls === 1) {
        assert.equal(input.attempt, "initial");
        return {
          attempt: "initial",
          configuredTimeoutMs: 30_000,
          currentStepElapsedMs: 8_000,
          refreshElapsedMs: 30_000,
          refreshStage: "replica_serialization",
          refreshStep: "replica_serialization",
          source: { fileCount: 2, totalBytes: 1_024 },
          status: "deferred_timeout",
        };
      }
      if (forcedRefreshCalls === 2) {
        assert.equal(input.attempt, "retry");
        const publishedReplicaRef = createBrowserVaultReplicaRef({
          generatedAt: new Date().toISOString(),
          generation: 1,
          source: {
            dataVersion: "browser-vault-default-timeout-retry",
            sourceBundleHash: "e".repeat(64),
          },
        });
        return {
          byteLength: publishedReplicaRef.byteLength,
          content: {
            entities: 0,
            hasPrivateContent: false,
            labResultRows: 0,
            metricGoalProgressRows: 0,
            metricRows: 0,
            metricSelectionRows: 0,
            searchRows: 0,
            sourceHealthRows: 0,
            timelineRows: 0,
            weeklySampleSummaries: 0,
          },
          freshness: {
            freshness: "stale",
            reason: "missing",
            shouldRefresh: true,
          },
          replicaRef: publishedReplicaRef,
          source: { fileCount: 2, totalBytes: 1_024 },
          status: "published",
        };
      }
      throw new Error("A terminal Browser Vault refresh must not retry again.");
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      let currentWorkspace = createWorkspaceState({
        nextWakeAt: TEST_NOW,
        nextWakeReason: "assistant",
        redactedStatus: {
          hostedMailboxBlockedCount: 0,
          hostedMailboxConversationImportedSeq: "0",
          hostedMailboxFetchedCount: 0,
          hostedMailboxImportedCount: 0,
          hostedMailboxRetryableBlockedCount: 0,
          hostedMailboxSystemHandledThroughSeq: "0",
          hostedMailboxSystemImportedSeq: "0",
        },
        snapshotRef: restoredWorkspace.snapshotRef,
        version: "0",
      });
      const workspacePort: HostedRuntimeWorkspacePort = {
        async checkpoint(request) {
          events.push("workspace.checkpoint");
          checkpointRequests.push(request);
          currentWorkspace = createWorkspaceState({
            browserVaultReplicaRef: currentWorkspace.browserVaultReplicaRef ?? null,
            inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
            ...(request.systemMailboxProgressGeneration === undefined
              ? {}
              : {
                  nextDefaultProcessingWakeAt:
                    request.nextDefaultProcessingWakeAt ?? null,
                  nextDefaultProcessingWakeReason:
                    request.nextDefaultProcessingWakeReason ?? null,
                  systemMailboxProgressGeneration:
                    request.systemMailboxProgressGeneration,
                }),
            nextWakeAt: request.nextWakeAt ?? null,
            nextWakeReason: request.nextWakeReason ?? null,
            redactedStatus: request.redactedStatus ?? null,
            snapshotRef: request.snapshotRef,
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
          });
          return {
            checkpointed: true,
            workspace: currentWorkspace,
          };
        },
        async read() {
          events.push("workspace.read");
          return {
            fetchedAt: new Date().toISOString(),
            workspace: currentWorkspace,
          };
        },
      };
      const platform = createPlatform({
        artifactBytesByHash,
        mailboxPort: createMailboxPort({
          events,
          items: [conversationItem, refreshItem],
        }),
        workspacePort,
      });
      const runWorkspacePass = async (
        attemptId: string,
        processingMode: "default" | "system_mailbox" = "default",
      ) =>
        await runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: {
              ...(processingMode === "system_mailbox"
                ? {
                    assistantExecutionBlocked: true as const,
                    processingMode,
                  }
                : {}),
              attemptId,
              workspaceVersion: currentWorkspace.version,
            },
          }),
          {
            async createCheckpointSnapshot() {
              snapshotIndex += 1;
              const snapshot = await createVaultSnapshotBundle({
                vaultRoot,
              });
              artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
              return { snapshotRef: snapshot.snapshotRef };
            },
            async importItem(item, context) {
              if (item.item.id === refreshItem.id) {
                const outcome = await enqueueHostedSystemMailboxItem({
                  item,
                  vaultRoot,
                  wake: refreshWake,
                });
                const importedRefreshRecord =
                  (await readHostedSystemMailboxState(vaultRoot)).pending.find(
                    (pendingItem) => pendingItem.itemId === refreshItem.id,
                  );
                assert.equal(importedRefreshRecord?.status, "pending");
                assert.ok(importedRefreshRecord);
                importedRefreshRecords.push(structuredClone(importedRefreshRecord));
                return outcome;
              }
              assert.equal(item.item.id, conversationItem.id);
              context?.onConversationInputStaged?.("linq");
              importedForegroundAssistantInputId =
                await stageAssistantInputEventForMailboxItem({
                  item: item.item,
                  vaultRoot,
                });
              return {
                assistantInputId: importedForegroundAssistantInputId,
                status: "imported",
              };
            },
            platform,
            async runAssistantPhase(input) {
              assert.equal(processingMode, "default");
              events.push("assistant.phase");
              return await runHostedWorkspaceAssistantPhase(input);
            },
            vaultRoot,
          },
        );

      const foreground = await runWorkspacePass(
        "attempt_synthetic_default_browser_vault_foreground",
      );

      assert.equal(forcedRefreshCalls, 0);
      assert.equal(foreground.status, "scheduled");
      assert.equal(foreground.immediateRecheckRequested, true);
      // Fresh cron projection preserves the pending mailbox owner's wake;
      // it must not replace that handoff with an assistant-only wake.
      assert.equal(foreground.nextWakeReason, "mailbox");
      const foregroundRecheckAt = foreground.nextWakeAt;
      assert.ok(foregroundRecheckAt);
      assert.equal(currentWorkspace.nextWakeAt, foregroundRecheckAt);
      assert.equal(currentWorkspace.nextWakeReason, "mailbox");
      assert.ok(importedForegroundAssistantInputId);
      assert.deepEqual(foregroundAssistantInputIds, [importedForegroundAssistantInputId]);
      const importedRefreshRecord = importedRefreshRecords[0];
      assert.ok(importedRefreshRecord);
      const foregroundState = await readHostedSystemMailboxState(vaultRoot);
      assert.equal(foregroundState.pending.length, 1);
      const pending = foregroundState.pending[0];
      assert.equal(pending?.itemId, importedRefreshRecord.itemId);
      assert.equal(
        pending?.mailboxDedupeKey,
        importedRefreshRecord.mailboxDedupeKey,
      );
      assert.equal(pending?.mailboxLaneSeq, importedRefreshRecord.mailboxLaneSeq);
      assert.equal(pending?.occurredAt, importedRefreshRecord.occurredAt);
      assert.equal(pending?.requestId, importedRefreshRecord.requestId);
      assert.deepEqual(pending?.wake, importedRefreshRecord.wake);
      assert.equal(pending?.status, "pending");
      assert.equal(pending?.postCheckpointRecord, null);
      assert.equal(pending?.nextAttemptAt, null);
      const checkpointCountAfterForeground = checkpointRequests.length;
      vi.setSystemTime(new Date(foregroundRecheckAt));
      const timeoutInvocationAt = new Date().toISOString();
      const retryAt = new Date(Date.now() + 60_000).toISOString();

      const timedOut = await runWorkspacePass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout",
        "system_mailbox",
      );

      assert.equal(forcedRefreshCalls, 1);
      assert.equal(timedOut.status, "scheduled");
      assert.equal(timedOut.nextWakeAt, retryAt);
      assert.equal(timedOut.nextWakeReason, "assistant");
      assert.equal(timedOut.immediateRecheckRequested, undefined);
      assert.ok(
        requireEventIndex(events, "foreground.default-work")
          < requireEventIndex(events, "browser-vault.refresh:1"),
      );
      const checkpointCountAfterTimeout = checkpointRequests.length;
      assert.ok(checkpointCountAfterTimeout > checkpointCountAfterForeground);
      const timeoutCheckpoint = checkpointRequests.at(-1);
      assert.equal(timeoutCheckpoint?.nextWakeAt, retryAt);
      assert.equal(timeoutCheckpoint?.nextWakeReason, "assistant");
      assert.equal(
        timeoutCheckpoint?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "0",
      );
      const timeoutState = await readHostedSystemMailboxState(vaultRoot);
      assert.equal(timeoutState.pending.length, 1);
      const retained = timeoutState.pending[0];
      assert.equal(retained?.itemId, importedRefreshRecord.itemId);
      assert.equal(
        retained?.mailboxDedupeKey,
        importedRefreshRecord.mailboxDedupeKey,
      );
      assert.equal(retained?.mailboxLaneSeq, importedRefreshRecord.mailboxLaneSeq);
      assert.equal(retained?.occurredAt, importedRefreshRecord.occurredAt);
      assert.equal(retained?.requestId, importedRefreshRecord.requestId);
      assert.deepEqual(retained?.wake, importedRefreshRecord.wake);
      assert.equal(retained?.status, "recording");
      assert.equal(retained?.postCheckpointRecord, null);
      assert.equal(retained?.nextAttemptAt, retryAt);

      vi.setSystemTime(new Date(Date.parse(timeoutInvocationAt) + 30_000));
      const beforeRetry = await runWorkspacePass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout_before_retry",
        "system_mailbox",
      );

      assert.equal(forcedRefreshCalls, 1);
      assert.equal(beforeRetry.status, "scheduled");
      const deferredDefaultOwnerWakeAt = beforeRetry.nextWakeAt;
      assert.ok(deferredDefaultOwnerWakeAt);
      assert.notEqual(deferredDefaultOwnerWakeAt, retryAt);
      assert.ok(Date.parse(deferredDefaultOwnerWakeAt) > Date.parse(retryAt));
      assert.equal(beforeRetry.nextWakeReason, "assistant");
      assert.equal(beforeRetry.immediateRecheckRequested, undefined);
      assert.equal(checkpointRequests.length, checkpointCountAfterTimeout);
      assert.equal(currentWorkspace.nextWakeAt, retryAt);
      assert.equal(currentWorkspace.nextWakeReason, "assistant");
      const beforeRetryRecord = (await readHostedSystemMailboxState(vaultRoot)).pending[0];
      assert.deepEqual(beforeRetryRecord, retained);

      vi.setSystemTime(new Date(retryAt));
      const published = await runWorkspacePass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout_published",
        "system_mailbox",
      );

      const publicationCheckpoint = checkpointRequests.at(-1);
      const expectedRetentionWakeAt = new Date(
        Date.parse(conversationItem.createdAt) + 30 * 24 * 60 * 60 * 1000,
      ).toISOString();
      assert.equal(forcedRefreshCalls, 2);
      assert.equal(published.status, "scheduled");
      assert.equal(published.immediateRecheckRequested, undefined);
      assert.equal(published.nextWakeAt, deferredDefaultOwnerWakeAt);
      assert.equal(published.nextWakeReason, "assistant");
      assert.ok(
        Date.parse(deferredDefaultOwnerWakeAt)
          < Date.parse(expectedRetentionWakeAt),
      );
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.equal(publicationCheckpoint?.nextWakeAt, deferredDefaultOwnerWakeAt);
      assert.equal(publicationCheckpoint?.nextWakeReason, "assistant");
      assert.equal(
        publicationCheckpoint?.inboxMediaRetentionWakeAt,
        expectedRetentionWakeAt,
      );
      assert.equal(
        publicationCheckpoint?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
    } finally {
      if (automationImplementation) {
        mocks.runAssistantAutomationPass.mockImplementation(automationImplementation);
      }
      const restoreRefreshImplementation =
        refreshImplementation
        ?? mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime;
      if (restoreRefreshImplementation) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
          restoreRefreshImplementation,
        );
      }
      mocks.runAssistantAutomationPass.mockClear();
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode preserves one browser timeout retry across projection backoff and exposes its successor", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const logRequests: HostedRuntimeLogRequest[] = [];
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const events: string[] = [];
    const previousStdIoLogSetting = process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
    const refreshItem = createMailboxItem({
      dedupeKey: "runtime.browser-vault-refresh-requested:timeout-retry",
      id: "mailbox_item_system_mailbox_browser_vault_timeout_retry",
      kind: "runtime.browser-vault-refresh-requested",
      lane: "system",
      laneSeq: "1",
    });
    const refreshWake = buildHostedExecutionRuntimeControlWake({
      eventId: refreshItem.dedupeKey,
      kind: "runtime.browser-vault-refresh-requested",
      occurredAt: refreshItem.occurredAt,
      userId: TEST_USER_ID,
    });
    const successorText = "Synthetic Browser Vault successor completed.";
    const successorDeliveryKey = "group-join:browser-vault-timeout-successor";
    const successorDedupeKey =
      `assistant.notification.requested:${successorDeliveryKey}`;
    const successorItem = createMailboxItem({
      dedupeKey: successorDedupeKey,
      id: "mailbox_item_system_mailbox_browser_vault_timeout_successor",
      kind: "assistant.notification.requested",
      lane: "system",
      laneSeq: "2",
    });
    const successorTarget = "synthetic_browser_vault_timeout_successor";
    const successorIdentityId = "hbidx:phone:v1:browser-vault-timeout-successor";
    const successorThreadId = "hbidx:thread:v1:browser-vault-timeout-successor";
    const successorWake = buildHostedExecutionAssistantNotificationRequestedWake({
      eventId: successorDedupeKey,
      memberId: TEST_USER_ID,
      notification: {
        deliveryDispatchMode: "queue-only",
        deliveryDedupeToken: successorDeliveryKey,
        deliveryIdempotencyKey: successorDeliveryKey,
        instructions: "Send the exact synthetic completion text.",
        responsePolicy: {
          kind: "require_send_exact_text",
          text: successorText,
        },
        route: {
          actorId: null,
          channel: "linq",
          delivery: {
            kind: "thread",
            target: successorTarget,
          },
          identityId: successorIdentityId,
          threadId: successorThreadId,
          threadIsDirect: true,
        },
      },
      occurredAt: TEST_NOW,
    });
    const refreshImplementation =
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.getMockImplementation();
    const projectionRetryAt = new Date(
      Date.parse(TEST_NOW) + 60_000,
    ).toISOString();
    const timeoutRetryAt = new Date(
      Date.parse(projectionRetryAt) + 60_000,
    ).toISOString();
    const projectionRetryAfterTimeoutAt = new Date(
      Date.parse(timeoutRetryAt) + 60_000,
    ).toISOString();
    const successorAt = new Date(
      Date.parse(projectionRetryAfterTimeoutAt) + 30_000,
    ).toISOString();
    const thirdRetryAt = new Date(
      Date.parse(projectionRetryAfterTimeoutAt) + 60_000,
    ).toISOString();
    let projectionReads = 0;
    let projectionShouldFail = true;
    let refreshCalls = 0;
    let snapshotIndex = 0;

    mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(async (input) => {
      assert.equal(input.force, true);
      refreshCalls += 1;
      if (refreshCalls === 1) {
        assert.equal(input.attempt, "initial");
        return {
          attempt: "initial",
          configuredTimeoutMs: 30_000,
          currentStepElapsedMs: 9_000,
          refreshElapsedMs: 30_000,
          refreshStage: "replica_construction",
          refreshStep: "replica_construction_experiment_outcome_read",
          source: { fileCount: 2, totalBytes: 1_024 },
          status: "deferred_timeout",
        };
      }
      if (refreshCalls === 2) {
        assert.equal(input.attempt, "retry");
        return {
          attempt: "retry",
          configuredTimeoutMs: 30_000,
          currentStepElapsedMs: 18_000,
          refreshElapsedMs: 30_000,
          refreshStage: "replica_construction",
          refreshStep: "replica_construction_projection",
          source: { fileCount: 2, totalBytes: 1_024 },
          status: "deferred_timeout",
        };
      }
      throw new Error("A second Browser Vault timeout must terminalize without a third refresh.");
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = "1";
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedRuntimeControlSystemMailboxItem(refreshItem),
        vaultRoot,
        wake: refreshWake,
      });
      await enqueueHostedSystemMailboxItem({
        item: {
          item: successorItem,
          payload: {
            payloadCiphertext: "ciphertext",
            payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
            requestId: `request_${successorItem.id}`,
            source: "inline",
            status: "resolved",
          },
          route: {
            action: "dispatch-assistant-notification",
            advanceProgress: true,
            itemRef: {
              id: successorItem.id,
              kind: successorItem.kind,
              lane: successorItem.lane,
              laneSeq: successorItem.laneSeq,
            },
            state: "route",
          },
        },
        vaultRoot,
        wake: successorWake,
      });
      await updateHostedSystemMailboxState(vaultRoot, (state) => ({
        pending: state.pending.map((item) =>
          item.itemId === refreshItem.id
            ? {
                ...item,
                attemptCount: 1,
                lastAttemptAt: "2026-04-26T23:59:00.000Z",
                postCheckpointRecord: null,
                status: "recording" as const,
              }
            : item.itemId === successorItem.id
              ? {
                  ...item,
                  attemptCount: 1,
                  lastAttemptAt: TEST_NOW,
                  nextAttemptAt: successorAt,
                  status: "recording" as const,
                }
              : item
        ),
      }));
      const successorIntent = await createAssistantOutboxIntent({
        channel: "linq",
        createdAt: TEST_NOW,
        dedupeToken: successorDeliveryKey,
        deliveryIdempotencyKey: successorDeliveryKey,
        deliveryTransportIdempotent: true,
        explicitTarget: successorTarget,
        identityId: successorIdentityId,
        message: successorText,
        sessionId: "session_browser_vault_timeout_successor",
        threadId: successorThreadId,
        threadIsDirect: true,
        turnId: "turn_browser_vault_timeout_successor",
        vault: vaultRoot,
      });
      const sentSuccessorIntent = await markAssistantOutboxIntentSentById({
        delivery: {
          channel: "linq",
          idempotencyKey: successorDeliveryKey,
          messageLength: successorText.length,
          providerMessageId: "provider_browser_vault_timeout_successor",
          providerThreadId: successorTarget,
          sentAt: TEST_NOW,
          target: successorTarget,
          targetKind: "explicit",
        },
        intentId: successorIntent.intentId,
        vault: vaultRoot,
      });
      assert.equal(sentSuccessorIntent?.status, "sent");
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "2";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      let currentWorkspace = createWorkspaceState({
        nextWakeAt: TEST_NOW,
        nextWakeReason: "assistant",
        redactedStatus: {
          hostedMailboxBlockedCount: 0,
          hostedMailboxConversationImportedSeq: "0",
          hostedMailboxFetchedCount: 0,
          hostedMailboxImportedCount: 0,
          hostedMailboxRetryableBlockedCount: 0,
          hostedMailboxSystemHandledThroughSeq: "0",
          hostedMailboxSystemImportedSeq: "2",
        },
        snapshotRef: restoredWorkspace.snapshotRef,
        version: "0",
      });
      const workspacePort: HostedRuntimeWorkspacePort = {
        async checkpoint(request) {
          parseHostedWorkspaceCheckpointRequest(request);
          events.push("workspace.checkpoint");
          checkpointRequests.push(request);
          currentWorkspace = createWorkspaceState({
            browserVaultReplicaRef: currentWorkspace.browserVaultReplicaRef ?? null,
            inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
            ...(request.systemMailboxProgressGeneration === undefined
              ? {}
              : {
                  nextDefaultProcessingWakeAt:
                    request.nextDefaultProcessingWakeAt ?? null,
                  nextDefaultProcessingWakeReason:
                    request.nextDefaultProcessingWakeReason ?? null,
                  systemMailboxProgressGeneration:
                    request.systemMailboxProgressGeneration,
                }),
            nextWakeAt: request.nextWakeAt ?? null,
            nextWakeReason: request.nextWakeReason ?? null,
            redactedStatus: request.redactedStatus ?? null,
            snapshotRef: request.snapshotRef,
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
          });
          return {
            checkpointed: true,
            workspace: currentWorkspace,
          };
        },
        async read() {
          events.push("workspace.read");
          return {
            fetchedAt: new Date().toISOString(),
            workspace: currentWorkspace,
          };
        },
      };
      const persistHarnessVaultState = async (label: string) => {
        snapshotIndex += 1;
        const snapshot = await createVaultSnapshotBundle({
          vaultRoot,
        });
        artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
        currentWorkspace = {
          ...currentWorkspace,
          snapshotRef: snapshot.snapshotRef,
        };
      };
      const platform = createPlatform({
        artifactBytesByHash,
        logRequests,
        mailboxPort: createMailboxPort({ events, items: [] }),
        vaultSharePort: {
          async listActiveProjectionScopes() {
            projectionReads += 1;
            if (projectionShouldFail) {
              throw new Error("Synthetic Browser Vault projection failure.");
            }
            return {
              projectionKinds: [],
              projectionScopes: [],
            };
          },
          async deliver() {
            throw new Error("No Browser Vault projection should be delivered.");
          },
        },
        workspacePort,
      });
      const runSystemPass = async (attemptId: string) =>
        parseHostedWorkspaceInvocationResult(await runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: {
              assistantExecutionBlocked: true,
              attemptId,
              processingMode: "system_mailbox",
              workspaceVersion: currentWorkspace.version,
            },
          }),
          {
            async createCheckpointSnapshot() {
              snapshotIndex += 1;
              const snapshot = await createVaultSnapshotBundle({
                vaultRoot,
              });
              artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
              return { snapshotRef: snapshot.snapshotRef };
            },
            async importItem() {
              throw new Error("Already-imported Browser Vault refresh work must not import a new row.");
            },
            platform,
            async runAssistantPhase() {
              throw new Error("System mailbox Browser Vault refresh must not enter assistant phase.");
            },
            vaultRoot,
          },
        ));

      const projectionFailedBeforeRefresh = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_projection_before_timeout",
      );

      assert.equal(refreshCalls, 0);
      assert.equal(projectionReads, 1);
      assert.equal(projectionFailedBeforeRefresh.status, "scheduled");
      assert.equal(projectionFailedBeforeRefresh.nextWakeAt, projectionRetryAt);
      assert.equal(projectionFailedBeforeRefresh.nextWakeReason, "assistant");
      assert.equal(projectionFailedBeforeRefresh.immediateRecheckRequested, undefined);
      await drainHostedRuntimeLogWritesBestEffort();
      for (const request of logRequests) parseHostedRuntimeLogRequest(request);
      assert.deepEqual(
        logRequests.flatMap((request) => request.entries)
          .filter((entry) => entry.eventCode === "runtime.invocation_finished")
          .map((entry) => entry.redactedJson),
        [{
          hostedMailboxSystemFirstPendingDiagnostics: [
            "headDue=false", "headDeviceSync=false", "headAttempted=true", "headRecording=true",
          ],
          hostedMailboxSystemFirstPendingClassifierFailures: ["wake_not_device_sync"],
          hostedMailboxSystemFirstPendingSeq: "1",
          hostedMailboxSystemHandledThroughSeq: "0",
          hostedMailboxSystemImportedSeq: "2",
          invocationStatus: "scheduled",
          nextWakeAt: projectionRetryAt,
          nextWakeReason: "assistant",
          processingMode: "system_mailbox",
          runtimeReleaseSha: null,
        }],
      );
      assert.deepEqual(
        projectionFailedBeforeRefresh.redactedStatus
          ?.hostedMailboxSystemDeviceSyncContinuationSeqs,
        [],
      );
      assert.equal(checkpointRequests.length, 0);
      const stateAfterProjectionFailure =
        await readHostedSystemMailboxState(vaultRoot);
      assert.equal(stateAfterProjectionFailure.pending.length, 2);
      const projectionBackoffItem = stateAfterProjectionFailure.pending.find(
        (item) => item.itemId === refreshItem.id,
      );
      assert.ok(projectionBackoffItem);
      assert.equal(projectionBackoffItem.status, "recording");
      assert.equal(projectionBackoffItem.postCheckpointRecord, null);
      assert.equal(projectionBackoffItem.nextAttemptAt, projectionRetryAt);
      assert.equal(
        projectionBackoffItem.lastErrorCode,
        "HOSTED_VAULT_SHARE_PROJECTION_FAILED",
      );
      assert.equal(
        projectionBackoffItem.lastErrorMessage,
        "Vault-share projection failed before device-sync acknowledgement.",
      );
      await persistHarnessVaultState("projection-before-timeout");

      projectionShouldFail = false;
      vi.setSystemTime(new Date(projectionRetryAt));
      const timedOut = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout",
      );

      assert.equal(refreshCalls, 1);
      assert.equal(projectionReads, 2);
      assert.equal(timedOut.status, "scheduled");
      assert.equal(timedOut.nextWakeAt, timeoutRetryAt);
      assert.equal(timedOut.nextWakeReason, "assistant");
      assert.equal(timedOut.immediateRecheckRequested, undefined);
      const checkpointCountAfterTimeout = checkpointRequests.length;
      assert.equal(checkpointCountAfterTimeout, 1);
      const timeoutCheckpoint = checkpointRequests.at(-1);
      assert.equal(timeoutCheckpoint?.nextWakeAt, timeoutRetryAt);
      assert.equal(timeoutCheckpoint?.nextWakeReason, "assistant");
      assert.equal(
        checkpointRequests.filter((request) =>
          request.nextWakeAt === timeoutRetryAt
          && request.nextWakeReason === "assistant"
        ).length,
        1,
      );
      assert.equal(
        timeoutCheckpoint?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "0",
      );
      const stateAfterFirstTimeout = await readHostedSystemMailboxState(vaultRoot);
      assert.equal(stateAfterFirstTimeout.pending.length, 2);
      const retained = stateAfterFirstTimeout.pending.find(
        (item) => item.itemId === refreshItem.id,
      );
      const retainedSuccessor = stateAfterFirstTimeout.pending.find(
        (item) => item.itemId === successorItem.id,
      );
      assert.equal(retained?.itemId, refreshItem.id);
      assert.equal(retained?.mailboxDedupeKey, refreshItem.dedupeKey);
      assert.equal(retained?.mailboxLaneSeq, refreshItem.laneSeq);
      assert.equal(retained?.occurredAt, refreshItem.occurredAt);
      assert.deepEqual(retained?.wake, refreshWake);
      assert.equal(retained?.status, "recording");
      assert.equal(retained?.postCheckpointRecord, null);
      assert.equal(retained?.lastErrorCode, null);
      assert.equal(retained?.lastErrorMessage, null);
      assert.equal(retained?.nextAttemptAt, timeoutRetryAt);
      assert.ok(retainedSuccessor);
      assert.equal(
        isHostedSystemMailboxModelFreeExactNotificationItem(retainedSuccessor),
        true,
      );
      assert.equal(retainedSuccessor.nextAttemptAt, successorAt);
      const prematureAt = new Date(
        Date.parse(projectionRetryAt) + 30_000,
      ).toISOString();
      assert.equal(
        findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: null,
          now: prematureAt,
          state: stateAfterFirstTimeout,
        }),
        null,
      );

      vi.setSystemTime(new Date(prematureAt));
      const beforeRetry = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout_before_retry",
      );

      assert.equal(refreshCalls, 1);
      assert.equal(beforeRetry.status, "idle");
      assert.equal(beforeRetry.nextWakeAt, null);
      assert.equal(beforeRetry.nextWakeReason ?? null, null);
      assert.equal(beforeRetry.immediateRecheckRequested, undefined);
      assert.equal(checkpointRequests.length, checkpointCountAfterTimeout);
      assert.equal(currentWorkspace.nextWakeAt, timeoutRetryAt);
      assert.equal(currentWorkspace.nextWakeReason, "assistant");
      const beforeRetryState = await readHostedSystemMailboxState(vaultRoot);
      assert.deepEqual(beforeRetryState, stateAfterFirstTimeout);
      assert.equal(
        findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: null,
          now: timeoutRetryAt,
          state: beforeRetryState,
        })?.itemId,
        refreshItem.id,
      );

      projectionShouldFail = true;
      vi.setSystemTime(new Date(timeoutRetryAt));
      const projectionFailedAfterTimeout = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_projection_before_timeout_retry",
      );

      assert.equal(refreshCalls, 1);
      assert.equal(projectionReads, 3);
      assert.equal(projectionFailedAfterTimeout.status, "scheduled");
      assert.equal(
        projectionFailedAfterTimeout.nextWakeAt,
        projectionRetryAfterTimeoutAt,
      );
      assert.equal(projectionFailedAfterTimeout.nextWakeReason, "assistant");
      assert.equal(projectionFailedAfterTimeout.immediateRecheckRequested, undefined);
      assert.equal(checkpointRequests.length, checkpointCountAfterTimeout);
      const stateAfterProjectionFailureAfterTimeout =
        await readHostedSystemMailboxState(vaultRoot);
      const timeoutRetryItem = stateAfterProjectionFailureAfterTimeout.pending.find(
        (item) => item.itemId === refreshItem.id,
      );
      assert.ok(timeoutRetryItem);
      assert.equal(timeoutRetryItem.status, "recording");
      assert.equal(timeoutRetryItem.postCheckpointRecord, null);
      assert.equal(timeoutRetryItem.lastErrorCode, null);
      assert.equal(timeoutRetryItem.lastErrorMessage, null);
      assert.equal(timeoutRetryItem.nextAttemptAt, projectionRetryAfterTimeoutAt);
      assert.deepEqual(
        stateAfterProjectionFailureAfterTimeout.pending.find(
          (item) => item.itemId === successorItem.id,
        ),
        retainedSuccessor,
      );
      await persistHarnessVaultState("projection-before-timeout-retry");

      projectionShouldFail = false;
      vi.setSystemTime(new Date(projectionRetryAfterTimeoutAt));
      const timedOutAgain = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout_retry",
      );

      assert.equal(refreshCalls, 2);
      assert.equal(projectionReads, 4);
      assert.equal(timedOutAgain.status, "scheduled");
      assert.equal(timedOutAgain.nextWakeAt, successorAt);
      assert.equal(timedOutAgain.nextWakeReason, "mailbox");
      assert.equal(timedOutAgain.immediateRecheckRequested, undefined);
      assert.equal(
        checkpointRequests.length,
        checkpointCountAfterTimeout + 1,
      );
      const checkpointCountAfterSecondTimeout = checkpointRequests.length;
      const secondTimeoutCheckpoint = checkpointRequests.at(-1);
      assert.equal(secondTimeoutCheckpoint?.nextWakeAt, successorAt);
      assert.notEqual(secondTimeoutCheckpoint?.nextWakeAt, thirdRetryAt);
      assert.equal(secondTimeoutCheckpoint?.nextWakeReason, "mailbox");
      assert.equal(
        checkpointRequests.some((request) => request.nextWakeAt === thirdRetryAt),
        false,
      );
      assert.equal(
        secondTimeoutCheckpoint?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      const stateAfterSecondTimeout = await readHostedSystemMailboxState(vaultRoot);
      assert.equal(stateAfterSecondTimeout.pending.length, 1);
      assert.equal(stateAfterSecondTimeout.pending[0]?.itemId, successorItem.id);
      assert.equal(stateAfterSecondTimeout.pending[0]?.nextAttemptAt, successorAt);
      assert.equal(
        stateAfterSecondTimeout.pending.some((item) => item.itemId === refreshItem.id),
        false,
      );
      assert.equal(
        findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: null,
          now: projectionRetryAfterTimeoutAt,
          state: stateAfterSecondTimeout,
        }),
        null,
      );
      assert.equal(
        findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: null,
          now: successorAt,
          state: stateAfterSecondTimeout,
        })?.itemId,
        successorItem.id,
      );

      const initialTimeoutLog = readCapturedRuntimePhaseLogs({
        attemptId: "attempt_synthetic_system_mailbox_browser_vault_timeout",
        spy: consoleInfo,
      }).find((entry) =>
        entry.details.runtimePhase === "browser_vault.refresh"
        && entry.details.runtimePhaseStatus === "done"
        && entry.details.browserVaultRefreshStatus === "deferred_timeout"
      );
      assert.ok(initialTimeoutLog);
      expect(Object.fromEntries(
        Object.entries(initialTimeoutLog.details).filter(([key]) =>
          key.startsWith("browserVault")
        ),
      )).toEqual({
        browserVaultRefreshAttempt: "initial",
        browserVaultRefreshConfiguredTimeoutMs: 30_000,
        browserVaultRefreshCurrentStepElapsedMs: 9_000,
        browserVaultRefreshElapsedMs: 30_000,
        browserVaultRefreshStage: "replica_construction",
        browserVaultRefreshStatus: "deferred_timeout",
        browserVaultRefreshStep:
          "replica_construction_experiment_outcome_read",
        browserVaultReplicaSourceFileCount: 2,
        browserVaultReplicaSourceTotalBytes: 1_024,
      });
      const retryTimeoutLog = readCapturedRuntimePhaseLogs({
        attemptId: "attempt_synthetic_system_mailbox_browser_vault_timeout_retry",
        spy: consoleInfo,
      }).find((entry) =>
        entry.details.runtimePhase === "browser_vault.refresh"
        && entry.details.runtimePhaseStatus === "done"
        && entry.details.browserVaultRefreshStatus === "deferred_timeout"
      );
      assert.ok(retryTimeoutLog);
      expect(Object.fromEntries(
        Object.entries(retryTimeoutLog.details).filter(([key]) =>
          key.startsWith("browserVault")
        ),
      )).toEqual({
        browserVaultRefreshAttempt: "retry",
        browserVaultRefreshConfiguredTimeoutMs: 30_000,
        browserVaultRefreshCurrentStepElapsedMs: 18_000,
        browserVaultRefreshElapsedMs: 30_000,
        browserVaultRefreshStage: "replica_construction",
        browserVaultRefreshStatus: "deferred_timeout",
        browserVaultRefreshStep: "replica_construction_projection",
        browserVaultReplicaSourceFileCount: 2,
        browserVaultReplicaSourceTotalBytes: 1_024,
      });

      vi.setSystemTime(new Date(successorAt));
      const successorProcessed = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout_successor",
      );

      assert.equal(refreshCalls, 2);
      assert.equal(successorProcessed.status, "idle");
      assert.equal(successorProcessed.nextWakeAt, null);
      assert.equal(successorProcessed.nextWakeReason ?? null, null);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.equal(checkpointRequests.length, checkpointCountAfterSecondTimeout + 2);
      const checkpointCountAfterSuccessor = checkpointRequests.length;
      const successorCheckpoint = checkpointRequests.at(-1);
      assert.equal(successorCheckpoint?.nextWakeAt, null);
      assert.equal(successorCheckpoint?.nextWakeReason, null);
      assert.equal(
        successorCheckpoint?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "2",
      );
      const outboxAfterSuccessor = await listAssistantOutboxIntents(vaultRoot);
      assert.equal(
        outboxAfterSuccessor.find((intent) => intent.intentId === successorIntent.intentId)
          ?.status,
        "sent",
      );

      vi.setSystemTime(new Date(thirdRetryAt));
      const afterTerminalization = await runSystemPass(
        "attempt_synthetic_system_mailbox_browser_vault_timeout_after_terminalization",
      );

      assert.equal(refreshCalls, 2);
      assert.equal(afterTerminalization.status, "idle");
      assert.equal(afterTerminalization.nextWakeAt, null);
      assert.equal(afterTerminalization.nextWakeReason ?? null, null);
      assert.equal(checkpointRequests.length, checkpointCountAfterSuccessor);
    } finally {
      await drainHostedRuntimeLogWritesBestEffort();
      if (previousStdIoLogSetting === undefined) {
        delete process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
      } else {
        process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = previousStdIoLogSetting;
      }
      consoleInfo.mockRestore();
      const restoreRefreshImplementation =
        refreshImplementation
        ?? mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime;
      if (restoreRefreshImplementation) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
          restoreRefreshImplementation,
        );
      }
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode terminally records an unchanged oversized replica", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:browser-publish-retry",
      id: "mailbox_item_system_mailbox_device_browser_publish_retry",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const refreshImplementation =
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.getMockImplementation();
    let refreshCalls = 0;
    let snapshotIndex = 0;
    mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(async () => {
      refreshCalls += 1;
      return {
        byteLength: 51 * 1024 * 1024,
        content: {
          entities: 1,
          hasPrivateContent: true,
          labResultRows: 0,
          metricGoalProgressRows: 0,
          metricRows: 1,
          metricSelectionRows: 0,
          searchRows: 0,
          sourceHealthRows: 0,
          timelineRows: 0,
          weeklySampleSummaries: 0,
        },
        maxBytes: 50 * 1024 * 1024,
        source: { fileCount: 1, totalBytes: 51 * 1024 * 1024 },
        status: "refresh_failed_too_large",
      };
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      await updateHostedSystemMailboxState(vaultRoot, (state) => ({
        pending: state.pending.map((item) =>
          item.itemId === deviceItem.id
            ? {
                ...item,
                attemptCount: 1,
                lastAttemptAt: "2026-04-25T23:59:00.000Z",
                postCheckpointRecord: null,
                status: "recording" as const,
              }
            : item
        ),
      }));
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      const createRunOptions = (workspace: HostedWorkspaceState) => ({
        async createCheckpointSnapshot() {
          snapshotIndex += 1;
          const snapshot = await createVaultSnapshotBundle({
            vaultRoot,
          });
          artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
          return {
            snapshotRef: snapshot.snapshotRef,
          };
        },
        async importItem() {
          throw new Error("Already-imported system mailbox work should not import a new row.");
        },
        platform: createPlatform({
          artifactBytesByHash,
          deviceSyncPort,
          mailboxPort: createMailboxPort({
            events,
            fetchRequests,
            items: [],
          }),
          workspacePort: createWorkspacePort({
            checkpointRequests,
            events,
            workspace,
          }),
        }),
        async runAssistantPhase() {
          throw new Error("System mailbox device-sync must not enter assistant phase.");
        },
        vaultRoot,
      });

      const firstResult = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_device_browser_publish_retry",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        createRunOptions(createWorkspaceState({
          nextWakeAt: TEST_NOW,
          nextWakeReason: "device-sync.reconcile",
          redactedStatus: {
            hostedMailboxBlockedCount: 0,
            hostedMailboxConversationImportedSeq: "0",
            hostedMailboxFetchedCount: 0,
            hostedMailboxImportedCount: 0,
            hostedMailboxRetryableBlockedCount: 0,
            hostedMailboxSystemHandledThroughSeq: "0",
            hostedMailboxSystemImportedSeq: "1",
          },
          snapshotRef: restoredWorkspace.snapshotRef,
          version: "0",
        })),
      );

      assert.equal(refreshCalls, 1);
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 0);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.equal(firstResult.status, "idle");
      assert.equal(firstResult.nextWakeAt, null);
      assert.equal(firstResult.nextWakeReason ?? null, null);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.equal(checkpointRequests.at(-1)?.nextWakeAt, null);
      assert.equal(checkpointRequests.at(-1)?.nextWakeReason, null);
    } finally {
      const restoreRefreshImplementation =
        refreshImplementation
        ?? mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime;
      if (restoreRefreshImplementation) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
          restoreRefreshImplementation,
        );
      }
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each([
    {
      dedupeKey: "runtime-control:group-share-projection:synthetic",
      expectedProjectionMode: HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
      kind: "runtime.maintenance-requested",
    },
    {
      dedupeKey: "runtime.browser-vault-refresh-requested:synthetic",
      expectedProjectionMode: null,
      kind: "runtime.browser-vault-refresh-requested",
    },
    {
      dedupeKey: "health.daily-metric.reported:synthetic",
      expectedProjectionMode: null,
      kind: "health.daily-metric.reported",
    },
    {
      dedupeKey: "member.channels.updated:settings-change",
      expectedProjectionMode: null,
      kind: "member.channels.updated",
    },
  ] as const)("system mailbox mode drains model-free $kind work", async ({
    dedupeKey,
    expectedProjectionMode,
    kind,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const deliveredProjectionRequests: HostedVaultShareDeliverRequest[] = [];
    const projectionModes: Array<string | null> = [];
    const maintenanceItem = createMailboxItem({
      causalSeq: "1",
      dedupeKey,
      id: "mailbox_item_system_mailbox_operator_maintenance",
      kind,
      lane: "system",
      laneSeq: "1",
    });

    // The capture worker has its own clock; keep the daily metric within its retention window.
    const metricDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const resolvedItem = createResolvedRuntimeControlSystemMailboxItem(maintenanceItem);
      if (kind === "health.daily-metric.reported") {
        const dailyMetricItem: HostedMailboxResolvedImportItem = {
          ...resolvedItem,
          route: {
            ...resolvedItem.route,
            action: "import-reported-daily-metric",
          },
        };
        const dailyMetricWake = buildHostedExecutionDailyMetricReportedWake({
          date: metricDate,
          eventId: maintenanceItem.dedupeKey,
          memberId: TEST_USER_ID,
          metric: "steps",
          occurredAt: maintenanceItem.occurredAt,
          unit: "count",
          value: 8_000,
        });
        assert.deepEqual(
          await importHostedReportedDailyMetricMailboxItem({
            item: dailyMetricItem,
            vaultRoot,
            wake: dailyMetricWake,
          }),
          {
            reasonCode: "daily_metric_report.imported",
            status: "imported",
          },
        );
        await enqueueHostedSystemMailboxItem({
          item: dailyMetricItem,
          vaultRoot,
          wake: dailyMetricWake,
        });
      } else if (kind === "member.channels.updated") {
        const memberChannelsItem: HostedMailboxResolvedImportItem = {
          ...resolvedItem,
          route: {
            ...resolvedItem.route,
            action: "apply-member-channels-update",
          },
        };
        await enqueueHostedSystemMailboxItem({
          item: memberChannelsItem,
          vaultRoot,
          wake: buildHostedExecutionMemberChannelsUpdatedWake({
            eventId: maintenanceItem.dedupeKey,
            memberChannels: {
              email: false,
              linq: false,
              telegram: false,
            },
            memberId: TEST_USER_ID,
            occurredAt: maintenanceItem.occurredAt,
          }),
        });
      } else {
        await enqueueHostedSystemMailboxItem({
          item: resolvedItem,
          vaultRoot,
          wake: buildHostedExecutionRuntimeControlWake({
            eventId: maintenanceItem.dedupeKey,
            kind,
            occurredAt: maintenanceItem.occurredAt,
            userId: TEST_USER_ID,
          }),
        });
      }
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const artifactBytesByHash = new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]);

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_operator_maintenance",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            const snapshot = await createVaultSnapshotBundle({ vaultRoot });
            artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
            return { snapshotRef: snapshot.snapshotRef };
          },
          async importItem() {
            throw new Error("Already-imported operator maintenance must not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash,
            deviceSyncPort,
            mailboxPort: createMailboxPort({ events, items: [] }),
            vaultSharePort: {
              async listActiveProjectionScopes(input) {
                projectionModes.push(input?.projectionMode ?? null);
                if (
                  kind === "health.daily-metric.reported"
                  && input?.projectionMode === undefined
                ) {
                  return {
                    generationTokensByProjectionScopeKey: {
                      "steps-days.v0": "a".repeat(43),
                    },
                    projectionKinds: ["steps-days.v0" as const],
                    projectionScopes: [{ projectionKind: "steps-days.v0" as const }],
                  };
                }
                return {
                  ...(input?.projectionMode
                    ? { projectionMode: input.projectionMode }
                    : {}),
                  projectionKinds: [],
                  projectionScopes: [],
                };
              },
              async deliver(request) {
                if (kind !== "health.daily-metric.reported") {
                  throw new Error("No inactive vault-share projection should be delivered.");
                }
                deliveredProjectionRequests.push(request);
                return { status: "delivered" };
              },
            },
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox device recovery must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      assert.equal(deviceSyncPort.fetchSnapshotCalls, 0);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.equal(result.nextWakeAt, null);
      assert.equal(result.nextWakeReason ?? null, null);
      assert.equal(result.status, "idle");
      assert.deepEqual(projectionModes, [expectedProjectionMode]);
      assert.equal(
        deliveredProjectionRequests.length,
        kind === "health.daily-metric.reported" ? 1 : 0,
      );
      if (kind === "health.daily-metric.reported") {
        const delivery = deliveredProjectionRequests[0];
        assert.ok(delivery);
        assert.equal(delivery.projectionMode, undefined);
        assert.equal(delivery.projectionKind, "steps-days.v0");
        assert.equal(delivery.expectedGenerationToken, "a".repeat(43));
        expect(delivery.records).toEqual([
          expect.objectContaining({
            data: expect.objectContaining({
              date: metricDate,
              metricKey: "steps",
              unit: "count",
              value: 8_000,
            }),
            recordKey: `${metricDate}.manual`,
            source: { label: "Manual", source: "manual" },
          }),
        ]);
      }
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
      assert.equal(checkpointRequests.at(-1)?.nextDefaultProcessingWakeAt, null);
      assert.equal(checkpointRequests.at(-1)?.nextDefaultProcessingWakeReason, null);
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("replica publish conflict terminally records the device item without reapplying", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:replica-publish-retry",
      id: "mailbox_item_system_mailbox_device_replica_publish_retry",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const deviceSyncPort = createSnapshotDeviceSyncPort({
      connectionId: "device_sync_connection_replica_publish_retry",
      connectionStatus: "disconnected",
      nextReconcileAt: "2026-04-27T00:05:00.000Z",
    });
    let browserPublishCalls = 0;
    let browserWriteCalls = 0;
    let snapshotOrdinal = 0;
    let currentWorkspace: HostedWorkspaceState | null = null;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      artifactBytesByHash.set(restoredWorkspace.hash, restoredWorkspace.bytes);
      currentWorkspace = createWorkspaceState({
        browserVaultReplicaRef: {
          byteLength: 1,
          dataVersion: "browser-vault-stale",
          generatedAt: "2026-04-26T00:00:00.000Z",
          generation: 1,
          keyId: "browser-vault-replica:stale",
          objectKey: "users/browser-vault-replicas/member-synthetic/stale.json",
          replicaSchema: "murph.browser-vault-replica",
          runtimeRootKeyId: "udrk:runtime:synthetic-root",
          schema: "murph.hosted-browser-vault-replica-ref.v1",
          sourceBundleHash: "0".repeat(64),
        },
        snapshotRef: restoredWorkspace.snapshotRef,
        version: "0",
      });
      const workspacePort: HostedRuntimeWorkspacePort = {
        async checkpoint(request) {
          checkpointRequests.push(request);
          assert.ok(currentWorkspace);
          currentWorkspace = createWorkspaceState({
            browserVaultReplicaRef: currentWorkspace.browserVaultReplicaRef ?? null,
            inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
            nextWakeAt: request.nextWakeAt ?? null,
            nextWakeReason: request.nextWakeReason ?? null,
            redactedStatus: request.redactedStatus ?? null,
            snapshotRef: request.snapshotRef,
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
          });
          return {
            checkpointed: true,
            workspace: currentWorkspace,
          };
        },
        async read() {
          return {
            fetchedAt: TEST_NOW,
            workspace: currentWorkspace,
          };
        },
      };
      const platform = createPlatform({
        artifactBytesByHash,
        browserVaultReplicaPort: {
          async publishRef({ replicaRef }) {
            browserPublishCalls += 1;
            events.push(`browser-vault.publish:${browserPublishCalls}`);
            if (browserPublishCalls === 1) {
              return {
                published: false,
                workspace: currentWorkspace,
              };
            }
            assert.ok(currentWorkspace);
            currentWorkspace = {
              ...currentWorkspace,
              browserVaultReplicaRef: replicaRef,
            };
            return {
              published: true,
              workspace: currentWorkspace,
            };
          },
          async write({ replica }) {
            browserWriteCalls += 1;
            events.push(`browser-vault.write:${browserWriteCalls}`);
            return createBrowserVaultReplicaRef(replica);
          },
        },
        deviceSyncPort,
        mailboxPort: createMailboxPort({ events, items: [] }),
        workspacePort,
      });
      const runSystemPass = async (attemptId: string, workspaceVersion: string) =>
        await runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: {
              attemptId,
              processingMode: "system_mailbox",
              workspaceVersion,
            },
            resolvedConfig: createDeviceSyncResolvedConfig(),
          }),
          {
            async createCheckpointSnapshot() {
              snapshotOrdinal += 1;
              const snapshot = await createVaultSnapshotBundle({
                vaultRoot,
              });
              artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
              return { snapshotRef: snapshot.snapshotRef };
            },
            async importItem() {
              throw new Error("Already-imported system mailbox work should not import a new row.");
            },
            platform,
            async runAssistantPhase() {
              throw new Error("System mailbox device-sync must not enter assistant phase.");
            },
            vaultRoot,
          },
        );

      const first = await runSystemPass(
        "attempt_synthetic_system_mailbox_replica_publish_retry_first",
        "0",
      );

      assert.equal(deviceSyncPort.applyUpdatesCalls, 1);
      assert.equal(browserPublishCalls, 1);
      assert.equal(browserWriteCalls, 1);
      assert.equal(first.nextWakeAt, null);
      assert.equal(first.nextWakeReason, undefined);
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.ok(currentWorkspace);
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "1",
      );
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox device-sync preserves one canonical schedule event and one durable mailbox item through bounded replay, single-admission completion, and quiescence", async () => {
    const warmWorkspaceRoot = await mkdtemp(
      path.join(tmpdir(), "murph-workspace-device-sync-closed-loop-warm-"),
    );
    const coldWorkspaceRoot = await mkdtemp(
      path.join(tmpdir(), "murph-workspace-device-sync-closed-loop-cold-"),
    );
    const warmVaultRoot = path.join(warmWorkspaceRoot, "durable", "vault");
    const coldVaultRoot = path.join(coldWorkspaceRoot, "durable", "vault");
    await Promise.all([
      mkdir(path.join(warmWorkspaceRoot, "durable", "home"), { recursive: true }),
      mkdir(path.join(warmWorkspaceRoot, "scratch"), { recursive: true }),
      mkdir(path.join(coldWorkspaceRoot, "durable", "home"), { recursive: true }),
      mkdir(path.join(coldWorkspaceRoot, "scratch"), { recursive: true }),
    ]);
    const artifactBytesByHash = new Map<string, Uint8Array>();
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const providerRequestClasses: string[] = [];
    const cadencePublications: string[] = [];
    const observedMailboxItemIds = new Set<string>();
    const observedScheduleEventIds = new Set<string>();
    const capturedSnapshotFiles = new Map<
      string,
      ReadonlyMap<string, Uint8Array>
    >();
    const completedSnapshotIds = new Set<string>();
    const restoredSnapshotRefByAttempt = new Map<
      string,
      HostedWorkspaceSnapshotV2Ref
    >();
    const deviceSyncStatePresentWhenSnapshotBuilt = new Map<string, boolean>();
    const deviceSyncStatePresentAtRestoreByAttempt = new Map<string, boolean>();
    const dueAt = TEST_NOW;
    const connectedAt = "2026-04-26T12:00:00.000Z";
    const nextRecoveryBucketAt = "2026-04-27T00:05:00.000Z";
    const connectionId = "device_sync_connection_closed_loop";
    const scheduleEventId =
      `device-sync:scheduled-reconcile:v3:${connectionId}:${connectedAt}:${dueAt}`;
    const mailboxItemId = "mailbox_item_system_mailbox_device_closed_loop";
    const expectedJunctionRequestClasses = [
      "GET /v2/user/providers/synthetic-whoop-account-closed-loop",
      "GET /v2/summary/sleep/synthetic-whoop-account-closed-loop",
      "GET /v2/user/providers/synthetic-whoop-account-closed-loop",
      "GET /v2/summary/sleep/synthetic-whoop-account-closed-loop",
      "GET /v2/introspect/historical_pull",
    ] as const;
    const machineLocalDeviceSyncStateSuffix =
      ".runtime/operations/device-sync/state.sqlite";
    const deviceItem = createMailboxItem({
      createdAt: "2026-04-27T00:00:30.000Z",
      dedupeKey: scheduleEventId,
      id: mailboxItemId,
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
      occurredAt: dueAt,
    });
    let canonicalNextReconcileAt = dueAt;
    let canonicalUpdatedAt = connectedAt;
    let currentWorkspace: HostedWorkspaceState | null = null;
    let checkpointAttempt = 0;
    let snapshotOrdinal = 0;
    let activeAttemptId = "unassigned";
    let failRecordCheckpoint = true;
    let failRetryFenceCheckpoint = false;
    let rejectNextControlPlaneApply = false;
    let reconciliationConflicts = 0;
    const refreshImplementation =
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.getMockImplementation();

    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      async ackDirtyStateProcessed() {
        throw new Error("Device sync dirty ack should not run in this closed-loop proof.");
      },
      async applyUpdates(request) {
        if (rejectNextControlPlaneApply) {
          rejectNextControlPlaneApply = false;
          reconciliationConflicts += 1;
          canonicalUpdatedAt = "2026-04-27T00:04:00.000Z";
          events.push(`heartbeat.commit:${canonicalUpdatedAt}`);
          return {
            appliedAt: request.occurredAt ?? new Date().toISOString(),
            updates: request.updates.map((update) => ({
              connection: null,
              connectionId: update.connectionId,
              status: "updated" as const,
              tokenUpdate: "unchanged" as const,
              writeUpdate: "skipped_version_mismatch" as const,
            })),
            userId: TEST_USER_ID,
          };
        }
        for (const update of request.updates) {
          const nextReconcileAt = update.localState?.nextReconcileAt;
          if (typeof nextReconcileAt === "string") {
            canonicalNextReconcileAt = nextReconcileAt;
            cadencePublications.push(nextReconcileAt);
            events.push(`cadence.publish:${nextReconcileAt}`);
          }
        }
        return {
          appliedAt: request.occurredAt ?? new Date().toISOString(),
          updates: request.updates.map((update) => ({
            connection: null,
            connectionId: update.connectionId,
            status: "updated" as const,
            tokenUpdate: "unchanged" as const,
            writeUpdate: "applied" as const,
          })),
          userId: TEST_USER_ID,
        };
      },
      async createConnectLink() {
        throw new Error("Device sync connect link should not run in this closed-loop proof.");
      },
      async fetchDirtyStates() {
        return {
          hasMore: false,
          items: [],
          nextWakeAt: null,
          userId: TEST_USER_ID,
        };
      },
      async fetchSnapshot() {
        return {
          connections: [{
            connection: {
              accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
              connectedAt,
              createdAt: connectedAt,
              displayName: "Synthetic WHOOP",
              externalAccountId: "synthetic-whoop-account-closed-loop",
              id: connectionId,
              metadata: {
                junctionHistoricalBackfillStatus: "coverage_v4_complete",
                junctionHistoricalBackfillWindowStart: "2026-04-26T00:00:00.000Z",
                junctionHistoricalBackfillWindowEnd: "2026-04-27T00:00:00.000Z",
              },
              provider: "junction",
              scopes: [],
              status: "active",
              updatedAt: canonicalUpdatedAt,
            },
            credential: { kind: "provider_config", providerConfigKey: "junction", credentialMetadata: {} },
            sources: [{
              sourceInstanceKey: "synthetic_whoop_source",
              sourceProviderSlug: "whoop_v2", displayName: "WHOOP", status: "connected",
              firstSeenAt: connectedAt, lastSeenAt: connectedAt, lastDataAt: null,
              resourceCount: 1, resourceAvailabilitySummary: { sleep: true },
              lastErrorCode: null, lastErrorMessage: null,
            }],
            localState: {
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSyncCompletedAt: null,
              lastSyncErrorAt: null,
              lastSyncStartedAt: null,
              lastWebhookAt: null,
              nextReconcileAt: canonicalNextReconcileAt,
            },
          }],
          generatedAt: new Date().toISOString(),
          userId: TEST_USER_ID,
        };
      },
    };
    const completeWorkspaceCheckpoint = async (
      request: HostedWorkspaceCheckpointRequest,
    ): Promise<HostedWorkspaceCheckpointResponse> => {
      checkpointAttempt += 1;
      checkpointRequests.push(request);
      events.push(`checkpoint.attempt:${activeAttemptId}:${checkpointAttempt}`);
      if (
        failRetryFenceCheckpoint
        && request.reason === "canonical_runtime_commit"
      ) {
        events.push(`checkpoint.fail:${activeAttemptId}:${checkpointAttempt}`);
        throw new Error("synthetic retry-fence checkpoint transport fault");
      }
      if (
        failRecordCheckpoint
        && activeAttemptId === "attempt_device_sync_closed_loop_initial"
        && request.reason === "idle_shutdown"
      ) {
        events.push(`checkpoint.fail:${activeAttemptId}:${checkpointAttempt}`);
        throw new Error("synthetic checkpoint transport fault");
      }
      const checkpointedAt = new Date().toISOString();
      currentWorkspace = createWorkspaceState({
        checkpointedAt,
        inboxMediaRetentionWakeAt: request.inboxMediaRetentionWakeAt ?? null,
        ...(request.systemMailboxProgressGeneration === undefined
          ? {}
          : {
              nextDefaultProcessingWakeAt:
                request.nextDefaultProcessingWakeAt ?? null,
              nextDefaultProcessingWakeReason:
                request.nextDefaultProcessingWakeReason ?? null,
              systemMailboxProgressGeneration:
                request.systemMailboxProgressGeneration,
            }),
        nextWakeAt: request.nextWakeAt ?? null,
        nextWakeReason: request.nextWakeReason ?? null,
        redactedStatus: request.redactedStatus ?? null,
        snapshotRef: request.snapshotRef,
        updatedAt: checkpointedAt,
        version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
      });
      events.push(`checkpoint.commit:${activeAttemptId}:${currentWorkspace.version}`);
      return {
        checkpointed: true,
        workspace: currentWorkspace,
      };
    };
    const workspacePort: HostedRuntimeWorkspacePort = {
      async checkpoint(request) {
        return await completeWorkspaceCheckpoint(request);
      },
      async read() {
        return {
          fetchedAt: new Date().toISOString(),
          workspace: currentWorkspace,
        };
      },
    };
    const snapshotArchiveBuilder: HostedWorkspaceSnapshotArchiveBuilder = {
      async buildEncryptedSnapshot(input) {
        const snapshotFiles = new Map<string, Uint8Array>();
        for (const entry of input.archiveEntries) {
          if (entry.kind === "file") {
            snapshotFiles.set(
              entry.archivePath,
              new Uint8Array(await readFile(entry.absolutePath)),
            );
          }
        }
        capturedSnapshotFiles.set(input.aad.snapshotId, snapshotFiles);
        deviceSyncStatePresentWhenSnapshotBuilt.set(
          input.aad.snapshotId,
          await access(path.join(
            input.durableRoot,
            "vault",
            machineLocalDeviceSyncStateSuffix,
          )).then(
            () => true,
            () => false,
          ),
        );
        await mkdir(input.outputDir, { recursive: true });
        const temporaryDirectoryPath = await mkdtemp(
          path.join(input.outputDir, "device-sync-closed-loop-snapshot-"),
        );
        const encryptedFilePath = path.join(temporaryDirectoryPath, "snapshot.enc");
        const encryptedBytes = new TextEncoder().encode(
          `synthetic-encrypted-snapshot:${input.aad.snapshotId}`,
        );
        await writeFile(encryptedFilePath, encryptedBytes);
        const manifestBytes = new TextEncoder().encode(JSON.stringify(
          [...snapshotFiles].map(([archivePath, bytes]) => ({
            archivePath,
            byteLength: bytes.byteLength,
          })),
        ));
        return {
          compression: HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
          encryptedByteSize: encryptedBytes.byteLength,
          encryptedFilePath,
          encryptedObjectSha256: sha256HostedBundleHex(encryptedBytes),
          fileCount: snapshotFiles.size,
          plaintextArchiveSha256: sha256HostedBundleHex(manifestBytes),
          temporaryDirectoryPath,
          totalPlainBytes: [...snapshotFiles.values()].reduce(
            (total, bytes) => total + bytes.byteLength,
            0,
          ),
        };
      },
    };
    const workspaceSnapshotPort: HostedRuntimeWorkspaceSnapshotPort = {
      async abortSnapshotSession(input) {
        capturedSnapshotFiles.delete(input.snapshotId);
        deviceSyncStatePresentWhenSnapshotBuilt.delete(input.snapshotId);
      },
      async completeSnapshotSession(input) {
        const checkpoint = await completeWorkspaceCheckpoint(input.checkpointRequest);
        completedSnapshotIds.add(input.ref.snapshotId);
        return {
          checkpoint,
          snapshotRef: input.ref,
        };
      },
      async putSnapshotObjectDirect(input) {
        await access(input.sourceFilePath);
        return {
          snapshotDirectR2PresignElapsedMs: 0,
          snapshotDirectR2PutElapsedMs: 0,
        };
      },
      async restoreWorkspaceSnapshot(input) {
        assert.equal(completedSnapshotIds.has(input.ref.snapshotId), true);
        const snapshotFiles = capturedSnapshotFiles.get(input.ref.snapshotId);
        assert.ok(snapshotFiles);
        assert.equal(restoredSnapshotRefByAttempt.has(activeAttemptId), false);
        restoredSnapshotRefByAttempt.set(activeAttemptId, input.ref);
        await rm(input.durableRoot, { force: true, recursive: true });
        await mkdir(input.durableRoot, { mode: 0o700, recursive: true });
        const resolvedDurableRoot = path.resolve(input.durableRoot);
        for (const [archivePath, bytes] of snapshotFiles) {
          const destination = path.resolve(input.durableRoot, archivePath);
          assert.ok(destination.startsWith(`${resolvedDurableRoot}${path.sep}`));
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, bytes);
        }
        const restoredDeviceSyncStatePath = path.join(
          input.durableRoot,
          "vault",
          machineLocalDeviceSyncStateSuffix,
        );
        const deviceSyncStatePresent = await access(restoredDeviceSyncStatePath).then(
          () => true,
          () => false,
        );
        deviceSyncStatePresentAtRestoreByAttempt.set(
          activeAttemptId,
          deviceSyncStatePresent,
        );
      },
      async startSnapshotSession() {
        snapshotOrdinal += 1;
        const snapshotId = `snapshot-device-sync-closed-loop-${snapshotOrdinal}`;
        const objectKey =
          `users/${TEST_USER_ID}/workspace-snapshots/${snapshotId}.snapshot.enc`;
        return {
          encryption: {
            aad: buildHostedWorkspaceSnapshotV2Aad({
              objectKey,
              snapshotId,
              userId: TEST_USER_ID,
            }),
            dataKeyBase64: Buffer.alloc(32).toString("base64"),
            ivBase64: Buffer.alloc(12).toString("base64"),
            rootKeyId: "synthetic-device-sync-closed-loop-root-key",
            scheme: HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME,
            wrappedDataKey: Buffer.from("synthetic-wrapped-data-key").toString("base64"),
          },
          limits: {
            maxSinglePartEncryptedBytes: 64 * 1024 * 1024,
            warnEncryptedBytes: 64 * 1024 * 1024,
          },
          objectKey,
          snapshotId,
        };
      },
    };
    const platform = createPlatform({
      artifactBytesByHash,
      deviceSyncPort,
      events,
      mailboxPort: createMailboxPort({ events, items: [] }),
      workspacePort,
      workspaceSnapshotPort,
    });
    const createProductionBridge = (input: {
      attemptId: string;
      vaultRoot: string;
    }) => {
      const runtimeJobInput = createWorkspaceRuntimeJobInput({
        request: {
          attemptId: input.attemptId,
          processingMode: "system_mailbox",
          workspace: currentWorkspace,
          workspaceVersion: currentWorkspace?.version ?? "0",
        },
        resolvedConfig: createDeviceSyncResolvedConfig(),
      });
      const runtime = runtimeJobInput.runtime;
      assert.ok(runtime);
      const bridgeOptions = createHostedWorkspaceRuntimeBridgeJobOptions({
        decodeMailboxPayload: {
          async decode() {
            throw new Error(
              "Closed-loop wake is already imported into the durable system lane.",
            );
          },
        },
        platform,
        readCurrentLease: () => ({
          attemptId: runtimeJobInput.request.attemptId,
          leaseGeneration: runtimeJobInput.request.leaseGeneration,
          providerEgressToken: runtimeJobInput.request.providerEgressToken ?? null,
          userId: runtimeJobInput.request.userId,
          workspaceVersion:
            currentWorkspace?.version ?? runtimeJobInput.request.workspaceVersion,
        }),
        request: runtimeJobInput.request,
        runtime,
        snapshotArchiveBuilder,
        snapshotDiagnosticsHashSecret: "f".repeat(64),
        vaultRoot: input.vaultRoot,
        async waitForBackgroundAssistantWork() {},
      });
      return { bridgeOptions, runtimeJobInput };
    };
    const runSystemPass = async (input: {
      attemptId: string;
      vaultRoot: string;
    }) => {
      activeAttemptId = input.attemptId;
      const { bridgeOptions, runtimeJobInput } = createProductionBridge(input);
      return await runHostedWorkspaceRuntimeJobInProcess(runtimeJobInput, {
        ...bridgeOptions,
        async importItem() {
          throw new Error(
            "Closed-loop wake is already imported into the durable system lane.",
          );
        },
        async runAssistantPhase() {
          throw new Error("System mailbox device-sync must not enter assistant phase.");
        },
      });
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", vi.fn(async (
      request: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = request instanceof Request ? request.url : String(request);
      const method = (
        init?.method ?? (request instanceof Request ? request.method : "GET")
      ).toUpperCase();
      const requestClass = `${method} ${new URL(url).pathname}`;
      providerRequestClasses.push(requestClass);
      events.push(`provider.request:${requestClass}`);
      const body = buildJunctionSleepFixtureResponse(new URL(url).pathname, {
        end: "2026-04-26T07:30:00.000Z", id: "sleep-device-sync-closed-loop",
        start: "2026-04-26T00:30:00.000Z", updated_at: "2026-04-26T08:00:00.000Z",
      });
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }));

    try {
      vi.setSystemTime(new Date("2026-04-27T00:00:30.000Z"));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.prepareHostedCodexRuntimeEnvironment.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      if (mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
          mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime,
        );
      }
      await initializeVault({ createdAt: TEST_NOW, vaultRoot: warmVaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncSystemMailboxItem(deviceItem),
        vaultRoot: warmVaultRoot,
        wake: {
          connectionId,
          eventId: scheduleEventId,
          expectedConnectedAt: connectedAt,
          hint: {
            nextReconcileAt: dueAt,
            occurredAt: dueAt,
          },
          kind: "device-sync.wake",
          occurredAt: dueAt,
          provider: "junction",
          reason: "reconcile_due",
          userId: TEST_USER_ID,
        },
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(warmVaultRoot, importState);
      currentWorkspace = createWorkspaceState({
        version: "0",
      });
      activeAttemptId = "attempt_device_sync_closed_loop_seed_committed_input";
      const { bridgeOptions: committedInputBridge } = createProductionBridge({
        attemptId: activeAttemptId,
        vaultRoot: warmVaultRoot,
      });
      const committedInputSnapshot = await committedInputBridge.createCheckpointSnapshot({
        expectedWorkspaceVersion: "0",
        reason: "idle_shutdown",
      });
      const committedInputSnapshotRef = committedInputSnapshot.snapshotRef;
      assert.ok(isHostedWorkspaceSnapshotV2Ref(committedInputSnapshotRef));
      assert.ok(currentWorkspace);
      assert.equal(currentWorkspace.version, "1");
      assert.deepEqual(currentWorkspace.snapshotRef, committedInputSnapshotRef);
      assert.equal(
        deviceSyncStatePresentWhenSnapshotBuilt.get(
          committedInputSnapshotRef.snapshotId,
        ),
        false,
      );
      assert.equal(
        [...(capturedSnapshotFiles.get(committedInputSnapshotRef.snapshotId)?.keys()
          ?? [])].some((archivePath) =>
            archivePath.endsWith("/hosted-system-mailbox.json")
          ),
        true,
      );
      checkpointAttempt = 0;
      checkpointRequests.length = 0;
      events.length = 0;
      assert.equal(
        await writeHostedWorkspaceCleanCheckpointMarkerBestEffort({
          vaultRoot: warmVaultRoot,
          workspace: currentWorkspace,
        }),
        true,
      );

      const committedInputState = await readHostedSystemMailboxState(warmVaultRoot);
      assert.equal(committedInputState.pending.length, 1);
      const committedInputItem = committedInputState.pending[0];
      assert.ok(committedInputItem);
      assert.equal(committedInputItem.itemId, mailboxItemId);
      assert.equal(committedInputItem.mailboxDedupeKey, scheduleEventId);
      observedMailboxItemIds.add(committedInputItem.itemId);
      assert.equal(committedInputItem.wake.kind, "device-sync.wake");
      if (committedInputItem.wake.kind !== "device-sync.wake") {
        throw new Error(
          "Expected committed input workspace to contain the device-sync wake.",
        );
      }
      assert.equal(committedInputItem.wake.eventId, scheduleEventId);
      observedScheduleEventIds.add(committedInputItem.wake.eventId);
      const committedInputWorkspace = currentWorkspace;
      assert.ok(committedInputWorkspace);

      failRetryFenceCheckpoint = true;
      const rejectedRetryFenceResult = await runSystemPass({
        attemptId:
          "attempt_device_sync_closed_loop_retry_fence_rejected",
        vaultRoot: warmVaultRoot,
      });
      assert.equal(checkpointAttempt, 2);
      assert.equal(checkpointRequests.length, 2);
      assert.deepEqual(
        checkpointRequests.map((request) => request.reason),
        ["canonical_runtime_commit", "idle_shutdown"],
      );
      assert.equal(providerRequestClasses.length, 0);
      assert.equal(cadencePublications.length, 0);
      assert.equal(
        events.filter((event) => event.startsWith("provider.request:")).length,
        0,
      );
      assert.equal(
        events.filter((event) => event.startsWith("artifact.put:")).length,
        0,
      );
      assert.ok(currentWorkspace);
      assert.equal(currentWorkspace.version, "2");
      assert.equal(currentWorkspace.nextWakeReason, "device-sync.reconcile");
      assert.ok(currentWorkspace.nextWakeAt);
      assert.equal(
        currentWorkspace.redactedStatus
          ?.hostedMailboxSystemHandledThroughSeq
          ?? "0",
        "0",
      );
      assert.equal(rejectedRetryFenceResult.status, "scheduled");
      assert.equal(
        rejectedRetryFenceResult.nextWakeReason,
        "device-sync.reconcile",
      );
      assert.ok(rejectedRetryFenceResult.nextWakeAt);
      currentWorkspace = committedInputWorkspace;
      failRetryFenceCheckpoint = false;
      checkpointAttempt = 0;
      checkpointRequests.length = 0;
      events.length = 0;

      await assert.rejects(
        runSystemPass({
          attemptId: "attempt_device_sync_closed_loop_initial",
          vaultRoot: warmVaultRoot,
        }),
        /synthetic checkpoint transport fault/u,
      );

      assert.equal(checkpointAttempt, 3);
      assert.equal(checkpointRequests.length, 3);
      assert.deepEqual(
        checkpointRequests.map((request) => request.reason),
        [
          "canonical_runtime_commit",
          "canonical_runtime_commit",
          "idle_shutdown",
        ],
      );
      assert.deepEqual(
        checkpointRequests.map((request) => request.expectedWorkspaceVersion),
        ["1", "2", "3"],
      );
      assert.deepEqual(
        checkpointRequests.map((request) =>
          request.systemMailboxProgressGeneration
        ),
        ["0", "1", "1"],
      );
      assert.ok(currentWorkspace);
      assert.equal(currentWorkspace.version, "3");
      assert.equal(currentWorkspace.systemMailboxProgressGeneration, "1");
      const initialProviderRequestClasses = providerRequestClasses.slice();
      assert.deepEqual(initialProviderRequestClasses, expectedJunctionRequestClasses);
      assert.deepEqual(cadencePublications, []);
      assert.equal(canonicalNextReconcileAt, dueAt);
      const firstCheckpointAttemptIndex = events.indexOf(
        "checkpoint.attempt:attempt_device_sync_closed_loop_initial:1",
      );
      const lostRecordCheckpointIndex = events.indexOf(
        "checkpoint.fail:attempt_device_sync_closed_loop_initial:3",
      );
      assert.notEqual(firstCheckpointAttemptIndex, -1);
      assert.notEqual(lostRecordCheckpointIndex, -1);
      assert.ok(firstCheckpointAttemptIndex < lostRecordCheckpointIndex);
      assert.equal(
        events.slice(0, firstCheckpointAttemptIndex).filter((event) =>
          event.startsWith("provider.request:")
        ).length,
        0,
      );
      assert.equal(
        events.slice(0, firstCheckpointAttemptIndex).filter((event) =>
          event.startsWith("artifact.put:")
        ).length,
        0,
      );
      assert.equal(
        events.indexOf("checkpoint.commit:attempt_device_sync_closed_loop_initial:4"),
        -1,
      );
      const durablePostPullCheckpoint = checkpointRequests[0];
      assert.ok(durablePostPullCheckpoint);
      assert.deepEqual(currentWorkspace.snapshotRef, durablePostPullCheckpoint.snapshotRef);
      assert.deepEqual(currentWorkspace.snapshotRef, committedInputSnapshotRef);
      const failedPostPullCheckpoint = checkpointRequests[2];
      assert.ok(failedPostPullCheckpoint);
      const failedPostPullSnapshotRef = failedPostPullCheckpoint.snapshotRef;
      assert.ok(isHostedWorkspaceSnapshotV2Ref(failedPostPullSnapshotRef));
      assert.equal(
        completedSnapshotIds.has(failedPostPullSnapshotRef.snapshotId),
        false,
      );
      assert.equal(
        deviceSyncStatePresentWhenSnapshotBuilt.get(
          failedPostPullSnapshotRef.snapshotId,
        ),
        true,
      );
      const durablePostPullArchivePaths = [
        ...(capturedSnapshotFiles.get(failedPostPullSnapshotRef.snapshotId)?.keys()
          ?? []),
      ];
      assert.equal(
        durablePostPullArchivePaths.some((archivePath) =>
          archivePath.endsWith(machineLocalDeviceSyncStateSuffix)
        ),
        false,
      );
      assert.equal(
        durablePostPullArchivePaths.some((archivePath) =>
          archivePath.endsWith("/hosted-system-mailbox.json")
        ),
        true,
      );

      await removeTempRoot(warmWorkspaceRoot);
      vi.setSystemTime(new Date(nextRecoveryBucketAt));
      failRecordCheckpoint = false;
      rejectNextControlPlaneApply = true;
      const recoveryAttemptId =
        "attempt_device_sync_closed_loop_next_bucket_signal";
      const recovered = await runSystemPass({
        attemptId: recoveryAttemptId,
        vaultRoot: coldVaultRoot,
      });

      assert.deepEqual(
        restoredSnapshotRefByAttempt.get(recoveryAttemptId),
        committedInputSnapshotRef,
      );
      assert.equal(
        deviceSyncStatePresentAtRestoreByAttempt.get(recoveryAttemptId),
        false,
      );
      assert.equal(providerRequestClasses.length, 2 * expectedJunctionRequestClasses.length);
      assert.equal(reconciliationConflicts, 1);
      const heartbeatCommitIndex = events.indexOf(
        "heartbeat.commit:2026-04-27T00:04:00.000Z",
      );
      assert.notEqual(heartbeatCommitIndex, -1);
      assert.equal(
        events.slice(0, heartbeatCommitIndex).filter((event) =>
          event.startsWith("provider.request:")
        ).length,
        2 * expectedJunctionRequestClasses.length,
      );
      const replayedProviderRequestClasses = providerRequestClasses.slice(expectedJunctionRequestClasses.length);
      assert.deepEqual(
        [...replayedProviderRequestClasses].sort(),
        [...initialProviderRequestClasses].sort(),
      );
      assert.deepEqual(cadencePublications, ["2026-04-27T06:05:00.000Z"]);
      assert.equal(canonicalNextReconcileAt, "2026-04-27T06:05:00.000Z");
      assert.equal(recovered.status, "idle");
      assert.equal(recovered.nextWakeAt, null);
      assert.equal(recovered.nextWakeReason, undefined);
      assert.ok(currentWorkspace);
      assert.equal(currentWorkspace.version, "6");
      assert.equal(currentWorkspace.systemMailboxProgressGeneration, "1");
      assert.equal(checkpointAttempt, 6);
      assert.equal(checkpointRequests.length, 6);
      assert.deepEqual(
        checkpointRequests.slice(3, 6).map((request) =>
          request.expectedWorkspaceVersion
        ),
        ["3", "4", "5"],
      );
      const recoveryCheckpointCommitIndexes = events.flatMap((event, index) =>
        event.startsWith(`checkpoint.commit:${recoveryAttemptId}:`) ? [index] : []
      );
      assert.equal(recoveryCheckpointCommitIndexes.length, 3);
      const durableRecoveryRecordCheckpointIndex =
        recoveryCheckpointCommitIndexes[recoveryCheckpointCommitIndexes.length - 2];
      const durableRecoveryRemovalCheckpointIndex =
        recoveryCheckpointCommitIndexes[recoveryCheckpointCommitIndexes.length - 1];
      assert.notEqual(durableRecoveryRecordCheckpointIndex, undefined);
      assert.notEqual(durableRecoveryRemovalCheckpointIndex, undefined);
      const cadenceEventIndex = events.indexOf(
        "cadence.publish:2026-04-27T06:05:00.000Z",
      );
      assert.notEqual(cadenceEventIndex, -1);
      assert.ok(
        durableRecoveryRecordCheckpointIndex !== undefined
        && durableRecoveryRecordCheckpointIndex < cadenceEventIndex,
      );
      assert.ok(
        durableRecoveryRemovalCheckpointIndex !== undefined
        && cadenceEventIndex < durableRecoveryRemovalCheckpointIndex,
      );
      assert.deepEqual((await readHostedSystemMailboxState(coldVaultRoot)).pending, []);

      const checkpointAttemptsAfterSettlement = checkpointAttempt;
      assert.equal(checkpointAttemptsAfterSettlement, 6);
      assert.equal(checkpointRequests.length, 6);
      assert.equal(
        events.filter((event) => event.startsWith("checkpoint.fail:")).length,
        1,
      );
      const providerRequestClassesAfterSettlement = providerRequestClasses.length;
      assert.equal(providerRequestClassesAfterSettlement, 2 * expectedJunctionRequestClasses.length);
      const convergenceBucketAt = "2026-04-27T00:10:00.000Z";
      const convergenceAttemptId =
        `attempt_device_sync_closed_loop_quiescent_${convergenceBucketAt}`;
      vi.setSystemTime(new Date(convergenceBucketAt));
      const providerRequestsBeforeConvergence = providerRequestClasses.length;
      const checkpointAttemptsBeforeConvergence = checkpointAttempt;
      const converged = await runSystemPass({
        attemptId: convergenceAttemptId,
        vaultRoot: coldVaultRoot,
      });
      assert.equal(converged.status, "idle", JSON.stringify(converged));
      assert.equal(converged.nextWakeAt, null);
      assert.equal(converged.nextWakeReason, undefined);
      assert.equal(providerRequestClasses.length, providerRequestsBeforeConvergence);
      // One cleanup snapshot settles the restored completion journal.
      assert.equal(checkpointAttempt, checkpointAttemptsBeforeConvergence + 1);
      assert.equal(checkpointRequests.at(-1)?.expectedWorkspaceVersion, "6");
      assert.ok(currentWorkspace);
      assert.equal(currentWorkspace.version, "7");

      const quiescentBucketAt = "2026-04-27T00:15:00.000Z";
      const quiescentAttemptId =
        `attempt_device_sync_closed_loop_quiescent_${quiescentBucketAt}`;
      vi.setSystemTime(new Date(quiescentBucketAt));
      const providerRequestsBeforeQuiescence = providerRequestClasses.length;
      const checkpointAttemptsBeforeQuiescence = checkpointAttempt;
      const quiescent = await runSystemPass({
        attemptId: quiescentAttemptId,
        vaultRoot: coldVaultRoot,
      });
      assert.equal(quiescent.status, "idle");
      assert.equal(quiescent.nextWakeAt, null);
      assert.equal(quiescent.nextWakeReason, undefined);
      assert.equal(providerRequestClasses.length, providerRequestsBeforeQuiescence);
      assert.equal(checkpointAttempt, checkpointAttemptsBeforeQuiescence);
      assert.ok(currentWorkspace);
      assert.equal(currentWorkspace.version, "7");
      assert.equal(
        providerRequestClasses.length,
        providerRequestClassesAfterSettlement,
      );
      assert.equal(checkpointAttempt, checkpointAttemptsAfterSettlement + 1);
      assert.equal(checkpointAttempt, 7);
      assert.equal(checkpointAttempt, checkpointRequests.length);
      assert.equal(
        events.filter((event) => event.startsWith("checkpoint.commit:")).length,
        6,
      );
      assert.deepEqual([...observedScheduleEventIds], [scheduleEventId]);
      assert.deepEqual([...observedMailboxItemIds], [mailboxItemId]);
      assert.equal(
        checkpointRequests.some((request) =>
          request.nextWakeReason === "device-sync.reconcile"
        ),
        true,
      );
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(mocks.prepareHostedCodexRuntimeEnvironment.mock.calls.length, 0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      const restoreRefreshImplementation =
        refreshImplementation
        ?? mocks.actualRefreshHostedBrowserVaultReplicaFromRuntime;
      if (restoreRefreshImplementation) {
        mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockImplementation(
          restoreRefreshImplementation,
        );
      }
      mocks.refreshHostedBrowserVaultReplicaFromRuntime.mockClear();
      await removeTempRoot(warmWorkspaceRoot);
      await removeTempRoot(coldWorkspaceRoot);
    }
  });

  test("keeps restored replyable input ahead of a consented ask and device maintenance", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const vaultRoot = path.join(workspaceRoot, "durable", "vault");
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const pendingInputItem = createMailboxItem({
      id: "mailbox_item_restored_reply_before_ask",
      occurredAt: "2026-04-27T00:00:01.000Z",
    });
    const firstAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:restored-reply-first",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_restored_reply_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "1",
    });
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:restored-reply-device",
      id: "mailbox_item_restored_reply_device",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "2",
    });
    let assistantAskPrepareCalls = 0;
    const originalAutomationPass =
      mocks.runAssistantAutomationPass.getMockImplementation();
    const assistantInputServiced = createDeferred<void>();
    const assistantRuntimeAbortController = new AbortController();
    let assistantRuntimePromise:
      | ReturnType<typeof runHostedWorkspaceRuntimeJobInProcess>
      | null = null;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      assert.ok(originalAutomationPass);
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await Promise.all([
        mkdir(resolveAssistantStatePaths(vaultRoot).assistantStateRoot, {
          recursive: true,
        }),
        mkdir(path.join(workspaceRoot, "durable", "home"), { recursive: true }),
      ]);
      const pendingAssistantInputId = await stagePendingLinqAssistantInputForMailboxItem({
        item: pendingInputItem,
        vaultRoot,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskSystemMailboxItem(firstAsk),
        vaultRoot,
        wake: createConsentedMemberAssistantAskRequestedWake({
          eventId: firstAsk.dedupeKey,
        }),
      });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "2";
      await writeMailboxImportStateFile(vaultRoot, importState);

      const restoredWorkspaceState = createWorkspaceState({
        nextWakeAt: TEST_NOW,
        nextWakeReason: "assistant",
        snapshotRef: createWorkspaceSnapshotV2Ref(
          "snapshot_synthetic_restored_reply_handoff",
        ),
        version: "0",
      });
      assert.equal(
        await writeHostedWorkspaceCleanCheckpointMarkerBestEffort({
          vaultRoot,
          workspace: restoredWorkspaceState,
        }),
        true,
      );

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_restored_reply_before_ask",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            throw new Error("An unchanged restored-input handoff must not checkpoint.");
          },
          async importItem() {
            throw new Error("Restored reply ordering work was already imported.");
          },
          platform: createPlatform({
            assistantAskPort: {
              async request(request) {
                if (request.action === "complete") {
                  throw new Error("Terminal restored-reply ask must not complete again.");
                }
                assistantAskPrepareCalls += 1;
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            deviceSyncPort,
            events,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: restoredWorkspaceState,
            }),
            workspaceSnapshotPort: {
              async abortSnapshotSession() {
                throw new Error("Warm restored-input handoff must not abort snapshots.");
              },
              async completeSnapshotSession() {
                throw new Error("Warm restored-input handoff must not complete snapshots.");
              },
              async putSnapshotObjectDirect() {
                throw new Error("Warm restored-input handoff must not upload snapshots.");
              },
              async restoreWorkspaceSnapshot() {
                throw new Error("Warm restored-input handoff must reuse the clean workspace.");
              },
              async startSnapshotSession() {
                throw new Error("Warm restored-input handoff must not start snapshots.");
              },
            },
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox mode must hand the restored reply to an assistant wake.");
          },
          vaultRoot,
        },
      );

      assert.equal(assistantAskPrepareCalls, 0);
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 0);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      assert.equal(result.status, "scheduled");
      assert.equal(result.nextWakeReason, "assistant");
      assert.equal(result.nextWakeAt, TEST_NOW);
      assert.equal(result.immediateRecheckRequested, true);
      assert.equal(checkpointRequests.length, 0);
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending.map((item) => [
          item.itemId,
          item.status,
        ]),
        [
          [firstAsk.id, "pending"],
          [deviceItem.id, "pending"],
        ],
      );

      const assistantWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      let assistantPhaseInputIds: readonly string[] = [];
      mocks.runAssistantAutomationPass.mockImplementation(
        async (automationInput: RunAssistantAutomationPassInput) => {
          const candidates = await automationInput.inputSource?.listInputCandidates({
            afterCursor: null,
            limit: 10,
            sourceId: "linq",
          });
          const inputIds = candidates?.inputs.map((candidate) =>
            candidate.event.inputId
          ) ?? [];
          if (inputIds.length === 0) {
            return {
              currentTurnDeliveryIntentIds: [],
              nextWakeAt: null,
              progressed: false,
            };
          }

          assistantPhaseInputIds = inputIds;
          await writeSyntheticAssistantAutoReplyTerminalEvidence({
            inputId: pendingAssistantInputId,
            vaultRoot,
          });
          assistantInputServiced.resolve();
          return {
            currentTurnDeliveryIntentIds: [],
            nextWakeAt: null,
            progressed: true,
          };
        },
      );
      assistantRuntimePromise = runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_restored_reply_assistant_handoff",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "c".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Assistant handoff input was already imported.");
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[assistantWorkspace.hash, assistantWorkspace.bytes]]),
            snapshotFixtureVaultRelativePath: "vault",
            assistantAskPort: {
              async request(request) {
                if (request.action === "complete") {
                  throw new Error("Terminal restored-reply ask must not complete again.");
                }
                assistantAskPrepareCalls += 1;
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            deviceSyncPort,
            events,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                nextWakeAt: result.nextWakeAt,
                nextWakeReason: result.nextWakeReason,
                snapshotRef: assistantWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          signal: assistantRuntimeAbortController.signal,
          vaultRoot,
        },
      );
      await withRealTimeout(
        assistantInputServiced.promise,
        30_000,
        () => events.join(","),
      );
      assert.deepEqual(assistantPhaseInputIds, [pendingAssistantInputId]);
      assistantRuntimeAbortController.abort(
        new DOMException("Synthetic assistant handoff proof complete.", "AbortError"),
      );
      await assistantRuntimePromise.catch(() => undefined);
    } finally {
      assistantRuntimeAbortController.abort(
        new DOMException("Synthetic test cleanup.", "AbortError"),
      );
      await assistantRuntimePromise?.catch(() => undefined);
      if (originalAutomationPass) {
        mocks.runAssistantAutomationPass.mockImplementation(
          originalAutomationPass,
        );
      }
      vi.useRealTimers();
      await removeTempRoot(workspaceRoot);
    }
  });

  test("keeps a restored reply immediate across a same-key checkpoint handoff", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const pendingInputItem = createMailboxItem({
      id: "mailbox_item_same_key_reply",
      occurredAt: "2026-04-27T00:00:01.000Z",
    });
    const firstAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:same-key-reply",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_same_key_reply_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "1",
    });
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:same-key-reply-device",
      id: "mailbox_item_same_key_reply_device",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "2",
    });
    const importedTail = createMailboxItem({
      dedupeKey: "device-sync.wake:same-key-reply-tail",
      id: "mailbox_item_same_key_reply_tail",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "3",
    });
    let assistantAskPrepareCalls = 0;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await stagePendingLinqAssistantInputForMailboxItem({
        item: pendingInputItem,
        vaultRoot,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskSystemMailboxItem(firstAsk),
        vaultRoot,
        wake: createConsentedMemberAssistantAskRequestedWake({
          eventId: firstAsk.dedupeKey,
        }),
      });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "2";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_same_key_reply_handoff",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "d".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item) {
            assert.equal(item.item.id, importedTail.id);
            await enqueueHostedSystemMailboxItem({
              item: createResolvedDeviceSyncSystemMailboxItem(item.item),
              vaultRoot,
              wake: createDeviceSyncSystemWakeForMailboxItem(item.item),
            });
            return {
              reasonCode: "device_sync.queued",
              status: "imported",
            };
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            assistantAskPort: {
              async request() {
                assistantAskPrepareCalls += 1;
                throw new Error("A same-key restored reply must hand off before Ask preparation.");
              },
            },
            deviceSyncPort,
            events,
            mailboxPort: createMailboxPort({ events, items: [importedTail] }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                nextWakeAt: TEST_NOW,
                nextWakeReason: "assistant",
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox mode must hand the restored reply to an assistant wake.");
          },
          vaultRoot,
        },
      );

      assert.equal(assistantAskPrepareCalls, 0);
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 0);
      assert.equal(result.nextWakeAt, TEST_NOW);
      assert.equal(result.nextWakeReason, "assistant");
      assert.equal(result.immediateRecheckRequested, true);
      assert.equal(checkpointRequests.length, 1);
      assert.equal(checkpointRequests[0]?.nextWakeAt, TEST_NOW);
      assert.equal(checkpointRequests[0]?.nextWakeReason, "assistant");
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending.map((item) =>
          item.itemId
        ),
        [firstAsk.id, deviceItem.id, importedTail.id],
      );
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each([
    { approvedAskCount: 1, ownerKind: "member ask" },
    { approvedAskCount: 2, ownerKind: "member ask" },
    { approvedAskCount: 0, ownerKind: "operator diagnostic" },
  ])("keeps the exact $ownerKind durable-head ask ahead of $approvedAskCount pre-barrier approved follow-up(s) and device work", async ({
    approvedAskCount,
    ownerKind,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const preAssistantSystemFetchStarted = createDeferred<void>();
    const preAssistantSystemFetchRelease = createDeferred<void>();
    const runtimeAbortController = new AbortController();
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const originalFetchSnapshot = deviceSyncPort.fetchSnapshot.bind(deviceSyncPort);
    deviceSyncPort.fetchSnapshot = async (input) => {
      events.push("device.snapshot");
      return await originalFetchSnapshot(input);
    };
    const firstAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:pre-barrier-first",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_pre_barrier_first_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "1",
    });
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:pre-barrier-device",
      id: "mailbox_item_pre_barrier_device",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "2",
    });
    const approvedAsks = Array.from({ length: approvedAskCount }, (_, index) =>
      createMailboxItem({
        dedupeKey: `assistant.ask.requested:pre-barrier-approved-${index + 1}`,
        expiresAt: "2026-04-27T00:10:00.000Z",
        id: `mailbox_item_pre_barrier_approved_ask_${index + 1}`,
        kind: "assistant.ask.requested",
        lane: "system",
        laneSeq: String(index + 3),
      })
    );

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskSystemMailboxItem(firstAsk),
        vaultRoot,
        wake: ownerKind === "operator diagnostic"
          ? createOperatorTaskAssistantAskRequestedWake({
              eventId: firstAsk.dedupeKey,
            })
          : createConsentedMemberAssistantAskRequestedWake({
              eventId: firstAsk.dedupeKey,
            }),
      });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "2";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const mailboxPort = createMailboxPort({ events, items: approvedAsks });
      const fetchMailbox = mailboxPort.fetch.bind(mailboxPort);
      mailboxPort.fetch = async (request) => {
        if (
          request.lanes.length === 1
          && request.lanes[0]?.lane === "system"
          && request.requestId.includes(":pre-assistant-system:")
        ) {
          events.push("pre-assistant-system-fetch.started");
          preAssistantSystemFetchStarted.resolve();
          await preAssistantSystemFetchRelease.promise;
        }
        return await fetchMailbox(request);
      };

      const runtimePromise = runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_pre_barrier_approved_asks",
            processingMode: "system_mailbox",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "f".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item) {
            assert.ok(approvedAsks.some((ask) => ask.id === item.item.id));
            events.push(`ask.imported:${item.item.id}`);
            return await enqueueHostedSystemMailboxItem({
              item,
              vaultRoot,
              wake: createAssistantAskRequestedWake({
                eventId: item.item.dedupeKey,
              }),
            });
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            assistantAskPort: {
              async request(request) {
                if (request.action === "complete") {
                  throw new Error("Terminal startup-order asks must not complete again.");
                }
                events.push(`ask.prepare:${request.requestId}`);
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            deviceSyncPort,
            events,
            mailboxPort,
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          signal: runtimeAbortController.signal,
          vaultRoot,
        },
      );
      void runtimePromise.catch(() => undefined);

      await withRealTimeout(
        preAssistantSystemFetchStarted.promise,
        10_000,
        () => events.join(","),
      );
      assert.deepEqual(
        events.filter((event) => event.startsWith("ask.prepare:")),
        [],
      );
      preAssistantSystemFetchRelease.resolve();
      await withRealTimeout(
        (async () => {
          while (
            !events.includes(`ask.prepare:${firstAsk.dedupeKey}`)
            || (await readHostedSystemMailboxState(vaultRoot)).pending.some(
              (item) => item.itemId === firstAsk.id,
            )
          ) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
        15_000,
        () => events.join(","),
      );

      const preparedRequestIds = events
        .filter((event) => event.startsWith("ask.prepare:"))
        .map((event) => event.slice("ask.prepare:".length));
      assert.equal(preparedRequestIds[0], firstAsk.dedupeKey);
      const firstAskIndex = events.indexOf(`ask.prepare:${firstAsk.dedupeKey}`);
      for (const approvedAsk of approvedAsks) {
        const approvedAskIndex = events.indexOf(`ask.prepare:${approvedAsk.dedupeKey}`);
        if (approvedAskIndex >= 0) {
          assert.ok(firstAskIndex < approvedAskIndex);
        }
      }
      const deviceIndex = events.indexOf("device.snapshot");
      if (deviceIndex >= 0) {
        assert.ok(firstAskIndex < deviceIndex);
      }
      runtimeAbortController.abort(
        new DOMException("Synthetic startup-order proof complete.", "AbortError"),
      );
      await runtimePromise.catch(() => undefined);
    } finally {
      runtimeAbortController.abort(
        new DOMException("Synthetic test cleanup.", "AbortError"),
      );
      preAssistantSystemFetchRelease.resolve();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  }, 90_000);

  test.each([
    { approved: false, laterKind: "ordinary", ownerKind: "member ask" },
    { approved: true, laterKind: "approved", ownerKind: "member ask" },
    {
      approved: false,
      laterKind: "ordinary",
      ownerKind: "operator diagnostic",
    },
  ])("retires an unstarted exact $ownerKind across a foreground causal rerun with a $laterKind later ask", async ({
    approved,
    ownerKind,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const remoteItems: HostedMailboxItem[] = [];
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const preAssistantSystemFetchStarted = createDeferred<void>();
    const preAssistantSystemFetchRelease = createDeferred<void>();
    const assistantAskPrepareStarted = createDeferred<void>();
    const firstAssistantPhaseStarted = createDeferred<void>();
    const firstAssistantPhaseRelease = createDeferred<void>();
    const secondAssistantPhaseStarted = createDeferred<void>();
    const secondAssistantPhaseRelease = createDeferred<void>();
    const conversationImported = createDeferred<void>();
    const runtimeAbortController = new AbortController();
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const firstAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:pre-watcher-foreground",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_pre_watcher_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "1",
    });
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:pre-watcher-foreground",
      id: "mailbox_item_pre_watcher_device",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "2",
    });
    const lateAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:pre-watcher-late",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_pre_watcher_late_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "3",
    });
    const conversationItem = createMailboxItem({
      id: "mailbox_item_pre_watcher_conversation",
      occurredAt: "2026-04-27T00:00:01.000Z",
    });
    const followUpConversationItem = createMailboxItem({
      id: "mailbox_item_pre_watcher_conversation_follow_up",
      lane: "conversation",
      laneSeq: "2",
      occurredAt: "2026-04-27T00:00:02.000Z",
    });
    let assistantAskPrepareCalls = 0;
    const importedAssistantInputIds = new Map<string, string>();
    const assistantPhaseInputIds: (readonly string[])[] = [];
    let heldPreAssistantSystemFetch = false;
    let runtimePromise:
      | ReturnType<typeof runHostedWorkspaceRuntimeJobInProcess>
      | null = null;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskSystemMailboxItem(firstAsk),
        vaultRoot,
        wake: ownerKind === "operator diagnostic"
          ? createOperatorTaskAssistantAskRequestedWake({
              eventId: firstAsk.dedupeKey,
            })
          : createConsentedMemberAssistantAskRequestedWake({
              eventId: firstAsk.dedupeKey,
            }),
      });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "2";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const mailboxPort = createMailboxPort({
        events,
        items: remoteItems,
      });
      const fetchMailbox = mailboxPort.fetch.bind(mailboxPort);
      mailboxPort.fetch = async (request) => {
        events.push(`mailbox.request:${request.requestId}`);
        if (
          !heldPreAssistantSystemFetch
          && request.lanes.length === 1
          && request.lanes[0]?.lane === "system"
          && request.requestId.includes(":pre-assistant-system:")
        ) {
          heldPreAssistantSystemFetch = true;
          events.push("pre-assistant-system-fetch.started");
          preAssistantSystemFetchStarted.resolve();
          await preAssistantSystemFetchRelease.promise;
          events.push("pre-assistant-system-fetch.released");
        }
        return await fetchMailbox(request);
      };

      runtimePromise = runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_pre_watcher_foreground",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "e".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item, context) {
            if (item.item.id === lateAsk.id) {
              events.push("ask.late.imported");
              return await enqueueHostedSystemMailboxItem({
                item,
                vaultRoot,
                wake: approved
                  ? createAssistantAskRequestedWake({ eventId: lateAsk.dedupeKey })
                  : createConsentedMemberAssistantAskRequestedWake({
                      eventId: lateAsk.dedupeKey,
                    }),
              });
            }
            assert.ok(
              item.item.id === conversationItem.id
              || item.item.id === followUpConversationItem.id,
            );
            context?.onConversationInputStaged?.("linq");
            const importedAssistantInputId = await stageAssistantInputEventForMailboxItem({
              item: item.item,
              vaultRoot,
            });
            importedAssistantInputIds.set(item.item.id, importedAssistantInputId);
            if (item.item.id === conversationItem.id) {
              conversationImported.resolve();
            }
            events.push(`conversation.imported:${item.item.laneSeq}`);
            return {
              assistantInputId: importedAssistantInputId,
              status: "imported",
            };
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            assistantAskPort: {
              async request(request) {
                if (request.action === "complete") {
                  throw new Error("A preempted startup-window ask must not complete.");
                }
                assert.equal(approved, true);
                assert.equal(request.requestId, lateAsk.dedupeKey);
                assistantAskPrepareCalls += 1;
                events.push("ask.prepare");
                assistantAskPrepareStarted.resolve();
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            deviceSyncPort,
            events,
            mailboxPort,
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          runtimeWakeSignal,
          async runAssistantPhase(input) {
            assistantPhaseInputIds.push(
              input.latestAssistantInputBatch?.()?.assistantInputIds ?? [],
            );
            const assistantPhaseOrdinal = assistantPhaseInputIds.length;
            events.push(`assistant.phase:${assistantPhaseOrdinal}`);
            if (assistantPhaseOrdinal === 1) {
              firstAssistantPhaseStarted.resolve();
              await firstAssistantPhaseRelease.promise;
            } else if (assistantPhaseOrdinal === 2) {
              secondAssistantPhaseStarted.resolve();
              await secondAssistantPhaseRelease.promise;
            }
            return { progressed: false };
          },
          signal: runtimeAbortController.signal,
          vaultRoot,
        },
      );

      await withRealTimeout(
        preAssistantSystemFetchStarted.promise,
        30_000,
        () => events.join(","),
      );
      const preWatcherAskOwner = await Promise.race([
        assistantAskPrepareStarted.promise.then(() => "ask" as const),
        new Promise<"blocked">((resolve) => {
          setTimeout(() => resolve("blocked"), 1_000);
        }),
      ]);
      assert.equal(preWatcherAskOwner, "blocked");
      assert.equal(assistantAskPrepareCalls, 0);

      remoteItems.push(conversationItem, lateAsk);
      runtimeWakeSignal.notify();
      preAssistantSystemFetchRelease.resolve();
      await withRealTimeout(
        firstAssistantPhaseStarted.promise,
        30_000,
        () => events.join(","),
      );
      if (approved) {
        await withRealTimeout(
          assistantAskPrepareStarted.promise,
          30_000,
          () => events.join(","),
        );
        await withRealTimeout(
          conversationImported.promise,
          30_000,
          () => events.join(","),
        );
      }

      const importedAssistantInputId = importedAssistantInputIds.get(
        conversationItem.id,
      );
      assert.ok(importedAssistantInputId, events.join(","));
      if (approved) {
        assert.deepEqual(assistantPhaseInputIds, [[importedAssistantInputId]]);
      } else {
        remoteItems.push(followUpConversationItem);
        runtimeWakeSignal.notify();
        firstAssistantPhaseRelease.resolve();
        await withRealTimeout(
          secondAssistantPhaseStarted.promise,
          30_000,
          () => events.join(","),
        );
        const importedFollowUpAssistantInputId = importedAssistantInputIds.get(
          followUpConversationItem.id,
        );
        assert.ok(importedFollowUpAssistantInputId);
        assert.deepEqual(assistantPhaseInputIds, [
          [importedAssistantInputId],
          [importedFollowUpAssistantInputId],
        ]);
      }
      assert.equal(assistantAskPrepareCalls, approved ? 1 : 0);
      assert.ok(deviceSyncPort.fetchSnapshotCalls <= 1);
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending.filter((item) => item.routeAction !== "run-device-sync-wake").map((item) => [
          item.itemId,
          item.status,
        ]),
        approved
          ? [
              [firstAsk.id, "pending"],
              [lateAsk.id, "sending"],
            ]
          : [
              [firstAsk.id, "pending"],
              [lateAsk.id, "pending"],
            ],
      );
    } finally {
      runtimeAbortController.abort(
        new DOMException("Synthetic startup-window proof complete.", "AbortError"),
      );
      preAssistantSystemFetchRelease.resolve();
      firstAssistantPhaseRelease.resolve();
      secondAssistantPhaseRelease.resolve();
      if (runtimePromise) {
        await withRealTimeout(
          runtimePromise.catch(() => undefined),
          30_000,
          () => `cleanup:${events.join(",")}`,
        );
      }
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  }, 45_000);

  test.each([
    { approved: false, laterKind: "ordinary" },
    { approved: true, laterKind: "approved" },
  ])("orders a later $laterKind ask after the exact durable-head ask", async ({
    approved,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const remoteItems: HostedMailboxItem[] = [];
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const firstPrepareStarted = createDeferred<void>();
    const firstPrepareRelease = createDeferred<void>();
    const deviceAttempted = createDeferred<void>();
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const originalFetchSnapshot = deviceSyncPort.fetchSnapshot.bind(deviceSyncPort);
    deviceSyncPort.fetchSnapshot = async (input) => {
      events.push("device.snapshot");
      deviceAttempted.resolve();
      return await originalFetchSnapshot(input);
    };
    const firstAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:exact-owner-first",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_exact_owner_ask_first",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "1",
    });
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:exact-owner-device",
      id: "mailbox_item_exact_owner_device",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "2",
    });
    const ordinaryAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:exact-owner-ordinary",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_exact_owner_ask_ordinary",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "3",
    });
    const laterAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:exact-owner-later",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_exact_owner_ask_later",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "4",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskSystemMailboxItem(firstAsk),
        vaultRoot,
        wake: createConsentedMemberAssistantAskRequestedWake({
          eventId: firstAsk.dedupeKey,
        }),
      });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "2";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const resultPromise = runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_exact_assistant_ask_owner",
            processingMode: "system_mailbox",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            events.push("snapshot");
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "a".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item) {
            assert.ok(
              item.item.id === ordinaryAsk.id || item.item.id === laterAsk.id,
            );
            events.push(
              item.item.id === ordinaryAsk.id
                ? "ask.ordinary.imported"
                : "ask.later.imported",
            );
            return await enqueueHostedSystemMailboxItem({
              item,
              vaultRoot,
              wake: approved && item.item.id === laterAsk.id
                ? createAssistantAskRequestedWake({ eventId: laterAsk.dedupeKey })
                : createConsentedMemberAssistantAskRequestedWake({
                    eventId: item.item.dedupeKey,
                  }),
            });
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            assistantAskPort: {
              async request(request) {
                if (request.action === "complete") {
                  throw new Error("Terminal exact-owner asks must not complete again.");
                }
                if (request.requestId === firstAsk.dedupeKey) {
                  events.push("ask.first.prepare");
                  firstPrepareStarted.resolve();
                  await firstPrepareRelease.promise;
                  remoteItems.push(ordinaryAsk, laterAsk);
                  runtimeWakeSignal.notify();
                  events.push("ask.first.terminal");
                } else {
                  assert.equal(request.requestId, laterAsk.dedupeKey);
                  events.push("ask.later.prepare");
                }
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            deviceSyncPort,
            events,
            mailboxPort: createMailboxPort({ events, items: remoteItems }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          runtimeWakeSignal,
          vaultRoot,
        },
      );

      await withRealTimeout(
        firstPrepareStarted.promise,
        10_000,
        () => events.join(","),
      );
      const prematureOwner = await Promise.race([
        deviceAttempted.promise.then(() => "device" as const),
        new Promise<"blocked">((resolve) => {
          setTimeout(() => resolve("blocked"), 250);
        }),
      ]);
      assert.equal(prematureOwner, "device");
      assert.equal(events.includes("ask.later.prepare"), false);

      firstPrepareRelease.resolve();
      const result = await withRealTimeout(
        resultPromise,
        30_000,
        () => events.join(","),
      );
      const firstTerminalIndex = events.indexOf("ask.first.terminal");
      assert.notEqual(firstTerminalIndex, -1, events.join(","));
      const deviceSnapshotIndex = events.indexOf("device.snapshot");
      const laterAskIndex = events.indexOf("ask.later.prepare");
      if (approved) {
        assert.notEqual(laterAskIndex, -1);
        assert.ok(firstTerminalIndex < laterAskIndex, events.join(","));
        assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      } else {
        assert.equal(laterAskIndex, -1, events.join(","));
        assert.notEqual(deviceSnapshotIndex, -1, events.join(","));
        assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      }
      assert.equal(result.status, "scheduled");
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending.filter((item) => item.itemId !== deviceItem.id).map((item) => [
          item.itemId,
          item.status,
        ]),
        approved
          ? [[ordinaryAsk.id, "pending"]]
          : [
              [ordinaryAsk.id, "pending"],
              [laterAsk.id, "pending"],
            ],
      );
    } finally {
      firstPrepareRelease.resolve();
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  }, 45_000);

  test.each([
    { ownerKind: "member ask" },
    { ownerKind: "operator diagnostic" },
  ])("resumes approved asks after foreground requeues an active exact $ownerKind", async ({
    ownerKind,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const remoteItems: HostedMailboxItem[] = [];
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const firstAskExecutionStarted = createDeferred<void>();
    const firstAskExecutionAborted = createDeferred<void>();
    const conversationImported = createDeferred<void>();
    const assistantPhaseStarted = createDeferred<void>();
    const assistantPhaseRelease = createDeferred<void>();
    const approvedAskPrepareStarted = createDeferred<void>();
    const runtimeAbortController = new AbortController();
    const firstAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:foreground-requeue-first",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_foreground_requeue_first_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "1",
    });
    const conversationItem = createMailboxItem({
      id: "mailbox_item_foreground_requeue_conversation",
      occurredAt: "2026-04-27T00:00:01.000Z",
    });
    const approvedAsk = createMailboxItem({
      dedupeKey: "assistant.ask.requested:foreground-requeue-approved",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_foreground_requeue_approved_ask",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "2",
    });
    const preparedRequestIds: string[] = [];
    let assistantPhaseFinished = false;
    let runtimePromise:
      | ReturnType<typeof runHostedWorkspaceRuntimeJobInProcess>
      | null = null;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      const executeFirstAsk = ownerKind === "operator diagnostic"
        ? mocks.executeOperatorDiagnostic
        : mocks.executeConsentedReadOnlyAssistantAsk;
      executeFirstAsk.mockImplementationOnce(async (askInput) => {
        events.push("ask.first.execution.started");
        firstAskExecutionStarted.resolve();
        return await new Promise((_resolve, reject) => {
          const abort = () => {
            events.push("ask.first.execution.aborted");
            firstAskExecutionAborted.resolve();
            reject(askInput.abortSignal?.reason);
          };
          if (askInput.abortSignal?.aborted) {
            abort();
            return;
          }
          askInput.abortSignal?.addEventListener("abort", abort, { once: true });
        });
      });
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedAssistantAskSystemMailboxItem(firstAsk),
        vaultRoot,
        wake: ownerKind === "operator diagnostic"
          ? createOperatorTaskAssistantAskRequestedWake({
              eventId: firstAsk.dedupeKey,
            })
          : createConsentedMemberAssistantAskRequestedWake({
              eventId: firstAsk.dedupeKey,
            }),
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      runtimePromise = runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_foreground_requeue_resume",
            runnerIdleTtlMs: 180_000,
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "b".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item, context) {
            if (item.item.id === approvedAsk.id) {
              events.push("ask.approved.imported");
              return await enqueueHostedSystemMailboxItem({
                item,
                vaultRoot,
                wake: createAssistantAskRequestedWake({
                  eventId: approvedAsk.dedupeKey,
                }),
              });
            }
            assert.equal(item.item.id, conversationItem.id);
            context?.onConversationInputStaged?.("linq");
            const assistantInputId = await stageAssistantInputEventForMailboxItem({
              item: item.item,
              vaultRoot,
            });
            events.push("conversation.imported");
            conversationImported.resolve();
            return {
              assistantInputId,
              status: "imported",
            };
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            assistantAskPort: {
              async request(request) {
                if (request.action === "complete") {
                  throw new Error("A foreground-preempted ask must not complete.");
                }
                preparedRequestIds.push(request.requestId);
                if (request.requestId === firstAsk.dedupeKey) {
                  return {
                    action: "prepare",
                    disclosure: {
                      permissionText: "Share only synthetic availability for this proof.",
                    },
                    question: "synthetic foreground-preemptible question",
                    status: "ready",
                    targetLabel: "Synthetic group",
                  };
                }
                assert.equal(request.requestId, approvedAsk.dedupeKey);
                events.push("ask.approved.prepare");
                approvedAskPrepareStarted.resolve();
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            events,
            mailboxPort: createMailboxPort({ events, items: remoteItems }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          runtimeWakeSignal,
          async runAssistantPhase() {
            events.push("assistant.phase.started");
            assistantPhaseStarted.resolve();
            await assistantPhaseRelease.promise;
            assistantPhaseFinished = true;
            return { progressed: false };
          },
          signal: runtimeAbortController.signal,
          vaultRoot,
        },
      );
      void runtimePromise.catch(() => undefined);

      await withRealTimeout(
        firstAskExecutionStarted.promise,
        30_000,
        () => events.join(","),
      );
      remoteItems.push(conversationItem);
      runtimeWakeSignal.notify();
      await withRealTimeout(
        firstAskExecutionAborted.promise,
        30_000,
        () => events.join(","),
      );
      await withRealTimeout(
        conversationImported.promise,
        30_000,
        () => events.join(","),
      );
      await withRealTimeout(
        assistantPhaseStarted.promise,
        30_000,
        () => events.join(","),
      );
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending.map((item) => [
          item.itemId,
          item.status,
        ]),
        [[firstAsk.id, "pending"]],
      );

      remoteItems.push(approvedAsk);
      runtimeWakeSignal.notify();
      await withRealTimeout(
        approvedAskPrepareStarted.promise,
        30_000,
        () => events.join(","),
      );
      assert.equal(assistantPhaseFinished, false);
      assert.deepEqual(preparedRequestIds, [
        firstAsk.dedupeKey,
        approvedAsk.dedupeKey,
      ]);
      assert.equal(
        (await readHostedSystemMailboxState(vaultRoot)).pending.some(
          (item) => item.itemId === firstAsk.id && item.status === "pending",
        ),
        true,
      );
    } finally {
      runtimeAbortController.abort(
        new DOMException("Synthetic foreground-requeue proof complete.", "AbortError"),
      );
      assistantPhaseRelease.resolve();
      if (runtimePromise) {
        await withRealTimeout(
          runtimePromise.catch(() => undefined),
          30_000,
          () => `cleanup:${events.join(",")}`,
        );
      }
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  }, 45_000);

  test.each(["mailbox", "timer"] as const)("system mailbox mode completes device work from a %s without a default-owner detour", async (source) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const fetchRequests: HostedMailboxFetchRequest[] = [];
    const imported: string[] = [];
    const logRequests: HostedRuntimeLogRequest[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:new-import",
      id: "mailbox_item_system_mailbox_device_new_import",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_new_device",
            leaseGeneration: "19",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot(snapshotInput) {
            events.push(`snapshot:${snapshotInput.reason}`);
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "c".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem(item) {
            imported.push(`${item.item.lane}:${item.item.kind}`);
            await enqueueHostedSystemMailboxItem({
              item: createResolvedDeviceSyncSystemMailboxItem(item.item),
              vaultRoot,
              wake: createDeviceSyncSystemWakeForMailboxItem(item.item),
            });
            return {
              reasonCode: "device_sync.queued",
              status: "imported",
            };
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            deviceSyncPort,
            logRequests,
            mailboxPort: createMailboxPort({
              events,
              fetchRequests,
              items: source === "mailbox" ? [deviceItem] : [],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
                ...(source === "timer" ? {
                  nextWakeAt: TEST_NOW,
                  nextWakeReason: "device-sync.reconcile",
                } : {}),
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox device-sync must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      assert.deepEqual(imported, source === "mailbox" ? ["system:device-sync.wake"] : []);
      assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      assert.equal(deviceSyncPort.fetchDirtyStatesCalls, 0);
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemImportedSeq,
        source === "mailbox" ? "1" : "0",
      );
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        source === "mailbox" ? "1" : "0",
      );
      assert.equal(checkpointRequests.at(-1)?.nextDefaultProcessingWakeAt, null);
      assert.equal(checkpointRequests.at(-1)?.nextDefaultProcessingWakeReason, null);
      assert.equal(checkpointRequests.at(-1)?.nextWakeAt, null);
      assert.equal(result.status, "idle");
      assert.deepEqual((await readHostedSystemMailboxState(vaultRoot)).pending, []);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
      const lifecycleEntries = logRequests
        .flatMap((request) => request.entries)
        .filter((entry) => entry.eventCode.startsWith("device-sync.pass_"));
      assert.deepEqual(lifecycleEntries.map((entry) => ({
        attemptId: entry.attemptId,
        eventCode: entry.eventCode,
        leaseGeneration: entry.leaseGeneration,
        workspaceVersion: entry.workspaceVersion,
      })), [
        {
          attemptId: "attempt_synthetic_system_mailbox_new_device",
          eventCode: "device-sync.pass_started",
          leaseGeneration: "19",
          workspaceVersion: "0",
        },
        {
          attemptId: "attempt_synthetic_system_mailbox_new_device",
          eventCode: "device-sync.pass_finished",
          leaseGeneration: "19",
          workspaceVersion: "0",
        },
      ]);
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode rederives a genuine assistant source after clearing stale assistant projection", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceSyncPort = createEmptyDeviceSyncPort();
    const staleAssistantWakeAt = "2026-04-26T23:59:59.000Z";
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:assistant-source",
      id: "mailbox_item_system_mailbox_device_assistant_source",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const pendingInputItem = createMailboxItem({
      id: "mailbox_item_system_mailbox_pending_assistant_source",
      occurredAt: "2026-04-27T00:00:01.000Z",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await stagePendingLinqAssistantInputForMailboxItem({
        item: pendingInputItem,
        vaultRoot,
      });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_device_assistant_source",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "d".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Already-imported system mailbox work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            deviceSyncPort,
            mailboxPort: createMailboxPort({
              events,
              items: [],
            }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                nextWakeAt: staleAssistantWakeAt,
                nextWakeReason: "assistant",
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("System mailbox mode must not serve pending assistant input.");
          },
          vaultRoot,
        },
      );

      assert.equal(deviceSyncPort.fetchSnapshotCalls, 1);
      assert.equal(checkpointRequests.at(-1)?.nextWakeReason, "assistant");
      assert.notEqual(checkpointRequests.at(-1)?.nextWakeAt, staleAssistantWakeAt);
      assert.equal(result.nextWakeReason, "assistant");
      assert.notEqual(result.nextWakeAt, staleAssistantWakeAt);
      assert.equal(result.immediateRecheckRequested, true);
      assert.equal(mocks.prepareHostedCodexAssistantProcess.mock.calls.length, 0);
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each([
    { processingMode: "system_mailbox", assistantExecutionBlocked: false },
    { processingMode: "system_mailbox", assistantExecutionBlocked: true },
    { processingMode: "default", assistantExecutionBlocked: false },
  ] as const)("$processingMode keeps device-sync wake identity on execution failure (blocked=$assistantExecutionBlocked)", async ({ processingMode, assistantExecutionBlocked }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:execution-failure",
      id: "mailbox_item_system_mailbox_device_execution_failure",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: assistantExecutionBlocked ? "2" : "1",
    });
    let fetchSnapshotCalls = 0;
    const successfulDeviceSyncPort = createEmptyDeviceSyncPort();
    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      async ackDirtyStateProcessed() {
        throw new Error("Device sync dirty ack should not run for execution failure.");
      },
      async applyUpdates(request) {
        return {
          appliedAt: request.occurredAt ?? TEST_NOW,
          updates: [],
          userId: TEST_USER_ID,
        };
      },
      async createConnectLink() {
        throw new Error("Device sync connect link should not run in this e2e.");
      },
      async fetchDirtyStates() {
        return {
          hasMore: false,
          items: [],
          nextWakeAt: null,
          userId: TEST_USER_ID,
        };
      },
      async fetchSnapshot(request) {
        fetchSnapshotCalls += 1;
        if (fetchSnapshotCalls === 1) throw new Error("synthetic device-sync snapshot failure");
        return successfulDeviceSyncPort.fetchSnapshot(request);
      },
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      if (assistantExecutionBlocked) {
        const action = createMailboxItem({
          id: "mailbox_item_retained_member_action", lane: "system", laneSeq: "1",
          kind: "member.action.requested", dedupeKey: "member.action.requested:retained",
        });
        const resolved = createResolvedRuntimeControlSystemMailboxItem(action);
        assert.equal(resolved.route.state, "route");
        await enqueueHostedSystemMailboxItem({
          item: { ...resolved, route: { ...resolved.route, action: "apply-member-action" } },
          vaultRoot,
          wake: buildHostedExecutionMemberActionRequestedWake({
            eventId: action.dedupeKey, memberId: TEST_USER_ID, occurredAt: TEST_NOW,
            request: {
              actionId: "2f1c1fdc-c7b0-4d90-b902-8e6295959243", requestedAt: TEST_NOW, schemaVersion: 1,
              action: {
                kind: "workout.live.apply", version: 1,
                expectedWorkout: { actionBinding: "a".repeat(64), exercises: [{ name: "Leg press", sets: [{ logged: true }] }] },
                mutations: [{ kind: "set.put", exerciseName: "Leg press", exercisePosition: 1,
                  setPosition: 1, expectedResult: { kind: "reps", reps: null }, result: { kind: "reps", reps: 8 } }],
              },
            },
          }),
        });
      }
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = deviceItem.laneSeq;
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_device_execution_failure",
            processingMode,
            ...(assistantExecutionBlocked ? { assistantExecutionBlocked: true } : {}),
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "e".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Already-imported system mailbox work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            deviceSyncPort,
            mailboxPort: {
              ...createMailboxPort({ events, items: [] }),
              async recordMemberActionOutcome(outcome) {
                assert.ok(checkpointRequests.length > 0);
                assert.equal(outcome.status, "rejected");
              },
            },
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            assert.equal(processingMode, "default");
            return { progressed: false };
          },
          vaultRoot,
        },
      );

      assert.equal(fetchSnapshotCalls, processingMode === "default" ? 0 : 1);
      assert.equal(result.status, "scheduled");
      const checkpoint = checkpointRequests.at(-1)!;
      const genericReason = "device-sync.reconcile";
      if (processingMode === "system_mailbox") {
        assert.equal(result.nextWakeReason, genericReason);
        assert.equal(checkpoint.nextWakeReason, genericReason);
      }
      const state = await readHostedSystemMailboxState(vaultRoot);
      const pendingItem = state.pending.find((item) => item.itemId === deviceItem.id) ?? null;
      assert.ok(pendingItem);
      assert.equal(pendingItem.routeAction, "run-device-sync-wake");
      const retryAt = new Date(Date.parse(TEST_NOW)
        + (processingMode === "default" ? 30_000 : 60_000)).toISOString();
      // A default-mode handoff can checkpoint imported work before its first
      // attempt. It needs the same projection as the blocked system retry.
      assert.equal(pendingItem.nextAttemptAt, retryAt);
      assert.equal(checkpoint.redactedStatus?.hostedMailboxSystemModelFreeWakeAt, retryAt);
      assert.equal(checkpoint.redactedStatus?.hostedMailboxSystemModelFreeWakeVersion,
        (BigInt(checkpoint.expectedWorkspaceVersion) + 1n).toString());
      if (assistantExecutionBlocked) {
        assert.equal(checkpoint.nextDefaultProcessingWakeAt, null);
        assert.equal(checkpoint.nextDefaultProcessingWakeReason, null);
        assert.equal(state.pending.some((item) => item.itemId === "mailbox_item_retained_member_action"), false);
      }
      assert.doesNotThrow(() => parseHostedWorkspaceCheckpointRequest(checkpoint));
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        assistantExecutionBlocked ? "1" : "0",
      );
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test.each([
    {
      defaultOwnedSystemMailboxWakeAt: null,
      dueAssistantWakePending: false,
      duePendingAssistantInput: false,
      scenario: "without a foreground handoff",
    },
    {
      defaultOwnedSystemMailboxWakeAt: null,
      dueAssistantWakePending: true,
      duePendingAssistantInput: false,
      scenario: "with assistant work already due",
    },
    {
      defaultOwnedSystemMailboxWakeAt: null,
      dueAssistantWakePending: false,
      duePendingAssistantInput: true,
      scenario: "with a pending assistant input already due",
    },
    {
      defaultOwnedSystemMailboxWakeAt: TEST_NOW,
      dueAssistantWakePending: false,
      duePendingAssistantInput: false,
      scenario: "with a ready default-owned mailbox wake behind the device wake",
    },
    {
      defaultOwnedSystemMailboxWakeAt: "2026-04-27T00:06:00.000Z",
      dueAssistantWakePending: false,
      duePendingAssistantInput: false,
      scenario: "with a future default-owned mailbox retry behind the device wake",
    },
  ])("system mailbox mode preserves successful dirty-ack follow-up wake $scenario", async ({
    defaultOwnedSystemMailboxWakeAt,
    dueAssistantWakePending,
    duePendingAssistantInput,
  }) => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:dirty-ack-follow-up",
      id: "mailbox_item_system_mailbox_device_dirty_ack_follow_up",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const followUpWakeAt = "2026-04-27T00:03:00.000Z";
    const defaultAssistantWakeAt = dueAssistantWakePending
      ? TEST_NOW
      : "2026-04-27T00:08:00.000Z";
    const assistantAdmissionExpected = dueAssistantWakePending
      || defaultOwnedSystemMailboxWakeAt === TEST_NOW;
    const projectedDefaultWakeAt = dueAssistantWakePending
      ? null
      : duePendingAssistantInput
        ? TEST_NOW
        : defaultOwnedSystemMailboxWakeAt === TEST_NOW
          ? defaultAssistantWakeAt
          : defaultOwnedSystemMailboxWakeAt ?? defaultAssistantWakeAt;
    const defaultOwnerHandoffExpected = duePendingAssistantInput;
    const defaultOwnedItem = createMailboxItem({
      dedupeKey: "assistant.ask.requested:dirty-ack-follow-up",
      expiresAt: "2026-04-27T00:10:00.000Z",
      id: "mailbox_item_system_mailbox_default_owned_dirty_ack_follow_up",
      kind: "assistant.ask.requested",
      lane: "system",
      laneSeq: "2",
    });
    const baseDeviceSyncPort = createEmptyDeviceSyncPort();
    let assistantPhaseCalls = 0;
    let dirtyAckCalls = 0;
    let browserPublishCalls = 0;
    let browserWriteCalls = 0;
    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      ...baseDeviceSyncPort,
      async ackDirtyStateProcessed(request) {
        dirtyAckCalls += 1;
        events.push("device-sync.dirty-ack");
        const { signal, ...record } = request;
        assert.deepEqual(record, {
          connectionId: "device_sync_connection_synthetic",
          processedDirtyPayloadIds: ["dirty_payload_synthetic"],
          processedRevision: "7",
        });
        assert.ok(signal);
        assert.equal(signal.aborted, false);
        return {
          connectionId: request.connectionId,
          dirtyRevision: "8",
          nextWakeAt: followUpWakeAt,
          processedRevision: request.processedRevision,
          recorded: true,
          stillDirty: true,
          userId: TEST_USER_ID,
        };
      },
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      if (duePendingAssistantInput) {
        await stagePendingLinqAssistantInputForMailboxItem({
          item: createMailboxItem({
            id: "mailbox_item_system_mailbox_pending_dirty_ack_follow_up",
          }),
          vaultRoot,
        });
      }
      await upsertAutomation({
        automationId: "automation_01JQ8PWXP5A68SQM1W0GYM41XZ",
        continuityPolicy: "fresh",
        instructions: "Send one synthetic scheduled reminder.",
        now: new Date(Date.parse(TEST_NOW) - 60_000),
        route: {
          channel: "linq",
          deliveryTarget: "synthetic_direct_chat",
          identityId: null,
          participantId: null,
          threadId: "synthetic_direct_chat",
          threadIsDirect: true,
        },
        schedule: { at: defaultAssistantWakeAt, kind: "at" },
        status: "active",
        title: "Synthetic scheduled reminder",
        vaultRoot,
      });
      await enqueueHostedSystemMailboxItem({
        item: createResolvedDeviceSyncSystemMailboxItem(deviceItem),
        vaultRoot,
        wake: {
          ...createDeviceSyncSystemWakeForMailboxItem(deviceItem),
          kind: "device-sync.wake",
          reason: "reconcile_due",
          connectionId: "device_sync_connection_synthetic",
        },
      });
      if (defaultOwnedSystemMailboxWakeAt !== null) {
        await enqueueHostedSystemMailboxItem({
          item: createResolvedAssistantAskSystemMailboxItem(defaultOwnedItem),
          vaultRoot,
          wake: createConsentedMemberAssistantAskRequestedWake({
            eventId: defaultOwnedItem.dedupeKey,
          }),
        });
      }
      await updateHostedSystemMailboxState(vaultRoot, (state) => ({
        pending: state.pending.map((item) => {
          if (item.itemId === deviceItem.id) {
            return {
                ...item,
                postCheckpointRecord: {
                  connectionId: "device_sync_connection_synthetic",
                  kind: "device-sync.dirty-processed" as const,
                  processedDirtyPayloadIds: ["dirty_payload_synthetic"],
                  processedRevision: "7",
                },
                status: "recording" as const,
              };
          }
          if (
            item.itemId === defaultOwnedItem.id
            && defaultOwnedSystemMailboxWakeAt !== null
          ) {
            return {
              ...item,
              nextAttemptAt: defaultOwnedSystemMailboxWakeAt === TEST_NOW
                ? null
                : defaultOwnedSystemMailboxWakeAt,
            };
          }
          return item;
        }),
      }));
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = defaultOwnedSystemMailboxWakeAt === null
        ? "1"
        : "2";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });
      const artifactBytesByHash = new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]);
      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_device_dirty_ack_follow_up",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            const snapshot = await createVaultSnapshotBundle({ vaultRoot });
            artifactBytesByHash.set(snapshot.hash, snapshot.bytes);
            return { snapshotRef: snapshot.snapshotRef };
          },
          async importItem() {
            throw new Error("Already-imported system mailbox work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash,
            browserVaultReplicaPort: {
              async publishRef({ replicaRef }) {
                browserPublishCalls += 1;
                events.push("browser-vault.publish");
                return {
                  published: true,
                  workspace: createWorkspaceState({
                    browserVaultReplicaRef: replicaRef,
                    version: "1",
                  }),
                };
              },
              async write({ replica }) {
                browserWriteCalls += 1;
                events.push("browser-vault.write");
                return createBrowserVaultReplicaRef(replica);
              },
            },
            assistantAskPort: {
              async request(request) {
                assert.equal(request.action, "prepare");
                events.push(`ask.prepare:${request.requestId}`);
                return {
                  action: "prepare",
                  status: "terminal",
                  terminalReason: "unavailable",
                };
              },
            },
            deviceSyncPort,
            mailboxPort: createMailboxPort({ events, items: [] }),
            vaultSharePort: {
              async listActiveProjectionScopes() {
                return {
                  generationTokensByProjectionScopeKey: {
                    "sleep-times.v0": "a".repeat(43),
                  },
                  projectionKinds: ["sleep-times.v0" as const],
                  projectionScopes: [{ projectionKind: "sleep-times.v0" as const }],
                };
              },
              async deliver() {
                events.push("vault-share.deliver");
                return { status: "delivered" };
              },
            },
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            assert.equal(assistantAdmissionExpected, true);
            assistantPhaseCalls += 1;
            assert.equal(dirtyAckCalls, 0, "Due assistant work must not wait for the dirty acknowledgment.");
            if (dueAssistantWakePending) {
              await patchAutomation({
                lookup: "automation_01JQ8PWXP5A68SQM1W0GYM41XZ",
                now: new Date(TEST_NOW),
                status: "archived",
                vaultRoot,
              });
            }
            // Default-owned mailbox work is handled by the real workspace
            // owner; this stand-in only completes the scheduled occurrence.
            return dueAssistantWakePending
              ? { checkpointReason: "assistant_runtime_commit", progressed: true }
              : { progressed: false };
          },
          vaultRoot,
        },
      );

      assert.equal(assistantPhaseCalls, assistantAdmissionExpected ? 1 : 0);
      assert.equal(
        dirtyAckCalls,
        1,
        JSON.stringify({
          checkpointRequests,
          events,
          mailboxState: await readHostedSystemMailboxState(vaultRoot),
          result,
        }),
      );
      assert.equal(browserWriteCalls, 1);
      assert.equal(browserPublishCalls, 1);
      assert.ok(events.includes("vault-share.deliver"), JSON.stringify(events));
      assert.ok(
        requireEventIndex(events, "workspace.read")
          < requireEventIndex(events, "browser-vault.publish"),
        JSON.stringify(events),
      );
      if (!assistantAdmissionExpected) {
        assert.ok(
          requireEventIndex(events, "browser-vault.publish")
            < requireEventIndex(events, "device-sync.dirty-ack"),
          JSON.stringify(events),
        );
      }
      assert.ok(
        requireEventIndex(events, "device-sync.dirty-ack")
          < events.lastIndexOf("workspace.checkpoint"),
        JSON.stringify(events),
      );
      assert.ok(
        requireEventIndex(events, "vault-share.deliver")
          < requireEventIndex(events, "device-sync.dirty-ack"),
        JSON.stringify(events),
      );
      assert.equal(result.status, "scheduled");
      assert.equal(
        result.nextWakeAt,
        defaultOwnerHandoffExpected ? TEST_NOW : followUpWakeAt,
      );
      assert.equal(
        result.nextWakeReason,
        defaultOwnerHandoffExpected ? "assistant" : "device-sync.reconcile",
      );
      assert.equal(
        result.immediateRecheckRequested,
        defaultOwnerHandoffExpected || assistantAdmissionExpected ? true : undefined,
      );
      const followUpCheckpoint = checkpointRequests.at(-1)!;
      assert.equal(followUpCheckpoint.redactedStatus?.hostedMailboxSystemModelFreeWakeAt, followUpWakeAt);
      assert.equal(followUpCheckpoint.redactedStatus?.hostedMailboxSystemModelFreeWakeVersion,
        (BigInt(followUpCheckpoint.expectedWorkspaceVersion) + 1n).toString());
      assert.equal(
        checkpointRequests.at(-1)?.nextWakeAt,
        followUpWakeAt,
      );
      assert.equal(
        checkpointRequests.at(-1)?.nextWakeReason,
        "device-sync.reconcile",
      );
      assert.equal(
        checkpointRequests.at(-1)?.nextDefaultProcessingWakeAt,
        projectedDefaultWakeAt,
      );
      assert.equal(
        checkpointRequests.at(-1)?.nextDefaultProcessingWakeReason,
        projectedDefaultWakeAt === null ? null : "assistant",
      );
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        defaultOwnedSystemMailboxWakeAt === TEST_NOW ? "2" : "1",
      );
      assert.deepEqual(
        (await readHostedSystemMailboxState(vaultRoot)).pending.map((item) => item.itemId),
        (defaultOwnedSystemMailboxWakeAt === null || defaultOwnedSystemMailboxWakeAt === TEST_NOW)
          ? [deviceItem.id]
          : [deviceItem.id, defaultOwnedItem.id],
      );
      const followUpCheckpointIndex = checkpointRequests.findIndex((request) =>
        request.nextWakeAt === followUpWakeAt
        && request.nextWakeReason === "device-sync.reconcile"
      );
      assert.ok(followUpCheckpointIndex >= 0);
      assert.equal(
        checkpointRequests.slice(followUpCheckpointIndex + 1).some((request) =>
          request.nextWakeAt === null && request.nextWakeReason === null
        ),
        false,
      );
      if (defaultOwnedSystemMailboxWakeAt === TEST_NOW) {
        const createWorkspaceFromCheckpoint = (
          request: HostedWorkspaceCheckpointRequest,
        ) => createWorkspaceState({
          nextDefaultProcessingWakeAt:
            request.nextDefaultProcessingWakeAt ?? null,
          nextDefaultProcessingWakeReason:
            request.nextDefaultProcessingWakeReason ?? null,
          nextWakeAt: request.nextWakeAt ?? null,
          nextWakeReason: request.nextWakeReason ?? null,
          redactedStatus: request.redactedStatus ?? null,
          snapshotRef: request.snapshotRef,
          systemMailboxProgressGeneration:
            request.systemMailboxProgressGeneration ?? null,
          version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
        });
        const runFollowUpPass = async (input: {
          attemptId: string;
          processingMode?: "system_mailbox";
          workspace: HostedWorkspaceState;
        }) => {
          const followUpCheckpointRequests: HostedWorkspaceCheckpointRequest[] = [];
          const restored = await createVaultSnapshotBundle({
            vaultRoot,
          });
          const workspace = {
            ...input.workspace,
            snapshotRef: restored.snapshotRef,
          };
          await runHostedWorkspaceRuntimeJobInProcess(
            createWorkspaceRuntimeJobInput({
              request: {
                attemptId: input.attemptId,
                processingMode: input.processingMode,
                workspace,
                workspaceVersion: workspace.version,
              },
              resolvedConfig: createDeviceSyncResolvedConfig(),
            }),
            {
              async createCheckpointSnapshot() {
                return {
                  snapshotRef: createSnapshotFixtureRef({
                    hash: "a".repeat(64),
                    size: 512,
                  }),
                };
              },
              async importItem() {
                throw new Error("Follow-up work was already imported.");
              },
              platform: createPlatform({
                artifactBytesByHash: new Map([[restored.hash, restored.bytes]]),
                assistantAskPort: {
                  async request(request) {
                    assert.equal(request.action, "prepare");
                    events.push(`ask.prepare:${request.requestId}`);
                    return {
                      action: "prepare",
                      status: "terminal",
                      terminalReason: "unavailable",
                    };
                  },
                },
                deviceSyncPort,
                mailboxPort: createMailboxPort({ events, items: [] }),
                workspacePort: createWorkspacePort({
                  checkpointRequests: followUpCheckpointRequests,
                  events,
                  workspace,
                }),
              }),
              async runAssistantPhase(phaseInput) {
                return await runHostedWorkspaceAssistantPhase({
                  ...phaseInput,
                  now: () => new Date().toISOString(),
                });
              },
              vaultRoot,
            },
          );
          const checkpoint = followUpCheckpointRequests.at(-1);
          assert.ok(checkpoint);
          return {
            checkpoint,
            workspace: createWorkspaceFromCheckpoint(checkpoint),
          };
        };

        const firstCheckpoint = checkpointRequests.at(-1);
        assert.ok(firstCheckpoint);

        assert.equal(
          events.filter((event) =>
            event === `ask.prepare:${defaultOwnedItem.dedupeKey}`
          ).length,
          1,
        );
        assert.deepEqual(
          (await readHostedSystemMailboxState(vaultRoot)).pending.map((item) => item.itemId),
          [deviceItem.id],
        );
        assert.equal(firstCheckpoint.nextWakeAt, followUpWakeAt);
        assert.equal(
          firstCheckpoint.nextWakeReason,
          "device-sync.reconcile",
        );
        assert.equal(
          firstCheckpoint.redactedStatus
            ?.hostedMailboxSystemHandledThroughSeq,
          "2",
        );

        const fetchSnapshotCallsBeforeDevicePass =
          baseDeviceSyncPort.fetchSnapshotCalls;
        vi.setSystemTime(new Date(followUpWakeAt));
        await runFollowUpPass({
          attemptId: "attempt_synthetic_saved_device_deadline_follow_up",
          processingMode: "system_mailbox",
          workspace: createWorkspaceFromCheckpoint(firstCheckpoint),
        });
        assert.ok(
          baseDeviceSyncPort.fetchSnapshotCalls
            > fetchSnapshotCallsBeforeDevicePass,
        );
      }
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  test("system mailbox mode keeps device-sync wake identity on dirty ack failure", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-workspace-entrypoint-"));
    const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
    const events: string[] = [];
    const logRequests: HostedRuntimeLogRequest[] = [];
    const deviceItem = createMailboxItem({
      dedupeKey: "device-sync.wake:dirty-ack-failure",
      id: "mailbox_item_system_mailbox_device_dirty_ack_failure",
      kind: "device-sync.wake",
      lane: "system",
      laneSeq: "1",
    });
    const baseDeviceSyncPort = createEmptyDeviceSyncPort();
    let dirtyAckCalls = 0;
    const deviceSyncPort: HostedRuntimeDeviceSyncPort = {
      ...baseDeviceSyncPort,
      async ackDirtyStateProcessed() {
        dirtyAckCalls += 1;
        throw new Error("synthetic dirty ack failure");
      },
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(TEST_NOW));
      mocks.prepareHostedCodexAssistantProcess.mockClear();
      mocks.cancelPendingWarmCodexPreinitialization.mockClear();
      await initializeVault({ createdAt: TEST_NOW, vaultRoot });
      await enqueueDeviceSyncSystemMailboxItemForTest({
        item: deviceItem,
        vaultRoot,
      });
      await updateHostedSystemMailboxState(vaultRoot, (state) => ({
        pending: state.pending.map((item) =>
          item.itemId === deviceItem.id
            ? {
                ...item,
                postCheckpointRecord: {
                  connectionId: "device_sync_connection_synthetic",
                  kind: "device-sync.dirty-processed" as const,
                  processedDirtyPayloadIds: ["dirty_payload_synthetic"],
                  processedRevision: "7",
                },
                status: "recording" as const,
              }
            : item
        ),
      }));
      const importState = createEmptyHostedMailboxImportState();
      importState.watermarks.system = "1";
      await writeMailboxImportStateFile(vaultRoot, importState);
      const restoredWorkspace = await createVaultSnapshotBundle({
        vaultRoot,
      });

      const result = await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: {
            attemptId: "attempt_synthetic_system_mailbox_device_dirty_ack_failure",
            processingMode: "system_mailbox",
            workspaceVersion: "0",
          },
          resolvedConfig: createDeviceSyncResolvedConfig(),
        }),
        {
          async createCheckpointSnapshot() {
            return {
              snapshotRef: createSnapshotFixtureRef({
                hash: "a".repeat(64),
                size: 512,
              }),
            };
          },
          async importItem() {
            throw new Error("Already-imported system mailbox work should not import a new row.");
          },
          platform: createPlatform({
            artifactBytesByHash: new Map([[restoredWorkspace.hash, restoredWorkspace.bytes]]),
            deviceSyncPort,
            logRequests,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: createWorkspaceState({
                snapshotRef: restoredWorkspace.snapshotRef,
                version: "0",
              }),
            }),
          }),
          async runAssistantPhase() {
            throw new Error("Dirty ack retry must not enter assistant phase.");
          },
          vaultRoot,
        },
      );

      assert.equal(dirtyAckCalls, 1);
      assert.equal(result.status, "scheduled");
      assert.equal(result.nextWakeReason, "device-sync.reconcile");
      assert.equal(checkpointRequests.at(-1)?.nextWakeReason, "device-sync.reconcile");
      const state = await readHostedSystemMailboxState(vaultRoot);
      assert.equal(state.pending.length, 1);
      assert.equal(state.pending[0]?.routeAction, "run-device-sync-wake");
      assert.equal(state.pending[0]?.status, "recording");
      assert.equal(state.pending[0]?.nextAttemptAt, result.nextWakeAt);
      assert.equal(
        checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
        "0",
      );
      const failureEntries = logRequests.flatMap((request) => request.entries);
      assert.equal(
        failureEntries.filter((entry) => entry.eventCode === "device-sync.job_failed").length,
        0,
      );
      const persistenceFailure = failureEntries.find(
        (entry) => entry.eventCode === "device-sync.dirty_ack_persistence_failed",
      );
      if (!persistenceFailure) {
        throw new Error("Expected a distinct dirty-ack persistence failure diagnostic.");
      }
      assert.equal(typeof persistenceFailure.at, "string");
      assert.equal(persistenceFailure.component, "device-sync");
      assert.equal(persistenceFailure.errorCode, "runtime_error");
      assert.equal(
        persistenceFailure.eventCode,
        "device-sync.dirty_ack_persistence_failed",
      );
      assert.equal(persistenceFailure.level, "warn");
      assert.equal(persistenceFailure.phase, "checkpoint");
      assert.deepEqual(persistenceFailure.redactedJson, {
        errorCode: "runtime_error",
        nextWakeAtPresent: true,
        safeErrorMessage: "Hosted execution runtime failed.",
      });
      assert.ok(!JSON.stringify(persistenceFailure).includes("synthetic dirty ack failure"));
      assert.ok(!JSON.stringify(persistenceFailure).includes("device_sync_connection_synthetic"));
      assert.ok(!JSON.stringify(persistenceFailure).includes("dirty_payload_synthetic"));
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  });

  });
