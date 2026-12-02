import {
  buildHostedExecutionSafeErrorDiagnostics,
  deriveHostedExecutionErrorCode,
  extractHostedAssistantNotificationRedactedDetails,
  isHostedAssistantNotificationValidationFailureReason,
  readHostedRuntimeSafeErrorText,
  sanitizeHostedExecutionStructuredLogText,
  type HostedAssistantNotificationValidationFailureReason,
} from "@murphai/hosted-execution";
import {
  HOSTED_VAULT_SHARE_FIRST_MATERIALIZATION_MODE,
} from "@murphai/hosted-execution/vault-share";
import {
  HOSTED_EXECUTION_ASSISTANT_ASK_REQUEST_TTL_MS,
  type HostedExecutionSystemWake,
} from "@murphai/hosted-execution/contracts";
import {
  computeAssistantAutoReplyRetryAt,
  isAssistantProviderCapacityError,
  type AssistantExecutionContext,
} from "@murphai/assistant-engine";

import { HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT } from "../hosted-device-sync-limits.ts";
import {
  isHostedDeviceSyncCompletionFenceWake,
  publishHostedDeviceSyncCheckpointedProgress,
} from "../hosted-device-sync-runtime.ts";
import {
  createHostedAssistantChannelTypingDependencies,
} from "./channel-activity.ts";
import {
  bootstrapHostedMemberContext,
} from "./context.ts";
import {
  executeHostedMailboxEvent,
} from "./events.ts";
import {
  isHostedAssistantAskCompletionPreemptedError,
} from "./events/assistant-ask-completion-errors.ts";
import type {
  HostedLegacyUsageReferralAuthorityClassification,
} from "./events/assistant-notification.ts";
import { readHostedMailboxImportState } from "./mailbox-state.ts";
import type {
  HostedMailboxItemImportOutcome,
  HostedMailboxResolvedImportItem,
} from "./mailbox-import.ts";
import type {
  HostedVaultShareProjectionOfferResult,
} from "./vault-share-projection.ts";
import {
  findHostedRunnableSystemMailboxItem,
  findNextHostedSystemMailboxQueueItem,
  isHostedGroupContextHandoffSystemMailboxItem,
  isHostedPlainDeviceSyncWakeHint,
  isHostedRetainedDeviceScheduledAdmission,
  mergeHostedSystemMailboxRollbackItems,
  projectHostedDeviceHintCoverage,
  projectHostedEligibleDeviceHintIds,
  selectHostedModelFreeSystemMailboxItems,
  projectHostedSystemMailboxRetainedDeviceWakeAdmission,
  readHostedSystemMailboxContinuationItemIds,
  readHostedSystemMailboxState,
  removeHostedSystemMailboxPendingItemIfCurrent,
  resolveHostedSystemMailboxNextWakeCandidate,
  resolveHostedSystemMailboxProgress,
  resolveHostedSystemMailboxWakeCandidates,
  usesHostedModelFreeSystemMailboxSelection,
  systemMailboxItemIsDue,
  updateHostedSystemMailboxPendingItem,
  updateHostedSystemMailboxState,
  type HostedSystemMailboxPendingItem,
  type HostedSystemMailboxRouteAction,
  type HostedSystemMailboxState,
  type HostedDeviceHintCoverage,
} from "./system-mailbox-state.ts";
import type {
  HostedDeviceSyncDirtyProcessedPostCheckpointRecord,
  HostedMailboxExecutionMetrics,
  HostedSystemMailboxPostCheckpointRecord,
  NormalizedHostedAssistantRuntimeConfig,
} from "./models.ts";
import {
  HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
  createHostedRuntimeWakeCandidate,
  selectHostedRuntimeWakeCandidate,
  type HostedRuntimeWakeCandidate,
} from "./wake-candidates.ts";
import {
  buildHostedRuntimeLogContextFields,
  type HostedRuntimeLogContext,
  writeHostedRuntimeLogBestEffort,
} from "./runtime-logs.ts";
import type { HostedBackgroundMaintenanceYieldReason } from "./background-maintenance-cancellation.ts";

const HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS = 60_000;
// A failing effect keeps the one-minute retry through its first ten attempts and
// ten minutes, the authority window of Assistant Ask completions and operator
// messages. After that it waits 15 minutes: during a Web outage a fixed minute
// woke one container 280 times in five hours.
const HOSTED_SYSTEM_MAILBOX_EXECUTION_FAST_RETRY_ATTEMPTS = 10;
const HOSTED_SYSTEM_MAILBOX_EXECUTION_FAST_RETRY_WINDOW_MS =
  HOSTED_EXECUTION_ASSISTANT_ASK_REQUEST_TTL_MS;
const HOSTED_SYSTEM_MAILBOX_EXECUTION_SLOW_RETRY_DELAY_MS = 15 * 60_000;
const HOSTED_VAULT_SHARE_PROJECTION_FAILED_ERROR_CODE =
  "HOSTED_VAULT_SHARE_PROJECTION_FAILED";
const HOSTED_GROUP_CONTEXT_HANDOFF_MAX_ATTEMPTS = 2;
const HOSTED_VAULT_SHARE_PROJECTION_DEFERRED_ERROR_CODE =
  "HOSTED_VAULT_SHARE_PROJECTION_DEFERRED";
const HOSTED_VAULT_SHARE_PROJECTION_DEFERRED_RETRY_MS = 5 * 60_000;
const HOSTED_VAULT_SHARE_PROJECTION_CONTINUE_ERROR_CODE =
  "HOSTED_VAULT_SHARE_PROJECTION_CONTINUE";
const HOSTED_VAULT_SHARE_PROJECTION_CONTINUE_RETRY_MS = 1_000;

export {
  resolveHostedSystemMailboxNextWakeAt,
  resolveHostedSystemMailboxNextWakeCandidate,
  resolveHostedSystemMailboxWakeCandidates,
} from "./system-mailbox-state.ts";
export type {
  HostedSystemMailboxPendingItem,
  HostedSystemMailboxRouteAction,
  HostedSystemMailboxState,
} from "./system-mailbox-state.ts";

type HostedSystemMailboxCodexConnectionFailure = {
  codexErrorInfo:
    | "httpConnectionFailed"
    | "responseStreamConnectionFailed"
    | "responseStreamDisconnected"
    | "responseTooManyFailedAttempts"
    | "unknown";
  codexErrorHttpStatusCode?: number;
};

export type HostedSystemMailboxCheckpointPreparation = (
  | {
      assistantNotificationValidationFailureReason?:
        HostedAssistantNotificationValidationFailureReason;
      attemptCount: number;
      codexConnectionFailure?: HostedSystemMailboxCodexConnectionFailure;
      errorCode: string | null;
      errorMessage: string | null;
      itemId: string;
      legacyUsageReferralAuthorityClassification:
        HostedLegacyUsageReferralAuthorityClassification | null;
      nextWakeAt: string;
      nextWakeReason: string | null;
      routeAction: HostedSystemMailboxRouteAction;
      status: "retryable_failed";
      wakeKind: HostedExecutionSystemWake["kind"];
    }
  | {
      item: HostedSystemMailboxPendingItem;
      itemId: string;
      status: "preempted";
    }
  | {
      item: HostedSystemMailboxPendingItem;
      itemId: string;
      metrics: HostedMailboxExecutionMetrics;
      status: "processed";
    }
  | {
      checkpointRequired: boolean;
      item: HostedSystemMailboxPendingItem;
      itemId: string;
      status: "recording";
    }) & { memberActionBatch?: readonly HostedSystemMailboxPendingItem[] };

type HostedSystemMailboxPreparationSelection =
  | {
      disposition: "attempt_limit" | "hint_transferred";
      item: HostedSystemMailboxPendingItem;
    }
  | {
      disposition: "prepared";
      item: HostedSystemMailboxPendingItem;
    };

export async function claimHostedSystemMailboxItem(input: {
  allowedRouteActions: readonly HostedSystemMailboxRouteAction[];
  itemId?: string | null;
  now?: () => string;
  vaultRoot: string;
}): Promise<HostedSystemMailboxPendingItem | null> {
  if (input.allowedRouteActions.length === 0) {
    return null;
  }
  const startedAt = (input.now ?? (() => new Date().toISOString()))();
  return await updateHostedSystemMailboxState(input.vaultRoot, (state) => {
    const firstAllowed = state.pending.find((item) =>
      input.allowedRouteActions.includes(item.routeAction)
      && (input.itemId == null || item.itemId === input.itemId)
    ) ?? null;
    if (!firstAllowed || firstAllowed.status === "recording") {
      return { result: null, state };
    }
    const pending = firstAllowed.status === "sending"
      ? firstAllowed
      : findNextHostedSystemMailboxQueueItem({
          allowedRouteActions: input.allowedRouteActions,
          now: startedAt,
          state: input.itemId == null
            ? state
            : {
                pending: state.pending.filter((item) =>
                  item.itemId === input.itemId
                ),
              },
        });
    if (!pending) {
      return { result: null, state };
    }
    const claimed: HostedSystemMailboxPendingItem = {
      ...pending,
      attemptCount: pending.attemptCount + 1,
      lastAttemptAt: startedAt,
      lastErrorCode: null,
      lastErrorMessage: null,
      nextAttemptAt: null,
      status: "sending",
    };
    return {
      result: claimed,
      state: {
        pending: state.pending.map((item) =>
          item.itemId === pending.itemId ? claimed : item
        ),
      },
    };
  });
}

export async function requeueClaimedHostedSystemMailboxItem(input: {
  error?: unknown;
  item: HostedSystemMailboxPendingItem;
  nextAttemptAt: string | null;
  vaultRoot: string;
}): Promise<boolean> {
  const normalized = input.error === undefined
    ? null
    : normalizeHostedSystemMailboxError(input.error);
  return await updateHostedSystemMailboxState(input.vaultRoot, (state) => {
    const current = state.pending.find((item) => item.itemId === input.item.itemId) ?? null;
    if (!current || !hostedSystemMailboxPendingItemsMatchForClaim(current, input.item)) {
      return { result: false, state };
    }
    const requeued: HostedSystemMailboxPendingItem = {
      ...input.item,
      lastErrorCode: normalized?.code ?? null,
      lastErrorMessage: normalized?.message ?? null,
      nextAttemptAt: input.nextAttemptAt,
      status: "pending",
    };
    return {
      result: true,
      state: {
        pending: state.pending.map((item) =>
          item.itemId === input.item.itemId ? requeued : item
        ),
      },
    };
  });
}

export type HostedSystemMailboxRuntime = Pick<
  NormalizedHostedAssistantRuntimeConfig,
  "commitTimeoutMs" | "forwardedEnv" | "platform" | "platformEnv" | "resolvedConfig" | "userEnv"
> & Partial<Pick<NormalizedHostedAssistantRuntimeConfig, "parserToolchain">>;

interface HostedSystemMailboxPostCheckpointRecordResult {
  retryChangeProof?: true;
  newerRevisionPending: boolean;
  nextWakeAt: string | null;
  recorded: number;
  stillDirty: boolean;
}

