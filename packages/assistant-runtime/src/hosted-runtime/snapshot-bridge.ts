import { rm } from "node:fs/promises";
import { HOSTED_MEAL_MEDIA_RETRY_MS } from "./meal-media-maintenance.ts";
import path from "node:path";
import { resolveWorkspaceDurableRoot, resolveWorkspaceScratchRoot } from "./workspace-paths.ts";

import {
  HostedRuntimeCheckpointInterruptedByWakeError,
  type HostedWorkspaceRuntimeJobOptions,
} from "../hosted-runtime.ts";
import {
  pruneTerminalWriteOperationRecords,
  type PruneTerminalWriteOperationRecordsResult,
  withCanonicalWriteLock,
} from "@murphai/core";
import {
  AssistantGeneratedDeliveryResiduePruneError,
  pruneAssistantGeneratedDeliveryResidue,
  pruneAssistantRuntimeResidue,
  type AssistantGeneratedDeliveryResiduePruneErrorCode,
  type AssistantGeneratedDeliveryResiduePruneResult,
  type AssistantRuntimeResiduePruneResult,
} from "@murphai/assistant-engine/assistant-runtime-residue";
import {
  collectHostedWorkspaceSnapshotArchivePlan,
  createHostedWorkspaceSnapshotArchivePlanSizeDiagnostics,
  type HostedWorkspaceSnapshotArchiveEntry,
  type HostedWorkspaceSnapshotSizeDiagnostics,
} from "@murphai/runtime-state/node";
import {
  compactHostedUnresolvedAssistantInputIds,
} from "./pending-input-index.ts";
import {
  hasHostedProviderCleanupRecoveryCompleted,
} from "./provider-cleanup.ts";
import {
  buildHostedExecutionSafeErrorDetails,
  buildHostedExecutionSafeErrorDiagnostics,
  emitHostedExecutionStructuredLog,
  readHostedRuntimeSafeErrorText,
  redactHostedRuntimeDiagnosticText,
} from "@murphai/hosted-execution";
import {
  type HostedExecutionSnapshotRef,
} from "@murphai/hosted-execution/contracts";
import { isHostedWorkspaceSnapshotV2Ref } from "@murphai/hosted-execution/parsers";
import type {
  HostedRuntimeRedactedJson,
  HostedWorkspaceCheckpointRequest,
  HostedWorkspaceCheckpointResponse,
  HostedWorkspaceInvocationRequest,
} from "@murphai/hosted-execution/runtime-control";
import { HOSTED_OUTBOX_QUIESCENT_SNAPSHOT_STATUS_KEY } from "@murphai/hosted-execution/runtime-control";

