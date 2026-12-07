import type {
  HostedExecutionSystemWake,
  HostedExecutionWake,
} from "@murphai/hosted-execution";
import {
  scheduleDeviceActivityTriggeredAutomations,
  type AssistantExecutionContext,
} from "@murphai/assistant-engine";
import {
  emitHostedExecutionStructuredLog,
  isHostedConversationMessageWake,
} from "@murphai/hosted-execution";
import {
  applyHostedMemberPreferences,
  hydrateHostedExecutionDefaultTarget,
  prepareHostedWakeContext,
} from "./context.ts";
import { createHostedAssistantTurnEnvironment } from "./environment.ts";
import {
  createNoopMailboxEffect,
  type HostedMailboxOutcome,
} from "./events/mailbox-outcome.ts";
import {
  isHostedDeviceSyncMaintenanceModuleLoadError,
  loadHostedDeviceSyncMaintenanceModule,
} from "./device-sync-maintenance-import.ts";
import {
  HOSTED_DEVICE_SYNC_PASS_TIMEOUT_MS,
  resolveHostedDeviceSyncYieldRetryAt,
} from "./device-sync-maintenance-limits.ts";
import {
  loadHostedClinicalRecordsMaintenanceModule,
} from "./clinical-records-maintenance-import.ts";
import type { HostedClinicalRecordsSyncMetrics } from "./clinical-records-maintenance.ts";
import type {
  HostedMailboxExecutionMetrics,
  NormalizedHostedAssistantRuntimeConfig,
} from "./models.ts";
import {
  HOSTED_ASSISTANT_WAKE_REASON,
  HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
  HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
  createHostedRuntimeWakeCandidate,
  selectHostedRuntimeWakeCandidate,
} from "./wake-candidates.ts";
import type {
  HostedRuntimeLogContext,
} from "./runtime-logs.ts";
import type { HostedBackgroundMaintenanceYieldReason } from "./background-maintenance-cancellation.ts";

export { emitHostedAssistantProviderTraceLog } from "./events/provider-trace-log.ts";

const DIRECT_CONVERSATION_WAKE_ERROR_MESSAGE =
  "Hosted conversation wakes must be imported through mailbox AssistantInputEvent staging.";