export async function enqueueHostedSystemMailboxItem(input: {
  item: HostedMailboxResolvedImportItem;
  vaultRoot: string;
  wake: HostedExecutionSystemWake;
}): Promise<HostedMailboxItemImportOutcome> {
  const routedAction = readHostedSystemMailboxRouteAction(input.item);
  const routeAction =
    routedAction === "apply-member-activation"
      && input.wake.kind === "member.activated"
      && input.wake.initialGroupRoomModelMarkdown
      && input.wake.signupWelcome === null
      ? "initialize-group-room-model"
      : routedAction;
  if (!routeAction) {
    return {
      reasonCode: "system_mailbox.unsupported_route",
      status: "deferred",
    };
  }

  if (
    (
      routeAction === "apply-member-activation"
      || routeAction === "initialize-group-room-model"
    )
    && input.wake.kind === "member.activated"
  ) {
    await bootstrapHostedMemberContext(input.vaultRoot, input.wake);
  }
  const nextItem: HostedSystemMailboxPendingItem = {
    attemptCount: 0,
    itemId: input.item.item.id,
    lastAttemptAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    mailboxDedupeKey: input.item.item.dedupeKey,
    mailboxLaneSeq: input.item.item.laneSeq,
    nextAttemptAt: null,
    occurredAt: input.item.item.occurredAt,
    postCheckpointRecord: null,
    preferenceCausalSeq: routeAction === "apply-member-preferences"
      ? (input.item.item.causalSeq ?? null)
      : null,
    requestId: input.item.payload.requestId ?? null,
    routeAction,
    status: "pending",
    wake: input.wake,
  };
  await updateHostedSystemMailboxState(input.vaultRoot, async (state) => {
    const queued = { pending: upsertHostedSystemMailboxPendingItem(state.pending, nextItem) };
    if (nextItem.wake.kind !== "device-sync.wake"
      || nextItem.wake.reason !== "reconcile_due"
      || !isHostedPlainDeviceSyncWakeHint(nextItem)) return queued;

    const continuationItemIds = await readHostedSystemMailboxContinuationItemIds({
      state: queued, vaultRoot: input.vaultRoot,
    });
    if (continuationItemIds.size === 0) return queued;
    // A recording continuation already owns its retained jobs and cadence.
    // Transfer only redundant schedules; preserve the exact completion record
    // until its ordinary post-checkpoint publication succeeds.
    return retireHostedCoveredDeviceHints({
      continuationItemIds,
      coverage: projectHostedDeviceHintCoverage({
        now: new Date().toISOString(),
        pending: queued.pending.map(projectHostedDeviceScheduleImportOwner),
      }),
      eligibleItemIds: new Set([nextItem.itemId]),
      state: queued,
    }).state;
  });

  return {
    reasonCode: "system_mailbox.queued",
    status: "imported",
  };
}

function projectHostedDeviceScheduleImportOwner(
  item: HostedSystemMailboxPendingItem,
): HostedSystemMailboxPendingItem {
  const record = item.postCheckpointRecord;
  if (item.deviceSyncContinuationOwner !== true
    || item.status !== "recording"
    || item.wake.kind !== "device-sync.wake"
    || record?.kind !== "device-sync.dirty-processed-batch"
    || !record.retainMailboxItemUntil) return item;
  const wake = record.retainedWake;
  if (wake?.kind !== "device-sync.wake"
    || wake.eventId !== item.wake.eventId
    || wake.userId !== item.wake.userId
    || wake.connectionId !== item.wake.connectionId
    || wake.provider !== item.wake.provider
    || wake.expectedConnectedAt !== item.wake.expectedConnectedAt
    || !wake.hint?.jobs?.length) return item;
  // This is a coverage-only view, never a mutation or execution admission.
  return { ...item, status: "pending", postCheckpointRecord: null,
    nextAttemptAt: record.retainMailboxItemUntil, wake };
}

async function resolveAssistantAskCompletionCutoff(
  cutoff: string | null | undefined | (() => Promise<string | null>),
): Promise<string | null> {
  return (typeof cutoff === "function" ? await cutoff() : cutoff) ?? null;
}

type MailboxPreparationInput = {
  batchMemberActions?: boolean;
  assistantExecutionBlocked?: boolean;
  pendingOnly?: boolean;
  excludedRouteActions?: readonly HostedSystemMailboxRouteAction[];
  allowedMailboxDedupeKeyPrefixes?: readonly string[] | null;
  allowedRouteActions?: readonly HostedSystemMailboxRouteAction[] | null;
  allowedWakeKinds?: readonly HostedExecutionSystemWake["kind"][] | null;
  assistantAskCompletionOccurredBefore?: string | null | (() => Promise<string | null>);
  executionContext?: AssistantExecutionContext | null;
  now?: () => string;
  operatorHomeRoot?: string | null;
  runtimeLogContext?: HostedRuntimeLogContext | null;
  runtime: HostedSystemMailboxRuntime;
  runtimeEnv: Readonly<Record<string, string>>;
  retainProcessedItemUntilRecorded?: boolean;
  signal?: AbortSignal | null;
  shouldYieldDeviceImportPreparation?: (() => boolean) | null;
  shouldYieldBackgroundMaintenance?: (() => boolean) | null;
  backgroundMaintenanceYieldReason?: HostedBackgroundMaintenanceYieldReason;
  vaultRoot: string;
};

type MemberActionSuccessor = { previousId: string; itemId: string };

export async function prepareHostedSystemMailboxItemForCheckpoint(
  input: MailboxPreparationInput,
): Promise<HostedSystemMailboxCheckpointPreparation | null> {
  // Freeze this pass at the queue already on disk. New arrivals get another
  // turn; an active producer cannot postpone this group's durable save.
  const { pending } = await readHostedSystemMailboxState(input.vaultRoot);
  const staged = new Set<string>();
  const matchesSelection = createPreparationSelection(input, staged);
  if (!pending.some(matchesSelection)) return null;
  const first = await prepareOneSystemMailboxItem(input, matchesSelection, null);
  if (!input.batchMemberActions || !isPreparedMemberAction(first)) return first;
  const start = pending.findIndex((item) => item.itemId === first.itemId);
  if (start < 0) return first;
  const batch = [first.item];
  for (let i = start + 1; i < pending.length; i++) {
    const candidate = pending[i]!;
    if (candidate.wake.kind !== "member.action.requested" || input.shouldYieldBackgroundMaintenance?.()) break;
    input.signal?.throwIfAborted();
    const previousId = pending[i - 1]!.itemId;
    staged.add(previousId);
    const next = await prepareOneSystemMailboxItem(input, matchesSelection, { previousId, itemId: candidate.itemId });
    if (!isPreparedMemberAction(next)) break;
    batch.push(next.item);
  }
  return batch.length > 1 ? { ...first, memberActionBatch: batch } : first;
}

function isPreparedMemberAction(value: HostedSystemMailboxCheckpointPreparation | null): value is Extract<
  HostedSystemMailboxCheckpointPreparation, { status: "processed" | "recording" }
> {
  return (value?.status === "processed" || value?.status === "recording")
    && value.item.wake.kind === "member.action.requested"
    && value.item.mailboxLaneSeq !== null
    && value.item.postCheckpointRecord?.kind === "member-action.outcome-recorded";
}

function mayClaimNextBatchItem(
  successor: MemberActionSuccessor | null,
  state: HostedSystemMailboxState,
  selected: HostedSystemMailboxPendingItem | null | undefined,
  input: MailboxPreparationInput,
): boolean {
  if (!successor) return true;
  if (
    input.shouldYieldBackgroundMaintenance?.()
    || selected?.wake.kind !== "member.action.requested"
    || selected.itemId !== successor.itemId
    || selected.mailboxLaneSeq === null
    || (selected.status !== "pending" && !(selected.status === "recording"
      && selected.postCheckpointRecord?.kind === "member-action.outcome-recorded"))
  ) return false;
  const index = state.pending.findIndex((item) => item.itemId === successor.previousId);
  return index >= 0 && state.pending[index + 1]?.itemId === selected.itemId;
}

function createPreparationSelection(
  input: MailboxPreparationInput,
  staged: ReadonlySet<string>,
) {
  return (item: HostedSystemMailboxPendingItem) =>
    !staged.has(item.itemId)
    && !input.excludedRouteActions?.includes(item.routeAction)
    && (input.allowedRouteActions?.includes(item.routeAction)
      ?? item.routeAction !== "run-assistant-ask")
    && (input.allowedMailboxDedupeKeyPrefixes == null
      || input.allowedMailboxDedupeKeyPrefixes.some((prefix) =>
        item.mailboxDedupeKey.startsWith(prefix)))
    && (input.allowedWakeKinds == null
      || input.allowedWakeKinds.includes(item.wake.kind));
}