import {
  HostedRuntimeBridgeCheckpointLeaseError,
  type HostedRuntimeBridgeCheckpointLease,
  type HostedRuntimeBridgeCheckpointLeaseStage,
} from "./checkpoint-bridge.ts";
import {
  createHostedWorkspaceBridgeMailboxImporter,
  type HostedWorkspaceMailboxPayloadDecoder,
} from "./snapshot-bridge-mailbox.ts";
import type {
  HostedAssistantRuntimeConfig,
} from "./models.ts";
import {
  normalizeHostedAssistantRuntimeConfig,
} from "./environment.ts";
import type {
  HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails,
} from "./platform.ts";
import {
  classifyHostedWorkspaceSnapshotFailure,
  readHostedBundleArchiveValidationErrorDetails,
} from "./snapshot-failure-classification.ts";
import {
  writeHostedRuntimeLogBestEffort,
} from "./runtime-logs.ts";
import {
  pruneHostedWorkspaceSnapshotRuntimeOwnedSymlinks,
} from "./snapshot-cleanup.ts";
import {
  publishHostedWorkspaceMediaReferencesForSnapshot,
  releaseHostedPhotoIntents,
  type PublishHostedWorkspaceMediaReferencesResult,
} from "./media-references.ts";
import type {
  HostedWorkspaceSnapshotCheckpointRequestBuilderInput,
} from "./workspace-runner.ts";
import {
  HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
  HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
  HOSTED_WORKSPACE_SNAPSHOT_WARN_BYTES,
  type HostedWorkspaceSnapshotV2Aad,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";
export type HostedRuntimeBridgeReadCurrentLease = () =>
  | HostedRuntimeBridgeCheckpointLease
  | null
  | Promise<HostedRuntimeBridgeCheckpointLease | null>;
type HostedWorkspaceSnapshotCheckpointRequest =
  HostedWorkspaceCheckpointRequest & {
    handledConversationFrontierSelected?: boolean;
    reason: "idle_shutdown";
  };

const HOSTED_WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_PATTERN = /^[a-f0-9]{64}$/u;

export type {
  HostedMailboxPayloadDecodeInput,
  HostedMailboxPayloadDecodeItemRef,
  HostedMailboxPayloadDecodeResult,
  HostedWorkspaceMailboxPayloadDecodeInput,
  HostedWorkspaceMailboxPayloadDecodeResult,
  HostedWorkspaceMailboxPayloadDecoder,
} from "./snapshot-bridge-mailbox.ts";

export interface HostedWorkspaceSnapshotArchiveBuilder {
  buildEncryptedSnapshot(input: {
    aad: HostedWorkspaceSnapshotV2Aad;
    archiveEntries: readonly HostedWorkspaceSnapshotArchiveEntry[];
    dataKey: string;
    durableRoot: string;
    ivBase64: string;
    maxEncryptedBytes: number;
    outputDir: string;
    signal?: AbortSignal | null;
  }): Promise<{
    compression: typeof HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION;
    encryptedByteSize: number;
    encryptedFilePath: string;
    encryptedMd5: string;
    encryptedObjectSha256: string;
    fileCount: number;
    plaintextArchiveSha256: string;
    temporaryDirectoryPath: string;
    totalPlainBytes: number;
  }>;
}

export interface HostedWorkspaceRuntimeBridgeOptionsInput {
  decodeMailboxPayload?: HostedWorkspaceMailboxPayloadDecoder;
  platform: HostedWorkspaceRuntimeJobOptions["platform"];
  readCurrentLease?: HostedRuntimeBridgeReadCurrentLease;
  request: HostedWorkspaceInvocationRequest;
  runtime: HostedAssistantRuntimeConfig;
  snapshotArchiveBuilder: HostedWorkspaceSnapshotArchiveBuilder;
  snapshotDiagnosticsHashSecret?: string | null;
  vaultRoot: string;
  waitForBackgroundAssistantWork(signal: AbortSignal | null): Promise<void>;
}

export function createHostedWorkspaceRuntimeBridgeJobOptions(
  input: HostedWorkspaceRuntimeBridgeOptionsInput,
): HostedWorkspaceRuntimeJobOptions {
  const vaultRoot = normalizeVaultRoot(input.vaultRoot);
  const readCurrentLease = input.readCurrentLease
    ?? (() => createHostedRuntimeBridgeLeaseFromWorkspaceRequest(input.request));
  const runtime = normalizeHostedAssistantRuntimeConfig(input.runtime, input.platform);
  const decodeMailboxPayload = input.decodeMailboxPayload;
  if (!decodeMailboxPayload) {
    throw new Error("Hosted mailbox payload decoder is required for this invocation.");
  }

  return {
    createCheckpointSnapshot: async (checkpointInput, context) => {
      await input.waitForBackgroundAssistantWork(context?.signal ?? null);
      return await createHostedWorkspaceBridgeCheckpointSnapshot({
        currentSnapshotRef: resolveHostedWorkspaceBridgeCurrentSnapshotRef(
          checkpointInput,
          input.request,
        ),
        platform: input.platform,
        readCurrentLease,
        request: {
          attemptId: input.request.attemptId,
          expectedWorkspaceVersion:
            checkpointInput.expectedWorkspaceVersion ?? input.request.workspaceVersion,
          ...(checkpointInput.handledConversationFrontierSelected === undefined
            ? {}
            : {
                handledConversationFrontierSelected:
                  checkpointInput.handledConversationFrontierSelected,
              }),
          ...(checkpointInput.handledConversationMailboxItemIds === undefined
            ? {}
            : {
                handledConversationMailboxItemIds:
                  [...checkpointInput.handledConversationMailboxItemIds],
              }),
          inboxMediaRetentionWakeAt: Object.hasOwn(checkpointInput, "inboxMediaRetentionWakeAt")
            ? checkpointInput.inboxMediaRetentionWakeAt ?? null
            : input.request.workspace?.inboxMediaRetentionWakeAt ?? null,
          leaseGeneration: input.request.leaseGeneration,
          ...(checkpointInput.systemMailboxProgressGeneration === undefined
            ? {}
            : {
                nextDefaultProcessingWakeAt:
                  checkpointInput.nextDefaultProcessingWakeAt ?? null,
                nextDefaultProcessingWakeReason:
                  checkpointInput.nextDefaultProcessingWakeReason ?? null,
                systemMailboxProgressGeneration:
                  checkpointInput.systemMailboxProgressGeneration,
              }),
          nextWakeAt: Object.hasOwn(checkpointInput, "nextWakeAt")
            ? checkpointInput.nextWakeAt ?? null
            : null,
          nextWakeReason: Object.hasOwn(checkpointInput, "nextWakeReason")
            ? checkpointInput.nextWakeReason ?? null
            : null,
          reason: checkpointInput.reason,
          redactedStatus: checkpointInput.redactedStatus ?? null,
          ...(checkpointInput.idleCheckpointTrigger
            ? { idleCheckpointTrigger: checkpointInput.idleCheckpointTrigger }
            : {}),
          ...(checkpointInput.runtimeWakePendingAtCheckpoint === undefined
            ? {}
            : {
                runtimeWakePendingAtCheckpoint:
                  checkpointInput.runtimeWakePendingAtCheckpoint,
              }),
          snapshotRef: null,
        },
        previousWorkspaceCheckpointedAt: input.request.workspace?.checkpointedAt ?? null,
        snapshotDiagnosticsHashSecret:
          normalizeHostedWorkspaceSnapshotDiagnosticsHashSecret(
            input.snapshotDiagnosticsHashSecret,
          ),
        snapshotArchiveBuilder: input.snapshotArchiveBuilder,
        signal: context?.signal ?? null,
        userId: input.request.userId,
        vaultRoot,
      });
    },
    importItem: createHostedWorkspaceBridgeMailboxImporter({
      decodeMailboxPayload,
      runtime,
      vaultRoot,
    }),
    platform: input.platform,
    vaultRoot,
  };
}

export function createHostedRuntimeBridgeLeaseFromWorkspaceRequest(
  request: HostedWorkspaceInvocationRequest,
): HostedRuntimeBridgeCheckpointLease {
  return {
    attemptId: request.attemptId,
    leaseGeneration: request.leaseGeneration,
    providerEgressToken: request.providerEgressToken ?? null,
    userId: request.userId,
    workspaceVersion: request.workspaceVersion,
  };
}

function resolveHostedWorkspaceBridgeCurrentSnapshotRef(
  checkpointInput: HostedWorkspaceSnapshotCheckpointRequestBuilderInput,
  request: HostedWorkspaceInvocationRequest,
): HostedExecutionSnapshotRef | null {
  if (Object.hasOwn(checkpointInput, "currentSnapshotRef")) {
    return checkpointInput.currentSnapshotRef ?? null;
  }
  return request.workspace?.snapshotRef ?? null;
}

async function createHostedWorkspaceBridgeCheckpointSnapshot(input: {
  currentSnapshotRef: HostedExecutionSnapshotRef | null;
  platform: HostedWorkspaceRuntimeJobOptions["platform"];
  previousWorkspaceCheckpointedAt: string | null;
  readCurrentLease: HostedRuntimeBridgeReadCurrentLease;
  request: HostedWorkspaceCheckpointRequest & {
    handledConversationFrontierSelected?: boolean;
  };
  snapshotArchiveBuilder: HostedWorkspaceSnapshotArchiveBuilder;
  snapshotDiagnosticsHashSecret?: string | null;
  signal: AbortSignal | null;
  userId: string;
  vaultRoot: string;
}): Promise<{
  checkpoint?: HostedWorkspaceCheckpointResponse;
  snapshotRef: HostedExecutionSnapshotRef;
}> {
  const request = requireHostedWorkspaceBridgeSnapshotCheckpointRequest(input.request);
  if (input.currentSnapshotRef !== null && !isHostedWorkspaceSnapshotV2Ref(input.currentSnapshotRef)) {
    throw new Error("Hosted workspace checkpoint requires a v2 snapshot reference.");
  }
  return await withCanonicalWriteLock(input.vaultRoot, async () => {
    return await createHostedWorkspaceV2Snapshot({
      ...input,
      request,
      snapshotDiagnosticsHashSecret: input.snapshotDiagnosticsHashSecret ?? null,
    });
  });
}

function requireHostedWorkspaceBridgeSnapshotCheckpointRequest(
  request: HostedWorkspaceCheckpointRequest,
): HostedWorkspaceSnapshotCheckpointRequest {
  const reason = request.reason;
  if (reason !== "idle_shutdown") {
    throw new Error("Hosted workspace snapshot construction is idle-shutdown only.");
  }

  return {
    ...request,
    reason,
  };
}

const HOSTED_WORKSPACE_V2_SNAPSHOT_MODE = "workspace_snapshot_v2";

interface HostedWorkspaceSnapshotTimingDetails
  extends HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails {
  snapshotLeaseReadBeforeSnapshotElapsedMs?: number;
  snapshotRuntimeSymlinkPruneElapsedMs?: number;
  snapshotTerminalWriteOperationPruneElapsedMs?: number;
  snapshotGeneratedDeliveryPruneElapsedMs?: number;
  snapshotPendingInputCompactionElapsedMs?: number;
  snapshotAssistantRuntimeResiduePruneElapsedMs?: number;
  snapshotMediaReferencesPublishElapsedMs?: number;
  snapshotArchivePlanElapsedMs?: number;
  snapshotLeaseReadBeforeUploadElapsedMs?: number;
  snapshotLeaseReadBeforeCheckpointElapsedMs?: number;
  snapshotTemporaryCleanupElapsedMs?: number;
  snapshotArchiveBuildElapsedMs?: number;
  snapshotDirectR2UploadElapsedMs?: number;
  snapshotSessionCompleteElapsedMs?: number;
  snapshotSessionStartElapsedMs?: number;
}

type HostedWorkspaceSnapshotStage =
  "plan" | "session" | "archive" | "upload" | "checkpoint";

interface HostedWorkspaceBridgeV2SnapshotInput {
  currentSnapshotRef: HostedExecutionSnapshotRef | null;
  platform: HostedWorkspaceRuntimeJobOptions["platform"];
  previousWorkspaceCheckpointedAt: string | null;
  readCurrentLease: HostedRuntimeBridgeReadCurrentLease;
  request: HostedWorkspaceSnapshotCheckpointRequest;
  snapshotArchiveBuilder: HostedWorkspaceSnapshotArchiveBuilder;
  snapshotDiagnosticsHashSecret: string | null;
  signal: AbortSignal | null;
  userId: string;
  vaultRoot: string;
}

async function createHostedWorkspaceV2Snapshot(
  input: HostedWorkspaceBridgeV2SnapshotInput,
): Promise<{
  checkpoint?: HostedWorkspaceCheckpointResponse;
  localWorkspaceCleanForWarmReuse: boolean;
  snapshotRef: HostedWorkspaceSnapshotV2Ref;
}> {
  let startedAt = Date.now();
  let leaseCheckCount = 0;
  let snapshotStage: HostedWorkspaceSnapshotStage = "plan";
  const workspaceSnapshotPort = input.platform.workspaceSnapshotPort;

  let snapshotRef: HostedWorkspaceSnapshotV2Ref;
  let checkpoint: HostedWorkspaceCheckpointResponse | undefined;
  let encryptedByteSize = 0;
  let workspaceSnapshotFileCount = 0;
  let workspaceSnapshotPlainBytes = 0;
  let workspaceSnapshotSizeDiagnostics: HostedWorkspaceSnapshotSizeDiagnostics | null = null;
  let encryptedTemporaryDirectoryPath: string | null = null;
  let snapshotSession: Awaited<ReturnType<NonNullable<HostedWorkspaceRuntimeJobOptions["platform"]["workspaceSnapshotPort"]>["startSnapshotSession"]>> | null = null;
  let checkpointAttempted = false;
  let localWorkspaceCleanForWarmReuse = false;
  let prunedRuntimeSymlinkCount = 0;
  let terminalWriteOperationPruneResult: PruneTerminalWriteOperationRecordsResult | null = null;
  let assistantGeneratedDeliveryPruneResult:
    | AssistantGeneratedDeliveryResiduePruneResult
    | null = null;
  let assistantRuntimeResiduePruneResult: AssistantRuntimeResiduePruneResult | null = null;
  let assistantRuntimeGeneratedDeliveryPruneFailed = false;
  let assistantRuntimeGeneratedDeliveryPruneErrorCode:
    | AssistantGeneratedDeliveryResiduePruneErrorCode
    | "unknown"
    | null = null;
  let snapshotFailureObserved = false;
  const snapshotTimings: HostedWorkspaceSnapshotTimingDetails = {};
  try {
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    startedAt = Date.now();
    snapshotStage = "session";
    if (!workspaceSnapshotPort) {
      throw new Error("Hosted workspace snapshot port is required for v2 checkpoints.");
    }

    leaseCheckCount += 1;
    assertHostedWorkspaceBridgeCheckpointLease({
      lease: await runHostedWorkspaceSnapshotMeasuredStep({
        key: "snapshotLeaseReadBeforeSnapshotElapsedMs",
        run: async () => await input.readCurrentLease(),
        timings: snapshotTimings,
      }),
      request: input.request,
      stage: "before_snapshot",
      userId: input.userId,
    });
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    const durableRoot = resolveWorkspaceDurableRoot(input.vaultRoot);
    const operatorHomeRoot = resolveWorkspaceOperatorHomeRoot(input.vaultRoot);
    snapshotSession = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotSessionStartElapsedMs",
      run: async () => await workspaceSnapshotPort.startSnapshotSession({
        expectedWorkspaceVersion: input.request.expectedWorkspaceVersion,
        ...(input.currentSnapshotRef === null || isHostedWorkspaceSnapshotV2Ref(input.currentSnapshotRef)
          ? { replacedSnapshotRef: input.currentSnapshotRef }
          : {}),
        inboxMediaRetentionWakeAt: input.request.inboxMediaRetentionWakeAt,
        nextWakeAt: input.request.nextWakeAt,
        nextWakeReason: input.request.nextWakeReason,
        reason: input.request.reason,
        signal: input.signal,
      }),
      timings: snapshotTimings,
    });
    const activeSnapshotSession = snapshotSession;
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    snapshotStage = "archive";
    ({ prunedRuntimeSymlinkCount } = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotRuntimeSymlinkPruneElapsedMs",
      run: async () => await pruneHostedWorkspaceSnapshotRuntimeOwnedSymlinks({
        durableRoot,
        operatorHomeRoot,
        signal: input.signal,
      }),
      timings: snapshotTimings,
    }));
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    if (prunedRuntimeSymlinkCount > 0) {
      emitHostedExecutionStructuredLog({
        component: "runner",
        details: {
          prunedRuntimeSymlinkCount,
          snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
        },
        level: "warn",
        message: "Hosted workspace snapshot pruned runtime-owned symlinks.",
        phase: "checkpoint",
        userId: input.userId,
      });
    }
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    try {
      terminalWriteOperationPruneResult = await runHostedWorkspaceSnapshotMeasuredStep({
        key: "snapshotTerminalWriteOperationPruneElapsedMs",
        run: async () => await pruneTerminalWriteOperationRecords({
          checkpointedAfter: input.previousWorkspaceCheckpointedAt,
          signal: input.signal,
          vaultRoot: input.vaultRoot,
        }),
        timings: snapshotTimings,
      });
      if (hasTerminalWriteOperationPrunedFiles(terminalWriteOperationPruneResult)) {
        emitHostedExecutionStructuredLog({
          component: "runner",
          details: {
            ...createTerminalWriteOperationPruneLogDetails(
              terminalWriteOperationPruneResult,
            ),
            snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
          },
          level: "info",
          message: "Hosted workspace snapshot pruned terminal write-operation records.",
          phase: "checkpoint",
          userId: input.userId,
        });
      }
    } catch (cleanupError) {
      assertHostedWorkspaceSnapshotConstructionLive(input.signal);
      emitHostedExecutionStructuredLog({
        component: "runner",
        details: {
          snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
          terminalWriteOperationPruneFailed: true,
        },
        error: cleanupError,
        level: "warn",
        message: "Hosted workspace terminal write-operation cleanup failed.",
        phase: "checkpoint",
        userId: input.userId,
      });
    }
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    try {
      assistantGeneratedDeliveryPruneResult =
        await runHostedWorkspaceSnapshotMeasuredStep({
          key: "snapshotGeneratedDeliveryPruneElapsedMs",
          run: async () => await pruneAssistantGeneratedDeliveryResidue({
            signal: input.signal,
            vault: input.vaultRoot,
          }),
          timings: snapshotTimings,
        });
      if (
        assistantGeneratedDeliveryPruneResult.generatedDeliveryFilesPruned >
          0 ||
        assistantGeneratedDeliveryPruneResult
          .generatedDeliveryActiveFilesMissing > 0 ||
        assistantGeneratedDeliveryPruneResult
          .generatedDeliveryNestedEntriesRetained > 0 ||
        assistantGeneratedDeliveryPruneResult
          .generatedDeliveryCleanupSkippedUntrustedOutbox
      ) {
        const generatedDeliveryCleanupSkipped =
          assistantGeneratedDeliveryPruneResult
            .generatedDeliveryCleanupSkippedUntrustedOutbox;
        const generatedDeliveryActiveFilesMissing =
          assistantGeneratedDeliveryPruneResult
            .generatedDeliveryActiveFilesMissing > 0;
        const generatedDeliveryNestedEntriesRetained =
          assistantGeneratedDeliveryPruneResult
            .generatedDeliveryNestedEntriesRetained > 0;
        emitHostedExecutionStructuredLog({
          component: "runner",
          details: {
            ...createAssistantGeneratedDeliveryResiduePruneLogDetails(
              assistantGeneratedDeliveryPruneResult,
            ),
            snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
          },
          level:
            generatedDeliveryCleanupSkipped ||
            generatedDeliveryActiveFilesMissing
              ? "warn"
              : "info",
          message: generatedDeliveryCleanupSkipped
            ? "Hosted workspace generated-delivery cleanup retained files because outbox inventory was untrusted."
            : generatedDeliveryActiveFilesMissing
              ? "Hosted workspace generated-delivery cleanup found active references without staging files."
              : generatedDeliveryNestedEntriesRetained
                ? "Hosted workspace generated-delivery cleanup retained legacy nested entries."
                : "Hosted workspace snapshot pruned assistant generated-delivery residue.",
          phase: "checkpoint",
          userId: input.userId,
        });
      }
    } catch (cleanupError) {
      assertHostedWorkspaceSnapshotConstructionLive(input.signal);
      assistantRuntimeGeneratedDeliveryPruneFailed = true;
      assistantRuntimeGeneratedDeliveryPruneErrorCode =
        cleanupError instanceof AssistantGeneratedDeliveryResiduePruneError
          ? cleanupError.code
          : "unknown";
      emitHostedExecutionStructuredLog({
        component: "runner",
        details: {
          assistantRuntimeGeneratedDeliveryPruneFailed: true,
          assistantRuntimeGeneratedDeliveryPruneErrorCode,
          snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
        },
        error: cleanupError,
        level: "warn",
        message: "Hosted workspace assistant generated-delivery cleanup failed.",
        phase: "checkpoint",
        userId: input.userId,
      });
    }
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    try {
      const pendingInputIds = await runHostedWorkspaceSnapshotMeasuredStep({
        key: "snapshotPendingInputCompactionElapsedMs",
        run: async () => await compactHostedUnresolvedAssistantInputIds({
          signal: input.signal,
          vaultRoot: input.vaultRoot,
        }),
        timings: snapshotTimings,
      });
      assertHostedWorkspaceSnapshotConstructionLive(input.signal);
      assistantRuntimeResiduePruneResult = await runHostedWorkspaceSnapshotMeasuredStep({
        key: "snapshotAssistantRuntimeResiduePruneElapsedMs",
        run: async () => await pruneAssistantRuntimeResidue({
          now: new Date(),
          pendingInputIds,
          protectPendingProviderCleanupEvidence:
            !(await hasHostedProviderCleanupRecoveryCompleted(input.vaultRoot)),
          signal: input.signal,
          vault: input.vaultRoot,
        }),
        timings: snapshotTimings,
      });
      if (
        hasAssistantRuntimeResiduePrunedFiles(
          assistantRuntimeResiduePruneResult,
        )
      ) {
        emitHostedExecutionStructuredLog({
          component: "runner",
          details: {
            ...createAssistantRuntimeResiduePruneLogDetails(
              assistantRuntimeResiduePruneResult,
            ),
            snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
          },
          level: "info",
          message: "Hosted workspace snapshot pruned assistant runtime residue.",
          phase: "checkpoint",
          userId: input.userId,
        });
      }
    } catch (cleanupError) {
      assertHostedWorkspaceSnapshotConstructionLive(input.signal);
      emitHostedExecutionStructuredLog({
        component: "runner",
        details: {
          assistantRuntimeResiduePruneFailed: true,
          snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
        },
        error: cleanupError,
        level: "warn",
        message: "Hosted workspace assistant runtime residue cleanup failed.",
        phase: "checkpoint",
        userId: input.userId,
      });
    }
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    const mediaReferences = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotMediaReferencesPublishElapsedMs",
      run: async () => await publishHostedWorkspaceMediaReferencesForLoggedSnapshot({
        platform: input.platform,
        signal: input.signal,
        userId: input.userId,
        vaultRoot: input.vaultRoot,
      }),
      timings: snapshotTimings,
    });
    const archivePlan = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotArchivePlanElapsedMs",
      run: async () => {
        assertHostedWorkspaceSnapshotConstructionLive(input.signal);
        const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
          codexHomeSnapshotHashSecret: input.snapshotDiagnosticsHashSecret,
          durableRoot,
          excludedVaultPaths: mediaReferences.excludedVaultPaths,
          operatorHomeRoot,
          signal: input.signal,
          vaultRoot: input.vaultRoot,
        });
        assertHostedWorkspaceSnapshotConstructionLive(input.signal);
        // A replacement must retain the canonical vault, even if a future
        // inventory regression returns a structurally valid operator-only plan.
        // A first bootstrap has no prior snapshot to destroy.
        if (input.currentSnapshotRef !== null && !archivePlan.entries.some((entry) =>
          entry.root === "vault" && entry.relativePath === "vault.json"
          && entry.kind === "file" && (entry.size ?? 0) > 0
        )) {
          throw Object.assign(new Error("Hosted workspace replacement snapshot is missing canonical vault metadata."), {
            code: "workspace_snapshot_vault_missing",
          });
        }
        workspaceSnapshotSizeDiagnostics =
          createHostedWorkspaceSnapshotArchivePlanSizeDiagnostics({
            archivePlan,
            hashSecret: input.snapshotDiagnosticsHashSecret,
          });
        if (archivePlan.totalPlainBytes >= HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES) {
          throw new RangeError("Hosted workspace snapshot exceeds the total plain size limit.");
        }
        return archivePlan;
      },
      timings: snapshotTimings,
    });
    const encrypted = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotArchiveBuildElapsedMs",
      run: async () => await input.snapshotArchiveBuilder.buildEncryptedSnapshot({
        aad: activeSnapshotSession.encryption.aad,
        archiveEntries: archivePlan.entries,
        dataKey: activeSnapshotSession.encryption.dataKeyBase64,
        durableRoot,
        ivBase64: activeSnapshotSession.encryption.ivBase64,
        maxEncryptedBytes: Math.min(
          activeSnapshotSession.limits.maxSinglePartEncryptedBytes,
          HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
        ),
        outputDir: resolveWorkspaceScratchRoot(input.vaultRoot),
        signal: input.signal,
      }),
      timings: snapshotTimings,
    });
    encryptedTemporaryDirectoryPath = encrypted.temporaryDirectoryPath;
    encryptedByteSize = encrypted.encryptedByteSize;
    workspaceSnapshotFileCount = encrypted.fileCount;
    workspaceSnapshotPlainBytes = encrypted.totalPlainBytes;
    emitHostedWorkspaceSnapshotArchiveSizeLog({
      encrypted,
      maxSinglePartEncryptedBytes: activeSnapshotSession.limits.maxSinglePartEncryptedBytes,
      sizeDiagnostics: workspaceSnapshotSizeDiagnostics,
      userId: input.userId,
      warnEncryptedBytes: Math.min(
        activeSnapshotSession.limits.warnEncryptedBytes,
        HOSTED_WORKSPACE_SNAPSHOT_WARN_BYTES,
      ),
    });

    snapshotStage = "upload";
    leaseCheckCount += 1;
    assertHostedWorkspaceBridgeCheckpointLease({
      lease: await runHostedWorkspaceSnapshotMeasuredStep({
        key: "snapshotLeaseReadBeforeUploadElapsedMs",
        run: async () => await input.readCurrentLease(),
        timings: snapshotTimings,
      }),
      request: input.request,
      stage: "before_direct_r2_put",
      userId: input.userId,
    });
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    const directUploadTimings = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotDirectR2UploadElapsedMs",
      run: async () =>
        await workspaceSnapshotPort.putSnapshotObjectDirect({
          encryptedMd5: encrypted.encryptedMd5,
          encryptedByteSize: encrypted.encryptedByteSize,
          encryptedObjectSha256: encrypted.encryptedObjectSha256,
          objectKey: activeSnapshotSession.objectKey,
          signal: input.signal,
          sourceFilePath: encrypted.encryptedFilePath,
          snapshotId: activeSnapshotSession.snapshotId,
        }),
      timings: snapshotTimings,
    });
    recordHostedWorkspaceSnapshotDirectUploadTimings(
      snapshotTimings,
      directUploadTimings,
    );
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);

    snapshotStage = "checkpoint";
    leaseCheckCount += 1;
    assertHostedWorkspaceBridgeCheckpointLease({
      lease: await runHostedWorkspaceSnapshotMeasuredStep({
        key: "snapshotLeaseReadBeforeCheckpointElapsedMs",
        run: async () => await input.readCurrentLease(),
        timings: snapshotTimings,
      }),
      request: input.request,
      stage: "before_web_checkpoint",
      userId: input.userId,
    });
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    snapshotRef = {
      archive: {
        compression: encrypted.compression,
        encryptedByteSize: encrypted.encryptedByteSize,
        encryptedObjectSha256: encrypted.encryptedObjectSha256,
        fileCount: encrypted.fileCount,
        format: "tar",
        plaintextArchiveSha256: encrypted.plaintextArchiveSha256,
        totalPlainBytes: encrypted.totalPlainBytes,
      },
      createdAt: new Date().toISOString(),
      encryption: {
        aad: activeSnapshotSession.encryption.aad,
        ivBase64: activeSnapshotSession.encryption.ivBase64,
        rootKeyId: activeSnapshotSession.encryption.rootKeyId,
        scheme: activeSnapshotSession.encryption.scheme,
        wrappedDataKey: activeSnapshotSession.encryption.wrappedDataKey,
      },
      objectKey: activeSnapshotSession.objectKey,
      schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
      snapshotId: activeSnapshotSession.snapshotId,
      upload: HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
      userId: input.userId,
    };
    checkpointAttempted = true;
    const checkpointRequest = withPhotoMaintenanceWake(input.request, mediaReferences);
    delete checkpointRequest.handledConversationFrontierSelected;
    const completed = await runHostedWorkspaceSnapshotMeasuredStep({
      key: "snapshotSessionCompleteElapsedMs",
      run: async () => await workspaceSnapshotPort.completeSnapshotSession({
        checkpointRequest: {
          ...checkpointRequest,
          ...(assistantGeneratedDeliveryPruneResult?.clinicalReplies?.length
            ? { clinicalReplies: assistantGeneratedDeliveryPruneResult.clinicalReplies } : {}),
          redactedStatus: {
            ...checkpointRequest.redactedStatus,
            // Never carry a prior snapshot's witness forward. Failed or
            // incomplete cleanup cannot certify an empty canonical outbox.
            [HOSTED_OUTBOX_QUIESCENT_SNAPSHOT_STATUS_KEY]:
              assistantGeneratedDeliveryPruneResult?.outboxQuiescent === true ? snapshotRef.snapshotId : null,
          },
          snapshotRef,
        },
        ref: snapshotRef,
      }),
      timings: snapshotTimings,
    });
    snapshotRef = completed.snapshotRef;
    checkpoint = completed.checkpoint;
    releaseHostedPhotoIntents(input.vaultRoot, [...mediaReferences.pendingPhotoMediaIds, ...mediaReferences.retirementPendingMediaIds], checkpoint.checkpointed);
    localWorkspaceCleanForWarmReuse = true;
    encryptedTemporaryDirectoryPath = await handOffCommittedHostedWorkspaceSnapshotArchive({
      checkpointed: checkpoint.checkpointed,
      dataKey: activeSnapshotSession.encryption.dataKeyBase64,
      encrypted,
      port: workspaceSnapshotPort,
      ref: snapshotRef,
    });
  } catch (error) {
    snapshotFailureObserved = true;
    const activeInterruptionError = input.signal?.aborted === true
      ? input.signal.reason instanceof Error
        ? input.signal.reason
        : new Error("Hosted workspace snapshot construction was interrupted.")
      : null;
    const interruptedBeforeCommit = activeInterruptionError !== null && !checkpointAttempted;
    let controlInterruptionError = interruptedBeforeCommit
      ? activeInterruptionError
      : activeInterruptionError instanceof HostedRuntimeCheckpointInterruptedByWakeError
        ? activeInterruptionError
        : null;
    const interruptionCausedFailure = interruptedBeforeCommit
      && error === input.signal?.reason;
    const reportedError = interruptionCausedFailure
      ? activeInterruptionError
      : classifyHostedWorkspaceSnapshotFailure(error);
    // Preserve pre-logger plan error identity while using classified diagnostics.
    const propagatedError = snapshotStage === "plan" && !interruptionCausedFailure
      ? error
      : reportedError;
    // Preserve the abort reason for control flow, but classify only the exact
    // caught runtime-wake abort as expected preemption. A real failure that
    // merely races with a wake remains actionable.
    const expectedRuntimeWakePreemption = interruptionCausedFailure
      && activeInterruptionError instanceof HostedRuntimeCheckpointInterruptedByWakeError;
    const abortedSnapshotSession = snapshotSession;
    if (workspaceSnapshotPort && abortedSnapshotSession && !checkpointAttempted) {
      const abortSnapshotSession = async () => {
        try {
          await workspaceSnapshotPort.abortSnapshotSession({
            objectKey: abortedSnapshotSession.objectKey,
            snapshotId: abortedSnapshotSession.snapshotId,
          });
        } catch (abortError) {
          emitHostedExecutionStructuredLog({
            component: "runner",
            details: {
              snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
            },
            error: abortError,
            level: "warn",
            message: "Hosted workspace snapshot session abort failed.",
            phase: "checkpoint",
            userId: input.userId,
          });
        }
      };
      if (interruptedBeforeCommit) {
        // Server-side current-session replacement and orphan alarms are the
        // durability fallback. Foreground work must not wait on this DELETE.
        void abortSnapshotSession();
      } else {
        controlInterruptionError =
          await awaitHostedWorkspaceSnapshotSideEffectOrRuntimeWake({
            operation: abortSnapshotSession(),
            signal: input.signal,
          }) ?? controlInterruptionError;
      }
    }
    const snapshotFailureLog = writeHostedCheckpointSnapshotNonSuccessLog({
      details: {
        encryptedByteSize,
        leaseCheckCount,
        ...(prunedRuntimeSymlinkCount > 0
          ? {
              prunedRuntimeSymlinkCount,
              runtimeSymlinkPruneScope: "operator-home",
            }
          : {}),
        ...createTerminalWriteOperationPruneLogDetails(
          terminalWriteOperationPruneResult,
        ),
        ...createAssistantRuntimeResiduePruneLogDetails(
          assistantRuntimeResiduePruneResult,
        ),
        ...snapshotTimings,
        ...(workspaceSnapshotFileCount > 0
          ? { workspaceSnapshotFileCount }
          : {}),
        ...(workspaceSnapshotPlainBytes > 0
          ? { workspaceSnapshotPlainBytes }
          : {}),
        ...createHostedWorkspaceSnapshotSizeDiagnosticLogDetails(
          workspaceSnapshotSizeDiagnostics,
        ),
        ...(interruptedBeforeCommit
          ? { snapshotInterruptedBeforeCommit: true }
          : {}),
        ...(expectedRuntimeWakePreemption
          ? {
              errorCode: "runtime_wake_during_checkpoint",
              snapshotOutcomeKind: "expected_preemption",
              snapshotPreemptionKind: "runtime_wake",
            }
          : {}),
        snapshotElapsedMs: Date.now() - startedAt,
        snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
        snapshotStage,
      },
      ...(!expectedRuntimeWakePreemption ? { error: reportedError } : {}),
      eventCode: expectedRuntimeWakePreemption
        ? "checkpoint.snapshot_preempted"
        : "checkpoint.snapshot_failed",
      level: expectedRuntimeWakePreemption
        ? "info"
        : interruptedBeforeCommit
          ? "warn"
          : "error",
      platform: input.platform,
      request: input.request,
    });
    if (controlInterruptionError) {
      // Failure telemetry remains best effort whenever an interruption owns
      // runtime control. Foreground work must not wait on this remote write.
      void snapshotFailureLog;
    } else {
      controlInterruptionError =
        await awaitHostedWorkspaceSnapshotSideEffectOrRuntimeWake({
          operation: snapshotFailureLog,
          signal: input.signal,
        });
    }
    controlInterruptionError ??=
      readHostedWorkspaceSnapshotRuntimeWake(input.signal);
    throw controlInterruptionError ?? propagatedError;
  } finally {
    if (encryptedTemporaryDirectoryPath) {
      const temporaryDirectoryPath = encryptedTemporaryDirectoryPath;
      try {
        await runHostedWorkspaceSnapshotMeasuredStep({
          key: "snapshotTemporaryCleanupElapsedMs",
          run: async () => await rm(temporaryDirectoryPath, {
            force: true,
            recursive: true,
          }),
          timings: snapshotTimings,
        });
      } catch (cleanupError) {
        emitHostedExecutionStructuredLog({
          component: "runner",
          details: {
            snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
          },
          error: cleanupError,
          level: "warn",
          message: "Hosted workspace snapshot temporary directory cleanup failed.",
          phase: "checkpoint",
          userId: input.userId,
        });
      }
    }
    if (snapshotFailureObserved) {
      const lateRuntimeWake = readHostedWorkspaceSnapshotRuntimeWake(input.signal);
      if (lateRuntimeWake) {
        throw lateRuntimeWake;
      }
    }
  }

  await writeHostedCheckpointSnapshotFinishedLog({
    assistantGeneratedDeliveryPruneResult,
    assistantRuntimeGeneratedDeliveryPruneErrorCode,
    assistantRuntimeGeneratedDeliveryPruneFailed,
    assistantRuntimeResiduePruneResult,
    encryptedByteSize,
    fileCount: workspaceSnapshotFileCount,
    leaseCheckCount,
    plainByteSize: workspaceSnapshotPlainBytes,
    platform: input.platform,
    prunedRuntimeSymlinkCount,
    terminalWriteOperationPruneResult,
    request: input.request,
    snapshotElapsedMs: Date.now() - startedAt,
    snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
    sizeDiagnostics: workspaceSnapshotSizeDiagnostics,
    timingDetails: snapshotTimings,
    webCheckpointAccepted: checkpoint?.checkpointed === true,
  });

  return {
    ...(checkpoint ? { checkpoint } : {}),
    localWorkspaceCleanForWarmReuse,
    snapshotRef,
  };
}