export async function executeHostedMailboxEvent(input: {
  wake: HostedExecutionWake;
  executionContext: AssistantExecutionContext;
  forceQueueOnlyAssistantNotification?: boolean;
  operatorHomeRoot?: string | null;
  preferenceAppliedAt?: string;
  preferenceCausalSeq?: string;
  shouldYieldDeviceImportPreparation?: (() => boolean) | null;
  shouldYieldBackgroundMaintenance?: (() => boolean) | null;
  backgroundMaintenanceYieldReason?: HostedBackgroundMaintenanceYieldReason;
  sourceMailboxItemId?: string | null;
  runtimeLogContext?: HostedRuntimeLogContext | null;
  runtime: Pick<
    NormalizedHostedAssistantRuntimeConfig,
    "commitTimeoutMs" | "forwardedEnv" | "platform" | "platformEnv" | "resolvedConfig" | "userEnv"
  > & Partial<Pick<NormalizedHostedAssistantRuntimeConfig, "parserToolchain">>;
  runtimeEnv: Readonly<Record<string, string>>;
  signal?: AbortSignal | null;
  vaultRoot: string;
}): Promise<HostedMailboxExecutionMetrics> {
  if (isHostedConversationMessageWake(input.wake)) {
    throw new TypeError(DIRECT_CONVERSATION_WAKE_ERROR_MESSAGE);
  }
  if (input.wake.kind === "runtime.pending-effects-reconcile-requested") {
    return {
      bootstrapResult: null,
      conversationMetrics: null,
      mailboxLane: "runtime-control",
      nextWakeAt: null,
      postCheckpointRecord: null,
      redactedLogEntries: [],
    };
  }

  if (input.wake.kind === "clinical-records.change-recorded") {
    return executeClinicalChange(input, input.wake);
  }
  if (input.wake.kind === "clinical-records.enrichment-requested") {
    const { executeHostedClinicalEnrichmentWake } = await import("./events/clinical-enrichment.ts");
    const outcome = await executeHostedClinicalEnrichmentWake({
      wake: input.wake,
      vaultRoot: input.vaultRoot,
      signal: input.signal,
      shouldYield: input.shouldYieldBackgroundMaintenance,
    });
    return { bootstrapResult: null, ...outcome };
  }
  const bootstrapResult = await prepareHostedWakeContext(
    input.vaultRoot,
    input.wake,
    input.runtimeEnv,
    input.runtime.resolvedConfig,
    {
      operatorHomeRoot: input.operatorHomeRoot ?? null,
    },
  );
  const bootstrappedExecutionContext = await hydrateHostedExecutionDefaultTarget(
    input.executionContext,
    {
      homeDirectory: input.operatorHomeRoot ?? undefined,
      runtimeEnv: input.runtimeEnv,
    },
  );
  const mailboxEffect = await handleHostedMailboxEvent({
    wake: input.wake,
    executionContext: bootstrappedExecutionContext,
    forceQueueOnlyAssistantNotification: input.forceQueueOnlyAssistantNotification === true,
    operatorHomeRoot: input.operatorHomeRoot ?? null,
    preferenceAppliedAt: input.preferenceAppliedAt,
    preferenceCausalSeq: input.preferenceCausalSeq,
    runtime: input.runtime,
    runtimeLogContext: input.runtimeLogContext ?? null,
    runtimeEnv: input.runtimeEnv,
    signal: input.signal ?? null,
    shouldYieldDeviceImportPreparation: input.shouldYieldDeviceImportPreparation,
    ...(input.shouldYieldBackgroundMaintenance
      ? {
          shouldYieldBackgroundMaintenance: input.shouldYieldBackgroundMaintenance,
          backgroundMaintenanceYieldReason: input.backgroundMaintenanceYieldReason,
        }
      : {}),
    sourceMailboxItemId: input.sourceMailboxItemId ?? null,
    vaultRoot: input.vaultRoot,
  });

  return {
    ...(mailboxEffect.backgroundMaintenanceYielded === true
      ? { backgroundMaintenanceYielded: true as const }
      : {}),
    bootstrapResult,
    conversationMetrics: mailboxEffect.conversationMetrics,
    ...(mailboxEffect.deliveryIntentIds === undefined
      ? {}
      : { deliveryIntentIds: mailboxEffect.deliveryIntentIds }),
    mailboxLane: mailboxEffect.mailboxLane,
    nextWakeAt: mailboxEffect.nextWakeAt,
    ...(Object.hasOwn(mailboxEffect, "nextWakeReason")
      ? { nextWakeReason: mailboxEffect.nextWakeReason ?? null }
      : {}),
    postCheckpointRecord: mailboxEffect.postCheckpointRecord,
    redactedLogEntries: mailboxEffect.redactedLogEntries ?? [],
    ...(mailboxEffect.systemProgressed === true
      ? { systemProgressed: true as const }
      : {}),
  };
}

async function executeClinicalChange(input: Parameters<typeof executeHostedMailboxEvent>[0],
  wake: Extract<HostedExecutionWake, { kind: "clinical-records.change-recorded" }>): Promise<HostedMailboxExecutionMetrics> {
  const { generation, runId, occurredAt } = wake;
  const port = input.runtime.platform.clinicalRecordsPort;
  if (!port?.readNotification) throw new Error("Clinical notification policy reader is unavailable.");
  const decision = await port.readNotification({ generation, runId }, { signal: input.signal });
  const { queueClinicalChange } = await import("@murphai/assistant-engine/assistant-cron");
  const queued = await queueClinicalChange({ decision, occurredAt, runId, vault: input.vaultRoot });
  if (queued?.savedReplyResult) {
    await port.readNotification({ generation, runId, savedReplyResult: queued.savedReplyResult }, { signal: input.signal });
  }
  if (!queued || queued.savedReplyResult) return { bootstrapResult: null,
    ...createNoopMailboxEffect({ conversationMetrics: null, mailboxLane: "clinical-records" }) };
  return { bootstrapResult: null, ...createNoopMailboxEffect({
    conversationMetrics: null, mailboxLane: "clinical-records", nextWakeAt: occurredAt,
    // A replayed saved reply is outbox work. Its delivery wake can run while model allowance is exhausted.
    ...(queued.deliveryIntentIds.length
      ? { deliveryIntentIds: queued.deliveryIntentIds, nextWakeReason: HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON }
      : {}),
  }) };
}