async function prepareOneSystemMailboxItem(
  input: MailboxPreparationInput,
  matchesSelection: (item: HostedSystemMailboxPendingItem) => boolean,
  successor: MemberActionSuccessor | null,
): Promise<HostedSystemMailboxCheckpointPreparation | null> {
  const startedAt = (input.now ?? (() => new Date().toISOString()))();
  const hasAssistantAskCompletionCutoff = Object.hasOwn(
    input,
    "assistantAskCompletionOccurredBefore",
  );
  // Resolve conversation chronology only for a nonempty selection, and keep
  // those input-file reads outside the shared write critical section.
  const assistantAskCompletionOccurredBefore = await resolveAssistantAskCompletionCutoff(
    input.assistantAskCompletionOccurredBefore,
  );
  const selection = await updateHostedSystemMailboxState<
    HostedSystemMailboxPreparationSelection | null
  >(
    input.vaultRoot,
    async (state) => {
      if (input.pendingOnly && state.pending.some((item) =>
        item.status === "sending" && input.allowedRouteActions?.includes(item.routeAction)
      )) {
        return { result: null, write: false };
      }
      const admissionState =
        projectHostedSystemMailboxRetainedDeviceWakeAdmission({
          now: startedAt,
          state,
        });
      const candidates = admissionState.pending.filter(matchesSelection);
      const eligibleItemIds = new Set(candidates.filter((item) =>
        item.wake.kind !== "assistant.ask.completed"
        || !hasAssistantAskCompletionCutoff
        || (assistantAskCompletionOccurredBefore !== null
          && hostedSystemMailboxTimestampPrecedes(
            item.occurredAt, assistantAskCompletionOccurredBefore,
          ))
      ).map((item) => item.itemId));
      if (eligibleItemIds.size === 0) {
        return { result: null, write: false };
      }
      const continuationItemIds = await readHostedSystemMailboxContinuationItemIds({
        state, vaultRoot: input.vaultRoot,
      });
      const modelFreeProjectedState =
        usesHostedModelFreeSystemMailboxSelection({
          allowedRouteActions: input.allowedRouteActions ?? null,
          allowedWakeKinds: input.allowedWakeKinds ?? null,
        })
          ? selectHostedModelFreeSystemMailboxItems(admissionState, input.assistantExecutionBlocked)
          : admissionState;
      const selectionState = {
        pending: modelFreeProjectedState.pending.filter((item) =>
          eligibleItemIds.has(item.itemId)
        ),
      };
      const coverage = projectHostedDeviceHintCoverage({ eligibleItemIds, now: startedAt, pending: state.pending });
      const eligibleDeviceHintIds = projectHostedEligibleDeviceHintIds({ eligibleItemIds, now: startedAt, state });
      const pending = findHostedRunnableSystemMailboxItem({
        allowedRouteActions: input.allowedRouteActions ?? null,
        pendingOnly: input.pendingOnly,
        continuationItemIds, coverage, eligibleDeviceHintIds,
        now: startedAt,
        state: selectionState,
      });
      if (!mayClaimNextBatchItem(successor, state, pending, input)) {
        return { result: null, write: false };
      }
      if (!pending) {
        const compacted = retireHostedCoveredDeviceHints({
          continuationItemIds,
          coverage,
          eligibleItemIds,
          state,
        });
        if (!compacted.retired) {
          return { result: null, write: false };
        }
        return {
          result: { disposition: "hint_transferred", item: compacted.retired },
          state: compacted.state,
        };
      }

      if (shouldResumeHostedBrowserVaultRecordingItemReadOnly(pending)) {
        return {
          result: {
            disposition: "prepared",
            item: pending,
          },
          write: false,
        };
      }

      const admittedWake = coverage.get(pending.itemId)?.admittedWake;
      const collapsed = collapseConsecutiveHostedBrowserVaultRefreshItems({
        pending: state.pending.filter((item) => !coverage.get(pending.itemId)?.coveredHintIds.has(item.itemId)),
        selected: admittedWake ? { ...pending, wake: admittedWake } : pending,
      });

      if (
        collapsed.selected.status !== "recording"
        && isHostedGroupContextHandoffSystemMailboxItem(collapsed.selected)
        && collapsed.selected.attemptCount
          >= HOSTED_GROUP_CONTEXT_HANDOFF_MAX_ATTEMPTS
      ) {
        return {
          result: {
            disposition: "attempt_limit",
            item: collapsed.selected,
          },
          state: {
            pending: collapsed.pending.filter((item) =>
              item.itemId !== collapsed.selected.itemId
            ),
          },
        };
      }

      const nextItem: HostedSystemMailboxPendingItem = {
        ...collapsed.selected,
        ...resolveHostedSystemMailboxClaimConsecutiveFailureCount(collapsed.selected),
        attemptCount: collapsed.selected.attemptCount + 1,
        lastAttemptAt: startedAt,
        lastErrorCode: null,
        lastErrorMessage: null,
        nextAttemptAt: null,
        status: collapsed.selected.status === "recording"
          ? "recording"
          : "sending",
      };
      return {
        result: {
          disposition: "prepared",
          item: nextItem,
        },
        state: {
          pending: collapsed.pending.map((item) =>
            item.itemId === collapsed.selected.itemId ? nextItem : item
          ),
        },
      };
    },
  );
  if (!selection) {
    return null;
  }

  const prepared = selection.item;
  if (selection.disposition !== "prepared") {
    return {
      item: prepared,
      itemId: prepared.itemId,
      metrics: createHostedSystemMailboxTerminalMetrics(selection.disposition),
      status: "processed",
    };
  }

  if (prepared.status === "recording") {
    return {
      checkpointRequired: !shouldResumeHostedBrowserVaultRecordingItemReadOnly(
        prepared,
      ),
      item: prepared,
      itemId: prepared.itemId,
      status: "recording",
    };
  }

  try {
    if (shouldPreemptHostedBackgroundSystemMailboxItem(input, prepared)) {
      return await retainHostedSystemMailboxPreparedItemAfterForegroundPreemption({
        prepared,
        vaultRoot: input.vaultRoot,
      });
    }
    const metrics = await executePendingHostedSystemMailboxItem({
      executionContext: input.executionContext ?? null,
      operatorHomeRoot: input.operatorHomeRoot ?? undefined,
      pendingItem: prepared,
      runtime: input.runtime,
      runtimeLogContext: input.runtimeLogContext ?? null,
      runtimeEnv: input.runtimeEnv,
      signal: input.signal ?? null,
      shouldYieldDeviceImportPreparation: input.shouldYieldDeviceImportPreparation,
      shouldYieldBackgroundMaintenance: input.shouldYieldBackgroundMaintenance ?? null,
      backgroundMaintenanceYieldReason: input.backgroundMaintenanceYieldReason,
      vaultRoot: input.vaultRoot,
    });
    if (
      retainsHostedYieldedSystemPass(prepared.routeAction)
      && metrics.backgroundMaintenanceYielded === true
      && metrics.postCheckpointRecord == null
      && metrics.nextWakeAt !== null
    ) {
      return await retainHostedSystemMailboxPreparedItemAfterForegroundPreemption({
        nextAttemptAt: metrics.nextWakeAt,
        prepared: withoutConsecutiveFailureCount(prepared),
        vaultRoot: input.vaultRoot,
      });
    }
    const postCheckpointRecord = metrics.postCheckpointRecord ?? null;
    if (postCheckpointRecord || input.retainProcessedItemUntilRecorded === true) {
      const processedItem: HostedSystemMailboxPendingItem = {
        ...withoutConsecutiveFailureCount(prepared),
        postCheckpointRecord,
        status: "recording",
      };
      await updateHostedSystemMailboxPendingItem({
        item: processedItem,
        vaultRoot: input.vaultRoot,
      });
      return {
        item: processedItem,
        itemId: prepared.itemId,
        metrics,
        status: "processed",
      };
    } else {
      await removeHostedSystemMailboxPendingItemIfCurrent({
        item: prepared,
        vaultRoot: input.vaultRoot,
      });
    }
    return {
      item: withoutConsecutiveFailureCount(prepared),
      itemId: prepared.itemId,
      metrics,
      status: "processed",
    };
  } catch (error) {
    if (
      isHostedAssistantAskCompletionPreemptedError(error)
      && input.shouldYieldBackgroundMaintenance?.() === true
    ) {
      return await retainHostedSystemMailboxPreparedItemAfterForegroundPreemption({
        prepared,
        vaultRoot: input.vaultRoot,
      });
    }
    const normalized = normalizeHostedSystemMailboxError(error);
    if (
      shouldStopHostedGroupContextHandoffRetry({
        error,
        item: prepared,
      })
    ) {
      await removeHostedSystemMailboxPendingItemIfCurrent({
        item: prepared,
        vaultRoot: input.vaultRoot,
      });
      return {
        item: prepared,
        itemId: prepared.itemId,
        metrics: createHostedSystemMailboxTerminalMetrics(),
        status: "processed",
      };
    }
    const failedItem = buildHostedSystemMailboxRetryableFailureItem({
      error,
      normalized,
      prepared,
      startedAt,
    });
    const nextWakeAt = failedItem.nextAttemptAt!;
    await writeHostedBackgroundPreparationFailureLog({
      error,
      item: failedItem,
      runtime: input.runtime,
      runtimeLogContext: input.runtimeLogContext,
    });
    await updateHostedSystemMailboxPendingItem({
      item: failedItem,
      vaultRoot: input.vaultRoot,
    });
    const legacyUsageReferralAuthorityClassification =
      prepared.wake.kind === "assistant.notification.requested"
        ? (await import("./events/assistant-notification.ts"))
          .classifyLegacyHostedUsageReferralDirectLinqAuthority({
            executionContext:
              input.executionContext
              ?? buildHostedSystemMailboxExecutionContext({
                runtime: input.runtime,
                wake: prepared.wake,
              }),
            mailboxDedupeKey: prepared.mailboxDedupeKey,
            wake: prepared.wake,
          })
        : null;
    const assistantNotificationValidationFailureReason =
      prepared.wake.kind === "assistant.notification.requested"
      && normalized.code === "ASSISTANT_NOTIFICATION_INVALID_RESPONSE"
        ? readHostedAssistantNotificationValidationFailureReason(error)
        : null;
    return {
      ...(assistantNotificationValidationFailureReason
        ? { assistantNotificationValidationFailureReason }
        : {}),
      attemptCount: prepared.attemptCount,
      codexConnectionFailure: readHostedSystemMailboxCodexConnectionFailure(
        error,
        normalized.code,
      ),
      errorCode: normalized.code,
      errorMessage: normalized.message,
      itemId: prepared.itemId,
      legacyUsageReferralAuthorityClassification,
      nextWakeAt,
      nextWakeReason: resolveHostedSystemMailboxPreparedItemRetryWakeReason(prepared),
      routeAction: prepared.routeAction,
      status: "retryable_failed",
      wakeKind: prepared.wake.kind,
    };
  }
}

export function resolveHostedBrowserVaultRefreshAttempt(
  item: HostedSystemMailboxPendingItem,
): "initial" | "retry" | null {
  if (
    item.status !== "recording"
    || item.postCheckpointRecord !== null
    || item.routeAction !== "apply-runtime-control-request"
    || item.wake.kind !== "runtime.browser-vault-refresh-requested"
  ) {
    return null;
  }
  // Projection backoff is the only other writer of nextAttemptAt for this
  // exact retained item; its existing error code keeps timeout ownership distinct.
  return item.nextAttemptAt !== null
      && item.lastErrorCode !== HOSTED_VAULT_SHARE_PROJECTION_FAILED_ERROR_CODE
    ? "retry"
    : "initial";
}

function readHostedAssistantNotificationValidationFailureReason(
  error: unknown,
): HostedAssistantNotificationValidationFailureReason | null {
  const reason = extractHostedAssistantNotificationRedactedDetails(error)
    ?.assistantNotificationValidationFailureReason;
  return isHostedAssistantNotificationValidationFailureReason(reason)
    ? reason
    : null;
}

function shouldResumeHostedBrowserVaultRecordingItemReadOnly(
  item: HostedSystemMailboxPendingItem,
): boolean {
  return resolveHostedBrowserVaultRefreshAttempt(item) !== null
    || (
      item.status === "recording"
      && item.postCheckpointRecord === null
      && item.routeAction === "run-device-sync-wake"
    );
}

function shouldStopHostedGroupContextHandoffRetry(input: {
  error: unknown;
  item: HostedSystemMailboxPendingItem;
}): boolean {
  if (!isHostedGroupContextHandoffSystemMailboxItem(input.item)) {
    return false;
  }
  return input.item.attemptCount >= HOSTED_GROUP_CONTEXT_HANDOFF_MAX_ATTEMPTS
    || readHostedSystemMailboxErrorRetryable(input.error) === false;
}

function readHostedSystemMailboxErrorRetryable(error: unknown): boolean | null {
  if (!error || typeof error !== "object") {
    return null;
  }
  if ("retryable" in error && typeof error.retryable === "boolean") {
    return error.retryable;
  }
  if (
    "context" in error
    && error.context
    && typeof error.context === "object"
    && "retryable" in error.context
    && typeof error.context.retryable === "boolean"
  ) {
    return error.context.retryable;
  }
  return null;
}

function createHostedSystemMailboxTerminalMetrics(
  disposition: "attempt_limit" | "hint_transferred" = "attempt_limit",
): HostedMailboxExecutionMetrics {
  return {
    ...(disposition === "hint_transferred" ? { systemProgressed: true } : {}),
    bootstrapResult: null,
    conversationMetrics: null,
    deliveryIntentIds: [],
    mailboxLane: disposition === "hint_transferred" ? "device-sync" : "assistant-notification",
    nextWakeAt: null,
    postCheckpointRecord: null,
    redactedLogEntries: [],
  };
}

function resolveHostedSystemMailboxPreparedItemRetryWakeReason(
  item: HostedSystemMailboxPendingItem,
): string | null {
  return item.routeAction === "run-device-sync-wake"
    ? HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON
    : null;
}

const HOSTED_RESUMABLE_BACKGROUND_SYSTEM_ACTIONS: ReadonlySet<HostedSystemMailboxRouteAction> = new Set([
  "run-device-sync-wake",
  "apply-clinical-enrichment",
  "apply-member-activation",
]);

function isHostedResumableBackgroundSystemAction(action: HostedSystemMailboxRouteAction): boolean {
  return HOSTED_RESUMABLE_BACKGROUND_SYSTEM_ACTIONS.has(action);
}

// Clinical retrieval also resumes from its own saved cursor, but its real
// failures keep the ordinary retry backoff.
function retainsHostedYieldedSystemPass(action: HostedSystemMailboxRouteAction): boolean {
  return isHostedResumableBackgroundSystemAction(action) || action === "run-clinical-records-sync";
}

function shouldPreemptHostedBackgroundSystemMailboxItem(
  input: { shouldYieldBackgroundMaintenance?: (() => boolean) | null },
  item: HostedSystemMailboxPendingItem,
): boolean {
  return isHostedResumableBackgroundSystemAction(item.routeAction)
    && input.shouldYieldBackgroundMaintenance?.() === true;
}