function assertHostedWorkspaceSnapshotConstructionLive(
  signal: AbortSignal | null | undefined,
): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("Hosted workspace snapshot construction was interrupted.");
}

function readHostedWorkspaceSnapshotRuntimeWake(
  signal: AbortSignal | null | undefined,
): HostedRuntimeCheckpointInterruptedByWakeError | null {
  return signal?.aborted === true
      && signal.reason instanceof HostedRuntimeCheckpointInterruptedByWakeError
    ? signal.reason
    : null;
}

async function awaitHostedWorkspaceSnapshotSideEffectOrRuntimeWake(input: {
  operation: Promise<void>;
  signal: AbortSignal | null;
}): Promise<HostedRuntimeCheckpointInterruptedByWakeError | null> {
  const activeRuntimeWake = readHostedWorkspaceSnapshotRuntimeWake(input.signal);
  if (activeRuntimeWake) {
    return activeRuntimeWake;
  }
  if (!input.signal) {
    await input.operation;
    return null;
  }

  const signal = input.signal;
  let removeAbortListener = () => {};
  const runtimeWake = new Promise<HostedRuntimeCheckpointInterruptedByWakeError>(
    (resolve) => {
      const handleAbort = () => {
        const interruption = readHostedWorkspaceSnapshotRuntimeWake(signal);
        if (interruption) {
          resolve(interruption);
        }
      };
      signal.addEventListener("abort", handleAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", handleAbort);
      handleAbort();
    },
  );

  try {
    return await Promise.race([
      input.operation.then(() => null),
      runtimeWake,
    ]);
  } finally {
    removeAbortListener();
  }
}

async function runHostedWorkspaceSnapshotMeasuredStep<T>(input: {
  key: keyof HostedWorkspaceSnapshotTimingDetails;
  run: () => Promise<T>;
  timings: HostedWorkspaceSnapshotTimingDetails;
}): Promise<T> {
  const stepStartedAt = Date.now();
  try {
    return await input.run();
  } finally {
    recordHostedWorkspaceSnapshotStepTiming(input.timings, input.key, stepStartedAt);
  }
}

function recordHostedWorkspaceSnapshotStepTiming(
  timings: HostedWorkspaceSnapshotTimingDetails,
  key: keyof HostedWorkspaceSnapshotTimingDetails,
  stepStartedAt: number,
): void {
  const elapsedMs = Date.now() - stepStartedAt;
  timings[key] = Number.isSafeInteger(elapsedMs) && elapsedMs >= 0
    ? elapsedMs
    : 0;
}

function recordHostedWorkspaceSnapshotDirectUploadTimings(
  timings: HostedWorkspaceSnapshotTimingDetails,
  directUploadTimings: HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails | void,
): void {
  if (!directUploadTimings) {
    return;
  }

  recordHostedWorkspaceSnapshotOptionalTiming(
    timings,
    "snapshotDirectR2PresignElapsedMs",
    directUploadTimings.snapshotDirectR2PresignElapsedMs,
  );
  recordHostedWorkspaceSnapshotOptionalTiming(
    timings,
    "snapshotDirectR2PutElapsedMs",
    directUploadTimings.snapshotDirectR2PutElapsedMs,
  );
}

function recordHostedWorkspaceSnapshotOptionalTiming(
  timings: HostedWorkspaceSnapshotTimingDetails,
  key: keyof HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails,
  elapsedMs: number | undefined,
): void {
  if (elapsedMs === undefined) {
    return;
  }

  timings[key] = Number.isSafeInteger(elapsedMs) && elapsedMs >= 0
    ? elapsedMs
    : 0;
}

function createHostedCheckpointSnapshotRequestLogDetails(
  request: HostedWorkspaceSnapshotCheckpointRequest,
): HostedRuntimeRedactedJson {
  const nowMs = Date.now();
  const wake = describeHostedCheckpointWake(request.nextWakeAt, nowMs);
  const defaultWake = describeHostedCheckpointWake(request.nextDefaultProcessingWakeAt, nowMs);
  return {
    checkpointReason: request.reason,
    handledConversationFrontierSelected:
      request.handledConversationFrontierSelected ?? false,
    handledConversationMailboxItemCount:
      request.handledConversationMailboxItemIds?.length ?? 0,
    ...(request.idleCheckpointTrigger
      ? { idleCheckpointTrigger: request.idleCheckpointTrigger }
      : {}),
    nextWakeAtPresent: request.nextWakeAt != null,
    nextWakeReasonPresent: request.nextWakeReason != null,
    nextWakeState: wake.state,
    nextWakeOffsetMs: wake.offsetMs,
    nextDefaultProcessingWakeState: defaultWake.state,
    nextDefaultProcessingWakeOffsetMs: defaultWake.offsetMs,
    nextDefaultProcessingWakeReasonPresent: request.nextDefaultProcessingWakeReason != null,
    systemMailboxProgressGenerationPresent: request.systemMailboxProgressGeneration != null,
    redactedStatusPresent: request.redactedStatus !== null,
    ...(request.runtimeWakePendingAtCheckpoint === undefined
      ? {}
      : {
          runtimeWakePendingAtCheckpoint:
            request.runtimeWakePendingAtCheckpoint,
        }),
  };
}

function describeHostedCheckpointWake(
  wakeAt: string | null | undefined,
  nowMs: number,
): {
  state: "omitted" | "none" | "invalid" | "due" | "future";
  offsetMs: number | null;
} {
  if (wakeAt === undefined) return { state: "omitted", offsetMs: null };
  if (wakeAt === null) return { state: "none", offsetMs: null };
  const wakeMs = Date.parse(wakeAt);
  if (!Number.isFinite(wakeMs)) return { state: "invalid", offsetMs: null };
  return {
    state: wakeMs <= nowMs ? "due" : "future",
    offsetMs: wakeMs - nowMs,
  };
}

async function writeHostedCheckpointSnapshotNonSuccessLog(input: {
  details?: HostedRuntimeRedactedJson;
  error?: unknown;
  eventCode: "checkpoint.snapshot_failed" | "checkpoint.snapshot_preempted";
  level: "error" | "info" | "warn";
  platform: HostedWorkspaceRuntimeJobOptions["platform"];
  request: HostedWorkspaceSnapshotCheckpointRequest;
}): Promise<void> {
  const eventCode = input.eventCode;

  const redactedJson: HostedRuntimeRedactedJson = {
    ...createHostedCheckpointSnapshotRequestLogDetails(input.request),
    ...(input.details ?? {}),
  };
  appendHostedCheckpointSnapshotFailureDiagnostics(redactedJson, input.error);
  const errorCode = typeof redactedJson.errorCode === "string"
    ? redactedJson.errorCode
    : null;

  await writeHostedRuntimeLogBestEffort({
    entry: {
      attemptId: input.request.attemptId,
      component: "workspace",
      ...(errorCode ? { errorCode } : {}),
      eventCode,
      leaseGeneration: input.request.leaseGeneration,
      level: input.level,
      phase: "checkpoint",
      redactedJson,
      workspaceVersion: input.request.expectedWorkspaceVersion,
    },
    platform: input.platform,
  });
}

function appendHostedCheckpointSnapshotFailureDiagnostics(
  redactedJson: HostedRuntimeRedactedJson,
  error: unknown,
): void {
  if (error === undefined) {
    return;
  }

  const diagnostics = buildHostedExecutionSafeErrorDiagnostics(error);
  const snapshotFailure = readHostedWorkspaceSnapshotFailure(error);
  if (snapshotFailure) {
    redactedJson[`${snapshotFailure.prefix}FailurePhase`] = snapshotFailure.phase;
    if (snapshotFailure.timeoutMs !== undefined) {
      redactedJson[`${snapshotFailure.prefix}TimeoutMs`] = snapshotFailure.timeoutMs;
    }
  }
  let safeDiagnosticDetail: string | null = null;
  if (diagnostics) {
    if (typeof diagnostics.errorCode === "string") {
      redactedJson.errorCode = diagnostics.errorCode;
    }
    if (typeof diagnostics.errorMessage === "string") {
      redactedJson.safeErrorMessage = redactHostedRuntimeDiagnosticText(
        diagnostics.errorMessage,
      );
    }
    if (typeof diagnostics.errorName === "string") {
      redactedJson.errorName = diagnostics.errorName;
    }
    if (typeof diagnostics.errorStatus === "number") {
      redactedJson.errorStatus = diagnostics.errorStatus;
    }
    if (typeof diagnostics.errorCodeDetail === "string") {
      redactedJson.errorCodeDetail = redactHostedRuntimeDiagnosticText(
        diagnostics.errorCodeDetail,
      );
    }
    if (typeof diagnostics.errorDetail === "string") {
      safeDiagnosticDetail = redactHostedRuntimeDiagnosticText(
        diagnostics.errorDetail,
      );
    }
    redactedJson.errorDetailPresent = typeof diagnostics.errorDetail === "string";
    redactedJson.errorCausePresent = typeof diagnostics.errorCause === "string";
  }
  if (safeDiagnosticDetail) {
    redactedJson.safeErrorDetail = safeDiagnosticDetail;
  }
  const safeErrorCause = readHostedRuntimeSafeErrorText(error);
  if (safeErrorCause && safeErrorCause !== safeDiagnosticDetail) {
    redactedJson.safeErrorCause = safeErrorCause;
  }

  const bundleValidation = readHostedBundleArchiveValidationErrorDetails(error);
  if (bundleValidation) {
    redactedJson.bundleArchiveOperation = bundleValidation.operation;
    redactedJson.bundleRefKeyPresent = bundleValidation.refKeyPresent;
    redactedJson.bundleRefPresent = bundleValidation.refHash !== null
      || bundleValidation.refKeyPresent
      || bundleValidation.refSize !== null;
    if (bundleValidation.refSize !== null) {
      redactedJson.bundleRefSize = bundleValidation.refSize;
    }
    if (bundleValidation.validationCause) {
      redactedJson.bundleArchiveValidationCause = bundleValidation.validationCause;
    }
    const validationDetail = bundleValidation.validationMessage
      ? redactHostedRuntimeDiagnosticText(bundleValidation.validationMessage)
      : safeDiagnosticDetail;
    if (validationDetail) {
      redactedJson.safeErrorDetail = validationDetail;
      redactedJson.bundleArchiveValidationDetail = validationDetail;
    }
  }
}

const HOSTED_WORKSPACE_SNAPSHOT_SESSION_START_FAILURE_PHASES = new Set([
  "session_start_payload_validation",
  "session_start_request",
  "session_start_response_decode",
  "session_start_write_fence_headers",
]);
const HOSTED_WORKSPACE_SNAPSHOT_SESSION_COMPLETE_FAILURE_PHASES = new Set([
  "session_complete_payload_validation",
  "session_complete_record_checkpoint",
  "session_complete_request",
  "session_complete_response_decode",
  "session_complete_write_fence_headers",
]);
const HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_FAILURE_PHASES = new Set([
  "upload_prepare",
  "upload_presign",
  "upload_transfer",
  "upload_receipt",
]);

function readHostedWorkspaceSnapshotFailure(error: unknown): {
  prefix: "snapshotSessionComplete" | "snapshotSessionStart" | "snapshotUpload";
  phase: string;
  timeoutMs?: number;
} | null {
  const details = buildHostedExecutionSafeErrorDetails(error);
  const properties = details?.errorProperties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    return null;
  }
  const phase = properties.phase;
  const timeoutMs = properties.timeoutMs;
  if (typeof phase !== "string") {
    return null;
  }
  const prefix = HOSTED_WORKSPACE_SNAPSHOT_SESSION_START_FAILURE_PHASES.has(phase)
    ? "snapshotSessionStart"
    : HOSTED_WORKSPACE_SNAPSHOT_SESSION_COMPLETE_FAILURE_PHASES.has(phase)
      ? "snapshotSessionComplete"
      : HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_FAILURE_PHASES.has(phase)
        ? "snapshotUpload"
        : null;
  if (!prefix) {
    return null;
  }
  if (
    prefix === "snapshotUpload"
    || typeof timeoutMs !== "number"
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 0
  ) {
    return { prefix, phase };
  }
  return { prefix, phase, timeoutMs };
}