async function handleHostedMailboxEvent(input: {
  wake: Exclude<HostedExecutionWake, { kind: "clinical-records.enrichment-requested" | "clinical-records.change-recorded" }>;
  executionContext: AssistantExecutionContext;
  forceQueueOnlyAssistantNotification: boolean;
  operatorHomeRoot: string | null;
  preferenceAppliedAt?: string;
  preferenceCausalSeq?: string;
  runtime: Pick<
    NormalizedHostedAssistantRuntimeConfig,
    "commitTimeoutMs" | "forwardedEnv" | "platform" | "platformEnv" | "resolvedConfig" | "userEnv"
  > & Partial<Pick<NormalizedHostedAssistantRuntimeConfig, "parserToolchain">>;
  runtimeEnv: Readonly<Record<string, string>>;
  signal: AbortSignal | null;
  shouldYieldDeviceImportPreparation?: (() => boolean) | null;
  shouldYieldBackgroundMaintenance?: (() => boolean) | null;
  backgroundMaintenanceYieldReason?: HostedBackgroundMaintenanceYieldReason;
  sourceMailboxItemId: string | null;
  runtimeLogContext: HostedRuntimeLogContext | null;
  vaultRoot: string;
}): Promise<HostedMailboxOutcome> {
  if (isHostedConversationMessageWake(input.wake)) {
    throw new TypeError(DIRECT_CONVERSATION_WAKE_ERROR_MESSAGE);
  }

  return executeHostedSystemWake({
    wake: input.wake,
    executionContext: input.executionContext,
    forceQueueOnlyAssistantNotification: input.forceQueueOnlyAssistantNotification,
    operatorHomeRoot: input.operatorHomeRoot,
    preferenceAppliedAt: input.preferenceAppliedAt,
    preferenceCausalSeq: input.preferenceCausalSeq,
    runtime: input.runtime,
    runtimeLogContext: input.runtimeLogContext,
    runtimeEnv: input.runtimeEnv,
    signal: input.signal,
    shouldYieldDeviceImportPreparation: input.shouldYieldDeviceImportPreparation,
    ...(input.shouldYieldBackgroundMaintenance
      ? {
          shouldYieldBackgroundMaintenance: input.shouldYieldBackgroundMaintenance,
          backgroundMaintenanceYieldReason: input.backgroundMaintenanceYieldReason,
        }
      : {}),
    sourceMailboxItemId: input.sourceMailboxItemId,
    vaultRoot: input.vaultRoot,
  });
}

async function executeHostedClinicalWake(input: {
  runtime: Pick<NormalizedHostedAssistantRuntimeConfig, "platform">;
  shouldYieldBackgroundMaintenance?: (() => boolean) | null;
  shouldYieldDeviceImportPreparation?: (() => boolean) | null;
  signal: AbortSignal | null;
  vaultRoot: string;
  wake: Extract<HostedExecutionSystemWake, { kind: "clinical-records.apple-batch" | "clinical-records.sync-requested" }>;
}): Promise<HostedMailboxOutcome> {
  if (input.wake.kind === "clinical-records.apple-batch") {
    const { importAppleClinicalWake } = await import("./events/apple-clinical.ts");
    return importAppleClinicalWake(input.wake, input.runtime.platform.clinicalRecordsPort, input.vaultRoot, input.signal);
  }
  const { runHostedClinicalRecordsSyncWakeLane } = await loadHostedClinicalRecordsMaintenanceModule();
  const clinicalRecordsMetrics = await runHostedClinicalRecordsSyncWakeLane({
    clinicalRecordsPort: input.runtime.platform.clinicalRecordsPort ?? null,
    ...(input.shouldYieldBackgroundMaintenance
      ? { shouldYieldClinicalRecords: input.shouldYieldBackgroundMaintenance }
      : {}),
    ...(input.shouldYieldDeviceImportPreparation
      ? { shouldYieldForegroundAdmission: input.shouldYieldDeviceImportPreparation }
      : {}),
    signal: input.signal,
    vaultRoot: input.vaultRoot,
    wake: input.wake,
  });
  return createHostedClinicalRecordsSyncEffect(clinicalRecordsMetrics);
}