async function retainHostedSystemMailboxPreparedItemAfterForegroundPreemption(input: {
  nextAttemptAt?: string | null;
  prepared: HostedSystemMailboxPendingItem;
  vaultRoot: string;
}): Promise<Extract<HostedSystemMailboxCheckpointPreparation, { status: "preempted" }>> {
  const retainedItem: HostedSystemMailboxPendingItem = {
    ...input.prepared,
    lastErrorCode: null,
    lastErrorMessage: null,
    nextAttemptAt: input.nextAttemptAt ?? null,
    status: "pending",
  };
  await retainHostedSystemMailboxItemAfterForegroundPreemption({
    item: retainedItem,
    vaultRoot: input.vaultRoot,
  });
  return {
    item: retainedItem,
    itemId: input.prepared.itemId,
    status: "preempted",
  };
}

/** Retire hints covered by durable retained owners; never execute new work. */
export async function retireHostedCoveredDeviceHintsAfterImport(input: {
  now: string;
  vaultRoot: string;
}): Promise<void> {
  await updateHostedSystemMailboxState(input.vaultRoot, async (state) => {
    const continuationItemIds = await readHostedSystemMailboxContinuationItemIds({
      state, vaultRoot: input.vaultRoot,
    });
    const compacted = retireHostedCoveredDeviceHints({
      continuationItemIds,
      coverage: projectHostedDeviceHintCoverage({ now: input.now, pending: state.pending }),
      eligibleItemIds: new Set(state.pending.map((item) => item.itemId)),
      state,
    });
    return compacted.retired ? compacted.state : { result: undefined, write: false };
  });
}

function retireHostedCoveredDeviceHints(input: {
  continuationItemIds: ReadonlySet<string>;
  coverage: ReadonlyMap<string, HostedDeviceHintCoverage>;
  eligibleItemIds: ReadonlySet<string>;
  state: HostedSystemMailboxState;
}): { retired: HostedSystemMailboxPendingItem | null; state: HostedSystemMailboxState } {
  const retiredIds = new Set<string>();
  for (const ownerId of input.continuationItemIds) {
    for (const id of input.coverage.get(ownerId)?.retirableHintIds ?? []) {
      if (input.eligibleItemIds.has(id)) retiredIds.add(id);
    }
  }
  return {
    retired: input.state.pending.find((item) => retiredIds.has(item.itemId)) ?? null,
    state: { pending: input.state.pending.filter((item) => !retiredIds.has(item.itemId)) },
  };
}

function collapseConsecutiveHostedBrowserVaultRefreshItems(input: {
  pending: readonly HostedSystemMailboxPendingItem[];
  selected: HostedSystemMailboxPendingItem;
}): {
  pending: HostedSystemMailboxPendingItem[];
  selected: HostedSystemMailboxPendingItem;
} {
  // Each Browser Vault refresh control row requests the same invocation-local
  // idempotent intent. Compact only the pristine sequence-adjacent suffix that
  // ordinary mailbox selection already admitted. The last row remains as the
  // representative, so handled-through stays at representative - 1 until the
  // intent is durably consumed; retries and foreground preemption retain it.
  const selectedIndex = input.pending.findIndex((item) =>
    item.itemId === input.selected.itemId
  );
  const selectedSeq = readCollapsibleHostedBrowserVaultRefreshSeq(
    input.selected,
  );
  if (selectedIndex < 0 || selectedSeq === null) {
    return {
      pending: [...input.pending],
      selected: input.selected,
    };
  }

  let lastIndex = selectedIndex;
  let lastSeq = selectedSeq;
  while (lastIndex + 1 < input.pending.length) {
    const candidate = input.pending[lastIndex + 1];
    if (!candidate) {
      break;
    }
    const candidateSeq = readCollapsibleHostedBrowserVaultRefreshSeq(candidate);
    if (candidateSeq === null || candidateSeq !== lastSeq + 1n) {
      break;
    }
    lastIndex += 1;
    lastSeq = candidateSeq;
  }

  if (lastIndex === selectedIndex) {
    return {
      pending: [...input.pending],
      selected: input.selected,
    };
  }

  const representative = input.pending[lastIndex];
  if (!representative) {
    throw new Error("Collapsed Browser Vault refresh representative is missing.");
  }
  return {
    pending: [
      ...input.pending.slice(0, selectedIndex),
      representative,
      ...input.pending.slice(lastIndex + 1),
    ],
    selected: representative,
  };
}

function readCollapsibleHostedBrowserVaultRefreshSeq(
  item: HostedSystemMailboxPendingItem,
): bigint | null {
  if (
    item.wake.kind !== "runtime.browser-vault-refresh-requested"
    || item.routeAction !== "apply-runtime-control-request"
    || item.status !== "pending"
    || item.attemptCount !== 0
    || item.lastAttemptAt !== null
    || item.lastErrorCode !== null
    || item.lastErrorMessage !== null
    || item.nextAttemptAt !== null
    || item.postCheckpointRecord !== null
    || item.mailboxLaneSeq === null
    || !/^[1-9]\d*$/u.test(item.mailboxLaneSeq)
  ) {
    return null;
  }
  return BigInt(item.mailboxLaneSeq);
}

function hostedSystemMailboxTimestampPrecedes(
  occurredAt: string,
  beforeAt: string,
): boolean {
  const occurredAtMs = Date.parse(occurredAt);
  const beforeAtMs = Date.parse(beforeAt);
  return Number.isFinite(occurredAtMs)
    && Number.isFinite(beforeAtMs)
    && occurredAtMs < beforeAtMs;
}

export async function retainHostedSystemMailboxItemAfterForegroundPreemption(input: {
  item: HostedSystemMailboxPendingItem;
  vaultRoot: string;
}): Promise<void> {
  if (input.item.postCheckpointRecord) {
    throw new TypeError(
      "A system-mailbox item with a post-checkpoint record cannot be retained as pending.",
    );
  }
  await updateHostedSystemMailboxState(input.vaultRoot, (state) => ({
    pending: upsertHostedSystemMailboxPendingItem(state.pending, {
      ...input.item,
      status: "pending",
    }),
  }));
}

function upsertHostedSystemMailboxPendingItem(
  pending: readonly HostedSystemMailboxPendingItem[],
  nextItem: HostedSystemMailboxPendingItem,
): HostedSystemMailboxPendingItem[] {
  const next: HostedSystemMailboxPendingItem[] = [];
  let inserted = false;

  for (const item of pending) {
    if (item.itemId === nextItem.itemId) {
      next.push(nextItem);
      inserted = true;
      continue;
    }
    next.push(item);
  }

  if (!inserted) {
    next.push(nextItem);
  }
  return next;
}

export function resolveHostedDeviceSyncCompletionRecordInput(input: {
  item: HostedSystemMailboxPendingItem;
  preparation: HostedSystemMailboxCheckpointPreparation | null;
}): { deviceSyncCompletionAcceptedInCurrentAdmission?: true; deviceSyncCompletionReplayed?: true } {
  const checkpointedWake = resolveHostedDeviceSyncCheckpointedWake(input.item);
  // A restored completion-only fence already proves all imported work durable.
  // Publishing it rechecks the connection epoch/version and advances cadence
  // monotonically; replay must not create another identical recording journal.
  if (input.preparation?.status === "recording") {
    return {
      deviceSyncCompletionReplayed: true,
      ...(checkpointedWake && isHostedDeviceSyncCompletionFenceWake(checkpointedWake)
        ? { deviceSyncCompletionAcceptedInCurrentAdmission: true as const } : {}),
    };
  }
  if (
    input.preparation?.status !== "processed"
    || input.preparation.metrics.backgroundMaintenanceYielded === true
    || input.preparation.item.itemId !== input.item.itemId
    || input.item.routeAction !== "run-device-sync-wake"
  ) {
    return {};
  }
  return { deviceSyncCompletionAcceptedInCurrentAdmission: true };
}

const MEMBER_ACTION_RECEIPT_CONCURRENCY = 4;