function normalizeHostedWorkspaceSnapshotDiagnosticsHashSecret(
  value: string | null | undefined,
): string | null {
  const normalized = value?.trim() ?? "";
  return HOSTED_WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_PATTERN.test(normalized)
    ? normalized
    : null;
}

type HostedWorkspaceEncryptedSnapshot =
  Awaited<ReturnType<HostedWorkspaceSnapshotArchiveBuilder["buildEncryptedSnapshot"]>>;

// Every archive reports its size-by-class breakdown; only the level depends on
// the warning threshold.
function emitHostedWorkspaceSnapshotArchiveSizeLog(input: {
  encrypted: HostedWorkspaceEncryptedSnapshot;
  maxSinglePartEncryptedBytes: number;
  sizeDiagnostics: HostedWorkspaceSnapshotSizeDiagnostics | null;
  userId: string;
  warnEncryptedBytes: number;
}): void {
  const exceededWarnEncryptedBytes = input.encrypted.encryptedByteSize >= input.warnEncryptedBytes;
  emitHostedExecutionStructuredLog({
    component: "runner",
    details: {
      encryptedByteSize: input.encrypted.encryptedByteSize,
      fileCount: input.encrypted.fileCount,
      maxSinglePartEncryptedBytes: input.maxSinglePartEncryptedBytes,
      snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
      totalPlainBytes: input.encrypted.totalPlainBytes,
      warnEncryptedBytes: input.warnEncryptedBytes,
      ...createHostedWorkspaceSnapshotSizeDiagnosticLogDetails(input.sizeDiagnostics),
    },
    level: exceededWarnEncryptedBytes ? "warn" : "info",
    message: exceededWarnEncryptedBytes
      ? "Hosted workspace snapshot exceeded the warning threshold."
      : "Hosted workspace snapshot archive built.",
    phase: "checkpoint",
    userId: input.userId,
  });
}