async function executeHostedSystemWake(input: {
  wake: Exclude<HostedExecutionSystemWake, { kind: "clinical-records.enrichment-requested" | "clinical-records.change-recorded" }>;
  executionContext: AssistantExecutionContext;
  forceQueueOnlyAssistantNotification: boolean;
  operatorHomeRoot: string | null;
  preferenceAppliedAt?: string;
  preferenceCausalSeq?: string;
  runtime: Pick<
    NormalizedHostedAssistantRuntimeConfig,
    "commitTimeoutMs" | "platform" | "platformEnv" | "resolvedConfig" | "userEnv"
  > & Partial<Pick<NormalizedHostedAssistantRuntimeConfig, "parserToolchain">>;
  runtimeEnv: Readonly<Record<string, string>>;
  signal: AbortSignal | null;
  shouldYieldDeviceImportPreparation?: (() => boolean) | null;
  shouldYieldBackgroundMaintenance?: (() => boolean) | null;
  backgroundMaintenanceYieldReason?: HostedBackgroundMaintenanceYieldReason;
  sourceMailboxItemId: string | null;
  runtimeLogContext: HostedRuntimeLogContext | null;
  vaultRoot: string;
}): Promise<HostedMailboxOutcome> {
  switch (input.wake.kind) {
    case "member.activated": {
      const { executeHostedMemberActivatedWake } = await import(
        "./events/assistant-notification.ts"
      );
      return executeHostedMemberActivatedWake({
        wake: input.wake,
        shouldYield: input.shouldYieldBackgroundMaintenance,
        executionContext: input.executionContext,
        sourceMailboxItemId: input.sourceMailboxItemId,
        turnEnvironment: createHostedAssistantTurnEnvironment({
          operatorHomeRoot: input.operatorHomeRoot,
          runtimeEnv: input.runtimeEnv,
          vaultRoot: input.vaultRoot,
        }),
        vaultRoot: input.vaultRoot,
      });
    }
    case "member.channels.updated":
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "member-channels-updated",
      });
    case "member.preferences.updated":
      await applyHostedMemberPreferences(
        input.vaultRoot,
        input.wake,
        input.preferenceCausalSeq ?? "0",
        input.preferenceAppliedAt,
      );
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "member-preferences-updated",
      });
    case "member.action.requested": {
      const { executeHostedMemberActionWake } = await import(
        "./events/member-action.ts"
      );
      return executeHostedMemberActionWake({
        vaultRoot: input.vaultRoot,
        wake: input.wake,
      });
    }
    case "member.action.completed":
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "member-action",
      });
    case "assistant.notification.requested": {
      const { executeHostedAssistantNotificationWake } = await import(
        "./events/assistant-notification.ts"
      );
      return executeHostedAssistantNotificationWake({
        groupToolPort: input.runtime.platform.groupToolPort,
        effectsPort: input.runtime.platform.effectsPort,
        wake: input.wake,
        executionContext: input.executionContext,
        forceQueueOnly: input.forceQueueOnlyAssistantNotification,
        sourceMailboxItemId: input.sourceMailboxItemId,
        turnEnvironment: createHostedAssistantTurnEnvironment({
          operatorHomeRoot: input.operatorHomeRoot,
          runtimeEnv: input.runtimeEnv,
          vaultRoot: input.vaultRoot,
        }),
        vaultRoot: input.vaultRoot,
      });
    }
    case "assistant.ask.completed": {
      const { executeHostedAssistantAskCompletedWake } = await import(
        "./events/assistant-ask-completion.ts"
      );
      return executeHostedAssistantAskCompletedWake({
        wake: input.wake,
        executionContext: input.executionContext,
        shouldYield: input.shouldYieldBackgroundMaintenance ?? null,
        signal: input.signal,
        sourceMailboxItemId: input.sourceMailboxItemId,
        turnEnvironment: createHostedAssistantTurnEnvironment({
          operatorHomeRoot: input.operatorHomeRoot,
          runtimeEnv: input.runtimeEnv,
          vaultRoot: input.vaultRoot,
        }),
        vaultRoot: input.vaultRoot,
      });
    }
    case "clinical-records.apple-batch":
    case "clinical-records.sync-requested":
      return executeHostedClinicalWake({ ...input, wake: input.wake });
    case "device-sync.wake":
      const shouldStopDeviceWork = () => input.signal?.aborted === true
        || input.shouldYieldBackgroundMaintenance?.() === true;
      const maintenance = await loadHostedDeviceSyncMaintenanceModule({
        shouldDeferFirstLoad: input.shouldYieldDeviceImportPreparation,
        shouldStop: shouldStopDeviceWork,
      }).catch((error: unknown) => {
        emitHostedDeviceSyncMaintenanceModuleLoadFailureLog({
          error,
          wake: input.wake,
        });
        throw error;
      });
      if (!maintenance) {
        return createNoopMailboxEffect({
          backgroundMaintenanceYielded: true,
          conversationMetrics: null,
          mailboxLane: "device-sync",
          nextWakeAt: resolveHostedDeviceSyncYieldRetryAt(),
          nextWakeReason: HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
        });
      }
      const deviceSyncMetrics = await maintenance.runHostedDeviceSyncWakeLane({
        deviceSyncPort: input.runtime.platform.deviceSyncPort ?? null,
        platformEnv: input.runtime.platformEnv,
        retainFollowUpWakeUntilCheckpoint: true,
        runtimeLogContext: input.runtimeLogContext,
        runtimeLogPlatform: input.runtime.platform,
        resolvedConfig: input.runtime.resolvedConfig,
        shouldYieldImportPreparation: input.shouldYieldDeviceImportPreparation,
        shouldYieldDeviceSync: input.shouldYieldBackgroundMaintenance,
        cooperativeYieldReason: input.backgroundMaintenanceYieldReason,
        signal: input.signal,
        timeoutMs: HOSTED_DEVICE_SYNC_PASS_TIMEOUT_MS,
        vaultRoot: input.vaultRoot,
        wake: input.wake,
      });
      const shouldSkipActivityAutomation = deviceSyncMetrics.deviceSyncSkipped || shouldStopDeviceWork();
      const activityAutomation = shouldSkipActivityAutomation
        ? { matched: 0, nextWakeAt: null, scheduled: 0 }
        : await scheduleDeviceActivityTriggeredAutomations({
          ...(input.signal ? { signal: input.signal } : {}),
          vault: input.vaultRoot,
        }).catch((error: unknown) => {
          emitHostedDeviceActivityAutomationFailureLog({
            error,
            wake: input.wake,
          });
          return { matched: 0, nextWakeAt: null, scheduled: 0 };
        });
      const nextWake = selectHostedRuntimeWakeCandidate([
        createHostedRuntimeWakeCandidate(
          deviceSyncMetrics.nextWakeAt,
          deviceSyncMetrics.nextWakeReason ?? HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
        ),
        createHostedRuntimeWakeCandidate(
          activityAutomation.nextWakeAt,
          HOSTED_ASSISTANT_WAKE_REASON,
        ),
      ]);
      return createNoopMailboxEffect({
        ...(deviceSyncMetrics.deviceSyncSkipped
          ? { backgroundMaintenanceYielded: true as const }
          : {}),
        conversationMetrics: null,
        mailboxLane: "device-sync",
        nextWakeAt: nextWake.at,
        ...(nextWake.reason ? { nextWakeReason: nextWake.reason } : {}),
        postCheckpointRecord: nullableSystemWakeValue(
          deviceSyncMetrics.postCheckpointRecord,
        ),
        ...(deviceSyncMetrics.systemProgressed === true
          ? { systemProgressed: true as const }
          : {}),
      });
    case "runtime.manual-requested":
    case "runtime.pending-effects-reconcile-requested":
    case "runtime.browser-vault-refresh-requested":
    case "runtime.device-sync-recovery-requested":
    case "runtime.mailbox-lag-observed":
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "runtime-control",
      });
    case "runtime.maintenance-requested":
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "runtime-control",
        postCheckpointRecord: input.wake.eventId.startsWith(
            "runtime-control:group-share-projection:",
          )
          ? { kind: "vault-share.projection" }
          : null,
      });
    case "assistant.ask.requested":
      // The detached controller is the only owner of requested asks. Running
      // one through serial foreground maintenance would grant reply authority
      // to a background read and violate the single-writer boundary.
      throw new TypeError(
        "Hosted assistant ask request wakes must run through the detached read-only controller.",
      );
    case "vault-share.delivery":
      // The retired mailbox route skips legacy vault-share deliveries before
      // payload resolution; they must never enter system wake execution.
      throw new TypeError(
        "Retired hosted vault-share delivery wakes must never reach system wake execution.",
      );
    case "vault-share.revoke":
      // The retired mailbox route skips legacy vault-share revokes before
      // payload resolution; they must never enter system wake execution.
      throw new TypeError(
        "Retired hosted vault-share revoke wakes must never reach system wake execution.",
      );
    case "meal-photo.captured": {
      const { executeHostedManualMealPhotoWake } = await import(
        "./events/assistant-notification.ts"
      );
      return executeHostedManualMealPhotoWake({
        wake: input.wake,
        executionContext: input.executionContext,
        forceQueueOnly: input.forceQueueOnlyAssistantNotification,
        sourceMailboxItemId: input.sourceMailboxItemId,
        turnEnvironment: createHostedAssistantTurnEnvironment({
          operatorHomeRoot: input.operatorHomeRoot,
          runtimeEnv: input.runtimeEnv,
          vaultRoot: input.vaultRoot,
        }),
        vaultRoot: input.vaultRoot,
      });
    }
    case "health.daily-metric.reported":
      // The canonical observation landed at mailbox import. After that write
      // checkpoints, refresh any already-granted group projections.
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "runtime-control",
        postCheckpointRecord: { kind: "vault-share.projection" },
      });
    case "journal.group-fact.recorded":
      // The private Journal note landed during mailbox import. The ordinary
      // workspace checkpoint publishes it to the member's browser replica.
      return createNoopMailboxEffect({
        conversationMetrics: null,
        mailboxLane: "runtime-control",
        postCheckpointRecord: null,
      });
  }

  const exhaustiveWake: never = input.wake;
  void exhaustiveWake;
  throw new TypeError('Unsupported hosted system wake kind.');
}