async function forEachMemberActionReceipt(
  items: readonly HostedSystemMailboxPendingItem[],
  visit: (item: HostedSystemMailboxPendingItem) => Promise<void>,
  signal?: AbortSignal | null,
  shouldYield?: () => boolean,
): Promise<void> {
  for (let i = 0; i < items.length; i += MEMBER_ACTION_RECEIPT_CONCURRENCY) {
    signal?.throwIfAborted();
    if (shouldYield?.()) return;
    const group = items.slice(i, i + MEMBER_ACTION_RECEIPT_CONCURRENCY);
    const results = await Promise.allSettled(group.map(visit));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}

// Only the external receipts overlap. Vault mutations have already run in
// order and the shared snapshot contains every exact outcome for replay.
export async function recordHostedMemberActionBatch(input: {
  items: readonly HostedSystemMailboxPendingItem[];
  assistantExecutionBlocked?: boolean;
  runtime: HostedSystemMailboxRuntime;
  signal?: AbortSignal | null;
  vaultRoot: string;
  alreadyPublished?: ReadonlySet<string>;
}) {
  await forEachMemberActionReceipt(input.items, async (item) => {
    if (input.alreadyPublished?.has(item.itemId)) {
      await removeHostedSystemMailboxPendingItemIfCurrent({ item, vaultRoot: input.vaultRoot });
      return;
    }
    await recordHostedSystemMailboxItemAfterCheckpoint({ ...input, item });
  }, input.signal);
  const state = await readHostedSystemMailboxState(input.vaultRoot);
  const imported = await readHostedMailboxImportState({ vaultRoot: input.vaultRoot });
  const { handledThroughSeq } = resolveHostedSystemMailboxProgress({
    state, importedSeq: imported.watermarks.system,
  });
  const { next } = await resolveHostedSystemMailboxWakeCandidates({ ...input, state });
  return {
    nextWakeAt: next.at,
    nextWakeReason: next.reason,
    // Only a handled prefix can prove that all journals in the snapshot are
    // retired. Persist a partial failure or a pinned frontier in the usual way.
    requiresFollowUpCheckpoint: input.items.some((item) =>
      item.mailboxLaneSeq === null || BigInt(item.mailboxLaneSeq) > BigInt(handledThroughSeq)),
  };
}

export async function recordHostedSystemMailboxItemAfterCheckpoint(input: {
  assistantExecutionBlocked?: boolean;
  deviceSyncCompletionAcceptedInCurrentAdmission?: boolean;
  deviceSyncCompletionReplayed?: boolean;
  item: HostedSystemMailboxPendingItem;
  operatorHomeRoot?: string | null;
  runtime: HostedSystemMailboxRuntime;
  signal?: AbortSignal | null;
  vaultShareProjectionResult?: HostedVaultShareProjectionOfferResult;
  vaultRoot: string;
}): Promise<{
  deviceSyncWake?: HostedRuntimeWakeCandidate;
  errorCode?: string | null;
  errorMessage?: string | null;
  failed: number;
  nextWakeAt: string | null;
  nextWakeReason?: string | null;
  recorded: number;
}> {
  if (!input.item.postCheckpointRecord) return completeSystemMailboxItemWithoutRecord(input);

  try {
    const recordResult = await recordHostedSystemMailboxPostCheckpointRecord({
      operatorHomeRoot: input.operatorHomeRoot ?? null,
      record: input.item.postCheckpointRecord,
      runtime: input.runtime,
      signal: input.signal ?? null,
      vaultShareProjectionResult: input.vaultShareProjectionResult,
      vaultRoot: input.vaultRoot,
    });
    const resumed = await resumeWorkAfterCheckpoint(input, recordResult);
    if (resumed) return resumed;
    const completion = await finalizeHostedDeviceSyncMailboxAfterCheckpoint({
      acceptedInCurrentAdmission:
        input.deviceSyncCompletionAcceptedInCurrentAdmission === true,
      item: input.item,
      runtime: input.runtime,
      signal: input.signal,
      stillDirty: recordResult.stillDirty,
    });
    const { dirtyRemainderDiscovered, retainUntil } = resolveHostedDeviceSyncDirtyRemainderRetention({
      item: input.item,
      nextDirtyWakeAt: recordResult.nextWakeAt,
      retainUntil: completion.retainUntil,
      stillDirty: recordResult.stillDirty,
    });
    const immediateDirtyContinuationCanProgress = retainUntil !== null
      && recordResult.newerRevisionPending
      && hostedDeviceSyncRetainedWakeHasCapacity(input.item);
    if (retainUntil) {
      await retainHostedDeviceSyncSystemMailboxItem({
        acceptedInCurrentAdmission: input.deviceSyncCompletionReplayed !== true,
        dirtyRemainderDiscovered,
        immediateDirtyContinuationCanProgress,
        item: input.item,
        dirtyWakeAt: recordResult.nextWakeAt,
        nextAttemptAt: retainUntil,
        vaultRoot: input.vaultRoot,
      });
    } else {
      await removeHostedSystemMailboxPendingItemIfCurrent({
        completedDeviceSyncWake: completion.completedWake,
        item: input.item,
        vaultRoot: input.vaultRoot,
      });
    }
    await writeHostedDeviceSyncCheckpointRecordedLog({
      dirtyRemainderDiscovered,
      item: input.item,
      recordResult,
      retainUntil,
      runtime: input.runtime,
    });
    const deviceSyncWake = selectHostedRuntimeWakeCandidate([
      createHostedRuntimeWakeCandidate(
        retainUntil,
        HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
      ),
      createHostedRuntimeWakeCandidate(
        retainUntil === null || immediateDirtyContinuationCanProgress
          ? recordResult.nextWakeAt
          : null,
        HOSTED_DEVICE_SYNC_RECONCILE_WAKE_REASON,
      ),
    ]);
    const nextWake = selectHostedRuntimeWakeCandidate([
      await resolveHostedSystemMailboxNextWakeCandidate({ assistantExecutionBlocked: input.assistantExecutionBlocked, vaultRoot: input.vaultRoot }),
      deviceSyncWake,
    ]);
    return {
      deviceSyncWake: presentHostedRuntimeWakeCandidate(deviceSyncWake),
      failed: 0,
      nextWakeAt: nextWake.at,
      ...(nextWake.reason ? { nextWakeReason: nextWake.reason } : {}),
      recorded: recordResult.recorded,
    };
  } catch (error) {
    if (
      input.signal?.aborted
      && isHostedDeviceSyncDirtyPostCheckpointRecord(input.item.postCheckpointRecord)
    ) {
      throw input.signal.reason instanceof Error ? input.signal.reason : error;
    }
    const normalized = normalizeHostedSystemMailboxError(error);
    const retryMs = hostedSystemMailboxRecordRetryDelay(input.item.postCheckpointRecord, normalized.code);
    if (retryMs === null) {
      await removeHostedSystemMailboxPendingItemIfCurrent({ item: input.item, vaultRoot: input.vaultRoot });
      const nextWake = await resolveHostedSystemMailboxNextWakeCandidate({ assistantExecutionBlocked: input.assistantExecutionBlocked, vaultRoot: input.vaultRoot });
      return {
        errorCode: normalized.code,
        errorMessage: normalized.message,
        failed: 1,
        recorded: 0,
        nextWakeAt: nextWake.at,
        ...(nextWake.reason ? { nextWakeReason: nextWake.reason } : {}),
      };
    }
    const retryAt = new Date(Date.now() + retryMs).toISOString();
    await updateHostedSystemMailboxPendingItem({
      item: {
        ...input.item,
        lastErrorCode: normalized.code,
        lastErrorMessage: normalized.message,
        nextAttemptAt: retryAt,
        status: "recording",
      },
      vaultRoot: input.vaultRoot,
    });
    if (isHostedDeviceSyncDirtyPostCheckpointRecord(input.item.postCheckpointRecord)) {
      await writeHostedDeviceSyncDirtyAckPersistenceFailureLog({
        error,
        runtime: input.runtime,
      });
    }
    const nextWake = await resolveHostedSystemMailboxNextWakeCandidate({
      assistantExecutionBlocked: input.assistantExecutionBlocked,
      vaultRoot: input.vaultRoot,
    });
    const retryWake = nextWake.at ? nextWake : createHostedRuntimeWakeCandidate(
      retryAt,
      resolveHostedSystemMailboxPreparedItemRetryWakeReason(input.item),
    );
    return {
      errorCode: normalized.code,
      errorMessage: normalized.message,
      failed: 1,
      nextWakeAt: retryWake.at,
      nextWakeReason: retryWake.reason,
      recorded: 0,
    };
  }
}

export async function publishHostedMemberActionReceipts(input: {
  items: readonly HostedSystemMailboxPendingItem[];
  runtime: HostedSystemMailboxRuntime;
  signal: AbortSignal;
  shouldYield: () => boolean;
}): Promise<ReadonlySet<string>> {
  const published = new Set<string>();
  await forEachMemberActionReceipt(input.items, async (item) => {
    if (item.postCheckpointRecord?.kind !== "member-action.outcome-recorded") {
      throw new TypeError("Expected a checkpointed member-action receipt.");
    }
    try {
      await recordHostedSystemMailboxPostCheckpointRecord({
        operatorHomeRoot: null,
        record: item.postCheckpointRecord,
        runtime: input.runtime,
        signal: input.signal,
        vaultRoot: null,
      });
      published.add(item.itemId);
    } catch {
      // Cleanup retries an unconfirmed receipt with its original identity.
      input.signal.throwIfAborted();
    }
  }, input.signal, input.shouldYield);
  return published;
}

export async function deferHostedMemberActionAfterBrowserVaultFailure(input: {
  item: HostedSystemMailboxPendingItem;
  vaultRoot: string;
}): Promise<HostedRuntimeWakeCandidate | null> {
  if (input.item.postCheckpointRecord?.kind !== "member-action.outcome-recorded"
    || input.item.attemptCount >= 3) return null;
  const nextWakeAt = new Date(Date.now() + HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS).toISOString();
  await updateHostedSystemMailboxPendingItem({
    item: {
      ...input.item,
      lastErrorCode: "HOSTED_BROWSER_VAULT_REFRESH_FAILED",
      lastErrorMessage: "Browser Vault publication failed; retrying the checkpointed member action.",
      nextAttemptAt: nextWakeAt,
      status: "recording",
    },
    vaultRoot: input.vaultRoot,
  });
  return createHostedRuntimeWakeCandidate(
    nextWakeAt,
    resolveHostedSystemMailboxPreparedItemRetryWakeReason(input.item),
  );
}

function resolveHostedDeviceSyncDirtyRemainderRetention(input: {
  item: HostedSystemMailboxPendingItem;
  nextDirtyWakeAt: string | null;
  retainUntil: string | null;
  stillDirty: boolean;
}): { dirtyRemainderDiscovered: boolean; retainUntil: string | null } {
  // Ingress may advance after the pass drained its observed batch. Keep its
  // connection-scoped owner so the next pass can fetch the newly dirty work.
  const dirtyRemainderDiscovered = input.retainUntil === null
    && input.item.routeAction === "run-device-sync-wake"
    && input.item.wake.kind === "device-sync.wake"
    && input.item.wake.connectionId != null
    && input.stillDirty;
  return {
    dirtyRemainderDiscovered,
    retainUntil: input.retainUntil ?? (dirtyRemainderDiscovered
      ? input.nextDirtyWakeAt
        ?? new Date(Date.now() + HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS).toISOString()
      : null),
  };
}

async function writeHostedDeviceSyncCheckpointRecordedLog(input: {
  dirtyRemainderDiscovered: boolean;
  item: HostedSystemMailboxPendingItem;
  recordResult: {
    recorded: number;
    stillDirty: boolean;
    newerRevisionPending: boolean;
    nextWakeAt: string | null;
  };
  retainUntil: string | null;
  runtime: HostedSystemMailboxRuntime;
}): Promise<void> {
  if (input.item.routeAction === "run-device-sync-wake") {
    await writeHostedRuntimeLogBestEffort({
      platform: input.runtime.platform,
      entry: {
        component: "device-sync",
        eventCode: "device-sync.checkpoint_recorded",
        level: "info",
        phase: "checkpoint",
        mailboxLane: "system",
        mailboxSeqStart: input.item.mailboxLaneSeq,
        mailboxSeqEnd: input.item.mailboxLaneSeq,
        redactedJson: {
          dirtyAckRecordedCount: input.recordResult.recorded,
          stillDirty: input.recordResult.stillDirty,
          newerRevisionPending: input.recordResult.newerRevisionPending,
          retainedMailboxOwnerPresent: input.retainUntil !== null,
          dirtyRemainderDiscovered: input.dirtyRemainderDiscovered,
          nextWakeAtPresent: input.recordResult.nextWakeAt !== null,
        },
      },
    });
  }
}

function presentHostedRuntimeWakeCandidate(
  candidate: HostedRuntimeWakeCandidate,
): HostedRuntimeWakeCandidate | undefined {
  return candidate.at ? candidate : undefined;
}

function resolveHostedDeviceSyncMailboxRetentionAt(
  item: HostedSystemMailboxPendingItem,
): string | null {
  if (
    item.routeAction !== "run-device-sync-wake"
    || item.postCheckpointRecord?.kind !== "device-sync.dirty-processed-batch"
  ) {
    return null;
  }
  return item.postCheckpointRecord.retainMailboxItemUntil ?? null;
}

function resolveHostedDeviceSyncCheckpointedWake(
  item: HostedSystemMailboxPendingItem,
) {
  if (
    item.routeAction !== "run-device-sync-wake"
    || item.postCheckpointRecord?.kind !== "device-sync.dirty-processed-batch"
    || !item.postCheckpointRecord.retainedWake
    || item.postCheckpointRecord.retainedWake.kind !== "device-sync.wake"
    || ((item.postCheckpointRecord.retainedWake.hint?.jobs?.length ?? 0) === 0
      && !isHostedDeviceSyncCompletionFenceWake(item.postCheckpointRecord.retainedWake))
  ) {
    return null;
  }
  return item.postCheckpointRecord.retainedWake;
}

async function finalizeHostedDeviceSyncMailboxAfterCheckpoint(input: {
  acceptedInCurrentAdmission: boolean;
  item: HostedSystemMailboxPendingItem;
  runtime: HostedSystemMailboxRuntime;
  signal?: AbortSignal | null;
  stillDirty: boolean;
}): Promise<{
  retainUntil: string | null;
  completedWake?: Extract<HostedExecutionSystemWake, { kind: "device-sync.wake" }>;
}> {
  const retainUntil = resolveHostedDeviceSyncMailboxRetentionAt(input.item);
  const checkpointedWake = resolveHostedDeviceSyncCheckpointedWake(input.item);
  if (!input.acceptedInCurrentAdmission || !checkpointedWake || input.stillDirty) {
    return { retainUntil };
  }

  const deviceSyncPort = input.runtime.platform.deviceSyncPort;
  if (!deviceSyncPort) {
    throw new Error(
      "Hosted device-sync completion fence requires a configured runtime port.",
    );
  }
  await publishHostedDeviceSyncCheckpointedProgress({
    deviceSyncPort,
    signal: input.signal ?? null,
    wake: checkpointedWake,
  });
  // Cadence publication never completes the future jobs carried by this owner.
  return isHostedDeviceSyncCompletionFenceWake(checkpointedWake)
    ? { retainUntil: null, completedWake: checkpointedWake }
    : { retainUntil };
}

function hostedDeviceSyncRetainedWakeHasCapacity(
  item: HostedSystemMailboxPendingItem,
): boolean {
  if (item.postCheckpointRecord?.kind !== "device-sync.dirty-processed-batch") {
    return false;
  }
  const retainedWake = item.postCheckpointRecord.retainedWake ?? item.wake;
  const retainedJobs = retainedWake.kind === "device-sync.wake"
    ? retainedWake.hint?.jobs
    : undefined;
  return retainedJobs !== undefined
    && retainedJobs.length < HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT;
}

async function retainHostedDeviceSyncSystemMailboxItem(input: {
  acceptedInCurrentAdmission: boolean;
  dirtyRemainderDiscovered: boolean;
  dirtyWakeAt: string | null;
  immediateDirtyContinuationCanProgress: boolean;
  item: HostedSystemMailboxPendingItem;
  nextAttemptAt: string;
  vaultRoot: string;
}): Promise<void> {
  const nextAttemptAt = input.immediateDirtyContinuationCanProgress
    ? earliestHostedSystemMailboxWakeAt(input.dirtyWakeAt, input.nextAttemptAt) ?? input.nextAttemptAt
    : input.nextAttemptAt;
  await updateHostedSystemMailboxState(input.vaultRoot, async (state) => {
    const retainedIndex = state.pending.findIndex((item) =>
      hostedSystemMailboxPendingItemsMatchForClaim(item, input.item)
    );
    if (retainedIndex < 0) {
      return state;
    }

    // Restored recording predates newly imported hints. Replay may restore its
    // retry owner, but only a fresh pass can transfer those hints to that owner.
    const admittedAt = input.acceptedInCurrentAdmission ? input.item.lastAttemptAt : null;
    const connectionId = input.item.wake.kind === "device-sync.wake"
      ? input.item.wake.connectionId ?? null
      : null;
    const pending = state.pending.map((item, index): HostedSystemMailboxPendingItem => {
      if (index === retainedIndex) {
        return {
          ...input.item,
          deviceSyncContinuationOwner: true,
          lastErrorCode: null,
          lastErrorMessage: null,
          nextAttemptAt,
          postCheckpointRecord: null,
          status: "pending" as const,
          wake: input.dirtyRemainderDiscovered && input.item.wake.kind === "device-sync.wake"
            ? {
                ...input.item.wake,
                hint: { ...input.item.wake.hint, jobs: [], reason: "retained_dirty_remainder" },
              }
            : input.item.postCheckpointRecord?.kind === "device-sync.dirty-processed-batch"
            ? input.item.postCheckpointRecord.retainedWake ?? input.item.wake
            : input.item.wake,
        };
      }
      if (
        input.immediateDirtyContinuationCanProgress
        || admittedAt === null
        || connectionId === null
        || index < retainedIndex
        || item.routeAction !== "run-device-sync-wake"
        || item.wake.kind !== "device-sync.wake"
        || item.wake.connectionId !== connectionId
        || (item.wake.reason !== "webhook_hint"
          && !isHostedRetainedDeviceScheduledAdmission(input.item, item, admittedAt))
        || !systemMailboxItemIsDue(item, admittedAt)
      ) {
        return item;
      }
      return { ...item, nextAttemptAt: input.nextAttemptAt };
    });
    if (admittedAt === null) return { pending };
    const retainedState = { pending };
    const continuationItemIds = await readHostedSystemMailboxContinuationItemIds({
      state: retainedState, vaultRoot: input.vaultRoot,
    });
    return retireHostedCoveredDeviceHints({
      continuationItemIds,
      coverage: projectHostedDeviceHintCoverage({ now: admittedAt, pending }),
      eligibleItemIds: new Set(pending.map((item) => item.itemId)),
      state: retainedState,
    }).state;
  });
}

export async function deferHostedSystemMailboxItemAfterVaultShareProjectionFailure(input: {
  item: HostedSystemMailboxPendingItem;
  vaultRoot: string;
}): Promise<HostedRuntimeWakeCandidate> {
  const preservesBrowserVaultTimeoutRetry =
    resolveHostedBrowserVaultRefreshAttempt(input.item) === "retry";
  const nextWakeAt = new Date(
    Date.now() + HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS,
  ).toISOString();
  await updateHostedSystemMailboxPendingItem({
    item: {
      ...input.item,
      lastErrorCode: preservesBrowserVaultTimeoutRetry
        ? null
        : HOSTED_VAULT_SHARE_PROJECTION_FAILED_ERROR_CODE,
      lastErrorMessage: preservesBrowserVaultTimeoutRetry
        ? null
        : "Vault-share projection failed before device-sync acknowledgement.",
      nextAttemptAt: nextWakeAt,
      status: "recording",
    },
    vaultRoot: input.vaultRoot,
  });
  return createHostedRuntimeWakeCandidate(
    nextWakeAt,
    resolveHostedSystemMailboxPreparedItemRetryWakeReason(input.item),
  );
}

export function createHostedBrowserVaultRefreshTimeoutRetryWakeCandidate(
): HostedRuntimeWakeCandidate {
  return createHostedRuntimeWakeCandidate(
    new Date(Date.now() + HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS).toISOString(),
    null,
  );
}

export async function deferHostedBrowserVaultRefreshSystemMailboxItemAfterTimeout(input: {
  item: HostedSystemMailboxPendingItem;
  vaultRoot: string;
}): Promise<HostedRuntimeWakeCandidate | null> {
  if (resolveHostedBrowserVaultRefreshAttempt(input.item) !== "initial") {
    return null;
  }
  const nextWakeAt = new Date(
    Date.now() + HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS,
  ).toISOString();
  await updateHostedSystemMailboxPendingItem({
    item: {
      ...input.item,
      lastErrorCode: null,
      lastErrorMessage: null,
      nextAttemptAt: nextWakeAt,
      status: "recording",
    },
    vaultRoot: input.vaultRoot,
  });
  return createHostedRuntimeWakeCandidate(
    nextWakeAt,
    resolveHostedSystemMailboxPreparedItemRetryWakeReason(input.item),
  );
}

export async function retainHostedSystemMailboxItemUntilDeliveryWake(input: {
  item: HostedSystemMailboxPendingItem;
  nextWakeAt: string;
  vaultRoot: string;
}): Promise<HostedSystemMailboxPendingItem> {
  const retainedItem: HostedSystemMailboxPendingItem = {
    ...input.item,
    nextAttemptAt: input.nextWakeAt,
    status: "recording",
  };
  await updateHostedSystemMailboxPendingItem({
    item: retainedItem,
    vaultRoot: input.vaultRoot,
  });
  return retainedItem;
}

function isHostedDeviceSyncDirtyPostCheckpointRecord(
  record: HostedSystemMailboxPostCheckpointRecord,
): boolean {
  return record.kind === "device-sync.dirty-processed"
    || record.kind === "device-sync.dirty-processed-batch";
}

export async function readHostedSystemMailboxCheckpointRollbackState(input: {
  vaultRoot: string;
}): Promise<HostedSystemMailboxState> {
  return readHostedSystemMailboxState(input.vaultRoot);
}

export async function restoreHostedSystemMailboxCheckpointRollbackState(input: {
  discardItemIds?: readonly string[];
  state: HostedSystemMailboxState;
  vaultRoot: string;
}): Promise<void> {
  if (input.discardItemIds && input.discardItemIds.length > 0) {
    const discardItemIds = new Set(input.discardItemIds);
    const rollbackItemsById = new Map(
      input.state.pending
        .filter((item) => discardItemIds.has(item.itemId))
        .map((item) => [item.itemId, item] as const),
    );
    await updateHostedSystemMailboxState(input.vaultRoot, (state) => ({
      pending: mergeHostedSystemMailboxRollbackItems({
        current: state.pending,
        discardItemIds,
        rollback: input.state.pending,
        rollbackItemsById,
      }),
    }));
    return;
  }

  await updateHostedSystemMailboxState(input.vaultRoot, () => input.state);
}

async function executePendingHostedSystemMailboxItem(input: {
  executionContext: AssistantExecutionContext | null;
  operatorHomeRoot?: string | null;
  pendingItem: HostedSystemMailboxPendingItem;
  runtime: HostedSystemMailboxRuntime;
  runtimeLogContext: HostedRuntimeLogContext | null;
  runtimeEnv: Readonly<Record<string, string>>;
  signal: AbortSignal | null;
  shouldYieldDeviceImportPreparation?: (() => boolean) | null;
  shouldYieldBackgroundMaintenance?: (() => boolean) | null;
  backgroundMaintenanceYieldReason?: HostedBackgroundMaintenanceYieldReason;
  vaultRoot: string;
}): Promise<HostedMailboxExecutionMetrics> {
  const executionContext =
    input.executionContext
    ?? buildHostedSystemMailboxExecutionContext({
      runtime: input.runtime,
      wake: input.pendingItem.wake,
    });
  let wake = input.pendingItem.wake;

  if (wake.kind === "assistant.notification.requested") {
    const {
      prepareHostedAssistantNotificationSystemMailboxWake,
    } = await import("./events/assistant-notification.ts");
    const preparation =
      await prepareHostedAssistantNotificationSystemMailboxWake({
        assertExternalThreadRouteAuthority:
          input.runtime.platform.effectsPort
            .assertExternalThreadRouteAuthority,
        executionContext,
        mailboxDedupeKey: input.pendingItem.mailboxDedupeKey,
        groupToolPort: input.runtime.platform.groupToolPort,
        signal: input.signal,
        wake,
      });
    if (preparation.kind === "terminal_no_send") {
      const outcome = preparation.outcome;
      return {
        bootstrapResult: null,
        conversationMetrics: outcome.conversationMetrics,
        ...(outcome.deliveryIntentIds === undefined
          ? {}
          : { deliveryIntentIds: outcome.deliveryIntentIds }),
        mailboxLane: outcome.mailboxLane,
        nextWakeAt: outcome.nextWakeAt ?? null,
        ...(Object.hasOwn(outcome, "nextWakeReason")
          ? { nextWakeReason: outcome.nextWakeReason ?? null }
          : {}),
        postCheckpointRecord: outcome.postCheckpointRecord ?? null,
        redactedLogEntries: outcome.redactedLogEntries ?? [],
        ...(outcome.systemProgressed === true
          ? { systemProgressed: true as const }
          : {}),
      };
    }
    wake = preparation.wake;
  }

  return executeHostedMailboxEvent({
    executionContext,
    forceQueueOnlyAssistantNotification: true,
    operatorHomeRoot: input.operatorHomeRoot ?? undefined,
    preferenceAppliedAt: input.pendingItem.lastAttemptAt ?? undefined,
    preferenceCausalSeq: input.pendingItem.preferenceCausalSeq ?? "0",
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
    sourceMailboxItemId: input.pendingItem.itemId,
    vaultRoot: input.vaultRoot,
    wake,
  });
}

function buildHostedSystemMailboxExecutionContext(input: {
  runtime: HostedSystemMailboxRuntime;
  wake: HostedExecutionSystemWake;
}): AssistantExecutionContext {
  return {
    hosted: {
      channelTypingDependencies: createHostedAssistantChannelTypingDependencies({
        forwardedEnv: input.runtime.forwardedEnv,
        platformEnv: input.runtime.platformEnv,
        providerFetch: input.runtime.platform.providerFetch ?? null,
        userEnv: input.runtime.userEnv,
      }),
      memberId: input.wake.userId,
      userEnvKeys: Object.keys(input.runtime.userEnv),
    },
  };
}

function readHostedSystemMailboxRouteAction(
  item: HostedMailboxResolvedImportItem,
): HostedSystemMailboxRouteAction | null {
  if (
    item.route.action === "apply-member-activation"
    || item.route.action === "apply-member-channels-update"
    || item.route.action === "apply-member-preferences"
    || item.route.action === "apply-member-action"
    || item.route.action === "dispatch-assistant-notification"
    || item.route.action === "run-assistant-ask"
    || item.route.action === "continue-assistant-ask"
    || item.route.action === "import-apple-clinical-batch"
    || item.route.action === "run-clinical-records-sync"
    || item.route.action === "consume-clinical-change"
    || item.route.action === "apply-clinical-enrichment"
    || item.route.action === "run-device-sync-wake"
    || item.route.action === "import-group-journal-fact"
    || item.route.action === "import-reported-daily-metric"
    || item.route.action === "apply-runtime-control-request"
  ) {
    return item.route.action;
  }

  return null;
}

function hostedSystemMailboxPendingItemsMatchForClaim(
  left: HostedSystemMailboxPendingItem,
  right: HostedSystemMailboxPendingItem,
): boolean {
  return left.itemId === right.itemId
    && left.deviceSyncContinuationOwner === right.deviceSyncContinuationOwner
    && left.attemptCount === right.attemptCount
    && left.lastAttemptAt === right.lastAttemptAt
    && left.mailboxDedupeKey === right.mailboxDedupeKey
    && left.mailboxLaneSeq === right.mailboxLaneSeq
    && left.preferenceCausalSeq === right.preferenceCausalSeq
    && left.nextAttemptAt === right.nextAttemptAt
    && left.occurredAt === right.occurredAt
    && left.requestId === right.requestId
    && left.routeAction === right.routeAction
    && left.status === right.status;
}

export async function recordHostedDeviceSyncDirtyPostCheckpointRecord(input: {
  record: HostedSystemMailboxPostCheckpointRecord;
  runtime: HostedSystemMailboxRuntime;
}): Promise<HostedSystemMailboxPostCheckpointRecordResult> {
  return await recordHostedSystemMailboxPostCheckpointRecord({
    ...input,
    operatorHomeRoot: null,
    vaultRoot: null,
  });
}

async function recordHostedSystemMailboxPostCheckpointRecord(input: {
  operatorHomeRoot: string | null;
  record: HostedSystemMailboxPostCheckpointRecord;
  runtime: HostedSystemMailboxRuntime;
  signal?: AbortSignal | null;
  vaultShareProjectionResult?: HostedVaultShareProjectionOfferResult;
  vaultRoot: string | null;
}): Promise<HostedSystemMailboxPostCheckpointRecordResult> {
  if (input.record.kind !== "game.recap-lore-checkpointed") return recordHostedSystemMailboxPostCheckpointRecordLegacy({ ...input, record: input.record });
  return { newerRevisionPending: false, nextWakeAt: null, recorded: 1, stillDirty: false };
}

async function recordClinicalCheckpoint(
  record: Extract<HostedSystemMailboxPostCheckpointRecord, { kind: "clinical-records.outcome-recorded" }>,
  runtime: HostedSystemMailboxRuntime,
  signal?: AbortSignal | null,
): Promise<HostedSystemMailboxPostCheckpointRecordResult> {
  const result = { newerRevisionPending: false, nextWakeAt: null, stillDirty: false };
  try {
    const port = runtime.platform.clinicalRecordsPort;
    if (!port) throw new Error("Hosted clinical records outcome checkpoint requires a configured clinical records port.");
    if (signal) await port.recordOutcome(record.request, { signal });
    else await port.recordOutcome(record.request);
    return { ...result, recorded: 1 };
  } catch (error) {
    if (signal?.aborted || !("kind" in record.request) || record.request.kind !== "change-receipt") throw error;
    const status = error instanceof Error && "status" in error ? error.status : null;
    if (typeof status === "number" && status >= 400 && status < 500) return { ...result, recorded: 0 };
    // Pending enrichment gets its own wake even while Web is down. The next page
    // can attest the same durable shard. A finished job keeps ordinary retry.
    if (record.resumeEnrichmentAt) return { ...result, recorded: 0, retryChangeProof: true };
    throw error;
  }
}

async function recordClinicalOrAppleCheckpoint(
  record: Extract<HostedSystemMailboxPostCheckpointRecord, { kind: "clinical-records.apple-ack" | "clinical-records.outcome-recorded" }>,
  runtime: HostedSystemMailboxRuntime,
  signal?: AbortSignal | null,
): Promise<HostedSystemMailboxPostCheckpointRecordResult> {
  if (record.kind === "clinical-records.outcome-recorded") {
    return recordClinicalCheckpoint(record, runtime, signal);
  }
  const port = runtime.platform.clinicalRecordsPort;
  if (!port?.ackAppleBatch) throw new Error("Clinical batch acknowledgement unavailable.");
  await port.ackAppleBatch(record.request, { signal });
  return { recorded: 1, newerRevisionPending: false, nextWakeAt: null, stillDirty: false };
}

function recordVaultShareProjectionCheckpoint(input: {
  vaultRoot: string | null;
  vaultShareProjectionResult?: HostedVaultShareProjectionOfferResult;
}): HostedSystemMailboxPostCheckpointRecordResult {
  if (!input.vaultRoot) {
    throw new Error("Hosted vault-share projection checkpoint requires a vault root.");
  }
  const result = input.vaultShareProjectionResult;
  if (!result) {
    throw new Error("Hosted vault-share projection checkpoint requires an owned projection result.");
  }
  if (result.outcome === "deferred") {
    throw Object.assign(new Error("Hosted vault-share projection checkpoint has deferred approved work."), {
      code: HOSTED_VAULT_SHARE_PROJECTION_DEFERRED_ERROR_CODE,
    });
  }
  if (result.outcome === "continued") {
    throw Object.assign(new Error("Hosted vault-share projection checkpoint has more bounded work."), {
      code: HOSTED_VAULT_SHARE_PROJECTION_CONTINUE_ERROR_CODE,
    });
  }
  if (result.outcome === "error" || result.outcome === "no-port" || result.outcome === "preempted") {
    throw new Error("Hosted vault-share projection checkpoint did not complete.");
  }
  return {
    newerRevisionPending: false,
    nextWakeAt: null,
    recorded: result.outcome === "delivered" ? 1 : 0,
    stillDirty: false,
  };
}

async function recordHostedSystemMailboxPostCheckpointRecordLegacy(input: {
  operatorHomeRoot: string | null;
  record: Exclude<HostedSystemMailboxPostCheckpointRecord, { kind: "game.recap-lore-checkpointed" }>;
  runtime: HostedSystemMailboxRuntime;
  signal?: AbortSignal | null;
  vaultShareProjectionResult?: HostedVaultShareProjectionOfferResult;
  vaultRoot: string | null;
}): Promise<HostedSystemMailboxPostCheckpointRecordResult> {
  switch (input.record.kind) {
    case "vault-share.projection":
      return recordVaultShareProjectionCheckpoint(input);
    case "clinical-records.apple-ack":
    case "clinical-records.outcome-recorded":
      return recordClinicalOrAppleCheckpoint(input.record, input.runtime, input.signal);
    case "member-action.outcome-recorded": {
      const port = input.runtime.platform.mailboxPort;
      if (!port?.recordMemberActionOutcome) {
        throw new Error(
          "Hosted member-action outcome checkpoint requires a configured mailbox port.",
        );
      }
      await port.recordMemberActionOutcome(
        input.record.outcome,
        input.signal ? { signal: input.signal } : undefined,
      );
      return {
        newerRevisionPending: false,
        nextWakeAt: null,
        recorded: 1,
        stillDirty: false,
      };
    }
    case "device-sync.dirty-processed":
      return await recordHostedDeviceSyncDirtyProcessedRecords({
        records: [input.record],
        runtime: input.runtime,
        signal: input.signal ?? null,
      });
    case "device-sync.dirty-processed-batch":
      return await recordHostedDeviceSyncDirtyProcessedRecords({
        nextWakeAt: input.record.nextWakeAt ?? null,
        records: input.record.records,
        runtime: input.runtime,
        signal: input.signal ?? null,
      });
  }
}

async function recordHostedDeviceSyncDirtyProcessedRecords(input: {
  nextWakeAt?: string | null;
  records: readonly HostedDeviceSyncDirtyProcessedPostCheckpointRecord[];
  runtime: HostedSystemMailboxRuntime;
  signal?: AbortSignal | null;
}): Promise<HostedSystemMailboxPostCheckpointRecordResult> {
  const port = input.runtime.platform.deviceSyncPort;
  if (!port) {
    throw new Error("Hosted device-sync dirty ack requires a configured device-sync runtime port.");
  }

  let nextWakeAt = input.records.length === 0 ? input.nextWakeAt ?? null : null;
  let newerRevisionPending = false;
  let recorded = 0;
  let stillDirty = false;

  for (const [index, record] of input.records.entries()) {
    const stagedDirtyAcks = input.records
      .slice(index + 1)
      .map(toHostedDeviceSyncStagedDirtyAck);
    const response = await port.ackDirtyStateProcessed({
      ...(record.completedImports
        ? { completedImports: record.completedImports }
        : {}),
      connectionId: record.connectionId,
      ...(record.processedDirtyPayloadIds
        ? { processedDirtyPayloadIds: record.processedDirtyPayloadIds }
        : {}),
      processedRevision: record.processedRevision,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(stagedDirtyAcks.length > 0 ? { stagedDirtyAcks } : {}),
    });
    if (response.recorded) {
      recorded += 1;
    }
    newerRevisionPending = newerRevisionPending || (
      response.stillDirty
      && response.dirtyRevision !== null
      && response.processedRevision !== null
      && response.dirtyRevision !== response.processedRevision
    );
    stillDirty = stillDirty || response.stillDirty;
    if (shouldUseHostedDirtyAckWake(index, input.records.length, response.stillDirty)) {
      const onlyRetainedPayloadsRemain = response.stillDirty
        && response.dirtyRevision !== null
        && response.dirtyRevision === response.processedRevision;
      const responseWakeAt = onlyRetainedPayloadsRemain && record.nextWakeAt
        ? record.nextWakeAt
        : response.nextWakeAt;
      nextWakeAt = earliestHostedSystemMailboxWakeAt(nextWakeAt, responseWakeAt);
    }
  }

  return {
    newerRevisionPending,
    nextWakeAt,
    recorded,
    stillDirty,
  };
}

function toHostedDeviceSyncStagedDirtyAck(
  record: HostedDeviceSyncDirtyProcessedPostCheckpointRecord,
): {
  connectionId: string;
  processedDirtyPayloadIds?: string[];
  processedRevision: string;
} {
  return {
    connectionId: record.connectionId,
    ...(record.processedDirtyPayloadIds
      ? { processedDirtyPayloadIds: [...record.processedDirtyPayloadIds] }
      : {}),
    processedRevision: record.processedRevision,
  };
}

function shouldUseHostedDirtyAckWake(
  index: number,
  length: number,
  stillDirty: boolean,
): boolean {
  return stillDirty || index === length - 1;
}

function earliestHostedSystemMailboxWakeAt(left: string | null, right: string | null): string | null {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }

  return Date.parse(left) <= Date.parse(right) ? left : right;
}