// A committed archive moves to the port, so a later reader of this exact ref
// (the vault-share projection) restores it instead of downloading it again.
// Returns the directory the bridge still owns and must delete.
async function handOffCommittedHostedWorkspaceSnapshotArchive(input: {
  checkpointed: boolean;
  dataKey: string;
  encrypted: HostedWorkspaceEncryptedSnapshot;
  port: NonNullable<HostedWorkspaceRuntimeJobOptions["platform"]["workspaceSnapshotPort"]>;
  ref: HostedWorkspaceSnapshotV2Ref;
}): Promise<string | null> {
  if (!input.checkpointed || !input.port.retainCommittedSnapshotArchive) {
    return input.encrypted.temporaryDirectoryPath;
  }
  await input.port.retainCommittedSnapshotArchive({
    dataKey: input.dataKey,
    encryptedFilePath: input.encrypted.encryptedFilePath,
    ref: input.ref,
    temporaryDirectoryPath: input.encrypted.temporaryDirectoryPath,
  });
  return null;
}

function createHostedWorkspaceSnapshotSizeDiagnosticLogDetails(
  diagnostics: HostedWorkspaceSnapshotSizeDiagnostics | null,
): HostedRuntimeRedactedJson {
  if (!diagnostics) {
    return {};
  }

  return {
    workspaceSnapshotClassSummary: diagnostics.workspaceSnapshotClassSummary,
    workspaceSnapshotExternalArtifactBytes:
      diagnostics.workspaceSnapshotExternalArtifactBytes,
    workspaceSnapshotExternalArtifactCount:
      diagnostics.workspaceSnapshotExternalArtifactCount,
    workspaceSnapshotFingerprintStatus: diagnostics.workspaceSnapshotFingerprintStatus,
    workspaceSnapshotIncludedFileCount: diagnostics.workspaceSnapshotIncludedFileCount,
    workspaceSnapshotInlineBytes: diagnostics.workspaceSnapshotInlineBytes,
    workspaceSnapshotLargestFiles: diagnostics.workspaceSnapshotLargestFiles,
    workspaceSnapshotMaxFileBytes: diagnostics.workspaceSnapshotMaxFileBytes,
    workspaceSnapshotMaxFileClass: diagnostics.workspaceSnapshotMaxFileClass,
  };
}