function nullableSystemWakeValue<T>(value: T | undefined): T | null {
  return value ?? null;
}

function emitHostedDeviceActivityAutomationFailureLog(input: {
  error: unknown;
  wake: HostedExecutionSystemWake;
}): void {
  emitHostedExecutionStructuredLog({
    component: "runtime",
    details: {
      eventCode: "assistant.device_activity_automation_failed",
    },
    error: input.error,
    level: "warn",
    message: "Hosted device activity automation pass failed; continuing device-sync wake.",
    phase: "wake.running",
    wake: input.wake,
  });
}

function emitHostedDeviceSyncMaintenanceModuleLoadFailureLog(input: {
  error: unknown;
  wake: HostedExecutionSystemWake;
}): void {
  emitHostedExecutionStructuredLog({
    component: "runtime",
    details: {
      eventCode: "device-sync.module_load_failed",
      moduleLoadError: isHostedDeviceSyncMaintenanceModuleLoadError(input.error),
    },
    error: input.error,
    level: "error",
    message: "Hosted device-sync wake failed to load the maintenance module.",
    phase: "wake.running",
    wake: input.wake,
  });
}

function createHostedClinicalRecordsSyncEffect(
  metrics: HostedClinicalRecordsSyncMetrics,
): HostedMailboxOutcome {
  if (metrics.status === "yielded") {
    // Due again at once: the provider access token keeps running out meanwhile.
    return createNoopMailboxEffect({
      backgroundMaintenanceYielded: true,
      conversationMetrics: null,
      mailboxLane: "clinical-records",
      nextWakeAt: new Date().toISOString(),
    });
  }
  return createNoopMailboxEffect({
    conversationMetrics: null,
    mailboxLane: "clinical-records",
    ...(metrics.outcome
      ? {
          postCheckpointRecord: {
            kind: "clinical-records.outcome-recorded",
            request: metrics.outcome,
          },
        }
      : {}),
  });
}