function hostedSystemMailboxExecutionRetryAt(item: HostedSystemMailboxPendingItem, startedAt: string, error: unknown): string {
  const recapCapacityRetryAt = item.wake.kind === "assistant.notification.requested"
    && item.wake.notification.responsePolicy?.kind === "require_game_recap"
    && item.wake.notification.responsePolicy.show
    && isAssistantProviderCapacityError(error)
    ? computeAssistantAutoReplyRetryAt(error) : null;
  return recapCapacityRetryAt ?? new Date(Date.parse(startedAt) + hostedSystemMailboxExecutionRetryDelayMs(item, startedAt)).toISOString();
}

function resolveHostedSystemMailboxClaimConsecutiveFailureCount(
  item: HostedSystemMailboxPendingItem,
): Pick<HostedSystemMailboxPendingItem, "consecutiveFailureCount"> {
  if (item.consecutiveFailureCount !== undefined) {
    return { consecutiveFailureCount: item.consecutiveFailureCount };
  }
  if (
    item.lastErrorCode !== null
    && item.attemptCount > 0
    && isHostedResumableBackgroundSystemAction(item.routeAction)
  ) {
    return { consecutiveFailureCount: item.attemptCount };
  }
  return {};
}

function buildHostedSystemMailboxRetryableFailureItem(input: {
  error: unknown;
  normalized: { code: string; message: string };
  prepared: HostedSystemMailboxPendingItem;
  startedAt: string;
}): HostedSystemMailboxPendingItem {
  const consecutiveFailureCount = isHostedResumableBackgroundSystemAction(input.prepared.routeAction)
    ? (input.prepared.consecutiveFailureCount ?? 0) + 1
    : undefined;
  const failedItem: HostedSystemMailboxPendingItem = {
    ...input.prepared,
    ...(consecutiveFailureCount !== undefined ? { consecutiveFailureCount } : {}),
    lastErrorCode: input.normalized.code,
    lastErrorMessage: input.normalized.message,
    status: "pending",
  };
  return {
    ...failedItem,
    nextAttemptAt: hostedSystemMailboxExecutionRetryAt(failedItem, input.startedAt, input.error),
  };
}