function createTerminalWriteOperationPruneLogDetails(
  result: PruneTerminalWriteOperationRecordsResult | null,
): HostedRuntimeRedactedJson {
  if (!hasTerminalWriteOperationPrunedFiles(result)) {
    return {};
  }

  return {
    prunedTerminalWriteOperationBytes: result.prunedByteCount,
    prunedTerminalWriteOperationCount: result.prunedCount,
    prunedTerminalWriteOperationFileCount: result.prunedFileCount,
    terminalWriteOperationPruneErroredCount: result.retainedErroredTerminalCount,
    terminalWriteOperationPruneInvalidCount: result.invalidCount,
    terminalWriteOperationPruneNewestRetainedCount: result.retainedNewestTerminalCount,
    terminalWriteOperationPruneScannedCount: result.scannedCount,
    terminalWriteOperationPrunedStageDirectoryCount: result.prunedStageDirectoryCount,
    terminalWriteOperationPruneStageDirectoryCount: result.retainedStageDirectoryCount,
  };
}

function hasTerminalWriteOperationPrunedFiles(
  result: PruneTerminalWriteOperationRecordsResult | null,
): result is PruneTerminalWriteOperationRecordsResult {
  return !!result
    && (
      result.prunedCount > 0
      || result.prunedStageDirectoryCount > 0
    );
}

