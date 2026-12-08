import { ContractValidationError } from "@murphai/contracts/validation-error";
import {
  createClinicalDuplicateCleanupSignal,
  isFatalClinicalCleanupError,
  runHostedClinicalDuplicateCleanupAtQuiescentBoundary,
  type HostedClinicalDuplicateCleanupMode,
  type RunHostedClinicalDuplicateCleanupInput,
} from "./hosted-runtime/clinical-duplicate-cleanup.ts";
import { getHostedSystemMailboxModelFreeRouteActions } from "./hosted-runtime/mailbox-routing.ts";
import { createHostedMealMediaBudget, createHostedMealMediaMaintenance, needsHostedMealMediaCheckpoint, withHostedMealMediaRetry, mergeHostedMealMediaRetry, type HostedMealMediaBudget } from "./hosted-runtime/meal-media-maintenance.ts";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  ensureHostedAssistantOperatorDefaults,
  type HostedAssistantBootstrapResult,
} from "@murphai/operator-config/hosted-assistant-config";

import {
  HOSTED_RUNTIME_LATENCY_PHASE_BREAKDOWN_PHASE_KEYS,
  type HostedIngressLatencySource,
  type HostedRuntimeAssistantConfigurationSnapshot,
  type HostedRuntimeLatencyPhaseBreakdown,
  type HostedRuntimeLatencyTraceStagedMilestones,
  type HostedRuntimeOrchestrationLatencyDiagnostics,
  type HostedRuntimeRedactedJson,
  type HostedRuntimeRedactedObject,
  type HostedMailboxLane,
  type HostedWorkspaceCheckpointResponse,
  type HostedWorkspaceInvocationProcessingMode,
  type HostedWorkspaceInvocationResult,
  type HostedWorkspaceState,
  isHostedRuntimeFutureMailboxContinuation,
} from "@murphai/hosted-execution/runtime-control";
import {
  getHostedSystemMailboxModelFreeKinds,
} from "@murphai/hosted-execution/orchestration-control";
import {
  detectVaultMetadataFormatVersion,
  VAULT_LAYOUT,
} from "@murphai/contracts";
import {
  HostedCanonicalWriteOutcomeUnknownError,
  CURRENT_VAULT_FORMAT_VERSION,
  runIntegrationIngestMigration,
  withIntegrationIngestMaterializer,
  VaultError,
} from "@murphai/core";
import {
  HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
  type HostedVaultShareProjectionMode,
} from "@murphai/hosted-execution/vault-share";
import {
  HOSTED_ASSISTANT_PRIORITY_UNTIL_ENV,
  HOSTED_RUNTIME_CODEX_MODEL_CATALOG_JSON_ENV,
  isMurphAndroidAppEnabled,
  MURPH_ANDROID_APP_ENABLED_ENV,
} from "@murphai/hosted-execution/env";
import {
  emitHostedExecutionStructuredLog,
  summarizeHostedExecutionError,
  type HostedExecutionConversationMessageChannel,
  type HostedExecutionStructuredLogDetails,
} from "@murphai/hosted-execution";
import {
  createAssistantProviderStartCriticalPathContext,
  flushPendingAssistantRuntimeIssueWrites,
  findAssistantSessionIdByCodexThreadId,
  getAssistantCronStatus,
  readAssistantProviderStartMonotonicTickMs,
  recordAssistantRuntimeIssueInputsBestEffort,
  resolveAssistantDiagnosticsPolicy,
  stampAssistantProviderStartCriticalPath,
  type AssistantProviderStartCriticalPathContext,
} from "@murphai/assistant-engine";
import {
  prepareHostedCodexAssistantProcess,
  type HostedCodexAssistantProcessPreparation,
} from "@murphai/assistant-engine/assistant-runtime";
import {
  AssistantActiveTurnInputUnavailableError,
  hasCompleteAssistantAutoReplyDeliveryTerminalEvidence,
} from "@murphai/assistant-engine/assistant-automation";
import {
  createHostedAssistantTurnEnvironment,
  normalizeHostedAssistantRuntimeConfig,
  projectHostedRuntimeTrustStoreEnv,
} from "./hosted-runtime/environment.ts";
import {
  hostedCodexProviderTransportDiagnostics,
  prepareHostedCodexRuntimeEnvironment,
  projectHostedRuntimeProcessEnvironment,
  resolveHostedCodexModelCatalogPath,
} from "./hosted-runtime/codex-config.ts";
import {
  HOSTED_CODEX_EFFECTIVE_MODEL_PROVIDER_ID_ENV,
} from "./hosted-runtime/codex-runtime-env.ts";
import {
  resolveAssistantUsageCredentialSource,
} from "@murphai/hosted-execution/assistant-usage";
import type {
  AssistantModelTarget,
} from "@murphai/operator-config/assistant-cli-contracts";
import {
  resolveHostedIdleMaintenanceWork,
  runHostedIdleCheckpointMaintenance,
  type HostedIdleMaintenanceOutcome,
} from "./hosted-runtime/idle-maintenance.ts";
import {
  resolveHostedRuntimeCheckpointPublicationExpectedByMs,
  resolveHostedRuntimeIdleCheckpointDelayMs,
} from "./hosted-runtime/checkpoint-publication.ts";
import {
  executeHostedMailboxEvent,
} from "./hosted-runtime/events.ts";
import { createHostedWorkspaceSystemWork, HOSTED_WORKSPACE_SYSTEM_WORK_ACTIONS } from "./hosted-runtime/workspace-system-work.ts";
import { classifyHostedClinicalPendingCheckpointWork, resolveHostedBackgroundReadCheckpointDeadline, type HostedClinicalEnrichmentController } from "./hosted-runtime/clinical-enrichment-controller.ts";
import { createHostedClinicalEnrichmentRunner } from "./hosted-runtime/clinical-enrichment.ts";
import {
  deliverHostedClinicalEnrichmentWake,
  hasDueHostedClinicalEnrichmentWake,
  hasDueHostedClinicalSyncWake,
  isHostedClinicalEnrichmentWakeItem,
  isHostedClinicalSyncWakeItem,
  setHostedClinicalEnrichmentWakeNextAttempt,
} from "./hosted-runtime/clinical-enrichment-wake.ts";
import {
  cancelHostedLinqInputTyping,
  createHostedAssistantChannelTypingDependencies,
} from "./hosted-runtime/channel-activity.ts";
import {
  readHostedAcceptedInputContext,
} from "./hosted-runtime/turn-input.ts";
import {
  recordHostedAssistantMilestonesBestEffort,
  recordHostedRuntimeLatencyMilestoneBestEffort,
  guardHostedRuntimeLatencyTracePort,
} from "./hosted-runtime/assistant-latency-trace.ts";
import {
  readHostedAssistantExecutionDefaultTarget,
} from "./hosted-runtime/context.ts";
import type {
  HostedAssistantWorkspaceRuntimeJobResult,
  HostedAssistantWorkspaceRuntimeJobInput,
  HostedWorkspaceArtifactMaterializer,
} from "./hosted-runtime/models.ts";
import {
  canUseHostedMailboxPrefixPrefetch,
  hostedMailboxPrefixPrefetchCoversWake,
  HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
  resolveHostedWorkspaceRunMailboxFetchLimit,
} from "./hosted-runtime/mailbox-prefetch.ts";
import {
  HOSTED_MAILBOX_ITEM_BUDGET_REASON_CODE,
  prefetchHostedMailboxPrefix,
  type HostedMailboxItemImportOutcome,
  type HostedMailboxImporter,
  type HostedMailboxAudioPairImport,
  type HostedMailboxPrefixPrefetch,
  type HostedMailboxResolvedImportItem,
} from "./hosted-runtime/mailbox-import.ts";
import {
  readHostedMailboxImportState,
  type HostedMailboxImportState,
} from "./hosted-runtime/mailbox-state.ts";
import {
  buildHostedRuntimeLogContextFields,
  writeHostedRuntimeLogBestEffort,
} from "./hosted-runtime/runtime-logs.ts";
import { projectHostedVaultShareCheckpoint } from "./hosted-runtime/vault-share-background.ts";
import type { HostedVaultShareProjectionOfferResult } from "./hosted-runtime/vault-share-projection.ts";
import { createHostedGroupSharedReader } from "./hosted-runtime/group-shared-reader.ts";
import type {
  HostedRuntimeDeviceSyncMessagingReturnTarget,
  HostedRuntimePlatform,
} from "./hosted-runtime/platform.ts";
import {
  buildHostedMailboxImportRedactedStatus,
  HostedMailboxImportCheckpointConflictError,
  HostedMailboxImportCheckpointUserMismatchError,
  importHostedMailboxPrefixAndCheckpoint,
  type HostedMailboxImportCheckpointResult,
} from "./hosted-runtime/mailbox-checkpoint.ts";
import {
  HostedRuntimeBridgeCheckpointLeaseError,
} from "./hosted-runtime/checkpoint-bridge.ts";
import type {
  HostedWorkspaceCheckpointRequestBuilder,
  HostedWorkspaceSnapshotCheckpointBuilder,
  HostedWorkspaceSnapshotCheckpointRequestBuilderInput,
} from "./hosted-runtime/workspace-runner.ts";
import {
  createHostedWorkspaceCanonicalWriteCheckpointCoalescer,
  createHostedWorkspaceCheckpointRequestBuilder,
  createHostedWorkspaceSnapshotCheckpointRequestBuilder,
  finishHostedMailboxImportPostCheckpointEffects,
  HostedWorkspaceRunnerUserMismatchError,
  runHostedWorkspaceCanonicalWriteAtBoundary,
  runHostedWorkspaceUntilIdleOrBudget,
  type HostedWorkspaceDurableCheckpointEffect,
  type HostedWorkspaceDurableCheckpointEffectResult,
  type HostedWorkspaceRunnerDeferredUsageCapture,
  type HostedWorkspaceRunnerAssistantInputBatch,
  type HostedWorkspaceRunnerMailboxImportContext,
  type HostedWorkspaceRunnerInput,
  type HostedWorkspaceRunnerResult,
  type HostedWorkspaceRunnerRuntimeStatusCheckpointInput,
} from "./hosted-runtime/workspace-runner.ts";
import {
  clearHostedWorkspaceCleanCheckpointMarkerBestEffort,
  writeHostedWorkspaceCleanCheckpointMarkerBestEffort,
} from "./hosted-runtime/workspace-restore.ts";
import {
  attachHostedRuntimeFailurePhase,
  raceHostedRuntimeCancellation,
  readHostedRuntimeAbortReason,
  startHostedWorkspaceRestorePreparation,
  type HostedRuntimePhaseLogger,
  type HostedWorkspaceRestorePreparation,
} from "./hosted-workspace-restore-preparation.ts";
export {
  HostedWorkspaceRuntimeJobWorkspaceVersionMismatchError,
} from "./hosted-workspace-restore-preparation.ts";
import {
  HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD,
  hostedCanonicalWriteReceiptLogBlocksBackgroundWrites,
  omitHostedCanonicalWriteReceiptLogStatusFields,
  readHostedCanonicalWriteReceiptLogStatusFingerprint,
  readHostedCanonicalWriteReceiptRecoveryWake,
} from "./hosted-runtime/canonical-write-receipt-log.ts";
import {
  refreshHostedBrowserVaultReplicaFromRuntime,
  type HostedBrowserVaultReplicaRefreshResult,
} from "./hosted-runtime/browser-vault-replica.ts";
import {
  runHostedWorkspaceAssistantPhase,
  type HostedWorkspaceRuntimeAssistantPhase,
} from "./hosted-runtime/workspace-assistant-phase.ts";
import {
  createHostedConversationMailboxImportItem,
} from "./hosted-runtime/mailbox-conversation-import.ts";
import {
  createHostedBrowserVaultRefreshTimeoutRetryWakeCandidate,
  deferHostedBrowserVaultRefreshSystemMailboxItemAfterTimeout,
  deferHostedMemberActionAfterBrowserVaultFailure,
  deferHostedSystemMailboxItemAfterVaultShareProjectionFailure,
  enqueueHostedSystemMailboxItem,
  prepareHostedSystemMailboxItemForCheckpoint,
  publishHostedMemberActionReceipts,
  recordHostedSystemMailboxItemAfterCheckpoint,
  recordHostedMemberActionBatch,
  retainHostedSystemMailboxItemUntilDeliveryWake,
  retireHostedCoveredDeviceHintsAfterImport,
  resolveHostedBrowserVaultRefreshAttempt,
  resolveHostedSystemMailboxNextWakeCandidate,
  resolveHostedSystemMailboxWakeCandidates,
  type HostedSystemMailboxCheckpointPreparation,
} from "./hosted-runtime/system-mailbox.ts";
import {
  createHostedDetachedAssistantAskController,
  type HostedDetachedAssistantAskController,
} from "./hosted-runtime/detached-assistant-ask.ts";
import type {
  HostedImageGenerationController,
} from "./hosted-runtime/image-generation.ts";
import {
  findNextHostedSystemMailboxQueueItem,
  isHostedApprovedContinuationSystemMailboxItem,
  isHostedSystemMailboxFirstPendingClassifierFailure,
  isHostedSystemMailboxModelFreeExactNotificationItem,
  readHostedSystemMailboxState,
  recoverHostedSystemMailboxClaims,
  readHostedSystemMailboxProgress,
  type HostedSystemMailboxPendingItem,
  type HostedSystemMailboxState,
} from "./hosted-runtime/system-mailbox-state.ts";
import {
  readHostedSystemMailboxFirstPendingDiagnostics,
  resolveHostedSystemMailboxFirstPendingDiagnostics,
} from "./hosted-runtime/system-mailbox-diagnostics.ts";
import {
  compactHostedConversationMailboxHandledItemSelection,
  collectHostedPendingAssistantInputMediaRetentionProtections,
  inspectHostedPendingAssistantInputWakeCandidate,
  type HostedConversationMailboxHandledItemSelection,
} from "./hosted-runtime/pending-input-index.ts";
import {
  assertNever,
  computeHostedRuntimeElapsedMs,
} from "./hosted-runtime/utils.ts";
import {
  exportHostedPendingAssistantRuntimeIssues,
} from "./hosted-runtime/issues.ts";
import {
  normalizeHostedFutureWakeAt,
} from "./hosted-runtime/wake-time.ts";
import {
  HOSTED_ASSISTANT_WAKE_REASON,
  HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
  HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
  createHostedRuntimeWakeCandidate,
  floorHostedAutonomousWakeCandidate,
  floorWindowForMemberAwaitedWork,
  HOSTED_AUTONOMOUS_WAKE_FLOOR_MS,
  prepareHostedAutonomousWakePublication,
  readHostedAutonomousWakeWindow,
  hostedRuntimeWakeReasonUsesAssistantPhase,
  selectHostedRuntimeOwnerWakeCandidate,
  selectHostedRuntimeWakeCandidate,
  type HostedRuntimeWakeCandidate,
  type HostedAutonomousWakeWindow,
  type HostedSystemMailboxWakeCandidate,
} from "./hosted-runtime/wake-candidates.ts";
import {
  consumePendingRuntimeWakeUnlessShuttingDown,
  createCoalescingRuntimeWakeSignal,
} from "./hosted-runtime/runtime-wake.ts";
import {
  collectHostedAssistantDeliverySideEffects,
  drainHostedPreparedAssistantDeliveries,
  prepareHostedAssistantDeliveryEffectsForDispatch,
  resetHostedPreparedAssistantDeliveryEffects,
  resolveHostedAssistantDeliveryIntentState,
  resolveHostedAssistantOutboxNextWakeAt,
} from "./hosted-runtime/callbacks.ts";
import {
  resolveHostedPendingAssistantInputWakeAt,
} from "./hosted-runtime/pending-assistant-input.ts";
import {
  resolveHostedProviderCleanupScheduledWakeAt,
} from "./hosted-runtime/provider-cleanup.ts";
export {
  createCoalescingRuntimeWakeSignal,
} from "./hosted-runtime/runtime-wake.ts";
export type {
  RuntimeWakeNotification,
  RuntimeWakeSignal,
} from "./hosted-runtime/runtime-wake.ts";
import type {
  RuntimeWakeNotification,
  RuntimeWakeSignal,
} from "./hosted-runtime/runtime-wake.ts";
export {
  createHostedBrowserVaultReplicaRefreshFromWorkspace,
  hashHostedBrowserVaultReplicaSources,
  createHostedBrowserVaultReplicaForSourceState,
  refreshHostedBrowserVaultReplicaFromRuntime,
  summarizeHostedBrowserVaultReplicaContent,
} from "./hosted-runtime/browser-vault-replica.ts";
export { parseHostedCanonicalWriteReceiptArtifact } from "./hosted-runtime/canonical-write-receipt.ts";
export type {
  HostedBrowserVaultReplicaContentSummary,
  HostedBrowserVaultReplicaRefreshResult,
  HostedBrowserVaultReplicaRefreshPreparation,
  HostedBrowserVaultReplicaRestoreSummary,
  HostedBrowserVaultReplicaSourceSummary,
} from "./hosted-runtime/browser-vault-replica.ts";

export type {
  HostedAssistantRuntimeChannelCapabilities,
  HostedAssistantRuntimeConfig,
  HostedAssistantRuntimeDeviceSyncConfig,
  HostedAssistantWorkspaceRuntimeJobInput,
  HostedAssistantWorkspaceRuntimeJobResult,
  HostedAssistantRuntimeManagedAutoReplyChannel,
  HostedAssistantRuntimeResolvedConfig,
} from "./hosted-runtime/models.ts";
export type {
  HostedRuntimeArtifactReader,
  HostedRuntimeArtifactStore,
  HostedRuntimeArtifactWriter,
  HostedRuntimeBrowserVaultReplicaPort,
  HostedRuntimeDeviceSyncMessagingReturnTarget,
  HostedRuntimeDeviceSyncPort,
  HostedRuntimeEffectsPort,
  HostedRuntimeIssueExportPort,
  HostedRuntimeIssueRecordResponse,
  HostedRuntimeLinqChatActionRequest,
  HostedRuntimeLinqDeleteMessagesRequest,
  HostedRuntimeLinqMarkReadRequest,
  HostedRuntimeLinqSendRequest,
  HostedRuntimeLinqSendResponse,
  HostedRuntimeLatencyTracePort,
  HostedRuntimeLatencyTraceRecordResponse,
  HostedRuntimeLogPort,
  HostedRuntimeMailboxPort,
  HostedRuntimePlatform,
  HostedRuntimeProviderFileResponse,
  HostedRuntimeProviderTargetKind,
  HostedRuntimeTelegramChatActionRequest,
  HostedRuntimeTelegramCleanupMessage,
  HostedRuntimeTelegramDownloadFileRequest,
  HostedRuntimeTelegramFile,
  HostedRuntimeTelegramGetFileRequest,
  HostedRuntimeTelegramSendRequest,
  HostedRuntimeTelegramSendResponse,
  HostedRuntimeUsageRecordResponse,
  HostedRuntimeUsageRecordPort,
  HostedRuntimeWorkspacePort,
  HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails,
  HostedRuntimeWorkspaceSnapshotDataKey,
  HostedRuntimeWorkspaceSnapshotPort,
} from "./hosted-runtime/platform.ts";
export {
  normalizeHostedAssistantRuntimeConfig,
  projectHostedRuntimeProcessEnv,
  sanitizeHostedAssistantRuntimeForwardedEnv,
} from "./hosted-runtime/environment.ts";
export {
  executeHostedMailboxEvent,
};
export {
  restoreHostedWorkspaceRuntimeJobWorkspace,
  writeHostedWorkspaceCleanCheckpointMarkerBestEffort,
} from "./hosted-runtime/workspace-restore.ts";
export {
  parseHostedRuntimeIssueRecordResponse,
  parseHostedRuntimeLatencyTraceResponse,
  parseHostedRuntimeUsageRecordResponse,
} from "./hosted-runtime/platform.ts";
export {
  computeHostedRuntimeElapsedMs,
} from "./hosted-runtime/utils.ts";
export {
  createHostedAssistantChannelTypingDependencies,
} from "./hosted-runtime/channel-activity.ts";
export {
  readHostedRunnerCommitTimeoutMs,
} from "./hosted-runtime/timeouts.ts";
export type {
  HostedMailboxImportCheckpointInput,
  HostedMailboxImportCheckpointRequestInput,
  HostedMailboxImportCheckpointResult,
} from "./hosted-runtime/mailbox-checkpoint.ts";
export {
  buildHostedMailboxImportRedactedStatus,
  HostedMailboxImportCheckpointConflictError,
  HostedMailboxImportCheckpointUserMismatchError,
  importHostedMailboxPrefixAndCheckpoint,
};
export type {
  HostedWorkspaceCheckpointMetadata,
  HostedWorkspaceCheckpointRequestBuilder,
  HostedWorkspaceSnapshotCheckpointBuilder,
  HostedWorkspaceSnapshotCheckpointMetadata,
  HostedWorkspaceSnapshotCheckpointRequestBuilderInput,
  HostedWorkspaceSnapshotCheckpointResult,
  HostedWorkspaceRunnerAssistantPhaseInput,
  HostedWorkspaceRunnerAssistantPhaseResult,
  HostedWorkspaceRunnerCheckpointRequestInput,
  HostedWorkspaceRunnerInput,
  HostedWorkspaceRunnerPlatform,
  HostedWorkspaceRunnerResult,
  HostedWorkspaceRunnerRuntimeStatusCheckpointInput,
} from "./hosted-runtime/workspace-runner.ts";
export {
  createHostedWorkspaceCheckpointRequestBuilder,
  createHostedWorkspaceSnapshotCheckpointRequestBuilder,
  HostedWorkspaceRunnerUserMismatchError,
  runHostedWorkspaceUntilIdleOrBudget,
};
export {
  createHostedConversationMailboxImportItem,
};
export {
  enqueueHostedSystemMailboxItem,
};
export {
  parseHostedAssistantRuntimeConfig,
  parseHostedAssistantWorkspaceRuntimeJobInput,
  parseHostedAssistantWorkspaceRuntimeJobRequest,
} from "./hosted-runtime/parsers.ts";

const HOSTED_INITIAL_CONVERSATION_MAILBOX_IMPORT_LANES = ["conversation"] as const;
const HOSTED_INITIAL_BOOTSTRAP_MAILBOX_IMPORT_LANES = ["system", "conversation"] as const;
const HOSTED_INITIAL_BOOTSTRAP_PENDING_REASON_CODE = "bootstrap.pending";
const HOSTED_RUNTIME_ISSUE_POST_CHECKPOINT_EXPORT_TIMEOUT_MS = 2_500;
// Admission normally takes seconds; fail open if no provider/pass close follows.
const HOSTED_DEVICE_IMPORT_ADMISSION_MAX_MS = 30_000;
const HOSTED_VAULT_FORMAT_MIGRATION_MAX_BUNDLES = 500;

interface HostedInitialMailboxImportPlan {
  bootstrapRequired: boolean;
  lanes: readonly ("conversation" | "system")[];
}

interface HostedInitialMailboxImportResult {
  bootstrapPending: boolean;
  prefetch: HostedMailboxPrefixPrefetch | null;
  result: HostedMailboxImportCheckpointResult;
  workspace: HostedWorkspaceState | null;
}

interface HostedVaultStartupPreparationResult {
  mutated: boolean;
}

type HostedSystemMailboxCheckpointPreparationRecordItem = Extract<
  HostedSystemMailboxCheckpointPreparation,
  { item: unknown }
>["item"];

type HostedSystemMailboxPreparationInput = Parameters<
  typeof prepareHostedSystemMailboxItemForCheckpoint
>[0];

function resolveHostedInitialMailboxImportPlan(input: {
  vaultRoot: string;
}): HostedInitialMailboxImportPlan {
  if (hasHostedVaultMetadata(input.vaultRoot)) {
    return {
      bootstrapRequired: false,
      lanes: HOSTED_INITIAL_CONVERSATION_MAILBOX_IMPORT_LANES,
    };
  }

  return {
    bootstrapRequired: true,
    lanes: HOSTED_INITIAL_BOOTSTRAP_MAILBOX_IMPORT_LANES,
  };
}

function hasHostedVaultMetadata(vaultRoot: string): boolean {
  return existsSync(path.join(vaultRoot, VAULT_LAYOUT.metadata));
}

async function prepareHostedVaultAndRecoverSystemMailbox(input: {
  assertRuntimeNotAborted: () => void;
  checkpointedSystemHandledThrough: bigint | undefined;
  vaultRoot: string;
}): Promise<HostedVaultStartupPreparationResult> {
  const [vaultPrepSettlement, mailboxRecoverySettlement] = await Promise.allSettled([
    prepareHostedVaultForRuntime({
      assertRuntimeNotAborted: input.assertRuntimeNotAborted,
      vaultRoot: input.vaultRoot,
    }),
    recoverHostedSystemMailboxClaims(
      input.vaultRoot,
      input.checkpointedSystemHandledThrough,
    ),
  ]);
  if (vaultPrepSettlement.status === "rejected") {
    throw vaultPrepSettlement.reason;
  }
  if (mailboxRecoverySettlement.status === "rejected") {
    throw mailboxRecoverySettlement.reason;
  }
  return vaultPrepSettlement.value;
}

async function prepareHostedVaultForRuntime(input: {
  assertRuntimeNotAborted: () => void;
  vaultRoot: string;
}): Promise<HostedVaultStartupPreparationResult> {
  const { assertRuntimeNotAborted, vaultRoot } = input;
  if (!hasHostedVaultMetadata(vaultRoot)) {
    return { mutated: false };
  }

  let mutated = false;
  while (await readHostedVaultStoredFormatVersion(vaultRoot) !== CURRENT_VAULT_FORMAT_VERSION) {
    assertRuntimeNotAborted();
    const result = await runIntegrationIngestMigration({
      vaultRoot,
      apply: true,
      maxBundles: HOSTED_VAULT_FORMAT_MIGRATION_MAX_BUNDLES,
    });
    assertRuntimeNotAborted();
    mutated ||= result.mutated;
    if (result.storedFormatVersion === CURRENT_VAULT_FORMAT_VERSION) {
      break;
    }
    if (result.blockerCount > 0) {
      throw new VaultError(
        "HOSTED_VAULT_FORMAT_MIGRATION_BLOCKED",
        "Hosted vault format migration is blocked; repair the legacy integration ingest data before serving the workspace.",
        { blockersByCode: result.blockersByCode },
      );
    }
    if (!result.mutated) {
      throw new VaultError(
        "HOSTED_VAULT_FORMAT_MIGRATION_STALLED",
        "Hosted vault format migration made no progress before the workspace could be served.",
        { hasMore: result.hasMore, storedFormatVersion: result.storedFormatVersion },
      );
    }
  }

  return { mutated };
}

async function readHostedVaultStoredFormatVersion(vaultRoot: string): Promise<number> {
  const rawMetadata = JSON.parse(
    await readFile(path.join(vaultRoot, VAULT_LAYOUT.metadata), "utf8"),
  ) as unknown;
  const result = detectVaultMetadataFormatVersion(rawMetadata, {
    relativePath: VAULT_LAYOUT.metadata,
  });
  if (!result.success) {
    throw new VaultError(result.error.code, result.error.message, result.error.details);
  }
  return result.storedFormatVersion;
}

async function importHostedInitialMailboxForWorkspaceRunner(input: {
  pendingWake?: RuntimeWakeNotification | null;
  prefetch?: HostedMailboxPrefixPrefetch | null;
  plan: HostedInitialMailboxImportPlan;
  importItemContext?: HostedWorkspaceRunnerMailboxImportContext | null;
  lanes: readonly HostedMailboxLane[];
  prefetchLanes: readonly HostedMailboxLane[];
  runnerInput: HostedWorkspaceRunnerInput;
  requestId: string;
}): Promise<HostedInitialMailboxImportResult> {
  const { plan } = input;
  const prefetch = plan.bootstrapRequired
    ? null
    : await createHostedForegroundMailboxPrefetch({
        prefetch: input.prefetch,
        pendingWake: input.pendingWake,
        lanes: input.prefetchLanes,
        limitPerLane: input.runnerInput.limitPerLane,
        requestId: input.requestId,
        runnerInput: input.runnerInput,
      });
  const runnerResult = await runHostedWorkspaceUntilIdleOrBudget({
    ...input.runnerInput,
    deferInitialMailboxPostCheckpointEffects: true,
    initialMailboxConversationDeferral: plan.bootstrapRequired
      ? {
          ready: () => hasHostedVaultMetadata(input.runnerInput.vaultRoot),
          reasonCode: HOSTED_INITIAL_BOOTSTRAP_PENDING_REASON_CODE,
        }
      : null,
    initialMailboxImportContext: input.importItemContext ?? null,
    initialMailboxImportLanes: input.lanes,
    initialMailboxPrefetch: prefetch,
    requestId: input.requestId,
  });
  const result = runnerResult.initialMailboxImport;

  return {
    bootstrapPending: isHostedInitialBootstrapPending({
      bootstrapRequired: plan.bootstrapRequired,
      result,
      vaultRoot: input.runnerInput.vaultRoot,
    }),
    prefetch,
    result,
    workspace: runnerResult.latestWorkspace,
  };
}

async function createHostedForegroundMailboxPrefetch(input: {
  pendingWake?: RuntimeWakeNotification | null;
  prefetch?: HostedMailboxPrefixPrefetch | null;
  lanes: readonly HostedMailboxLane[];
  limitPerLane: number;
  requestId: string;
  runnerInput: HostedWorkspaceRunnerInput;
  signal?: AbortSignal | null;
}): Promise<HostedMailboxPrefixPrefetch> {
  const state = await readHostedMailboxImportState({
    vaultRoot: input.runnerInput.vaultRoot,
  });
  if (input.prefetch && canUseHostedMailboxPrefixPrefetch({
    lanes: input.lanes,
    limitPerLane: input.limitPerLane,
    prefetch: input.prefetch,
    state,
  }) && (!input.pendingWake || await hostedMailboxPrefixPrefetchCoversWake(
    input.prefetch, input.pendingWake.mailboxWakeHighWater,
  ))) {
    const response = input.prefetch.response;
    void response.catch(() => undefined);
    return { ...input.prefetch, response };
  }
  return prefetchHostedMailboxPrefix({
    lanes: input.lanes,
    limitPerLane: input.limitPerLane,
    mailboxPort: input.runnerInput.platform.mailboxPort,
    requestId: input.requestId,
    signal: input.signal ?? null,
    state,
  });
}

function recordHostedForegroundMailboxPrefetchElapsed(
  context: HostedWorkspaceRunnerMailboxImportContext | null,
  key: "foregroundPrefetchPrepareElapsedMs" | "foregroundPrefetchWaitElapsedMs",
  startedAtMs: number,
): void {
  const wake = context?.latencyMilestones?.phaseBreakdown?.wake;
  if (wake) wake[key] = Math.max(0, Date.now() - startedAtMs);
}

const HOSTED_PRE_CHECKPOINT_EXTERNAL_COMPLETION_DEDUPE_KEY_PREFIXES = [
  "assistant.notification.requested:phone-call-result:",
  "assistant.notification.requested:usage-referral-reward:",
  "assistant.notification.requested:group-context-handoff:",
  "aask_done_",
  "aask_private_",
] as const;

function isHostedPreCheckpointExternalCompletionDedupeKey(
  dedupeKey: string,
): boolean {
  return HOSTED_PRE_CHECKPOINT_EXTERNAL_COMPLETION_DEDUPE_KEY_PREFIXES.some(
    (prefix) => dedupeKey.startsWith(prefix),
  );
}

async function hasHostedPreCheckpointLocalExternalCompletion(input: {
  now: string;
  vaultRoot: string;
}): Promise<boolean> {
  const state = await readHostedSystemMailboxState(input.vaultRoot);
  return findNextHostedSystemMailboxQueueItem({
    allowedRouteActions: ["dispatch-assistant-notification"],
    now: input.now,
    state: {
      pending: state.pending.filter((item) =>
        item.wake.kind === "assistant.notification.requested"
        && isHostedPreCheckpointExternalCompletionDedupeKey(
          item.mailboxDedupeKey,
        )
      ),
    },
  }) !== null;
}

async function inspectHostedPreCheckpointSystemMailboxPrefetch(
  prefetch: HostedMailboxPrefixPrefetch,
): Promise<{
  caughtUpToEveryLaneHighWater: boolean;
  containsOnlyBrowserVaultRefreshWakes: boolean;
  containsOnlyDeviceSyncWakes: boolean;
  containsOnlyInitialMemberActivation: boolean;
  canImportForPreCheckpointSystemWork: boolean;
  needsPromptCheckpoint: boolean;
  hasSystemWork: boolean;
}> {
  const response = await prefetch.response;
  const reachesLaneHighWater = (lane: HostedMailboxLane): boolean => {
    const laneHighWaters = response.maxSeqByLane.filter((entry) => entry.lane === lane);
    if (laneHighWaters.length !== 1) {
      return false;
    }

    const importedSeq = parseHostedMailboxSeqOrNull(prefetch.importedSeqByLane[lane]);
    const maxSeq = parseHostedMailboxSeqOrNull(laneHighWaters[0]?.maxSeq);
    if (importedSeq === null || maxSeq === null) {
      return false;
    }

    let visibleMaxSeq: bigint | null = null;
    for (const item of response.items) {
      if (item.lane !== lane) {
        continue;
      }
      const itemSeq = parseHostedMailboxSeqOrNull(item.laneSeq);
      if (itemSeq === null) {
        return false;
      }
      if (visibleMaxSeq === null || itemSeq > visibleMaxSeq) {
        visibleMaxSeq = itemSeq;
      }
    }

    return visibleMaxSeq === null
      ? maxSeq <= importedSeq
      : visibleMaxSeq === maxSeq;
  };
  const reachesEveryLaneHighWater = prefetch.lanes.every(reachesLaneHighWater);
  const reachesSystemLaneHighWater = prefetch.lanes.includes("system")
    && reachesLaneHighWater("system");
  const initialSystemSeq = parseHostedMailboxSeqOrNull(
    prefetch.importedSeqByLane.system,
  );
  const systemItems = response.items.filter((item) => item.lane === "system");
  // Enrollment can start the first owner from conversation before the
  // activation continuation signals it. The shared prefetch can still hold
  // that conversation prefix after it has been imported, so classify only
  // the complete system lane here.
  const containsOnlyInitialMemberActivation = reachesSystemLaneHighWater
    && initialSystemSeq === 0n
    && systemItems.length === 1
    && systemItems[0]?.kind === "member.activated"
    && parseHostedMailboxSeqOrNull(systemItems[0].laneSeq) === 1n;
  return {
    caughtUpToEveryLaneHighWater:
      reachesEveryLaneHighWater && response.items.length === 0,
    containsOnlyBrowserVaultRefreshWakes: response.items.length > 0
      && response.items.every((item) =>
        item.lane === "system"
        && item.kind === "runtime.browser-vault-refresh-requested"
      ),
    containsOnlyDeviceSyncWakes: reachesEveryLaneHighWater
      && response.items.length > 0
      && response.items.every((item) =>
        item.lane === "system"
        && item.kind === "device-sync.wake"
      ),
    containsOnlyInitialMemberActivation,
    canImportForPreCheckpointSystemWork: containsOnlyInitialMemberActivation
      || (
        // Device wakes only enqueue pending work at import. Admit them with a
        // clinical request or foreground continuation; the causal selector leaves
        // device service deferred. Device-only batches still wait for checkpointing.
        response.items.some((item) => item.kind !== "device-sync.wake")
        && response.items.every((item) =>
          item.lane === "system"
          && (
            item.kind === "device-sync.wake"
            || item.kind === "clinical-records.sync-requested"
            || item.kind === "runtime.pending-effects-reconcile-requested"
            || item.kind === "member.action.requested"
            || item.kind === "assistant.ask.requested"
            || item.kind === "assistant.ask.completed"
            || (
              item.kind === "assistant.notification.requested"
              && isHostedPreCheckpointExternalCompletionDedupeKey(
                item.dedupeKey,
              )
            )
          )
        )
      ),
    needsPromptCheckpoint: systemItems.some((item) =>
      item.kind === "clinical-records.sync-requested"
      || item.kind === "member.action.requested"
      || item.kind === "assistant.ask.requested"
      || item.kind === "assistant.notification.requested"
    ),
    hasSystemWork: response.items.some((item) => item.lane === "system"),
  };
}

function isHostedInitialBootstrapPending(input: {
  bootstrapRequired: boolean;
  result: HostedMailboxImportCheckpointResult;
  vaultRoot: string;
}): boolean {
  return input.bootstrapRequired
    && !hasHostedVaultMetadata(input.vaultRoot)
    && input.result.importResult.blocked.some((item) =>
      item.lane === "system"
      || item.reasonCode === HOSTED_INITIAL_BOOTSTRAP_PENDING_REASON_CODE
    );
}

export interface HostedWorkspaceRuntimeJobOptions {
  /** Optional override for the one-time clinical duplicate raw cleanup pass (defaults to compiled mode). */
  clinicalDuplicateCleanupMode?: HostedClinicalDuplicateCleanupMode;
  /** Optional test hook to inject cleanup execution faults inside the quiescent boundary. */
  executeClinicalRawRetirement?: RunHostedClinicalDuplicateCleanupInput["executeRetirement"];
  /** Invocation-scoped diagnostic scalars for the completion log; never authority. */
  fetchTransportDiagnostics?: { read(): HostedRuntimeRedactedObject } | null;
  createCheckpointSnapshot: HostedWorkspaceSnapshotCheckpointBuilder;
  importItem: HostedMailboxImporter<HostedWorkspaceRuntimeJobImportContext>;
  platform: HostedRuntimePlatform;
  preparedWorkspaceRestore?: HostedWorkspaceRestorePreparation | null;
  latencyMilestones?: HostedRuntimeLatencyTraceStagedMilestones | null;
  onConversationActivityObserved?: (
    receivedAtEpochMs: number,
  ) => void;
  runAssistantPhase?: HostedWorkspaceRuntimeAssistantPhase;
  runtimeIssueProvenance?: {
    releaseSha: string | null;
    runtimeName: string;
  } | null;
  runtimeWakeSignal?: RuntimeWakeSignal | null;
  /**
   * Fires when the container has been told to exit (for example a deploy
   * rollout SIGTERM). The runtime treats it as the idle window elapsing now:
   * the next dirty wait returns immediately so the normal idle_shutdown
   * checkpoint runs inside the termination grace period instead of the state
   * dying unsnapshotted. Active foreground work is not interrupted.
   */
  shutdownSignal?: AbortSignal | null;
  signal?: AbortSignal | null;
  vaultRoot: string;
}

export interface HostedWorkspaceRuntimeJobImportContext {
  assistantBootstrap?: HostedAssistantBootstrapResult | null;
  providerFetch?: typeof fetch | null;
  assistantTarget?: AssistantModelTarget | null;
  assistantAskRequestTargetKind?: "joined_group";
  onConversationActivityObserved?: ((receivedAtEpochMs: number) => void) | null;
  onConversationInputStaged?: ((
    channel: HostedExecutionConversationMessageChannel,
  ) => void) | null;
  recordMessagingReturnTarget?(
    target: HostedRuntimeDeviceSyncMessagingReturnTarget | null,
  ): void;
  latencyMilestones?: HostedRuntimeLatencyTraceStagedMilestones | null;
  runtimeAttemptId?: string | null;
  signal?: AbortSignal | null;
  /** Brings deferred workspace files local; it throws until the workspace is restored. */
  materializeWorkspaceArtifacts?: HostedWorkspaceArtifactMaterializer | null;
  /** Invocation lifetime for admitted typing; import passes can yield sooner. */
  typingSignal?: AbortSignal | null;
}

interface HostedRuntimeWakeLatencySeed {
  foregroundWaitResolvedAtEpochMs?: number;
  orchestration?: HostedRuntimeOrchestrationLatencyDiagnostics | null;
  requestedProcessingMode?: HostedWorkspaceInvocationProcessingMode | null;
  runtimeWakeNotifiedAtEpochMs?: number | null;
}

function notifyHostedConversationActivityObservedBestEffort(
  callback: HostedWorkspaceRuntimeJobOptions["onConversationActivityObserved"],
  receivedAtEpochMs: number,
): void {
  try {
    callback?.(receivedAtEpochMs);
  } catch (error) {
    console.warn("Hosted conversation activity callback failed.", error);
  }
}

function mergeHostedRuntimeLatencyTraceStagedMilestones(
  base: HostedRuntimeLatencyTraceStagedMilestones | null | undefined,
  extra: HostedRuntimeLatencyTraceStagedMilestones | null | undefined,
): HostedRuntimeLatencyTraceStagedMilestones | null {
  if (!base && !extra) {
    return null;
  }

  const phaseBreakdown = mergeHostedRuntimeLatencyPhaseBreakdown(
    base?.phaseBreakdown ?? null,
    extra?.phaseBreakdown ?? null,
  );
  const merged: HostedRuntimeLatencyTraceStagedMilestones = {
    ...(base ?? {}),
    ...(extra ?? {}),
  };
  if (phaseBreakdown) {
    merged.phaseBreakdown = phaseBreakdown;
  } else {
    delete merged.phaseBreakdown;
  }
  return merged;
}

function mergeHostedRuntimeLatencyPhaseBreakdown(
  base: HostedRuntimeLatencyPhaseBreakdown | null | undefined,
  extra: HostedRuntimeLatencyPhaseBreakdown | null | undefined,
): HostedRuntimeLatencyPhaseBreakdown | null {
  if (!base && !extra) {
    return null;
  }

  const merged: HostedRuntimeLatencyPhaseBreakdown = {
    schemaVersion: extra?.schemaVersion ?? base?.schemaVersion ?? 1,
  };
  for (const phase of HOSTED_RUNTIME_LATENCY_PHASE_BREAKDOWN_PHASE_KEYS) {
    if (base?.[phase] || extra?.[phase]) {
      merged[phase] = { ...(base?.[phase] ?? {}), ...(extra?.[phase] ?? {}) };
    }
  }
  return merged;
}

function readHostedRuntimeInvocationOrchestrationLatencyDiagnostics(
  milestones: HostedRuntimeLatencyTraceStagedMilestones | null | undefined,
): HostedRuntimeOrchestrationLatencyDiagnostics | null {
  const orchestration = milestones?.phaseBreakdown?.orchestration;
  return orchestration && Object.keys(orchestration).length > 0
    ? { ...orchestration }
    : null;
}

function withoutHostedRuntimeInvocationOrchestrationLatencyDiagnostics(
  milestones: HostedRuntimeLatencyTraceStagedMilestones | null | undefined,
): HostedRuntimeLatencyTraceStagedMilestones | null {
  if (!milestones?.phaseBreakdown?.orchestration) {
    return milestones ?? null;
  }

  const { orchestration: _orchestration, ...phaseBreakdown } = milestones.phaseBreakdown;
  const nextMilestones: HostedRuntimeLatencyTraceStagedMilestones = { ...milestones };
  const hasRemainingPhase = Boolean(
    phaseBreakdown.dispatch
      || phaseBreakdown.restore
      || phaseBreakdown.boot
      || phaseBreakdown.wake
      || phaseBreakdown.import
      || phaseBreakdown.provider,
  );
  if (hasRemainingPhase) {
    nextMilestones.phaseBreakdown = phaseBreakdown;
  } else {
    delete nextMilestones.phaseBreakdown;
  }
  return nextMilestones;
}

function createHostedRuntimeWakeLatencySeed(
  notification: RuntimeWakeNotification | null | undefined,
): HostedRuntimeWakeLatencySeed | null {
  if (!notification) {
    return null;
  }

  return {
    foregroundWaitResolvedAtEpochMs: Date.now(),
    ...(notification.orchestration ? { orchestration: notification.orchestration } : {}),
    ...(notification.requestedProcessingMode
      ? { requestedProcessingMode: notification.requestedProcessingMode }
      : {}),
    runtimeWakeNotifiedAtEpochMs: notification.notifiedAtEpochMs,
  };
}

function createHostedRuntimeOrchestrationLatencySeed(
  orchestration: HostedRuntimeOrchestrationLatencyDiagnostics | null | undefined,
): HostedRuntimeWakeLatencySeed | null {
  return orchestration ? { orchestration } : null;
}

function mergeHostedRuntimeWakeLatencySeeds(
  base: HostedRuntimeWakeLatencySeed | null | undefined,
  extra: HostedRuntimeWakeLatencySeed | null | undefined,
): HostedRuntimeWakeLatencySeed | null {
  if (!base && !extra) {
    return null;
  }

  const orchestration = {
    ...(base?.orchestration ?? {}),
    ...(extra?.orchestration ?? {}),
  };
  return {
    ...(base ?? {}),
    ...(extra ?? {}),
    ...(Object.keys(orchestration).length > 0 ? { orchestration } : {}),
  };
}

function createHostedRuntimeWakeInitialImportContext(
  seed: HostedRuntimeWakeLatencySeed | null | undefined,
): HostedWorkspaceRunnerMailboxImportContext | null {
  if (!seed) {
    return null;
  }

  return {
    latencyMilestones: {
      phaseBreakdown: {
        schemaVersion: 1,
        ...(seed.orchestration ? { orchestration: seed.orchestration } : {}),
        ...(seed.foregroundWaitResolvedAtEpochMs === undefined
          ? {}
          : {
              wake: {
                ...(seed.runtimeWakeNotifiedAtEpochMs === null
                  || seed.runtimeWakeNotifiedAtEpochMs === undefined
                  ? {}
                  : { runtimeWakeNotifiedAtEpochMs: seed.runtimeWakeNotifiedAtEpochMs }),
                foregroundWaitResolvedAtEpochMs: seed.foregroundWaitResolvedAtEpochMs,
              },
            }),
      },
    },
  };
}

function hostedMailboxImportHasForegroundConversationWork(
  result: HostedMailboxImportCheckpointResult | null | undefined,
): boolean {
  return (
    (result?.importResult.assistantInputIds?.length ?? 0) > 0
    || (result?.importResult.conversationImportedCount ?? 0) > 0
    || result?.importResult.blocked.some((item) =>
      item.retryable && item.lane === "conversation"
    ) === true
  );
}

function hostedMailboxImportStagedConversationInput(
  result: HostedMailboxImportCheckpointResult | null | undefined,
): boolean {
  return (
    (result?.importResult.assistantInputIds?.length ?? 0) > 0
    || (result?.importResult.conversationImportedCount ?? 0) > 0
  );
}

function hostedAssistantInputBatchHasWork(
  batch: HostedWorkspaceRunnerAssistantInputBatch | null | undefined,
): boolean {
  return (batch?.assistantInputIds.length ?? 0) > 0;
}

async function resolveHostedSystemMailboxProcessingModeWake(input: {
  assistantExecutionBlocked?: boolean;
  extraCandidates?: readonly HostedRuntimeWakeCandidate[] | null;
  mailboxImportRetryAt?: string | null;
  nowMs: number;
  autonomousWakeWindow?: HostedAutonomousWakeWindow;
  operatorHomeRoot: string;
  runtimeEnv: Readonly<Record<string, string>>;
  systemMailboxState?: HostedSystemMailboxState;
  systemMailboxWakes?: {
    defaultOwned: HostedRuntimeWakeCandidate;
    next: HostedSystemMailboxWakeCandidate;
  };
  vaultRoot: string;
}): Promise<{
  assistantCronWakeAt: string | null;
  assistantCronDueNow: boolean;
  nextDefaultProcessingWakeAt: string | null;
  nextDefaultProcessingWakeReason: string | null;
  nextDefaultProcessingWakeAutonomous: boolean;
  nextDefaultProcessingWakeFloorApplied: boolean;
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  autonomous?: true;
  autonomousWakeFloorApplied?: true;
  systemMailboxWakeAt: string | null;
  systemMailboxWakeReason: string | null;
}> {
  const now = new Date(input.nowMs);
  // These independent local reads share one observation time. Join every read
  // on failure before the invocation can release or replace the workspace.
  const wakeReads = [
    resolveHostedPendingAssistantInputWakeAt({
      inspectOnly: true,
      now: () => now.toISOString(),
      vaultRoot: input.vaultRoot,
    }),
    resolveHostedAssistantOutboxNextWakeAt({ now, vaultRoot: input.vaultRoot }),
    resolveHostedProviderCleanupScheduledWakeAt({
      nowMs: input.nowMs,
      vaultRoot: input.vaultRoot,
    }),
    input.systemMailboxWakes ?? resolveHostedSystemMailboxWakeCandidates({
      assistantExecutionBlocked: input.assistantExecutionBlocked,
      now: () => now.toISOString(),
      state: input.systemMailboxState,
      vaultRoot: input.vaultRoot,
    }),
    resolveHostedAssistantCronWakeAfterInitialImport({
      nowMs: input.nowMs,
      operatorHomeRoot: input.operatorHomeRoot,
      runtimeEnv: input.runtimeEnv,
      vaultRoot: input.vaultRoot,
    }),
  ] as const;
  const [pendingAssistantInputWakeAt, outboxWakeAt, providerCleanupWakeAt,
    systemMailboxWakes, assistantCronWake] = await Promise.all(wakeReads).catch(async (error) => {
      await Promise.allSettled(wakeReads);
      throw error;
    });
  const budgeted = (candidate: HostedRuntimeWakeCandidate | null | undefined) =>
    input.autonomousWakeWindow
      ? floorHostedAutonomousWakeCandidate({
          candidate,
          nowMs: input.nowMs,
          window: input.autonomousWakeWindow,
        })
      : candidate ?? null;
  const systemMailboxWakeCandidate = systemMailboxWakes.next;
  const budgetedSystemMailboxWake = budgeted({
    ...systemMailboxWakeCandidate,
    ...(systemMailboxWakeCandidate.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
      ? { autonomous: true as const }
      : {}),
  });
  const systemMailboxWake: HostedSystemMailboxWakeCandidate = {
    ...systemMailboxWakeCandidate,
    ...(budgetedSystemMailboxWake ?? {}),
  };
  const extraCandidates = (input.extraCandidates ?? []).map((candidate) =>
    budgeted(candidate.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
      ? { ...candidate, autonomous: true }
      : candidate));
  const outboxWake = createHostedRuntimeWakeCandidate(
    outboxWakeAt,
    HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
  );

  const deviceSyncWake = selectEarliestHostedRuntimeWake([
    ...extraCandidates.filter((candidate) =>
      candidate?.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
    ),
    systemMailboxWake.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
      ? systemMailboxWake
      : null,
  ]);
  const modelFreeWake = selectEarliestHostedRuntimeWake([
    // A future device retry has no runnable execution class yet, but still
    // owns a wake when assistant execution is blocked.
    pendingWakeAsCandidate(deviceSyncWake),
    ...extraCandidates,
    {
      at: systemMailboxWake.executionClass === "model_free"
        ? systemMailboxWake.at
        : null,
      reason: systemMailboxWake.executionClass === "model_free"
        ? systemMailboxWake.reason
        : null,
    },
    {
      at: input.mailboxImportRetryAt ?? null,
      reason: input.mailboxImportRetryAt ? "mailbox" : null,
    },
    outboxWake,
  ]);
  const assistantWake = selectEarliestHostedRuntimeWake([
    outboxWake,
    budgeted(systemMailboxWakes.defaultOwned),
    {
      at: pendingAssistantInputWakeAt,
      reason: pendingAssistantInputWakeAt ? HOSTED_ASSISTANT_WAKE_REASON : null,
    },
    budgeted({
      at: providerCleanupWakeAt,
      reason: providerCleanupWakeAt ? HOSTED_ASSISTANT_WAKE_REASON : null,
      autonomous: true,
    }),
    budgeted({
      at: assistantCronWake.at,
      reason: assistantCronWake.reason,
      autonomous: true,
    }),
    ...extraCandidates.filter((candidate) =>
      hostedRuntimeWakeReasonUsesAssistantPhase(candidate?.reason ?? null)
    ),
  ]);
  const selectedWake: HostedRuntimePendingWake = input.assistantExecutionBlocked
    ? modelFreeWake.nextWakeAt
      ? modelFreeWake
      : assistantWake
    : deviceSyncWake.nextWakeAt
      && deviceSyncWake.autonomousWakeFloorApplied !== true
    ? selectEarliestHostedRuntimeWake([
        pendingWakeAsCandidate(deviceSyncWake),
        ...extraCandidates.filter((candidate) =>
          !hostedRuntimeWakeReasonUsesAssistantPhase(candidate?.reason ?? null)
        ),
        {
          at: systemMailboxWake.executionClass === "model_free"
            ? systemMailboxWake.at
            : null,
          reason: systemMailboxWake.executionClass === "model_free"
            ? systemMailboxWake.reason
            : null,
        },
        createHostedRuntimeWakeCandidate(
          input.mailboxImportRetryAt ?? null,
          "mailbox",
        ),
      ])
    : (() => {
        const foregroundCandidates = [
          outboxWake,
          createHostedRuntimeWakeCandidate(
            pendingAssistantInputWakeAt,
            HOSTED_ASSISTANT_WAKE_REASON,
          ),
        ];
        const selected = selectHostedRuntimeOwnerWakeCandidate({
          backgroundCandidates: [
            pendingWakeAsCandidate(assistantWake),
            ...extraCandidates,
            createHostedRuntimeWakeCandidate(
              input.mailboxImportRetryAt ?? null,
              "mailbox",
            ),
          ],
          foregroundCandidates,
          nowMs: input.nowMs,
          systemMailboxWake,
        });
        return selectedCandidateAsPendingWake(selected);
      })();
  return {
    assistantCronWakeAt: assistantCronWake.at,
    assistantCronDueNow: assistantCronWake.dueNow,
    nextDefaultProcessingWakeAt: assistantWake.nextWakeAt,
    nextDefaultProcessingWakeReason: assistantWake.nextWakeReason,
    nextDefaultProcessingWakeAutonomous: assistantWake.autonomous === true,
    nextDefaultProcessingWakeFloorApplied:
      assistantWake.autonomousWakeFloorApplied === true,
    systemMailboxWakeAt: systemMailboxWake.at,
    systemMailboxWakeReason: systemMailboxWake.reason,
    ...selectedWake,
  };
}

async function resolveHostedRuntimeStatusCheckpointWakes(input: {
  assistantExecutionBlocked: boolean;
  autonomousWakeWindow: HostedAutonomousWakeWindow;
  checkpointNow: string;
  checkpointNowMs: number;
  operatorHomeRoot: string;
  requestedNextWakeAt: string | null;
  requestedNextWakeReason: string | null;
  requestedNextWakeAutonomous: boolean;
  runtimeEnv: Readonly<Record<string, string>>;
  systemMailboxState?: HostedSystemMailboxState;
  vaultRoot: string;
}) {
  const systemMailboxWakes = await resolveHostedSystemMailboxWakeCandidates({
    assistantExecutionBlocked: input.assistantExecutionBlocked,
    ...(input.assistantExecutionBlocked
      ? { allowedRouteActions: ["run-assistant-ask"] as const }
      : {}),
    now: () => input.checkpointNow,
    ...(input.systemMailboxState ? { state: input.systemMailboxState } : {}),
    vaultRoot: input.vaultRoot,
  });
  const defaultProcessingWake =
    await resolveHostedSystemMailboxProcessingModeWake({
      assistantExecutionBlocked: input.assistantExecutionBlocked,
      autonomousWakeWindow: input.autonomousWakeWindow,
      extraCandidates: [
        createHostedRuntimeWakeCandidate(
          input.requestedNextWakeAt,
          input.requestedNextWakeReason,
          input.requestedNextWakeAutonomous
            || input.requestedNextWakeReason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
        ),
      ],
      mailboxImportRetryAt: null,
      nowMs: input.checkpointNowMs,
      operatorHomeRoot: input.operatorHomeRoot,
      runtimeEnv: input.runtimeEnv,
      systemMailboxWakes,
      vaultRoot: input.vaultRoot,
    });
  const requestedCheckpointWake = createHostedRuntimeWakeCandidate(
    input.requestedNextWakeAt,
    input.requestedNextWakeReason,
    input.requestedNextWakeAutonomous
      || input.requestedNextWakeReason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
  );
  const budgetedRequestedCheckpointWake = floorHostedAutonomousWakeCandidate({
    candidate: requestedCheckpointWake,
    nowMs: input.checkpointNowMs,
    window: input.autonomousWakeWindow,
  });
  const systemMailboxWake = systemMailboxWakes.next;
  const budgetedSystemMailboxWakeCandidate = floorHostedAutonomousWakeCandidate({
    candidate: {
      ...systemMailboxWake,
      ...(systemMailboxWake.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
        ? { autonomous: true as const }
        : {}),
    },
    nowMs: input.checkpointNowMs,
    window: input.autonomousWakeWindow,
  });
  const budgetedSystemMailboxWake: HostedSystemMailboxWakeCandidate = {
    ...systemMailboxWake,
    ...(budgetedSystemMailboxWakeCandidate ?? {}),
  };
  const checkpointProcessingWake = input.assistantExecutionBlocked
    ? selectHostedRuntimeWakeCandidate([
        budgetedRequestedCheckpointWake,
        budgetedSystemMailboxWake,
      ])
    : selectHostedRuntimeOwnerWakeCandidate({
        backgroundCandidates: [
          !budgetedRequestedCheckpointWake?.autonomous
          && hostedRuntimeWakeReasonUsesAssistantPhase(
              budgetedRequestedCheckpointWake?.reason ?? null,
            )
            ? null
            : budgetedRequestedCheckpointWake,
        ],
        foregroundCandidates: [
          !budgetedRequestedCheckpointWake?.autonomous
          && hostedRuntimeWakeReasonUsesAssistantPhase(
              budgetedRequestedCheckpointWake?.reason ?? null,
            )
            ? budgetedRequestedCheckpointWake
            : null,
        ],
        nowMs: input.checkpointNowMs,
        systemMailboxWake: budgetedSystemMailboxWake,
      });
  return {
    checkpointProcessingWake: {
      nextWakeAt: checkpointProcessingWake.at,
      nextWakeReason: checkpointProcessingWake.reason,
      ...(checkpointProcessingWake.autonomous
        ? { autonomous: true as const }
        : {}),
      ...(checkpointProcessingWake.autonomousWakeFloorApplied
        ? { autonomousWakeFloorApplied: true as const }
        : {}),
    },
    defaultProcessingWake,
  };
}

async function resolveHostedIdleBoundarySystemMailboxWake(input: {
  vaultRoot: string;
}) {
  const allRouteWakes = await resolveHostedSystemMailboxWakeCandidates({
    vaultRoot: input.vaultRoot,
  });
  if (
    allRouteWakes.next.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
    && allRouteWakes.next.executionClass !== "default_owned"
  ) {
    return allRouteWakes.next;
  }
  return await resolveHostedSystemMailboxNextWakeCandidate({
    allowedRouteActions: ["run-assistant-ask"],
    vaultRoot: input.vaultRoot,
  });
}

function hostedSystemMailboxCheckpointPreparationNeedsCheckpoint(
  preparation: HostedSystemMailboxCheckpointPreparation | null,
): boolean {
  if (!preparation || preparation.status === "preempted") {
    return false;
  }
  return preparation.status !== "recording"
    || preparation.checkpointRequired;
}

function mailboxHasSuccessorAfterRemoval(
  state: HostedSystemMailboxState,
  preparedItemId: string,
): boolean {
  return state.pending.length > 0 && !state.pending.some((item) => item.itemId === preparedItemId);
}

function readHostedSystemMailboxCheckpointPreparationRecordItem(
  preparation: HostedSystemMailboxCheckpointPreparation | null,
): HostedSystemMailboxCheckpointPreparationRecordItem | null {
  return preparation && "item" in preparation ? preparation.item : null;
}

function exactSystemMailboxDeliveryKey(item: HostedSystemMailboxCheckpointPreparationRecordItem): string {
  const wake = item.wake;
  return wake.kind === "assistant.notification.requested" ? wake.notification.deliveryIdempotencyKey ?? "" : "";
}

function resolveHostedSystemMailboxCheckpointPreparationWake(
  preparation: HostedSystemMailboxCheckpointPreparation | null,
): HostedRuntimeWakeCandidate | null {
  if (preparation?.status === "processed") {
    return createHostedRuntimeWakeCandidate(
      preparation.metrics.nextWakeAt ?? null,
      isHostedSystemMailboxModelFreeExactNotificationItem(preparation.item)
        && (preparation.metrics.deliveryIntentIds?.length ?? 0) > 0
        ? HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON
        : preparation.metrics.nextWakeReason ?? null,
    );
  }
  if (preparation?.status !== "retryable_failed") {
    return null;
  }
  return createHostedRuntimeWakeCandidate(
    preparation.nextWakeAt,
    preparation.nextWakeReason,
  );
}

function hostedSystemMailboxWakeChangedFromWorkspace(input: {
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  workspace: HostedWorkspaceState | null;
}): boolean {
  if (input.nextWakeReason === input.workspace?.nextWakeReason
    && hostedRuntimeWakeIsDue(input.nextWakeAt)
    && hostedRuntimeWakeIsDue(input.workspace.nextWakeAt ?? null)) return false;
  return buildHostedRuntimeWakeKey(input)
    !== buildHostedRuntimeWakeKey({
      nextWakeAt: input.workspace?.nextWakeAt ?? null,
      nextWakeReason: input.workspace?.nextWakeReason ?? null,
    });
}

export class HostedRuntimeCheckpointInterruptedByWakeError extends Error {
  readonly code = "runtime_wake_during_checkpoint";
  readonly checkpointConflictReason: "foreground_pending" | null;
  readonly notification: RuntimeWakeNotification | null;

  constructor(input: {
    checkpointConflictReason?: "foreground_pending" | null;
    message?: string;
    notification?: RuntimeWakeNotification | null;
  } = {}) {
    super(input.message ?? "Hosted runtime checkpoint was interrupted by a pending runtime wake.");
    this.name = "HostedRuntimeCheckpointInterruptedByWakeError";
    this.checkpointConflictReason = input.checkpointConflictReason ?? null;
    this.notification = input.notification ?? null;
  }
}

function isHostedRuntimeCheckpointSupersededByWorkspaceProgress(
  error: unknown,
): boolean {
  if (
    !(error instanceof HostedRuntimeBridgeCheckpointLeaseError)
    || error.code !== "stale_workspace_version"
  ) {
    return false;
  }

  switch (error.stage) {
    case "before_snapshot":
    case "before_bundle_write":
    case "before_direct_r2_put":
    case "before_web_checkpoint":
      return true;
    case "after_web_checkpoint":
      return false;
  }
}

function shouldPreemptHostedSystemMailboxExactDelivery(input: {
  assistantCronDueNow: boolean;
  assistantExecutionBlocked: boolean;
  checkpointReportedConversationInputAhead: boolean;
  deviceSyncDirtyRecordReady: boolean;
  foregroundWakeBeforeExactDelivery: boolean;
  hostAbortObserved: boolean;
  ownsExactModelFreeDelivery: boolean;
}): boolean {
  return (
    !input.assistantExecutionBlocked
    && input.assistantCronDueNow
    && !input.deviceSyncDirtyRecordReady
  )
    || input.hostAbortObserved
    || (
      input.checkpointReportedConversationInputAhead
      && input.ownsExactModelFreeDelivery
    )
    || input.foregroundWakeBeforeExactDelivery;
}

function resolveHostedSystemMailboxProjectionMode(
  item: HostedSystemMailboxPendingItem,
): HostedVaultShareProjectionMode | undefined {
  if (
    item.postCheckpointRecord?.kind !== "vault-share.projection"
    || item.wake.kind !== "runtime.maintenance-requested"
  ) {
    return undefined;
  }
  return HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE;
}

function readHostedFetchTransportDiagnosticsForLog(
  diagnostics: HostedWorkspaceRuntimeJobOptions["fetchTransportDiagnostics"],
): HostedRuntimeRedactedObject {
  try {
    return diagnostics?.read() ?? {};
  } catch {
    return {};
  }
}

export async function runHostedWorkspaceRuntimeJobInProcess(
  input: HostedAssistantWorkspaceRuntimeJobInput,
  options: HostedWorkspaceRuntimeJobOptions,
): Promise<HostedWorkspaceInvocationResult> {
  // Restore preparation can precede this invocation and owns its receipt-replay
  // scope. Once adopted, every invocation lane shares the restored materializer.
  let materialize: HostedWorkspaceArtifactMaterializer | undefined;
  const mealMediaBudget = createHostedMealMediaBudget();
  const autonomousWakeDiagnostic = { applied: false, shortWakeCount: 0 };
  const result = await withIntegrationIngestMaterializer(
    options.vaultRoot,
    async (paths) => { await materialize?.(paths); },
    () => runHostedWorkspaceRuntimeJobInProcessImpl(input, options, (restoredMaterializer) => {
      materialize = restoredMaterializer;
    }, mealMediaBudget, autonomousWakeDiagnostic),
  );
  const runtimeReleaseSha = options.runtimeIssueProvenance?.releaseSha ?? null;
  void writeHostedRuntimeLogBestEffort({
    entry: {
      attemptId: input.request.attemptId,
      component: "runtime",
      eventCode: "runtime.invocation_finished",
      level: "info",
      phase: "invoke",
      redactedJson: {
        hostedMailboxSystemFirstPendingDiagnostics:
          readHostedSystemMailboxFirstPendingDiagnostics(
            result.redactedStatus?.hostedMailboxSystemFirstPendingDiagnostics,
          ),
        hostedMailboxSystemFirstPendingClassifierFailures:
          readHostedRuntimeProgressClassifierFailuresForLog(
            result.redactedStatus ?? null,
          ),
        hostedMailboxSystemFirstPendingSeq:
          readHostedRuntimeProgressSequenceForLog(
            result.redactedStatus ?? null,
            "hostedMailboxSystemFirstPendingSeq",
          ),
        hostedMailboxSystemHandledThroughSeq:
          readHostedRuntimeProgressSequenceForLog(
            result.redactedStatus ?? null,
            "hostedMailboxSystemHandledThroughSeq",
          ),
        hostedMailboxSystemImportedSeq:
          readHostedRuntimeProgressSequenceForLog(
            result.redactedStatus ?? null,
            "hostedMailboxSystemImportedSeq",
          ),
        ...(mealMediaBudget.pending === null ? {} : {
          mealFullPhotosRetired: mealMediaBudget.fullPhotosRetired,
          mealThumbnailUploadsCompleted: mealMediaBudget.uploaded,
          mealThumbnailUploadsPending: mealMediaBudget.pending,
        }),
        invocationStatus: result.status,
        nextWakeAt: result.nextWakeAt ?? null,
        nextWakeReason: result.nextWakeReason ?? null,
        ...(autonomousWakeDiagnostic.applied
          ? {
              autonomousWakeFloorApplied: true,
              autonomousShortWakeCount: autonomousWakeDiagnostic.shortWakeCount,
            }
          : {}),
        processingMode: input.request.processingMode ?? "default",
        runtimeReleaseSha:
          runtimeReleaseSha && /^[0-9a-f]{40}$/u.test(runtimeReleaseSha)
            ? runtimeReleaseSha
            : null,
        ...readHostedFetchTransportDiagnosticsForLog(options.fetchTransportDiagnostics),
      },
    },
    platform: options.platform,
  });
  return result;
}

function readHostedRuntimeProgressSequenceForLog(
  status: HostedRuntimeRedactedJson | null,
  key:
    | "hostedMailboxSystemFirstPendingSeq"
    | "hostedMailboxSystemHandledThroughSeq"
    | "hostedMailboxSystemImportedSeq",
): string | null {
  const value = status?.[key];
  return typeof value === "string" && /^(?:0|[1-9]\d*)$/u.test(value)
    ? value
    : null;
}

function readHostedRuntimeProgressClassifierFailuresForLog(
  status: HostedRuntimeRedactedJson | null,
): string[] | null {
  const value = status?.hostedMailboxSystemFirstPendingClassifierFailures;
  if (
    !Array.isArray(value)
    || value.length !== 1
    || !value.every(isHostedSystemMailboxFirstPendingClassifierFailure)
  ) {
    return null;
  }
  return value.map((item) => String(item));
}

function buildInvocationBaseRuntimeEnv(
  runtime: ReturnType<typeof normalizeHostedAssistantRuntimeConfig>,
  astraAllowed: boolean | undefined,
  priorityUntil: string | undefined,
): Record<string, string> {
  const imageCodexModelCatalogJson = resolveHostedCodexModelCatalogPath({
    imageCatalogPath: process.env[HOSTED_RUNTIME_CODEX_MODEL_CATALOG_JSON_ENV],
    astraAllowed,
  });
  const imageHealthCommonsPackageRoot =
    process.env["MURPH_HEALTH_COMMONS_PACKAGE_ROOT"]?.trim();
  const baseRuntimeEnv = {
    ...projectHostedRuntimeTrustStoreEnv(process.env),
    ...runtime.forwardedEnv,
    ...runtime.userEnv,
    ...(priorityUntil ? { [HOSTED_ASSISTANT_PRIORITY_UNTIL_ENV]: priorityUntil } : {}),
    ...(isMurphAndroidAppEnabled(runtime.platformEnv)
      ? { [MURPH_ANDROID_APP_ENABLED_ENV]: "1" }
      : {}),
    ...(imageCodexModelCatalogJson
      ? { [HOSTED_RUNTIME_CODEX_MODEL_CATALOG_JSON_ENV]: imageCodexModelCatalogJson }
      : {}),
    ...(imageHealthCommonsPackageRoot
      ? { MURPH_HEALTH_COMMONS_PACKAGE_ROOT: imageHealthCommonsPackageRoot }
      : {}),
  };
  return baseRuntimeEnv;
}

async function runHostedWorkspaceRuntimeJobInProcessImpl(
  input: HostedAssistantWorkspaceRuntimeJobInput,
  options: HostedWorkspaceRuntimeJobOptions,
  adoptMaterializer: (materialize: HostedWorkspaceArtifactMaterializer) => void,
  mealMediaBudget: HostedMealMediaBudget,
  autonomousWakeDiagnostic: { applied: boolean; shortWakeCount: number },
): Promise<HostedWorkspaceInvocationResult> {
  const runtime = normalizeHostedAssistantRuntimeConfig(input.runtime, options.platform);
  const mailboxPort = runtime.platform.mailboxPort ?? null;
  const workspacePort = runtime.platform.workspacePort ?? null;
  if (!workspacePort) {
    throw new TypeError("Hosted workspace runtime job workspace port must be injected.");
  }

  if (typeof workspacePort.read !== "function") {
    throw new TypeError("Hosted workspace runtime job workspace port must support read.");
  }

  if (!mailboxPort) {
    throw new TypeError("Hosted workspace runtime job mailbox port must be injected.");
  }

  assertHostedWorkspaceRuntimeBudgetSupported(input.request.budget?.maxRuntimeMs);

  const runtimeAbortController = new AbortController();
  const hostAbortSignal = options.signal ?? null;
  let hostAbortReason: unknown = null;
  let hostAbortObserved = false;
  let canonicalWritePersistenceDepth = 0;
  let hostAbortDuringCanonicalWritePersistence = false;
  const abortRuntimeFromObservedHostAbort = () => {
    if (runtimeAbortController.signal.aborted || !hostAbortObserved) {
      return;
    }
    runtimeAbortController.abort(hostAbortReason);
  };
  const withCanonicalWritePersistence = async <T>(
    run: () => Promise<T>,
  ): Promise<T> => {
    canonicalWritePersistenceDepth += 1;
    try {
      return await run();
    } finally {
      canonicalWritePersistenceDepth -= 1;
      if (canonicalWritePersistenceDepth === 0) {
        abortRuntimeFromObservedHostAbort();
      }
    }
  };
  const abortFromHost = () => {
    if (!hostAbortSignal || runtimeAbortController.signal.aborted) {
      return;
    }
    hostAbortReason = readHostedRuntimeAbortReason(hostAbortSignal);
    hostAbortObserved = true;
    if (canonicalWritePersistenceDepth > 0) {
      hostAbortDuringCanonicalWritePersistence = true;
      return;
    }
    abortRuntimeFromObservedHostAbort();
  };
  if (hostAbortSignal?.aborted) {
    abortFromHost();
  } else {
    hostAbortSignal?.addEventListener("abort", abortFromHost, { once: true });
  }
  const requestId = `hosted-workspace-invocation:${input.request.attemptId}`;
  const runtimeLogContext = {
    attemptId: input.request.attemptId,
    leaseGeneration: input.request.leaseGeneration,
    workspaceVersion: input.request.workspaceVersion,
  };
  const assertRuntimeNotAborted = () => {
    if (runtimeAbortController.signal.aborted) {
      throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
    }
  };
  const guardedPlatform = createAbortGuardedHostedRuntimePlatform(
    runtime.platform,
    assertRuntimeNotAborted,
  );
  const guardedRuntime = {
    ...runtime,
    platform: guardedPlatform,
  };
  type OwnedVaultShareProjection = {
    promise: Promise<HostedVaultShareProjectionOfferResult>;
  };
  let pendingOwnedVaultShareProjection: OwnedVaultShareProjection | null = null;
  const startOwnedVaultShareProjection = (
    projectionInput: Pick<Parameters<typeof projectHostedVaultShareCheckpoint>[0],
      "workspace" | "vaultRoot" | "vaultSharePort" | "projectionMode">,
  ): OwnedVaultShareProjection["promise"] => {
    if (pendingOwnedVaultShareProjection) {
      throw new Error("Hosted vault-share projection already has an invocation owner.");
    }
    const projection = projectHostedVaultShareCheckpoint({
      ...projectionInput,
      snapshotPort: guardedRuntime.platform.workspaceSnapshotPort,
      signal: options.shutdownSignal
        ? AbortSignal.any([runtimeAbortController.signal, options.shutdownSignal])
        : runtimeAbortController.signal,
      shouldStop: () => hostAbortObserved
        || runtimeAbortController.signal.aborted
        || options.shutdownSignal?.aborted === true,
    });
    const owner: OwnedVaultShareProjection = { promise: projection };
    pendingOwnedVaultShareProjection = owner;
    const settled = () => {
      if (pendingOwnedVaultShareProjection === owner) pendingOwnedVaultShareProjection = null;
    };
    void projection.then(settled, settled);
    return projection;
  };
  const drainOwnedVaultShareProjection = async (): Promise<void> => {
    const owner = pendingOwnedVaultShareProjection;
    if (!owner) {
      return;
    }
    await owner.promise.catch(() => undefined);
    if (pendingOwnedVaultShareProjection === owner) {
      pendingOwnedVaultShareProjection = null;
    }
  };
  const guardedMailboxPort = guardedRuntime.platform.mailboxPort ?? mailboxPort;
  const guardedWorkspacePort = guardedRuntime.platform.workspacePort ?? workspacePort;
  let systemWork: ReturnType<typeof createHostedWorkspaceSystemWork> | null = null;
  let deviceImportAdmissionOpenedAt: number | null = null;
  let detachedAssistantAskController: HostedDetachedAssistantAskController | null = null;
  let clinicalEnrichmentController: HostedClinicalEnrichmentController | null = null;
  // Only an invocation whose clinical work ran may continue it after a checkpoint.
  let clinicalEnrichmentWorkObserved = false;
  let clinicalSyncWorkObserved = false;
  let clinicalSyncContinuationsWithoutProgress = 0;
  let exactDetachedAssistantAskCompletion: Promise<void> | null = null;
  let startExactDetachedAssistantAsk: (() => Promise<void>) | null = null;
  let ordinaryConsentedAssistantAskSelected = false;
  let selectedSystemMailboxOwnerItem: HostedSystemMailboxPendingItem | null = null;
  let imageGenerationController: HostedImageGenerationController | null = null;
  let pauseDetachedAssistantAskBeforeWorkspaceBoundary = async (): Promise<void> => undefined;
  let closeDetachedAssistantAskBeforeWorkspaceRelease = async (): Promise<void> => undefined;
  const pauseDetachedAssistantAskOnRuntimeAbort = () => {
    detachedAssistantAskController?.requestPauseAndRequeue();
    clinicalEnrichmentController?.requestPauseAndRequeue();
  };
  runtimeAbortController.signal.addEventListener(
    "abort",
    pauseDetachedAssistantAskOnRuntimeAbort,
    { once: true },
  );
  options.shutdownSignal?.addEventListener(
    "abort",
    pauseDetachedAssistantAskOnRuntimeAbort,
    { once: true },
  );
  let codexProcessPreparationStart:
    | Promise<HostedCodexAssistantProcessPreparation | null>
    | null = null;
  let startCodexProcessPreparationForConversation:
    | ((channel: HostedExecutionConversationMessageChannel) => void)
    | null = null;
  let invocationAssistantTarget: AssistantModelTarget | null = null;
  const settleCodexProcessPreparation = async (): Promise<void> => {
    startCodexProcessPreparationForConversation = null;
    const started = codexProcessPreparationStart ?? Promise.resolve(null);
    codexProcessPreparationStart ??= started;
    const preparation = await started;
    await preparation?.cancelPending();
    if (codexProcessPreparationStart === started) {
      codexProcessPreparationStart = Promise.resolve(null);
    }
  };
  let latestCheckpointSnapshotCleanForWarmReuse = false;
  const createAbortGuardedCheckpointSnapshot: HostedWorkspaceSnapshotCheckpointBuilder =
    async (snapshotInput, context) => {
      await settleCodexProcessPreparation();
      await pauseDetachedAssistantAskBeforeWorkspaceBoundary();
      assertRuntimeNotAborted();
      const checkpointSignal = context?.signal
        ? AbortSignal.any([context.signal, runtimeAbortController.signal])
        : runtimeAbortController.signal;
      const snapshot = await options.createCheckpointSnapshot(snapshotInput, {
        signal: checkpointSignal,
      });
      assertRuntimeNotAborted();
      latestCheckpointSnapshotCleanForWarmReuse =
        snapshot.localWorkspaceCleanForWarmReuse === true;
      return snapshot;
    };
  let phaseLogger: HostedRuntimePhaseLogger | null =
    options.preparedWorkspaceRestore?.phaseLogger ?? null;
  const pendingDeferredUsageCaptures = new Set<HostedWorkspaceRunnerDeferredUsageCapture>();
  const pendingLocalWorkspaceMutationCompletions = new Set<Promise<void>>();
  const pendingMailboxPostCheckpointEffectCompletions = new Set<Promise<void>>();
  const trackCompletion = (
    pendingCompletions: Set<Promise<void>>,
    completion: Promise<void> | null,
  ): void => {
    if (completion === null) {
      return;
    }

    pendingCompletions.add(completion);
    void completion.finally(() => {
      pendingCompletions.delete(completion);
    });
  };
  const trackDeferredUsageCapture = (
    capture: HostedWorkspaceRunnerDeferredUsageCapture,
  ): void => {
    pendingDeferredUsageCaptures.add(capture);
    void capture.completion.finally(() => {
      pendingDeferredUsageCaptures.delete(capture);
    });
    trackHostedRuntimeDeferredUsageCapture(capture);
  };
  const trackMailboxPostCheckpointEffects = (completion: Promise<void> | null): void => {
    trackCompletion(pendingMailboxPostCheckpointEffectCompletions, completion);
  };
  const trackLocalWorkspaceMutationCompletion = (completion: Promise<void> | null): void => {
    trackCompletion(pendingLocalWorkspaceMutationCompletions, completion);
  };
  const drainDeferredUsageBestEffort = async (): Promise<void> => {
    await Promise.allSettled(
      [...pendingDeferredUsageCaptures].map((capture) => capture.completion),
    );
  };
  const drainLocalWorkspaceMutationsBestEffort = async (): Promise<void> => {
    await Promise.allSettled([...pendingLocalWorkspaceMutationCompletions]);
  };

  try {
    const workspaceRestorePreparation = options.preparedWorkspaceRestore
      ?? startHostedWorkspaceRestorePreparation({
        job: input,
        platform: runtime.platform,
        signal: runtimeAbortController.signal,
        vaultRoot: options.vaultRoot,
      });
    workspaceRestorePreparation.adoptRuntimeAbortGuard({
      assertLive: assertRuntimeNotAborted,
      job: input,
      vaultRoot: options.vaultRoot,
    });
    const activePhaseLogger = workspaceRestorePreparation.phaseLogger;
    phaseLogger = activePhaseLogger;
    const emitPhaseLog = activePhaseLogger.emit;
    const runtimePhaseStartedAt = workspaceRestorePreparation.runtimePhaseStartedAt;
    const invocationOrchestrationLatencySeed = createHostedRuntimeOrchestrationLatencySeed(
      readHostedRuntimeInvocationOrchestrationLatencyDiagnostics(options.latencyMilestones),
    );
    const baseLatencyMilestones =
      withoutHostedRuntimeInvocationOrchestrationLatencyDiagnostics(options.latencyMilestones);
    const initialAssistantInputLatencyMilestones: HostedRuntimeLatencyTraceStagedMilestones = {
      ...(baseLatencyMilestones ?? {}),
      runtimePhaseStartedAt,
    };
    const mailboxBudget = createHostedWorkspaceMailboxImportBudget(
      input.request.budget?.maxMailboxItems,
    );
    const mailboxBudgetExhausted = () => mailboxBudget.exhausted;
    let preCheckpointExternalCompletionImported = false;
    let foregroundPriorityWorkOrdinal = 0;
    let latestOpaqueForegroundPriorityWorkOrdinal = 0;
    const unresolvedForegroundConversationInputOrdinals = new Map<
      string,
      number
    >();
    const observedForegroundConversationInputIds = new Set<string>();
    const acceptedForegroundConversationInputIds = new Set<string>();
    const recordForegroundPriorityWork = (
      assistantInputId?: string,
    ): void => {
      foregroundPriorityWorkOrdinal += 1;
      if (assistantInputId) {
        unresolvedForegroundConversationInputOrdinals.set(
          assistantInputId,
          foregroundPriorityWorkOrdinal,
        );
        return;
      }
      latestOpaqueForegroundPriorityWorkOrdinal =
        foregroundPriorityWorkOrdinal;
    };
    const recordForegroundConversationInputsFromImport = (
      mailboxImport:
        | HostedWorkspaceRunnerInput["initialMailboxImport"]
        | null
        | undefined,
    ): void => {
      const importResult = mailboxImport?.importResult;
      const conversationImportedCount =
        importResult?.conversationImportedCount ?? 0;
      if (conversationImportedCount <= 0) {
        return;
      }
      const assistantInputIds = importResult?.assistantInputIds ?? [];
      if (assistantInputIds.length !== conversationImportedCount) {
        recordForegroundPriorityWork();
        return;
      }
      for (const assistantInputId of assistantInputIds) {
        if (observedForegroundConversationInputIds.has(assistantInputId)) {
          continue;
        }
        observedForegroundConversationInputIds.add(assistantInputId);
        recordForegroundPriorityWork(assistantInputId);
      }
    };
    const hasForegroundPriorityWorkAfter = (ordinal: number): boolean =>
      latestOpaqueForegroundPriorityWorkOrdinal > ordinal
      || [...unresolvedForegroundConversationInputOrdinals.values()].some(
        (inputOrdinal) => inputOrdinal > ordinal,
      );
    let deviceSyncMessagingReturnTarget: HostedRuntimeDeviceSyncMessagingReturnTarget | null =
      null;
    let restoredMaterializer: HostedWorkspaceArtifactMaterializer | null = null;
    const createMailboxImportContext = (
      context: HostedWorkspaceRunnerMailboxImportContext | undefined,
    ): HostedWorkspaceRuntimeJobImportContext => ({
      assistantBootstrap: context?.assistantBootstrap ?? null,
      materializeWorkspaceArtifacts: async (paths, materializeOptions) => {
        if (!restoredMaterializer) throw new Error("Hosted workspace is not restored yet.");
        return await restoredMaterializer(paths, materializeOptions);
      },
      providerFetch: guardedPlatform.providerFetch ?? null,
      ...(invocationAssistantTarget
        ? { assistantTarget: invocationAssistantTarget }
        : {}),
      ...(context?.assistantAskRequestTargetKind
        ? { assistantAskRequestTargetKind: context.assistantAskRequestTargetKind }
        : {}),
      recordMessagingReturnTarget: (target) => {
        deviceSyncMessagingReturnTarget = target;
      },
      latencyMilestones: mergeHostedRuntimeLatencyTraceStagedMilestones(
        initialAssistantInputLatencyMilestones,
        context?.latencyMilestones ?? null,
      ),
      onConversationActivityObserved: options.onConversationActivityObserved,
      onConversationInputStaged: (channel) => {
        const notifyConversationInputStaged =
          context?.onConversationInputStaged
          ?? startCodexProcessPreparationForConversation;
        notifyConversationInputStaged?.(channel);
      },
      runtimeAttemptId: input.request.attemptId,
      signal: context?.signal ?? runtimeAbortController.signal,
      typingSignal: runtimeAbortController.signal,
    });
    const selectNextApprovedDetachedAssistantAskItemId = async (): Promise<
      string | null
    > => {
      if (
        runtimeAbortController.signal.aborted
        || options.shutdownSignal?.aborted === true
      ) {
        return null;
      }
      const selectedItem = findNextHostedSystemMailboxQueueItem({
        allowedRouteActions: null,
        now: new Date().toISOString(),
        state: await readHostedSystemMailboxState(restored.vaultRoot),
      });
      return selectedItem?.routeAction === "run-assistant-ask"
        && selectedItem.wake.kind === "assistant.ask.requested"
        && isHostedApprovedContinuationSystemMailboxItem(selectedItem)
        ? selectedItem.itemId
        : null;
    };
    const kickDetachedAssistantAskAfterImport = async (
      item: HostedMailboxResolvedImportItem,
      outcome: HostedMailboxItemImportOutcome,
    ): Promise<void> => {
      if (
        item.route.action === "run-assistant-ask"
        && (outcome.status === "imported" || outcome.status === "skipped")
      ) {
        const controller = detachedAssistantAskController;
        if (controller) {
          if (!ordinaryConsentedAssistantAskSelected) {
            controller.kick();
          } else if (!startExactDetachedAssistantAsk) {
            controller.kick();
          }
        }
      }
      if (
        outcome.status === "imported"
        && item.item.kind === "assistant.notification.requested"
        && isHostedPreCheckpointExternalCompletionDedupeKey(
          item.item.dedupeKey,
        )
      ) {
        preCheckpointExternalCompletionImported = true;
      }
    };
    let runtimeOwnerHandoffRequested = false;
    let latestDeviceImportAdmissionConversationSeq = 0n;
    // Lane order makes repeated prefetch/staging observations idempotent after
    // provider start. A later message can open a fresh admission window.
    const observeDeviceImportAdmissionConversation = (item: { lane: string; laneSeq: string }): void => {
      if (item.lane !== "conversation"
        || BigInt(item.laneSeq) <= latestDeviceImportAdmissionConversationSeq) return;
      latestDeviceImportAdmissionConversationSeq = BigInt(item.laneSeq);
      deviceImportAdmissionOpenedAt = Date.now();
      suspendHostedClinicalEnrichmentForForeground(clinicalEnrichmentController);
    };
    const closeDeviceImportAdmission = (): void => {
      deviceImportAdmissionOpenedAt = null;
      resumeHostedBackgroundAfterForegroundAdmission(
        clinicalEnrichmentController,
        systemWork,
      );
    };
    const importMailboxItem: HostedWorkspaceRunnerInput["importItem"] = (item, context) =>
      mailboxBudget.importItem(
        item,
        async (importItem, context) => {
          assertRuntimeNotAborted();
          observeDeviceImportAdmissionConversation(importItem.item);
          const outcome = await options.importItem(importItem, context);
          assertRuntimeNotAborted();
          await kickDetachedAssistantAskAfterImport(importItem, outcome);
          return outcome;
        },
        createMailboxImportContext(context),
      );
    const importForegroundMailboxItem: HostedWorkspaceRunnerInput["importItem"] = async (
      item,
      context,
    ) => {
      assertRuntimeNotAborted();
      observeDeviceImportAdmissionConversation(item.item);
      const outcome = await options.importItem(item, createMailboxImportContext(context));
      assertRuntimeNotAborted();
      await kickDetachedAssistantAskAfterImport(item, outcome);
      return outcome;
    };
    bindHostedWorkspaceMailboxAudioPairImports({
      prepareAudioPair: options.importItem.importAudioPair,
      assertRuntimeNotAborted, createMailboxImportContext, mailboxBudget,
      importForegroundMailboxItem, importMailboxItem,
      observeConversation: observeDeviceImportAdmissionConversation,
    });
    const {
      initialMailboxPrefetch,
      restored,
      workspaceRead,
      workspaceRestoreDoneAt,
    } = await workspaceRestorePreparation.promise;
    adoptMaterializer(restored.materializeWorkspaceArtifacts);
    restoredMaterializer = restored.materializeWorkspaceArtifacts;
    assertRuntimeNotAborted();
    initialAssistantInputLatencyMilestones.workspaceRestoreDoneAt = workspaceRestoreDoneAt;
    // Attach the in-memory cold-start phase breakdown to the SAME staged-milestone
    // object already passed to the assistant_input_staged event. No new request,
    // await, or I/O: restore timings were returned in-memory by the restore call,
    // and the boot.nodeStartupMs (if any) rode in via options.latencyMilestones.
    initialAssistantInputLatencyMilestones.phaseBreakdown =
      mergeHostedRuntimeLatencyPhaseBreakdown(
        initialAssistantInputLatencyMilestones.phaseBreakdown ?? null,
        {
          schemaVersion: 1,
          ...(restored.restoreTiming ? { restore: restored.restoreTiming } : {}),
          boot: {
            restoreWasCold: restored.restoreWasCold,
          },
        },
      ) ?? {
        schemaVersion: 1,
        boot: {
          restoreWasCold: restored.restoreWasCold,
        },
      };
    assertRuntimeNotAborted();
    let activeWorkspace = workspaceRead.workspace;
    const hostedVaultStartupPreparation = await prepareHostedVaultAndRecoverSystemMailbox({
      assertRuntimeNotAborted,
      checkpointedSystemHandledThrough: readCheckpointedSystemHandledThrough(activeWorkspace),
      vaultRoot: restored.vaultRoot,
    });
    assertRuntimeNotAborted();
    let pendingCanonicalReceiptCount = restored.canonicalWriteReceiptCount;
    // A restored log's metadata size is unknown until this invocation appends.
    let pendingCanonicalReceiptBytes: number | null = null;
    let receiptCapacityBlocksDueNonClinicalSystemWork = false;
    const canonicalWriteReceiptLogBlocksBackgroundMaintenance = (): boolean =>
      pendingCanonicalReceiptCount
        >= HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD;
    // Clinical apply and retrieval alone admit writes past the first compaction boundary.
    const clinicalReceiptCapacityExhausted = (): boolean =>
      hostedCanonicalWriteReceiptLogBlocksBackgroundWrites({
        entryCount: pendingCanonicalReceiptCount,
        pendingReceiptBytes: pendingCanonicalReceiptBytes,
      });
    const recordCanonicalReceiptLog = (entryCount: number, pendingReceiptBytes: number): void => {
      if (entryCount > pendingCanonicalReceiptCount) {
        clinicalSyncContinuationsWithoutProgress = 0;
      }
      pendingCanonicalReceiptCount = entryCount;
      pendingCanonicalReceiptBytes = pendingReceiptBytes;
    };
    const clearPendingCanonicalReceiptCount = (): void => {
      pendingCanonicalReceiptCount = 0;
      pendingCanonicalReceiptBytes = 0;
      receiptCapacityBlocksDueNonClinicalSystemWork = false;
    };
    const canonicalWriteReceiptRecoveryFailed =
      restored.canonicalWriteReceiptRecoveryFailed;
    if (activeWorkspace && canonicalWriteReceiptRecoveryFailed) {
      activeWorkspace = {
        ...activeWorkspace,
        redactedStatus: omitHostedCanonicalWriteReceiptLogStatusFields(
          activeWorkspace.redactedStatus,
        ),
      };
    }
    const pendingCanonicalReceiptRecoveryWake = readHostedCanonicalWriteReceiptRecoveryWake(
      activeWorkspace?.redactedStatus ?? null,
    );
    if (
      pendingCanonicalReceiptRecoveryWake
      && pendingCanonicalReceiptCount
        < HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD
    ) {
      throw new Error(
        "Hosted canonical write receipt recovery requires a receipt log at the background admission boundary.",
      );
    }

    if (!guardedMailboxPort) {
      throw new TypeError("Hosted workspace runtime job mailbox port must be injected.");
    }
    const checkpointRequestBuilder = createHostedWorkspaceSnapshotCheckpointRequestBuilder({
      workspace: activeWorkspace,
      createSnapshot: createAbortGuardedCheckpointSnapshot,
      metadata: {
        attemptId: input.request.attemptId,
        currentSnapshotRef: null,
        expectedWorkspaceVersion: input.request.workspaceVersion,
        leaseGeneration: input.request.leaseGeneration,
      },
    });
    const readExpectedWorkspaceVersion = () =>
      checkpointRequestBuilder.latestWorkspace()?.version ?? input.request.workspaceVersion;
    const startingDefaultWakeKey = buildHostedRuntimeWakeKey({
      nextWakeAt: workspaceRead.workspace?.nextWakeAt ?? null,
      nextWakeReason: workspaceRead.workspace?.nextWakeReason ?? null,
    });
    const baseRuntimeEnv = buildInvocationBaseRuntimeEnv(
      guardedRuntime,
      workspaceRead.hostedAssistantAstraAllowed,
      workspaceRead.hostedAssistantPriorityUntil,
    );
    const systemMailboxProcessingMode =
      input.request.processingMode === "system_mailbox";
    // This marker can only suppress assistant execution. The Cloudflare
    // boundary sets it when platform policy has already made the normal
    // assistant handoff impossible. Assistant sources remain durable in the
    // vault and are re-derived when policy later wakes a default invocation.
    const assistantExecutionBlocked =
      systemMailboxProcessingMode
      && input.request.assistantExecutionBlocked === true;
    const modelFreeRouteActions = getHostedSystemMailboxModelFreeRouteActions(assistantExecutionBlocked);
    const modelFreeWakeKinds = getHostedSystemMailboxModelFreeKinds(assistantExecutionBlocked);
    let invocationRuntimeEnv = projectHostedRuntimeProcessEnvironment({
      runtimeEnv: baseRuntimeEnv,
    });
    const runnerMailboxPort = guardedMailboxPort;
    let acceptedCanonicalSystemProgressCheckpointOrdinal = 0;
    let systemMailboxProgressedSinceCheckpoint = false;
    const foregroundWorkspacePort = guardedWorkspacePort;
    let pendingRuntimeStatusPublication = Promise.resolve();
    let autonomousShortWakeRecorded = false;
    const servicedDueWakeKeys = new Set<string>();
    let memberAwaitedWorkObserved = false;
    const memberWork = createHostedPlanningWaitMemberWork();
    // Background progress rechecks a planning wait; see settleClinicalPlanning.
    const planningWaitRechecks = new Set<() => void>();
    const recheckPlanningWait = () => { for (const recheck of [...planningWaitRechecks]) recheck(); };
    const prepareAutonomousPublication = (
      checkpointWake: HostedRuntimePendingWake,
      defaultWake: Awaited<ReturnType<typeof resolveHostedSystemMailboxProcessingModeWake>>,
      status: HostedRuntimeRedactedJson,
      nowMs: number,
    ) => prepareHostedAutonomousWakePublication({
      alreadyRecorded: autonomousShortWakeRecorded,
      checkpointWake,
      defaultWake: {
        at: defaultWake.nextDefaultProcessingWakeAt,
        reason: defaultWake.nextDefaultProcessingWakeReason,
        autonomous: defaultWake.nextDefaultProcessingWakeAutonomous,
        floorApplied: defaultWake.nextDefaultProcessingWakeFloorApplied,
      },
      nowMs,
      status,
    });
    const acceptAutonomousPublication = (
      publication: ReturnType<typeof prepareHostedAutonomousWakePublication>,
    ) => {
      autonomousShortWakeRecorded ||= publication.counted;
      if (publication.floorApplied) {
        autonomousWakeDiagnostic.applied = true;
        autonomousWakeDiagnostic.shortWakeCount = publication.shortWakeCount;
      }
    };
    const checkpointRuntimeRedactedStatus = async (
      checkpointInput: HostedWorkspaceRunnerRuntimeStatusCheckpointInput,
    ): Promise<HostedWorkspaceCheckpointResponse> => {
      if (!foregroundWorkspacePort) {
        throw new TypeError("Hosted runtime redacted status checkpoint requires workspace port support.");
      }

      const publicationQueuedAt = performance.now();
      const publication = pendingRuntimeStatusPublication.then(async () => {
        const publicationStartedAt = performance.now();
        assertRuntimeNotAborted();
        const workspace = checkpointRequestBuilder.latestWorkspace() ?? checkpointInput.workspace;
        const expectedWorkspaceVersion = readExpectedWorkspaceVersion();
        const requestedCheckpointNextWakeAt = Object.hasOwn(checkpointInput, "nextWakeAt")
          ? checkpointInput.nextWakeAt ?? null
          : workspace?.nextWakeAt ?? null;
        const requestedCheckpointNextWakeReason = Object.hasOwn(
          checkpointInput,
          "nextWakeReason",
        )
          ? checkpointInput.nextWakeReason ?? null
          : workspace?.nextWakeReason ?? null;
        const checkpointNowMs = Date.now();
        const checkpointNow = new Date(checkpointNowMs).toISOString();
        const autonomousWakeWindow = readHostedAutonomousWakeWindow(
          checkpointRequestBuilder.readRedactedStatus(),
          checkpointNowMs,
        );
        const wakesStartedAt = performance.now();
        // Read watermarks before wakes (inverse of importer write order: pending
        // input / system queue first, watermarks second) so a concurrent status
        // publisher cannot publish an advanced watermark with a stale empty wake.
        const mailboxState = await readHostedMailboxImportState({
          vaultRoot: restored.vaultRoot,
        });
        const systemMailboxState = await readHostedSystemMailboxState(
          restored.vaultRoot,
        );
        const {
          checkpointProcessingWake,
          defaultProcessingWake,
        } = await resolveHostedRuntimeStatusCheckpointWakes({
          assistantExecutionBlocked,
          autonomousWakeWindow: floorWindowForMemberAwaitedWork(
            autonomousWakeWindow, memberAwaitedWorkObserved,
          ),
          checkpointNow,
          checkpointNowMs,
          operatorHomeRoot: restored.operatorHomeRoot,
          requestedNextWakeAt: requestedCheckpointNextWakeAt,
          requestedNextWakeReason: requestedCheckpointNextWakeReason,
          requestedNextWakeAutonomous: requestedWakeIsAutonomous({
              explicitlyAutonomous: checkpointInput.nextWakeAutonomous === true,
              nextWakeAt: requestedCheckpointNextWakeAt,
              nextWakeReason: requestedCheckpointNextWakeReason,
              servicedDueWakeKeys,
            }),
          runtimeEnv: invocationRuntimeEnv,
          systemMailboxState,
          vaultRoot: restored.vaultRoot,
        });
        const resolveWakesMs = Math.round(performance.now() - wakesStartedAt);
        const canonicalRuntimeCommit = checkpointInput.reason === "canonical_runtime_commit";
        const checkpointWorkspacePort = canonicalRuntimeCommit
          ? workspacePort
          : foregroundWorkspacePort;
        const progressStatusStartedAt = performance.now();
        const redactedStatus = await withHostedMailboxProgressStatus({
          assistantExecutionBlocked,
          mailboxState,
          systemMailboxState,
          workspaceVersion: (BigInt(expectedWorkspaceVersion) + 1n).toString(),
          redactedStatus: {
            ...checkpointRequestBuilder.readRedactedStatus(),
            ...(checkpointInput.canonicalWriteReceiptLogUpdated
              ? checkpointInput.redactedStatus
              : omitHostedCanonicalWriteReceiptLogStatusFields(checkpointInput.redactedStatus)),
          },
          vaultRoot: restored.vaultRoot,
        });
        const autonomousPublication = prepareAutonomousPublication(
          checkpointProcessingWake, defaultProcessingWake, redactedStatus,
          checkpointNowMs,
        );
        const progressStatusMs = Math.round(performance.now() - progressStatusStartedAt);
        const canonicalSystemProgressCommitted =
          systemMailboxProcessingMode
          && checkpointInput.reason === "canonical_runtime_commit"
          && checkpointInput.canonicalSystemProgressCommitted === true;
        systemMailboxProgressedSinceCheckpoint ||=
          canonicalSystemProgressCommitted;
        const systemMailboxProgressedForCheckpoint =
          systemMailboxProgressedSinceCheckpoint;
        const systemMailboxProgressGeneration =
          checkpointInput.systemMailboxProgressGeneration
          ?? resolveHostedSystemMailboxCheckpointProgressGeneration({
            currentGeneration:
              workspace?.systemMailboxProgressGeneration ?? null,
            progressed: systemMailboxProgressedForCheckpoint,
          });
        emitHostedExecutionStructuredLog({
          component: "runtime", phase: "checkpoint", level: "info",
          message: "Hosted status publication timing.",
          details: {
            checkpointReason: checkpointInput.reason,
            queueWaitMs: Math.round(publicationStartedAt - publicationQueuedAt),
            resolveWakesMs, progressStatusMs,
          },
        });
        const checkpointOperation = checkpointWorkspacePort.checkpoint({
          attemptId: input.request.attemptId,
          expectedWorkspaceVersion,
          inboxMediaRetentionWakeAt: selectEarliestHostedRuntimeWake([
            { at: workspace?.inboxMediaRetentionWakeAt ?? null, reason: null },
            { at: checkpointInput.workspace?.inboxMediaRetentionWakeAt ?? null, reason: null },
          ]).nextWakeAt,
          leaseGeneration: input.request.leaseGeneration,
          nextDefaultProcessingWakeAt:
            defaultProcessingWake.nextDefaultProcessingWakeAt,
          nextDefaultProcessingWakeReason:
            defaultProcessingWake.nextDefaultProcessingWakeReason,
          nextWakeAt: checkpointProcessingWake.nextWakeAt,
          nextWakeReason: checkpointProcessingWake.nextWakeReason,
          reason: checkpointInput.reason,
          redactedStatus: autonomousPublication.status,
          snapshotRef: workspace?.snapshotRef ?? null,
          systemMailboxProgressGeneration,
        });
        const checkpoint = canonicalRuntimeCommit
          ? await checkpointOperation.catch(async (error: unknown) => {
              if (error instanceof HostedCanonicalWriteOutcomeUnknownError) {
                // The host abort path also owns uncertain canonical publication.
                hostAbortReason = error;
                hostAbortObserved = true;
                hostAbortDuringCanonicalWritePersistence = true;
                runtimeAbortController.abort(error);
                await clearHostedWorkspaceCleanCheckpointMarkerBestEffort(restored.vaultRoot);
              }
              throw error;
            })
          : await raceHostedRuntimeCancellation(
              checkpointOperation,
              runtimeAbortController.signal,
            );
        if (!canonicalRuntimeCommit) {
          assertRuntimeNotAborted();
        }
        assertHostedWorkspaceCheckpointAccepted(checkpoint, input.request.userId);
        acceptAutonomousPublication(autonomousPublication);
        checkpointRequestBuilder.recordCheckpoint(
          checkpoint,
          checkpointInput.canonicalWriteReceiptLogUpdated === true,
        );
        if (canonicalSystemProgressCommitted) {
          acceptedCanonicalSystemProgressCheckpointOrdinal += 1;
        }
        systemMailboxProgressedSinceCheckpoint = false;
        return checkpoint;
      });
      pendingRuntimeStatusPublication = publication.then(() => undefined, () => undefined);
      return publication;
    };
    if (
      pendingCanonicalReceiptCount
        >= HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD
    ) {
      const recoveryWake = pendingCanonicalReceiptRecoveryWake ?? {
        nextWakeAt: activeWorkspace?.nextWakeAt ?? null,
        nextWakeReason: activeWorkspace?.nextWakeReason ?? null,
      };
      const recoveryCheckpoint = await checkpointHostedRuntimeDirtyWorkspace({
        assistantExecutionBlocked,
        assertRuntimeNotAborted,
        checkpointRequestBuilder,
        expectedUserId: input.request.userId,
        inboxMediaRetentionWakeAt: activeWorkspace?.inboxMediaRetentionWakeAt ?? null,
        issueExportPort: runtime.platform.issueExportPort ?? null,
        ...recoveryWake,
        onCanonicalWriteReceiptLogCleared: clearPendingCanonicalReceiptCount,
        redactedStatus: activeWorkspace?.redactedStatus ?? null,
        runtimeAbortSignal: runtimeAbortController.signal,
        vaultRoot: restored.vaultRoot,
        workspacePort: foregroundWorkspacePort,
      });
      activeWorkspace = recoveryCheckpoint.workspace;
    }
    if (input.request.processingMode === "inbox_media_retention") {
      return await runHostedInboxMediaRetentionOnlyCheckpoint({
        mealMediaBudget,
        canonicalWriteReceiptRecoveryFailed,
        assertRuntimeNotAborted,
        canonicalWriteRunnerInput: {
          checkpointRuntimeRedactedStatus,
          checkpointRequestBuilder,
          expectedUserId: input.request.userId,
          importItem: importMailboxItem,
          limitPerLane: mailboxBudget.fetchLimitPerLane,
          materializeWorkspaceArtifacts: restored.materializeWorkspaceArtifacts,
          onCanonicalWriteReceiptLogUpdated: recordCanonicalReceiptLog,
          platform: {
            ...guardedRuntime.platform,
            mailboxPort: runnerMailboxPort,
            workspacePort: foregroundWorkspacePort,
          },
          requestId,
          runtimeLogContext,
          runtimeWakeSignal: options.runtimeWakeSignal ?? null,
          signal: runtimeAbortController.signal,
          withCanonicalWritePersistence,
          vaultRoot: restored.vaultRoot,
          workspace: activeWorkspace,
        },
        checkpointRequestBuilder,
        expectedUserId: input.request.userId,
        generatedImageRetentionMaxCaptures: () => Math.max(
          0,
          HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD
            - pendingCanonicalReceiptCount,
        ),
        input,
        issueExportPort: runtime.platform.issueExportPort ?? null,
        materializeWorkspaceArtifacts: restored.materializeWorkspaceArtifacts,
        runtimeAbortSignal: runtimeAbortController.signal,
        shutdownSignal: options.shutdownSignal ?? null,
        vaultRoot: restored.vaultRoot,
        wakeSignal: options.runtimeWakeSignal ?? null,
        workspace: activeWorkspace,
        workspacePort: foregroundWorkspacePort,
      });
    }
    const foregroundRunnerWorkspacePort: HostedRuntimePlatform["workspacePort"] = {
      read: () => guardedWorkspacePort.read!(),
      async checkpoint() {
        throw new TypeError("Foreground hosted runner must not checkpoint workspace.");
      },
    };
    type InvocationAssistantTarget = Pick<
      HostedRuntimeAssistantConfigurationSnapshot,
      "model" | "reasoningEffort"
    >;
    let confirmedAssistantTarget: InvocationAssistantTarget | null = null;
    const readConfirmedAssistantTarget = (): InvocationAssistantTarget | null =>
      confirmedAssistantTarget;
    const assistantConfigurationToolPort =
      guardedRuntime.platform.assistantConfigurationToolPort ?? null;
    const invocationAssistantConfigurationToolPort: HostedRuntimePlatform[
      "assistantConfigurationToolPort"
    ] = assistantConfigurationToolPort
      ? {
          async request(request) {
            const response = await assistantConfigurationToolPort.request(request);
            if (
              request.action === "update"
              && response.action === "update"
              && (response.result.status === "updated"
                || response.result.status === "unchanged")
            ) {
              confirmedAssistantTarget = {
                model: response.result.model,
                reasoningEffort: response.result.reasoningEffort,
              };
            }
            return response;
          },
        }
      : null;
    const runnerPlatform = {
      ...guardedRuntime.platform,
      ...(invocationAssistantConfigurationToolPort
        ? { assistantConfigurationToolPort: invocationAssistantConfigurationToolPort }
        : {}),
      mailboxPort: runnerMailboxPort,
      workspacePort: foregroundRunnerWorkspacePort,
    };
    const foregroundRuntime = {
      ...guardedRuntime,
      platform: runnerPlatform,
    };
    const baseRunnerInput: HostedWorkspaceRunnerInput = {
      assistantExecutionBlocked,
      awaitBackgroundMaintenanceBarrier: async (barrier) => {
        if (!startExactDetachedAssistantAsk) {
          if (
            barrier.foregroundConversationWorkObserved()
            && !runtimeOwnerHandoffRequested
            && !backgroundWorkSignal.aborted
          ) {
            detachedAssistantAskController?.resume();
          }
          return;
        }
        await barrier.drainPendingForegroundWake();
        if (barrier.foregroundConversationWorkObserved()) {
          startExactDetachedAssistantAsk = null;
          detachedAssistantAskController?.kick();
          return;
        }
        await startExactDetachedAssistantAsk();
        if (
          !runtimeAbortController.signal.aborted
          && options.shutdownSignal?.aborted !== true
        ) {
          detachedAssistantAskController?.resume();
          detachedAssistantAskController?.kick();
        }
      },
      checkpointRuntimeRedactedStatus,
      checkpointRequestBuilder,
      expectedUserId: input.request.userId,
      foregroundImportItem: importForegroundMailboxItem,
      importItem: importMailboxItem,
      limitPerLane: mailboxBudget.fetchLimitPerLane,
      materializeWorkspaceArtifacts: restored.materializeWorkspaceArtifacts,
      onCanonicalWriteReceiptLogUpdated: recordCanonicalReceiptLog,
      onForegroundConversationWorkObserved: () => {
        if (!ordinaryConsentedAssistantAskSelected) {
          return;
        }
        if (exactDetachedAssistantAskCompletion !== null) {
          detachedAssistantAskController?.requestPauseAndRequeue();
        }
      },
      trackDeferredUsageCapture,
      trackLocalWorkspaceMutationCompletion,
      platform: runnerPlatform,
      requestId,
      runtimeWakeSignal: options.runtimeWakeSignal ?? null,
      signal: runtimeAbortController.signal,
      runtimeLogContext,
      shouldYieldDeviceImportPreparation: () => deviceImportAdmissionOpenedAt !== null
        && Date.now() - deviceImportAdmissionOpenedAt < HOSTED_DEVICE_IMPORT_ADMISSION_MAX_MS
        && !runtimeAbortController.signal.aborted
        && options.shutdownSignal?.aborted !== true,
      shouldYieldBackgroundMaintenance:
        canonicalWriteReceiptLogBlocksBackgroundMaintenance,
      shouldYieldClinicalApply: clinicalReceiptCapacityExhausted,
      backgroundMaintenanceYieldReason: "canonical_receipt_capacity",
      withCanonicalWritePersistence,
      vaultRoot: restored.vaultRoot,
      workspace: activeWorkspace,
    };
    type InvocationCodexRuntime = Awaited<ReturnType<typeof prepareHostedCodexRuntimeEnvironment>>;
    let hostedCodexRuntime: InvocationCodexRuntime | null = null;
    let codexRuntimePreparation: Promise<InvocationCodexRuntime> | null = null;
    const prepareInvocationCodexRuntime = (): Promise<InvocationCodexRuntime> =>
      codexRuntimePreparation ??= (async () => {
        emitPhaseLog({
          details: {
            runtimeEnvKeyCount: Object.keys(baseRuntimeEnv).length,
            voiceMemoElevenLabsApiKeyConfigured:
              hasHostedRuntimeEnvValue(baseRuntimeEnv, "ELEVENLABS_API_KEY"),
            voiceMemoElevenLabsModelConfigured:
              hasHostedRuntimeEnvValue(baseRuntimeEnv, "MURPH_ELEVENLABS_MODEL_ID"),
            voiceMemoElevenLabsVoiceConfigured:
              hasHostedRuntimeEnvValue(baseRuntimeEnv, "MURPH_ELEVENLABS_VOICE_ID"),
          },
          input,
          requestId,
          stage: "codex.prepare",
          status: "start",
        });
        const preparedCodexRuntime = await prepareHostedCodexRuntimeEnvironment({
          operatorHomeRoot: restored.operatorHomeRoot,
          runtimeEnv: baseRuntimeEnv,
        });
        hostedCodexRuntime = preparedCodexRuntime;
        invocationRuntimeEnv = preparedCodexRuntime.runtimeEnv;
        emitPhaseLog({
          details: {
            codexEffectiveModelProviderId:
              preparedCodexRuntime.runtimeEnv[HOSTED_CODEX_EFFECTIVE_MODEL_PROVIDER_ID_ENV] ?? null,
            ...hostedCodexProviderTransportDiagnostics(),
            runtimeEnvKeyCount: Object.keys(preparedCodexRuntime.runtimeEnv).length,
            voiceMemoElevenLabsApiKeyConfigured:
              hasHostedRuntimeEnvValue(preparedCodexRuntime.runtimeEnv, "ELEVENLABS_API_KEY"),
            voiceMemoElevenLabsModelConfigured:
              hasHostedRuntimeEnvValue(preparedCodexRuntime.runtimeEnv, "MURPH_ELEVENLABS_MODEL_ID"),
            voiceMemoElevenLabsVoiceConfigured:
              hasHostedRuntimeEnvValue(preparedCodexRuntime.runtimeEnv, "MURPH_ELEVENLABS_VOICE_ID"),
          },
          input,
          requestId,
          stage: "codex.prepare",
          status: "done",
        });
        return preparedCodexRuntime;
      })();
    let initialAssistantBootstrap: HostedAssistantBootstrapResult | null = null;
    if (!systemMailboxProcessingMode) {
      hostedCodexRuntime = await prepareInvocationCodexRuntime();
      initialAssistantBootstrap = await ensureHostedAssistantOperatorDefaults({
        allowMissing: true,
        env: hostedCodexRuntime.runtimeEnv,
        homeDirectory: restored.operatorHomeRoot,
      });
      invocationAssistantTarget = await readHostedAssistantExecutionDefaultTarget({
        assistantBootstrap: initialAssistantBootstrap,
        homeDirectory: restored.operatorHomeRoot,
        runtimeEnv: hostedCodexRuntime.runtimeEnv,
      });
    }
    assertRuntimeNotAborted();
    const initialMailboxImportPlan = resolveHostedInitialMailboxImportPlan({
      vaultRoot: restored.vaultRoot,
    });
    const installCodexProcessPreparationForConversation = (
      preparedHostedCodexRuntime: InvocationCodexRuntime,
    ): void => {
      if (initialMailboxImportPlan.bootstrapRequired) {
        return;
      }
      // Each foreground entry installs once, after any system-only checkpoint
      // has settled preparation and before its first conversation import.
      codexProcessPreparationStart = null;
      startCodexProcessPreparationForConversation = (channel) => {
        if (codexProcessPreparationStart) {
          return;
        }
        if (channel !== "linq" && channel !== "telegram") {
          codexProcessPreparationStart = Promise.resolve(null);
          return;
        }
        codexProcessPreparationStart = (async () => {
          try {
            const target = invocationAssistantTarget
              ?? await readHostedAssistantExecutionDefaultTarget({
                assistantBootstrap: initialAssistantBootstrap,
                homeDirectory: restored.operatorHomeRoot,
                runtimeEnv: preparedHostedCodexRuntime.runtimeEnv,
              });
            assertRuntimeNotAborted();
            if (!target) {
              return null;
            }
            invocationAssistantTarget = target;
            const turnEnvironment = createHostedAssistantTurnEnvironment({
              operatorHomeRoot: restored.operatorHomeRoot,
              runtimeEnv: preparedHostedCodexRuntime.runtimeEnv,
              vaultRoot: restored.vaultRoot,
            });
            return await prepareHostedCodexAssistantProcess({
              env: turnEnvironment.env,
              signal: runtimeAbortController.signal,
              target,
              workingDirectory: restored.vaultRoot,
            });
          } catch {
            // Process preparation is only a latency optimization. Foreground
            // execution remains authoritative for config errors and startup.
            return null;
          }
        })();
      };
    };
    if ((input.request.processingMode ?? "default") === "default") {
      if (!hostedCodexRuntime) {
        throw new TypeError("Default hosted runtime processing requires Codex setup.");
      }
      installCodexProcessPreparationForConversation(hostedCodexRuntime);
    }
    assertRuntimeNotAborted();
    const initialMailboxImportLanes =
      input.request.processingMode === "system_mailbox"
        ? (["system"] as const)
        : initialMailboxImportPlan.lanes;
    // A system-mailbox invocation leaves a pending wake in the coalescing signal
    // so the post-import foreground check can promote it in place; consuming
    // it here would hide the wake from that check.
    const initialPendingRuntimeWake = systemMailboxProcessingMode
      ? null
      : consumePendingRuntimeWakeUnlessShuttingDown({
          runtimeWakeSignal: options.runtimeWakeSignal ?? null,
          shutdownSignal: options.shutdownSignal ?? null,
        });
    const initialMailboxImportContext: HostedWorkspaceRunnerMailboxImportContext = {
      ...createHostedRuntimeWakeInitialImportContext(
        mergeHostedRuntimeWakeLatencySeeds(
          createHostedRuntimeWakeLatencySeed(initialPendingRuntimeWake),
          invocationOrchestrationLatencySeed,
        ),
      ),
      assistantBootstrap: initialAssistantBootstrap,
    };
    emitPhaseLog({
      details: {
        initialMailboxImportLanes: [...initialMailboxImportLanes],
        mailboxLimitPerLane: mailboxBudget.fetchLimitPerLane,
      },
      input,
      requestId,
      stage: "mailbox.import.initial",
      status: "start",
    });
    // Mailbox import can mutate the restored vault through the inbox sidecar.
    // Keep the container's single-runner ownership until that work settles so
    // an aborted invocation cannot write into a newer restore at the same path.
    const initialMailboxImportResult = await importHostedInitialMailboxForWorkspaceRunner({
      pendingWake: initialPendingRuntimeWake,
      prefetch: initialMailboxPrefetch,
      plan: initialMailboxImportPlan,
      importItemContext: initialMailboxImportContext,
      lanes: initialMailboxImportLanes,
      prefetchLanes: systemMailboxProcessingMode
        ? initialMailboxImportLanes
        : HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
      runnerInput: baseRunnerInput,
      requestId,
    });
    const initialMailboxImportDoneAtMonotonicMs =
      readAssistantProviderStartMonotonicTickMs();
    assertRuntimeNotAborted();
    activeWorkspace = initialMailboxImportResult.workspace ?? activeWorkspace;
    const initialMailboxImport = initialMailboxImportResult.result;
    const mailboxImportDoneAt = new Date().toISOString();
    const initialProviderStartCriticalPath =
      (initialMailboxImport.importResult.assistantInputIds?.length ?? 0) > 0
        ? createAssistantProviderStartCriticalPathContext(
            initialMailboxImportDoneAtMonotonicMs,
          )
        : null;
    emitPhaseLog({
      details: {
        bootstrapPending: initialMailboxImportResult.bootstrapPending,
        checkpointDeferred: initialMailboxImport.checkpointDeferred,
        checkpointed: initialMailboxImport.checkpoint?.checkpointed ?? false,
        fetchedCount: initialMailboxImport.importResult.fetchedCount,
        importedCount: initialMailboxImport.importResult.importedCount,
        stateChanged: initialMailboxImport.stateChanged,
      },
      input,
      requestId,
      stage: "mailbox.import.initial",
      status: "done",
    });
    recordHostedRuntimeLatencyMilestoneBestEffort({
      at: mailboxImportDoneAt,
      latencyTracePort: guardedRuntime.platform.latencyTracePort ?? null,
      milestone: "mailbox_import_done",
      runtimeAttemptId: input.request.attemptId,
    });
    assertRuntimeNotAborted();
    let initialMailboxImportPostCheckpointEffectsFinished = false;
    const logHostedVaultShareProjectionOfferOutcome = (
      vaultShareOffer: HostedVaultShareProjectionOfferResult,
    ): void => {
      if (vaultShareOffer.outcome !== "error") {
        return;
      }

      emitHostedExecutionStructuredLog({
        component: "runtime",
        details: {
          requestId,
          ...(vaultShareOffer.failureReason
            ? { vaultShareOfferFailureReason: vaultShareOffer.failureReason }
            : {}),
          vaultShareOfferOutcome: vaultShareOffer.outcome,
        },
        level: "warn",
        message: "Hosted vault-share projection offer failed; continuing wake.",
        phase: "wake.running",
        userId: null,
      });
    };
    const returnInitialMailboxImportBeforeForeground = async (handoff?: {
      assistantWakeAt: string;
    }) => {
      const redactedStatus = buildHostedMailboxImportRedactedStatus(
        initialMailboxImport.importResult,
      );
      const systemMailboxWake = await resolveHostedSystemMailboxNextWakeCandidate({
        vaultRoot: restored.vaultRoot,
      });
      const assistantCronWake =
        input.request.processingMode === "system_mailbox"
          ? await resolveHostedAssistantCronWakeAfterInitialImport({
              nowMs: Date.now(),
              operatorHomeRoot: restored.operatorHomeRoot,
              runtimeEnv: invocationRuntimeEnv,
              vaultRoot: restored.vaultRoot,
            })
          : null;
      const nextWake = input.request.processingMode === "system_mailbox"
        ? await resolveHostedSystemMailboxProcessingModeWake({
            assistantExecutionBlocked,
            mailboxImportRetryAt: initialMailboxImport.importResult.nextRetryAt ?? null,
            nowMs: Date.now(),
            operatorHomeRoot: restored.operatorHomeRoot,
            runtimeEnv: invocationRuntimeEnv,
            vaultRoot: restored.vaultRoot,
          })
        : resolveHostedWorkspaceRunNextWake({
            assistantPhaseResult: null,
            committedWorkspace: activeWorkspace,
            mailboxImportRetryAt: initialMailboxImport.importResult.nextRetryAt ?? null,
            nowMs: Date.now(),
          });
      const stagedAssistantInput =
        hostedMailboxImportStagedConversationInput(initialMailboxImport);
      const checkpointNextWake = handoff
        ? selectEarliestHostedRuntimeWake([
            {
              at: handoff.assistantWakeAt,
              reason: HOSTED_ASSISTANT_WAKE_REASON,
            },
            {
              at: assistantCronWake?.at ?? null,
              reason: assistantCronWake?.reason ?? null,
            },
          ])
        : !assistantExecutionBlocked && assistantCronWake?.dueNow
        ? {
            nextWakeAt: assistantCronWake.at,
            nextWakeReason: assistantCronWake.reason,
          }
        : selectEarliestHostedRuntimeWake([
            {
              at: nextWake.nextWakeAt,
              reason: nextWake.nextWakeReason,
            },
            {
              at: systemMailboxWake.at,
              reason: systemMailboxWake.reason,
            },
            {
              at: assistantExecutionBlocked ? null : assistantCronWake?.at ?? null,
              reason: assistantExecutionBlocked ? null : assistantCronWake?.reason ?? null,
            },
            {
              at: stagedAssistantInput && !assistantExecutionBlocked
                ? new Date().toISOString()
                : null,
              reason: stagedAssistantInput && !assistantExecutionBlocked
                ? "assistant"
                : null,
            },
          ]);
      const returnedNextWake = selectHostedRuntimeReturnWake(
        checkpointNextWake,
        activeWorkspace,
      );
      const initialMailboxImportRequiresCheckpoint = initialMailboxImport.checkpointDeferred
        && initialMailboxImport.stateChanged;
      const hostedVaultStartupPreparationRequiresCheckpoint =
        hostedVaultStartupPreparation.mutated;
      const activeWorkspaceAlreadyOwnsDueAssistantWake =
        activeWorkspace !== null
        && hostedRuntimeWakeReasonUsesAssistantPhase(
          activeWorkspace?.nextWakeReason ?? null,
        )
        && hostedRuntimeWakeIsDue(activeWorkspace.nextWakeAt ?? null);
      const dueAssistantHandoffRequiresCheckpoint =
        !assistantExecutionBlocked
        && (handoff !== undefined || assistantCronWake?.dueNow === true)
        && !activeWorkspaceAlreadyOwnsDueAssistantWake;

      if (
        initialMailboxImportRequiresCheckpoint
        || hostedVaultStartupPreparationRequiresCheckpoint
        || dueAssistantHandoffRequiresCheckpoint
      ) {
        emitPhaseLog({
          details: {
            nextWakeAtPresent: checkpointNextWake.nextWakeAt !== null,
            nextWakeReasonPresent: checkpointNextWake.nextWakeReason !== null,
          },
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_shutdown",
          status: "start",
        });
        const checkpoint = await checkpointHostedRuntimeDirtyWorkspace({
          assistantExecutionBlocked,
          assertRuntimeNotAborted,
          checkpointRequestBuilder,
          expectedUserId: input.request.userId,
          nextWakeAt: checkpointNextWake.nextWakeAt,
          nextWakeReason: checkpointNextWake.nextWakeReason,
          inboxMediaRetentionWakeAt: activeWorkspace?.inboxMediaRetentionWakeAt ?? null,
          issueExportPort: runtime.platform.issueExportPort ?? null,
          onCanonicalWriteReceiptLogCleared: clearPendingCanonicalReceiptCount,
          redactedStatus,
          runtimeAbortSignal: runtimeAbortController.signal,
          vaultRoot: restored.vaultRoot,
          workspacePort: foregroundWorkspacePort,
        });
        emitPhaseLog({
          details: {
            checkpointed: checkpoint.checkpointed,
            checkpointWorkspaceVersion: checkpoint.workspace.version,
          },
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_shutdown",
          status: "done",
        });
        initialMailboxImportPostCheckpointEffectsFinished = true;
        await finishHostedMailboxImportPostCheckpointEffects({
          importResult: initialMailboxImport,
          runnerInput: baseRunnerInput,
          signal: runtimeAbortController.signal,
        });
        const checkpointReturnedNextWake = selectHostedRuntimeReturnWake(
          {
            nextWakeAt: checkpoint.workspace.nextWakeAt ?? null,
            nextWakeReason: checkpoint.workspace.nextWakeReason ?? null,
          },
          checkpoint.workspace,
        );
        const checkpointDefaultWakeKey = buildHostedRuntimeWakeKey({
          nextWakeAt: checkpoint.workspace.nextWakeAt ?? null,
          nextWakeReason: checkpoint.workspace.nextWakeReason ?? null,
        });
        const immediateRecheckCandidate =
          checkpointDefaultWakeKey !== null
          && (
            checkpointDefaultWakeKey !== startingDefaultWakeKey
            || stagedAssistantInput
          );
        const checkpointRedactedStatus =
          checkpoint.workspace.redactedStatus ?? redactedStatus;
        const immediateRecheckRequested =
          (handoff !== undefined || immediateRecheckCandidate)
          && !isHostedRuntimeFutureMailboxContinuation({
            nextWakeAt: checkpointReturnedNextWake.nextWakeAt,
            nextWakeReason: checkpointReturnedNextWake.nextWakeReason,
            redactedStatus: checkpointRedactedStatus,
          });
        const invocationResult = buildHostedRuntimeInvocationResult({
          immediateRecheckRequested,
          nextWake: checkpointReturnedNextWake,
          redactedStatus: checkpointRedactedStatus,
          mailboxBudgetExhausted: mailboxBudgetExhausted(),
        });
        emitPhaseLog({
          details: {
            immediateRecheckRequested,
            invocationStatus: invocationResult.status,
            nextWakeAtPresent: invocationResult.nextWakeAt !== null,
          },
          input,
          requestId,
          stage: "runtime.return",
          status: "done",
        });
        return invocationResult;
      }

      const invocationResult = buildHostedRuntimeInvocationResult({
        immediateRecheckRequested: handoff !== undefined
          || (!assistantExecutionBlocked && assistantCronWake?.dueNow),
        nextWake: returnedNextWake,
        redactedStatus,
        mailboxBudgetExhausted: mailboxBudgetExhausted(),
      });
      emitPhaseLog({
        details: {
          invocationStatus: invocationResult.status,
          nextWakeAtPresent: invocationResult.nextWakeAt !== null,
        },
        input,
        requestId,
        stage: "runtime.return",
        status: "done",
      });
      return invocationResult;
    };
    const backgroundWorkSignal = AbortSignal.any([
      runtimeAbortController.signal,
      ...(options.shutdownSignal ? [options.shutdownSignal] : []),
      ...(hostAbortSignal ? [hostAbortSignal] : []),
    ]);
    const runnerIdleTtlMs = resolveHostedRuntimeIdleCheckpointDelayMs(
      input.request.runnerIdleTtlMs,
    );
    let result: HostedWorkspaceRunnerResult;
    let committedWorkspace = activeWorkspace;
    let pendingWake: HostedRuntimePendingWake = {
      nextWakeAt: committedWorkspace?.nextWakeAt ?? null,
      nextWakeReason: committedWorkspace?.nextWakeReason ?? null,
    };
    // Background system-work completions report a snapshot of the mailbox queue
    // while sibling items may still be due. Keep that wake separate so draining
    // or deferring siblings replaces it instead of latching a stale due time.
    let latestSystemWorkWake: HostedRuntimePendingWake | null = null;
    let passProducedWakeSinceCheckpoint = false;
    // Hold a later durable wake while its earlier assistant predecessor is
    // checkpointed and serviced.
    let pendingWakeAfterDueAssistantService: HostedRuntimeHeldDurableWake | null = null;
    let invocationLocalProjectedAssistantWakeKey: string | null = null;
    // Keep the no-progress guard across checkpoints.
    // A distinct successor projection may still run in this invocation.
    let hotProjectedWakeAttemptedKey: string | null = null;
    let durableCheckpointFollowUpPending = false;
    let redactedStatus: NonNullable<HostedWorkspaceInvocationResult["redactedStatus"]> = {};
    let invocationStatus: HostedWorkspaceInvocationResult["status"] =
      resolveHostedWorkspaceInvocationStatus({
        mailboxBudgetExhausted: mailboxBudgetExhausted(),
        nextWakeAt: pendingWake.nextWakeAt,
      });
    let runtimeStateDirty =
      canonicalWriteReceiptRecoveryFailed
      || readHostedCanonicalWriteReceiptLogStatusFingerprint(
        activeWorkspace?.redactedStatus ?? null,
      ) !== null;
    const pendingDurableCheckpointEffects: HostedWorkspaceDurableCheckpointEffect[] = [];
    const readyDurableCheckpointEffects: HostedWorkspaceDurableCheckpointEffect[] = [];
    const readOutstandingDurableCheckpointEffects = (
      additionalEffects: readonly HostedWorkspaceDurableCheckpointEffect[] = [],
    ): HostedWorkspaceDurableCheckpointEffect[] => [
      ...pendingDurableCheckpointEffects,
      ...readyDurableCheckpointEffects,
      ...additionalEffects,
    ];
    // Only canonical receipts may share an extraction window's checkpoint; see the controller.
    const readClinicalPendingCheckpointWork = () => classifyHostedClinicalPendingCheckpointWork({
      canonicalReceiptCount: pendingCanonicalReceiptCount,
      canonicalReceiptLogNearlyFull:
        clinicalReceiptCapacityExhausted() || receiptCapacityBlocksDueNonClinicalSystemWork,
      durableEffectCount: readOutstandingDurableCheckpointEffects().length,
      durableFollowUpPending: durableCheckpointFollowUpPending,
    });
    let idleCheckpointStartByMs: number | null = null;
    let idleWakeOrdinal = 0;
    const publishCheckpointPublicationExpectation = (
      checkpointStartByMs: number,
    ) => {
      recordHostedRuntimeLatencyMilestoneBestEffort({
        at: new Date(resolveHostedRuntimeCheckpointPublicationExpectedByMs({
          checkpointStartByMs,
          commitTimeoutMs: runtime.commitTimeoutMs,
        })).toISOString(),
        latencyTracePort: runtime.platform.latencyTracePort,
        milestone: "checkpoint_publication_expected_by",
        runtimeAttemptId: input.request.attemptId,
      });
    };
    const setIdleCheckpointStartBy = (checkpointStartByMs: number) => {
      idleCheckpointStartByMs = checkpointStartByMs;
      publishCheckpointPublicationExpectation(checkpointStartByMs);
    };
    const ensureIdleCheckpointStartBy = (checkpointStartByMs: number) => {
      if (idleCheckpointStartByMs === null) {
        setIdleCheckpointStartBy(checkpointStartByMs);
      }
    };
    const ensureIdleCheckpointTimerAfterDirtyWork = () => {
      if (runtimeOwnerHandoffRequested) {
        setIdleCheckpointStartBy(Date.now());
      } else {
        // Background work does not create conversation warmth. Preserve an
        // existing foreground window, otherwise checkpoint when work settles.
        ensureIdleCheckpointStartBy(Date.now());
      }
    };
    const updateIdleCheckpointTimerAfterWorkspacePass = (
      passResult: HostedWorkspaceRunnerResult,
      foregroundPriorityWorkAccepted: boolean,
    ): void => {
      if (passResult.runtimeStateDirty) {
        if (foregroundPriorityWorkAccepted) {
          // Reuse admission/acceptance evidence, not generic assistant progress.
          // Batching is deliberately independent of server-receipt warmth.
          setIdleCheckpointStartBy(
            Date.now() + (runtimeOwnerHandoffRequested ? 0 : runnerIdleTtlMs),
          );
        } else {
          // Background progress cannot move an existing foreground window.
          ensureIdleCheckpointTimerAfterDirtyWork();
        }
      }
      if (passResult.latestMailboxImport.importResult.blocked.some(
        (item) => item.reasonCode === "assistant_ask.target_not_admitted",
      )) {
        // Consented-member Asks expire after ten minutes. Once foreground work
        // has finished, release their existing checkpoint gate without spending
        // another quiet window or weakening Ask authority.
        setIdleCheckpointStartBy(Date.now());
      }
      const effectDeadline = readHostedDurableEffectsCheckpointStartByMs(
        readOutstandingDurableCheckpointEffects(passResult.afterDurableCheckpoint),
      );
      if (effectDeadline < (idleCheckpointStartByMs ?? Infinity)) {
        setIdleCheckpointStartBy(effectDeadline);
      }
    };
    if (runtimeStateDirty) {
      ensureIdleCheckpointTimerAfterDirtyWork();
    }
    const workspaceSystemWork = createHostedWorkspaceSystemWork({
      preparation: {
        assistantExecutionBlocked,
        operatorHomeRoot: restored.operatorHomeRoot,
        runtime: foregroundRuntime,
        runtimeEnv: invocationRuntimeEnv,
        signal: backgroundWorkSignal,
        vaultRoot: restored.vaultRoot,
      },
      runnerInput: baseRunnerInput,
      onCompleted(completion, notify) {
        // Canonical imports can publish progress during preparation already.
        if (acceptedCanonicalSystemProgressCheckpointOrdinal === 0) {
          systemMailboxProgressedSinceCheckpoint ||= completion.systemProgressed === true;
        }
        if (completion.clinicalSyncObserved) {
          clinicalSyncWorkObserved = true;
        }
        if (completion.clinicalSyncProgressed) {
          clinicalSyncContinuationsWithoutProgress = 0;
        }
        clinicalEnrichmentController?.kick(completion.systemProgressed === true);
        // A restored recording journal is already durable. Its replay will
        // dirty cleanup state; merely recovering it must not hide a due
        // assistant wake from the initial pass.
        if (!completion.alreadyCheckpointed) {
          runtimeStateDirty = true;
          ensureIdleCheckpointTimerAfterDirtyWork();
        }
        if (completion.afterDurableCheckpoint) {
          const effects = completion.alreadyCheckpointed
            ? readyDurableCheckpointEffects : pendingDurableCheckpointEffects;
          effects.push(...(typeof completion.afterDurableCheckpoint === "function"
            ? [completion.afterDurableCheckpoint] : completion.afterDurableCheckpoint));
        }
        committedWorkspace = checkpointRequestBuilder.latestWorkspace() ?? committedWorkspace;
        redactedStatus = { ...redactedStatus, ...checkpointRequestBuilder.readRedactedStatus() };
        latestSystemWorkWake = updateHostedLatestSystemWorkWake(latestSystemWorkWake, completion);
        if (notify && (!systemMailboxProcessingMode || hostedCodexRuntime !== null)) options.runtimeWakeSignal?.notify({ internal: true });
        recheckPlanningWait();
      },
      onFailure(error, notify) {
        runtimeStateDirty = true;
        ensureIdleCheckpointTimerAfterDirtyWork();
        emitPhaseLog({ error, input, requestId, stage: "runtime", status: "fail" });
        if (notify && (!systemMailboxProcessingMode || hostedCodexRuntime !== null)) options.runtimeWakeSignal?.notify({ internal: true });
        recheckPlanningWait();
      },
      settleOwnedMutations: drainLocalWorkspaceMutationsBestEffort,
    });
    systemWork = workspaceSystemWork;
    await workspaceSystemWork.recover(
      systemMailboxProcessingMode ? modelFreeRouteActions : undefined,
    );
    const deferredStartupBackground = createHostedDeferredStartupBackgroundController({
      initialMailboxImport,
      systemMailboxProcessingMode,
    });
    let systemMailboxForegroundRecheckRequested = false;
    const returnSystemMailboxProcessingModeAfterInitialImport = async () => {
      const initialSystemMailboxProgressGeneration =
        BigInt(activeWorkspace?.systemMailboxProgressGeneration ?? "0");
      const canonicalWriteCheckpointCoalescer =
        createHostedWorkspaceCanonicalWriteCheckpointCoalescer({
          onCanonicalSystemProgressCommitted() {
            systemMailboxProgressedSinceCheckpoint = true;
          },
        });
      let latestMailboxImport = initialMailboxImport;
      let completionTailAttempted = false;
      let completionTailImportEffects: HostedMailboxImportCheckpointResult | null = null;
      let currentRedactedStatus = buildHostedMailboxImportRedactedStatus(
        initialMailboxImport.importResult,
      );
      const restoredSystemMailboxProgressNeedsCheckpoint =
        await hasRestoredSystemMailboxProgressAheadOfWorkspace({
          assistantExecutionBlocked,
          workspaceVersion: readExpectedWorkspaceVersion(),
          importedSeq: initialMailboxImport.state.watermarks.system,
          redactedStatus: activeWorkspace?.redactedStatus ?? null,
          vaultRoot: restored.vaultRoot,
        });
      let importOrStartupCheckpointPending =
        initialMailboxImport.checkpointDeferred && initialMailboxImport.stateChanged
        || hostedVaultStartupPreparation.mutated
        || restoredSystemMailboxProgressNeedsCheckpoint;
      let checkpointed = false;
      let foregroundWakeObserved = false;
      let systemMailboxWakeSignal = options.runtimeWakeSignal ?? null;
      let checkpointReportedConversationInputAhead = false;
      let defaultOwnerWakeObserved = false;
      let assistantCronDeadlineMs: number | null = null;
      const observeForegroundWake = (
        notification: RuntimeWakeNotification | null,
      ): boolean => {
        if (!notification) {
          return false;
        }
        foregroundWakeObserved = true;
        defaultOwnerWakeObserved ||=
          notification.requestedProcessingMode === "default";
        return true;
      };
      const consumeForegroundWake = (): boolean => {
        const pendingWakeObserved = observeForegroundWake(
          consumePendingRuntimeWakeUnlessShuttingDown({
            runtimeWakeSignal: systemMailboxWakeSignal,
            shutdownSignal: options.shutdownSignal ?? null,
          }),
        );
        return pendingWakeObserved || foregroundWakeObserved;
      };
      const shouldYieldSystemMailboxWork = (): boolean =>
        options.shutdownSignal?.aborted === true
        || hostAbortObserved
        || canonicalWriteReceiptLogBlocksBackgroundMaintenance()
        || consumeForegroundWake()
        || (
          assistantCronDeadlineMs !== null
          && Date.now() >= assistantCronDeadlineMs
        );
      const resolveSystemMailboxModeWake = async (
        extraCandidates: readonly HostedRuntimeWakeCandidate[] = [],
        systemMailboxState?: HostedSystemMailboxState,
      ) => await resolveHostedSystemMailboxProcessingModeWake({
        assistantExecutionBlocked,
        autonomousWakeWindow: floorWindowForMemberAwaitedWork(
          readHostedAutonomousWakeWindow(
            checkpointRequestBuilder.readRedactedStatus(),
            Date.now(),
          ),
          memberAwaitedWorkObserved,
        ),
        extraCandidates,
        mailboxImportRetryAt: latestMailboxImport.importResult.nextRetryAt ?? null,
        nowMs: Date.now(),
        operatorHomeRoot: restored.operatorHomeRoot,
        runtimeEnv: invocationRuntimeEnv,
        systemMailboxState,
        vaultRoot: restored.vaultRoot,
      });
      let orderedMailboxRecordWake: HostedRuntimeWakeCandidate | null = null;
      let systemMailboxPostRecordWake: HostedRuntimeWakeCandidate | null = null;
      let independentCompletionMetadataPending: "record" | "replay" | null = null;
      const rememberSystemMailboxPostRecordWake = (
        candidate: HostedRuntimeWakeCandidate,
      ) => {
        const wake = selectHostedRuntimeWakeAfterSystemWork({
          nextWakeAt: systemMailboxPostRecordWake?.at ?? null,
          nextWakeReason: systemMailboxPostRecordWake?.reason ?? null,
        }, candidate);
        systemMailboxPostRecordWake = createHostedRuntimeWakeCandidate(wake.nextWakeAt, wake.nextWakeReason);
      };
      const resolveCurrentSystemMailboxModeWake = async (
        extraCandidates: readonly HostedRuntimeWakeCandidate[] = [],
        systemMailboxState?: HostedSystemMailboxState,
      ) => await resolveSystemMailboxModeWake([
        ...(systemMailboxPostRecordWake?.at ? [systemMailboxPostRecordWake] : []),
        ...(orderedMailboxRecordWake?.at ? [orderedMailboxRecordWake] : []),
        ...extraCandidates,
      ], systemMailboxState);
      const finishMailboxImportEffectsOnce = async () => {
        if (
          !checkpointed
          || shouldYieldSystemMailboxWork()
        ) {
          return;
        }
        if (!initialMailboxImportPostCheckpointEffectsFinished) {
          initialMailboxImportPostCheckpointEffectsFinished = true;
          await finishHostedMailboxImportPostCheckpointEffects({
            importResult: initialMailboxImport,
            runnerInput: baseRunnerInput,
            signal: runtimeAbortController.signal,
          });
        }
        if (completionTailImportEffects && !shouldYieldSystemMailboxWork()) {
          const importResult = completionTailImportEffects;
          completionTailImportEffects = null;
          await finishHostedMailboxImportPostCheckpointEffects({
            importResult,
            runnerInput: baseRunnerInput,
            signal: runtimeAbortController.signal,
          });
        }
      };
      const offerVaultShareProjectionBeforeRecording = async (
        projectionMode?: HostedVaultShareProjectionMode,
      ): Promise<
        | { outcome: "completed"; result: HostedVaultShareProjectionOfferResult }
        | { outcome: "preempted" }
      > => {
        if (shouldYieldSystemMailboxWork()) {
          return { outcome: "preempted" };
        }
        const vaultSharePort = foregroundRuntime.platform.vaultSharePort ?? null;
        if (!vaultSharePort) {
          return { outcome: "completed", result: { outcome: "no-port" } };
        }
        if (pendingOwnedVaultShareProjection) {
          return { outcome: "preempted" };
        }

        const workSignal = options.shutdownSignal
          ? AbortSignal.any([runtimeAbortController.signal, options.shutdownSignal])
          : runtimeAbortController.signal;
        const runtimeWakeSignal = systemMailboxWakeSignal;
        const waitForOwnedProjectionStage = async <T,>(
          runStage: () => Promise<T>,
        ): Promise<
          | { kind: "completed"; value: T }
          | { kind: "preempted"; notification: RuntimeWakeNotification | null }
        > => {
          const stage = runStage();
          if (!runtimeWakeSignal) {
            const value = await stage;
            if (runtimeAbortController.signal.aborted) {
              throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
            }
            return options.shutdownSignal?.aborted
              ? { kind: "preempted", notification: null }
              : { kind: "completed", value };
          }

          const wakeAbortController = new AbortController();
          const abortWake = () => {
            wakeAbortController.abort(readHostedRuntimeAbortReason(workSignal));
          };
          workSignal.addEventListener("abort", abortWake, { once: true });
          if (workSignal.aborted) {
            abortWake();
          }
          const stageResult = stage.then((value) => ({
            kind: "completed" as const,
            value,
          }));
          const wakeResult = runtimeWakeSignal.wait(wakeAbortController.signal)
            .then((notification) => ({
              kind: "preempted" as const,
              notification,
            }));
          let result: Awaited<typeof stageResult> | Awaited<typeof wakeResult>;
          try {
            result = await Promise.race([stageResult, wakeResult]);
          } catch (error) {
            await stage.catch(() => undefined);
            if (runtimeAbortController.signal.aborted) {
              throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
            }
            if (options.shutdownSignal?.aborted && error === workSignal.reason) {
              return { kind: "preempted", notification: null };
            }
            throw error;
          } finally {
            workSignal.removeEventListener("abort", abortWake);
          }

          if (result.kind === "preempted") {
            if (runtimeAbortController.signal.aborted) {
              throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
            }
            return options.shutdownSignal?.aborted ? { kind: "preempted", notification: null } : result;
          }
          wakeAbortController.abort();
          return result;
        };

        const offerResult = await waitForOwnedProjectionStage(
          () => startOwnedVaultShareProjection({
            ...(projectionMode ? { projectionMode } : {}),
            workspace: activeWorkspace,
            vaultRoot: restored.vaultRoot,
            vaultSharePort,
          }),
        );
        if (offerResult.kind === "preempted") {
          observeForegroundWake(offerResult.notification);
          return { outcome: "preempted" };
        }
        logHostedVaultShareProjectionOfferOutcome(offerResult.value);
        if (offerResult.value.outcome === "preempted") {
          return { outcome: "preempted" };
        }
        return shouldYieldSystemMailboxWork()
          ? { outcome: "preempted" }
          : { outcome: "completed", result: offerResult.value };
      };
      const importSystemMailboxCompletionTail = async (): Promise<void> => {
        if (completionTailAttempted || mailboxBudgetExhausted() || backgroundWorkSignal.aborted
          || shouldYieldSystemMailboxWork()) return;
        completionTailAttempted = true;
        // Read once after completion publication, including arrivals during
        // checkpointing and projection. Never execute newly imported work.
        const interruption = createHostedRuntimeCheckpointWakeInterruption({
          enabled: true, runtimeWakeSignal: options.runtimeWakeSignal ?? systemMailboxWakeSignal,
        });
        const fetchSignal = interruption.signal
          ? AbortSignal.any([backgroundWorkSignal, interruption.signal])
          : backgroundWorkSignal;
        try {
          const tail = await runHostedWorkspaceUntilIdleOrBudget({
            ...baseRunnerInput,
            deferInitialMailboxPostCheckpointEffects: true,
            importItem: async (item, context) => {
              if (interruption.signal?.aborted || shouldYieldSystemMailboxWork()) {
                return { status: "deferred", reasonCode: "runtime.background_yield" };
              }
              return await importMailboxItem(item, context);
            },
            initialMailboxFetchSignal: fetchSignal,
            initialMailboxImportContext: { assistantBootstrap: initialAssistantBootstrap },
            initialMailboxImportLanes: ["system"],
            requestId: `${requestId}:system-mailbox-completion-tail`,
            signal: backgroundWorkSignal,
            workspace: checkpointRequestBuilder.latestWorkspace() ?? activeWorkspace,
          });
          await retireHostedCoveredDeviceHintsAfterImport({
            now: new Date().toISOString(), vaultRoot: restored.vaultRoot,
          });
          latestMailboxImport = tail.latestMailboxImport;
          completionTailImportEffects = latestMailboxImport;
          activeWorkspace = tail.latestWorkspace ?? activeWorkspace;
          runtimeStateDirty ||= tail.runtimeStateDirty;
          importOrStartupCheckpointPending ||= latestMailboxImport.checkpointDeferred
            && latestMailboxImport.stateChanged;
          currentRedactedStatus = {
            ...currentRedactedStatus,
            ...tail.runtimeRedactedStatus,
            ...buildHostedMailboxImportRedactedStatus(latestMailboxImport.importResult),
          };
        } catch (error) {
          if (!(error instanceof HostedRuntimeCheckpointInterruptedByWakeError)
            || !interruption.signal?.aborted) throw error;
        } finally {
          await interruption.dispose();
          observeForegroundWake(interruption.takeNotification());
        }
      };
      const publishSystemMailboxCheckpoint = async (
        systemMailboxCheckpointStage: string,
        extraCandidates: readonly HostedRuntimeWakeCandidate[] = [],
        checkpointSignal: AbortSignal | null = null,
      ): Promise<HostedWorkspaceCheckpointResponse> => {
        await raceHostedRuntimeCancellation(
          workspaceSystemWork.quiesce(),
          checkpointSignal ?? runtimeAbortController.signal,
        );
        checkpointSignal?.throwIfAborted();
        activeWorkspace = checkpointRequestBuilder.latestWorkspace() ?? activeWorkspace;
        currentRedactedStatus = { ...currentRedactedStatus, ...checkpointRequestBuilder.readRedactedStatus() };
        const checkpointWake = await resolveCurrentSystemMailboxModeWake(extraCandidates);
        const checkpointNowMs = Date.now();
        const autonomousPublication = prepareAutonomousPublication(
          checkpointWake, checkpointWake, currentRedactedStatus,
          checkpointNowMs,
        );
        const systemMailboxProgressGeneration =
          resolveHostedSystemMailboxCheckpointProgressGeneration({
            currentGeneration:
              activeWorkspace?.systemMailboxProgressGeneration ?? null,
            progressed: systemMailboxProgressedSinceCheckpoint,
          });
        emitPhaseLog({
          details: {
            defaultProcessingWakePresent:
              checkpointWake.nextDefaultProcessingWakeAt !== null,
            nextWakeAtPresent: checkpointWake.nextWakeAt !== null,
            nextWakeReasonPresent: checkpointWake.nextWakeReason !== null,
            ...(restoredSystemMailboxProgressNeedsCheckpoint && !checkpointed
              ? { restoredSystemMailboxProgressAheadAtCheckpoint: true }
              : {}),
            systemMailboxProgressedSinceCheckpoint,
            systemMailboxCheckpointStage,
          },
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_shutdown",
          status: "start",
        });
        const checkpoint = await checkpointHostedRuntimeDirtyWorkspace({
          assistantExecutionBlocked,
          assertRuntimeNotAborted,
          checkpointRequestBuilder,
          checkpointSignal,
          expectedUserId: input.request.userId,
          inboxMediaRetentionWakeAt: activeWorkspace?.inboxMediaRetentionWakeAt ?? null,
          issueExportPort: runtime.platform.issueExportPort ?? null,
          nextDefaultProcessingWakeAt:
            checkpointWake.nextDefaultProcessingWakeAt,
          nextDefaultProcessingWakeReason:
            checkpointWake.nextDefaultProcessingWakeReason,
          nextWakeAt: checkpointWake.nextWakeAt,
          nextWakeReason: checkpointWake.nextWakeReason,
          onCanonicalWriteReceiptLogCleared: clearPendingCanonicalReceiptCount,
          redactedStatus: autonomousPublication.status,
          runtimeAbortSignal: runtimeAbortController.signal,
          vaultRoot: restored.vaultRoot,
          workspacePort: foregroundWorkspacePort,
          systemMailboxProgressGeneration,
        });
        acceptAutonomousPublication(autonomousPublication);
        emitPhaseLog({
          details: {
            checkpointed: checkpoint.checkpointed,
            checkpointWorkspaceVersion: checkpoint.workspace.version,
            ...(restoredSystemMailboxProgressNeedsCheckpoint && !checkpointed
              ? { restoredSystemMailboxProgressAheadAtCheckpoint: true }
              : {}),
            systemMailboxCheckpointStage,
          },
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_shutdown",
          status: "done",
        });
        readyDurableCheckpointEffects.push(...pendingDurableCheckpointEffects.splice(0));
        runtimeStateDirty = false;
        memberWork.checkpointed();
        checkpointed = true;
        importOrStartupCheckpointPending = false;
        activeWorkspace = checkpoint.workspace;
        systemMailboxProgressedSinceCheckpoint = false;
        canonicalWriteCheckpointCoalescer.recordCheckpoint();
        currentRedactedStatus = checkpoint.workspace.redactedStatus ?? {};
        if (checkpoint.conversationInputAhead === true) {
          checkpointReportedConversationInputAhead = true;
          if (!assistantExecutionBlocked) {
            foregroundWakeObserved = true;
          }
        }
        await finishMailboxImportEffectsOnce();
        return checkpoint;
      };
      const prefetchSystemMailboxAssistantWork = async (): Promise<boolean> => {
        if (assistantExecutionBlocked) return false;
        if (systemMailboxForegroundWakePrefetch) return true;
        const prefetch = await createHostedForegroundMailboxPrefetch({
          lanes: HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
          limitPerLane: mailboxBudget.fetchLimitPerLane,
          requestId: `${requestId}:system-work-assistant-upgrade`,
          runnerInput: baseRunnerInput,
          signal: backgroundWorkSignal,
        });
        const prefetchedItems = (await prefetch.response).items;
        for (const item of prefetchedItems) observeDeviceImportAdmissionConversation(item);
        const conversationReady = prefetchedItems.some((item) => item.lane === "conversation");
        if (!conversationReady && !hostedRuntimeDefaultProcessingWakeIsDue(
          await resolveCurrentSystemMailboxModeWake(),
        )) return false;
        systemMailboxForegroundWakePrefetch = prefetch;
        foregroundWakeObserved = true;
        defaultOwnerWakeObserved = true;
        return true;
      };
      const qualifySystemMailboxForegroundWake = async (wakeObserved: boolean): Promise<boolean> => {
        if (!wakeObserved) return false;
        // A wake is a hint, including an explicit default-owner request. Only
        // current foreground facts justify yielding background work. Blocked
        // invocations cannot read conversation input, so retain their handoff.
        if (assistantExecutionBlocked) return foregroundWakeObserved;
        if (checkpointReportedConversationInputAhead) {
          memberAwaitedWorkObserved = true;
          return true;
        }
        await prefetchSystemMailboxAssistantWork();
        // A checkpoint may report input while the bounded read is in flight.
        foregroundWakeObserved = checkpointReportedConversationInputAhead
          || systemMailboxForegroundWakePrefetch !== null;
        defaultOwnerWakeObserved = foregroundWakeObserved;
        memberAwaitedWorkObserved ||= foregroundWakeObserved;
        return foregroundWakeObserved;
      };
      const checkpointSystemMailboxMode = async (
        stage: string,
        extraCandidates: readonly HostedRuntimeWakeCandidate[] = [],
        checkpointSignal: AbortSignal | null = null,
      ): Promise<HostedWorkspaceCheckpointResponse> => {
        // Completion recording already owns its wake listener and signal.
        if (checkpointSignal) {
          return await publishSystemMailboxCheckpoint(stage, extraCandidates, checkpointSignal);
        }
        while (true) {
          const interruption = createHostedRuntimeCheckpointWakeInterruption({
            enabled: !assistantExecutionBlocked && !hostAbortObserved
              && options.shutdownSignal?.aborted !== true,
            runtimeWakeSignal: options.runtimeWakeSignal ?? null,
            async shouldInterrupt(notification) {
              if (independentCompletionMetadataPending) {
                return await qualifySystemMailboxForegroundWake(true);
              }
              return notification.requestedProcessingMode !== "system_mailbox"
                && options.shutdownSignal?.aborted !== true && !hostAbortObserved;
            },
          });
          let checkpoint: HostedWorkspaceCheckpointResponse | null = null;
          let interrupted: HostedRuntimeCheckpointInterruptedByWakeError | null = null;
          try {
            checkpoint = await publishSystemMailboxCheckpoint(stage, extraCandidates, interruption.signal);
          } catch (error) {
            if (!(error instanceof HostedRuntimeCheckpointInterruptedByWakeError)) throw error;
            interrupted = error;
            activePhaseLogger.close("workspace.checkpoint.idle_shutdown");
          } finally {
            await interruption.dispose();
          }
          const notification = interruption.takeNotification();
          if (checkpoint) {
            // Publication already started: retain its acknowledged version and
            // service the wake without discarding a committed snapshot.
            observeForegroundWake(notification);
            return checkpoint;
          }
          // Cancel construction before waiting for Web to qualify the hint.
          // A spurious hint retries the same dirty checkpoint; a real input
          // unwinds system work into the existing in-place foreground upgrade.
          if (!hostAbortObserved && options.shutdownSignal?.aborted !== true
            && await prefetchSystemMailboxAssistantWork().catch((error: unknown) => {
              // Shutdown can interrupt qualification after construction yielded.
              // Retry the dirty checkpoint with wake cancellation disabled.
              if (backgroundWorkSignal.aborted && error === backgroundWorkSignal.reason) return false;
              throw error;
            })) {
            throw interrupted;
          }
        }
      };
      const checkpointSystemMailboxCompletion = async (
        wake: Awaited<ReturnType<typeof resolveCurrentSystemMailboxModeWake>>,
      ): Promise<void> => {
        if (!independentCompletionMetadataPending || !checkpointed || runtimeStateDirty) return;
        const cleanupWasSaved = independentCompletionMetadataPending === "replay";
        if (cleanupWasSaved && activeWorkspace?.nextWakeAt === wake.nextWakeAt
          && activeWorkspace.nextWakeReason === wake.nextWakeReason
          && activeWorkspace.nextDefaultProcessingWakeAt === wake.nextDefaultProcessingWakeAt
          && activeWorkspace.nextDefaultProcessingWakeReason === wake.nextDefaultProcessingWakeReason
          && !await hasRestoredSystemMailboxProgressAheadOfWorkspace({
            assistantExecutionBlocked,
            workspaceVersion: readExpectedWorkspaceVersion(),
            importedSeq: latestMailboxImport.state.watermarks.system,
            redactedStatus: activeWorkspace.redactedStatus ?? null,
            vaultRoot: restored.vaultRoot,
          })) return;
        await publishSystemMailboxProgress(wake);
      };
      const publishSystemMailboxProgress = async (
        wake: Awaited<ReturnType<typeof resolveCurrentSystemMailboxModeWake>>,
      ): Promise<void> => {
        // Publish the final wake/progress after completion and derived-index
        // maintenance, retaining the archive and its durable replay journal.
        const checkpoint = await checkpointRuntimeRedactedStatus({
          ...wake,
          ...(wake.autonomous ? { nextWakeAutonomous: true as const } : {}),
          reason: "canonical_runtime_commit",
          redactedStatus: currentRedactedStatus,
          workspace: activeWorkspace,
        });
        checkpointReportedConversationInputAhead ||= checkpoint.conversationInputAhead === true;
        activeWorkspace = checkpoint.workspace;
        currentRedactedStatus = checkpoint.workspace.redactedStatus ?? {};
      };
      const saveIndependentCompletion = async (signal: AbortSignal | null): Promise<void> => {
        await importSystemMailboxCompletionTail();
        if (runtimeStateDirty) {
          await checkpointSystemMailboxMode("system_mailbox.checkpoint.independent_completion", [], signal);
        }
      };
      const finishIndependentSystemWorkAfterCheckpoint = async (
        checkpointAfterEffects = true,
      ): Promise<void> => {
        if (systemMailboxForegroundWakePrefetch || readyDurableCheckpointEffects.length === 0) return;
        const completionWakeSignal = createCoalescingRuntimeWakeSignal();
        // A hint may already have been consumed during the preceding checkpoint.
        // Confirm that authority too, while retaining checkpoint-reported input.
        if (await qualifySystemMailboxForegroundWake(foregroundWakeObserved)) return;
        systemMailboxWakeSignal = completionWakeSignal;
        const interruption = createHostedRuntimeCheckpointWakeInterruption({
          enabled: true, runtimeWakeSignal: options.runtimeWakeSignal ?? null,
          // Qualify wakes throughout projection, recording, and checkpointing.
          // Scheduler hints alone must not restart already-checkpointed work.
          async shouldInterrupt(notification) {
            if (!await qualifySystemMailboxForegroundWake(true)) return false;
            completionWakeSignal.notify(notification);
            return true;
          },
        });
        const recordSignal = interruption.signal
          ? AbortSignal.any([backgroundWorkSignal, interruption.signal])
          : backgroundWorkSignal;
        try {
          const projection = await offerVaultShareProjectionBeforeRecording();
          if (projection.outcome !== "completed") return;
          if (projection.result.outcome !== "error") {
            const refresh = await refreshHostedBrowserVaultReplicaFromRuntime({
              attempt: "initial",
              deadlineMs: assistantCronDeadlineMs,
              force: false,
              generatedAt: new Date().toISOString(),
              platform: foregroundRuntime.platform,
              runtimeWakeSignal: systemMailboxWakeSignal,
              signal: runtimeAbortController.signal,
              timeoutMs: null,
              vaultRoot: restored.vaultRoot,
              workspace: activeWorkspace,
            });
            const disposition = classifyHostedBrowserVaultReplicaRefresh(refresh);
            if (disposition.action === "preempt") {
              return;
            }
          }
          if (shouldYieldSystemMailboxWork()) return;
          for (const effect of readyDurableCheckpointEffects.slice()) {
            const completion = await effect({
              signal: recordSignal,
              vaultShareProjectionResult: projection.result,
            });
            readyDurableCheckpointEffects.shift();
            const effectResult = readHostedWorkspaceDurableCheckpointEffectResult(completion, true);
            independentCompletionMetadataPending = effectResult.requiresFollowUpCheckpoint
              && independentCompletionMetadataPending !== "record" ? "replay" : "record";
            runtimeStateDirty ||= effectResult.requiresFollowUpCheckpoint;
            rememberSystemMailboxPostRecordWake(createHostedRuntimeWakeCandidate(
              effectResult.nextWakeAt,
              effectResult.nextWakeReason,
            ));
          }
          if (checkpointAfterEffects) await saveIndependentCompletion(interruption.signal);
        } catch (error) {
          if (!interruption.signal?.aborted) throw error;
        } finally {
          await interruption.dispose();
          systemMailboxWakeSignal = options.runtimeWakeSignal ?? null;
          observeForegroundWake(interruption.takeNotification());
        }
      };
      const canDeferSystemMailboxCheckpointForForeground = (): boolean =>
        systemMailboxForegroundWakePrefetch !== null && !hostAbortObserved
          && options.shutdownSignal?.aborted !== true;
      const checkpointShortSystemMailboxReturnWake = async (
        wake: HostedRuntimePendingWake,
        immediateWake: boolean,
      ): Promise<HostedRuntimePendingWake> => {
        if (!hostedAutonomousWakeNeedsStatusCheckpoint({
          alreadyRecorded: autonomousShortWakeRecorded,
          immediateWake,
          memberAwaitedWorkObserved,
          nowMs: Date.now(),
          wake,
        })) return wake;
        const checkpoint = await checkpointRuntimeRedactedStatus({
          nextWakeAt: wake.nextWakeAt,
          nextWakeReason: wake.nextWakeReason,
          nextWakeAutonomous: true,
          reason: "assistant_runtime_commit",
          redactedStatus: currentRedactedStatus,
          workspace: activeWorkspace,
        });
        activeWorkspace = checkpoint.workspace;
        currentRedactedStatus = checkpoint.workspace.redactedStatus ?? {};
        return {
          nextWakeAt: checkpoint.workspace.nextWakeAt ?? null,
          nextWakeReason: checkpoint.workspace.nextWakeReason ?? null,
        };
      };
      const returnSystemMailboxModeResult = async (
        extraCandidates: readonly HostedRuntimeWakeCandidate[] = [],
      ): Promise<HostedWorkspaceInvocationResult> => {
        const returnStartedAt = performance.now();
        const returnTiming: { completionTailImportMs?: number; checkpointMs?: number; checkpointStage?: string } = {};
        if (assistantCronDeadlineMs !== null
          && Date.now() >= assistantCronDeadlineMs) await prefetchSystemMailboxAssistantWork();
        if (independentCompletionMetadataPending && readyDurableCheckpointEffects.length === 0) {
          const completionTailStartedAt = performance.now();
          await importSystemMailboxCompletionTail();
          returnTiming.completionTailImportMs = Math.round(performance.now() - completionTailStartedAt);
        }
        const checkpointStage = resolveHostedSystemMailboxReturnCheckpointStage({
          canonicalWritePending:
            canonicalWriteCheckpointCoalescer.pendingCheckpoint() !== null,
          foregroundHandoffPending:
            foregroundWakeObserved && importOrStartupCheckpointPending,
          receiptCapacityBlocked:
            canonicalWriteReceiptLogBlocksBackgroundMaintenance(),
        });
        if (!canDeferSystemMailboxCheckpointForForeground() && (checkpointStage || runtimeStateDirty)) {
          const checkpointStartedAt = performance.now();
          returnTiming.checkpointStage = checkpointStage ?? "system_mailbox.checkpoint.independent_work";
          await checkpointSystemMailboxMode(returnTiming.checkpointStage);
          returnTiming.checkpointMs = Math.round(performance.now() - checkpointStartedAt);
        }
        await finishIndependentSystemWorkAfterCheckpoint();
        const systemMailboxState = await readHostedSystemMailboxState(restored.vaultRoot);
        const projectedWake = await resolveCurrentSystemMailboxModeWake(
          extraCandidates,
          systemMailboxState,
        );
        await checkpointSystemMailboxCompletion(projectedWake);
        const defaultOwnerAuthorityObserved =
          defaultOwnerWakeObserved
          || checkpointReportedConversationInputAhead;
        const requestedDefaultOwnerWakeAt = defaultOwnerWakeObserved
          ? new Date(Date.now()).toISOString()
          : assistantCronDeadlineMs !== null
              && Date.now() >= assistantCronDeadlineMs
            ? new Date(assistantCronDeadlineMs).toISOString()
            : (
                !assistantExecutionBlocked
                || checkpointReportedConversationInputAhead
              )
                && hostedRuntimeDefaultProcessingWakeIsDue(projectedWake)
              ? projectedWake.nextDefaultProcessingWakeAt
              : null;
        const defaultOwnerDueNow =
          requestedDefaultOwnerWakeAt !== null
          || projectedWake.assistantCronDueNow;
        const checkpointedReturnWake = await checkpointShortSystemMailboxReturnWake(
          projectedWake,
          requestedDefaultOwnerWakeAt !== null,
        );
        const returnedWake = requestedDefaultOwnerWakeAt
          ? {
              nextWakeAt: requestedDefaultOwnerWakeAt,
              nextWakeReason: HOSTED_ASSISTANT_WAKE_REASON,
            }
          : selectHostedRuntimeReturnWake(checkpointedReturnWake,
              activeWorkspace);
        // A retained device cursor need not leave mailbox lag. Wake the existing
        // owner only after a checkpoint proves progress and retains due work.
        const recheckOwner = resolveHostedSystemMailboxRecheckOwner({
          assistantExecutionBlocked,
          defaultOwnerAuthorityObserved,
          defaultOwnerDueNow,
          initialProgressGeneration: initialSystemMailboxProgressGeneration,
          returnedWake,
          workspace: activeWorkspace,
        });
        systemMailboxForegroundRecheckRequested = recheckOwner === "default";
        const invocationResult = buildHostedRuntimeInvocationResult({
          immediateRecheckRequested: recheckOwner !== null,
          nextWake: returnedWake,
          redactedStatus: await withHostedMailboxProgressStatus({
            assistantExecutionBlocked,
            workspaceVersion: readExpectedWorkspaceVersion(),
            mailboxState: latestMailboxImport.state,
            redactedStatus: currentRedactedStatus,
            systemMailboxState,
            vaultRoot: restored.vaultRoot,
          }),
          mailboxBudgetExhausted: mailboxBudgetExhausted(),
        });
        emitHostedExecutionStructuredLog({
          component: "runtime", phase: "wake.running", level: "info",
          message: "Hosted system mailbox return timing.",
          details: {
            totalMs: Math.round(performance.now() - returnStartedAt),
            ...returnTiming,
          },
        });
        return invocationResult;
      };
      type OrderedMailboxPass = "preempted" | "idle" | { recordedItemId: string };
      const runSystemMailboxLifecycleItem = async (inputItem: {
        allowedRouteActions: HostedSystemMailboxPreparationInput["allowedRouteActions"];
        allowedWakeKinds: HostedSystemMailboxPreparationInput["allowedWakeKinds"];
        stagePrefix: string;
      }): Promise<OrderedMailboxPass> => {
        if (await qualifySystemMailboxForegroundWake(consumeForegroundWake())) {
          return "preempted";
        }
        const acceptedProgressCheckpointOrdinalBeforePreparation =
          acceptedCanonicalSystemProgressCheckpointOrdinal;
        return await withCanonicalWritePersistence(async () => {
          const persistedPreparation = await runHostedWorkspaceCanonicalWriteAtBoundary({
            canonicalWriteCheckpointCoalescer,
            onFailureRedactedStatusChanged(status) {
              currentRedactedStatus = {
                ...currentRedactedStatus,
                ...status,
              };
            },
            previousRedactedStatus: currentRedactedStatus,
            runnerInput: {
              ...baseRunnerInput,
              workspace: activeWorkspace,
            },
            write: async () => {
              const preparation = await prepareHostedSystemMailboxItemForCheckpoint({
                assistantExecutionBlocked,
                batchMemberActions: true,
                allowedRouteActions: inputItem.allowedRouteActions,
                allowedWakeKinds: inputItem.allowedWakeKinds,
                excludedRouteActions: HOSTED_WORKSPACE_SYSTEM_WORK_ACTIONS,
                operatorHomeRoot: restored.operatorHomeRoot,
                retainProcessedItemUntilRecorded: true,
                runtime: foregroundRuntime,
                runtimeLogContext,
                runtimeEnv: invocationRuntimeEnv,
                shouldYieldBackgroundMaintenance: shouldYieldSystemMailboxWork,
                signal: runtimeAbortController.signal,
                vaultRoot: restored.vaultRoot,
              });
              const preparationRecordItem =
                readHostedSystemMailboxCheckpointPreparationRecordItem(
                  preparation,
                );
              if (
                !preparationRecordItem
                || !isHostedSystemMailboxModelFreeExactNotificationItem(
                  preparationRecordItem,
                )
              ) {
                return {
                  exactDeliveryIntentState: null,
                  exactDeliveryEffects: [],
                  exactDeliveryPreparation: null,
                  exactDeliveryRecordItem: null,
                  preparation,
                };
              }

              const deliveryIdempotencyKey = exactSystemMailboxDeliveryKey(preparationRecordItem);
              const exactDeliveryIntentState =
                await resolveHostedAssistantDeliveryIntentState({
                  deliveryIdempotencyKey,
                  vaultRoot: restored.vaultRoot,
                });
              const preferredIntentIds =
                exactDeliveryIntentState && !exactDeliveryIntentState.terminal
                  ? [exactDeliveryIntentState.intentId]
                  : [];
              const preferredIntentIdSet = new Set(preferredIntentIds);
              const exactDeliveryEffects =
                (await collectHostedAssistantDeliverySideEffects({
                  platform: foregroundRuntime.platform,
                  actionApprovalPort:
                    foregroundRuntime.platform.actionApprovalPort ?? null,
                  includeBackgroundDueIntents: false,
                  messageVolumeReceiptPort: foregroundRuntime.platform.effectsPort,
                  preferredIntentIds,
                  vaultRoot: restored.vaultRoot,
                  workspace: activeWorkspace,
                })).filter((effect) =>
                  preferredIntentIdSet.has(effect.effectId)
                );
              const exactDeliveryPreparation = exactDeliveryEffects.length > 0
                ? await prepareHostedAssistantDeliveryEffectsForDispatch({
                    platform: foregroundRuntime.platform,
                    assistantDeliveryEffects: exactDeliveryEffects,
                    materializeWorkspaceArtifacts: restored.materializeWorkspaceArtifacts,
                    signal: runtimeAbortController.signal,
                    selectedNonIdempotentEffectIds: exactDeliveryEffects
                      .filter((effect) =>
                        effect.payload.transportIdempotent !== true
                      )
                      .map((effect) => effect.effectId),
                    vaultRoot: restored.vaultRoot,
                  })
                : null;
              const exactDeliveryRecordItem =
                exactDeliveryEffects.length === 0
                  && exactDeliveryIntentState
                  && !exactDeliveryIntentState.terminal
                  && exactDeliveryIntentState.nextWakeAt
                  ? await retainHostedSystemMailboxItemUntilDeliveryWake({
                      item: preparationRecordItem,
                      nextWakeAt: exactDeliveryIntentState.nextWakeAt,
                      vaultRoot: restored.vaultRoot,
                    })
                  : preparationRecordItem;
              return {
                exactDeliveryIntentState,
                exactDeliveryEffects,
                exactDeliveryPreparation,
                exactDeliveryRecordItem,
                preparation,
              };
            },
          });
          const {
            exactDeliveryIntentState,
            exactDeliveryEffects,
            exactDeliveryPreparation,
            exactDeliveryRecordItem,
            preparation,
          } = persistedPreparation.result;
          const preparationSystemProgressed =
            preparation?.status === "processed"
            && preparation.metrics.systemProgressed === true;
          if (persistedPreparation.canonicalWritePersisted) {
            activeWorkspace = persistedPreparation.workspace;
            currentRedactedStatus =
              persistedPreparation.redactedStatus
              ?? persistedPreparation.workspace?.redactedStatus
              ?? currentRedactedStatus;
          }
          if (
            acceptedCanonicalSystemProgressCheckpointOrdinal
              === acceptedProgressCheckpointOrdinalBeforePreparation
          ) {
            systemMailboxProgressedSinceCheckpoint ||= preparationSystemProgressed;
          }
          if (preparation?.status === "preempted") {
            return "preempted";
          }
          const preparationWake =
            resolveHostedSystemMailboxCheckpointPreparationWake(preparation);
          const projectedWake = await resolveCurrentSystemMailboxModeWake(
            preparationWake ? [preparationWake] : [],
          );
          const resumedBrowserVaultOnlyRecording =
            preparation?.status === "recording"
            && !preparation.checkpointRequired;
          const mustCheckpoint = importOrStartupCheckpointPending
            || hostedSystemMailboxCheckpointPreparationNeedsCheckpoint(preparation)
            || (
              !resumedBrowserVaultOnlyRecording
              && hostedSystemMailboxWakeChangedFromWorkspace({
                nextWakeAt: projectedWake.nextWakeAt,
                nextWakeReason: projectedWake.nextWakeReason,
                workspace: activeWorkspace,
              })
            );
          if (mustCheckpoint) {
            await checkpointSystemMailboxMode(
              `${inputItem.stagePrefix}.checkpoint.prepare`,
              preparationWake ? [preparationWake] : [],
            ).catch(async (error: unknown) => {
              if (error instanceof HostedRuntimeCheckpointInterruptedByWakeError) {
                // No provider call has started. Restore the exact dispatch state
                // before handing the dirty workspace to foreground execution.
                await resetHostedPreparedAssistantDeliveryEffects({
                  effects: exactDeliveryEffects,
                  preparedDispatches:
                    exactDeliveryPreparation?.preparedDispatches ?? null,
                  vaultRoot: restored.vaultRoot,
                });
                runtimeStateDirty = true;
              }
              throw error;
            });
          }
          const pendingWakeBeforeExactDelivery =
            consumePendingRuntimeWakeUnlessShuttingDown({
              runtimeWakeSignal: options.runtimeWakeSignal ?? null,
              shutdownSignal: options.shutdownSignal ?? null,
            });
          const foregroundWakeBeforeExactDelivery = pendingWakeBeforeExactDelivery
            ? observeForegroundWake(pendingWakeBeforeExactDelivery)
            : foregroundWakeObserved;
          const recordItem = exactDeliveryRecordItem
            ?? readHostedSystemMailboxCheckpointPreparationRecordItem(preparation);
          const ownsExactModelFreeDelivery = recordItem !== null
            && isHostedSystemMailboxModelFreeExactNotificationItem(recordItem);
          const preemptBeforeExactDelivery =
            shouldPreemptHostedSystemMailboxExactDelivery({
              assistantCronDueNow: projectedWake.assistantCronDueNow,
              assistantExecutionBlocked,
              checkpointReportedConversationInputAhead,
              deviceSyncDirtyRecordReady: false,
              foregroundWakeBeforeExactDelivery,
              hostAbortObserved,
              ownsExactModelFreeDelivery,
            });
          if (preemptBeforeExactDelivery) {
            if (
              exactDeliveryEffects.length > 0
              && (exactDeliveryPreparation?.preparedDispatches.length ?? 0) > 0
            ) {
              await resetHostedPreparedAssistantDeliveryEffects({
                effects: exactDeliveryEffects,
                preparedDispatches:
                  exactDeliveryPreparation?.preparedDispatches ?? null,
                vaultRoot: restored.vaultRoot,
              });
              await checkpointSystemMailboxMode(
                `${inputItem.stagePrefix}.checkpoint.release_prepared_delivery`,
              );
            }
            return "preempted";
          }
          if (!recordItem) {
            return "idle";
          }
          const batch = preparation?.memberActionBatch;
          let publishedBatchItems: ReadonlySet<string> | undefined;
          const recordSystemMailboxItem = async (recordInput: {
            exactDeliveryCompleted: boolean;
            item: HostedSystemMailboxCheckpointPreparationRecordItem;
            vaultShareProjectionResult?: HostedVaultShareProjectionOfferResult;
          }): Promise<OrderedMailboxPass> => {
            const recordWakeInterruption = createHostedRuntimeCheckpointWakeInterruption({
              enabled: true,
              runtimeWakeSignal: options.runtimeWakeSignal ?? null,
            });
            const recordSignal = recordWakeInterruption.signal
              ? AbortSignal.any([
                  runtimeAbortController.signal,
                  recordWakeInterruption.signal,
                ])
              : runtimeAbortController.signal;
            const recordContext = {
              assistantExecutionBlocked,
              runtime: foregroundRuntime,
              signal: recordSignal,
              vaultRoot: restored.vaultRoot,
            };
            try {
              let needsSnapshot = true;
              if (batch) {
                const result = await recordHostedMemberActionBatch({
                  ...recordContext,
                  alreadyPublished: publishedBatchItems,
                  items: batch,
                });
                orderedMailboxRecordWake = createHostedRuntimeWakeCandidate(result.nextWakeAt, result.nextWakeReason);
                needsSnapshot = result.requiresFollowUpCheckpoint || runtimeStateDirty;
              } else {
                const result = await recordHostedSystemMailboxItemAfterCheckpoint({
                  ...recordContext,
                  item: recordInput.item,
                  operatorHomeRoot: restored.operatorHomeRoot,
                  vaultShareProjectionResult: recordInput.vaultShareProjectionResult,
                });
                orderedMailboxRecordWake = createHostedRuntimeWakeCandidate(
                  recordInput.exactDeliveryCompleted ? null : result.nextWakeAt,
                  isHostedSystemMailboxModelFreeExactNotificationItem(recordInput.item) && result.nextWakeAt
                    ? HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON
                    : result.nextWakeReason ?? null,
                );
                const actionWake = recordInput.exactDeliveryCompleted || recordInput.item.postCheckpointRecord
                  ? null
                  : preparationWake;
                rememberSystemMailboxPostRecordWake(
                  result.deviceSyncWake ?? actionWake ?? createHostedRuntimeWakeCandidate(null, null),
                );
              }
              if (needsSnapshot) {
                await checkpointSystemMailboxMode(
                  `${inputItem.stagePrefix}.checkpoint.record`, [], recordWakeInterruption.signal,
                );
              } else {
                await publishSystemMailboxProgress(await resolveCurrentSystemMailboxModeWake());
              }
            } catch (error) {
              await recordWakeInterruption.dispose();
              if (
                observeForegroundWake(recordWakeInterruption.takeNotification())
              ) {
                return "preempted";
              }
              throw error;
            }
            await recordWakeInterruption.dispose();
            observeForegroundWake(recordWakeInterruption.takeNotification());
            return checkpointReportedConversationInputAhead || shouldYieldSystemMailboxWork()
              ? "preempted"
              : { recordedItemId: recordInput.item.itemId };
          };
          if (ownsExactModelFreeDelivery && exactDeliveryIntentState?.terminal) {
            return await recordSystemMailboxItem({
              exactDeliveryCompleted: true,
              item: recordItem,
            });
          }
          if (ownsExactModelFreeDelivery && exactDeliveryEffects.length === 0) {
            return "preempted";
          }
          if (ownsExactModelFreeDelivery) {
            const persistedDelivery = await runHostedWorkspaceCanonicalWriteAtBoundary({
              previousRedactedStatus: currentRedactedStatus,
              runnerInput: {
                ...baseRunnerInput,
                workspace: activeWorkspace,
              },
              write: async () => {
                await drainHostedPreparedAssistantDeliveries({
                  materializeWorkspaceArtifacts: restored.materializeWorkspaceArtifacts,
                  deliveryTraceContext: {
                    latencyTracePort: foregroundRuntime.platform.latencyTracePort,
                    runtimeAttemptId: input.request.attemptId,
                    runnerIdleTtlMs,
                    commitTimeoutMs: foregroundRuntime.commitTimeoutMs,
                  },
                  actionApprovalPort:
                    foregroundRuntime.platform.actionApprovalPort ?? null,
                  allowPreparedSending: true,
                  assertLiveness: async () => {
                    assertRuntimeNotAborted();
                  },
                  assistantDeliveryEffects: exactDeliveryEffects,
                  effectsPort: foregroundRuntime.platform.effectsPort,
                  forwardedEnv: foregroundRuntime.forwardedEnv,
                  platform: foregroundRuntime.platform,
                  platformEnv: foregroundRuntime.platformEnv,
                  preparedDispatches:
                    exactDeliveryPreparation?.preparedDispatches ?? null,
                  providerFetch:
                    foregroundRuntime.platform.providerFetch ?? null,
                  publicInternetFetch:
                    foregroundRuntime.platform.publicInternetFetch ?? null,
                  shouldYieldBackgroundDelivery: shouldYieldSystemMailboxWork,
                  signal: runtimeAbortController.signal,
                  userEnv: foregroundRuntime.userEnv,
                  vaultRoot: restored.vaultRoot,
                  wake: recordItem.wake,
                });
                const deliveryIdempotencyKey = exactSystemMailboxDeliveryKey(recordItem);
                const refreshedIntentState =
                  await resolveHostedAssistantDeliveryIntentState({
                    deliveryIdempotencyKey,
                    vaultRoot: restored.vaultRoot,
                  });
                const nonterminalDeliveryWakeAt =
                  refreshedIntentState && !refreshedIntentState.terminal
                    ? refreshedIntentState.nextWakeAt
                    : null;
                const refreshedRecordItem =
                  nonterminalDeliveryWakeAt
                    ? await retainHostedSystemMailboxItemUntilDeliveryWake({
                        item: recordItem,
                        nextWakeAt: nonterminalDeliveryWakeAt,
                        vaultRoot: restored.vaultRoot,
                      })
                    : recordItem;
                return {
                  intentState: refreshedIntentState,
                  recordItem: refreshedRecordItem,
                };
              },
            });
            if (persistedDelivery.canonicalWritePersisted) {
              activeWorkspace = persistedDelivery.workspace;
              currentRedactedStatus =
                persistedDelivery.redactedStatus
                ?? persistedDelivery.workspace?.redactedStatus
                ?? currentRedactedStatus;
            }
            if (!persistedDelivery.result.intentState?.terminal) {
              const nextWakeAt = persistedDelivery.result.intentState?.nextWakeAt;
              if (nextWakeAt) {
                await checkpointSystemMailboxMode(
                  `${inputItem.stagePrefix}.checkpoint.delivery_retry`,
                  [createHostedRuntimeWakeCandidate(
                    nextWakeAt,
                    HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
                  )],
                );
              }
              return "preempted";
            }
            return await recordSystemMailboxItem({
              exactDeliveryCompleted: true,
              item: persistedDelivery.result.recordItem,
            });
          }
          const isVaultShareProjectionRecord =
            recordItem.postCheckpointRecord?.kind === "vault-share.projection";
          const isMemberActionRecord =
            recordItem.postCheckpointRecord?.kind === "member-action.outcome-recorded";
          const offerProjection = async () => {
            const opportunity = await offerVaultShareProjectionBeforeRecording(
              resolveHostedSystemMailboxProjectionMode(recordItem),
            );
            if (opportunity.outcome === "preempted") return null;
            if (!isVaultShareProjectionRecord && opportunity.result.outcome === "error") {
              rememberSystemMailboxPostRecordWake(
                await deferHostedSystemMailboxItemAfterVaultShareProjectionFailure({
                  item: recordItem,
                  vaultRoot: restored.vaultRoot,
                }),
              );
              return null;
            }
            return opportunity;
          };
          let projectionOpportunity = isMemberActionRecord ? null : await offerProjection();
          if (!isMemberActionRecord && (!projectionOpportunity || shouldYieldSystemMailboxWork())) {
            return "preempted";
          }
          const browserVaultRefreshAttempt =
            resolveHostedBrowserVaultRefreshAttempt(recordItem) ?? "initial";
          emitPhaseLog({
            details: {
              workspacePresent: activeWorkspace !== null,
              workspaceVersion: activeWorkspace?.version ?? null,
            },
            input,
            requestId,
            stage: "browser_vault.refresh",
            status: "start",
          });
          let refresh: HostedBrowserVaultReplicaRefreshResult;
          try {
            refresh = await refreshHostedBrowserVaultReplicaFromRuntime({
              attempt: browserVaultRefreshAttempt,
              deadlineMs: assistantCronDeadlineMs,
              force: recordItem.wake.kind === "runtime.browser-vault-refresh-requested",
              generatedAt: new Date().toISOString(),
              platform: foregroundRuntime.platform,
              runtimeWakeSignal: options.runtimeWakeSignal ?? null,
              signal: hostAbortSignal
                ? AbortSignal.any([runtimeAbortController.signal, hostAbortSignal])
                : runtimeAbortController.signal,
              timeoutMs: null,
              vaultRoot: restored.vaultRoot,
              workspace: activeWorkspace,
            });
            emitPhaseLog({
              details: buildHostedBrowserVaultRefreshLogDetails(refresh),
              input,
              requestId,
              stage: "browser_vault.refresh",
              status: "done",
            });
          } catch (error) {
            emitPhaseLog({
              error,
              input,
              requestId,
              stage: "browser_vault.refresh",
              status: "fail",
            });
            throw attachHostedRuntimeFailurePhase(error, "browser_vault.refresh");
          }
          const deferMemberActionRefreshFailure = async (): Promise<boolean> => {
            if (!isMemberActionRecord || (
              refresh.status !== "refresh_failed"
              && refresh.status !== "deferred_timeout"
              && refresh.status !== "deferred_source_changed"
            )) return false;
            if (
              hostAbortObserved
              || runtimeAbortController.signal.aborted
              || options.shutdownSignal?.aborted === true
              || shouldYieldSystemMailboxWork()
            ) return true;
            const retryWake = await deferHostedMemberActionAfterBrowserVaultFailure({
              item: recordItem,
              vaultRoot: restored.vaultRoot,
            });
            if (!retryWake) return false;
            rememberSystemMailboxPostRecordWake(retryWake);
            await checkpointSystemMailboxMode(
              `${inputItem.stagePrefix}.checkpoint.browser_vault_retry`,
              [retryWake],
            );
            return true;
          };
          if (await deferMemberActionRefreshFailure()) {
            return "preempted";
          }
          const refreshPreempted = async (): Promise<boolean> => {
            const refreshDisposition = classifyHostedBrowserVaultReplicaRefresh(refresh);
            if (refreshDisposition.action === "retry" && !isMemberActionRecord) {
              if (
                hostAbortObserved
                || runtimeAbortController.signal.aborted
                || options.shutdownSignal?.aborted === true
                || shouldYieldSystemMailboxWork()
              ) return true;
              const retryWake =
                await deferHostedBrowserVaultRefreshSystemMailboxItemAfterTimeout({
                  item: recordItem,
                  vaultRoot: restored.vaultRoot,
                });
              if (retryWake) {
                rememberSystemMailboxPostRecordWake(retryWake);
                await checkpointSystemMailboxMode(
                  `${inputItem.stagePrefix}.checkpoint.browser_vault_timeout_retry`,
                  [retryWake],
                );
                return true;
              }
            }
            if (refreshDisposition.action === "preempt") {
              if (refresh.status === "deferred_runtime_wake") foregroundWakeObserved = true;
              return true;
            }
            return false;
          };
          if (await refreshPreempted()) return "preempted";
          if (shouldYieldSystemMailboxWork()) {
            return "preempted";
          }
          if (isMemberActionRecord) {
            // A newer publish owner wins a conflict. Oversized replicas and
            // exhausted transient retries retire here so later work can run.
            // The canonical outcome is already checkpointed. A lost response is
            // safe to repeat at the ordinary cleanup boundary below.
            publishedBatchItems = await publishHostedMemberActionReceipts({
              items: batch ?? [recordItem],
              runtime: foregroundRuntime,
              signal: runtimeAbortController.signal,
              shouldYield: shouldYieldSystemMailboxWork,
            });
            assertRuntimeNotAborted();
            if (shouldYieldSystemMailboxWork()) {
              return "preempted";
            }
            projectionOpportunity = await offerProjection();
            if (!projectionOpportunity || shouldYieldSystemMailboxWork()) {
              return "preempted";
            }
          }
          return await recordSystemMailboxItem({
            exactDeliveryCompleted: false,
            item: recordItem,
            ...(isVaultShareProjectionRecord
              ? { vaultShareProjectionResult: projectionOpportunity!.result }
              : {}),
          });
        });
      };

      const drainReadyOrderedSystemMailbox = async () => {
        while (true) {
          const pass = await runSystemMailboxLifecycleItem({
            allowedRouteActions: modelFreeRouteActions,
            allowedWakeKinds: modelFreeWakeKinds,
            stagePrefix: "system_mailbox.model_free",
          });
          assertRuntimeNotAborted();
          if (pass === "preempted") return null;

          const state = await readHostedSystemMailboxState(restored.vaultRoot);
          const projectedWake = await resolveCurrentSystemMailboxModeWake([], state);
          // Only a retired item opens the next pass. A retained claim or
          // retry keeps its existing wake and cannot spin in this invocation.
          if (
            pass === "idle"
            || !mailboxHasSuccessorAfterRemoval(state, pass.recordedItemId)
            || !hostedRuntimeWakeIsDue(projectedWake.systemMailboxWakeAt)
            || (!assistantExecutionBlocked && hostedRuntimeDefaultProcessingWakeIsDue(projectedWake))
            || shouldYieldSystemMailboxWork()
          ) return projectedWake;
          // The next pass owns the due queue hint. Keep independent deadlines.
          orderedMailboxRecordWake = null;
        }
      };

      const runSystemMailboxWork = async (): Promise<HostedWorkspaceInvocationResult> => {
        if (canonicalWriteReceiptLogBlocksBackgroundMaintenance()) {
          await checkpointSystemMailboxMode(
            "system_mailbox.checkpoint.receipt_capacity",
          );
        }

        if (await qualifySystemMailboxForegroundWake(consumeForegroundWake())) {
          return await returnSystemMailboxModeResult();
        }

        const initialProjectedWake = await resolveCurrentSystemMailboxModeWake();
        const defaultOwnerDueNow =
          hostedRuntimeDefaultProcessingWakeIsDue(initialProjectedWake);
        const projectedAssistantCronDeadlineMs = Date.parse(
          initialProjectedWake.assistantCronWakeAt ?? "",
        );
        assistantCronDeadlineMs = !assistantExecutionBlocked
          && Number.isFinite(projectedAssistantCronDeadlineMs)
            ? projectedAssistantCronDeadlineMs
            : null;
        if (
          !assistantExecutionBlocked
          && defaultOwnerDueNow
        ) {
          if (await prefetchSystemMailboxAssistantWork()) {
            return await returnSystemMailboxModeResult();
          }
          if (
            importOrStartupCheckpointPending
            || activeWorkspace?.systemMailboxProgressGeneration == null
            || hostedSystemMailboxWakeChangedFromWorkspace({
              nextWakeAt: initialProjectedWake.nextWakeAt,
              nextWakeReason: initialProjectedWake.nextWakeReason,
              workspace: activeWorkspace,
            })
          ) {
            await checkpointSystemMailboxMode(
              "system_mailbox.checkpoint.due_assistant_handoff",
            );
          }
          return await returnSystemMailboxModeResult();
        }

        // Replay durable import journals before starting this admission's
        // independent device and clinical work.
        await finishIndependentSystemWorkAfterCheckpoint(false);
        workspaceSystemWork.resume();
        workspaceSystemWork.kick(modelFreeRouteActions);
        const foregroundArrived = await workspaceSystemWork.waitForCompletion(
          options.runtimeWakeSignal ?? null,
          async (notification) => {
            if (assistantExecutionBlocked) {
              observeForegroundWake(notification);
              return false;
            }
            return await prefetchSystemMailboxAssistantWork();
          },
          assistantCronDeadlineMs,
        );
        if (foregroundArrived) return await returnSystemMailboxModeResult();

        const committedFutureModelFreeWakeAt =
          initialProjectedWake.systemMailboxWakeReason === "mailbox"
          && initialProjectedWake.systemMailboxWakeAt === activeWorkspace?.nextWakeAt
          && activeWorkspace?.nextWakeReason === HOSTED_ASSISTANT_WAKE_REASON
            ? initialProjectedWake.systemMailboxWakeAt
            : null;
        if (
          !importOrStartupCheckpointPending
          && committedFutureModelFreeWakeAt !== null
          && !hostedRuntimeWakeIsDue(committedFutureModelFreeWakeAt)
          && (
            initialProjectedWake.nextWakeAt === null
            || Date.parse(committedFutureModelFreeWakeAt)
              <= Date.parse(initialProjectedWake.nextWakeAt)
          )
        ) {
          consumeForegroundWake();
          return await returnSystemMailboxModeResult();
        }

        const projectedWake = await drainReadyOrderedSystemMailbox();
        if (!projectedWake) return await returnSystemMailboxModeResult();
        await checkpointSystemMailboxCompletion(projectedWake);
        if (
          importOrStartupCheckpointPending
          || (!checkpointed && activeWorkspace?.systemMailboxProgressGeneration == null)
          || hostedSystemMailboxWakeChangedFromWorkspace({
            nextWakeAt: projectedWake.nextWakeAt,
            nextWakeReason: projectedWake.nextWakeReason,
            workspace: activeWorkspace,
          })
        ) {
          await checkpointSystemMailboxMode(
            "system_mailbox.checkpoint.projected_wake",
          );
        }

        consumeForegroundWake();
        return await returnSystemMailboxModeResult();
      };
      try {
        return await runSystemMailboxWork();
      } catch (error) {
        if (!(error instanceof HostedRuntimeCheckpointInterruptedByWakeError)
          || !systemMailboxForegroundWakePrefetch) throw error;
        return await returnSystemMailboxModeResult();
      }
    };
    if (initialMailboxImportResult.bootstrapPending) {
      return await returnInitialMailboxImportBeforeForeground();
    }
    let systemMailboxForegroundWakePrefetch: HostedMailboxPrefixPrefetch | null = null;
    const systemMailboxOwnerSelectionAt = new Date().toISOString();
    selectedSystemMailboxOwnerItem = systemMailboxProcessingMode
      && !assistantExecutionBlocked
      ? findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: null,
          now: systemMailboxOwnerSelectionAt,
          state: await readHostedSystemMailboxState(restored.vaultRoot),
        })
      : null;
    ordinaryConsentedAssistantAskSelected =
      selectedSystemMailboxOwnerItem?.routeAction === "run-assistant-ask"
      && selectedSystemMailboxOwnerItem.wake.kind === "assistant.ask.requested"
      && !isHostedApprovedContinuationSystemMailboxItem(
        selectedSystemMailboxOwnerItem,
      );
    const pendingAssistantInputProjection = ordinaryConsentedAssistantAskSelected
      ? await inspectHostedPendingAssistantInputWakeCandidate({
          vaultRoot: restored.vaultRoot,
        })
      : null;
    if (pendingAssistantInputProjection?.hasCandidate === true) {
      return await returnInitialMailboxImportBeforeForeground({
        assistantWakeAt: systemMailboxOwnerSelectionAt,
      });
    }
    const systemMailboxForegroundOwnerSelected =
      selectedSystemMailboxOwnerItem !== null
      && (
        isHostedApprovedContinuationSystemMailboxItem(
          selectedSystemMailboxOwnerItem,
        )
        || ordinaryConsentedAssistantAskSelected
      );
    if (
      input.request.processingMode === "system_mailbox"
      && !systemMailboxForegroundOwnerSelected
    ) {
      const systemMailboxResult =
        await withCanonicalWritePersistence(returnSystemMailboxProcessingModeAfterInitialImport);
      assertRuntimeNotAborted();
      const returnSystemMailboxResult = (): HostedWorkspaceInvocationResult => {
        emitPhaseLog({
          details: {
            immediateRecheckRequested:
              systemMailboxResult.immediateRecheckRequested === true,
            invocationStatus: systemMailboxResult.status,
            nextWakeAtPresent: systemMailboxResult.nextWakeAt !== null,
          },
          input,
          requestId,
          stage: "runtime.return",
          status: "done",
        });
        return systemMailboxResult;
      };
      if (
        !systemMailboxForegroundRecheckRequested
        || assistantExecutionBlocked
        || runtimeAbortController.signal.aborted
        || options.shutdownSignal?.aborted === true
      ) {
        return returnSystemMailboxResult();
      }
      if (!systemMailboxForegroundWakePrefetch) {
        const foregroundPrefetch = await createHostedForegroundMailboxPrefetch({
          lanes: HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
          limitPerLane: mailboxBudget.fetchLimitPerLane,
          requestId: `${requestId}:system-mailbox-foreground-upgrade`,
          runnerInput: baseRunnerInput,
        });
        if (!(await foregroundPrefetch.response).items.some((item) => item.lane === "conversation")) {
          return returnSystemMailboxResult();
        }
        systemMailboxForegroundWakePrefetch = foregroundPrefetch;
      }
    }
    if (
      shouldCheckpointHostedReplayBudgetProgressBeforeForeground({
        mailboxBudgetExhausted: mailboxBudget.exhausted,
        result: initialMailboxImport,
      })
    ) {
      return await returnInitialMailboxImportBeforeForeground();
    }
    hostedCodexRuntime = await prepareInvocationCodexRuntime();
    workspaceSystemWork.resume();
    // A qualified conversation promotes this invocation without changing its
    // original fence/request. Later wakes compare with the foreground owner.
    const resolveForegroundProcessingMode = () => systemMailboxForegroundWakePrefetch
      ? "default"
      : input.request.processingMode ?? "default";
    if (systemMailboxForegroundWakePrefetch) {
      installCodexProcessPreparationForConversation(hostedCodexRuntime);
    }
    committedWorkspace = checkpointRequestBuilder.latestWorkspace() ?? activeWorkspace;
    const runtimeEnv = hostedCodexRuntime.runtimeEnv;
    let browserVaultReplicaRefreshRequested = false;
    const recordBrowserVaultReplicaRefreshIntent = (
      passResult: HostedWorkspaceRunnerResult,
    ): void => {
      browserVaultReplicaRefreshRequested ||=
        passResult.assistantPhaseResult?.browserVaultReplicaRefreshRequested === true;
      if (browserVaultReplicaRefreshRequested && !imageGenerationController?.hasWork()) {
        // Keep accepted image work alive until its completion is staged. Then
        // publish confirmed journal writes through the existing checkpoint owner.
        setIdleCheckpointStartBy(Date.now());
      }
    };
    const unservicedRecheckWakeKeys = new Set<string>();
    const recordUnservicedRecheckWake = (
      wake: HostedRuntimePendingWake,
    ): void => {
      const wakeKey = buildHostedRuntimeWakeKey(wake);
      if (wakeKey !== null) {
        unservicedRecheckWakeKeys.add(wakeKey);
      }
    };
    let runtimePassOrdinal = 0;
    const runWorkspaceForegroundPass = async (passInput: {
      foregroundCausalOnly?: boolean;
      initialAssistantInputBatch?: HostedWorkspaceRunnerAssistantInputBatch | null;
      initialMailboxImport?: HostedWorkspaceRunnerInput["initialMailboxImport"];
      initialMailboxImportContext?: HostedWorkspaceRunnerMailboxImportContext | null;
      initialMailboxImportLanes?: HostedWorkspaceRunnerInput["initialMailboxImportLanes"];
      initialMailboxPrefetch?: HostedMailboxPrefixPrefetch | null;
      providerStartCriticalPath?: AssistantProviderStartCriticalPathContext | null;
      requestId: string;
      signal?: AbortSignal;
      workspace: HostedWorkspaceState | null;
    }): Promise<HostedWorkspaceRunnerResult> => {
      const providerStartAtWorkspaceForegroundPass =
        stampAssistantProviderStartCriticalPath(
          passInput.providerStartCriticalPath,
          "workspaceForegroundPassStartedAtMonotonicMs",
        );
      const passSignal = passInput.signal ?? runtimeAbortController.signal;
      if (passSignal.aborted) {
        throw readHostedRuntimeAbortReason(passSignal);
      }
      const passOrdinal = runtimePassOrdinal + 1;
      runtimePassOrdinal = passOrdinal;
      const passStartedAtEpochMs = Date.now();
      const foregroundPriorityWorkOrdinalBeforePass = foregroundPriorityWorkOrdinal;
      recordForegroundConversationInputsFromImport(
        passInput.initialMailboxImport,
      );
      const passForeground = hostedMailboxImportHasForegroundConversationWork(
        passInput.initialMailboxImport ?? null,
      ) || hostedAssistantInputBatchHasWork(passInput.initialAssistantInputBatch ?? null);
      emitPhaseLog({
        details: {
          initialMailboxImportProvided: passInput.initialMailboxImport !== undefined,
          passForeground,
          passOrdinal,
          passRequestId: passInput.requestId,
          passWorkspaceVersion: passInput.workspace?.version ?? null,
          workspacePresent: passInput.workspace !== null,
        },
        input,
        requestId,
        stage: "foreground.pass",
        status: "start",
      });
      try {
        let acceptedForegroundPriorityInputNeedsOpaqueQuietWindow = false;
        const initialMailboxAssistantInputIds =
          passInput.initialMailboxImport?.importResult.assistantInputIds ?? [];
        const exactInitialConversationInputIds =
          (passInput.initialMailboxImport?.importResult.conversationImportedCount ?? 0)
            === initialMailboxAssistantInputIds.length
          && initialMailboxAssistantInputIds.length > 0
            ? new Set(initialMailboxAssistantInputIds)
            : new Set<string>();
        const hasExactForegroundConversationInputIdentity = (
          inputId: string,
        ): boolean =>
          unresolvedForegroundConversationInputOrdinals.has(inputId)
          || exactInitialConversationInputIds.has(inputId);
        const passPromise = runHostedWorkspaceUntilIdleOrBudget({
          ...baseRunnerInput,
          kickSystemWork: () => workspaceSystemWork.kick(),
          initialAssistantInputBatch: passInput.initialAssistantInputBatch ?? null,
          initialMailboxImport: passInput.initialMailboxImport,
          initialMailboxImportContext: passInput.initialMailboxImportContext ?? null,
          initialMailboxImportLanes: passInput.initialMailboxImportLanes,
          initialMailboxPrefetch: passInput.initialMailboxPrefetch ?? null,
          requestId: passInput.requestId,
          ...(providerStartAtWorkspaceForegroundPass
            ? {
                providerStartCriticalPath:
                  providerStartAtWorkspaceForegroundPass,
              }
            : {}),
          runtimePassDiagnostics: {
            foreground: passForeground,
            ordinal: passOrdinal,
            startedAtEpochMs: passStartedAtEpochMs,
          },
          runAssistantPhase: async (phaseInput) => {
            const providerStartAtAssistantPhaseCallback =
              stampAssistantProviderStartCriticalPath(
                phaseInput.providerStartCriticalPath,
                "assistantPhaseCallbackStartedAtMonotonicMs",
              );
            recordForegroundConversationInputsFromImport(
              phaseInput.initialMailboxImport,
            );
            const acceptedAssistantInputIds = new Set<string>();
            const releaseAcceptedImageGenerationInputs = async (
              inputIds: readonly string[],
            ) => {
              await imageGenerationController?.releaseAcceptedInputs(
                inputIds,
                async (inputId) =>
                  await hasCompleteAssistantAutoReplyDeliveryTerminalEvidence({
                    inputId,
                    vault: restored.vaultRoot,
                  }),
              );
            };
            // Retry any previously accepted completion whose terminal-evidence
            // read was incomplete or transiently unavailable before planning a
            // new turn, so stale advisory status cannot block another image.
            await releaseAcceptedImageGenerationInputs([]);
            try {
              const phaseAssistantTarget = readConfirmedAssistantTarget();
              const confirmedAssistantTargetEnv = phaseAssistantTarget
                ? {
                    HOSTED_ASSISTANT_MODEL: phaseAssistantTarget.model,
                    HOSTED_ASSISTANT_REASONING_EFFORT:
                      phaseAssistantTarget.reasoningEffort,
                  }
                : null;
              const phaseRuntime = confirmedAssistantTargetEnv
                ? {
                    ...foregroundRuntime,
                    forwardedEnv: {
                      ...foregroundRuntime.forwardedEnv,
                      ...confirmedAssistantTargetEnv,
                    },
                  }
                : foregroundRuntime;
              return await (
                options.runAssistantPhase ?? runHostedWorkspaceAssistantPhase
              )({
                ...phaseInput,
                onProviderRequestStarted: () => {
                  closeDeviceImportAdmission();
                  deferredStartupBackground.kickControllers();
                },
                ...buildInitialAssistantBootstrapPhaseOptions({
                  confirmedAssistantTargetEnv,
                  initialAssistantBootstrap,
                  invocationAssistantTarget,
                  passOrdinal,
                  systemMailboxForegroundWakePrefetch,
                }),
                ...(providerStartAtAssistantPhaseCallback
                  ? {
                      providerStartCriticalPath:
                        providerStartAtAssistantPhaseCallback,
                    }
                  : {}),
                foregroundCausalOnly: passInput.foregroundCausalOnly === true,
                imageGenerationLauncher:
                  imageGenerationController?.launcher ?? null,
                deviceSyncMessagingReturnTarget,
                request: input.request,
                restored,
                runtime: phaseRuntime,
                runtimeIssueProvenance: options.runtimeIssueProvenance ?? null,
                runtimeEnv: {
                  ...runtimeEnv,
                  ...(confirmedAssistantTargetEnv ?? {}),
                },
                beforeProviderAcceptedInputs: async ({
                  acceptedInputs,
                }) => {
                  const acceptedInputsStartedAt = performance.now();
                  if (runtimeOwnerHandoffRequested) {
                    throw new AssistantActiveTurnInputUnavailableError(
                      "Runtime ownership changed; retrying the turn in a fresh invocation.",
                    );
                  }
                  const assistantInputIds = acceptedInputs
                    .filter((acceptedInput) => acceptedInput.source === "assistant-input")
                    .map((acceptedInput) => acceptedInput.id);
                  const acceptedForExecutionAt = new Date().toISOString();
                  for (const assistantInputId of assistantInputIds) {
                    acceptedAssistantInputIds.add(assistantInputId);
                  }
                  const acceptedInputContext =
                    await readHostedAcceptedInputContext({
                      assistantInputIds,
                      vaultRoot: restored.vaultRoot,
                    });
                  for (const latencyTraceInputGroup of
                    acceptedInputContext.latencyTraceInputGroups) {
                    recordHostedAssistantMilestonesBestEffort({
                      context: {
                        assistantInputIds:
                          latencyTraceInputGroup.assistantInputIds,
                        latencyTracePort: runnerPlatform.latencyTracePort ?? null,
                        runtimeAttemptId: input.request.attemptId,
                        source: latencyTraceInputGroup.source,
                      },
                      milestones: [{
                        at: acceptedForExecutionAt,
                        milestone: "assistant_input_accepted_for_execution",
                      }],
                    });
                  }
                  if (acceptedInputContext.conversationActivityReceivedAtEpochMs !== null) {
                    notifyHostedConversationActivityObservedBestEffort(
                      options.onConversationActivityObserved,
                      acceptedInputContext.conversationActivityReceivedAtEpochMs,
                    );
                  }
                  if (acceptedInputContext.foregroundPriorityInputAccepted) {
                    for (const assistantInputId of assistantInputIds) {
                      if (
                        !hasExactForegroundConversationInputIdentity(
                          assistantInputId,
                        )
                        || acceptedForegroundConversationInputIds.has(
                          assistantInputId,
                        )
                      ) {
                        acceptedForegroundPriorityInputNeedsOpaqueQuietWindow =
                          true;
                      }
                      acceptedForegroundConversationInputIds.add(
                        assistantInputId,
                      );
                    }
                  }
                  consumeReadyImageCompletionInputs(assistantInputIds);
                  emitHostedExecutionStructuredLog({
                    component: "runtime", phase: "wake.running", level: "info",
                    message: "Hosted before provider accepted inputs timing.",
                    details: { totalMs: Math.round(performance.now() - acceptedInputsStartedAt) },
                  });
                  return () => {
                    // The accepted-input scope ends at provider return, before
                    // transcript/session persistence and reply dispatch. Re-arm
                    // even when the provider outlasted the admission window.
                    if (acceptedInputContext.foregroundPriorityInputAccepted) {
                      deviceImportAdmissionOpenedAt = Date.now();
                      suspendHostedClinicalEnrichmentForForeground(clinicalEnrichmentController);
                    }
                  };
                },
                signal: passSignal,
              });
            } finally {
              closeDeviceImportAdmission();
              // A reply can acquire terminal evidence before a later phase error.
              // Release invocation-local image status from that durable truth in
              // both success and failure paths; evidence read errors retain it.
              await releaseAcceptedImageGenerationInputs(
                [...acceptedAssistantInputIds],
              );
            }
          },
          signal: passSignal,
          workspace: passInput.workspace,
        });
        let passResult: HostedWorkspaceRunnerResult;
        try {
          passResult = await raceHostedRuntimeCancellation(passPromise, passSignal);
        } catch (error) {
          if (passSignal.aborted && hostAbortDuringCanonicalWritePersistence) {
            passResult = await passPromise;
          } else {
            throw error;
          }
        }
        trackMailboxPostCheckpointEffects(passResult.mailboxPostCheckpointEffectsFinished);
        emitPhaseLog({
          details: {
            assistantProgressed: passResult.assistantPhaseResult?.progressed === true,
            latestWorkspacePresent: passResult.latestWorkspace !== null,
            latestWorkspaceVersion: passResult.latestWorkspace?.version ?? null,
            passForeground,
            passOrdinal,
            passRequestId: passInput.requestId,
            runtimeStateDirty: passResult.runtimeStateDirty,
          },
          input,
          requestId,
          stage: "foreground.pass",
          status: "done",
        });
        if (
          passResult.runtimeStateDirty
          && (
            acceptedForegroundPriorityInputNeedsOpaqueQuietWindow
            || passResult.assistantPhaseResult
              ?.foregroundPrioritySystemCompletionProcessed === true
          )
        ) {
          recordForegroundPriorityWork();
        }
        updateIdleCheckpointTimerAfterWorkspacePass(
          passResult,
          foregroundPriorityWorkOrdinal > foregroundPriorityWorkOrdinalBeforePass,
        );
        recordBrowserVaultReplicaRefreshIntent(passResult);
        return passResult;
      } catch (error) {
        emitPhaseLog({
          details: {
            passForeground,
            passOrdinal,
            passRequestId: passInput.requestId,
          },
          error,
          input,
          requestId,
          stage: "foreground.pass",
          status: "fail",
        });
        throw attachHostedRuntimeFailurePhase(error, "foreground.pass");
      } finally {
        closeDeviceImportAdmission();
      }
    };
    const runBrowserVaultRefreshMaintenance = async (maintenanceInput: {
      signal?: AbortSignal;
      workspace: HostedWorkspaceState | null;
    }): Promise<HostedBrowserVaultReplicaRefreshResult> => {
      const maintenanceSignal = maintenanceInput.signal ?? runtimeAbortController.signal;
      const refreshWakeSignal = createCoalescingRuntimeWakeSignal();
      const qualificationAbortController = new AbortController();
      const qualificationSignal = AbortSignal.any([
        maintenanceSignal,
        qualificationAbortController.signal,
      ]);
      const wakeInterruption = createHostedRuntimeCheckpointWakeInterruption({
        enabled: true,
        runtimeWakeSignal: options.runtimeWakeSignal ?? null,
        async shouldInterrupt(notification) {
          const localWorkPending = (): boolean =>
            runtimeStateDirty
            || runtimeOwnerHandoffRequested
            || options.shutdownSignal?.aborted === true
            || imageGenerationController?.hasWork() === true;
          if (!localWorkPending()
            && (notification.requestedProcessingMode == null
              || notification.requestedProcessingMode === (input.request.processingMode ?? "default"))) {
            const classification = await classifyHostedPostCheckpointWake({
              latencySeed: createHostedRuntimeWakeLatencySeed(notification)!,
              requestId: `${requestId}:browser-vault-wake-classify`,
              signal: qualificationSignal,
            });
            // Local work may have arrived while the bounded mailbox read waited.
            if (!localWorkPending() && classification.caughtUpToEveryLaneHighWater) return false;
          }
          refreshWakeSignal.notify(notification);
          return true;
        },
      });
      emitPhaseLog({
        details: {
          workspacePresent: maintenanceInput.workspace !== null,
          workspaceVersion: maintenanceInput.workspace?.version ?? null,
        },
        input,
        requestId,
        stage: "browser_vault.refresh",
        status: "start",
      });
      try {
        const refresh = await refreshHostedBrowserVaultReplicaFromRuntime({
          attempt: "initial",
          force: browserVaultReplicaRefreshRequested,
          generatedAt: new Date().toISOString(),
          platform: guardedRuntime.platform,
          runtimeWakeSignal: refreshWakeSignal,
          signal: maintenanceSignal,
          timeoutMs: null,
          vaultRoot: restored.vaultRoot,
          workspace: maintenanceInput.workspace,
        });
        emitPhaseLog({
          details: buildHostedBrowserVaultRefreshLogDetails(refresh),
          input,
          requestId,
          stage: "browser_vault.refresh",
          status: "done",
        });
        return refresh;
      } catch (error) {
        if (maintenanceSignal.aborted) {
          activePhaseLogger.close("browser_vault.refresh");
        } else {
          emitPhaseLog({
            error,
            input,
            requestId,
            stage: "browser_vault.refresh",
            status: "fail",
          });
        }
        throw attachHostedRuntimeFailurePhase(error, "browser_vault.refresh");
      } finally {
        qualificationAbortController.abort();
        await wakeInterruption.dispose();
        const notification = wakeInterruption.takeNotification();
        if (notification) options.runtimeWakeSignal?.notify(notification);
      }
    };
    const { createHostedImageGenerationController } = await import(
      "./hosted-runtime/image-generation.ts"
    );
    imageGenerationController = createHostedImageGenerationController({
      notifyReady() {
        options.runtimeWakeSignal?.notify();
      },
      onStarted() {
        runtimeStateDirty = true;
        ensureIdleCheckpointTimerAfterDirtyWork();
      },
      recordRuntimeIssue(issue) {
        recordAssistantRuntimeIssueInputsBestEffort({
          issues: [issue],
          policy: resolveAssistantDiagnosticsPolicy({
            channel: null,
            env: baseRuntimeEnv,
            executionContext: {
              hosted: {
                memberId: input.request.userId,
                releaseSha: options.runtimeIssueProvenance?.releaseSha ?? null,
                runtimeAttemptId: input.request.attemptId,
                runtimeName: options.runtimeIssueProvenance?.runtimeName ?? null,
                userEnvKeys: Object.keys(runtime.userEnv),
              },
            },
          }),
          vault: restored.vaultRoot,
        });
      },
      signal: backgroundWorkSignal,
      shutdownSignal: options.shutdownSignal ?? null,
      vaultRoot: restored.vaultRoot,
      withCanonicalWritePersistence,
    });
    detachedAssistantAskController = createHostedDetachedAssistantAskController({
      assistantAskPort: runtime.platform.assistantAskPort ?? null,
      createGroupSharedReader() {
        return createHostedGroupSharedReader({
          groupToolPort: runtime.platform.groupToolPort ?? null,
        });
      },
      codexHome: hostedCodexRuntime.codexHome,
      logPort: runtime.platform.logPort,
      runtimeLogContext,
      deferUsageUntilAfterDurableCheckpoint(effect) {
        pendingDurableCheckpointEffects.push(effect);
      },
      env: hostedCodexRuntime.runtimeEnv,
      memberId: input.request.userId,
      model: hostedCodexRuntime.runtimeEnv.HOSTED_ASSISTANT_MODEL ?? null,
      modelProvider:
        hostedCodexRuntime.runtimeEnv[
          HOSTED_CODEX_EFFECTIVE_MODEL_PROVIDER_ID_ENV
        ] ?? null,
      onStateMutation() {
        runtimeStateDirty = true;
        ensureIdleCheckpointTimerAfterDirtyWork();
        options.runtimeWakeSignal?.notify();
      },
      resolveRuntimeAuthority: async () => runtimeOwnerHandoffRequested ? "handoff" : "current",
      ...(ordinaryConsentedAssistantAskSelected
        ? {
            selectNextExactItemId:
              selectNextApprovedDetachedAssistantAskItemId,
          }
        : {}),
      usageRecordPort: runtime.platform.usageRecordPort ?? null,
      userEnvKeys: Object.keys(runtime.userEnv),
      vaultRoot: restored.vaultRoot,
    });
    const clinicalEnrichmentCodexRuntime = hostedCodexRuntime;
    clinicalEnrichmentController = createHostedClinicalEnrichmentRunner({
      codexHome: clinicalEnrichmentCodexRuntime.codexHome,
      env: clinicalEnrichmentCodexRuntime.runtimeEnv,
      memberId: input.request.userId,
      modelProvider: clinicalEnrichmentCodexRuntime.runtimeEnv[HOSTED_CODEX_EFFECTIVE_MODEL_PROVIDER_ID_ENV],
      vaultRoot: restored.vaultRoot,
      userEnvKeys: Object.keys(runtime.userEnv),
      usageRecordPort: runtime.platform.usageRecordPort,
      resolveRuntimeAuthority: async () => runtimeOwnerHandoffRequested ? "handoff" : "current",
      async onWorkUpdated(jobId, nextAttemptAt) {
        const job = { vaultRoot: restored.vaultRoot, jobId };
        // A deferral's time is also durable in the job, which its wake reads back.
        const delivered = nextAttemptAt
          ? await setHostedClinicalEnrichmentWakeNextAttempt({ ...job, nextAttemptAt }).then(() => true)
          : await deliverHostedClinicalEnrichmentWake(job);
        workspaceSystemWork.kick();
        return delivered;
      },
      onStateMutation() {
        clinicalEnrichmentWorkObserved = true;
        runtimeStateDirty = true;
        ensureIdleCheckpointTimerAfterDirtyWork();
        // Its own progress must not end the planning wait that yields to member input.
        options.runtimeWakeSignal?.notify({ internal: true });
        recheckPlanningWait();
      },
      onError(error) {
        emitPhaseLog({ error, input, requestId, stage: "runtime", status: "fail" });
      },
    });
    syncHostedClinicalEnrichmentForegroundSuspension(
      clinicalEnrichmentController,
      deviceImportAdmissionOpenedAt,
    );
    pauseDetachedAssistantAskBeforeWorkspaceBoundary = async () => {
      await Promise.all([
        detachedAssistantAskController?.pauseAndRequeue(),
        clinicalEnrichmentController?.pauseAndRequeue(),
      ]);
    };
    closeDetachedAssistantAskBeforeWorkspaceRelease = async () => {
      await Promise.all([
        detachedAssistantAskController?.closeAndRequeue(),
        clinicalEnrichmentController?.closeAndRequeue(),
      ]);
    };
    deferredStartupBackground.attachControllers({
      clinicalEnrichmentController,
      detachedAssistantAskController,
      ordinaryConsentedAssistantAskSelected,
      selectedSystemMailboxOwnerItem,
    });
    if (
      ordinaryConsentedAssistantAskSelected
      && selectedSystemMailboxOwnerItem !== null
    ) {
      const exactController = detachedAssistantAskController;
      const exactItemId = selectedSystemMailboxOwnerItem.itemId;
      startExactDetachedAssistantAsk = () => {
        if (exactDetachedAssistantAskCompletion) {
          return exactDetachedAssistantAskCompletion;
        }
        startExactDetachedAssistantAsk = null;
        const completion = exactController.kickExact(exactItemId);
        exactDetachedAssistantAskCompletion = completion;
        const releaseExactCompletion = () => {
          if (exactDetachedAssistantAskCompletion === completion) {
            exactDetachedAssistantAskCompletion = null;
          }
        };
        void completion.then(releaseExactCompletion, releaseExactCompletion);
        return completion;
      };
    }
    deferredStartupBackground.kickImmediatelyIfNotDeferred();
    const runDurableCheckpointEffectsBestEffort = async (effectOptions: {
      vaultShareProjectionResult?: HostedVaultShareProjectionOfferResult;
      withholdVaultShareDependentEffects?: boolean;
    } = {}): Promise<{
      requiresFollowUpCheckpoint: boolean;
      wake: HostedRuntimePendingWake;
    }> => {
      const effects = [...readyDurableCheckpointEffects];
      let requiresFollowUpCheckpoint = false;
      let durableWake: HostedRuntimePendingWake = {
        nextWakeAt: null,
        nextWakeReason: null,
      };
      const interruption = createHostedRuntimeCheckpointWakeInterruption({
        enabled: effects.length > 0 && options.shutdownSignal?.aborted !== true,
        runtimeWakeSignal: options.runtimeWakeSignal ?? null,
      });
      const effectSignal = interruption.signal
        ? AbortSignal.any([backgroundWorkSignal, interruption.signal])
        : backgroundWorkSignal;
      try {
        for (const effect of effects) {
          try {
            const effectResult =
              effect.vaultShareProjectionFailureWake
              && (
                effect.requiresVaultShareProjectionResult === true
                  ? !effectOptions.vaultShareProjectionResult
                  : effectOptions.withholdVaultShareDependentEffects === true
              )
                ? effect.vaultShareProjectionFailureWake
                : await effect({
                    signal: effectSignal,
                    vaultShareProjectionResult:
                      effectOptions.vaultShareProjectionResult ?? {
                        outcome: guardedRuntime.platform.vaultSharePort ? "error" : "no-port",
                      },
                  });
            if (effectResult?.redactedStatus) {
              redactedStatus = mergeHostedWorkspaceInvocationRedactedStatus(
                redactedStatus,
                effectResult.redactedStatus,
              );
            }
            await checkpointReplayableSystemCompletion(effectResult);
            const effectWake = readHostedWorkspaceDurableCheckpointEffectResult(effectResult);
            requiresFollowUpCheckpoint ||= effectWake.requiresFollowUpCheckpoint;
            if (effectWake.nextWakeAt) {
              const selectedWake = selectEarliestHostedRuntimeWake([
                {
                  at: durableWake.nextWakeAt,
                  reason: durableWake.nextWakeReason,
                },
                {
                  at: effectWake.nextWakeAt,
                  reason: effectWake.nextWakeReason,
                },
              ]);
              durableWake = selectedWake;
            }
          } catch (error) {
            // A durable effect may have changed portable state before failing.
            // Persist that state through the same interruptible checkpoint path.
            requiresFollowUpCheckpoint = true;
            if (interruption.signal?.aborted) {
              break;
            }
            emitPhaseLog({
              error,
              input,
              requestId,
              stage: "workspace.checkpoint.durable_effect",
              status: "fail",
            });
          }
          readyDurableCheckpointEffects.splice(readyDurableCheckpointEffects.indexOf(effect), 1);
        }
      } finally {
        await interruption.dispose();
        const notification = interruption.takeNotification();
        if (notification) options.runtimeWakeSignal?.notify(notification);
      }
      return { requiresFollowUpCheckpoint, wake: durableWake };
    };
    const waitForMailboxPostCheckpointEffects = async (waitOptions: {
      allowRuntimeWakeInterruption?: boolean;
    } = {}): Promise<
      HostedRuntimeMailboxPostCheckpointEffectWaitResult
    > => {
      const pendingCompletions = pendingMailboxPostCheckpointEffectCompletions;
      const shutdownWasSignaled = () => options.shutdownSignal?.aborted === true;
      while (pendingCompletions.size > 0) {
        if (shutdownWasSignaled()) {
          return { kind: "finished" };
        }
        const effectsFinished = Promise.all([
          ...pendingCompletions,
        ]);
        const runtimeWakeSignal = waitOptions.allowRuntimeWakeInterruption === false
          ? null
          : options.runtimeWakeSignal ?? null;
        if (!runtimeWakeSignal) {
          await raceHostedRuntimeCancellation(
            effectsFinished,
            runtimeAbortController.signal,
          );
          continue;
        }

        const wakeAbortController = new AbortController();
        const abortWake = () => {
          wakeAbortController.abort(readHostedRuntimeAbortReason(runtimeAbortController.signal));
        };
        const abortWakeAfterShutdown = () => {
          wakeAbortController.abort(
            options.shutdownSignal?.reason instanceof Error
              ? options.shutdownSignal.reason
              : new Error("Hosted runtime wake wait skipped after shutdown."),
          );
        };
        runtimeAbortController.signal.addEventListener("abort", abortWake, { once: true });
        options.shutdownSignal?.addEventListener("abort", abortWakeAfterShutdown, { once: true });
        let waitResult: HostedRuntimeMailboxPostCheckpointEffectWaitResult;
        let wake: Promise<HostedRuntimeMailboxPostCheckpointEffectWaitResult> =
          Promise.resolve({ kind: "finished" });
        try {
          wake = runtimeWakeSignal.wait(wakeAbortController.signal)
            .then((notification) => ({
              kind: "external_wake" as const,
              notification,
            }))
            .catch((error: unknown) => {
              if (
                wakeAbortController.signal.aborted
                && !runtimeAbortController.signal.aborted
              ) {
                return { kind: "finished" as const };
              }
              throw error;
            });
          waitResult = await Promise.race([
            effectsFinished.then(() => ({ kind: "finished" as const })),
            wake,
          ]);
        } finally {
          runtimeAbortController.signal.removeEventListener("abort", abortWake);
          options.shutdownSignal?.removeEventListener("abort", abortWakeAfterShutdown);
          if (!wakeAbortController.signal.aborted) {
            wakeAbortController.abort();
          }
        }
        if (waitResult.kind === "external_wake") {
          return waitResult;
        }
        if (shutdownWasSignaled()) {
          return { kind: "finished" };
        }
        const deliveredWakeResult = await wake;
        if (deliveredWakeResult.kind === "external_wake") {
          return deliveredWakeResult;
        }
        const pendingWake = consumePendingRuntimeWakeUnlessShuttingDown({
          runtimeWakeSignal,
          shutdownSignal: options.shutdownSignal ?? null,
        });
        if (pendingWake) {
          return {
            kind: "external_wake",
            notification: pendingWake,
          };
        }
      }
      return { kind: "finished" };
    };
    const rebaseCommittedWorkspace = (workspace: HostedWorkspaceState): void => {
      committedWorkspace = workspace;
      pendingWake = {
        nextWakeAt: workspace.nextWakeAt ?? null,
        nextWakeReason: workspace.nextWakeReason ?? null,
      };
      latestSystemWorkWake = null;
      passProducedWakeSinceCheckpoint = false;
      invocationLocalProjectedAssistantWakeKey = null;
      redactedStatus = workspace.redactedStatus
        ?? omitHostedCanonicalWriteReceiptLogStatusFields(redactedStatus)
        ?? {};
      invocationStatus = resolveHostedWorkspaceInvocationStatus({
        mailboxBudgetExhausted: mailboxBudgetExhausted(),
        nextWakeAt: pendingWake.nextWakeAt,
      });
    };
    const checkpointReplayableSystemCompletion = async (
      result: HostedWorkspaceDurableCheckpointEffectResult | null | void,
    ): Promise<void> => {
      if (result?.requiresFollowUpCheckpoint !== false) return;
      const wake = selectHostedRuntimeWakeAfterSystemWork(pendingWake, {
        at: result.nextWakeAt ?? null,
        reason: result.nextWakeReason ?? null,
      });
      const checkpoint = await checkpointRuntimeRedactedStatus({
        ...wake,
        reason: "canonical_runtime_commit",
        redactedStatus,
        workspace: committedWorkspace,
      });
      rebaseCommittedWorkspace(checkpoint.workspace);
    };
    const stageDurableCheckpointFollowUp = (
      workspace: HostedWorkspaceState | null,
      durableWake: HostedRuntimePendingWake,
    ): void => {
      if (workspace) {
        rebaseCommittedWorkspace(workspace);
      }
      const durableWakeFollowsDueAssistant =
        durableWake.nextWakeAt !== null
        && pendingWake.nextWakeAt !== null
        && hostedRuntimeWakeReasonIsAssistant(pendingWake.nextWakeReason)
        && hostedRuntimeWakeIsDue(pendingWake.nextWakeAt)
        && Date.parse(durableWake.nextWakeAt) > Date.parse(pendingWake.nextWakeAt);
      pendingWake = selectHostedRuntimeWakeAfterSystemWork(pendingWake, {
        at: durableWake.nextWakeAt,
        reason: durableWake.nextWakeReason,
      });
      if (durableWake.nextWakeAt !== null) {
        passProducedWakeSinceCheckpoint = true;
        // The selected predecessor is the next step required to expose a
        // masked durable continuation. Presenting it removes only that key;
        // the durable wake stays marked until it is committed or serviced.
        recordUnservicedRecheckWake(pendingWake);
        recordUnservicedRecheckWake(durableWake);
      }
      pendingWakeAfterDueAssistantService = durableWakeFollowsDueAssistant
        ? {
            durableWake: copyHostedRuntimePendingWake(durableWake),
          }
        : null;
      invocationLocalProjectedAssistantWakeKey = null;
      durableCheckpointFollowUpPending = true;
      runtimeStateDirty = true;
      ensureIdleCheckpointStartBy(Date.now());
    };
    const reconcilePendingWakeAfterDueAssistantPass = (input: {
      preservedDueAssistantWakeOnNoProgress: boolean;
    }): void => {
      const heldWake = pendingWakeAfterDueAssistantService;
      if (heldWake === null) {
        return;
      }
      if (input.preservedDueAssistantWakeOnNoProgress) {
        pendingWake = copyHostedRuntimePendingWake(heldWake.durableWake);
        pendingWakeAfterDueAssistantService = null;
        runtimeStateDirty = true;
        ensureIdleCheckpointStartBy(Date.now());
        return;
      }
      const pendingAssistantWakeMs = pendingWake.nextWakeAt === null
        ? Number.NaN
        : Date.parse(pendingWake.nextWakeAt);
      const heldDurableWakeMs = heldWake.durableWake.nextWakeAt === null
        ? Number.NaN
        : Date.parse(heldWake.durableWake.nextWakeAt);
      if (
        hostedRuntimeWakeReasonIsAssistant(pendingWake.nextWakeReason)
        && Number.isFinite(pendingAssistantWakeMs)
        && Number.isFinite(heldDurableWakeMs)
        && pendingAssistantWakeMs <= heldDurableWakeMs
      ) {
        return;
      }

      const reconciledWake = selectEarliestHostedRuntimeWake([
        {
          at: pendingWake.nextWakeAt,
          reason: pendingWake.nextWakeReason,
        },
        {
          at: heldWake.durableWake.nextWakeAt,
          reason: heldWake.durableWake.nextWakeReason,
        },
      ]);
      const wakeChanged = !hostedRuntimePendingWakeMatches(pendingWake, reconciledWake);
      pendingWake = reconciledWake;
      pendingWakeAfterDueAssistantService = null;
      if (wakeChanged) {
        runtimeStateDirty = true;
        ensureIdleCheckpointStartBy(Date.now());
      }
    };
    const drainCleanDurableCheckpointEffects = async (
      effectOptions: Parameters<
        typeof runDurableCheckpointEffectsBestEffort
      >[0] = {},
    ): Promise<boolean> => {
      if (readyDurableCheckpointEffects.length === 0) {
        return false;
      }
      assertRuntimeNotAborted();
      const durableCheckpointEffects = await runDurableCheckpointEffectsBestEffort(
        effectOptions,
      );
      if (!durableCheckpointEffects.requiresFollowUpCheckpoint) {
        return false;
      }
      // These effects did not publish a new workspace. Preserve the wake
      // computed by the current pass instead of rebasing to the old checkpoint.
      stageDurableCheckpointFollowUp(null, durableCheckpointEffects.wake);
      return true;
    };
    type HostedVaultShareOfferWake = {
      deferredForProjection: boolean;
      initialMailboxPrefetch: HostedMailboxPrefixPrefetch | null;
      latencySeed: HostedRuntimeWakeLatencySeed;
    };
    type HostedVaultShareProjectionOpportunity = {
      result: HostedVaultShareProjectionOfferResult;
      wake: HostedVaultShareOfferWake | null;
    };
    const classifyHostedPostCheckpointWake = async (input: {
      latencySeed: HostedRuntimeWakeLatencySeed;
      requestId: string;
      signal?: AbortSignal;
    }): Promise<{
      caughtUpToEveryLaneHighWater: boolean;
      containsOnlyBrowserVaultRefreshWakes: boolean;
      containsOnlyDeviceSyncWakes: boolean;
      wake: HostedVaultShareOfferWake;
    }> => {
      try {
        const initialMailboxPrefetch = await createHostedForegroundMailboxPrefetch({
          lanes: HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
          limitPerLane: mailboxBudget.fetchLimitPerLane,
          requestId: input.requestId,
          runnerInput: baseRunnerInput,
          signal: input.signal,
        });
        const inspection =
          await inspectHostedPreCheckpointSystemMailboxPrefetch(
            initialMailboxPrefetch,
          );
        return {
          caughtUpToEveryLaneHighWater: inspection.caughtUpToEveryLaneHighWater,
          containsOnlyBrowserVaultRefreshWakes:
            inspection.containsOnlyBrowserVaultRefreshWakes,
          containsOnlyDeviceSyncWakes:
            inspection.containsOnlyDeviceSyncWakes,
          wake: {
            deferredForProjection: inspection.containsOnlyDeviceSyncWakes,
            initialMailboxPrefetch,
            latencySeed: input.latencySeed,
          },
        };
      } catch {
        // Failed classification preserves foreground priority.
        return {
          caughtUpToEveryLaneHighWater: false,
          containsOnlyBrowserVaultRefreshWakes: false,
          containsOnlyDeviceSyncWakes: false,
          wake: {
            deferredForProjection: false,
            initialMailboxPrefetch: null,
            latencySeed: input.latencySeed,
          },
        };
      }
    };
    let vaultShareWakeClassificationOrdinal = 0;
    const invocationWorkspaceVersion = input.request.workspaceVersion;
    const invocationProcessingMode = input.request.processingMode;
    const offerHostedVaultShareProjectionDuringIdle = async (input: {
      deferDeviceSyncWakes?: boolean;
      deferredDeviceSyncWake?: HostedVaultShareOfferWake | null;
    } = {}): Promise<HostedVaultShareProjectionOpportunity> => {
      const vaultSharePort = guardedRuntime.platform.vaultSharePort ?? null;
      if (!vaultSharePort) {
        return {
          result: { outcome: "no-port" },
          wake: input.deferredDeviceSyncWake ?? null,
        };
      }

      let deferredDeviceSyncWake = input.deferredDeviceSyncWake ?? null;
      const shutdownWasSignaled = (): boolean =>
        options.shutdownSignal?.aborted === true;
      const classifyWake = async (
        latencySeed: HostedRuntimeWakeLatencySeed,
      ): Promise<{
        mayWaitForProjection: boolean;
        wake: HostedVaultShareOfferWake | null;
      }> => {
        const foregroundWake = {
          deferredForProjection: false,
          initialMailboxPrefetch: null,
          latencySeed: deferredDeviceSyncWake?.latencySeed ?? latencySeed,
        };
        if (
          input.deferDeviceSyncWakes !== true
          || shutdownWasSignaled()
        ) {
          return {
            mayWaitForProjection: false,
            wake: foregroundWake,
          };
        }
        vaultShareWakeClassificationOrdinal += 1;
        const classification = await classifyHostedPostCheckpointWake({
          latencySeed,
          requestId:
            `${requestId}:vault-share-wake-classify:${vaultShareWakeClassificationOrdinal}`,
        });
        // A fully caught-up empty prefix is a notification, not new work.
        // Retaining it as a foreground wake would dirty the runtime again
        // before checkpoint-backed completions can drain.
        if (
          !shutdownWasSignaled()
          && !runtimeStateDirty
          && !imageGenerationController?.hasCompleted()
          && (latencySeed.requestedProcessingMode == null
            || latencySeed.requestedProcessingMode === (invocationProcessingMode ?? "default"))
          && classification.caughtUpToEveryLaneHighWater
        ) {
          return { mayWaitForProjection: true, wake: null };
        }
        return {
          mayWaitForProjection:
            !shutdownWasSignaled()
            && classification.containsOnlyDeviceSyncWakes,
          wake: {
            ...classification.wake,
            latencySeed: deferredDeviceSyncWake?.latencySeed ?? latencySeed,
          },
        };
      };
      const rememberDeferredDeviceSyncWake = (
        wake: HostedVaultShareOfferWake | null,
      ): void => {
        if (wake) deferredDeviceSyncWake = wake;
      };
      const runtimeWakeSignal = options.runtimeWakeSignal ?? null;
      const consumePendingProjectionWake = async (): Promise<
        HostedVaultShareOfferWake | null
      > => {
        const latencySeed = consumePendingHostedRuntimeWake(
          runtimeWakeSignal,
          options.shutdownSignal ?? null,
        );
        if (!latencySeed) {
          return null;
        }
        const classification = await classifyWake(latencySeed);
        if (!classification.mayWaitForProjection) {
          return classification.wake;
        }
        rememberDeferredDeviceSyncWake(classification.wake);
        return null;
      };
      type VaultShareOwnedStageWaitResult<T> =
        | { kind: "external_wake"; notification: RuntimeWakeNotification }
        | { kind: "finished" }
        | { kind: "stage"; value: T };
      const waitForOwnedProjectionStage = async <T,>(
        runStage: () => Promise<T>,
      ): Promise<
        | { kind: "completed"; value: T }
        | { kind: "preempted"; wake: HostedVaultShareOfferWake | null }
      > => {
        const stage = runStage();
        const finishAfterCancellation = async (): Promise<
          { kind: "preempted"; wake: HostedVaultShareOfferWake | null }
        > => {
          await stage.catch(() => undefined);
          if (runtimeAbortController.signal.aborted) {
            throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
          }
          return { kind: "preempted", wake: deferredDeviceSyncWake };
        };
        if (!runtimeWakeSignal) {
          try {
            const value = await stage;
            if (runtimeAbortController.signal.aborted) {
              throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
            }
            if (shutdownWasSignaled()) {
              return await finishAfterCancellation();
            }
            return {
              kind: "completed",
              value,
            };
          } catch (error) {
            if (shutdownWasSignaled() && !runtimeAbortController.signal.aborted) {
              return await finishAfterCancellation();
            }
            throw error;
          }
        }

        const stageResult = stage.then((value) => ({
          kind: "stage" as const,
          value,
        }));
        while (true) {
          if (shutdownWasSignaled()) {
            return await finishAfterCancellation();
          }
          if (runtimeAbortController.signal.aborted) {
            await stage.catch(() => undefined);
            throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
          }

          const wakeAbortController = new AbortController();
          const abortWake = () => {
            wakeAbortController.abort(
              readHostedRuntimeAbortReason(runtimeAbortController.signal),
            );
          };
          const abortWakeAfterShutdown = () => {
            wakeAbortController.abort(
              options.shutdownSignal?.reason instanceof Error
                ? options.shutdownSignal.reason
                : new Error("Hosted vault-share projection stage skipped after shutdown."),
            );
          };
          runtimeAbortController.signal.addEventListener("abort", abortWake, { once: true });
          options.shutdownSignal?.addEventListener("abort", abortWakeAfterShutdown, { once: true });
          if (shutdownWasSignaled()) {
            abortWakeAfterShutdown();
          }
          let waitResult: VaultShareOwnedStageWaitResult<T> = { kind: "finished" };
          let wake: Promise<VaultShareOwnedStageWaitResult<T>> = Promise.resolve({
            kind: "finished",
          });
          try {
            wake = runtimeWakeSignal.wait(wakeAbortController.signal)
              .then((notification) => ({
                kind: "external_wake" as const,
                notification,
              }))
              .catch((error: unknown) => {
                if (
                  wakeAbortController.signal.aborted
                  && !runtimeAbortController.signal.aborted
                ) {
                  return { kind: "finished" as const };
                }
                throw error;
              });
            try {
              waitResult = await Promise.race([stageResult, wake]);
            } catch (error) {
              await stage.catch(() => undefined);
              if (runtimeAbortController.signal.aborted) {
                throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
              }
              if (shutdownWasSignaled()) {
                return { kind: "preempted", wake: deferredDeviceSyncWake };
              }
              throw error;
            }
          } finally {
            runtimeAbortController.signal.removeEventListener("abort", abortWake);
            options.shutdownSignal?.removeEventListener("abort", abortWakeAfterShutdown);
            if (!wakeAbortController.signal.aborted) {
              wakeAbortController.abort();
            }
          }

          if (waitResult.kind === "external_wake") {
            const latencySeed = createHostedRuntimeWakeLatencySeed(waitResult.notification);
            if (!latencySeed) {
              continue;
            }
            const classification = await classifyWake(latencySeed);
            if (!classification.mayWaitForProjection) {
              if (runtimeAbortController.signal.aborted) {
                throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
              }
              return { kind: "preempted", wake: classification.wake };
            }
            rememberDeferredDeviceSyncWake(classification.wake);
            continue;
          }

          const deliveredWakeResult = await wake;
          if (deliveredWakeResult.kind === "external_wake") {
            const latencySeed = createHostedRuntimeWakeLatencySeed(
              deliveredWakeResult.notification,
            );
            if (latencySeed) {
              const classification = await classifyWake(latencySeed);
              if (!classification.mayWaitForProjection) {
                return { kind: "preempted", wake: classification.wake };
              }
              rememberDeferredDeviceSyncWake(classification.wake);
            }
          }

          if (waitResult.kind !== "stage") {
            return await finishAfterCancellation();
          }
          if (runtimeAbortController.signal.aborted) {
            throw readHostedRuntimeAbortReason(runtimeAbortController.signal);
          }
          if (shutdownWasSignaled()) {
            return { kind: "preempted", wake: deferredDeviceSyncWake };
          }
          const pendingWake = await consumePendingProjectionWake();
          return pendingWake
            ? { kind: "preempted", wake: pendingWake }
            : { kind: "completed", value: waitResult.value };
        }
      };

      const pendingWake = await consumePendingProjectionWake();
      if (pendingWake) {
        return {
          result: { outcome: "preempted" },
          wake: pendingWake,
        };
      }
      if (shutdownWasSignaled()) {
        return {
          result: { outcome: "preempted" },
          wake: deferredDeviceSyncWake,
        };
      }
      if (pendingOwnedVaultShareProjection) {
        return {
          result: { outcome: "preempted" },
          wake: deferredDeviceSyncWake,
        };
      }

      const offerStage = await waitForOwnedProjectionStage(
        () => startOwnedVaultShareProjection({
          workspace: committedWorkspace,
          vaultRoot: restored.vaultRoot,
          vaultSharePort,
        }),
      );
      if (offerStage.kind === "preempted") {
        return {
          result: { outcome: "preempted" },
          wake: offerStage.wake,
        };
      }
      logHostedVaultShareProjectionOfferOutcome(offerStage.value);
      return {
        result: offerStage.value,
        wake: deferredDeviceSyncWake,
      };
    };
    const resolveCanonicalWriteDueAssistantServiceBarrierKey = (): string | null => {
      if (
        pendingWakeAfterDueAssistantService === null
        || hotProjectedWakeAttemptedKey === null
        || buildHostedRuntimeWakeKey(pendingWake)
          !== hotProjectedWakeAttemptedKey
      ) {
        return null;
      }
      return hotProjectedWakeAttemptedKey;
    };
    const overlayPendingWakeOnCommittedWorkspace = (
      checkpointPendingBeforePass: boolean,
      presentedProjectedWakeKey: string | null,
    ): HostedWorkspaceState | null => {
        if (committedWorkspace === null) {
          return null;
        }
        let passWake = pendingWake;
        if (presentedProjectedWakeKey !== null) {
          return {
            ...committedWorkspace,
            nextWakeAt: pendingWake.nextWakeAt,
            nextWakeReason: pendingWake.nextWakeReason,
            redactedStatus: overlayHostedRuntimePendingRedactedStatus({
              committedStatus: committedWorkspace.redactedStatus ?? null,
              pendingStatus: redactedStatus,
            }),
          };
        }
        if (
          checkpointPendingBeforePass
          && hostedRuntimeWakeReasonIsAssistant(committedWorkspace.nextWakeReason ?? null)
          && hostedRuntimeWakeIsDue(committedWorkspace.nextWakeAt ?? null)
        ) {
          passWake =
            pendingWake.nextWakeAt !== null
              && hostedRuntimeWakeReasonIsAssistant(pendingWake.nextWakeReason)
              && !hostedRuntimeWakeIsDue(pendingWake.nextWakeAt)
              ? pendingWake
              : { nextWakeAt: null, nextWakeReason: null };
        } else if (checkpointPendingBeforePass) {
          passWake = {
            nextWakeAt: committedWorkspace.nextWakeAt ?? null,
            nextWakeReason: committedWorkspace.nextWakeReason ?? null,
          };
        }
        return {
          ...committedWorkspace,
          nextWakeAt: passWake.nextWakeAt,
          nextWakeReason: passWake.nextWakeReason,
          redactedStatus: overlayHostedRuntimePendingRedactedStatus({
            committedStatus: committedWorkspace.redactedStatus ?? null,
            pendingStatus: redactedStatus,
          }),
        };
      };
      let readyImageCompletionInputBatch:
        HostedWorkspaceRunnerAssistantInputBatch | null = null;
      const flushImageGenerationWork = async (): Promise<void> => {
        const controller = imageGenerationController;
        if (!controller) {
          return;
        }
        const canonicalWriteCount = await controller.flushCanonicalWrites(
          async (write, metadata) => {
            const workspace = overlayPendingWakeOnCommittedWorkspace(
              runtimeStateDirty,
              resolveCanonicalWriteDueAssistantServiceBarrierKey(),
            );
            const persisted = await runHostedWorkspaceCanonicalWriteAtBoundary({
              generatedImageRetentionWakeAt: metadata.retentionWakeAt,
              previousRedactedStatus: workspace?.redactedStatus ?? redactedStatus,
              runnerInput: {
                ...baseRunnerInput,
                workspace,
              },
              write,
            });
            if (persisted.canonicalWritePersisted && persisted.workspace) {
              rebaseCommittedWorkspace(persisted.workspace);
            } else {
              redactedStatus = mergeHostedWorkspaceInvocationRedactedStatus(
                redactedStatus,
                persisted.redactedStatus ?? {},
              );
            }
          },
        );
        const stagedInputIds = await controller.stageCompleted();
        if (canonicalWriteCount > 0 || stagedInputIds.length > 0) {
          runtimeStateDirty = true;
          ensureIdleCheckpointTimerAfterDirtyWork();
        }
        if (stagedInputIds.length > 0) {
          readyImageCompletionInputBatch = {
            assistantInputIds: [
              ...(readyImageCompletionInputBatch?.assistantInputIds ?? []),
              ...stagedInputIds,
            ],
            emailDeliveryContexts: [],
            linqDeliveryContexts: [],
          };
        }
      };
      const prependReadyImageCompletionInputs = (
        batch: HostedWorkspaceRunnerAssistantInputBatch | null,
      ): HostedWorkspaceRunnerAssistantInputBatch | null => {
        const completionBatch = readyImageCompletionInputBatch;
        if (!completionBatch || completionBatch.assistantInputIds.length === 0) {
          return batch;
        }
        if (!batch || batch.assistantInputIds.length === 0) {
          return completionBatch;
        }
        const readBatchRecords = (
          inputBatch: HostedWorkspaceRunnerAssistantInputBatch,
        ) => inputBatch.assistantInputRecords
          ? [...inputBatch.assistantInputRecords]
          : inputBatch.assistantInputIds.map((assistantInputId, index) => ({
              assistantInputId,
              ...(inputBatch.emailDeliveryContexts[index]
                ? {
                    emailDeliveryContext:
                      inputBatch.emailDeliveryContexts[index],
                  }
                : {}),
              ...(inputBatch.linqDeliveryContexts[index]
                ? {
                    linqDeliveryContext:
                      inputBatch.linqDeliveryContexts[index],
                  }
                : {}),
            }));
        const completionInputIdSet = new Set(
          completionBatch.assistantInputIds,
        );
        const combinedRecords = [
          ...readBatchRecords(completionBatch),
          ...readBatchRecords(batch).filter((record) =>
            !completionInputIdSet.has(record.assistantInputId)
          ),
        ];
        return {
          assistantInputIds: combinedRecords.map((record) =>
            record.assistantInputId
          ),
          assistantInputRecords: combinedRecords,
          emailDeliveryContexts: combinedRecords.flatMap((record) =>
            record.emailDeliveryContext ? [record.emailDeliveryContext] : []
          ),
          linqDeliveryContexts: combinedRecords.flatMap((record) =>
            record.linqDeliveryContext ? [record.linqDeliveryContext] : []
          ),
        };
      };
      const consumeReadyImageCompletionInputs = (
        acceptedInputIds: readonly string[],
      ): void => {
        const readyBatch = readyImageCompletionInputBatch;
        if (!readyBatch) {
          return;
        }
        const acceptedInputIdSet = new Set(acceptedInputIds);
        const retainedInputIds = readyBatch.assistantInputIds.filter(
          (inputId) => !acceptedInputIdSet.has(inputId),
        );
        if (retainedInputIds.length === readyBatch.assistantInputIds.length) {
          return;
        }
        readyImageCompletionInputBatch = retainedInputIds.length === 0
          ? null
          : {
              ...readyBatch,
              assistantInputIds: retainedInputIds,
            };
      };
      const absorbForegroundPassResult = (
        passResult: HostedWorkspaceRunnerResult,
        passWorkspace: HostedWorkspaceState | null,
        previousPendingWake: HostedRuntimePendingWake,
        presentedProjectedWakeKey: string | null,
        preserveDueWakeOnNoProgress: boolean,
      ): void => {
        memberWork.absorb(passResult);
        memberAwaitedWorkObserved ||= hostedPassHasMemberAwaitedWork(passResult);
        const checkpointPendingBeforePass = runtimeStateDirty;
        const previousInvocationLocalProjectedAssistantWakeKey =
          invocationLocalProjectedAssistantWakeKey;
        const previousPendingWakeKey = buildHostedRuntimeWakeKey(previousPendingWake);
        pendingDurableCheckpointEffects.push(...passResult.afterDurableCheckpoint);
        systemMailboxProgressedSinceCheckpoint ||=
          passResult.assistantPhaseResult?.systemMailboxProgressed === true;

        const committedPassWorkspace = resolveHostedWorkspaceRunnerCommittedWorkspace({
          result: passResult,
          workspace: passWorkspace,
        });
        const assistantContinuationWakeAt =
          passResult.assistantPhaseResult?.nextWakeAt ?? null;
        const assistantContinuationWake =
          assistantContinuationWakeAt !== null
          && hostedRuntimeWakeReasonIsAssistant(
            passResult.assistantPhaseResult?.nextWakeReason ?? null,
          )
            ? {
                nextWakeAt: assistantContinuationWakeAt,
                nextWakeReason:
                  passResult.assistantPhaseResult?.nextWakeReason ?? null,
              }
            : null;
        const passWake = resolveHostedWorkspaceRunNextWake({
          assistantPhaseResult: passResult.assistantPhaseResult,
          committedWorkspace: committedPassWorkspace,
          mailboxImportRetryAt: passResult.mailboxRetryAt
            ?? passResult.latestMailboxImport.importResult.nextRetryAt
            ?? null,
          nowMs: Date.now(),
        });
        const replaceWake = shouldReplaceHostedWorkspaceInvocationWake(passResult)
          || (presentedProjectedWakeKey !== null
            && hostedRuntimeWakeReasonIsAssistant(previousPendingWake.nextWakeReason)
            && passResult.assistantPhaseResult !== null
            && Object.hasOwn(passResult.assistantPhaseResult, "nextWakeAt"));
        const invocationLocalAssistantWakeAt =
          passResult.assistantPhaseResult?.invocationLocalAssistantWakeAt ?? null;
        const passProjectedAssistantWakeKey =
          invocationLocalAssistantWakeAt !== null
          && passResult.assistantPhaseResult?.nextWakeAt === invocationLocalAssistantWakeAt
          && hostedRuntimeWakeReasonIsAssistant(
            passResult.assistantPhaseResult.nextWakeReason ?? null,
          )
            ? buildHostedRuntimeWakeKey({
                nextWakeAt: invocationLocalAssistantWakeAt,
                nextWakeReason: passResult.assistantPhaseResult.nextWakeReason ?? null,
              })
            : null;
        const passProducedDefaultWake =
          replaceWake
          || passProjectedAssistantWakeKey !== null
          || passResult.mailboxRetryAt !== null
          || (passResult.latestMailboxImport.importResult.nextRetryAt ?? null) !== null;
        const presentedDefaultWakeKey =
          passResult.assistantPhaseResult
          && hostedRuntimeWakeIsDue(passWorkspace?.nextWakeAt ?? null)
            ? buildHostedRuntimeWakeKey({
                nextWakeAt: passWorkspace?.nextWakeAt ?? null,
                nextWakeReason: passWorkspace?.nextWakeReason ?? null,
              })
            : null;
        observeServicedDueWake({
          key: presentedDefaultWakeKey,
          passResult,
          passWake,
          passWorkspace,
          servicedDueWakeKeys,
          unservicedRecheckWakeKeys,
        });
        tagServicedDueWake(passWake, servicedDueWakeKeys);
        const nowMs = Date.now();
        const wakeResolution = resolvePendingWakeAfterForegroundPass({
          assistantProjectedWakeKey: passProjectedAssistantWakeKey,
          checkpointPendingBeforePass: checkpointPendingBeforePass
            && passResult.assistantPhaseResult?.runtimeProjectionCheckpointRequested !== true,
          passWake,
          presentedProjectedWakeKey,
          previousPendingWake,
          previousPendingWakeIsForeground:
            previousPendingWakeKey !== null
            && previousPendingWakeKey
              === previousInvocationLocalProjectedAssistantWakeKey,
          preserveDueWakeOnNoProgress,
          replaceWake,
          nowMs,
        });
        pendingWake = wakeResolution.pendingWake;
        // The older due token remains checkpoint authority until its hot
        // service attempt is committed. Retain a distinct later assistant
        // obligation in the existing successor slot instead of dropping it.
        if (
          checkpointPendingBeforePass
          && presentedProjectedWakeKey === null
          && assistantContinuationWake !== null
          && hotProjectedWakeAttemptedKey !== null
          && buildHostedRuntimeWakeKey(previousPendingWake)
            === hotProjectedWakeAttemptedKey
          && previousPendingWake.nextWakeAt !== null
          && hostedRuntimeWakeReasonIsAssistant(previousPendingWake.nextWakeReason)
          && hostedRuntimeWakeIsDue(previousPendingWake.nextWakeAt)
          && Date.parse(assistantContinuationWake.nextWakeAt)
            > Date.parse(previousPendingWake.nextWakeAt)
          && hostedRuntimePendingWakeMatches(pendingWake, previousPendingWake)
        ) {
          pendingWakeAfterDueAssistantService = {
            durableWake: selectEarliestHostedRuntimeWake([
              {
                at: pendingWakeAfterDueAssistantService?.durableWake.nextWakeAt ?? null,
                reason:
                  pendingWakeAfterDueAssistantService?.durableWake.nextWakeReason ?? null,
              },
              {
                at: assistantContinuationWake.nextWakeAt,
                reason: assistantContinuationWake.nextWakeReason,
              },
            ]),
          };
        }
        if (passProducedDefaultWake && passWake.nextWakeAt !== null) {
          passProducedWakeSinceCheckpoint = true;
          recordUnservicedRecheckWake(passWake);
        }
        if (passResult.assistantPhaseResult !== null) {
          reconcilePendingWakeAfterDueAssistantPass({
            preservedDueAssistantWakeOnNoProgress:
              wakeResolution.preservedDueAssistantWakeOnNoProgress,
          });
        }
        const pendingWakeKey = buildHostedRuntimeWakeKey(pendingWake);
        const committedWakeKey = buildHostedRuntimeWakeKey({
          nextWakeAt: committedWorkspace?.nextWakeAt ?? null,
          nextWakeReason: committedWorkspace?.nextWakeReason ?? null,
        });
        const passProjectedAssistantWake =
          passProjectedAssistantWakeKey !== null
          && pendingWakeKey !== null
          && pendingWakeKey === passProjectedAssistantWakeKey
          && hostedRuntimeWakeReasonIsAssistant(pendingWake.nextWakeReason);
        if (passProjectedAssistantWake) {
          const preservesUnprovenPreviousWake =
            pendingWakeKey === previousPendingWakeKey
            && previousInvocationLocalProjectedAssistantWakeKey !== previousPendingWakeKey;
          invocationLocalProjectedAssistantWakeKey =
            pendingWakeKey !== presentedDefaultWakeKey
              && pendingWakeKey !== committedWakeKey
              && !preservesUnprovenPreviousWake
              ? pendingWakeKey
              : null;
        } else if (pendingWakeKey !== invocationLocalProjectedAssistantWakeKey) {
          invocationLocalProjectedAssistantWakeKey = null;
        }
        redactedStatus = mergeHostedWorkspaceInvocationRedactedStatus(
          redactedStatus,
          buildHostedWorkspaceRunnerRedactedStatus(passResult),
        );
        const passStatus = resolveHostedWorkspaceInvocationStatus({
          mailboxBudgetExhausted: mailboxBudgetExhausted(),
          nextWakeAt: passWake.nextWakeAt,
        });
        const baseStatus = replaceWake
          ? passStatus
          : mergeHostedWorkspaceInvocationStatus(invocationStatus, passStatus);
        invocationStatus = baseStatus === "budget_exhausted"
          ? baseStatus
          : pendingWake.nextWakeAt !== null
          ? "scheduled"
          : baseStatus;
        runtimeStateDirty ||= passResult.runtimeStateDirty;
      };
      const runForegroundPass = async (wakeInput: {
        foregroundCausalOnly?: boolean;
        initialAssistantInputBatch?: HostedWorkspaceRunnerAssistantInputBatch | null;
        initialMailboxImport?: HostedWorkspaceRunnerInput["initialMailboxImport"];
        initialMailboxImportContext?: HostedWorkspaceRunnerMailboxImportContext | null;
        initialMailboxImportLanes?: HostedWorkspaceRunnerInput["initialMailboxImportLanes"];
        initialMailboxPrefetch?: HostedMailboxPrefixPrefetch | null;
        providerStartCriticalPath?: AssistantProviderStartCriticalPathContext | null;
        latencySeed?: HostedRuntimeWakeLatencySeed | null;
        projectedWakeKey?: string | null;
        preserveDueWakeOnNoProgress?: boolean;
        requestIdKind: "checkpoint-interrupt" | "checkpoint-wake" | "idle-wake";
        signal?: AbortSignal;
      }): Promise<HostedWorkspaceRunnerResult> => {
        const providerStartAtForegroundPass =
          stampAssistantProviderStartCriticalPath(
            wakeInput.providerStartCriticalPath,
            "foregroundPassStartedAtMonotonicMs",
          );
        const shouldContinueForegroundCausalPass = (
          passResult: HostedWorkspaceRunnerResult,
        ): boolean =>
          (
            passResult.pendingEffectsContinuationWakeAt !== null
            || (
              wakeInput.foregroundCausalOnly === true
              && passResult.assistantPhaseResult?.progressed === true
            )
          )
          && !mailboxBudgetExhausted()
          && readHostedWorkspaceInvocationRedactedNumber(
            buildHostedWorkspaceRunnerRedactedStatus(passResult),
            "hostedSystemMailboxRetryableFailed",
          ) === 0;
        const runSingleForegroundPass = async (
          singleWakeInput: typeof wakeInput,
        ): Promise<HostedWorkspaceRunnerResult> => {
          idleWakeOrdinal += 1;
          const previousPendingWake = pendingWake;
          const checkpointPendingBeforePass = runtimeStateDirty;
          const requestedProjectedWakeKey =
            singleWakeInput.projectedWakeKey ?? null;
          const presentedProjectedWakeKey =
            requestedProjectedWakeKey !== null
            && requestedProjectedWakeKey
              === buildHostedRuntimeWakeKey(previousPendingWake)
            && hostedRuntimeWakeIsDue(previousPendingWake.nextWakeAt)
              ? requestedProjectedWakeKey
              : null;
          const passWorkspace = overlayPendingWakeOnCommittedWorkspace(
            checkpointPendingBeforePass,
            presentedProjectedWakeKey,
          );
          if (presentedProjectedWakeKey !== null) {
            // Device timers enter the same mailbox claim owner as startup recovery.
            await workspaceSystemWork.recoverProjectedWake(passWorkspace);
          }
          if (!runtimeOwnerHandoffRequested && !backgroundWorkSignal.aborted) {
            // Continued foreground work keeps this invocation alive after a
            // checkpoint. Resume its paused clinical continuation as well.
            clinicalEnrichmentController?.resume();
          }
          result = await runWorkspaceForegroundPass({
            foregroundCausalOnly:
              singleWakeInput.foregroundCausalOnly === true,
            initialAssistantInputBatch: singleWakeInput.initialAssistantInputBatch ?? null,
            initialMailboxImport: singleWakeInput.initialMailboxImport ?? null,
            initialMailboxImportContext: singleWakeInput.initialMailboxImportContext
              ?? createHostedRuntimeWakeInitialImportContext(singleWakeInput.latencySeed ?? null),
            initialMailboxImportLanes: singleWakeInput.initialMailboxImportLanes,
            initialMailboxPrefetch: singleWakeInput.initialMailboxPrefetch ?? null,
            ...(singleWakeInput.providerStartCriticalPath
              ? {
                  providerStartCriticalPath:
                    singleWakeInput.providerStartCriticalPath,
                }
              : {}),
            requestId: `${requestId}:${singleWakeInput.requestIdKind}:${idleWakeOrdinal}`,
            signal: singleWakeInput.signal,
            workspace: passWorkspace,
          });
          absorbForegroundPassResult(
            result,
            passWorkspace,
            previousPendingWake,
            presentedProjectedWakeKey,
            singleWakeInput.preserveDueWakeOnNoProgress === true,
          );
          return result;
        };
        const requestDueRuntimeOwnerHandoffIfForegroundIdle = (
          passResult: HostedWorkspaceRunnerResult,
          foregroundWorkPending: boolean,
        ): void => {
          if (
            !runtimeOwnerHandoffRequested
            && !foregroundWorkPending
            && pendingDurableCheckpointEffects.length === 0
            && readyDurableCheckpointEffects.length === 0
            && resolveForegroundProcessingMode() === "default"
            && hostedRuntimeForegroundIdleWakeRequestsOwnerHandoff({
              assistantProgressed:
                passResult.assistantPhaseResult?.progressed === true,
              nextWakeReason: pendingWake.nextWakeReason,
              runtimeProjectionCheckpointRequested:
                passResult.assistantPhaseResult
                  ?.runtimeProjectionCheckpointRequested === true,
            })
            && hostedRuntimeWakeIsDue(pendingWake.nextWakeAt)
          ) {
            runtimeOwnerHandoffRequested = true;
            ensureIdleCheckpointTimerAfterDirtyWork();
          }
        };
        let singleWakeInput: typeof wakeInput = providerStartAtForegroundPass
          ? { ...wakeInput, providerStartCriticalPath: providerStartAtForegroundPass }
          : wakeInput;
        while (true) {
          const passResult = await runSingleForegroundPass(singleWakeInput);
          // Stage generation completed during this pass ahead of conversation
          // input captured by the live foreground watcher.
          await flushImageGenerationWork();
          // irreducible: "late foreground input during system work runs before idle checkpointing" fails without this.
          const rerunAssistantInputBatch = runtimeOwnerHandoffRequested
            ? null
            : prependReadyImageCompletionInputs(
                hostedAssistantInputBatchHasWork(passResult.latestAssistantInputBatch)
                  ? passResult.latestAssistantInputBatch
                  : null,
              );
          const continueForegroundCausalPass =
            !runtimeOwnerHandoffRequested
            && shouldContinueForegroundCausalPass(passResult);
          const foregroundWorkPending =
            rerunAssistantInputBatch !== null || continueForegroundCausalPass;
          requestDueRuntimeOwnerHandoffIfForegroundIdle(passResult, foregroundWorkPending);
          if (options.shutdownSignal?.aborted === true || !foregroundWorkPending) {
            return passResult;
          }
          const projectedPendingEffectsContinuationWakeKey =
            rerunAssistantInputBatch === null
            && continueForegroundCausalPass
            && passResult.pendingEffectsContinuationWakeAt !== null
              ? buildHostedRuntimeWakeKey({
                  nextWakeAt: passResult.pendingEffectsContinuationWakeAt,
                  nextWakeReason: "assistant",
                })
              : null;
          // The mailbox-import boundary belongs only to the first foreground
          // pass. A rerun is a new causal pass and must not inherit that tick.
          singleWakeInput = {
            foregroundCausalOnly:
              rerunAssistantInputBatch === null
              && continueForegroundCausalPass,
            initialAssistantInputBatch: rerunAssistantInputBatch,
            initialMailboxImport: passResult.latestMailboxImport,
            initialMailboxImportContext:
              wakeInput.initialMailboxImportContext?.assistantAskRequestTargetKind
                ? {
                    assistantAskRequestTargetKind:
                      wakeInput.initialMailboxImportContext
                        .assistantAskRequestTargetKind,
                  }
                : null,
            latencySeed: wakeInput.latencySeed ?? null,
            projectedWakeKey: projectedPendingEffectsContinuationWakeKey,
            requestIdKind: "checkpoint-interrupt",
            signal: wakeInput.signal,
          };
        }
      };
      const runNextCheckpointedMailboxItem = async (signal: AbortSignal): Promise<void> => {
        const preparedItemId = result.assistantPhaseResult?.preparedSystemMailboxItemId;
        if (!preparedItemId || mailboxBudgetExhausted() || resolveForegroundProcessingMode() !== "default") return;
        const state = await readHostedSystemMailboxState(restored.vaultRoot);
        if (!mailboxHasSuccessorAfterRemoval(state, preparedItemId)) return;
        const { next } = await resolveHostedSystemMailboxWakeCandidates({ state, vaultRoot: restored.vaultRoot });
        if (next.executionClass === "default_owned") {
          await runForegroundPass({ requestIdKind: "checkpoint-wake", signal });
          if (!runtimeStateDirty) await drainCleanDurableCheckpointEffects();
        }
      };
      // Enrichment keeps provider calls running across a plain checkpoint, and
      // clinical retrieval resumes after receipt-compaction or sibling checkpoints.
      // When clinical work is due, continue it here instead of restoring a successor.
      const continueClinicalEnrichmentAfterCheckpoint = async (
        idleMaintenance: HostedIdleMaintenanceOutcome,
        signal: AbortSignal,
      ): Promise<boolean> => {
        const controller = clinicalEnrichmentController;
        if (
          backgroundWorkSignal.aborted
          || runtimeOwnerHandoffRequested
          || mailboxBudgetExhausted()
          || resolveForegroundProcessingMode() !== "default"
          || readOutstandingDurableCheckpointEffects().length > 0
          || durableCheckpointFollowUpPending
        ) {
          return false;
        }
        const nowMs = Date.now();
        const mailboxState = await readHostedSystemMailboxState(restored.vaultRoot);
        const continuation = selectClinicalPostCheckpointContinuation({
          clinicalEnrichmentWorkObserved,
          clinicalSyncContinuationsWithoutProgress,
          clinicalSyncWorkObserved,
          controller,
          mailboxState,
          nowMs,
        });
        if (!continuation) {
          return false;
        }
        const otherWake = await resolveHostedSystemMailboxProcessingModeWake({
          assistantExecutionBlocked,
          autonomousWakeWindow: floorWindowForMemberAwaitedWork(
            readHostedAutonomousWakeWindow(redactedStatus, nowMs),
            memberAwaitedWorkObserved,
          ),
          extraCandidates: [
            // Clinical pointers project as assistant wakes; the durable reads
            // here recompute every assistant wake without them.
            ...(pendingWake.nextWakeReason === HOSTED_ASSISTANT_WAKE_REASON
              ? []
              : [createHostedRuntimeWakeCandidate(pendingWake.nextWakeAt, pendingWake.nextWakeReason)]),
            createHostedRuntimeWakeCandidate(committedWorkspace?.inboxMediaRetentionWakeAt, "inbox_media_retention"),
            createHostedRuntimeWakeCandidate(idleMaintenance.nextWakeAt, idleMaintenance.nextWakeReason),
          ],
          nowMs,
          operatorHomeRoot: restored.operatorHomeRoot,
          runtimeEnv: invocationRuntimeEnv,
          systemMailboxState: {
            pending: filterNonContinuedClinicalSystemMailboxItems(
              mailboxState.pending,
              continuation.canContinueSync,
            ),
          },
          vaultRoot: restored.vaultRoot,
        });
        // Continuing reopens publication and marks the runtime dirty, so owned
        // provider calls and the cursor's apply/retrieval wakes run before release.
        const resumedEnrichment = continuation.canContinueEnrichment
          && controller?.continueAfterCheckpoint(continuation.clinicalWakeDue) === true;
        if (continuation.canContinueSync) {
          clinicalSyncContinuationsWithoutProgress += 1;
        }
        if (!resumedEnrichment && !continuation.canContinueSync) {
          return false;
        }
        workspaceSystemWork.resume();
        workspaceSystemWork.kick();
        // Another due wake runs here first, as a restored successor's first
        // foreground pass would, instead of costing a fresh container.
        if (otherWake.nextWakeAt !== null && Date.parse(otherWake.nextWakeAt) <= nowMs) {
          await runForegroundPass({ requestIdKind: "checkpoint-wake", signal });
        }
        return true;
      };
      // Clinical continuation is the last post-checkpoint choice before the
      // invocation finishes. Null loops back, exactly like a finish retry.
      const continueClinicalEnrichmentOrFinishDirtyRuntimeInvocation = async (input: {
        browserVaultRefresh: Parameters<typeof finishDirtyRuntimeInvocation>[0]["browserVaultRefresh"];
        deferredBrowserVaultWakePrefetch: HostedMailboxPrefixPrefetch | null;
        deferredDeviceSyncWake: HostedVaultShareOfferWake | null;
        idleMaintenance: HostedIdleMaintenanceOutcome;
        mailboxWakeNeedsReplacement: boolean;
        mayRunPostCheckpointWork: () => boolean;
        postCheckpointWorkSignal: AbortSignal;
      }) => {
        if (
          !runtimeStateDirty
          && input.mayRunPostCheckpointWork()
          && !input.mailboxWakeNeedsReplacement
          && !input.deferredBrowserVaultWakePrefetch
          && !input.deferredDeviceSyncWake
          && input.browserVaultRefresh?.status !== "deferred_runtime_wake"
          && await continueClinicalEnrichmentAfterCheckpoint(input.idleMaintenance, input.postCheckpointWorkSignal)
        ) {
          return null;
        }
        return await finishDirtyRuntimeInvocation({
          browserVaultRefresh: input.browserVaultRefresh,
          idleMaintenance: input.idleMaintenance,
          mayRunPostCheckpointWork: input.mayRunPostCheckpointWork(),
          postCheckpointWorkSignal: input.postCheckpointWorkSignal,
        });
      };
      const runForegroundMailboxWakeIfWork = async (input: {
        includeReadyImageCompletion?: boolean;
        initialMailboxPrefetch?: HostedMailboxPrefixPrefetch | null;
        latencySeed: HostedRuntimeWakeLatencySeed | null;
        requestIdKind: "checkpoint-interrupt" | "checkpoint-wake" | "idle-wake";
        runAssistantWithoutMailboxWork?: boolean;
        shouldContinue?: () => boolean;
        signal?: AbortSignal;
        systemMailboxAdmission: "all" | "pre_checkpoint_safe";
      }): Promise<boolean> => {
        // Shutdown or runtime handoff preserves staged work for the durable
        // checkpoint before this invocation starts another assistant turn.
        const shouldContinue = () =>
          !runtimeOwnerHandoffRequested
          && options.shutdownSignal?.aborted !== true
          && (input.shouldContinue?.() ?? true);
        const runtimeStateDirtyBeforeMailboxImport = runtimeStateDirty;
        let invocationLocalAssistantInputBatch:
          HostedWorkspaceRunnerAssistantInputBatch | null = null;
        let foregroundProviderStartCriticalPath:
          AssistantProviderStartCriticalPathContext | null = null;
        const stageMailboxImportWake = async (
          mailboxImport: HostedMailboxImportCheckpointResult,
        ): Promise<void> => {
          const wakeCandidates = [
            {
              at: pendingWake.nextWakeAt,
              reason: pendingWake.nextWakeReason,
            },
          ];
          if (hostedMailboxImportStagedConversationInput(mailboxImport)) {
            wakeCandidates.push({
              at: new Date().toISOString(),
              reason: "assistant",
            });
          }
          const systemMailboxWake = await resolveHostedSystemMailboxNextWakeCandidate({
            vaultRoot: restored.vaultRoot,
          });
          wakeCandidates.push({
            at: systemMailboxWake.at,
            reason: systemMailboxWake.reason,
          });
          pendingWake = selectEarliestHostedRuntimeWake(wakeCandidates);
          if (pendingWake.nextWakeAt !== null) {
            invocationStatus = "scheduled";
            if (mailboxImport.stateChanged) {
              recordUnservicedRecheckWake(pendingWake);
            }
          }
        };
        const finishMailboxImportWithoutAssistant = async (
          mailboxImport: HostedMailboxImportCheckpointResult,
          checkpointBlockedSystemWork: Awaited<ReturnType<
            typeof inspectHostedPreCheckpointSystemMailboxPrefetch
          >> | null = null,
        ): Promise<void> => {
          // Publish promptly when ordered admission holds time-sensitive work behind this checkpoint.
          if (checkpointBlockedSystemWork?.needsPromptCheckpoint) {
            setIdleCheckpointStartBy(Date.now());
          }
          await finishHostedMailboxImportPostCheckpointEffects({
            importResult: mailboxImport,
            runnerInput: baseRunnerInput,
            signal: runtimeAbortController.signal,
          });
          await stageMailboxImportWake(mailboxImport);
        };
        const runForegroundPassAfterMailboxImport = async (
          wakeInput: Parameters<typeof runForegroundPass>[0],
        ): Promise<HostedWorkspaceRunnerResult> => {
          const runtimeStateDirtyAfterMailboxImport = runtimeStateDirty;
          runtimeStateDirty = runtimeStateDirtyBeforeMailboxImport;
          try {
            // Full work admission may release retained Ask kicks only when no
            // checkpointed effects await draining. Checkpoint-safe import alone
            // preserves the paused successor; actual foreground batches resume
            // at their own admission boundary.
            if (
              input.systemMailboxAdmission === "all"
              && readyDurableCheckpointEffects.length === 0
              && !runtimeOwnerHandoffRequested
              && !backgroundWorkSignal.aborted
            ) {
              detachedAssistantAskController?.resume();
            }
            return await runForegroundPass({
              ...wakeInput,
              providerStartCriticalPath: foregroundProviderStartCriticalPath,
            });
          } finally {
            runtimeStateDirty ||= runtimeStateDirtyAfterMailboxImport;
          }
        };
        if (!shouldContinue()) {
          return false;
        }
        // A wake that has started importing finishes before shutdown
        // checkpointing; shutdown only suppresses the follow-up assistant pass.
        const importSignal = runtimeAbortController.signal;
        const wakeInitialMailboxImportContext =
          createHostedRuntimeWakeInitialImportContext(input.latencySeed);
        const initialMailboxImportContext =
          input.systemMailboxAdmission === "pre_checkpoint_safe"
            ? {
                ...(wakeInitialMailboxImportContext ?? {}),
                assistantAskRequestTargetKind: "joined_group" as const,
              }
            : wakeInitialMailboxImportContext;
        const prefetchPreparationStartedAtMs = Date.now();
        const initialMailboxPrefetch = input.initialMailboxPrefetch
          ?? await createHostedForegroundMailboxPrefetch({
            lanes: HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
            limitPerLane: mailboxBudget.fetchLimitPerLane,
            requestId:
              `${requestId}:${input.requestIdKind}-foreground-prefetch:${idleWakeOrdinal + 1}`,
            runnerInput: baseRunnerInput,
          });
        recordHostedForegroundMailboxPrefetchElapsed(
          initialMailboxImportContext,
          "foregroundPrefetchPrepareElapsedMs",
          prefetchPreparationStartedAtMs,
        );
        if (input.signal) {
          const prefetchWaitStartedAtMs = Date.now();
          try {
            await raceHostedRuntimeCancellation(
              initialMailboxPrefetch.response,
              input.signal,
            );
          } catch (error) {
            if (input.signal.aborted) {
              throw error;
            }
            // The mailbox-import owner performs its existing one-shot refetch.
          } finally {
            recordHostedForegroundMailboxPrefetchElapsed(
              initialMailboxImportContext,
              "foregroundPrefetchWaitElapsedMs",
              prefetchWaitStartedAtMs,
            );
          }
        }
        if (!shouldContinue()) {
          return false;
        }
        const importMailboxLanes = async (
          lanes: readonly ("conversation" | "system")[],
          importItem: HostedWorkspaceRunnerInput["importItem"],
        ): Promise<HostedMailboxImportCheckpointResult> => {
          idleWakeOrdinal += 1;
          const previousPendingWake = pendingWake;
          const passWorkspace = overlayPendingWakeOnCommittedWorkspace(
            runtimeStateDirty,
            null,
          );
          result = await runHostedWorkspaceUntilIdleOrBudget({
            ...baseRunnerInput,
            deferInitialMailboxPostCheckpointEffects: true,
            importItem,
            initialMailboxImportContext,
            initialMailboxImportLanes: lanes,
            initialMailboxPrefetch,
            requestId:
              `${requestId}:${input.requestIdKind}-foreground-import:${idleWakeOrdinal}`,
            signal: importSignal,
            workspace: passWorkspace,
          });
          // Hot wakes need their own import boundary; the invocation's initial
          // timing context predates these inputs and must not be reused.
          foregroundProviderStartCriticalPath =
            (result.initialMailboxImport.importResult.assistantInputIds?.length ?? 0) > 0
              ? createAssistantProviderStartCriticalPathContext()
              : null;
          invocationLocalAssistantInputBatch =
            result.latestAssistantInputBatch
            ?? invocationLocalAssistantInputBatch;
          absorbForegroundPassResult(
            result,
            passWorkspace,
            previousPendingWake,
            null,
            false,
          );
          // Importing mailbox state never services an already-selected wake.
          pendingWake = selectEarliestHostedRuntimeWake([
            {
              at: previousPendingWake.nextWakeAt,
              reason: previousPendingWake.nextWakeReason,
            },
            {
              at: pendingWake.nextWakeAt,
              reason: pendingWake.nextWakeReason,
            },
          ]);
          if (pendingWake.nextWakeAt !== null && invocationStatus !== "budget_exhausted") {
            invocationStatus = "scheduled";
          }
          return result.initialMailboxImport;
        };
        const conversationImport = await importMailboxLanes(
          HOSTED_INITIAL_CONVERSATION_MAILBOX_IMPORT_LANES,
          importForegroundMailboxItem,
        );
        if (input.includeReadyImageCompletion === true) {
          invocationLocalAssistantInputBatch =
            prependReadyImageCompletionInputs(
              invocationLocalAssistantInputBatch,
            );
        }
        const preCheckpointSystemPrefetch =
          input.systemMailboxAdmission === "pre_checkpoint_safe"
          && runtimeStateDirtyBeforeMailboxImport
            ? await inspectHostedPreCheckpointSystemMailboxPrefetch(
                initialMailboxPrefetch,
              )
            : null;
        const hasForegroundConversationWork =
          hostedAssistantInputBatchHasWork(
            invocationLocalAssistantInputBatch,
          )
          || hostedMailboxImportHasForegroundConversationWork(
            conversationImport,
          );
        const shouldRunLocalPreCheckpointSystemWork =
          input.systemMailboxAdmission === "pre_checkpoint_safe"
          && !hasForegroundConversationWork
          && await hasHostedPreCheckpointLocalExternalCompletion({
            now: baseRunnerInput.now?.() ?? new Date().toISOString(),
            vaultRoot: restored.vaultRoot,
          });
        const shouldRunConversationAssistant = shouldContinue() && (
          input.runAssistantWithoutMailboxWork === true
          || hasForegroundConversationWork
          || shouldRunLocalPreCheckpointSystemWork
        );
        if (!shouldContinue()) {
          await finishMailboxImportWithoutAssistant(conversationImport);
          return false;
        }
        if (shouldRunConversationAssistant) {
          try {
            await runForegroundPassAfterMailboxImport({
              ...(shouldRunLocalPreCheckpointSystemWork
                ? { foregroundCausalOnly: true }
                : {}),
              initialAssistantInputBatch:
                invocationLocalAssistantInputBatch,
              initialMailboxImport: conversationImport,
              initialMailboxImportContext,
              initialMailboxPrefetch,
              latencySeed: input.latencySeed,
              requestIdKind: input.requestIdKind,
              signal: input.signal,
            });
          } catch (error) {
            if (!runtimeAbortController.signal.aborted && !shouldContinue()) {
              await stageMailboxImportWake(conversationImport);
            }
            throw error;
          }
          return true;
        }
        const shouldImportSystemMailbox = input.systemMailboxAdmission === "all"
          || preCheckpointSystemPrefetch?.canImportForPreCheckpointSystemWork === true;
        if (!shouldImportSystemMailbox) {
          await finishMailboxImportWithoutAssistant(
            conversationImport,
            preCheckpointSystemPrefetch,
          );
          return false;
        }

        await finishMailboxImportWithoutAssistant(conversationImport);

        const systemImport = await importMailboxLanes(
          ["system"],
          importMailboxItem,
        );
        if (!shouldContinue()) {
          await finishMailboxImportWithoutAssistant(systemImport);
          return false;
        }
        if (
          !hostedAssistantInputBatchHasWork(
            invocationLocalAssistantInputBatch,
          )
          &&
          systemImport.importResult.importedCount === 0
          && !systemImport.importResult.blocked.some((item) => item.retryable)
        ) {
          await finishMailboxImportWithoutAssistant(systemImport);
          return false;
        }
        try {
          await runForegroundPassAfterMailboxImport({
            foregroundCausalOnly:
              input.systemMailboxAdmission === "pre_checkpoint_safe",
            initialAssistantInputBatch:
              invocationLocalAssistantInputBatch,
            initialMailboxImport: systemImport,
            initialMailboxImportContext,
            latencySeed: input.latencySeed,
            requestIdKind: input.requestIdKind,
            signal: input.signal,
          });
          await stageMailboxImportWake(systemImport);
        } catch (error) {
          if (!runtimeAbortController.signal.aborted && !shouldContinue()) {
            await stageMailboxImportWake(systemImport);
          }
          throw error;
        }
        return true;
      };
      const runPreCheckpointConversationWake = async (
        latencySeed: HostedRuntimeWakeLatencySeed | null,
        wakeOptions: {
          shouldContinue?: () => boolean;
          signal?: AbortSignal;
        } = {},
      ): Promise<boolean> => {
        await flushImageGenerationWork();
        const requestedOwnerHandoff =
          latencySeed?.requestedProcessingMode !== undefined
          && latencySeed.requestedProcessingMode !== null
          && latencySeed.requestedProcessingMode !== resolveForegroundProcessingMode();
        const finishRequestedOwnerHandoff = (ran: boolean): boolean => {
          if (requestedOwnerHandoff) {
            runtimeOwnerHandoffRequested = true;
            ensureIdleCheckpointTimerAfterDirtyWork();
          }
          return ran;
        };
        if (
          !runtimeOwnerHandoffRequested
          && options.shutdownSignal?.aborted !== true
          && !runtimeAbortController.signal.aborted
          && (wakeOptions.shouldContinue?.() ?? true)
          && hostedAssistantInputBatchHasWork(readyImageCompletionInputBatch)
        ) {
          return finishRequestedOwnerHandoff(
            await runForegroundMailboxWakeIfWork({
              includeReadyImageCompletion: true,
              latencySeed,
              requestIdKind: "checkpoint-interrupt",
              runAssistantWithoutMailboxWork: true,
              shouldContinue: wakeOptions.shouldContinue,
              signal: wakeOptions.signal,
              systemMailboxAdmission: "pre_checkpoint_safe",
            }),
          );
        }
        const ran = await runForegroundMailboxWakeIfWork({
          latencySeed,
          requestIdKind: "checkpoint-interrupt",
          runAssistantWithoutMailboxWork:
            !requestedOwnerHandoff
              && pendingWake.nextWakeAt !== null
              && hostedRuntimeWakeReasonIsAssistant(pendingWake.nextWakeReason)
              && !hostedRuntimeWakeIsDue(pendingWake.nextWakeAt)
              && !(
                hostedRuntimeWakeReasonIsAssistant(
                  committedWorkspace?.nextWakeReason ?? null,
                )
                && hostedRuntimeWakeIsDue(committedWorkspace?.nextWakeAt ?? null)
              ),
          shouldContinue: wakeOptions.shouldContinue,
          signal: wakeOptions.signal,
          systemMailboxAdmission: "pre_checkpoint_safe",
        });
        return finishRequestedOwnerHandoff(ran);
      };
      const runPostCheckpointMailboxWake = async (input: {
        initialMailboxPrefetch?: HostedMailboxPrefixPrefetch | null;
        latencySeed: HostedRuntimeWakeLatencySeed | null;
        shouldContinue: () => boolean;
        signal: AbortSignal;
      }): Promise<boolean> => {
        const committedAssistantWakeIsDue =
          hostedRuntimeWakeReasonIsAssistant(
            committedWorkspace?.nextWakeReason ?? null,
          )
          && hostedRuntimeWakeIsDue(committedWorkspace?.nextWakeAt ?? null);
        return await runForegroundMailboxWakeIfWork({
          latencySeed: input.latencySeed,
          requestIdKind: "checkpoint-wake",
          initialMailboxPrefetch: input.initialMailboxPrefetch ?? null,
          shouldContinue: input.shouldContinue,
          signal: input.signal,
          systemMailboxAdmission: committedAssistantWakeIsDue
            ? "pre_checkpoint_safe"
            : "all",
        });
      };
      const resolveHotProjectedWake = (waitDeadlineMs: number): {
        key: string;
        wakeAtMs: number;
      } | null => {
        if (
          runtimeOwnerHandoffRequested
          || invocationStatus === "budget_exhausted"
          || mailboxBudgetExhausted()
          || options.shutdownSignal?.aborted === true
          || pendingDurableCheckpointEffects.length > 0
          || durableCheckpointFollowUpPending
          || committedWorkspace === null
        ) {
          return null;
        }

        const pendingWakeKey = buildHostedRuntimeWakeKey(pendingWake);
        if (
          pendingWakeKey === null
          || pendingWakeKey === hotProjectedWakeAttemptedKey
          || (runtimeStateDirty
            && hostedRuntimeWakeReasonIsAssistant(pendingWake.nextWakeReason)
            && pendingWakeKey !== invocationLocalProjectedAssistantWakeKey)
        ) {
          return null;
        }

        const wakeAtMs = Date.parse(pendingWake.nextWakeAt ?? "");
        if (
          !Number.isFinite(wakeAtMs)
          || wakeAtMs >= waitDeadlineMs
          || Date.now() >= waitDeadlineMs
        ) {
          return null;
        }
        return {
          key: pendingWakeKey,
          wakeAtMs,
        };
      };
      const mayFinishRuntime = (): boolean => !runtimeStateDirty;
      // A quiet start must not release while the extractor is still planning:
      // planning that starts a unit marks the runtime dirty first. The wait also
      // lets cached applies share one checkpoint. A cached backlog plans again
      // after every apply, and one round can read a long source list. So once
      // the runtime is dirty, work that cannot wait ends it, even mid-round: a
      // wake that may bring member input, member work a pass left, or a due
      // durable effect such as a delivery. A dirty invocation cannot release,
      // and the loop then takes or answers the member's message instead of
      // holding it behind the backlog. The runtime's own progress raises
      // internal wakes, which keep the wait but recheck it, since that progress
      // may be what dirties the runtime after a wake.
      const settleClinicalPlanning = async (): Promise<void> => {
        const wakeSignal = options.runtimeWakeSignal;
        const mark = wakeSignal?.wokenSince?.().mark;
        const woken = () => wakeSignal?.wokenSince?.(mark).woken === true;
        const subscriptions: (() => void)[] = [];
        const unsubscribe = () => { for (const end of subscriptions.splice(0)) end(); };
        const nextCheck = wakeSignal?.onWake ? () => new Promise<void>((resolve) => {
          unsubscribe();
          planningWaitRechecks.add(resolve);
          subscriptions.push(wakeSignal.onWake!(resolve), () => planningWaitRechecks.delete(resolve));
        }) : undefined;
        try {
          await clinicalEnrichmentController?.settlePlanning(() => runtimeStateDirty
            && (woken() || memberWork.pending() || readClinicalPendingCheckpointWork() === "due"), nextCheck);
        } finally {
          unsubscribe();
        }
      };
      let pendingCheckpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null = null;
      const settleClinicalWorkBeforeCleanRelease = async (): Promise<void> => {
        while (
          !runtimeStateDirty
          && !runtimeOwnerHandoffRequested
          && !runtimeAbortController.signal.aborted
          && options.shutdownSignal?.aborted !== true
        ) {
          await workspaceSystemWork.settleClinicalSyncProbe();
          const clinicalSync = workspaceSystemWork.readClinicalSync();
          if (
            !clinicalSync.pending
            || clinicalSync.deadlineMs === null
            || clinicalSync.deadlineMs <= Date.now()
          ) {
            break;
          }
          const waitResult = await waitForHostedRuntimeDirtyWindow({
            clinicalApplyDrained: clinicalSync.drained,
            idleCheckpointStartByMs: clinicalSync.deadlineMs,
            projectedWakeAtMs: null,
            runtimeAbortSignal: runtimeAbortController.signal,
            runtimeWakeSignal: options.runtimeWakeSignal ?? null,
            shutdownSignal: options.shutdownSignal ?? null,
          });
          if (waitResult.kind === "external_wake") {
            const latencySeed = createHostedRuntimeWakeLatencySeed(
              waitResult.notification,
            );
            if (!await runPreCheckpointConversationWake(latencySeed)) {
              pendingCheckpointWakeLatencySeed ??= latencySeed;
            }
            continue;
          }
          if (waitResult.kind === "idle_checkpoint") {
            break;
          }
        }
      };
      const prepareNextRuntimeCheckpoint = async (): Promise<boolean> => {
        await settleClinicalWorkBeforeCleanRelease();
        await settleClinicalPlanning();
        if (!runtimeStateDirty) {
          await closeDetachedAssistantAskBeforeWorkspaceRelease();
          await workspaceSystemWork.quiesce();
        }
        return runtimeStateDirty;
      };
      const prepareInvocationRelease = async (): Promise<void> => {
        await settleClinicalPlanning();
        if (mayFinishRuntime()) await closeDetachedAssistantAskBeforeWorkspaceRelease();
      };
      const finishCleanRuntimeInvocation = async () => {
        assertRuntimeNotAborted();
        // Mailbox post-checkpoint effects are backed by the restored durable
        // checkpoint, so they still need to flush when no new state is dirty.
        await runDurableCheckpointEffectsBestEffort();
        const noProgressBrowserVaultRefreshSignal = options.shutdownSignal
          ? AbortSignal.any([runtimeAbortController.signal, options.shutdownSignal])
          : runtimeAbortController.signal;
        const shouldRunNoProgressBrowserVaultRefresh =
          browserVaultReplicaRefreshRequested
          && options.shutdownSignal?.aborted !== true;
        let noProgressBrowserVaultRefresh:
          Awaited<ReturnType<typeof runBrowserVaultRefreshMaintenance>> | null = null;
        if (shouldRunNoProgressBrowserVaultRefresh) {
          try {
            noProgressBrowserVaultRefresh = await runBrowserVaultRefreshMaintenance({
              signal: noProgressBrowserVaultRefreshSignal,
              workspace: committedWorkspace,
            });
            if (
              noProgressBrowserVaultRefresh.status === "deferred_runtime_wake"
              && options.shutdownSignal?.aborted !== true
            ) {
              const runtimeWakePrefetch = await createHostedForegroundMailboxPrefetch({
                lanes: HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
                limitPerLane: mailboxBudget.fetchLimitPerLane,
                requestId: `${requestId}:browser-vault-no-progress-wake-classify`,
                runnerInput: baseRunnerInput,
              });
              const runtimeWakeInspection =
                await inspectHostedPreCheckpointSystemMailboxPrefetch(runtimeWakePrefetch);
              if (runtimeWakeInspection.containsOnlyBrowserVaultRefreshWakes) {
                noProgressBrowserVaultRefresh = await runBrowserVaultRefreshMaintenance({
                  signal: noProgressBrowserVaultRefreshSignal,
                  workspace: committedWorkspace,
                });
              }
            }
          } catch (error) {
            if (
              noProgressBrowserVaultRefreshSignal.aborted
              && options.shutdownSignal?.aborted === true
              && !runtimeAbortController.signal.aborted
            ) {
              noProgressBrowserVaultRefresh = null;
            } else {
              throw error;
            }
          }
        }
        const refreshRequestedImmediateWake =
          noProgressBrowserVaultRefresh?.status === "deferred_runtime_wake";
        const refreshRequestedTimeoutRetryWake =
          noProgressBrowserVaultRefresh?.status === "deferred_timeout"
          && !noProgressBrowserVaultRefreshSignal.aborted
            ? createHostedBrowserVaultRefreshTimeoutRetryWakeCandidate()
            : null;
        const noProgressReturnWake = selectHostedRuntimeReturnWake(
          pendingWake,
          committedWorkspace,
          refreshRequestedTimeoutRetryWake,
        );
        if (hostedAutonomousWakeNeedsStatusCheckpoint({
          alreadyRecorded: autonomousShortWakeRecorded,
          immediateWake: refreshRequestedImmediateWake,
          memberAwaitedWorkObserved,
          nowMs: Date.now(),
          wake: noProgressReturnWake,
        })) {
          const checkpoint = await checkpointRuntimeRedactedStatus({
            nextWakeAt: noProgressReturnWake.nextWakeAt,
            nextWakeReason: noProgressReturnWake.nextWakeReason,
            nextWakeAutonomous: true,
            reason: "assistant_runtime_commit",
            redactedStatus: checkpointRequestBuilder.readRedactedStatus(),
            workspace: committedWorkspace,
          });
          rebaseCommittedWorkspace(checkpoint.workspace);
        }
        const publishedReturnWake = selectHostedRuntimeReturnWake(
          pendingWake,
          committedWorkspace,
          refreshRequestedTimeoutRetryWake,
        );
        const invocationResult = {
          nextWakeAt: refreshRequestedImmediateWake
            ? new Date().toISOString()
            : publishedReturnWake.nextWakeAt,
          ...(!refreshRequestedImmediateWake && publishedReturnWake.nextWakeReason
            ? { nextWakeReason: publishedReturnWake.nextWakeReason }
            : {}),
          redactedStatus,
          status: refreshRequestedImmediateWake
            ? "scheduled" as const
            : resolveHostedWorkspaceInvocationStatus({
                mailboxBudgetExhausted: mailboxBudgetExhausted(),
                nextWakeAt: publishedReturnWake.nextWakeAt,
              }),
        };
        await drainDeferredUsageBestEffort();
        emitPhaseLog({
          details: {
            invocationStatus: invocationResult.status,
            nextWakeAtPresent: Object.hasOwn(invocationResult, "nextWakeAt")
              && invocationResult.nextWakeAt !== null,
          },
          input,
          requestId,
          stage: "runtime.return",
          status: "done",
        });
        return invocationResult;
      };
      const finishDirtyRuntimeInvocation = async (finishInput: {
        browserVaultRefresh:
          | Awaited<ReturnType<typeof runBrowserVaultRefreshMaintenance>>
          | null;
        idleMaintenance: HostedIdleMaintenanceOutcome;
        mayRunPostCheckpointWork: boolean;
        postCheckpointWorkSignal: AbortSignal;
      }) => {
        const refreshRequestedImmediateWake =
          finishInput.browserVaultRefresh?.status === "deferred_runtime_wake";
        const refreshRequestedTimeoutRetryWake =
          browserVaultReplicaRefreshRequested
          && finishInput.browserVaultRefresh?.status === "deferred_timeout"
          && !finishInput.postCheckpointWorkSignal.aborted
          && finishInput.mayRunPostCheckpointWork
          ? createHostedBrowserVaultRefreshTimeoutRetryWakeCandidate()
          : null;
        await prepareInvocationRelease();
        if (!mayFinishRuntime()) {
          return null;
        }
        const committedDefaultWakeKey = buildHostedRuntimeWakeKey({
          nextWakeAt: committedWorkspace?.nextWakeAt ?? null,
          nextWakeReason: committedWorkspace?.nextWakeReason ?? null,
        });
        const immediateDefaultWakeWasNotPresented =
          committedDefaultWakeKey !== null
          && unservicedRecheckWakeKeys.has(committedDefaultWakeKey);
        const immediateRetentionContinuationProduced =
          finishInput.idleMaintenance.nextWakeReason === "inbox_media_retention"
          && finishInput.idleMaintenance.nextWakeAt !== null;
        const immediateRecheckCandidate =
          runtimeOwnerHandoffRequested
          || immediateDefaultWakeWasNotPresented
          || immediateRetentionContinuationProduced;
        const checkpointReturnWake = selectHostedRuntimeReturnWake(
          pendingWake,
          committedWorkspace,
          refreshRequestedTimeoutRetryWake,
        );
        const immediateRecheckRequested =
          runtimeOwnerHandoffRequested
          || (
            immediateRecheckCandidate
            && !isHostedRuntimeFutureMailboxContinuation({
              nextWakeAt: checkpointReturnWake.nextWakeAt,
              nextWakeReason: checkpointReturnWake.nextWakeReason,
              redactedStatus,
            })
          );
        const checkpointReturnWakePresent =
          Object.hasOwn(committedWorkspace ?? {}, "nextWakeAt")
          || pendingWake.nextWakeAt !== null
          || committedWorkspace?.inboxMediaRetentionWakeAt !== null
          || refreshRequestedTimeoutRetryWake !== null;
        const invocationResult = {
          ...(immediateRecheckRequested
            ? { immediateRecheckRequested: true as const }
            : {}),
          ...(refreshRequestedImmediateWake
            ? { nextWakeAt: new Date().toISOString() }
            : !checkpointReturnWakePresent
              ? {}
              : {
                  nextWakeAt: checkpointReturnWake.nextWakeAt ?? null,
                  ...(checkpointReturnWake.nextWakeReason
                    ? { nextWakeReason: checkpointReturnWake.nextWakeReason }
                    : {}),
                }),
          redactedStatus,
          status: refreshRequestedImmediateWake
            ? "scheduled" as const
            : resolveHostedWorkspaceInvocationStatus({
                mailboxBudgetExhausted: mailboxBudgetExhausted(),
                nextWakeAt: checkpointReturnWake.nextWakeAt ?? null,
              }),
        };
        await drainDeferredUsageBestEffort();
        emitPhaseLog({
          details: {
            immediateRecheckRequested,
            invocationStatus: invocationResult.status,
            nextWakeAtPresent: Object.hasOwn(invocationResult, "nextWakeAt")
              && invocationResult.nextWakeAt !== null,
          },
          input,
          requestId,
          stage: "runtime.return",
          status: "done",
        });
        return invocationResult;
      };
      // A durable effect whose publication is due outranks the optional
      // projection, like mayOfferVaultShareProjection after a checkpoint.
      // Preemption keeps restored replay and projection-obligation retries on
      // their existing path; other immediate checkpoints keep the projection.
      const offerVaultShareProjectionUnlessPublicationDue =
        async (): Promise<HostedVaultShareProjectionOpportunity> =>
          hostedDurableEffectsCheckpointIsDue(pendingDurableCheckpointEffects)
          && guardedRuntime.platform.vaultSharePort != null
            ? { result: { outcome: "preempted" }, wake: null }
            : await offerHostedVaultShareProjectionDuringIdle();
      const prepareInitialForegroundState = async (): Promise<void> => {
        result = await runForegroundPass({
          // Promotion already qualified a conversation batch. Import that batch
          // instead of reusing the system-only result from invocation startup.
          initialMailboxImport: systemMailboxForegroundWakePrefetch ? undefined : initialMailboxImport,
          initialMailboxImportContext,
          initialMailboxPrefetch: systemMailboxForegroundWakePrefetch ?? initialMailboxImportResult.prefetch,
          latencySeed: null,
          ...(initialProviderStartCriticalPath
            ? { providerStartCriticalPath: initialProviderStartCriticalPath }
            : {}),
          requestIdKind: "idle-wake",
        });
        deferredStartupBackground.kickControllers();
        const committedInboxMediaRetentionWakeDue = isHostedInboxMediaRetentionWakeDue({
          nowMs: Date.now(),
          workspace: committedWorkspace,
        });
        const runtimeDirtyAfterForeground = result.runtimeStateDirty
          || hostedVaultStartupPreparation.mutated
          || await hasRestoredSystemMailboxProgressAheadOfWorkspace({
            assistantExecutionBlocked,
            workspaceVersion: readExpectedWorkspaceVersion(),
            importedSeq: result.latestMailboxImport.state.watermarks.system,
            redactedStatus: committedWorkspace?.redactedStatus ?? null,
            vaultRoot: restored.vaultRoot,
          });
        runtimeStateDirty ||=
          runtimeDirtyAfterForeground || committedInboxMediaRetentionWakeDue;
        if (runtimeDirtyAfterForeground) {
          ensureIdleCheckpointTimerAfterDirtyWork();
        } else if (committedInboxMediaRetentionWakeDue) {
          setIdleCheckpointStartBy(Date.now());
        }
        let cleanVaultShareProjectionResult:
          HostedVaultShareProjectionOfferResult | undefined;
        let cleanVaultShareProjectionIncomplete = false;
        const restoredEffectsPending = readyDurableCheckpointEffects.length > 0;
        const drainRestoredEffects = !runtimeStateDirty || restoredEffectsPending;
        if (drainRestoredEffects) {
          const vaultShareOpportunity =
            await offerVaultShareProjectionUnlessPublicationDue();
          cleanVaultShareProjectionResult = vaultShareOpportunity.result;
          cleanVaultShareProjectionIncomplete =
            guardedRuntime.platform.vaultSharePort != null
            && (
              vaultShareOpportunity.result.outcome === "error"
              || vaultShareOpportunity.result.outcome === "preempted"
            );
          const vaultShareOfferWake = vaultShareOpportunity.wake;
          if (vaultShareOfferWake) {
            await runForegroundPass({
              initialMailboxPrefetch: vaultShareOfferWake.initialMailboxPrefetch,
              latencySeed: vaultShareOfferWake.latencySeed,
              requestIdKind: "idle-wake",
            });
          }
          // Replay-only mailbox consume acks are already backed by the restored
          // durable checkpoint. If the ack fails and returns a retry wake, route
          // that wake through the same follow-up checkpoint path as dirty turns.
          await drainCleanDurableCheckpointEffects({
            vaultShareProjectionResult: cleanVaultShareProjectionResult,
            withholdVaultShareDependentEffects: cleanVaultShareProjectionIncomplete,
          });
          // The foreground pass could not claim new work behind a restored
          // recording owner. Recheck admission after replay, before idle saving.
          if (restoredEffectsPending) {
            workspaceSystemWork.kick();
            await workspaceSystemWork.waitForCompletion(
              options.runtimeWakeSignal ?? null,
              async (notification) => await runPreCheckpointConversationWake(
                createHostedRuntimeWakeLatencySeed(notification),
              ),
            );
          }
        }
        await settleClinicalWorkBeforeCleanRelease();
        await settleClinicalPlanning();
        if (mayFinishRuntime()) {
          // Closing is terminal for this invocation. Do it at the clean-return
          // decision point so a just-claimed request is requeued and included in
          // the same checkpoint loop before the restored workspace is released.
          await closeDetachedAssistantAskBeforeWorkspaceRelease();
          // A clean foreground pass may finish before independent system work.
          // Settle its owned writes before choosing the checkpoint or return path.
          await workspaceSystemWork.quiesce();
        }
      };
      const readBackgroundCheckpointWait = () => {
        const noWait = { deadline: null, clinicalApplyDrained: null };
        if (options.shutdownSignal?.aborted) return noWait;
        const effects = readOutstandingDurableCheckpointEffects();
        if (hostedDurableEffectsCheckpointIsDue(effects)) return noWait;
        const clinicalApplies = workspaceSystemWork.readClinicalApplies();
        const clinicalSync = workspaceSystemWork.readClinicalSync();
        const { clinicalDeadline, clinicalDrained } =
          resolveHostedClinicalCheckpointDeadlineAndDrainSignal({
            clinicalApplies,
            clinicalSync,
            enrichmentDeadline: clinicalEnrichmentController?.activeDeadline(clinicalApplies.pending) ?? null,
          });
        const backgroundReadDeadline = resolveHostedBackgroundReadCheckpointDeadline({
          assistantAskDeadline: detachedAssistantAskController?.activeDeadline() ?? null,
          clinicalDeadline,
          pendingCheckpointWork: readClinicalPendingCheckpointWork(),
        });
        let workDeadline = !runtimeOwnerHandoffRequested
          && !runtimeAbortController.signal.aborted
          && backgroundReadDeadline !== null
          && backgroundReadDeadline > Date.now()
            ? backgroundReadDeadline
            : null;
        if (imageGenerationController?.hasCompleted()) return { ...noWait, deadline: Date.now() };
        if (
          imageGenerationController?.hasWork()
          && effects.length === 0
          && !durableCheckpointFollowUpPending
        ) {
          workDeadline ??= Date.now() + runnerIdleTtlMs;
        }
        if (workDeadline === null) return noWait;
        return {
          deadline: Math.min(workDeadline, readHostedDurableEffectsCheckpointStartByMs(effects)),
          clinicalApplyDrained: resolveClinicalApplyDrainSignal(
            clinicalDeadline, backgroundReadDeadline, clinicalDrained,
          ),
        };
      };
      const consumePendingCheckpointMailboxWake = (): HostedRuntimeWakeLatencySeed | null => {
        const wake = consumePendingRuntimeWakeUnlessShuttingDown({
          runtimeWakeSignal: options.runtimeWakeSignal,
          shutdownSignal: options.shutdownSignal,
        });
        return wake?.internal ? null : createHostedRuntimeWakeLatencySeed(wake);
      };
      const prepareDirtyRuntimeCheckpointAttempt = async (
        initialCheckpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null,
      ): Promise<{
        checkpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null;
        dirtyWaitResult: Awaited<ReturnType<typeof waitForHostedRuntimeDirtyWindow>>;
        idleCheckpointStartByMs: number;
      } | null> => {
        let checkpointWakeLatencySeed = initialCheckpointWakeLatencySeed;
        if (idleCheckpointStartByMs === null) {
          throw new Error("Dirty hosted runtime is missing an idle checkpoint timer.");
        }
        await flushImageGenerationWork();
        if (
          hostedAssistantInputBatchHasWork(readyImageCompletionInputBatch)
          && await runPreCheckpointConversationWake(null)
        ) {
          return null;
        }
        const queuedWakeLatencySeed = consumePendingCheckpointMailboxWake();
        if (queuedWakeLatencySeed) {
          if (await runPreCheckpointConversationWake(queuedWakeLatencySeed)) {
            return null;
          }
          checkpointWakeLatencySeed ??= queuedWakeLatencySeed;
        }
        if (preCheckpointExternalCompletionImported) {
          preCheckpointExternalCompletionImported = false;
          if (
            await hasHostedPreCheckpointLocalExternalCompletion({
              now: baseRunnerInput.now?.() ?? new Date().toISOString(),
              vaultRoot: restored.vaultRoot,
            })
            && await runPreCheckpointConversationWake(null)
          ) {
            return null;
          }
        }
        if (runtimeOwnerHandoffRequested) {
          setIdleCheckpointStartBy(Date.now());
        }
        await workspaceSystemWork.settleClinicalSyncProbe();
        receiptCapacityBlocksDueNonClinicalSystemWork =
          await isDueNonClinicalSystemWorkBlockedByCanonicalReceipts({
            blockedByReceipts: canonicalWriteReceiptLogBlocksBackgroundMaintenance(),
            nowMs: Date.now(),
            vaultRoot: restored.vaultRoot,
          });
        // Projected wakes share the full wait deadline, including retained work.
        const backgroundWait = readBackgroundCheckpointWait();
        const waitDeadlineMs = Math.max(idleCheckpointStartByMs, backgroundWait.deadline ?? 0);
        const hotProjectedWake = resolveHotProjectedWake(waitDeadlineMs);
        if (
          hotProjectedWake !== null
          && hotProjectedWake.wakeAtMs <= Date.now()
        ) {
          hotProjectedWakeAttemptedKey = hotProjectedWake.key;
          await runForegroundPass({
            projectedWakeKey: hotProjectedWake.key,
            latencySeed: null,
            preserveDueWakeOnNoProgress: true,
            requestIdKind: "idle-wake",
          });
          pendingCheckpointWakeLatencySeed ??= checkpointWakeLatencySeed;
          return null;
        }
        // Share the existing wakeable wait without moving the batching window.
        const dirtyWaitResult = await waitForHostedRuntimeDirtyWindow({
          clinicalApplyDrained: backgroundWait.clinicalApplyDrained,
          idleCheckpointStartByMs: waitDeadlineMs,
          projectedWakeAtMs: hotProjectedWake?.wakeAtMs ?? null,
          runtimeAbortSignal: runtimeAbortController.signal,
          runtimeWakeSignal: options.runtimeWakeSignal ?? null,
          shutdownSignal: options.shutdownSignal ?? null,
        });
        if (options.shutdownSignal?.aborted === true) {
          await flushImageGenerationWork();
          if (hostedAssistantInputBatchHasWork(readyImageCompletionInputBatch)) {
            passProducedWakeSinceCheckpoint = true;
            pendingWake = selectEarliestHostedRuntimeWake([
              {
                at: pendingWake.nextWakeAt,
                reason: pendingWake.nextWakeReason,
              },
              {
                at: new Date().toISOString(),
                reason: "assistant",
              },
            ]);
          }
        }
        if (dirtyWaitResult.kind === "external_wake") {
          const latencySeed = createHostedRuntimeWakeLatencySeed(
            dirtyWaitResult.notification,
          );
          if (await runPreCheckpointConversationWake(latencySeed)) {
            return null;
          }
          pendingCheckpointWakeLatencySeed ??= latencySeed;
          return null;
        }
        if (dirtyWaitResult.kind === "recheck") {
          pendingCheckpointWakeLatencySeed ??= checkpointWakeLatencySeed;
          return null;
        }
        // A finished sync may have chained the next one; let it register first.
        await workspaceSystemWork.settleClinicalSyncProbe();
        if (readBackgroundCheckpointWait().deadline !== null) {
          // Recheck work that arrived during the wait and drain staged results.
          return null;
        }
        return {
          checkpointWakeLatencySeed,
          dirtyWaitResult,
          idleCheckpointStartByMs,
        };
      };
      const prepareIdleRuntimeCheckpoint = async (checkpointInput: {
        checkpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null;
        dirtyWaitResult: Awaited<ReturnType<typeof waitForHostedRuntimeDirtyWindow>>;
        idleCheckpointStartByMs: number;
      }): Promise<{
        checkpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null;
        idleCheckpointWake: ReturnType<typeof selectHostedIdleCheckpointWake>;
        idleCheckpointStartByMs: number;
        idleMaintenance: HostedIdleMaintenanceOutcome;
      } | null> => {
        let checkpointWakeLatencySeed = checkpointInput.checkpointWakeLatencySeed;
        const dirtyWindowCheckpointTrigger = resolveHostedRuntimeIdleCheckpointTrigger({
          dirtyWaitResult: checkpointInput.dirtyWaitResult,
        });
        const mailboxEffectsWaitResult =
          dirtyWindowCheckpointTrigger === "shutdown_signal"
            ? { kind: "finished" as const }
            : await waitForMailboxPostCheckpointEffects();
        if (mailboxEffectsWaitResult.kind === "external_wake") {
          const latencySeed = createHostedRuntimeWakeLatencySeed(
            mailboxEffectsWaitResult.notification,
          );
          if (await runPreCheckpointConversationWake(latencySeed)) {
            return null;
          }
          pendingCheckpointWakeLatencySeed ??= latencySeed;
          return null;
        }
        const pendingWakeLatencySeed = consumePendingCheckpointMailboxWake();
        if (pendingWakeLatencySeed) {
          if (await runPreCheckpointConversationWake(pendingWakeLatencySeed)) {
            return null;
          }
          checkpointWakeLatencySeed ??= pendingWakeLatencySeed;
        }
        const effectiveIdlePendingWake = mergeHostedPendingWakeWithSystemWorkWake(
          pendingWake,
          latestSystemWorkWake,
        );
        const idleMaintenanceWork = resolveHostedIdleMaintenanceWork({
          foregroundWorkPending: runtimeOwnerHandoffRequested
            || pendingDurableCheckpointEffects.length > 0
            || durableCheckpointFollowUpPending
            || invocationStatus === "budget_exhausted"
            || mailboxBudgetExhausted(),
          nextWakeAt: effectiveIdlePendingWake.nextWakeAt,
          nowMs: Date.now(),
        });
        let idleMaintenance: HostedIdleMaintenanceOutcome;
        try {
          idleMaintenance =
            dirtyWindowCheckpointTrigger === "shutdown_signal"
              ? {
                  kind: "skipped",
                  reason: "shutdown",
                  threadContextTokensBefore: null,
                }
              : await runHostedPendingInputProtectedIdleMaintenance({
                  // The compact call rides the same warm-process credential as turns,
                  // so attribute it the same way: members using their own provider key
                  // must not have platform allowance debited for it.
                  credentialSource: resolveAssistantUsageCredentialSource({
                    apiKeyEnv: null,
                    credentialSourceHint: null,
                    effectiveEnv: runtimeEnv,
                    provider: "codex-cli",
                    userEnvKeys: Object.keys(guardedRuntime.userEnv),
                  }),
                  generatedImageRetentionMaxCaptures: Math.max(
                    0,
                    HOSTED_CANONICAL_WRITE_RECEIPT_LOG_BACKGROUND_YIELD_THRESHOLD
                      - pendingCanonicalReceiptCount,
                  ),
                  mealMedia: createHostedMealMediaMaintenance({
                    disabled: canonicalWriteReceiptRecoveryFailed,
                    mediaStore: guardedRuntime.platform.mediaStore, budget: mealMediaBudget,
                    projectedWakeAt: pendingWake.nextWakeAt,
                    persistRetry: async (retryAt, signal) => {
                      const workspace = checkpointRequestBuilder.latestWorkspace() ?? committedWorkspace;
                      if (!workspace) throw new Error("Meal media retry requires a durable workspace.");
                      const next = mergeHostedMealMediaRetry(workspace, retryAt);
                      signal.throwIfAborted();
                      // Carry this invocation's wake. The committed one may be the
                      // due wake the pass just serviced; rebasing onto it re-armed
                      // that wake on every retry and looped the runner.
                      const checkpoint = await checkpointRuntimeRedactedStatus({ reason: "canonical_runtime_commit",
                        redactedStatus: checkpointRequestBuilder.readRedactedStatus(), workspace: next,
                        nextWakeAt: pendingWake.nextWakeAt, nextWakeReason: pendingWake.nextWakeReason });
                      signal.throwIfAborted();
                      rebaseCommittedWorkspace(checkpoint.workspace);
                    },
                  }),
                  materializeWorkspaceArtifacts: restored.materializeWorkspaceArtifacts,
                  memberId: input.request.userId,
                  ...idleMaintenanceWork,
                  providerName:
                    runtimeEnv[HOSTED_CODEX_EFFECTIVE_MODEL_PROVIDER_ID_ENV] ?? null,
                  recordUsage: guardedRuntime.platform.usageRecordPort
                    ? async (record) => {
                        await guardedRuntime.platform.usageRecordPort?.recordUsage(record);
                      }
                    : null,
                  resolveAssistantSessionId: (codexThreadId) =>
                    findAssistantSessionIdByCodexThreadId(
                      restored.vaultRoot,
                      codexThreadId,
                    ),
                  shutdownSignal: options.shutdownSignal ?? null,
                  vaultRoot: restored.vaultRoot,
                  wakeSignal: options.runtimeWakeSignal ?? null,
                  persistGeneratedImageRetention: async (write) => {
                    const workspace = overlayPendingWakeOnCommittedWorkspace(
                      runtimeStateDirty,
                      resolveCanonicalWriteDueAssistantServiceBarrierKey(),
                    );
                    const persisted = await runHostedWorkspaceCanonicalWriteAtBoundary({
                      previousRedactedStatus:
                        workspace?.redactedStatus ?? redactedStatus,
                      runnerInput: {
                        ...baseRunnerInput,
                        workspace,
                        checkpointRuntimeRedactedStatus: async (checkpoint) => checkpointRuntimeRedactedStatus({
                          ...checkpoint,
                          workspace: await withHostedMealMediaRetry(checkpoint.workspace, restored.vaultRoot),
                          nextWakeAt: workspace?.nextWakeAt ?? null,
                          nextWakeReason: workspace?.nextWakeReason ?? null,
                        }),
                      },
                      write,
                    });
                    if (persisted.canonicalWritePersisted && persisted.workspace) {
                      rebaseCommittedWorkspace(persisted.workspace);
                    } else {
                      redactedStatus = mergeHostedWorkspaceInvocationRedactedStatus(
                        redactedStatus,
                        persisted.redactedStatus ?? {},
                      );
                    }
                    return persisted.result;
                  },
                });
        } catch (error) {
          throw attachHostedRuntimeFailurePhase(
            error,
            "workspace.checkpoint.idle_compact",
          );
        }
        emitPhaseLog({
          details: {
            idleCompactKind: idleMaintenance.kind,
            ...("reason" in idleMaintenance
              ? { idleCompactReason: idleMaintenance.reason }
              : {}),
            ...(idleMaintenance.threadContextTokensBefore !== null
              ? { idleCompactThreadTokensBefore: idleMaintenance.threadContextTokensBefore }
              : {}),
            ...(idleMaintenance.kind === "compacted"
              ? {
                  idleCompactDurationMs: idleMaintenance.durationMs,
                  idleCompactUsageCaptured: idleMaintenance.usage !== null,
                }
              : {}),
          },
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_compact",
          // A wake/shutdown abort is expected behavior, not an error; only
          // genuine failures (timeout, rpc_error, process_exit, exception)
          // should page through the error-level phase log.
          status:
            idleMaintenance.kind === "failed" && idleMaintenance.reason !== "aborted"
              ? "fail"
              : "done",
        });
        const idleMaintenanceWakeLatencySeed = consumePendingCheckpointMailboxWake();
        if (idleMaintenanceWakeLatencySeed) {
          if (await runPreCheckpointConversationWake(idleMaintenanceWakeLatencySeed)) {
            return null;
          }
          checkpointWakeLatencySeed ??= idleMaintenanceWakeLatencySeed;
        }
        const boundarySystemMailboxWake =
          await resolveHostedIdleBoundarySystemMailboxWake({
            vaultRoot: restored.vaultRoot,
          });
        pendingWake = selectEarliestHostedRuntimeWake([
          {
            at: pendingWake.nextWakeAt,
            reason: pendingWake.nextWakeReason,
            autonomous: pendingWake.autonomous,
          },
          createHostedRuntimeWakeCandidate(
            boundarySystemMailboxWake.at,
            boundarySystemMailboxWake.reason,
            boundarySystemMailboxWake.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
          ),
        ]);
        return {
          checkpointWakeLatencySeed,
          idleCheckpointWake: selectHostedIdleCheckpointWake({
            idleMaintenance,
            pendingWork: idleMaintenanceWork.pendingWork,
            previousInboxMediaRetentionWakeAt:
              committedWorkspace?.inboxMediaRetentionWakeAt ?? null,
            projectedWakeAt: pendingWake.nextWakeAt,
            projectedWakeReason: pendingWake.nextWakeReason,
            projectedWakeAutonomous: pendingWake.autonomous,
          }),
          idleCheckpointStartByMs: checkpointInput.idleCheckpointStartByMs,
          idleMaintenance,
        };
      };
      const publishDirtyRuntimeCheckpoint = async (checkpointInput: {
        checkpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null;
        dirtyWaitResult: Awaited<ReturnType<typeof waitForHostedRuntimeDirtyWindow>>;
        idleCheckpointWake: ReturnType<typeof selectHostedIdleCheckpointWake>;
        idleCheckpointStartByMs: number;
      }): Promise<
        | { kind: "continue" }
        | {
            checkpoint: HostedWorkspaceCheckpointResponse;
            checkpointWakeLatencySeed: HostedRuntimeWakeLatencySeed | null;
            conversationInputAhead: boolean;
            idleCheckpointPhaseLogDetails: ReturnType<
              typeof buildHostedRuntimeIdleCheckpointPhaseLogDetails
            >;
            kind: "published";
          }
      > => {
        let checkpointWakeLatencySeed = checkpointInput.checkpointWakeLatencySeed;
        const runtimeWakePendingAtCheckpoint = checkpointWakeLatencySeed !== null;
        const idleCheckpointTrigger = resolveHostedRuntimeIdleCheckpointTrigger({
          dirtyWaitResult: checkpointInput.dirtyWaitResult,
        });
        const idleCheckpointPhaseLogDetails =
          buildHostedRuntimeIdleCheckpointPhaseLogDetails({
            idleCheckpointStartByMs: checkpointInput.idleCheckpointStartByMs,
            idleCheckpointTrigger,
            pendingWake,
            runtimeWakePendingAtCheckpoint,
            shutdownSignal: options.shutdownSignal ?? null,
          });
        emitPhaseLog({
          details: idleCheckpointPhaseLogDetails,
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_shutdown",
          status: "start",
        });
        let checkpoint: HostedWorkspaceCheckpointResponse;
        let checkpointWakeNotificationAfterCommit: RuntimeWakeNotification | null = null;
        const checkpointWakeInterruption =
          createHostedRuntimeCheckpointWakeInterruption({
            enabled:
              idleCheckpointPhaseLogDetails.idleCheckpointTrigger !== "shutdown_signal"
              && !runtimeOwnerHandoffRequested,
            runtimeWakeSignal: options.runtimeWakeSignal ?? null,
            // Quiescing workers can report local progress that this snapshot will include.
            shouldInterrupt: (wake) => !wake.internal,
          });
        const checkpointSignal = checkpointWakeInterruption.signal ?? runtimeAbortController.signal;
        let preCleanupDurableCheckpointEffectCount = 0;
        const publishQuiescentSnapshot = async (): Promise<HostedWorkspaceCheckpointResponse> => {
          const quiescentMailboxWake = await resolveHostedIdleBoundarySystemMailboxWake({ vaultRoot: restored.vaultRoot });
          const checkpointNowMs = Date.now();
          const recomputeCarriedDueAssistantWake = shouldRecomputeCarriedDueAssistantWake({
            checkpointNowMs,
            clinicalEnrichmentWorkObserved,
            committedWorkspace,
            durableCheckpointFollowUpPending,
            idleCheckpointWake: checkpointInput.idleCheckpointWake,
            invocationLocalProjectedAssistantWakeKey,
            latestSystemWorkWake,
            passProducedWakeSinceCheckpoint,
          });
          const idleWake = await resolveHostedQuiescentIdleWakeWithSystemWork({
            assistantExecutionBlocked,
            clinicalEnrichmentWorkObserved,
            idleWake: clearCarriedAssistantWakeIfRecomputed(
              checkpointInput.idleCheckpointWake,
              recomputeCarriedDueAssistantWake,
            ),
            latestSystemWorkWake,
            vaultRoot: restored.vaultRoot,
          });
          redactedStatus = { ...redactedStatus, ...checkpointRequestBuilder.readRedactedStatus() };
          const autonomousWakeWindow = readHostedAutonomousWakeWindow(
            redactedStatus,
            checkpointNowMs,
          );
          const autonomousFloorWindow = floorWindowForMemberAwaitedWork(
            autonomousWakeWindow, memberAwaitedWorkObserved,
          );
          const quiescentWake = selectBudgetedQuiescentWake({
            idleWake,
            mailboxWake: quiescentMailboxWake,
            nowMs: checkpointNowMs,
            window: autonomousFloorWindow,
          });
          // Remove server-acknowledged terminal inputs before the bounded
          // wake probe; retained acknowledgments are not maintenance work.
          const handledConversationMailboxSelection =
            await compactHostedConversationMailboxHandledItemSelection({
              consumedThroughSeq: readHostedConversationConsumedSeqFromStatus(redactedStatus),
              signal: checkpointSignal,
              vaultRoot: restored.vaultRoot,
            });
          const defaultProcessingWake =
            await resolveHostedSystemMailboxProcessingModeWake({
              assistantExecutionBlocked,
              autonomousWakeWindow: autonomousFloorWindow,
              extraCandidates: [
                createHostedRuntimeWakeCandidate(
                  quiescentWake.nextWakeAt,
                  quiescentWake.nextWakeReason,
                  quiescentWake.autonomous === true,
                ),
              ],
              mailboxImportRetryAt: null,
              nowMs: checkpointNowMs,
              operatorHomeRoot: restored.operatorHomeRoot,
              runtimeEnv: invocationRuntimeEnv,
              vaultRoot: restored.vaultRoot,
            });
          const checkpointWake = selectHostedDirtyCheckpointWake({
            defaultProcessingWake,
            quiescentWake,
            recomputeCarriedDueAssistantWake,
          });
          const autonomousPublication = prepareAutonomousPublication(
            checkpointWake, defaultProcessingWake, redactedStatus,
            checkpointNowMs,
          );
          const systemMailboxProgressGeneration =
            resolveHostedSystemMailboxCheckpointProgressGeneration({
              currentGeneration:
                // Canonical publications drained above can advance the builder
                // without rebasing the foreground workspace projection.
                checkpointRequestBuilder.latestWorkspace()
                  ?.systemMailboxProgressGeneration ?? null,
              progressed: systemMailboxProgressedSinceCheckpoint,
            });
          const published = await checkpointHostedRuntimeDirtyWorkspace({
            assistantExecutionBlocked,
            assertRuntimeNotAborted,
            checkpointRequestBuilder,
            handledConversationMailboxSelection,
            checkpointSignal: checkpointWakeInterruption.signal,
            expectedUserId: input.request.userId,
            idleCheckpointTrigger: idleCheckpointPhaseLogDetails.idleCheckpointTrigger,
            nextWakeAt: checkpointWake.nextWakeAt,
            nextWakeReason: checkpointWake.nextWakeReason,
            inboxMediaRetentionWakeAt:
              checkpointInput.idleCheckpointWake.inboxMediaRetentionWakeAt,
            issueExportPort: runtime.platform.issueExportPort ?? null,
            nextDefaultProcessingWakeAt:
              defaultProcessingWake.nextDefaultProcessingWakeAt,
            nextDefaultProcessingWakeReason:
              defaultProcessingWake.nextDefaultProcessingWakeReason,
            onCanonicalWriteReceiptLogCleared: clearPendingCanonicalReceiptCount,
            redactedStatus: autonomousPublication.status,
            runtimeWakePendingAtCheckpoint,
            runtimeAbortSignal: runtimeAbortController.signal,
            vaultRoot: restored.vaultRoot,
            workspacePort: foregroundWorkspacePort,
            systemMailboxProgressGeneration,
          });
          acceptAutonomousPublication(autonomousPublication);
          return published;
        };
        const persistClinicalDuplicateCleanupRun = async <T>(write: () => Promise<T>): Promise<T> => {
          const workspace = overlayPendingWakeOnCommittedWorkspace(
            runtimeStateDirty,
            resolveCanonicalWriteDueAssistantServiceBarrierKey(),
          );
          const persisted = await runHostedWorkspaceCanonicalWriteAtBoundary({
            previousRedactedStatus: workspace?.redactedStatus ?? redactedStatus,
            runnerInput: {
              ...baseRunnerInput,
              workspace,
              checkpointRuntimeRedactedStatus: async (cp) => checkpointRuntimeRedactedStatus({
                ...cp,
                nextWakeAt: workspace?.nextWakeAt ?? null,
                nextWakeReason: workspace?.nextWakeReason ?? null,
              }),
            },
            write,
          });
          if (persisted.canonicalWritePersisted && persisted.workspace) {
            rebaseCommittedWorkspace(persisted.workspace);
          } else if (persisted.redactedStatus) {
            redactedStatus = mergeHostedWorkspaceInvocationRedactedStatus(
              redactedStatus,
              persisted.redactedStatus,
            );
          }
          return persisted.result;
        };
        /** Runs the one-time raw retirement pass. Once its pre-cleanup snapshot is published, a final snapshot is owed. */
        const runClinicalDuplicateCleanupPass = async (): Promise<void> => {
          let preCleanupSnapshotPublished = false;
          try {
            await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
              vaultRoot: restored.vaultRoot,
              userId: input.request.userId,
              mode: options.clinicalDuplicateCleanupMode,
              executeRetirement: options.executeClinicalRawRetirement,
              idleCheckpointTrigger: idleCheckpointPhaseLogDetails.idleCheckpointTrigger,
              runtimeOwnerHandoffRequested,
              canonicalWriteReceiptRecoveryFailed,
              signal: createClinicalDuplicateCleanupSignal(
                runtimeAbortController.signal,
                checkpointWakeInterruption.signal,
              ),
              shouldYield: () =>
                options.shutdownSignal?.aborted === true
                || runtimeOwnerHandoffRequested
                || clinicalReceiptCapacityExhausted(),
              publishPreCleanupSnapshot: async () => {
                const preCleanupCheckpoint = await publishQuiescentSnapshot();
                preCleanupDurableCheckpointEffectCount += pendingDurableCheckpointEffects.length;
                readyDurableCheckpointEffects.push(...pendingDurableCheckpointEffects.splice(0));
                rebaseCommittedWorkspace(preCleanupCheckpoint.workspace);
                redactedStatus = { ...redactedStatus, ...checkpointRequestBuilder.readRedactedStatus() };
                systemMailboxProgressedSinceCheckpoint = false;
                runtimeStateDirty = false;
                durableCheckpointFollowUpPending = false;
                latestCheckpointSnapshotCleanForWarmReuse = false;
                preCleanupSnapshotPublished = true;
              },
              persistCanonicalCleanupRun: persistClinicalDuplicateCleanupRun,
              onFatalBeforeThrow: async () => {
                latestCheckpointSnapshotCleanForWarmReuse = false;
                await clearHostedWorkspaceCleanCheckpointMarkerBestEffort(restored.vaultRoot);
              },
            });
          } finally {
            // Local state moves on after the pre-cleanup snapshot (its attempt marker goes
            // and commits may follow), so a final snapshot stays owed until one commits,
            // including when a wake interrupts the final snapshot.
            if (preCleanupSnapshotPublished) {
              runtimeStateDirty = true;
              ensureIdleCheckpointTimerAfterDirtyWork();
            }
          }
        };
        try {
          latestCheckpointSnapshotCleanForWarmReuse = false;
          try {
            await raceHostedRuntimeCancellation(
              Promise.all([
                workspaceSystemWork.quiesce(),
                pauseDetachedAssistantAskBeforeWorkspaceBoundary(),
              ]),
              checkpointSignal,
            );
            checkpointWakeInterruption.signal?.throwIfAborted();
            await runClinicalDuplicateCleanupPass();
            checkpoint = await publishQuiescentSnapshot();
          } finally {
            await checkpointWakeInterruption.dispose();
            checkpointWakeNotificationAfterCommit =
              checkpointWakeInterruption.takeNotification();
          }
        } catch (error) {
          // Intentionally skip workspaceSystemWork.resume() for both post-commit
          // cleanup faults and HostedCanonicalWriteOutcomeUnknownError (including on
          // the normal checkpoint path): durable write outcome is unknown, so force
          // cold restore rather than resuming workers on uncertain local state.
          if (isFatalClinicalCleanupError(error)) {
            throw error;
          }
          workspaceSystemWork.resume();
          if (error instanceof HostedRuntimeCheckpointInterruptedByWakeError) {
            activePhaseLogger.close("workspace.checkpoint.idle_shutdown");
            const shutdownWasSignaled = () => options.shutdownSignal?.aborted === true;
            if (
              shutdownWasSignaled()
              && error.checkpointConflictReason === "foreground_pending"
            ) {
              pendingWake = {
                nextWakeAt: new Date().toISOString(),
                nextWakeReason: "mailbox",
              };
              return { kind: "continue" };
            }
            const latencySeed = createHostedRuntimeWakeLatencySeed(
              error.notification ?? checkpointWakeNotificationAfterCommit,
            );
            if (shutdownWasSignaled()) {
              pendingCheckpointWakeLatencySeed ??= latencySeed;
              return { kind: "continue" };
            }
            const checkpointInterruptSignal = options.shutdownSignal
              ? AbortSignal.any([runtimeAbortController.signal, options.shutdownSignal])
              : runtimeAbortController.signal;
            let checkpointInterruptHandled: boolean;
            try {
              checkpointInterruptHandled = await runPreCheckpointConversationWake(
                latencySeed,
                {
                  shouldContinue: () => !shutdownWasSignaled(),
                  signal: checkpointInterruptSignal,
                },
              );
            } catch (wakeError) {
              if (shutdownWasSignaled() && !runtimeAbortController.signal.aborted) {
                pendingCheckpointWakeLatencySeed ??= latencySeed;
                return { kind: "continue" };
              }
              throw wakeError;
            }
            if (!checkpointInterruptHandled) {
              pendingCheckpointWakeLatencySeed ??= latencySeed;
            }
            return { kind: "continue" };
          }
          if (isHostedRuntimeCheckpointSupersededByWorkspaceProgress(error)) {
            activePhaseLogger.close("workspace.checkpoint.idle_shutdown");
            await runForegroundPass({
              latencySeed: null,
              requestIdKind: "checkpoint-interrupt",
            });
            return { kind: "continue" };
          }
          throw error;
        }
        if (checkpointWakeNotificationAfterCommit) {
          checkpointWakeLatencySeed ??= createHostedRuntimeWakeLatencySeed(
            checkpointWakeNotificationAfterCommit,
          );
        }
        emitPhaseLog({
          details: {
            ...idleCheckpointPhaseLogDetails,
            checkpointed: checkpoint.checkpointed,
            checkpointWorkspaceVersion: checkpoint.workspace.version,
          },
          input,
          phase: "checkpoint",
          requestId,
          stage: "workspace.checkpoint.idle_shutdown",
          status: "done",
        });
        const durableCheckpointEffectCount =
          preCleanupDurableCheckpointEffectCount + pendingDurableCheckpointEffects.length;
        readyDurableCheckpointEffects.push(...pendingDurableCheckpointEffects.splice(0));
        const conversationInputAhead = checkpoint.conversationInputAhead === true;
        rebaseCommittedWorkspace(checkpoint.workspace);
        systemMailboxProgressedSinceCheckpoint = false;
        runtimeStateDirty = false;
        memberWork.checkpointed();
        idleCheckpointStartByMs = Date.now();
        durableCheckpointFollowUpPending = false;
        if (
          !runtimeStateDirty
          && latestCheckpointSnapshotCleanForWarmReuse
          && durableCheckpointEffectCount === 0
        ) {
          await writeHostedWorkspaceCleanCheckpointMarkerBestEffort({
            vaultRoot: restored.vaultRoot,
            workspace: checkpoint.workspace,
          });
        }
        // Quiesced reads stay paused through effect drain and return. Their
        // durable successor owns any unfinished work after this checkpoint.
        return {
          checkpoint,
          checkpointWakeLatencySeed,
          conversationInputAhead,
          idleCheckpointPhaseLogDetails,
          kind: "published",
        };
      };

      await prepareInitialForegroundState();
      runtimeStateDirty = await needsHostedMealMediaCheckpoint({ armIdleCheckpoint: ensureIdleCheckpointTimerAfterDirtyWork,
        dirty: runtimeStateDirty, recoveryFailed: canonicalWriteReceiptRecoveryFailed, vaultRoot: restored.vaultRoot });
      while (await prepareNextRuntimeCheckpoint()) {
        const initialCheckpointWakeLatencySeed = pendingCheckpointWakeLatencySeed;
        pendingCheckpointWakeLatencySeed = null;
        const preparedCheckpointAttempt = await prepareDirtyRuntimeCheckpointAttempt(
          initialCheckpointWakeLatencySeed,
        );
        if (preparedCheckpointAttempt === null) {
          continue;
        }
        const preparedIdleCheckpoint = await prepareIdleRuntimeCheckpoint(
          preparedCheckpointAttempt,
        );
        if (preparedIdleCheckpoint === null) {
          continue;
        }
        const { dirtyWaitResult } = preparedCheckpointAttempt;
        const { idleCheckpointWake, idleMaintenance } = preparedIdleCheckpoint;
        const checkpointPublication = await publishDirtyRuntimeCheckpoint({
          checkpointWakeLatencySeed: preparedIdleCheckpoint.checkpointWakeLatencySeed,
          dirtyWaitResult,
          idleCheckpointWake,
          idleCheckpointStartByMs: preparedIdleCheckpoint.idleCheckpointStartByMs,
        });
        if (checkpointPublication.kind === "continue") {
          continue;
        }
        let { checkpointWakeLatencySeed } = checkpointPublication;
        const {
          checkpoint,
          conversationInputAhead,
          idleCheckpointPhaseLogDetails,
        } = checkpointPublication;
        const mayRunPostCheckpointWork = (): boolean =>
          idleCheckpointPhaseLogDetails.idleCheckpointTrigger !== "shutdown_signal"
          && options.shutdownSignal?.aborted !== true
          && !runtimeOwnerHandoffRequested;
        const mayOfferVaultShareProjection = (): boolean =>
          mayRunPostCheckpointWork()
          && !mailboxBudgetExhausted()
          && !hostedDurableEffectsCheckpointIsDue(readyDurableCheckpointEffects);
        const postCheckpointWorkSignal = options.shutdownSignal
          ? AbortSignal.any([runtimeAbortController.signal, options.shutdownSignal])
          : runtimeAbortController.signal;
        const runOptionalPostCheckpointWork = async <T>(
          work: () => Promise<T>,
        ): Promise<T | null> => {
          if (!mayRunPostCheckpointWork()) {
            return null;
          }
          try {
            const value = await work();
            return value;
          } catch (error) {
            if (
              postCheckpointWorkSignal.aborted
              && options.shutdownSignal?.aborted === true
              && !runtimeAbortController.signal.aborted
            ) {
              return null;
            }
            throw error;
          }
        };
        if (conversationInputAhead && mayRunPostCheckpointWork()) {
          await runOptionalPostCheckpointWork(
            async () =>
              await runPreCheckpointConversationWake(null, {
                shouldContinue: mayRunPostCheckpointWork,
                signal: postCheckpointWorkSignal,
              }),
          );
          if (runtimeStateDirty) {
            pendingCheckpointWakeLatencySeed ??= checkpointWakeLatencySeed;
            continue;
          }
        }
        if (mayRunPostCheckpointWork()) {
          const consumedRuntimeWake = consumePendingHostedRuntimeWake(
            options.runtimeWakeSignal ?? null,
            options.shutdownSignal ?? null,
          );
          if (consumedRuntimeWake) {
            checkpointWakeLatencySeed ??= consumedRuntimeWake;
          }
        }
        let deferredBrowserVaultWakePrefetch: HostedMailboxPrefixPrefetch | null = null;
        let deferredDeviceSyncWake: HostedVaultShareOfferWake | null = null;
        let mailboxWakeNeedsReplacement = false;
        const scheduleReplacementForRetainedMailboxWake = (): void => {
          if (
            !mailboxWakeNeedsReplacement
            && !deferredBrowserVaultWakePrefetch
            && !deferredDeviceSyncWake
          ) {
            return;
          }
          pendingWake = selectEarliestHostedRuntimeWake([
            {
              at: pendingWake.nextWakeAt,
              reason: pendingWake.nextWakeReason,
            },
            {
              at: new Date().toISOString(),
              reason: "mailbox",
            },
          ]);
          invocationStatus = "scheduled";
        };
        if (mayRunPostCheckpointWork() && checkpointWakeLatencySeed) {
          const checkpointWakeClassification = await classifyHostedPostCheckpointWake({
            latencySeed: checkpointWakeLatencySeed,
            requestId: `${requestId}:checkpoint-wake-classify:${runtimePassOrdinal + 1}`,
          });
          if (!mayRunPostCheckpointWork()) {
            mailboxWakeNeedsReplacement = true;
          } else if (
            browserVaultReplicaRefreshRequested
            && checkpointWakeClassification.containsOnlyBrowserVaultRefreshWakes
          ) {
            deferredBrowserVaultWakePrefetch =
              checkpointWakeClassification.wake.initialMailboxPrefetch;
          } else if (checkpointWakeClassification.containsOnlyDeviceSyncWakes) {
            // The state just checkpointed is safe to project before another
            // device-sync maintenance pass. A complete lane-high-water prefix
            // proves that no conversation work is hidden behind the system rows.
            deferredDeviceSyncWake = checkpointWakeClassification.wake;
          } else {
            const checkpointWakeHandled = await runOptionalPostCheckpointWork(
              async () =>
                await runPostCheckpointMailboxWake({
                  initialMailboxPrefetch:
                    checkpointWakeClassification.wake.initialMailboxPrefetch,
                  latencySeed: checkpointWakeClassification.wake.latencySeed,
                  shouldContinue: mayRunPostCheckpointWork,
                  signal: postCheckpointWorkSignal,
                }),
            );
            if (checkpointWakeHandled === null && !mayRunPostCheckpointWork()) {
              mailboxWakeNeedsReplacement = true;
            }
            if (checkpointWakeHandled !== null) {
              checkpointWakeLatencySeed = null;
            }
          }
        }
        if (runtimeStateDirty) {
          pendingCheckpointWakeLatencySeed ??= checkpointWakeLatencySeed;
          continue;
        }
        let vaultShareOpportunity: HostedVaultShareProjectionOpportunity | null = null;
        const offerVaultShareOpportunity = async (): Promise<{
          dirtyContinue: boolean;
          opportunity: HostedVaultShareProjectionOpportunity | null;
        }> => {
          const opportunity = await runOptionalPostCheckpointWork(
            async () =>
              await offerHostedVaultShareProjectionDuringIdle({
                deferDeviceSyncWakes: true,
                deferredDeviceSyncWake,
              }),
          );
          const vaultShareOfferWake = opportunity?.wake ?? null;
          if (vaultShareOfferWake?.deferredForProjection === true) {
            deferredDeviceSyncWake = vaultShareOfferWake;
          } else if (vaultShareOfferWake) {
            const foregroundWakeHandled = await runOptionalPostCheckpointWork(
              async () => {
                await runForegroundPass({
                  initialMailboxPrefetch: vaultShareOfferWake.initialMailboxPrefetch,
                  latencySeed: vaultShareOfferWake.latencySeed,
                  requestIdKind: "idle-wake",
                  signal: postCheckpointWorkSignal,
                });
                return true;
              },
            );
            if (foregroundWakeHandled === null && !mayRunPostCheckpointWork()) {
              mailboxWakeNeedsReplacement = true;
            }
            if (runtimeStateDirty) {
              return { dirtyContinue: true, opportunity };
            }
          } else if (!mayRunPostCheckpointWork()) {
            scheduleReplacementForRetainedMailboxWake();
          }
          return { dirtyContinue: false, opportunity };
        };
        if (mayOfferVaultShareProjection()) {
          const offered = await offerVaultShareOpportunity();
          vaultShareOpportunity = offered.opportunity;
          if (offered.dirtyContinue) {
            continue;
          }
        } else if (!mayRunPostCheckpointWork()) {
          scheduleReplacementForRetainedMailboxWake();
        }
        const projectionIncomplete =
          guardedRuntime.platform.vaultSharePort != null
          && (
            vaultShareOpportunity === null
            || vaultShareOpportunity.result.outcome === "error"
            || vaultShareOpportunity.result.outcome === "preempted"
          );
        const durableCheckpointEffects = await runDurableCheckpointEffectsBestEffort({
          ...(vaultShareOpportunity
            ? { vaultShareProjectionResult: vaultShareOpportunity.result }
            : {}),
          withholdVaultShareDependentEffects: projectionIncomplete,
        });
        if (durableCheckpointEffects.requiresFollowUpCheckpoint) {
          pendingCheckpointWakeLatencySeed ??=
            deferredDeviceSyncWake?.latencySeed
            ?? (mailboxWakeNeedsReplacement ? checkpointWakeLatencySeed : null);
          stageDurableCheckpointFollowUp(
            checkpoint.workspace,
            durableCheckpointEffects.wake,
          );
          continue;
        }
        let browserVaultRefresh = await runOptionalPostCheckpointWork(
          async () =>
            await runBrowserVaultRefreshMaintenance({
              signal: postCheckpointWorkSignal,
              workspace: committedWorkspace,
            }),
        );
        if (
          browserVaultRefresh?.status === "deferred_runtime_wake"
          && browserVaultReplicaRefreshRequested
          && mayRunPostCheckpointWork()
        ) {
          const runtimeWakePrefetch = await createHostedForegroundMailboxPrefetch({
            lanes: HOSTED_FOREGROUND_MAILBOX_PREFETCH_LANES,
            limitPerLane: mailboxBudget.fetchLimitPerLane,
            requestId:
              `${requestId}:browser-vault-wake-classify:${runtimePassOrdinal + 1}`,
            runnerInput: baseRunnerInput,
          });
          const runtimeWakeInspection =
            await inspectHostedPreCheckpointSystemMailboxPrefetch(runtimeWakePrefetch);
          if (runtimeWakeInspection.containsOnlyBrowserVaultRefreshWakes) {
            deferredBrowserVaultWakePrefetch = runtimeWakePrefetch;
            browserVaultRefresh = await runOptionalPostCheckpointWork(
              async () =>
                await runBrowserVaultRefreshMaintenance({
                  signal: postCheckpointWorkSignal,
                  workspace: committedWorkspace,
                }),
            );
          }
        }
        // Keep refresh continuation outcomes until the existing return owner
        // consumes them; later dirty maintenance would otherwise discard them.
        if (
          browserVaultRefresh?.status !== "deferred_runtime_wake"
          && browserVaultRefresh?.status !== "deferred_timeout"
        ) {
          if (deferredBrowserVaultWakePrefetch) {
            const deferredBrowserWakeHandled = await runOptionalPostCheckpointWork(
              async () =>
                await runPostCheckpointMailboxWake({
                  initialMailboxPrefetch: deferredBrowserVaultWakePrefetch,
                  latencySeed: checkpointWakeLatencySeed,
                  shouldContinue: mayRunPostCheckpointWork,
                  signal: postCheckpointWorkSignal,
                }),
            );
            if (runtimeStateDirty) {
              continue;
            }
            if (
              deferredBrowserWakeHandled
              && await drainCleanDurableCheckpointEffects()
            ) {
              continue;
            }
          }
          if (vaultShareOpportunity === null && mayOfferVaultShareProjection()) {
            const offered = await offerVaultShareOpportunity();
            vaultShareOpportunity = offered.opportunity;
            if (offered.dirtyContinue) {
              continue;
            }
          }
          // Device maintenance remains durable in the mailbox. It cannot
          // restart optional work after this invocation published its snapshot.
          scheduleReplacementForRetainedMailboxWake();
        }
        await runOptionalPostCheckpointWork(() => runNextCheckpointedMailboxItem(postCheckpointWorkSignal));
        const invocationResult = await continueClinicalEnrichmentOrFinishDirtyRuntimeInvocation({
          browserVaultRefresh,
          deferredBrowserVaultWakePrefetch,
          deferredDeviceSyncWake,
          idleMaintenance,
          mailboxWakeNeedsReplacement,
          mayRunPostCheckpointWork,
          postCheckpointWorkSignal,
        });
        if (invocationResult === null) {
          continue;
        }
        return invocationResult;
      }
      return await finishCleanRuntimeInvocation();
  } catch (error) {
    const failedRuntimePhases = phaseLogger?.failOpenPhases({
      error,
      input,
      requestId,
    }) ?? [];
    phaseLogger?.emit({
      error,
      input,
      requestId,
      stage: "runtime",
      status: "fail",
    });
    if (hostAbortObserved) {
      await drainLocalWorkspaceMutationsBestEffort();
      throw attachHostedRuntimeFailurePhase(
        hostAbortReason,
        failedRuntimePhases[0] ?? "runtime",
      );
    }
    await drainDeferredUsageBestEffort();
    throw attachHostedRuntimeFailurePhase(
      error,
      failedRuntimePhases[0] ?? "runtime",
    );
  } finally {
    deviceImportAdmissionOpenedAt = null;
    runtimeAbortController.signal.removeEventListener(
      "abort",
      pauseDetachedAssistantAskOnRuntimeAbort,
    );
    options.shutdownSignal?.removeEventListener(
      "abort",
      pauseDetachedAssistantAskOnRuntimeAbort,
    );
    try {
      await drainOwnedVaultShareProjection();
    } finally {
      try {
        await settleCodexProcessPreparation();
      } finally {
        try {
          await systemWork?.quiesce();
          await imageGenerationController?.close();
          await closeDetachedAssistantAskBeforeWorkspaceRelease();
        } finally {
          await cancelHostedLinqInputTyping({ runtimeAttemptId: input.request.attemptId });
          hostAbortSignal?.removeEventListener("abort", abortFromHost);
        }
      }
    }
  }
}

function buildHostedBrowserVaultRefreshLogDetails(
  refresh: HostedBrowserVaultReplicaRefreshResult,
): HostedExecutionStructuredLogDetails {
  return {
    ...("byteLength" in refresh
      ? { browserVaultReplicaByteLength: refresh.byteLength }
      : {}),
    ...("freshness" in refresh
      ? {
          browserVaultReplicaFreshness: refresh.freshness.freshness,
          browserVaultReplicaFreshnessReason: refresh.freshness.reason,
          browserVaultReplicaRefreshPending: refresh.freshness.shouldRefresh,
        }
      : {}),
    ...("maxBytes" in refresh
      ? { browserVaultReplicaMaxBytes: refresh.maxBytes }
      : {}),
    ...(refresh.status === "deferred_timeout"
      ? {
          browserVaultRefreshAttempt: refresh.attempt,
          browserVaultRefreshConfiguredTimeoutMs: refresh.configuredTimeoutMs,
          browserVaultRefreshCurrentStepElapsedMs:
            refresh.currentStepElapsedMs,
          browserVaultRefreshElapsedMs: refresh.refreshElapsedMs,
          browserVaultRefreshStage: refresh.refreshStage,
          browserVaultRefreshStep: refresh.refreshStep,
          ...(refresh.sourceReadAtDeadline
            ? {
                browserVaultRefreshSourceReadStep: refresh.sourceReadAtDeadline.step,
                browserVaultRefreshSourceReadStepElapsedMs:
                  refresh.sourceReadAtDeadline.elapsedMs,
              }
            : {}),
        }
      : {}),
    ...("source" in refresh
      ? {
          browserVaultReplicaSourceFileCount: refresh.source.fileCount,
          browserVaultReplicaSourceTotalBytes: refresh.source.totalBytes,
        }
      : {}),
    ...("ledgerFamily" in refresh ? {
      browserVaultLedgerFamily: refresh.ledgerFamily,
      browserVaultLedgerLineNumber: refresh.lineNumber,
    } : {}),
    browserVaultRefreshStatus: refresh.status,
  };
}

function classifyHostedBrowserVaultReplicaRefresh(
  refresh: HostedBrowserVaultReplicaRefreshResult,
):
  | { action: "complete" }
  | { action: "retry" }
  | { action: "preempt" } {
  switch (refresh.status) {
    case "published":
    case "skipped_current":
    case "skipped_no_port":
    case "workspace_missing":
    case "deferred_source_changed":
    case "publish_conflict":
    case "refresh_failed":
    case "refresh_failed_too_large":
      return { action: "complete" };
    case "deferred_timeout":
      return { action: "retry" };
    case "deferred_aborted":
    case "deferred_runtime_wake":
      return { action: "preempt" };
    default:
      return assertNever(refresh);
  }
}

// Single owner for the protections + materializer + retention wiring used by
// both the normal idle path and the retention-only checkpoint. Routing every
// idle retention pass through this helper makes the pending-input protection
// contract a structural invariant: a new retention call site cannot omit it
// without changing this signature.
export async function runHostedPendingInputProtectedIdleMaintenance(input: {
  mealMedia?: Parameters<typeof runHostedIdleCheckpointMaintenance>[0]["mealMedia"];
  credentialSource: Parameters<typeof runHostedIdleCheckpointMaintenance>[0]["credentialSource"];
  generatedImageRetentionMaxCaptures?: number;
  materializeWorkspaceArtifacts: HostedWorkspaceArtifactMaterializer;
  memberId: string;
  pendingWork: boolean;
  foregroundWorkPending: boolean;
  persistGeneratedImageRetention?: Parameters<
    typeof runHostedIdleCheckpointMaintenance
  >[0]["persistGeneratedImageRetention"];
  processingMode?: HostedWorkspaceInvocationProcessingMode;
  providerName: string | null;
  recordUsage: Parameters<typeof runHostedIdleCheckpointMaintenance>[0]["recordUsage"];
  reportRetentionIssue?: Parameters<typeof runHostedIdleCheckpointMaintenance>[0]["reportRetentionIssue"];
  resolveAssistantSessionId: Parameters<typeof runHostedIdleCheckpointMaintenance>[0]["resolveAssistantSessionId"];
  shutdownSignal: AbortSignal | null;
  vaultRoot: string;
  wakeSignal: RuntimeWakeSignal | null;
}): Promise<HostedIdleMaintenanceOutcome> {
  const mediaRetentionProtections =
    await collectHostedPendingAssistantInputMediaRetentionProtections({
      vaultRoot: input.vaultRoot,
    });
  return await runHostedIdleCheckpointMaintenance({
    mealMedia: input.mealMedia,
    credentialSource: input.credentialSource,
    ...(input.generatedImageRetentionMaxCaptures === undefined
      ? {}
      : {
          generatedImageRetentionMaxCaptures:
            input.generatedImageRetentionMaxCaptures,
        }),
    materializeRetentionCandidatePaths: async (storedPaths) => {
      const materialized = await input.materializeWorkspaceArtifacts(storedPaths, { signal: input.shutdownSignal });
      return {
        missingStoredPaths: [...materialized.missingArtifactPaths.keys()]
          .map((artifactPath) =>
            artifactPath.startsWith("vault:")
              ? artifactPath.slice("vault:".length)
              : artifactPath
          ),
      };
    },
    memberId: input.memberId,
    pendingWork: input.pendingWork,
    foregroundWorkPending: input.foregroundWorkPending,
    persistGeneratedImageRetention: input.persistGeneratedImageRetention ?? null,
    processingMode: input.processingMode,
    protectedAttachmentIds: mediaRetentionProtections.protectedAttachmentIds,
    protectedCaptureIds: mediaRetentionProtections.protectedCaptureIds,
    protectedStoredPaths: mediaRetentionProtections.protectedStoredPaths,
    providerName: input.providerName,
    recordUsage: input.recordUsage,
    reportRetentionIssue: input.reportRetentionIssue,
    resolveAssistantSessionId: input.resolveAssistantSessionId,
    shutdownSignal: input.shutdownSignal,
    vaultRoot: input.vaultRoot,
    wakeSignal: input.wakeSignal,
  });
}

async function runHostedInboxMediaRetentionOnlyCheckpoint(input: {
  canonicalWriteReceiptRecoveryFailed: boolean;
  mealMediaBudget: HostedMealMediaBudget;
  assertRuntimeNotAborted: () => void;
  canonicalWriteRunnerInput: HostedWorkspaceRunnerInput;
  checkpointRequestBuilder: ReturnType<typeof createHostedWorkspaceSnapshotCheckpointRequestBuilder>;
  expectedUserId: string;
  generatedImageRetentionMaxCaptures: () => number;
  input: HostedAssistantWorkspaceRuntimeJobInput;
  issueExportPort: HostedRuntimePlatform["issueExportPort"] | null;
  materializeWorkspaceArtifacts: HostedWorkspaceArtifactMaterializer;
  runtimeAbortSignal: AbortSignal;
  shutdownSignal: AbortSignal | null;
  vaultRoot: string;
  wakeSignal: RuntimeWakeSignal | null;
  workspace: HostedWorkspaceState | null;
  workspacePort: HostedRuntimePlatform["workspacePort"];
}): Promise<HostedAssistantWorkspaceRuntimeJobResult> {
  if (!input.workspace) {
    return {
      nextWakeAt: null,
      status: "idle",
    };
  }

  let workspace = input.workspace;
  // Reuse one restore/checkpoint for due slices and nearby exact expiries.
  // Neither content deadlines nor the independent default wake may be delayed.
  const deadlineMs = Math.min(
    Date.now() + resolveHostedRuntimeIdleCheckpointDelayMs(input.input.request.runnerIdleTtlMs),
    workspace.nextWakeAt ? Date.parse(workspace.nextWakeAt) : Infinity,
  );
  let retentionFailed = false;
  let idleMaintenance: HostedIdleMaintenanceOutcome;
  let waited: HostedRuntimeDirtyWaitResult;
  do {
    input.assertRuntimeNotAborted();
    idleMaintenance = input.shutdownSignal?.aborted === true
      ? buildHostedShutdownIdleMaintenanceOutcome()
      : await runHostedPendingInputProtectedIdleMaintenance({
          credentialSource: "platform",
          generatedImageRetentionMaxCaptures:
            input.generatedImageRetentionMaxCaptures(),
          mealMedia: createHostedMealMediaMaintenance({
            disabled: input.canonicalWriteReceiptRecoveryFailed,
            mediaStore: input.canonicalWriteRunnerInput.platform.mediaStore, budget: input.mealMediaBudget,
            // nextWakeAt is usually the retention wake this pass is servicing,
            // already due; only the assistant/default wake may preempt delivery.
            projectedWakeAt: workspace.nextDefaultProcessingWakeAt,
            persistRetry: async (retryAt, signal) => {
              const next = mergeHostedMealMediaRetry(workspace, retryAt);
              signal.throwIfAborted();
              const checkpoint = await input.canonicalWriteRunnerInput.checkpointRuntimeRedactedStatus!({
                reason: "canonical_runtime_commit", redactedStatus: workspace.redactedStatus ?? null, workspace: next });
              signal.throwIfAborted();
              workspace = checkpoint.workspace;
            },
          }),
          materializeWorkspaceArtifacts: input.materializeWorkspaceArtifacts,
          memberId: input.input.request.userId,
          pendingWork: false,
          foregroundWorkPending: false,
          processingMode: "inbox_media_retention",
          persistGeneratedImageRetention: async (write) => {
            const persisted = await runHostedWorkspaceCanonicalWriteAtBoundary({
              previousRedactedStatus: workspace.redactedStatus ?? null,
              runnerInput: {
                ...input.canonicalWriteRunnerInput,
                checkpointRuntimeRedactedStatus: async checkpoint => input.canonicalWriteRunnerInput.checkpointRuntimeRedactedStatus!({
                  ...checkpoint, workspace: await withHostedMealMediaRetry(checkpoint.workspace, input.vaultRoot),
                }),
                workspace,
              },
              write,
            });
            if (persisted.canonicalWritePersisted && persisted.workspace) {
              workspace = persisted.workspace;
            }
            return persisted.result;
          },
          providerName: null,
          recordUsage: null,
          reportRetentionIssue: async (issue) => {
            retentionFailed ||= issue.outcome === "failed";
            await writeHostedRuntimeLogBestEffort({
              entry: {
                ...buildHostedRuntimeLogContextFields(input.canonicalWriteRunnerInput.runtimeLogContext),
                component: "runtime",
                eventCode: "runtime.retention_issue",
                // Buffer diagnostic delivery so an arriving foreground wake can preempt.
                level: "info",
                phase: "checkpoint",
                redactedJson: { ...issue },
              },
              platform: input.canonicalWriteRunnerInput.platform,
            });
          },
          resolveAssistantSessionId: null,
          shutdownSignal: input.shutdownSignal,
          vaultRoot: input.vaultRoot,
          wakeSignal: input.wakeSignal,
        });
    const pendingWakeNotification = consumePendingRuntimeWakeUnlessShuttingDown({
      runtimeWakeSignal: input.wakeSignal,
      shutdownSignal: input.shutdownSignal,
    });
    if (pendingWakeNotification) {
      throw new HostedRuntimeCheckpointInterruptedByWakeError({
        notification: pendingWakeNotification,
      });
    }
    const nextWakeMs = idleMaintenance.nextWakeAt ? Date.parse(idleMaintenance.nextWakeAt) : Infinity;
    if (retentionFailed || nextWakeMs >= deadlineMs || input.generatedImageRetentionMaxCaptures() === 0) break;
    waited = await waitForHostedRuntimeDirtyWindow({
      idleCheckpointStartByMs: deadlineMs,
      projectedWakeAtMs: nextWakeMs,
      runtimeAbortSignal: input.runtimeAbortSignal,
      runtimeWakeSignal: input.wakeSignal,
      shutdownSignal: input.shutdownSignal,
    });
    if (waited.kind === "external_wake") {
      throw new HostedRuntimeCheckpointInterruptedByWakeError({ notification: waited.notification });
    }
  } while (waited.kind === "recheck");
  const checkpoint = await checkpointHostedRuntimeDirtyWorkspace({
    assertRuntimeNotAborted: input.assertRuntimeNotAborted,
    checkpointRequestBuilder: input.checkpointRequestBuilder,
    expectedUserId: input.expectedUserId,
    ...selectHostedIdleCheckpointWake({
      idleMaintenance,
      pendingWork: false,
      previousInboxMediaRetentionWakeAt:
        workspace.inboxMediaRetentionWakeAt ?? null,
      projectedWakeAt: workspace.nextWakeAt ?? null,
      projectedWakeReason: workspace.nextWakeReason ?? null,
    }),
    issueExportPort: input.issueExportPort,
    redactedStatus: workspace.redactedStatus ?? null,
    runtimeAbortSignal: input.runtimeAbortSignal,
    vaultRoot: input.vaultRoot,
    workspacePort: input.workspacePort,
  });
  const nextWake = selectHostedRuntimeReturnWake(
    {
      nextWakeAt: checkpoint.workspace.nextWakeAt ?? null,
      nextWakeReason: checkpoint.workspace.nextWakeReason ?? null,
    },
    checkpoint.workspace,
  );
  const immediateRecheckRequested =
    idleMaintenance.nextWakeReason === "inbox_media_retention"
    && !isHostedRuntimeFutureMailboxContinuation({
      nextWakeAt: nextWake.nextWakeAt,
      nextWakeReason: nextWake.nextWakeReason,
      redactedStatus: checkpoint.workspace.redactedStatus,
    });

  return buildHostedRuntimeInvocationResult({
    immediateRecheckRequested,
    nextWake,
    redactedStatus: checkpoint.workspace.redactedStatus ?? null,
    mailboxBudgetExhausted: false,
  });
}

const HOSTED_RUNTIME_MAX_TIMER_DELAY_MS = 2_147_483_647;
const activeHostedRuntimeDeferredUsageCaptures =
  new Set<HostedWorkspaceRunnerDeferredUsageCapture>();

type HostedRuntimeDirtyWaitResult =
  | { kind: "external_wake"; notification: RuntimeWakeNotification }
  | { kind: "idle_checkpoint"; trigger: "idle_window" | "shutdown_signal" }
  | { kind: "recheck" };

type HostedRuntimeIdleCheckpointTrigger =
  | "idle_window"
  | "runtime_wake"
  | "shutdown_signal";

type HostedRuntimeMailboxPostCheckpointEffectWaitResult =
  | { kind: "external_wake"; notification: RuntimeWakeNotification }
  | { kind: "finished" };

interface HostedRuntimePendingWake {
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  autonomous?: true;
  autonomousWakeFloorApplied?: true;
}

function pendingWakeAsCandidate(wake: HostedRuntimePendingWake): HostedRuntimeWakeCandidate {
  return {
    at: wake.nextWakeAt,
    reason: wake.nextWakeReason,
    autonomous: wake.autonomous,
    autonomousWakeFloorApplied: wake.autonomousWakeFloorApplied,
  };
}

function selectedCandidateAsPendingWake(candidate: HostedRuntimeWakeCandidate): HostedRuntimePendingWake {
  return {
    nextWakeAt: candidate.at,
    nextWakeReason: candidate.reason,
    autonomous: candidate.autonomous,
    autonomousWakeFloorApplied: candidate.autonomousWakeFloorApplied,
  };
}

interface HostedRuntimeHeldDurableWake {
  durableWake: HostedRuntimePendingWake;
}

interface HostedRuntimePendingWakeResolution {
  pendingWake: HostedRuntimePendingWake;
  preservedDueAssistantWakeOnNoProgress: boolean;
}

function copyHostedRuntimePendingWake(
  wake: HostedRuntimePendingWake,
): HostedRuntimePendingWake {
  return {
    nextWakeAt: wake.nextWakeAt,
    nextWakeReason: wake.nextWakeReason,
    ...(wake.autonomous ? { autonomous: true } : {}),
    ...(wake.autonomousWakeFloorApplied
      ? { autonomousWakeFloorApplied: true }
      : {}),
  };
}

function hostedRuntimePendingWakeMatches(
  left: HostedRuntimePendingWake,
  right: HostedRuntimePendingWake,
): boolean {
  return left.nextWakeAt === right.nextWakeAt
    && left.nextWakeReason === right.nextWakeReason;
}

function consumePendingHostedRuntimeWake(
  runtimeWakeSignal: RuntimeWakeSignal | null,
  shutdownSignal: AbortSignal | null,
): HostedRuntimeWakeLatencySeed | null {
  return createHostedRuntimeWakeLatencySeed(
    consumePendingRuntimeWakeUnlessShuttingDown({
      runtimeWakeSignal,
      shutdownSignal,
    }),
  );
}

function trackHostedRuntimeDeferredUsageCapture(
  capture: HostedWorkspaceRunnerDeferredUsageCapture,
): void {
  activeHostedRuntimeDeferredUsageCaptures.add(capture);
  void capture.completion.finally(() => {
    activeHostedRuntimeDeferredUsageCaptures.delete(capture);
  });
}

export async function drainHostedRuntimeDeferredUsageCompletionsBestEffort(input: {
  closeActiveCaptures?: boolean | null;
  timeoutMs?: number | null;
} = {}): Promise<void> {
  const pendingCompletions = [...activeHostedRuntimeDeferredUsageCaptures]
    .map((capture) => {
      if (input.closeActiveCaptures !== true) {
        return capture.completion;
      }

      try {
        return capture.drainForProcessFatal();
      } catch {
        // Best-effort fatal drain: keep awaiting the registered completion.
        return capture.completion;
      }
    });
  if (pendingCompletions.length === 0) {
    return;
  }

  const finished = Promise.allSettled(pendingCompletions);
  const timeoutMs = input.timeoutMs ?? null;
  if (timeoutMs === null) {
    await finished;
    return;
  }

  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      finished,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

type HostedWorkspaceInvocationRedactedStatus =
  NonNullable<HostedWorkspaceInvocationResult["redactedStatus"]>;

function resolveHostedWorkspaceRunnerCommittedWorkspace(input: {
  result: HostedWorkspaceRunnerResult;
  workspace: HostedWorkspaceState | null;
}): HostedWorkspaceState | null {
  return input.result.latestWorkspace
    ?? input.result.initialMailboxImport.checkpoint?.workspace
    ?? input.workspace;
}

function buildHostedWorkspaceRunnerRedactedStatus(
  result: HostedWorkspaceRunnerResult,
): HostedWorkspaceInvocationRedactedStatus {
  const mailboxRedactedStatus = buildHostedMailboxImportRedactedStatus(
    result.latestMailboxImport.importResult,
  );

  return {
    ...mailboxRedactedStatus,
    ...(result.assistantPhaseResult?.progressed === true
      ? result.assistantPhaseResult.redactedStatus ?? {}
      : {}),
    ...(result.runtimeRedactedStatus ?? {}),
    hostedMailboxConversationImportedSeq:
      mailboxRedactedStatus["hostedMailboxConversationImportedSeq"],
    hostedMailboxSystemImportedSeq:
      mailboxRedactedStatus["hostedMailboxSystemImportedSeq"],
  };
}

function mergeHostedWorkspaceInvocationRedactedStatus(
  previous: HostedWorkspaceInvocationRedactedStatus,
  next: HostedWorkspaceInvocationRedactedStatus,
): HostedWorkspaceInvocationRedactedStatus {
  const merged = {
    ...previous,
    ...next,
  };
  const counterKeys = [
    "hostedSystemMailboxPrepared",
    "hostedSystemMailboxRecordFailed",
    "hostedSystemMailboxRecorded",
    "hostedSystemMailboxRetryableFailed",
  ];
  for (const key of counterKeys) {
    const total =
      readHostedWorkspaceInvocationRedactedNumber(previous, key)
      + readHostedWorkspaceInvocationRedactedNumber(next, key);
    if (total > 0) {
      merged[key] = total;
    }
  }
  if (
    previous.hostedAssistantProgressed === true
    || next.hostedAssistantProgressed === true
  ) {
    merged.hostedAssistantProgressed = true;
  }
  return merged;
}

function overlayHostedRuntimePendingRedactedStatus(input: {
  committedStatus: HostedRuntimeRedactedJson | null;
  pendingStatus: HostedWorkspaceInvocationRedactedStatus;
}): HostedRuntimeRedactedJson {
  return {
    ...(input.committedStatus ?? {}),
    ...input.pendingStatus,
  };
}

function readHostedWorkspaceInvocationRedactedNumber(
  value: HostedWorkspaceInvocationRedactedStatus,
  key: string,
): number {
  const field = value[key];
  return typeof field === "number" ? field : 0;
}

function shouldReplaceHostedWorkspaceInvocationWake(
  result: HostedWorkspaceRunnerResult,
): boolean {
  return Boolean(
    result.assistantPhaseResult
      && (result.assistantPhaseResult.progressed === true
        || result.assistantPhaseResult.runtimeProjectionCheckpointRequested === true)
      && Object.hasOwn(result.assistantPhaseResult, "nextWakeAt"),
  );
}

/**
 * Member work the latest foreground passes left, for the planning wait. A pass
 * that ran no assistant phase settles nothing, so earlier work carries through
 * it. A checkpoint publishes what was answered, so only work still owed
 * (a scheduled answer, a failed reply or a retryable blocked message) stays.
 */
function createHostedPlanningWaitMemberWork() {
  let pending = false;
  let owed = false;
  return {
    absorb(passResult: HostedWorkspaceRunnerResult) {
      const carried = passResult.assistantPhaseResult === null;
      owed = hostedPassOwesMemberWork(passResult) || (carried && owed);
      pending = owed || hostedPassHasMemberAwaitedWork(passResult) || (carried && pending);
    },
    checkpointed() { pending = owed; },
    pending: () => pending,
  };
}

function hostedPassOwesMemberWork(passResult: HostedWorkspaceRunnerResult): boolean {
  return passResult.assistantPhaseResult?.invocationLocalAssistantWakeAt != null
    || (passResult.assistantPhaseResult?.foregroundReplyFailed ?? 0) > 0
    || passResult.latestMailboxImport.importResult.blocked.some((item) => item.retryable && item.lane === "conversation");
}

function hostedPassHasMemberAwaitedWork(passResult: HostedWorkspaceRunnerResult): boolean {
  return passResult.assistantPhaseResult?.invocationLocalAssistantWakeAt != null
    || passResult.assistantPhaseResult?.foregroundReplyFailed !== undefined
    || (passResult.latestMailboxImport.importResult.assistantInputIds?.length ?? 0) > 0
    || (passResult.latestMailboxImport.importResult.conversationImportedCount ?? 0) > 0;
}

function hostedPassServicedDueWake(input: {
  passResult: HostedWorkspaceRunnerResult;
}): boolean {
  return input.passResult.assistantPhaseResult?.progressed === true
    && (input.passResult.assistantPhaseResult.foregroundReplyFailed ?? 0) === 0
    && !hostedPassHasMemberAwaitedWork(input.passResult);
}

function observeServicedDueWake(input: {
  key: string | null;
  passResult: HostedWorkspaceRunnerResult;
  passWake: HostedRuntimePendingWake;
  passWorkspace: HostedWorkspaceState | null;
  servicedDueWakeKeys: Set<string>;
  unservicedRecheckWakeKeys: Set<string>;
}): void {
  if (input.key === null) return;
  input.unservicedRecheckWakeKeys.delete(input.key);
  if (hostedPassServicedDueWake(input)) input.servicedDueWakeKeys.add(input.key);
}

function tagServicedDueWake(
  wake: HostedRuntimePendingWake,
  servicedDueWakeKeys: ReadonlySet<string>,
): void {
  const key = buildHostedRuntimeWakeKey(wake);
  if (wake.nextWakeReason === HOSTED_ASSISTANT_WAKE_REASON
    && key !== null && servicedDueWakeKeys.has(key)) wake.autonomous = true;
}

function resolvePendingWakeAfterForegroundPass(input: {
  assistantProjectedWakeKey: string | null;
  checkpointPendingBeforePass: boolean;
  nowMs: number;
  passWake: HostedRuntimePendingWake;
  presentedProjectedWakeKey: string | null;
  previousPendingWake: HostedRuntimePendingWake;
  previousPendingWakeIsForeground: boolean;
  preserveDueWakeOnNoProgress: boolean;
  replaceWake: boolean;
}): HostedRuntimePendingWakeResolution {
  // A due wake observed by the current pass supersedes a carried due token:
  // the carry is only the restored projection echo, while a due pass wake is
  // durably owned (canonical automation commits checkpoint assistant-now
  // before the tool returns). Without this, a stale already-due carry wins
  // the preserve branch and the checkpoint silently disarms fresh due work.
  const carriedWakeIsDue =
    hostedRuntimeWakeIsDue(input.previousPendingWake.nextWakeAt, input.nowMs);
  const presentedAssistantYieldedToDueMailbox =
    input.presentedProjectedWakeKey !== null
    && hostedRuntimeWakeReasonIsAssistant(input.previousPendingWake.nextWakeReason)
    && input.assistantProjectedWakeKey === null
    && input.passWake.nextWakeReason === "mailbox"
    && hostedRuntimeWakeIsDue(input.passWake.nextWakeAt, input.nowMs);
  const freshDueMailboxOwnerSupersedesCarriedBackground =
    carriedWakeIsDue
    && !input.previousPendingWakeIsForeground
    && input.passWake.nextWakeReason === "mailbox"
    && hostedRuntimeWakeIsDue(input.passWake.nextWakeAt, input.nowMs);
  const freshDueSupersedesCarriedDue =
    freshDueMailboxOwnerSupersedesCarriedBackground
    || (
      carriedWakeIsDue
      && !hostedRuntimeWakeReasonIsAssistant(input.previousPendingWake.nextWakeReason)
      && hostedRuntimeWakeIsDue(input.passWake.nextWakeAt, input.nowMs)
    );
  const preservePendingWakeThroughPreCheckpointPass =
    input.checkpointPendingBeforePass
    && input.presentedProjectedWakeKey === null
    && input.previousPendingWake.nextWakeAt !== null
    && (
      !hostedRuntimeWakeReasonIsAssistant(input.previousPendingWake.nextWakeReason)
      || hostedRuntimeWakeIsDue(input.previousPendingWake.nextWakeAt, input.nowMs)
    )
    && !freshDueSupersedesCarriedDue;
  if (preservePendingWakeThroughPreCheckpointPass) {
    return {
      pendingWake: copyHostedRuntimePendingWake(input.previousPendingWake),
      preservedDueAssistantWakeOnNoProgress: false,
    };
  }

  const previousWakeAt =
    input.checkpointPendingBeforePass
      && input.presentedProjectedWakeKey === null
      && !freshDueSupersedesCarriedDue
    ? input.previousPendingWake.nextWakeAt
    : normalizeHostedFutureWakeAt(input.previousPendingWake.nextWakeAt, input.nowMs);
  const previousWake = {
    nextWakeAt: previousWakeAt,
    nextWakeReason: previousWakeAt ? input.previousPendingWake.nextWakeReason : null,
    autonomous: input.previousPendingWake.autonomous,
  };

  if (input.replaceWake) {
    return {
      pendingWake: copyHostedRuntimePendingWake(input.passWake),
      preservedDueAssistantWakeOnNoProgress: false,
    };
  }

  if (
    input.preserveDueWakeOnNoProgress
    && !presentedAssistantYieldedToDueMailbox
    && input.presentedProjectedWakeKey !== null
    && input.assistantProjectedWakeKey === null
    && hostedRuntimeWakeIsDue(input.previousPendingWake.nextWakeAt, input.nowMs)
  ) {
    return {
      pendingWake: copyHostedRuntimePendingWake(input.previousPendingWake),
      preservedDueAssistantWakeOnNoProgress:
        hostedRuntimeWakeReasonIsAssistant(input.previousPendingWake.nextWakeReason),
    };
  }

  if (
    input.preserveDueWakeOnNoProgress
    && input.passWake.nextWakeAt === null
    && hostedRuntimeWakeReasonIsAssistant(input.previousPendingWake.nextWakeReason)
    && hostedRuntimeWakeIsDue(input.previousPendingWake.nextWakeAt, input.nowMs)
  ) {
    return {
      pendingWake: copyHostedRuntimePendingWake(input.previousPendingWake),
      preservedDueAssistantWakeOnNoProgress: true,
    };
  }

  return {
    pendingWake: selectEarliestHostedRuntimeWake([
      {
        at: previousWake.nextWakeAt,
        reason: previousWake.nextWakeReason,
        autonomous: previousWake.autonomous,
      },
      {
        at: input.passWake.nextWakeAt,
        reason: input.passWake.nextWakeReason,
        autonomous: input.passWake.autonomous,
      },
    ]),
    preservedDueAssistantWakeOnNoProgress: false,
  };
}

function mergeHostedWorkspaceInvocationStatus(
  previous: HostedWorkspaceInvocationResult["status"],
  next: HostedWorkspaceInvocationResult["status"],
): HostedWorkspaceInvocationResult["status"] {
  return readHostedWorkspaceInvocationStatusPriority(next)
      > readHostedWorkspaceInvocationStatusPriority(previous)
    ? next
    : previous;
}

function readHostedWorkspaceInvocationStatusPriority(
  status: HostedWorkspaceInvocationResult["status"],
): number {
  switch (status) {
    case "budget_exhausted":
      return 2;
    case "scheduled":
      return 1;
    case "idle":
      return 0;
  }

  return 0;
}

function buildHostedRuntimeWakeKey(input: {
  nextWakeAt: string | null;
  nextWakeReason: string | null;
}): string | null {
  if (input.nextWakeAt === null) {
    return null;
  }

  return JSON.stringify([
    input.nextWakeAt,
    normalizeHostedRuntimeWakeReason(input.nextWakeReason),
  ]);
}

function requestedWakeIsAutonomous(input: {
  explicitlyAutonomous: boolean;
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  servicedDueWakeKeys: ReadonlySet<string>;
}): boolean {
  const key = buildHostedRuntimeWakeKey(input);
  return input.explicitlyAutonomous
    || (input.nextWakeReason === HOSTED_ASSISTANT_WAKE_REASON
      && key !== null && input.servicedDueWakeKeys.has(key));
}

function normalizeHostedRuntimeWakeReason(nextWakeReason: string | null): string {
  return nextWakeReason ?? HOSTED_ASSISTANT_WAKE_REASON;
}

function hostedRuntimeWakeReasonIsAssistant(nextWakeReason: string | null): boolean {
  return hostedRuntimeWakeReasonUsesAssistantPhase(nextWakeReason);
}

function hostedRuntimeForegroundIdleWakeRequestsOwnerHandoff(input: {
  assistantProgressed: boolean;
  nextWakeReason: string | null;
  runtimeProjectionCheckpointRequested: boolean;
}): boolean {
  return input.nextWakeReason === "mailbox"
    || (
      input.runtimeProjectionCheckpointRequested
      && !input.assistantProgressed
      && !hostedRuntimeWakeReasonIsAssistant(input.nextWakeReason)
    );
}

function hostedRuntimeDefaultProcessingWakeIsDue(input: {
  nextDefaultProcessingWakeAt: string | null;
  nextDefaultProcessingWakeReason: string | null;
}): boolean {
  return hostedRuntimeWakeReasonIsAssistant(
    input.nextDefaultProcessingWakeReason,
  ) && hostedRuntimeWakeIsDue(input.nextDefaultProcessingWakeAt);
}

function buildHostedRuntimeIdleCheckpointPhaseLogDetails(input: {
  idleCheckpointStartByMs: number;
  idleCheckpointTrigger: HostedRuntimeIdleCheckpointTrigger;
  pendingWake: HostedRuntimePendingWake;
  runtimeWakePendingAtCheckpoint: boolean;
  shutdownSignal: AbortSignal | null;
}): HostedExecutionStructuredLogDetails & {
  idleCheckpointTrigger: HostedRuntimeIdleCheckpointTrigger;
} {
  return {
    idleCheckpointStartByMs: input.idleCheckpointStartByMs,
    idleCheckpointTrigger: input.idleCheckpointTrigger,
    nextWakeAtPresent: input.pendingWake.nextWakeAt !== null,
    nextWakeReasonPresent: input.pendingWake.nextWakeReason !== null,
    runtimeWakePendingAtCheckpoint: input.runtimeWakePendingAtCheckpoint,
    shutdownSignalAbortedAtCheckpoint: input.shutdownSignal?.aborted === true,
  };
}

function resolveHostedRuntimeIdleCheckpointTrigger(input: {
  dirtyWaitResult: HostedRuntimeDirtyWaitResult;
}): HostedRuntimeIdleCheckpointTrigger {
  if (
    input.dirtyWaitResult.kind === "idle_checkpoint"
    && input.dirtyWaitResult.trigger === "shutdown_signal"
  ) {
    return "shutdown_signal";
  }

  if (input.dirtyWaitResult.kind === "external_wake") {
    return "runtime_wake";
  }

  return "idle_window";
}

interface HostedRuntimeCheckpointWakeInterruption {
  dispose(): Promise<void>;
  readonly signal: AbortSignal | null;
  takeNotification(): RuntimeWakeNotification | null;
}

function createHostedRuntimeCheckpointWakeInterruption(input: {
  enabled: boolean;
  runtimeWakeSignal: RuntimeWakeSignal | null;
  shouldInterrupt?(notification: RuntimeWakeNotification): boolean | Promise<boolean>;
}): HostedRuntimeCheckpointWakeInterruption {
  if (!input.enabled || !input.runtimeWakeSignal) {
    return {
      dispose: async () => undefined,
      signal: null,
      takeNotification: () => null,
    };
  }

  const checkpointAbortController = new AbortController();
  const waitAbortController = new AbortController();
  let notification: RuntimeWakeNotification | null = null;
  const runtimeWakeSignal = input.runtimeWakeSignal;
  const waitCompletion = (async () => {
    try {
      while (!waitAbortController.signal.aborted) {
        const nextNotification = await runtimeWakeSignal.wait(waitAbortController.signal);
        if (input.shouldInterrupt && !await input.shouldInterrupt(nextNotification)) continue;
        // A consumed wake still belongs to the caller if disposal has begun.
        // Preserve it for takeNotification() and the foreground handoff.
        notification = nextNotification;
        checkpointAbortController.abort(
          new HostedRuntimeCheckpointInterruptedByWakeError({
            notification: nextNotification,
          }),
        );
        return;
      }
    } catch (error) {
      if (!waitAbortController.signal.aborted) {
        checkpointAbortController.abort(error);
      }
    }
  })();

  return {
    async dispose() {
      if (!waitAbortController.signal.aborted) {
        waitAbortController.abort(
          new DOMException("Hosted runtime checkpoint wake wait finished.", "AbortError"),
        );
      }
      await waitCompletion;
    },
    signal: checkpointAbortController.signal,
    takeNotification() {
      const current = notification;
      notification = null;
      return current;
    },
  };
}

function resolveClinicalApplyDrainSignal(
  clinicalDeadline: number | null,
  backgroundReadDeadline: number | null,
  drained: AbortSignal,
): AbortSignal | null {
  return clinicalDeadline !== null && clinicalDeadline === backgroundReadDeadline ? drained : null;
}

function resolveHostedClinicalCheckpointDeadlineAndDrainSignal(input: {
  clinicalApplies: { drained: AbortSignal; pending: boolean };
  clinicalSync: { deadlineMs: number | null; drained: AbortSignal; pending: boolean };
  enrichmentDeadline: number | null;
}): {
  clinicalDeadline: number | null;
  clinicalDrained: AbortSignal;
} {
  const syncDeadline = input.clinicalSync.pending ? input.clinicalSync.deadlineMs : null;
  const clinicalDeadline = Math.max(input.enrichmentDeadline ?? 0, syncDeadline ?? 0) || null;
  if (input.clinicalSync.pending && input.enrichmentDeadline !== null) {
    return {
      clinicalDeadline,
      clinicalDrained: AbortSignal.any([input.clinicalApplies.drained, input.clinicalSync.drained]),
    };
  }
  return {
    clinicalDeadline,
    clinicalDrained: input.clinicalSync.pending
      ? input.clinicalSync.drained
      : input.clinicalApplies.drained,
  };
}

function selectClinicalPostCheckpointContinuation(input: {
  clinicalEnrichmentWorkObserved: boolean;
  clinicalSyncContinuationsWithoutProgress: number;
  clinicalSyncWorkObserved: boolean;
  controller: HostedClinicalEnrichmentController | null;
  mailboxState: HostedSystemMailboxState;
  nowMs: number;
}): {
  canContinueEnrichment: boolean;
  canContinueSync: boolean;
  clinicalWakeDue: boolean;
} | null {
  const clinicalWakeDue = hasDueHostedClinicalEnrichmentWake(input.mailboxState, input.nowMs);
  const canContinueEnrichment = Boolean(
    input.controller
    && input.clinicalEnrichmentWorkObserved
    && input.controller.canContinueAfterCheckpoint(clinicalWakeDue),
  );
  const canContinueSync =
    input.clinicalSyncWorkObserved
    && hasDueHostedClinicalSyncWake(input.mailboxState, input.nowMs)
    && input.clinicalSyncContinuationsWithoutProgress < 2;
  if (!canContinueEnrichment && !canContinueSync) {
    return null;
  }
  return {
    canContinueEnrichment,
    canContinueSync,
    clinicalWakeDue,
  };
}

function filterNonContinuedClinicalSystemMailboxItems(
  pending: HostedSystemMailboxState["pending"],
  canContinueSync: boolean,
): HostedSystemMailboxState["pending"] {
  return pending.filter((item) =>
    !isHostedClinicalEnrichmentWakeItem(item)
    && !(canContinueSync && isHostedClinicalSyncWakeItem(item)),
  );
}

function shouldRecomputeCarriedDueAssistantWake(input: {
  checkpointNowMs: number;
  clinicalEnrichmentWorkObserved: boolean;
  committedWorkspace: HostedWorkspaceState | null;
  durableCheckpointFollowUpPending: boolean;
  idleCheckpointWake: ReturnType<typeof selectHostedIdleCheckpointWake>;
  invocationLocalProjectedAssistantWakeKey: string | null;
  latestSystemWorkWake: HostedRuntimePendingWake | null;
  passProducedWakeSinceCheckpoint: boolean;
}): boolean {
  if (input.passProducedWakeSinceCheckpoint || input.invocationLocalProjectedAssistantWakeKey !== null) {
    return false;
  }
  if (
    input.latestSystemWorkWake === null
    && !input.clinicalEnrichmentWorkObserved
    && !input.durableCheckpointFollowUpPending
  ) {
    return false;
  }
  if (
    input.idleCheckpointWake.nextWakeReason !== HOSTED_ASSISTANT_WAKE_REASON
    || !hostedRuntimeWakeIsDue(input.idleCheckpointWake.nextWakeAt, input.checkpointNowMs)
  ) {
    return false;
  }
  const committedWakeKey = buildHostedRuntimeWakeKey({
    nextWakeAt: input.committedWorkspace?.nextWakeAt ?? null,
    nextWakeReason: input.committedWorkspace?.nextWakeReason ?? null,
  });
  return buildHostedRuntimeWakeKey(input.idleCheckpointWake) === committedWakeKey;
}

function clearCarriedAssistantWakeIfRecomputed(
  idleCheckpointWake: ReturnType<typeof selectHostedIdleCheckpointWake>,
  recompute: boolean,
): ReturnType<typeof selectHostedIdleCheckpointWake> {
  return recompute
    ? { ...idleCheckpointWake, nextWakeAt: null, nextWakeReason: null }
    : idleCheckpointWake;
}

function selectHostedDirtyCheckpointWake(input: {
  defaultProcessingWake: HostedRuntimePendingWake;
  quiescentWake: HostedRuntimePendingWake;
  recomputeCarriedDueAssistantWake: boolean;
}): HostedRuntimePendingWake {
  if (!input.recomputeCarriedDueAssistantWake) {
    return selectCheckpointWakeAfterAutonomousFloor(
      input.quiescentWake,
      input.defaultProcessingWake,
    );
  }
  return {
    nextWakeAt: input.defaultProcessingWake.nextWakeAt,
    nextWakeReason: input.defaultProcessingWake.nextWakeReason,
    ...(input.defaultProcessingWake.autonomous ? { autonomous: true as const } : {}),
    ...(input.defaultProcessingWake.autonomousWakeFloorApplied
      ? { autonomousWakeFloorApplied: true as const }
      : {}),
  };
}

interface HostedRuntimeDirtyWindowInput {
  clinicalApplyDrained?: AbortSignal | null;
  idleCheckpointStartByMs: number;
  projectedWakeAtMs: number | null;
  runtimeAbortSignal: AbortSignal;
  runtimeWakeSignal: RuntimeWakeSignal | null;
  shutdownSignal: AbortSignal | null;
}

function readImmediateHostedRuntimeDirtyWaitResult(
  input: HostedRuntimeDirtyWindowInput,
  nowMs: number,
): HostedRuntimeDirtyWaitResult | null {
  if (input.shutdownSignal?.aborted === true) {
    return { kind: "idle_checkpoint", trigger: "shutdown_signal" };
  }
  if (input.clinicalApplyDrained?.aborted) return { kind: "recheck" };
  if (input.idleCheckpointStartByMs <= nowMs) {
    return { kind: "idle_checkpoint", trigger: "idle_window" };
  }
  if (
    input.projectedWakeAtMs !== null
    && input.projectedWakeAtMs <= nowMs
  ) {
    return { kind: "recheck" };
  }
  return null;
}

async function waitForHostedRuntimeDirtyWindow(
  input: HostedRuntimeDirtyWindowInput,
): Promise<HostedRuntimeDirtyWaitResult> {
  const nowMs = Date.now();
  const immediateResult = readImmediateHostedRuntimeDirtyWaitResult(input, nowMs);
  if (immediateResult) return immediateResult;

  const waitUntilMs = input.projectedWakeAtMs === null
    ? input.idleCheckpointStartByMs
    : Math.min(input.idleCheckpointStartByMs, input.projectedWakeAtMs);
  const timeoutDelayMs = Math.min(
    Math.max(0, waitUntilMs - nowMs),
    HOSTED_RUNTIME_MAX_TIMER_DELAY_MS,
  );
  if (timeoutDelayMs <= 0) {
    return { kind: "idle_checkpoint", trigger: "idle_window" };
  }

  return await new Promise<HostedRuntimeDirtyWaitResult>((resolve, reject) => {
    if (input.runtimeAbortSignal.aborted) {
      reject(readHostedRuntimeAbortReason(input.runtimeAbortSignal));
      return;
    }

    let settled = false;
    const wakeAbortController = new AbortController();
    const timer = setTimeout(() => {
      const projectedWakeIsFirst =
        input.projectedWakeAtMs !== null
        && input.projectedWakeAtMs < input.idleCheckpointStartByMs;
      settle(() => resolve(
        projectedWakeIsFirst
          ? { kind: "recheck" }
          : { kind: "idle_checkpoint", trigger: "idle_window" },
      ));
    }, timeoutDelayMs);
    const abort = () => {
      settle(() => reject(readHostedRuntimeAbortReason(input.runtimeAbortSignal)));
    };
    const shutdown = () => {
      settle(() => resolve({ kind: "idle_checkpoint", trigger: "shutdown_signal" }));
    };
    const clinicalApplyDrained = () => {
      // Cancel the outstanding wait. If it already consumed a wake, deliver that notification intact.
      if (input.runtimeWakeSignal) wakeAbortController.abort();
      else settle(() => resolve({ kind: "recheck" }));
    };
    const cleanup = () => {
      clearTimeout(timer);
      input.clinicalApplyDrained?.removeEventListener("abort", clinicalApplyDrained);
      input.runtimeAbortSignal.removeEventListener("abort", abort);
      input.shutdownSignal?.removeEventListener("abort", shutdown);
      if (!wakeAbortController.signal.aborted) {
        wakeAbortController.abort(
          new DOMException("Hosted runtime idle checkpoint wait finished.", "AbortError"),
        );
      }
    };
    const settle = (finish: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      finish();
    };

    input.runtimeAbortSignal.addEventListener("abort", abort, { once: true });
    input.shutdownSignal?.addEventListener("abort", shutdown, { once: true });
    input.clinicalApplyDrained?.addEventListener("abort", clinicalApplyDrained, { once: true });
    input.runtimeWakeSignal?.wait(wakeAbortController.signal).then(
      (notification) => settle(() => resolve(notification.internal
        ? { kind: "recheck" }
        : { kind: "external_wake", notification })),
      (error) => {
        if (wakeAbortController.signal.aborted) {
          settle(() => resolve({ kind: "recheck" }));
          return;
        }
        settle(() => reject(error));
      },
    );
  });
}

function resolveHostedProjectedRuntimeWakeDelayMs(
  nextWakeAt: string | null,
  nowMs: number,
): number | null {
  if (nextWakeAt === null) {
    return null;
  }

  const wakeMs = Date.parse(nextWakeAt);
  if (!Number.isFinite(wakeMs)) {
    return null;
  }

  return Math.max(0, wakeMs - nowMs);
}

function hostedRuntimeWakeIsDue(
  nextWakeAt: string | null,
  nowMs = Date.now(),
): boolean {
  return resolveHostedProjectedRuntimeWakeDelayMs(nextWakeAt, nowMs) === 0;
}

function resolveHostedSystemMailboxCheckpointProgressGeneration(input: {
  currentGeneration: string | null | undefined;
  progressed: boolean;
}): string {
  const currentGeneration = input.currentGeneration === null
    || input.currentGeneration === undefined
    ? 0n
    : BigInt(input.currentGeneration);
  return (input.progressed ? currentGeneration + 1n : currentGeneration).toString();
}

async function checkpointHostedRuntimeDirtyWorkspace(input: {
  assistantExecutionBlocked?: boolean;
  assertRuntimeNotAborted: () => void;
  checkpointRequestBuilder: ReturnType<typeof createHostedWorkspaceSnapshotCheckpointRequestBuilder>;
  handledConversationMailboxSelection?: HostedConversationMailboxHandledItemSelection;
  checkpointSignal?: AbortSignal | null;
  expectedUserId: string;
  idleCheckpointTrigger?: HostedRuntimeIdleCheckpointTrigger;
  inboxMediaRetentionWakeAt: string | null;
  issueExportPort?: HostedRuntimePlatform["issueExportPort"] | null;
  nextDefaultProcessingWakeAt?: string | null;
  nextDefaultProcessingWakeReason?: string | null;
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  onCanonicalWriteReceiptLogCleared?: (() => void) | null;
  runtimeWakePendingAtCheckpoint?: boolean;
  runtimeAbortSignal: AbortSignal;
  onCheckpointValidated?: (checkpoint: HostedWorkspaceCheckpointResponse) => Promise<void> | void;
  redactedStatus: HostedWorkspaceInvocationResult["redactedStatus"] | null;
  vaultRoot: string;
  workspacePort: HostedRuntimePlatform["workspacePort"];
  systemMailboxProgressGeneration?: string;
}): Promise<HostedWorkspaceCheckpointResponse> {
  if (!input.workspacePort) {
    throw new TypeError("Hosted runtime dirty workspace checkpoint requires workspace port support.");
  }

  input.assertRuntimeNotAborted();
  const handledConversationMailboxSelection = input.handledConversationMailboxSelection ??
    await compactHostedConversationMailboxHandledItemSelection({
      consumedThroughSeq: readHostedConversationConsumedSeqFromStatus(
        input.redactedStatus,
      ),
      signal: input.checkpointSignal ?? input.runtimeAbortSignal,
      vaultRoot: input.vaultRoot,
    });
  input.assertRuntimeNotAborted();
  const redactedStatus = await withHostedMailboxProgressStatus({
    assistantExecutionBlocked: input.assistantExecutionBlocked,
    workspaceVersion: (BigInt(input.checkpointRequestBuilder.latestWorkspace()?.version ?? "0") + 1n).toString(),
    redactedStatus: omitHostedCanonicalWriteReceiptLogStatusFields(input.redactedStatus),
    vaultRoot: input.vaultRoot,
  });
  const checkpointInput = {
    handledConversationFrontierSelected:
      handledConversationMailboxSelection.frontierSelected,
    handledConversationMailboxItemIds:
      handledConversationMailboxSelection.itemIds,
    ...(input.idleCheckpointTrigger
      ? { idleCheckpointTrigger: input.idleCheckpointTrigger }
      : {}),
    inboxMediaRetentionWakeAt: input.inboxMediaRetentionWakeAt,
    ...(input.systemMailboxProgressGeneration === undefined
      ? {}
      : {
          nextDefaultProcessingWakeAt:
            input.nextDefaultProcessingWakeAt ?? null,
          nextDefaultProcessingWakeReason:
            input.nextDefaultProcessingWakeReason ?? null,
          systemMailboxProgressGeneration:
            input.systemMailboxProgressGeneration,
        }),
    nextWakeAt: input.nextWakeAt,
    nextWakeReason: input.nextWakeReason,
    reason: "idle_shutdown" as const,
    redactedStatus,
    ...(input.runtimeWakePendingAtCheckpoint === undefined
      ? {}
      : { runtimeWakePendingAtCheckpoint: input.runtimeWakePendingAtCheckpoint }),
  };
  input.assertRuntimeNotAborted();
  const checkpoint = input.checkpointRequestBuilder.checkpoint
    ? await raceHostedRuntimeCancellation(
      Promise.resolve(input.checkpointRequestBuilder.checkpoint(
        checkpointInput,
        input.workspacePort,
        { signal: input.checkpointSignal ?? null },
      )),
      input.runtimeAbortSignal,
    )
    : await raceHostedRuntimeCancellation(
      Promise.resolve(input.checkpointRequestBuilder.createRequest(
        checkpointInput,
        { signal: input.checkpointSignal ?? null },
      ))
        .then((checkpointRequest) => input.workspacePort!.checkpoint(checkpointRequest)),
      input.runtimeAbortSignal,
    );
  input.assertRuntimeNotAborted();
  assertHostedWorkspaceCheckpointAccepted(checkpoint, input.expectedUserId);
  await input.onCheckpointValidated?.(checkpoint);
  if (
    readHostedCanonicalWriteReceiptLogStatusFingerprint(
      checkpoint.workspace.redactedStatus,
    ) === null
  ) {
    input.onCanonicalWriteReceiptLogCleared?.();
  }
  await flushAndExportHostedRuntimeIssuesAfterCheckpointBestEffort({
    issueExportPort: input.issueExportPort ?? null,
    runtimeAbortSignal: input.runtimeAbortSignal,
    vaultRoot: input.vaultRoot,
  });
  return checkpoint;
}

function readHostedConversationConsumedSeqFromStatus(
  status: HostedWorkspaceInvocationResult["redactedStatus"] | null,
): string | null {
  const value = status?.["hostedMailboxConversationConsumedSeq"];
  return typeof value === "string" && /^(?:0|[1-9][0-9]*)$/u.test(value)
    ? value
    : null;
}

async function hasRestoredSystemMailboxProgressAheadOfWorkspace(input: {
  assistantExecutionBlocked: boolean;
  workspaceVersion: string;
  importedSeq: string;
  redactedStatus: HostedRuntimeRedactedJson | null;
  vaultRoot: string;
}): Promise<boolean> {
  const canonicalImportedSeq = parseHostedMailboxSeqOrNull(
    input.redactedStatus?.hostedMailboxSystemImportedSeq,
  );
  const canonicalHandledThroughSeq = parseHostedMailboxSeqOrNull(
    input.redactedStatus?.hostedMailboxSystemHandledThroughSeq,
  );
  if (canonicalImportedSeq === null || canonicalHandledThroughSeq === null) {
    return false;
  }

  const localImportedSeq = BigInt(input.importedSeq);
  const localProgress = await readHostedSystemMailboxProgress({
    assistantExecutionBlocked: input.assistantExecutionBlocked,
    importedSeq: input.importedSeq,
    vaultRoot: input.vaultRoot,
  });
  const localHandledThroughSeq = BigInt(localProgress.handledThroughSeq);
  const canonicalContinuationSeqs =
    input.redactedStatus?.hostedMailboxSystemDeviceSyncContinuationSeqs;
  return localImportedSeq >= canonicalImportedSeq
    && localHandledThroughSeq >= canonicalHandledThroughSeq
    && (
      // An otherwise idle blocked pass must publish this once, even when its
      // counters already match. Due work uses its normal completion checkpoint.
      (input.assistantExecutionBlocked
        && !hostedRuntimeWakeIsDue(localProgress.modelFreeWakeAt)
        && input.redactedStatus?.hostedMailboxSystemModelFreeWakeVersion !== input.workspaceVersion)
      || localImportedSeq > canonicalImportedSeq
      || localHandledThroughSeq > canonicalHandledThroughSeq
      || localProgress.deviceSyncContinuationSeqs.some((seq) =>
        !Array.isArray(canonicalContinuationSeqs)
        || !canonicalContinuationSeqs.some((owner) => owner === seq)
      )
    );
}

async function withHostedMailboxProgressStatus(input: {
  assistantExecutionBlocked?: boolean;
  workspaceVersion: string;
  mailboxState?: HostedMailboxImportState;
  redactedStatus: HostedWorkspaceInvocationResult["redactedStatus"] | null;
  systemMailboxState?: HostedSystemMailboxState;
  vaultRoot: string;
}): Promise<HostedRuntimeRedactedJson> {
  const mailboxState = input.mailboxState ?? await readHostedMailboxImportState({
    vaultRoot: input.vaultRoot,
  });
  const systemMailboxState = input.systemMailboxState
    ?? await readHostedSystemMailboxState(input.vaultRoot);
  const systemMailboxProgress = await readHostedSystemMailboxProgress({
    assistantExecutionBlocked: input.assistantExecutionBlocked,
    importedSeq: mailboxState.watermarks.system,
    state: systemMailboxState,
    vaultRoot: input.vaultRoot,
  });
  return {
    ...(input.redactedStatus ?? {}),
    ...(mailboxState.watermarks.conversation !== "0"
      || Object.hasOwn(
        input.redactedStatus ?? {},
        "hostedMailboxConversationImportedSeq",
      )
      ? {
          hostedMailboxConversationImportedSeq:
            mailboxState.watermarks.conversation,
        }
      : {}),
    hostedMailboxSystemFirstPendingDiagnostics:
      resolveHostedSystemMailboxFirstPendingDiagnostics({
        continuationSeqs: systemMailboxProgress.deviceSyncContinuationSeqs,
        firstPendingSeq: systemMailboxProgress.firstPendingSeq,
        now: new Date().toISOString(),
        state: systemMailboxState,
      }),
    hostedMailboxSystemFirstPendingClassifierFailures:
      systemMailboxProgress.firstPendingClassifierFailures,
    hostedMailboxSystemImportedSeq: mailboxState.watermarks.system,
    hostedMailboxSystemModelFreeWakeAt: systemMailboxProgress.modelFreeWakeAt,
    // Old runners preserve unknown status keys. Bind this projection to the
    // published version so a later old-runner checkpoint cannot reuse it.
    hostedMailboxSystemModelFreeWakeVersion: input.workspaceVersion,
    hostedMailboxSystemHandledThroughSeq:
      systemMailboxProgress.handledThroughSeq,
    hostedMailboxSystemFirstPendingSeq:
      systemMailboxProgress.firstPendingSeq,
    hostedMailboxSystemDeviceSyncContinuationSeqs:
      systemMailboxProgress.deviceSyncContinuationSeqs,
  };
}

async function flushAndExportHostedRuntimeIssuesAfterCheckpointBestEffort(input: {
  issueExportPort: HostedRuntimePlatform["issueExportPort"] | null;
  runtimeAbortSignal: AbortSignal;
  vaultRoot: string;
}): Promise<void> {
  const work = async () => {
    await flushPendingAssistantRuntimeIssueWrites();
    if (!input.issueExportPort) {
      return;
    }
    await exportHostedPendingAssistantRuntimeIssues({
      issueExportPort: input.issueExportPort,
      vaultRoot: input.vaultRoot,
    });
  };

  await withHostedRuntimeTimeout(
    raceHostedRuntimeCancellation(work(), input.runtimeAbortSignal),
    HOSTED_RUNTIME_ISSUE_POST_CHECKPOINT_EXPORT_TIMEOUT_MS,
    "Timed out exporting hosted assistant runtime issues after idle checkpoint.",
  ).catch((error) => {
    console.warn(
      `Failed to export hosted assistant runtime issues after idle checkpoint: ${summarizeHostedExecutionError(error)}`,
    );
  });
}

async function withHostedRuntimeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeout: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function assertHostedWorkspaceCheckpointAccepted(
  checkpoint: HostedWorkspaceCheckpointResponse,
  expectedUserId: string,
): void {
  if (checkpoint.workspace.userId !== expectedUserId) {
    throw new HostedMailboxImportCheckpointUserMismatchError({
      actualUserId: checkpoint.workspace.userId,
      expectedUserId,
    });
  }
  if (!checkpoint.checkpointed) {
    if (checkpoint.checkpointConflictReason === "foreground_pending") {
      throw new HostedRuntimeCheckpointInterruptedByWakeError({
        checkpointConflictReason: "foreground_pending",
        message:
          "Hosted runtime checkpoint was interrupted by pending foreground mailbox input.",
      });
    }
    throw new HostedMailboxImportCheckpointConflictError(checkpoint);
  }
}

function assertHostedWorkspaceRuntimeBudgetSupported(maxRuntimeMs: number | null | undefined): void {
  if (maxRuntimeMs === undefined || maxRuntimeMs === null) {
    return;
  }

  throw new ContractValidationError("Hosted workspace runtime job budget.maxRuntimeMs is not supported yet.");
}

function createAbortGuardedClinicalNotificationReader(
  platform: HostedRuntimePlatform,
  guard: <T>(run: () => Promise<T>) => Promise<T>,
): NonNullable<HostedRuntimePlatform["clinicalRecordsPort"]>["readNotification"] {
  const read = platform.clinicalRecordsPort?.readNotification;
  return read ? (request, options) => guard(() => read(request, options)) : undefined;
}

function createAbortGuardedClinicalDocumentFetcher(
  platform: HostedRuntimePlatform,
  guard: <T>(run: () => Promise<T>) => Promise<T>,
): NonNullable<HostedRuntimePlatform["clinicalRecordsPort"]>["fetchDocument"] | undefined {
  const fetchDocument = platform.clinicalRecordsPort?.fetchDocument;
  if (!fetchDocument) return undefined;
  return (fetchInput, options) => guard(() => fetchDocument(fetchInput, options));
}

function createAbortGuardedDeviceSyncPort(
  port: NonNullable<HostedRuntimePlatform["deviceSyncPort"]>,
  guard: <T>(run: () => Promise<T>) => Promise<T>,
): NonNullable<HostedRuntimePlatform["deviceSyncPort"]> {
  return {
    ...(port.companionStatus ? {
      companionStatus: (statusInput) => guard(() => port.companionStatus!(statusInput)),
    } : {}),
    ackDirtyStateProcessed: (ackInput) =>
      guard(() => port.ackDirtyStateProcessed(ackInput)),
    applyUpdates: (applyInput) =>
      guard(() => port.applyUpdates(applyInput)),
    createConnectLink: (connectInput) =>
      guard(() => port.createConnectLink(connectInput)),
    ...(port.configureNoDataOutreach
      ? {
          configureNoDataOutreach: (configureInput) =>
            guard(() =>
              port.configureNoDataOutreach!(configureInput)
            ),
        }
      : {}),
    ...(port.completeFitbitMigration
      ? {
          completeFitbitMigration: (cutoverInput) =>
            guard(() =>
              port.completeFitbitMigration!(cutoverInput)
            ),
        }
      : {}),
    ...(port.reconcileAccount
      ? {
          reconcileAccount: (reconcileInput) =>
            guard(() => port.reconcileAccount!(reconcileInput)),
        }
      : {}),
    ...(port.disconnectAccount
      ? { disconnectAccount: (disconnectInput) => guard(() => port.disconnectAccount!(disconnectInput)) }
      : {}),
    fetchDirtyStates: (dirtyInput) =>
      guard(() => port.fetchDirtyStates(dirtyInput)),
    fetchSnapshot: (snapshotInput) =>
      guard(() => port.fetchSnapshot(snapshotInput)),
  };
}

function createAbortGuardedClinicalRecordsPort(
  platform: HostedRuntimePlatform,
  guard: <T>(operation: () => Promise<T>) => Promise<T>,
): NonNullable<HostedRuntimePlatform["clinicalRecordsPort"]> {
  const port = platform.clinicalRecordsPort!;
  return {
    ...(port.readAppleBatch
      ? { readAppleBatch: (request, options) => guard(() => port.readAppleBatch!(request, options)) }
      : {}),
    ...(port.ackAppleBatch
      ? { ackAppleBatch: (request, options) => guard(() => port.ackAppleBatch!(request, options)) }
      : {}),
    readNotification: createAbortGuardedClinicalNotificationReader(platform, guard),
    ...(port.createConnectLink
      ? { createConnectLink: (options) => guard(() => port.createConnectLink!(options)) }
      : {}),
    searchDirectory: (request, options) => guard(() => port.searchDirectory(request, options)),
    fetchDocument: createAbortGuardedClinicalDocumentFetcher(platform, guard),
    fetchPage: (fetchInput, options) => guard(() => port.fetchPage(fetchInput, options)),
    readRun: (readInput, options) => guard(() => port.readRun(readInput, options)),
    recordOutcome: (outcomeInput, options) => guard(() => port.recordOutcome(outcomeInput, options)),
  };
}

function createAbortGuardedHostedRuntimePlatform(
  platform: HostedRuntimePlatform,
  assertLive: () => void,
): HostedRuntimePlatform {
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    assertLive();
    const result = await run();
    assertLive();
    return result;
  };

  return {
    ...platform,
    artifactStore: {
      get: (sha256, context) =>
        guard(() => platform.artifactStore.get(sha256, context)),
      put: (putInput) => guard(() => platform.artifactStore.put(putInput)),
    },
    ...createAbortGuardedHostedRuntimeMediaStoreProperty(
      platform.mediaStore,
      guard,
    ),
    ...(platform.browserVaultReplicaPort
      ? {
          browserVaultReplicaPort: {
            ...(platform.browserVaultReplicaPort.publishRef
              ? {
                  publishRef: (publishInput) =>
                    guard(() => platform.browserVaultReplicaPort!.publishRef!(publishInput)),
                }
              : {}),
            write: (writeInput) =>
              guard(() => platform.browserVaultReplicaPort!.write(writeInput)),
          },
        }
      : {}),
    ...(platform.deviceSyncPort ? {
      deviceSyncPort: createAbortGuardedDeviceSyncPort(platform.deviceSyncPort, guard),
    } : {}),
    ...(platform.clinicalRecordsPort
      ? {
          clinicalRecordsPort: createAbortGuardedClinicalRecordsPort(platform, guard),
        }
      : {}),
    effectsPort: {
      ...platform.effectsPort,
      ...(platform.effectsPort.deletePreparedAssistantDelivery
        ? {
            deletePreparedAssistantDelivery: (deleteInput) =>
              guard(() => platform.effectsPort.deletePreparedAssistantDelivery!(deleteInput)),
          }
        : {}),
      ...(platform.effectsPort.downloadTelegramFile
        ? {
            downloadTelegramFile: (downloadInput, context) =>
              guard(() => platform.effectsPort.downloadTelegramFile!(downloadInput, context)),
          }
        : {}),
      ...(platform.effectsPort.getTelegramFile
        ? {
            getTelegramFile: (getInput, context) =>
              guard(() => platform.effectsPort.getTelegramFile!(getInput, context)),
          }
        : {}),
      ...(platform.effectsPort.deleteMealPhoto
        ? {
            deleteMealPhoto: (mealPhotoKey) =>
              guard(() => platform.effectsPort.deleteMealPhoto!(mealPhotoKey)),
          }
        : {}),
      ...(platform.effectsPort.readMealPhoto
        ? {
            readMealPhoto: (mealPhotoKey) =>
              guard(() => platform.effectsPort.readMealPhoto!(mealPhotoKey)),
          }
        : {}),
      ...(platform.effectsPort.readAssistantDeliveryRecord
        ? {
            readAssistantDeliveryRecord: (readInput) =>
              guard(() => platform.effectsPort.readAssistantDeliveryRecord!(readInput)),
          }
        : {}),
      readRawEmailMessage: (rawMessageKey) =>
        guard(() => platform.effectsPort.readRawEmailMessage(rawMessageKey)),
      sendEmail: (request) => guard(() => platform.effectsPort.sendEmail(request)),
      ...(platform.effectsPort.writeAssistantDeliveryRecord
        ? {
            writeAssistantDeliveryRecord: (record) =>
              guard(() => platform.effectsPort.writeAssistantDeliveryRecord!(record)),
          }
        : {}),
    },
    ...(platform.issueExportPort
      ? {
          issueExportPort: {
            recordIssues: (issues) => guard(() => platform.issueExportPort!.recordIssues(issues)),
          },
        }
      : {}),
    ...(platform.logPort
      ? {
          logPort: {
            write: (request, context) =>
              guard(() => platform.logPort!.write(request, context)),
          },
        }
      : {}),
    ...(platform.latencyTracePort
      ? {
          latencyTracePort: guardHostedRuntimeLatencyTracePort(platform.latencyTracePort, guard),
        }
      : {}),
    ...(platform.publicInternetFetch
      ? {
          publicInternetFetch: (async (request, init) =>
            guard(() => platform.publicInternetFetch!(request, init))) as typeof fetch,
        }
      : {}),
    ...(platform.providerFetch
      ? {
          providerFetch: (async (request, init) =>
            guard(() => platform.providerFetch!(request, init))) as typeof fetch,
        }
      : {}),
    // usageRecordPort is inherited unguarded from platform. Deferred records
    // are captured before abort and must still reach the idempotent web ledger
    // after user-visible post-checkpoint work has happened.
    ...(platform.vaultSharePort
      ? {
          vaultSharePort: {
            deliver: (deliverInput) =>
              guard(() => platform.vaultSharePort!.deliver(deliverInput)),
            listActiveProjectionScopes: (listInput) =>
              guard(() => platform.vaultSharePort!.listActiveProjectionScopes(listInput)),
          },
        }
      : {}),
    ...(platform.workspacePort
      ? {
          workspacePort: {
            ...(platform.workspacePort.read
              ? {
                  read: platform.workspacePort.read,
                }
              : {}),
            checkpoint: (request) => guard(() => platform.workspacePort!.checkpoint(request)),
          },
        }
      : {}),
  };
}

function createAbortGuardedHostedRuntimeMediaStoreProperty(
  mediaStore: HostedRuntimePlatform["mediaStore"],
  guard: <T>(run: () => Promise<T>) => Promise<T>,
): Partial<Pick<HostedRuntimePlatform, "mediaStore">> {
  if (!mediaStore) {
    return {};
  }
  return {
    mediaStore: createAbortGuardedHostedRuntimeMediaStore(mediaStore, guard),
  };
}

function createAbortGuardedHostedRuntimeMediaStore(
  mediaStore: NonNullable<HostedRuntimePlatform["mediaStore"]>,
  guard: <T>(run: () => Promise<T>) => Promise<T>,
): NonNullable<HostedRuntimePlatform["mediaStore"]> {
  return {
    ...(mediaStore.delete
      ? {
          delete: (deleteInput, context) =>
            guard(() => mediaStore.delete!(deleteInput, context)),
        }
      : {}),
    get: (getInput, context) => guard(() => mediaStore.get(getInput, context)),
    ...(mediaStore.record
      ? {
          record: (recordInput, context) =>
            guard(() => mediaStore.record!(recordInput, context)),
        }
      : {}),
    put: (putInput, context) => guard(() => mediaStore.put(putInput, context)),
  };
}

/** Preserve the same context and abort boundary for ordinary and paired imports. */
function bindHostedWorkspaceMailboxAudioPairImports(input: {
  prepareAudioPair: HostedWorkspaceRuntimeJobOptions["importItem"]["importAudioPair"];
  observeConversation(item: { lane: string; laneSeq: string }): void;
  assertRuntimeNotAborted(): void;
  createMailboxImportContext(context: HostedWorkspaceRunnerMailboxImportContext | undefined): HostedWorkspaceRuntimeJobImportContext;
  mailboxBudget: ReturnType<typeof createHostedWorkspaceMailboxImportBudget>;
  importForegroundMailboxItem: HostedWorkspaceRunnerInput["importItem"];
  importMailboxItem: HostedWorkspaceRunnerInput["importItem"];
}): void {
  const prepareAudioPair = input.prepareAudioPair;
  if (!prepareAudioPair) return;
  const importAudioPair: HostedMailboxAudioPairImport<HostedWorkspaceRunnerMailboxImportContext> =
    async (items, context) => {
      input.assertRuntimeNotAborted();
      for (const item of items) input.observeConversation(item.item);
      const outcomes = await prepareAudioPair(items, input.createMailboxImportContext(context));
      input.assertRuntimeNotAborted();
      return outcomes;
    };
  // Only conversation items reach this method; detached/system effects are not eligible.
  input.importForegroundMailboxItem.importAudioPair = importAudioPair;
  input.importMailboxItem.importAudioPair = (items, context) => input.mailboxBudget.importAudioPair(
    items, importAudioPair, context,
  );
}

function createHostedWorkspaceMailboxImportBudget(
  maxMailboxItems: number | null | undefined,
): {
  readonly exhausted: boolean;
  readonly fetchLimitPerLane: number;
  importAudioPair(
    items: Parameters<HostedMailboxAudioPairImport>[0],
    importPair: HostedMailboxAudioPairImport<HostedWorkspaceRunnerMailboxImportContext>,
    context?: HostedWorkspaceRunnerMailboxImportContext,
  ): ReturnType<HostedMailboxAudioPairImport>;
  importItem(
    item: HostedMailboxResolvedImportItem,
    importItem: HostedWorkspaceRuntimeJobOptions["importItem"],
    context: HostedWorkspaceRuntimeJobImportContext,
  ): Promise<HostedMailboxItemImportOutcome>;
} {
  const importLimit = maxMailboxItems ?? 50;
  let importAttempts = 0;
  let exhausted = false;

  return {
    get exhausted() {
      return exhausted;
    },
    fetchLimitPerLane: resolveHostedWorkspaceRunMailboxFetchLimit(importLimit),
    async importAudioPair(items, importPair, context) {
      // Reserve both before any media starts. A declined pair has no side effects.
      // Insufficient pair capacity still allows the ordinary single-item path.
      if (importAttempts + 2 > importLimit) return null;
      importAttempts += 2;
      const outcomes = await importPair(items, context);
      if (outcomes === null) importAttempts -= 2;
      return outcomes;
    },
    async importItem(item, importItem, context) {
      if (importAttempts >= importLimit) {
        exhausted = true;
        return {
          reasonCode: HOSTED_MAILBOX_ITEM_BUDGET_REASON_CODE,
          status: "deferred",
        };
      }

      importAttempts += 1;
      return importItem(item, context);
    },
  };
}

function shouldCheckpointHostedReplayBudgetProgressBeforeForeground(input: {
  mailboxBudgetExhausted: boolean;
  result: HostedMailboxImportCheckpointResult;
}): boolean {
  if (
    !input.mailboxBudgetExhausted
    || !input.result.checkpointDeferred
    || !input.result.stateChanged
  ) {
    return false;
  }
  if (
    (input.result.importResult.assistantInputIds?.length ?? 0) > 0
    || (input.result.importResult.conversationImportedCount ?? 0) > 0
  ) {
    return false;
  }

  const previousConversationSeq = parseHostedMailboxSeqOrNull(
    input.result.previousState.watermarks.conversation,
  );
  const nextConversationSeq = parseHostedMailboxSeqOrNull(
    input.result.state.watermarks.conversation,
  );
  const consumedConversationSeq = parseHostedMailboxSeqOrNull(
    input.result.importResult.consumedSeqByLane.conversation,
  );

  return previousConversationSeq !== null
    && nextConversationSeq !== null
    && consumedConversationSeq !== null
    && nextConversationSeq > previousConversationSeq
    && nextConversationSeq <= consumedConversationSeq;
}

function readCheckpointedSystemHandledThrough(workspace: HostedWorkspaceState | null): bigint {
  return parseHostedMailboxSeqOrNull(workspace?.redactedStatus?.hostedMailboxSystemHandledThroughSeq) ?? 0n;
}

function parseHostedMailboxSeqOrNull(value: unknown): bigint | null {
  return typeof value === "string"
    && /^(?:0|[1-9][0-9]*)$/u.test(value)
    ? BigInt(value)
    : null;
}

function resolveHostedWorkspaceInvocationStatus(input: {
  mailboxBudgetExhausted: boolean;
  nextWakeAt: string | null;
}): HostedWorkspaceInvocationResult["status"] {
  if (input.mailboxBudgetExhausted) {
    return "budget_exhausted";
  }

  if (input.nextWakeAt !== null) {
    return "scheduled";
  }

  return "idle";
}

function resolveHostedWorkspaceRunNextWake(input: {
  assistantPhaseResult: Awaited<ReturnType<typeof runHostedWorkspaceUntilIdleOrBudget>>[
    "assistantPhaseResult"
  ];
  committedWorkspace: HostedWorkspaceState | null;
  mailboxImportRetryAt?: string | null;
  nowMs: number;
}): HostedRuntimePendingWake {
  const mailboxImportRetryAt = input.mailboxImportRetryAt ?? null;
  if (
    input.assistantPhaseResult
    && Object.hasOwn(input.assistantPhaseResult, "nextWakeAt")
  ) {
    return selectEarliestHostedRuntimeWake([
      {
        at: input.assistantPhaseResult.nextWakeAt ?? null,
        reason: input.assistantPhaseResult.nextWakeAt
          ? input.assistantPhaseResult.nextWakeReason ?? "assistant"
          : null,
        ...(input.assistantPhaseResult.nextWakeAutonomous
          ? { autonomous: true as const }
          : {}),
      },
      {
        at: mailboxImportRetryAt,
        reason: mailboxImportRetryAt ? "mailbox" : null,
      },
    ]);
  }

  const committedWorkspaceNextWakeAt = normalizeHostedFutureWakeAt(
    input.committedWorkspace?.nextWakeAt ?? null,
    input.nowMs,
  );

  return selectEarliestHostedRuntimeWake([
    {
      at: committedWorkspaceNextWakeAt,
      reason: committedWorkspaceNextWakeAt
        ? input.committedWorkspace?.nextWakeReason ?? null
        : null,
    },
    {
      at: mailboxImportRetryAt,
      reason: mailboxImportRetryAt ? "mailbox" : null,
    },
  ]);
}

function isHostedInboxMediaRetentionWakeDue(input: {
  nowMs: number;
  workspace: HostedWorkspaceState | null;
}): boolean {
  const wakeAt = input.workspace?.inboxMediaRetentionWakeAt ?? null;
  if (!wakeAt) {
    return false;
  }

  const wakeMs = Date.parse(wakeAt);
  return Number.isFinite(wakeMs) && wakeMs <= input.nowMs;
}

function buildHostedShutdownIdleMaintenanceOutcome(): HostedIdleMaintenanceOutcome {
  return {
    kind: "skipped",
    reason: "shutdown",
    threadContextTokensBefore: null,
  };
}

function selectEarliestHostedRuntimeWake(
  candidates: ReadonlyArray<HostedRuntimeWakeCandidate | null | undefined>,
): HostedRuntimePendingWake {
  const selected = selectHostedRuntimeWakeCandidate(candidates);

  return {
    nextWakeAt: selected.at,
    nextWakeReason: selected.reason,
    ...(selected.autonomous ? { autonomous: true } : {}),
    ...(selected.autonomousWakeFloorApplied
      ? { autonomousWakeFloorApplied: true }
      : {}),
  };
}

function buildHostedRuntimeInvocationResult(input: {
  immediateRecheckRequested?: boolean;
  mailboxBudgetExhausted: boolean;
  nextWake: HostedRuntimePendingWake;
  redactedStatus: HostedWorkspaceInvocationResult["redactedStatus"];
}) {
  return {
    ...(input.immediateRecheckRequested
      ? { immediateRecheckRequested: true as const }
      : {}),
    nextWakeAt: input.nextWake.nextWakeAt,
    ...(input.nextWake.nextWakeReason
      ? { nextWakeReason: input.nextWake.nextWakeReason }
      : {}),
    redactedStatus: input.redactedStatus,
    status: resolveHostedWorkspaceInvocationStatus({
      mailboxBudgetExhausted: input.mailboxBudgetExhausted,
      nextWakeAt: input.nextWake.nextWakeAt,
    }),
  };
}

function resolveHostedSystemMailboxRecheckOwner(input: {
  assistantExecutionBlocked: boolean;
  defaultOwnerAuthorityObserved: boolean;
  defaultOwnerDueNow: boolean;
  initialProgressGeneration: bigint;
  returnedWake: HostedRuntimePendingWake;
  workspace: HostedWorkspaceState | null;
}): "default" | "system_mailbox" | null {
  if (input.defaultOwnerAuthorityObserved
    || (!input.assistantExecutionBlocked && input.defaultOwnerDueNow)) return "default";
  return BigInt(input.workspace?.systemMailboxProgressGeneration ?? "0")
      > input.initialProgressGeneration
    && input.returnedWake.nextWakeReason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
    && input.workspace?.nextWakeReason === input.returnedWake.nextWakeReason
    && input.workspace.nextWakeAt === input.returnedWake.nextWakeAt
    && hostedRuntimeWakeIsDue(input.returnedWake.nextWakeAt)
      ? "system_mailbox" : null;
}

// Retention competes with the runtime wake only when returning to the host;
// it must not replace the independently persisted default-processing wake.
function selectHostedRuntimeReturnWake(
  wake: HostedRuntimePendingWake,
  workspace: HostedWorkspaceState | null,
  retryWake: HostedRuntimeWakeCandidate | null = null,
): HostedRuntimePendingWake {
  const retentionWakeAt = workspace?.inboxMediaRetentionWakeAt ?? null;
  return selectEarliestHostedRuntimeWake([
    { at: wake.nextWakeAt, reason: wake.nextWakeReason,
      ...(wake.autonomous ? { autonomous: true as const } : {}),
      ...(wake.autonomousWakeFloorApplied
        ? { autonomousWakeFloorApplied: true as const } : {}) },
    {
      at: retentionWakeAt,
      reason: retentionWakeAt ? "inbox_media_retention" : null,
    },
    { at: retryWake?.at ?? null, reason: retryWake?.reason ?? null },
  ]);
}

function hostedAutonomousWakeNeedsStatusCheckpoint(input: {
  alreadyRecorded: boolean;
  immediateWake: boolean;
  memberAwaitedWorkObserved: boolean;
  nowMs: number;
  wake: HostedRuntimePendingWake;
}): boolean {
  const wakeAtMs = Date.parse(input.wake.nextWakeAt ?? "");
  return !input.alreadyRecorded
    && !input.immediateWake
    && !input.memberAwaitedWorkObserved
    && input.wake.autonomous === true
    && Number.isFinite(wakeAtMs)
    && wakeAtMs < input.nowMs + HOSTED_AUTONOMOUS_WAKE_FLOOR_MS;
}

// Call only after recording completed work or observing its current mailbox
// retry. An unrelated checkpoint does not prove that a device alarm was consumed.
function selectHostedRuntimeWakeAfterSystemWork(
  previous: HostedRuntimePendingWake,
  next: HostedRuntimeWakeCandidate,
): HostedRuntimePendingWake {
  return selectEarliestHostedRuntimeWake([
    {
      at: previous.nextWakeReason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
          && hostedRuntimeWakeIsDue(previous.nextWakeAt)
        ? null : previous.nextWakeAt,
      reason: previous.nextWakeReason,
      ...(previous.autonomous ? { autonomous: true as const } : {}),
      ...(previous.autonomousWakeFloorApplied
        ? { autonomousWakeFloorApplied: true as const } : {}),
    },
    next,
  ]);
}

function resolveHostedSystemMailboxReturnCheckpointStage(input: {
  canonicalWritePending: boolean;
  foregroundHandoffPending: boolean;
  receiptCapacityBlocked: boolean;
}): string | null {
  if (input.canonicalWritePending) {
    return "system_mailbox.checkpoint.canonical_write_batch";
  }
  if (input.receiptCapacityBlocked) {
    return "system_mailbox.checkpoint.receipt_capacity";
  }
  return input.foregroundHandoffPending
    ? "system_mailbox.checkpoint.due_assistant_handoff"
    : null;
}

async function resolveHostedAssistantCronWakeAfterInitialImport(input: {
  nowMs: number;
  operatorHomeRoot: string;
  runtimeEnv: Readonly<Record<string, string>>;
  vaultRoot: string;
}): Promise<{ at: string | null; dueNow: boolean; reason: string | null }> {
  const status = await getAssistantCronStatus(input.vaultRoot, {
    turnEnvironment: createHostedAssistantTurnEnvironment(input),
  });
  const dueNow = status.dueJobs > 0;
  const at = dueNow
    ? new Date(input.nowMs).toISOString()
    : normalizeHostedFutureWakeAt(status.nextRunAt, input.nowMs);
  return {
    at,
    dueNow,
    reason: at ? HOSTED_ASSISTANT_WAKE_REASON : null,
  };
}

function updateHostedLatestSystemWorkWake(
  current: HostedRuntimePendingWake | null,
  completion: { alreadyCheckpointed?: true; nextWakeAt?: string | null; nextWakeReason?: string | null },
): HostedRuntimePendingWake | null {
  if (completion.alreadyCheckpointed) {
    return current;
  }
  return {
    nextWakeAt: completion.nextWakeAt ?? null,
    nextWakeReason: completion.nextWakeReason ?? null,
  };
}

function mergeHostedPendingWakeWithSystemWorkWake(
  pendingWake: HostedRuntimePendingWake,
  latestSystemWorkWake: HostedRuntimePendingWake | null,
): HostedRuntimePendingWake {
  if (!latestSystemWorkWake?.nextWakeAt) {
    return pendingWake;
  }
  return selectEarliestHostedRuntimeWake([
    {
      at: pendingWake.nextWakeAt,
      reason: pendingWake.nextWakeReason,
      autonomous: pendingWake.autonomous,
    },
    {
      at: latestSystemWorkWake.nextWakeAt,
      reason: latestSystemWorkWake.nextWakeReason,
    },
  ]);
}

async function resolveHostedQuiescentIdleWakeWithSystemWork(input: {
  assistantExecutionBlocked: boolean;
  clinicalEnrichmentWorkObserved: boolean;
  idleWake: ReturnType<typeof selectHostedIdleCheckpointWake>;
  latestSystemWorkWake: HostedRuntimePendingWake | null;
  vaultRoot: string;
}): Promise<ReturnType<typeof selectHostedIdleCheckpointWake>> {
  if (input.latestSystemWorkWake === null && !input.clinicalEnrichmentWorkObserved) {
    return input.idleWake;
  }
  const systemWorkWake = await resolveHostedSystemMailboxNextWakeCandidate({
    assistantExecutionBlocked: input.assistantExecutionBlocked,
    vaultRoot: input.vaultRoot,
  });
  if (
    !systemWorkWake.at
    || (systemWorkWake.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
      && systemWorkWake.executionClass !== "default_owned")
  ) {
    return input.idleWake;
  }
  return {
    ...input.idleWake,
    ...selectEarliestHostedRuntimeWake([
      {
        at: input.idleWake.nextWakeAt,
        reason: input.idleWake.nextWakeReason,
        autonomous: input.idleWake.autonomous,
      },
      {
        at: systemWorkWake.at,
        reason: systemWorkWake.reason,
      },
    ]),
  };
}

function selectHostedIdleCheckpointWake(input: {
  idleMaintenance: HostedIdleMaintenanceOutcome;
  pendingWork: boolean;
  previousInboxMediaRetentionWakeAt: string | null;
  projectedWakeAt: string | null;
  projectedWakeReason: string | null;
  projectedWakeAutonomous?: true;
}): {
  inboxMediaRetentionWakeAt: string | null;
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  autonomous?: true;
} {
  const preservePreviousRetentionWake =
    (input.pendingWork
      || ("reason" in input.idleMaintenance
        && (input.idleMaintenance.reason === "pending_work"
          || input.idleMaintenance.reason === "shutdown")))
    && !input.idleMaintenance.nextWakeAt;

  return {
    inboxMediaRetentionWakeAt: preservePreviousRetentionWake
      ? input.previousInboxMediaRetentionWakeAt
      : input.idleMaintenance.nextWakeAt ?? null,
    nextWakeAt: input.projectedWakeAt,
    nextWakeReason: input.projectedWakeReason,
    ...(input.projectedWakeAutonomous ? { autonomous: true } : {}),
  };
}

function selectBudgetedQuiescentWake(input: {
  idleWake: ReturnType<typeof selectHostedIdleCheckpointWake>;
  mailboxWake: HostedRuntimeWakeCandidate;
  nowMs: number;
  window: HostedAutonomousWakeWindow;
}): HostedRuntimePendingWake {
  const budgetedIdleWake = floorHostedAutonomousWakeCandidate({
    candidate: {
      at: input.idleWake.nextWakeAt,
      reason: input.idleWake.nextWakeReason,
      autonomous: input.idleWake.autonomous,
    },
    nowMs: input.nowMs,
    window: input.window,
  });
  const budgetedMailboxWake = floorHostedAutonomousWakeCandidate({
    candidate: {
      ...input.mailboxWake,
      autonomous: input.mailboxWake.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
        ? true : input.mailboxWake.autonomous,
    },
    nowMs: input.nowMs,
    window: input.window,
  });
  const idlePendingWake: HostedRuntimePendingWake = {
    nextWakeAt: budgetedIdleWake?.at ?? null,
    nextWakeReason: budgetedIdleWake?.reason ?? null,
    autonomous: budgetedIdleWake?.autonomous,
    autonomousWakeFloorApplied: budgetedIdleWake?.autonomousWakeFloorApplied,
  };
  return input.mailboxWake.reason === HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
    ? selectHostedRuntimeWakeAfterSystemWork(
        idlePendingWake,
        budgetedMailboxWake ?? input.mailboxWake,
      )
    : selectEarliestHostedRuntimeWake([budgetedIdleWake, budgetedMailboxWake]);
}

function selectCheckpointWakeAfterAutonomousFloor(
  quiescentWake: HostedRuntimePendingWake,
  projectedWake: HostedRuntimePendingWake,
): HostedRuntimePendingWake {
  const projectedWakeAtMs = Date.parse(projectedWake.nextWakeAt ?? "");
  const quiescentWakeAtMs = Date.parse(quiescentWake.nextWakeAt ?? "");
  return quiescentWake.autonomousWakeFloorApplied
    && !projectedWake.autonomous
    && Number.isFinite(projectedWakeAtMs)
    && projectedWakeAtMs < quiescentWakeAtMs
      ? projectedWake
      : quiescentWake;
}

function readHostedDurableEffectsCheckpointStartByMs(
  effects: readonly HostedWorkspaceDurableCheckpointEffect[],
): number {
  return Math.min(...effects.map((effect) => effect.checkpointStartByMs ?? Number.POSITIVE_INFINITY));
}

function hostedDurableEffectsCheckpointIsDue(
  effects: readonly HostedWorkspaceDurableCheckpointEffect[],
): boolean {
  return readHostedDurableEffectsCheckpointStartByMs(effects) <= Date.now();
}

function readHostedWorkspaceDurableCheckpointEffectResult(
  result: HostedWorkspaceDurableCheckpointEffectResult | null | void,
  defaultRequiresFollowUpCheckpoint = Boolean(result?.nextWakeAt),
): {
  nextWakeAt: string | null;
  nextWakeReason: string | null;
  requiresFollowUpCheckpoint: boolean;
} {
  const requiresFollowUpCheckpoint = result?.requiresFollowUpCheckpoint
    ?? defaultRequiresFollowUpCheckpoint;
  if (!result?.nextWakeAt) {
    return {
      requiresFollowUpCheckpoint,
      nextWakeAt: null,
      nextWakeReason: null,
    };
  }

  return {
    requiresFollowUpCheckpoint,
    nextWakeAt: result.nextWakeAt,
    nextWakeReason: result.nextWakeReason ?? null,
  };
}

function hasHostedRuntimeEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): boolean {
  return typeof env[key] === "string" && env[key].trim().length > 0;
}

function suspendHostedClinicalEnrichmentForForeground(
  controller: HostedClinicalEnrichmentController | null,
): void {
  controller?.suspendForForeground();
}

function syncHostedClinicalEnrichmentForegroundSuspension(
  controller: HostedClinicalEnrichmentController | null,
  admissionOpenedAt: number | null,
): void {
  if (admissionOpenedAt !== null) {
    controller?.suspendForForeground();
  }
}

function resumeHostedBackgroundAfterForegroundAdmission(
  controller: HostedClinicalEnrichmentController | null,
  systemWork: ReturnType<typeof createHostedWorkspaceSystemWork> | null,
): void {
  controller?.resumeAfterForeground();
  systemWork?.flushDeferredKick();
}

async function isDueNonClinicalSystemWorkBlockedByCanonicalReceipts(input: {
  blockedByReceipts: boolean;
  nowMs: number;
  vaultRoot: string;
}): Promise<boolean> {
  if (!input.blockedByReceipts) return false;
  const state = await readHostedSystemMailboxState(input.vaultRoot);
  return state.pending.some((item) =>
    (item.routeAction === "run-device-sync-wake" || item.routeAction === "import-apple-clinical-batch")
    && item.status === "pending"
    && (item.nextAttemptAt === null || Date.parse(item.nextAttemptAt) <= input.nowMs));
}

function createHostedDeferredStartupBackgroundController(input: {
  initialMailboxImport: Parameters<typeof hostedMailboxImportHasForegroundConversationWork>[0];
  systemMailboxProcessingMode: boolean;
}) {
  const defer = !input.systemMailboxProcessingMode
    && hostedMailboxImportHasForegroundConversationWork(input.initialMailboxImport);
  let kicked = false;
  let controllers: {
    clinicalEnrichmentController: { kick(): void } | null;
    detachedAssistantAskController: { kick(): void } | null;
    ordinaryConsentedAssistantAskSelected: boolean;
    selectedSystemMailboxOwnerItem: unknown;
  } | null = null;

  const kickControllers = (): void => {
    if (kicked || !controllers) {
      return;
    }
    kicked = true;
    controllers.clinicalEnrichmentController?.kick();
    if (!(controllers.ordinaryConsentedAssistantAskSelected && controllers.selectedSystemMailboxOwnerItem !== null)) {
      // Approved continuations retain their foreground-priority drain behavior.
      controllers.detachedAssistantAskController?.kick();
    }
  };
  return {
    attachControllers(next: NonNullable<typeof controllers>): void {
      controllers = next;
    },
    kickControllers,
    kickImmediatelyIfNotDeferred(): void {
      if (!defer) {
        kickControllers();
      }
    },
  };
}

function buildInitialAssistantBootstrapPhaseOptions(input: {
  confirmedAssistantTargetEnv: unknown;
  initialAssistantBootstrap: import("@murphai/operator-config/hosted-assistant-config").HostedAssistantBootstrapResult | null;
  invocationAssistantTarget: import("@murphai/operator-config/assistant-backend").AssistantModelTarget | null;
  passOrdinal: number;
  systemMailboxForegroundWakePrefetch: unknown;
}): {
  initialAssistantBootstrap?: import("@murphai/operator-config/hosted-assistant-config").HostedAssistantBootstrapResult;
  initialAssistantDefaultTarget?: import("@murphai/operator-config/assistant-backend").AssistantModelTarget;
} {
  if (
    input.passOrdinal !== 1
    || Boolean(input.confirmedAssistantTargetEnv)
    || Boolean(input.systemMailboxForegroundWakePrefetch)
  ) {
    return {};
  }
  return {
    ...(input.initialAssistantBootstrap
      ? { initialAssistantBootstrap: input.initialAssistantBootstrap }
      : {}),
    ...(input.invocationAssistantTarget
      ? { initialAssistantDefaultTarget: input.invocationAssistantTarget }
      : {}),
  };
}

// Read-only protected checkpoint diagnostics reuse the pending-index schema owner.
export {
  parseHostedPendingAssistantInputState,
  HOSTED_PENDING_ASSISTANT_INPUT_STATE_RELATIVE_PATH,
} from "./hosted-runtime/pending-input-index.ts";