function withoutConsecutiveFailureCount(
  item: HostedSystemMailboxPendingItem,
): HostedSystemMailboxPendingItem {
  if (item.consecutiveFailureCount === undefined) {
    return item;
  }
  const { consecutiveFailureCount: _cleared, ...rest } = item;
  return rest;
}

function hostedSystemMailboxExecutionRetryDelayMs(
  item: HostedSystemMailboxPendingItem,
  startedAt: string,
): number {
  const ageMs = Date.parse(startedAt) - Date.parse(item.occurredAt);
  // Resumable background work also counts yielded passes as attempts, so only
  // consecutive thrown execution failures escalate to slow retry.
  if (isHostedResumableBackgroundSystemAction(item.routeAction)) {
    return (item.consecutiveFailureCount ?? 0) >= HOSTED_SYSTEM_MAILBOX_EXECUTION_FAST_RETRY_ATTEMPTS
      && ageMs >= HOSTED_SYSTEM_MAILBOX_EXECUTION_FAST_RETRY_WINDOW_MS
      ? HOSTED_SYSTEM_MAILBOX_EXECUTION_SLOW_RETRY_DELAY_MS
      : HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS;
  }
  // Both bounds must pass: preemptions also count as attempts, and a late
  // import can be old before its first failure. An unreadable age stays fast.
  return item.attemptCount >= HOSTED_SYSTEM_MAILBOX_EXECUTION_FAST_RETRY_ATTEMPTS
    && ageMs >= HOSTED_SYSTEM_MAILBOX_EXECUTION_FAST_RETRY_WINDOW_MS
    ? HOSTED_SYSTEM_MAILBOX_EXECUTION_SLOW_RETRY_DELAY_MS
    : HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS;
}