function hasAssistantRuntimeResiduePrunedFiles(
  result: AssistantRuntimeResiduePruneResult | null,
): boolean {
  return countAssistantRuntimeResiduePrunedFiles(result) > 0;
}

function countAssistantRuntimeResiduePrunedFiles(
  result: AssistantRuntimeResiduePruneResult | null,
): number {
  if (!result) {
    return 0;
  }
  return (
    result.acceptedTurnInputJournalsPruned +
    result.autoReplyEvidenceFilesPruned +
    result.autoReplyIntentProvenancePruned +
    result.hostedMailboxInputItemMappingsPruned +
    result.inputEventsPruned +
    result.receiptsPruned
  );
}

function createAssistantRuntimeResiduePruneLogDetails(
  result: AssistantRuntimeResiduePruneResult | null,
): HostedRuntimeRedactedJson {
  return {
    prunedAssistantRuntimeAcceptedTurnInputJournalCount:
      result?.acceptedTurnInputJournalsPruned ?? 0,
    prunedAssistantRuntimeAutoReplyEvidenceFileCount:
      result?.autoReplyEvidenceFilesPruned ?? 0,
    prunedAssistantRuntimeAutoReplyEvidenceGroupCount:
      result?.autoReplyEvidenceGroupsPruned ?? 0,
    prunedAssistantRuntimeAutoReplyIntentProvenanceCount:
      result?.autoReplyIntentProvenancePruned ?? 0,
    prunedAssistantRuntimeHostedMailboxInputItemMappingCount:
      result?.hostedMailboxInputItemMappingsPruned ?? 0,
    prunedAssistantRuntimeInputEventCount: result?.inputEventsPruned ?? 0,
    prunedAssistantRuntimeReceiptCount: result?.receiptsPruned ?? 0,
    prunedAssistantRuntimeResidueFileCount:
      countAssistantRuntimeResiduePrunedFiles(result),
  };
}

function createAssistantGeneratedDeliveryResiduePruneLogDetails(
  result: AssistantGeneratedDeliveryResiduePruneResult | null,
): HostedRuntimeRedactedJson {
  if (
    !result ||
    (
      result.generatedDeliveryFilesPruned === 0 &&
      result.generatedDeliveryFilesScanned === 0 &&
      result.generatedDeliveryActiveFilesMissing === 0 &&
      result.generatedDeliveryNestedEntriesRetained === 0 &&
      !result.generatedDeliveryCleanupSkippedUntrustedOutbox
    )
  ) {
    return {};
  }
  return {
    assistantRuntimeGeneratedDeliveryActiveFilesMissing:
      result.generatedDeliveryActiveFilesMissing,
    assistantRuntimeGeneratedDeliveryActiveFilesRetained:
      result.generatedDeliveryActiveFilesRetained,
    assistantRuntimeGeneratedDeliveryBytesScanned:
      result.generatedDeliveryBytesScanned,
    prunedAssistantRuntimeGeneratedDeliveryBytes:
      result.generatedDeliveryBytesPruned,
    assistantRuntimeGeneratedDeliveryFilesScanned:
      result.generatedDeliveryFilesScanned,
    assistantRuntimeGeneratedDeliveryNestedEntriesRetained:
      result.generatedDeliveryNestedEntriesRetained,
    prunedAssistantRuntimeGeneratedDeliveryFileCount:
      result.generatedDeliveryFilesPruned,
    assistantRuntimeGeneratedDeliveryCleanupSkippedUntrustedOutbox:
      result.generatedDeliveryCleanupSkippedUntrustedOutbox,
    prunedAssistantRuntimeResidueFileCount:
      result.generatedDeliveryFilesPruned,
  };
}