function hostedSystemMailboxRecordRetryDelay(
  record: HostedSystemMailboxPendingItem["postCheckpointRecord"],
  code: string,
): number | null {
  if (record?.kind === "clinical-records.outcome-recorded" && [
    "CLINICAL_RECORD_OUTCOME_CONFLICT",
    "CLINICAL_RECORD_OUTCOME_COUNT_MISMATCH",
    "CLINICAL_RECORD_RUN_STALE",
  ].includes(code)) return null;
  if (code === HOSTED_VAULT_SHARE_PROJECTION_CONTINUE_ERROR_CODE) {
    return HOSTED_VAULT_SHARE_PROJECTION_CONTINUE_RETRY_MS;
  }
  if (code === HOSTED_VAULT_SHARE_PROJECTION_DEFERRED_ERROR_CODE) {
    return HOSTED_VAULT_SHARE_PROJECTION_DEFERRED_RETRY_MS;
  }
  return HOSTED_SYSTEM_MAILBOX_RETRY_DELAY_MS;
}

function readHostedSystemMailboxCodexConnectionFailure(
  error: unknown,
  normalizedCode: string,
): HostedSystemMailboxCodexConnectionFailure | undefined {
  const readOwnDataProperty = (value: unknown, key: string): unknown => {
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && Object.hasOwn(descriptor, "value")
        ? descriptor.value
        : undefined;
    } catch {
      return undefined;
    }
  };
  if (
    normalizedCode !== "ASSISTANT_CODEX_CONNECTION_LOST"
    || readOwnDataProperty(error, "code") !== "ASSISTANT_CODEX_CONNECTION_LOST"
  ) {
    return undefined;
  }
  const context = readOwnDataProperty(error, "context");
  const kind = readOwnDataProperty(context, "codexErrorInfo");
  const status = readOwnDataProperty(context, "codexErrorHttpStatusCode");
  return {
    codexErrorInfo:
      kind === "httpConnectionFailed"
      || kind === "responseStreamConnectionFailed"
      || kind === "responseStreamDisconnected"
      || kind === "responseTooManyFailedAttempts"
        ? kind
        : "unknown",
    ...(typeof status === "number"
      && Number.isInteger(status)
      && status >= 100
      && status <= 599
      ? { codexErrorHttpStatusCode: status }
      : {}),
  };
}

function normalizeHostedSystemMailboxError(error: unknown): {
  code: string;
  message: string;
} {
  if (error instanceof Error) {
    const codedError: Error & { code?: unknown } = error;
    const code = typeof codedError.code === "string"
      ? codedError.code
      : "HOSTED_SYSTEM_MAILBOX_AMBIGUOUS";
    return {
      code,
      message: readHostedRuntimeSafeErrorText(error) ?? "Hosted system mailbox effect failed.",
    };
  }

  return {
    code: "HOSTED_SYSTEM_MAILBOX_AMBIGUOUS",
    message: readHostedRuntimeSafeErrorText(error) ?? "Hosted system mailbox effect failed.",
  };
}

async function writeHostedBackgroundPreparationFailureLog(input: {
  error: unknown;
  item: HostedSystemMailboxPendingItem;
  runtime: HostedSystemMailboxRuntime;
  runtimeLogContext?: HostedRuntimeLogContext | null;
}): Promise<void> {
  if (input.item.routeAction !== "run-device-sync-wake" && input.item.routeAction !== "apply-clinical-enrichment") {
    return;
  }

  await writeHostedRuntimeLogBestEffort({
    platform: input.runtime.platform,
    entry: {
      ...buildHostedRuntimeLogContextFields(input.runtimeLogContext),
      component: "mailbox",
      eventCode: "mailbox.system_processed",
      errorCode: deriveHostedExecutionErrorCode(input.error),
      level: "warn",
      phase: "checkpoint",
      mailboxLane: "system",
      mailboxSeqStart: input.item.mailboxLaneSeq,
      mailboxSeqEnd: input.item.mailboxLaneSeq,
      redactedJson: {
        attemptCount: input.item.attemptCount,
        ...(input.item.consecutiveFailureCount !== undefined
          ? { consecutiveFailureCount: input.item.consecutiveFailureCount }
          : {}),
        ...(input.item.nextAttemptAt ? { nextAttemptAt: input.item.nextAttemptAt } : {}),
        routeAction: input.item.routeAction,
        status: "retryable_failed",
        wakeKind: input.item.wake.kind,
        ...(input.item.routeAction === "run-device-sync-wake" ? {
          safeErrorMessage: sanitizeHostedExecutionStructuredLogText(normalizeHostedSystemMailboxError(input.error).message)
            ?? "Hosted device-sync continuation preparation failed.",
        } : {}),
      },
    },
  });
}

async function writeHostedDeviceSyncDirtyAckPersistenceFailureLog(input: {
  error: unknown;
  runtime: HostedSystemMailboxRuntime;
}): Promise<void> {
  const diagnostics = buildHostedExecutionSafeErrorDiagnostics(input.error);
  const diagnosticErrorCode = typeof diagnostics?.errorCode === "string"
    ? diagnostics.errorCode
    : null;
  const diagnosticErrorMessage = typeof diagnostics?.errorMessage === "string"
    ? diagnostics.errorMessage
    : null;
  const errorCode = diagnosticErrorCode ?? deriveHostedExecutionErrorCode(input.error);
  const safeErrorMessage = sanitizeHostedExecutionStructuredLogText(
    diagnosticErrorMessage ?? "Hosted device-sync dirty checkpoint ack failed.",
  ) ?? "Hosted execution runtime failed.";

  await writeHostedRuntimeLogBestEffort({
    entry: {
      component: "device-sync",
      errorCode,
      eventCode: "device-sync.dirty_ack_persistence_failed",
      level: "warn",
      phase: "checkpoint",
      redactedJson: {
        errorCode,
        nextWakeAtPresent: true,
        safeErrorMessage,
      },
    },
    platform: input.runtime.platform,
  });
}

async function completeSystemMailboxItemWithoutRecord(input: Parameters<typeof recordHostedSystemMailboxItemAfterCheckpoint>[0]) {
    await removeHostedSystemMailboxPendingItemIfCurrent({
      item: input.item,
      vaultRoot: input.vaultRoot,
    });
    const nextWake = await resolveHostedSystemMailboxNextWakeCandidate({
      assistantExecutionBlocked: input.assistantExecutionBlocked,
      vaultRoot: input.vaultRoot,
    });
    return {
      failed: 0,
      nextWakeAt: nextWake.at,
      ...(nextWake.reason ? { nextWakeReason: nextWake.reason } : {}),
      recorded: 0,
    };
}

async function resumeWorkAfterCheckpoint(input: Parameters<typeof recordHostedSystemMailboxItemAfterCheckpoint>[0], result: HostedSystemMailboxPostCheckpointRecordResult) {
  const record = input.item.postCheckpointRecord;
  const nextAttemptAt = record?.kind === "game.recap-lore-checkpointed" && record.resume
    ? new Date().toISOString()
    : record?.kind === "clinical-records.outcome-recorded" && input.item.wake.kind === "clinical-records.enrichment-requested"
      ? record.resumeEnrichmentAt : null;
  if (!nextAttemptAt) return null;
  await updateHostedSystemMailboxState(input.vaultRoot, state => ({ ...state,
    pending: state.pending.map(item => {
      if (!hostedSystemMailboxPendingItemsMatchForClaim(item, input.item)) return item;
      // Keep the pointer only while a later page can retry transient publication.
      const wake = !result.retryChangeProof && item.wake.kind === "clinical-records.enrichment-requested"
        ? { ...item.wake, changeRun: undefined } : item.wake;
      return { ...item, wake, status: "pending" as const, postCheckpointRecord: null, nextAttemptAt,
        lastErrorCode: null, lastErrorMessage: null };
    }) }));
  const nextWake = await resolveHostedSystemMailboxNextWakeCandidate({ assistantExecutionBlocked: input.assistantExecutionBlocked, vaultRoot: input.vaultRoot });
  return { failed: 0, nextWakeAt: nextWake.at, ...(nextWake.reason ? { nextWakeReason: nextWake.reason } : {}), recorded: result.recorded };
}