function withPhotoMaintenanceWake(request: HostedWorkspaceSnapshotCheckpointRequest,
  mediaReferences: Pick<PublishHostedWorkspaceMediaReferencesResult, "hasRetryablePendingPhotos" | "retirementPendingMediaIds">) {
  const next = { ...request };
  if (!mediaReferences.hasRetryablePendingPhotos && mediaReferences.retirementPendingMediaIds.length === 0) return next;
  const retryAt = new Date(Date.now() + HOSTED_MEAL_MEDIA_RETRY_MS).toISOString();
  if (!next.inboxMediaRetentionWakeAt || next.inboxMediaRetentionWakeAt > retryAt) next.inboxMediaRetentionWakeAt = retryAt;
  if (!next.nextWakeAt || next.nextWakeAt > retryAt) {
    next.nextWakeAt = retryAt;
    next.nextWakeReason = "inbox_media_retention";
  }
  return next;
}

async function publishHostedWorkspaceMediaReferencesForLoggedSnapshot(input: {
  platform: HostedWorkspaceRuntimeJobOptions["platform"];
  signal: AbortSignal | null;
  userId: string;
  vaultRoot: string;
}): Promise<PublishHostedWorkspaceMediaReferencesResult> {
  const mediaReferences = await publishHostedWorkspaceMediaReferencesForSnapshot({
    mediaStore: input.platform.mediaStore ?? null,
    signal: input.signal,
    vaultRoot: input.vaultRoot,
  });
  if (shouldLogHostedWorkspaceMediaReferencePublication(mediaReferences)) {
    emitHostedExecutionStructuredLog({
      component: "runner",
      details: {
        excludedVaultPathCount: mediaReferences.excludedVaultPaths.length,
        mediaReferenceCount: mediaReferences.referenceCount,
        prunedMediaCount: mediaReferences.prunedMediaCount,
        snapshotMode: HOSTED_WORKSPACE_V2_SNAPSHOT_MODE,
        uploadedMediaCount: mediaReferences.uploadedMediaCount,
      },
      level: "info",
      message: "Hosted workspace snapshot published media references.",
      phase: "checkpoint",
      userId: input.userId,
    });
  }
  return mediaReferences;
}

function shouldLogHostedWorkspaceMediaReferencePublication(
  mediaReferences: PublishHostedWorkspaceMediaReferencesResult,
): boolean {
  return mediaReferences.referenceCount > 0
    || mediaReferences.uploadedMediaCount > 0
    || mediaReferences.prunedMediaCount > 0;
}

async function writeHostedCheckpointSnapshotFinishedLog(input: {
  assistantGeneratedDeliveryPruneResult:
    | AssistantGeneratedDeliveryResiduePruneResult
    | null;
  assistantRuntimeGeneratedDeliveryPruneFailed: boolean;
  assistantRuntimeGeneratedDeliveryPruneErrorCode:
    | AssistantGeneratedDeliveryResiduePruneErrorCode
    | "unknown"
    | null;
  assistantRuntimeResiduePruneResult: AssistantRuntimeResiduePruneResult | null;
  encryptedByteSize: number;
  fileCount: number;
  leaseCheckCount: number;
  plainByteSize: number;
  platform: HostedWorkspaceRuntimeJobOptions["platform"];
  prunedRuntimeSymlinkCount: number;
  terminalWriteOperationPruneResult: PruneTerminalWriteOperationRecordsResult | null;
  request: HostedWorkspaceSnapshotCheckpointRequest;
  snapshotElapsedMs: number;
  snapshotMode: typeof HOSTED_WORKSPACE_V2_SNAPSHOT_MODE;
  sizeDiagnostics: HostedWorkspaceSnapshotSizeDiagnostics | null;
  timingDetails: HostedWorkspaceSnapshotTimingDetails;
  webCheckpointAccepted: boolean;
}): Promise<void> {
  const redactedJson: HostedRuntimeRedactedJson = {
    ...createHostedCheckpointSnapshotRequestLogDetails(input.request),
    ...(input.assistantRuntimeGeneratedDeliveryPruneFailed
      ? {
          assistantRuntimeGeneratedDeliveryPruneErrorCode:
            input.assistantRuntimeGeneratedDeliveryPruneErrorCode ?? "unknown",
          assistantRuntimeGeneratedDeliveryPruneFailed: true,
        }
      : {}),
    browserVaultReplicaState: "omitted",
    leaseCheckCount: input.leaseCheckCount,
    ...(input.prunedRuntimeSymlinkCount > 0
      ? {
          prunedRuntimeSymlinkCount: input.prunedRuntimeSymlinkCount,
          runtimeSymlinkPruneScope: "operator-home",
        }
      : {}),
    ...createTerminalWriteOperationPruneLogDetails(
      input.terminalWriteOperationPruneResult,
    ),
    ...createAssistantRuntimeResiduePruneLogDetails(
      input.assistantRuntimeResiduePruneResult,
    ),
    ...createAssistantGeneratedDeliveryResiduePruneLogDetails(
      input.assistantGeneratedDeliveryPruneResult,
    ),
    assistantRuntimeResiduePruneAttemptedCount:
      input.timingDetails.snapshotAssistantRuntimeResiduePruneElapsedMs === undefined ? 0 : 1,
    assistantRuntimeResiduePruneCompletedCount:
      input.assistantRuntimeResiduePruneResult === null ? 0 : 1,
    prunedAssistantRuntimeResidueFileCount:
      countAssistantRuntimeResiduePrunedFiles(input.assistantRuntimeResiduePruneResult) +
      (input.assistantGeneratedDeliveryPruneResult?.generatedDeliveryFilesPruned ?? 0),
    snapshotAssistantRuntimeResiduePruneElapsedMs: 0,
    ...input.timingDetails,
    snapshotElapsedMs: input.snapshotElapsedMs,
    workspaceSnapshotEncryptedBytes: input.encryptedByteSize,
    workspaceSnapshotFileCount: input.fileCount,
    workspaceSnapshotPlainBytes: input.plainByteSize,
    ...createHostedWorkspaceSnapshotSizeDiagnosticLogDetails(input.sizeDiagnostics),
    snapshotMode: input.snapshotMode,
    webCheckpointAccepted: input.webCheckpointAccepted,
  };

  await writeHostedRuntimeLogBestEffort({
    entry: {
      attemptId: input.request.attemptId,
      component: "workspace",
      eventCode: "checkpoint.snapshot_finished",
      leaseGeneration: input.request.leaseGeneration,
      level: "info",
      phase: "checkpoint",
      redactedJson,
      workspaceVersion: input.request.expectedWorkspaceVersion,
    },
    platform: input.platform,
  });
}

function assertHostedWorkspaceBridgeCheckpointLease(input: {
  lease: HostedRuntimeBridgeCheckpointLease | null;
  request: HostedWorkspaceCheckpointRequest;
  stage?: HostedRuntimeBridgeCheckpointLeaseStage;
  userId: string;
}): void {
  const stage = input.stage ?? "before_snapshot";
  if (!input.lease) {
    throw new HostedRuntimeBridgeCheckpointLeaseError("missing_lease", stage);
  }
  if (input.lease.userId !== input.userId) {
    throw new HostedRuntimeBridgeCheckpointLeaseError("stale_user", stage);
  }
  if (input.lease.attemptId !== input.request.attemptId) {
    throw new HostedRuntimeBridgeCheckpointLeaseError("stale_attempt", stage);
  }
  if (input.lease.leaseGeneration !== input.request.leaseGeneration) {
    throw new HostedRuntimeBridgeCheckpointLeaseError("stale_lease_generation", stage);
  }
  if (input.lease.workspaceVersion !== input.request.expectedWorkspaceVersion) {
    throw new HostedRuntimeBridgeCheckpointLeaseError("stale_workspace_version", stage);
  }
}

function resolveWorkspaceOperatorHomeRoot(vaultRoot: string): string {
  const resolvedVaultRoot = path.resolve(vaultRoot);
  const parent = path.dirname(resolvedVaultRoot);
  if (path.basename(resolvedVaultRoot) === "vault" && path.basename(parent) === "durable") {
    return path.join(parent, "home");
  }
  return path.join(parent, `${path.basename(resolvedVaultRoot)}-operator-home`);
}

function normalizeVaultRoot(value: string | null | undefined): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new TypeError("Hosted workspace runtime bridge requires an explicit vault root.");
  }

  if (!path.isAbsolute(normalized)) {
    throw new TypeError("Hosted workspace runtime bridge vault root must be absolute.");
  }

  return normalized;
}
