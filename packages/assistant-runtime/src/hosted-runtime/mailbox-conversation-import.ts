import { ContractValidationError } from "@murphai/contracts/validation-error";
import { createHash } from "node:crypto";

import type { HostedAssistantBootstrapResult } from "@murphai/operator-config/hosted-assistant-config";

import type {
  HostedExecutionConversationMessageChannel,
  HostedExecutionConversationMessageWake,
  HostedExecutionEmailConversationMessagePayload,
} from "@murphai/hosted-execution";
import {
  companionFileName,
  emitHostedExecutionStructuredLog,
  isHostedEmailConversationMessageWake,
  isHostedLinqConversationMessageWake,
  isHostedTelegramConversationMessageWake,
  readHostedConversationMessageReplyChannel,
  readHostedExecutionConversationMessageText,
  readHostedExecutionDirectRouteTarget,
  readHostedLinqConversationMessageAccountLookupKey,
} from "@murphai/hosted-execution";
import {
  parseHostedEmailThreadTarget,
  redactHostedGroupEmailPromptText,
  serializeHostedEmailThreadTarget,
} from "@murphai/runtime-state";
import type {
  HostedRuntimeLatencyTraceStagedMilestones,
} from "@murphai/hosted-execution/runtime-control";
import {
  readHostedIngressLatencySource,
} from "@murphai/hosted-execution/runtime-control";
import {
  createHostedAssistantConversationIdentifierBlind,
  hashHostedAssistantConversationIdentifier,
  hashNullableHostedAssistantConversationIdentifier,
  readHostedConversationAssistantIdentifierSecret,
  resolveHostedEmailConversationThreadIdentity,
  type HostedAssistantConversationIdentifierBlind,
} from "@murphai/hosted-execution/assistant-identifiers";
import {
  createAssistantInputAttachmentEvidenceFromInboxCapture,
  isAssistantHostedImageCompletionEvent,
  recordHostedMailboxAssistantInputItem,
  readAssistantInputEvent,
  updateAssistantInputAttachmentEvidence,
  type AssistantInputAttachmentEvidence,
  updateAssistantInputProjection,
  upsertAssistantInputEvent,
  type AssistantInputAttachmentDescriptor,
  type AssistantInputProjectionStatus,
  type InboxCaptureAttachmentLike,
  normalizeAssistantInputFileName,
  notifyAssistantActiveTurnInputAvailableForInputIds,
  type UpsertAssistantInputEventInput,
} from "@murphai/assistant-engine";
import {
  writeAssistantAutoReplySuppressionEvidence,
} from "@murphai/assistant-engine/assistant-automation";
import type {
  AssistantModelTarget,
} from "@murphai/operator-config/assistant-cli-contracts";
import { isActiveCanonicalWriteLockError, loadVault } from "@murphai/core";
import { createIntegratedInboxServices } from "@murphai/inbox-services";

import type {
  HostedMailboxAudioPairImport,
  HostedMailboxConversationImportTiming,
  HostedMailboxItemImportOutcome,
  HostedMailboxPostCheckpointEffectResult,
  HostedMailboxResolvedImportItem,
} from "./mailbox-import.ts";
import {
  buildHostedAssistantLinqDeliveryContextFromWake,
  type HostedAssistantLinqDeliveryContext,
} from "./linq-delivery-context.ts";
import {
  buildHostedAssistantEmailDeliveryContextFromWake,
  type HostedAssistantEmailDeliveryContext,
} from "./email-delivery-context.ts";
import type {
  HostedConversationWakeMetrics,
  NormalizedHostedAssistantRuntimeConfig,
} from "./models.ts";
import {
  ensureHostedPendingAssistantInputIndex,
  enqueueHostedPendingAssistantInputId,
  isHostedAssistantInputAttachmentEvidenceSettled,
  requiresHostedAssistantInputAttachmentEvidence,
  suppressHostedPendingLinqInputAnsweredByExternalReply,
} from "./pending-input-index.ts";
import {
  prepareHostedAssistantAutoReplyForWake,
  readHostedAssistantExecutionDefaultTarget,
  requireHostedBootstrapForWake,
  type HostedAssistantAutoReplyReadinessState,
} from "./context.ts";
import {
  HostedRawEmailMessageMissingError,
} from "./events/email.ts";
import {
  recordHostedAssistantMilestonesBestEffort,
  recordHostedStagedLatencyTraceBestEffort,
} from "./assistant-latency-trace.ts";
import { startHostedLinqInputTyping } from "./channel-activity.ts";

const CONVERSATION_PROJECTION_FAILED_REASON =
  "conversation-import.projection-failed";
const CONVERSATION_MODULE_LOAD_FAILED_REASON =
  "conversation-import.module-load-failed";
const CONVERSATION_ATTACHMENT_EVIDENCE_FAILED_REASON =
  "conversation-import.attachment-evidence-failed";
const CONVERSATION_PROJECTION_UPDATE_FAILED_REASON =
  "conversation-import.projection-update-failed";
const CONVERSATION_ATTACHMENT_EVIDENCE_UPDATE_FAILED_REASON =
  "conversation-import.attachment-evidence-update-failed";
const CONVERSATION_INBOX_RUNTIME_UNAVAILABLE_REASON =
  "conversation-import.inbox-runtime-unavailable";
const CONVERSATION_PARSER_RETRY_REASON =
  "conversation-import.parser-retry";
const CONVERSATION_CANONICAL_WRITE_BUSY_REASON =
  "conversation-import.canonical-write-busy";
const CONVERSATION_RAW_EMAIL_MISSING_REASON =
  "conversation-import.raw-email-missing";
const ATTACHMENT_EVIDENCE_PARTIAL_REASON =
  "attachment.evidence_partial";
const ASSISTANT_INPUT_SOURCE_METADATA_TEXT_MAX_LENGTH = 512;
const RUNTIME_WAKE_NOTIFY_STALE_SKEW_TOLERANCE_MS = 5_000;
const CONVERSATION_MODULE_LOAD_FAILED_CODE =
  "conversation-module-load-failed";
const SELF_AUTHORED_LINQ_INPUT_SUPPRESSION_REASON =
  "imported self-authored Linq input is not reply eligible";

type HostedConversationEventsModule = typeof import("./events/conversation.ts");

let hostedConversationEventsModulePromise:
  Promise<HostedConversationEventsModule> | null = null;

class HostedConversationEventsModuleLoadError extends Error {
  readonly code = CONVERSATION_MODULE_LOAD_FAILED_CODE;

  constructor(cause: unknown) {
    super("Failed to load hosted conversation events module.", { cause });
    this.name = "HostedConversationEventsModuleLoadError";
  }
}

export type HostedConversationMailboxPayloadDecodeResult =
  | {
      status: "decoded";
      wake: HostedExecutionConversationMessageWake;
    }
  | {
      reasonCode: string;
      retryable: boolean;
      status: "blocked";
    };

export interface HostedConversationMailboxPayloadDecoder {
  decode(
    input: HostedConversationMailboxPayloadDecodeInput,
  ): Promise<HostedConversationMailboxPayloadDecodeResult>;
}

export interface HostedConversationMailboxPayloadDecodeInput {
  itemRef: {
    dedupeKey: string;
    id: string;
    kind: string;
    lane: string;
    laneSeq: string;
    occurredAt: string;
    userId: string;
  };
  payloadCiphertext: string;
  payloadRequestId: string | null;
  payloadSchema: string;
  payloadSource: "inline" | "sidecar";
}

export interface HostedConversationMailboxLocalImportResult {
  captureId: string | null;
  metrics: HostedConversationWakeMetrics;
  capturePersistMs?: number;
}

type HostedConversationMailboxRuntime = Pick<
  NormalizedHostedAssistantRuntimeConfig,
  | "forwardedEnv"
  | "parserToolchain"
  | "platform"
  | "platformEnv"
  | "resolvedConfig"
  | "userEnv"
>;

export type HostedConversationMailboxLocalImporter = (input: {
  runtime: HostedConversationMailboxRuntime;
  signal?: AbortSignal | null;
  vaultRoot: string;
  wake: HostedExecutionConversationMessageWake;
}) => Promise<HostedConversationMailboxLocalImportResult>;

export interface HostedConversationMailboxAssistantInputProjectionUpdate {
  captureId: string | null;
  reasonCode: string | null;
  status: Extract<AssistantInputProjectionStatus, "failed" | "succeeded">;
}

export interface HostedConversationMailboxAssistantInputStageResult {
  attachmentDescriptorCount?: number;
  attachmentEvidenceRequired: boolean;
  enqueuePendingReply(): Promise<void>;
  inputId: string;
  /** Original persisted server receipt, including when staging returns a replay. */
  receivedAt: string | null;
  recordAttachmentEvidence?(
    attachmentEvidence: AssistantInputAttachmentEvidence,
  ): Promise<boolean>;
  recordProjection(
    input: HostedConversationMailboxAssistantInputProjectionUpdate,
  ): Promise<void>;
}

export type HostedConversationMailboxAssistantInputStager = (input: {
  assistantTarget: AssistantModelTarget | null;
  item: HostedMailboxResolvedImportItem;
  vaultRoot: string;
  wake: HostedExecutionConversationMessageWake;
}) => Promise<HostedConversationMailboxAssistantInputStageResult>;

export interface HostedConversationMailboxAttachmentEvidenceCapture {
  attachments: readonly InboxCaptureAttachmentLike[];
  captureId: string;
}

interface HostedConversationAttachmentEvidenceUpdateResult {
  reasonCode: string | null;
  updated: boolean | null;
}

export type HostedConversationMailboxAttachmentEvidenceCaptureLoader = (input: {
  captureId: string;
  requestId: string | null;
  vaultRoot: string;
}) => Promise<HostedConversationMailboxAttachmentEvidenceCapture>;

export type HostedConversationMailboxWakeContextPreparer = (input: {
  runtime: HostedConversationMailboxRuntime;
  vaultRoot: string;
  wake: HostedExecutionConversationMessageWake;
}) => Promise<void>;

export type HostedConversationMailboxImportOutcome =
  | {
      assistantInputId?: string | null;
      captureId: string | null;
      conversationImportTiming?: HostedMailboxConversationImportTiming | null;
      emailDeliveryContext?: HostedAssistantEmailDeliveryContext | null;
      linqDeliveryContext?: HostedAssistantLinqDeliveryContext | null;
      metrics: HostedConversationWakeMetrics;
      reasonCode?: string | null;
      status: "imported";
    }
  | {
      reasonCode: string;
      retryable: boolean;
      status: "blocked";
    }
  | {
      reasonCode: string;
      status: "deferred";
    };

type HostedConversationMailboxImportContext = Pick<
  HostedConversationMailboxImportInput,
  | "latencyMilestones" | "onConversationActivityObserved" | "onConversationInputStaged"
  | "runtimeAttemptId" | "signal" | "typingSignal"
>;

type HostedConversationMailboxImporter = ((
  item: HostedMailboxResolvedImportItem,
  context?: HostedConversationMailboxImportContext,
) => Promise<HostedMailboxItemImportOutcome>) & {
  importAudioPair: HostedMailboxAudioPairImport<HostedConversationMailboxImportContext>;
};

export function createHostedConversationMailboxImportItem(input: {
  assistantBootstrap?: HostedAssistantBootstrapResult | null;
  assistantTarget?: AssistantModelTarget | null;
  decodePayload: HostedConversationMailboxPayloadDecoder;
  importConversationWake?: HostedConversationMailboxLocalImporter;
  loadAttachmentEvidenceCapture?: HostedConversationMailboxAttachmentEvidenceCaptureLoader;
  onDecodedConversationWake?(wake: HostedExecutionConversationMessageWake): void;
  prepareWakeContext?: HostedConversationMailboxWakeContextPreparer;
  runtime: HostedConversationMailboxRuntime;
  stageAssistantInputEvent?: HostedConversationMailboxAssistantInputStager;
  vaultRoot: string;
}): HostedConversationMailboxImporter {
  return Object.assign(
    (item: HostedMailboxResolvedImportItem, context?: HostedConversationMailboxImportContext) =>
      importHostedConversationMailboxItem({ ...input, ...context, item }),
    {
      importAudioPair: (items: Parameters<HostedMailboxAudioPairImport>[0], context?: HostedConversationMailboxImportContext) =>
        importHostedConversationMailboxAudioPair({ ...input, ...context }, items),
    },
  );
}

interface HostedConversationMailboxImportInput {
  assistantBootstrap?: HostedAssistantBootstrapResult | null;
  assistantTarget?: AssistantModelTarget | null;
  decodePayload: HostedConversationMailboxPayloadDecoder;
  importConversationWake?: HostedConversationMailboxLocalImporter;
  loadAttachmentEvidenceCapture?: HostedConversationMailboxAttachmentEvidenceCaptureLoader;
  prepareWakeContext?: HostedConversationMailboxWakeContextPreparer;
  item: HostedMailboxResolvedImportItem;
  latencyMilestones?: HostedRuntimeLatencyTraceStagedMilestones | null;
  onDecodedConversationWake?(wake: HostedExecutionConversationMessageWake): void;
  onConversationActivityObserved?: ((receivedAtEpochMs: number) => void) | null;
  onConversationInputStaged?: ((
    channel: HostedExecutionConversationMessageChannel,
  ) => void) | null;
  runtime: HostedConversationMailboxRuntime;
  runtimeAttemptId?: string | null;
  signal?: AbortSignal | null;
  typingSignal?: AbortSignal | null;
  stageAssistantInputEvent?: HostedConversationMailboxAssistantInputStager;
  vaultRoot: string;
}

interface HostedConversationMailboxStagedImport {
  status: "staged";
  complete(preparedProjection?: HostedConversationPreparedProjection): Promise<HostedConversationMailboxImportOutcome>;
  cancelUnadmittedTyping(): void;
}

type HostedConversationPreparedProjection = {
  prepareMs: number;
  importMs: number;
} & (
  | { status: "prepared"; imported: HostedConversationMailboxLocalImportResult }
  | { status: "failed"; error: unknown }
);

export async function importHostedConversationMailboxItem(
  input: HostedConversationMailboxImportInput,
): Promise<HostedConversationMailboxImportOutcome> {
  const staged = await stageHostedConversationMailboxItem(input);
  return staged.status === "staged" ? await staged.complete() : staged;
}

async function stageHostedConversationMailboxItem(
  input: HostedConversationMailboxImportInput,
  decodedPayload?: {
    result: HostedConversationMailboxPayloadDecodeResult;
    startedAt: number;
    doneAt: number;
  },
): Promise<HostedConversationMailboxStagedImport | HostedConversationMailboxImportOutcome> {
  if (
    input.item.route.action !== "import-conversation-message"
    || input.item.item.kind !== "conversation.message"
  ) {
    return {
      reasonCode: "conversation_import.unexpected_route",
      status: "deferred",
    };
  }

  const decodeStartedAtEpochMs = decodedPayload?.startedAt ?? Date.now();
  const decoded = decodedPayload?.result ?? await decodeHostedConversationMailboxItem(input);
  const decodeDoneAtEpochMs = decodedPayload?.doneAt ?? Date.now();

  if (decoded.status === "blocked") {
    return {
      reasonCode: normalizeConversationMailboxReasonCode(
        decoded.reasonCode,
        "payload.decode_unavailable",
      ),
      retryable: decoded.retryable,
      status: "blocked",
    };
  }

  if (!decodedWakeMatchesMailboxItem(decoded.wake, input.item.item)) {
    return {
      reasonCode: "payload.decode_mismatch",
      retryable: false,
      status: "blocked",
    };
  }

  input.onDecodedConversationWake?.(decoded.wake);

  const stageAssistantInputEvent =
    input.stageAssistantInputEvent ?? stageHostedConversationAssistantInputEvent;

  const importConversationWake =
    input.importConversationWake ?? importHostedConversationWakeWithLocalInbox;
  const loadAttachmentEvidenceCapture =
    input.loadAttachmentEvidenceCapture
    ?? loadHostedConversationAttachmentEvidenceCapture;
  const prepareWakeContext =
    input.prepareWakeContext ?? prepareHostedConversationMailboxWakeContext;
  let pendingReplyEligible = true;
  let autoReplyPreparedAtEpochMs: number | null = null;
  let pendingIndexEnsuredAtEpochMs: number | null = null;
  assertHostedConversationMailboxImportLive(input.signal ?? null);
  if (!input.prepareWakeContext) {
    await requireHostedBootstrapForWake(input.vaultRoot, decoded.wake);
    const assistantRuntimeState = await prepareHostedAssistantAutoReplyForWake(
      input.vaultRoot,
      decoded.wake,
      {
        ...input.runtime.forwardedEnv,
        ...input.runtime.userEnv,
      },
      input.runtime.resolvedConfig,
      { assistantBootstrap: input.assistantBootstrap },
    );
    autoReplyPreparedAtEpochMs = Date.now();
    pendingReplyEligible = isHostedConversationMailboxPendingReplyEligible({
      assistantRuntimeState,
      wake: decoded.wake,
    });
  }
  if (
    isHostedLinqConversationMessageWake(decoded.wake)
    && decoded.wake.message.linqMessage.isFromMe === true
  ) {
    pendingReplyEligible = false;
  }

  const assistantTarget = isHostedLinqConversationMessageWake(decoded.wake)
      && decoded.wake.message.linqMessage.isFromMe === true
      && normalizeHostedAssistantInputSourceMetadataToken(
        decoded.wake.message.linqMessage.replyToMessageId ?? null,
      )
    ? input.assistantTarget
      ?? await readHostedAssistantExecutionDefaultTarget({
        runtimeEnv: {
          ...input.runtime.forwardedEnv,
          ...input.runtime.userEnv,
        },
      })
    : null;

  assertHostedConversationMailboxImportLive(input.signal ?? null);
  if (!pendingReplyEligible) {
    await ensureHostedPendingAssistantInputIndex({
      vaultRoot: input.vaultRoot,
    });
    pendingIndexEnsuredAtEpochMs = Date.now();
  }

  assertHostedConversationMailboxImportLive(input.signal ?? null);
  const stagedInput = await stageAssistantInputEvent({
    assistantTarget,
    item: input.item,
    vaultRoot: input.vaultRoot,
    wake: decoded.wake,
  });
  const foregroundAssistantInputId =
    pendingReplyEligible && input.item.durablyConsumed !== true
      ? stagedInput.inputId
      : null;
  const inboxProjectionRequired = requiresHostedConversationInboxProjection({
    attachmentDescriptorCount: stagedInput.attachmentDescriptorCount,
    wake: decoded.wake,
  });
  const attachmentAdmissionDeferred = stagedInput.attachmentEvidenceRequired;
  let pendingIndexEnqueueMs = 0;
  let activeTurnNotifyMs = 0;
  const notifyActiveTurnInputAvailable = async (): Promise<void> => {
    if (!foregroundAssistantInputId) {
      return;
    }
    const notifyStartedAt = performance.now();
    await notifyAssistantActiveTurnInputAvailableForInputIds({
      inputIds: [foregroundAssistantInputId],
      ...(input.signal ? { signal: input.signal } : {}),
      vault: input.vaultRoot,
    });
    activeTurnNotifyMs += Math.round(performance.now() - notifyStartedAt);
  };
  const enqueuePendingReply = async (): Promise<void> => {
    if (!foregroundAssistantInputId) {
      return;
    }
    const enqueueStartedAt = performance.now();
    await stagedInput.enqueuePendingReply();
    pendingIndexEnqueueMs += Math.round(performance.now() - enqueueStartedAt);
    recordHostedConversationPendingReplyAdmittedBestEffort({
      inputId: foregroundAssistantInputId,
      runtime: input.runtime,
      runtimeAttemptId: input.runtimeAttemptId ?? null,
      wake: decoded.wake,
    });
  };
  if (input.item.durablyConsumed !== true) {
    const latencyMilestones = withHostedConversationImportLatencyMilestones({
      autoReplyPreparedAtEpochMs,
      decodeDoneAtEpochMs,
      decodeStartedAtEpochMs,
      latencyMilestones: input.latencyMilestones ?? null,
      pendingIndexEnsuredAtEpochMs,
      stagedAtEpochMs: Date.now(),
    });
    if (
      !isHostedLinqConversationMessageWake(decoded.wake)
      || decoded.wake.message.linqMessage.isFromMe !== true
    ) {
      notifyConversationInputStagedBestEffort(
        input.onConversationActivityObserved ?? null,
        stagedInput.receivedAt,
      );
      if (foregroundAssistantInputId) {
        notifyForegroundConversationInputStagedBestEffort(
          input.onConversationInputStaged ?? null,
          readHostedConversationMessageReplyChannel(decoded.wake.message),
        );
      }
    }
    recordHostedConversationLatencyTraceAssistantInputStagedBestEffort({
      inputId: stagedInput.inputId,
      item: input.item,
      latencyMilestones,
      runtime: input.runtime,
      runtimeAttemptId: input.runtimeAttemptId ?? null,
      wake: decoded.wake,
    });
  }

  const linqDeliveryContext = buildHostedAssistantLinqDeliveryContextFromWake(
    decoded.wake,
    { mailboxItemId: input.item.item.id },
  );
  const emailDeliveryContext = buildHostedAssistantEmailDeliveryContextFromWake(decoded.wake);
  const importedOutcome = {
    ...(foregroundAssistantInputId ? { assistantInputId: foregroundAssistantInputId } : {}),
    captureId: null,
    ...(emailDeliveryContext ? { emailDeliveryContext } : {}),
    ...(linqDeliveryContext ? { linqDeliveryContext } : {}),
    metrics: createEmptyHostedConversationWakeMetrics(),
    status: "imported" as const,
  };
  const cancelInputTyping = startHostedConversationAttachmentTyping({
    stagedInput,
    foregroundAssistantInputId,
    linqDeliveryContext,
    runtime: input.runtime,
    runtimeAttemptId: input.runtimeAttemptId,
    signal: input.signal,
    typingSignal: input.typingSignal,
  });
  let importSucceeded = false;
  return {
    status: "staged",
    cancelUnadmittedTyping() {
      if (!importSucceeded) cancelInputTyping?.();
    },
    async complete(preparedProjection) {
      try {
        if (!attachmentAdmissionDeferred) {
          await enqueuePendingReply();
          await notifyActiveTurnInputAvailable();
        }
        if (!inboxProjectionRequired) {
          importSucceeded = true;
          return importedOutcome;
        }
        const projectionEffect = await projectHostedConversationAssistantInputBestEffort({
          importConversationWake,
          preparedProjection,
          loadAttachmentEvidenceCapture,
          prepareWakeContext,
          runtime: input.runtime,
          signal: input.signal ?? null,
          stagedInput,
          vaultRoot: input.vaultRoot,
          wake: decoded.wake,
        });
        if (attachmentAdmissionDeferred) {
          assertHostedConversationMailboxImportLive(input.signal ?? null);
        }
        if (projectionEffect.retryReasonCode) {
          return {
            reasonCode: projectionEffect.retryReasonCode,
            retryable: true,
            status: "blocked",
          };
        }
        if (
          attachmentAdmissionDeferred
          && !await hasSettledHostedConversationAttachmentEvidence({
            effect: projectionEffect.effect,
            stagedInput,
            vaultRoot: input.vaultRoot,
          })
        ) {
          return {
            reasonCode:
              projectionEffect.effect.reasonCode
              ?? CONVERSATION_ATTACHMENT_EVIDENCE_UPDATE_FAILED_REASON,
            retryable: true,
            status: "blocked",
          };
        }
        if (attachmentAdmissionDeferred) {
          await enqueuePendingReply();
          await notifyActiveTurnInputAvailable();
        }
        importSucceeded = true;
        return {
          ...importedOutcome,
          conversationImportTiming: projectionEffect.timing,
          ...(projectionEffect.effect.reasonCode ? { reasonCode: projectionEffect.effect.reasonCode } : {}),
        };
      } finally {
        emitHostedExecutionStructuredLog({
          component: "runtime", phase: "wake.running", level: "info",
          message: "Hosted conversation import admission timing.",
          details: { pendingIndexEnqueueMs, activeTurnNotifyMs },
        });
        if (!importSucceeded) cancelInputTyping?.();
      }
    },
  };
}

function startHostedConversationAttachmentTyping(input: {
  stagedInput: HostedConversationMailboxAssistantInputStageResult;
  foregroundAssistantInputId: string | null;
  linqDeliveryContext: HostedAssistantLinqDeliveryContext | null;
  runtime: HostedConversationMailboxRuntime;
  runtimeAttemptId?: string | null;
  signal?: AbortSignal | null;
  typingSignal?: AbortSignal | null;
}): ReturnType<typeof startHostedLinqInputTyping> {
  if (!input.foregroundAssistantInputId || !input.stagedInput.attachmentEvidenceRequired) {
    return null;
  }
  return startHostedLinqInputTyping({
    effectsPort: input.runtime.platform.effectsPort,
    inputId: input.foregroundAssistantInputId,
    runtimeAttemptId: input.runtimeAttemptId,
    forwardedEnv: input.runtime.forwardedEnv,
    latencyTraceContext: input.runtimeAttemptId ? {
      assistantInputIds: [input.foregroundAssistantInputId],
      latencyTracePort: input.runtime.platform.latencyTracePort,
      runtimeAttemptId: input.runtimeAttemptId,
      source: "linq",
    } : null,
    linqDeliveryContext: input.linqDeliveryContext,
    providerFetch: input.runtime.platform.providerFetch,
    // An admitted preparation outlives an import pass yielding to foreground
    // work. Import failure still cancels it; the turn rebinds its owner.
    signal: input.typingSignal ?? input.signal ?? undefined,
    userEnv: input.runtime.userEnv,
  });
}

async function importHostedConversationMailboxAudioPair(
  input: Omit<HostedConversationMailboxImportInput, "item">,
  items: Parameters<HostedMailboxAudioPairImport>[0],
): ReturnType<HostedMailboxAudioPairImport> {
  // Custom local importers retain their original serial contract.
  if (input.importConversationWake) return null;
  const decoded = await decodeHostedConversationMailboxAudioPair(input, items);
  if (!decoded) return null;

  const prepareWakeContext = input.prepareWakeContext ?? prepareHostedConversationMailboxWakeContext;
  const staged: HostedConversationMailboxStagedImport[] = [];
  try {
    const prepareMs: number[] = [];
    const wakes = [decoded[0].wake, decoded[1].wake] as const;
    for (const index of [0, 1] as const) {
      assertHostedConversationMailboxImportLive(input.signal ?? null);
      const wake = wakes[index];
      const item = await stageHostedConversationMailboxItem({
        ...input,
        item: items[index],
      }, {
        // Reuse the exact validated payload and its measured decode span.
        result: { status: "decoded", wake },
        startedAt: decoded[index].startedAt,
        doneAt: decoded[index].doneAt,
      });
      if (item.status !== "staged") {
        if (index === 0) return [item, null];
        const prior = await staged[0]!.complete();
        return [prior, prior.status === "imported" ? item : null];
      }
      staged.push(item);
      const startedAt = Date.now();
      try {
        await prepareWakeContext({ runtime: input.runtime, vaultRoot: input.vaultRoot, wake });
      } catch (error) {
        assertHostedConversationMailboxImportLive(input.signal ?? null);
        const failed: HostedConversationPreparedProjection = {
          status: "failed", error, prepareMs: elapsedHostedConversationImportMs(startedAt), importMs: 0,
        };
        if (index === 0) return [await item.complete(failed), null];
        const prior = await staged[0]!.complete();
        return [prior, prior.status === "imported" ? await item.complete(failed) : null];
      }
      prepareMs.push(elapsedHostedConversationImportMs(startedAt));
    }
    assertHostedConversationMailboxImportLive(input.signal ?? null);
    const projectionStartedAt = Date.now();
    let preparation: Awaited<ReturnType<HostedConversationEventsModule["prepareHostedConversationAudioPairIntoLocalInbox"]>>;
    try {
      const { prepareHostedConversationAudioPairIntoLocalInbox } = await loadHostedConversationEventsModule();
      preparation = await prepareHostedConversationAudioPairIntoLocalInbox({
        wakes, runtime: input.runtime, signal: input.signal ?? null, vaultRoot: input.vaultRoot,
      });
    } catch (error) {
      assertHostedConversationMailboxImportLive(input.signal ?? null);
      // Loading/opening failures keep the existing projection failure owner. The
      // preparation owner joins every started operation before it can throw.
      return [await staged[0]!.complete({
        status: "failed", error, prepareMs: prepareMs[0]!,
        importMs: elapsedHostedConversationImportMs(projectionStartedAt),
      }), null];
    }
    const { results: prepared, timing } = preparation;
    const complete = (index: 0 | 1) => {
      const projection = prepared[index];
      if (!projection) return null;
      return staged[index]!.complete({
        prepareMs: prepareMs[index]!,
        importMs: projection.elapsedMs,
        ...(projection.status === "failed"
          ? { status: "failed" as const, error: projection.error }
          : {
              status: "prepared" as const,
              imported: { captureId: projection.result.capture?.captureId ?? null, metrics: projection.result.metrics },
            }),
      });
    };
    const firstOutcome = await complete(0);
    if (!firstOutcome) throw new Error("Hosted audio pair is missing its first preparation.");
    // The sibling's parser result is durable and replayable even when an earlier input
    // blocks. Do not publish sibling attachment evidence, pending visibility, or notify.
    if (firstOutcome.status !== "imported") return [firstOutcome, null];
    return [
      { ...firstOutcome, conversationImportTiming: { ...firstOutcome.conversationImportTiming, ...timing } },
      await complete(1),
    ];
  } finally {
    for (const item of staged) item.cancelUnadmittedTyping();
  }
}

/** Decode lookahead without staging or starting media; a declined pair has no mutations. */
async function decodeHostedConversationMailboxAudioPair(
  input: Omit<HostedConversationMailboxImportInput, "item">,
  items: Parameters<HostedMailboxAudioPairImport>[0],
) {
  assertHostedConversationMailboxImportLive(input.signal ?? null);
  const firstDecodeStartedAt = Date.now();
  const first = await decodeHostedConversationMailboxItem({ ...input, item: items[0] });
  const firstDecodeDoneAt = Date.now();
  if (first.status !== "decoded") return null;
  const firstKey = hostedConversationAudioPreparationKey(items[0], first.wake);
  if (firstKey === null) return null;
  const secondDecodeStartedAt = Date.now();
  let second: HostedConversationMailboxPayloadDecodeResult;
  try {
    second = await decodeHostedConversationMailboxItem({ ...input, item: items[1] });
  } catch {
    // Lookahead is optional and has not mutated anything. Preserve the first
    // item's ordinary import when a later decoder is unavailable or rejects.
    assertHostedConversationMailboxImportLive(input.signal ?? null);
    return null;
  }
  const secondDecodeDoneAt = Date.now();
  if (second.status !== "decoded"
    || hostedConversationAudioPreparationKey(items[1], second.wake) !== firstKey) return null;
  // Duplicate capture identities cannot own independent parser preparations.
  if (first.wake.eventId === second.wake.eventId
    || (isHostedLinqConversationMessageWake(first.wake)
      && isHostedLinqConversationMessageWake(second.wake)
      && first.wake.message.linqMessage.messageId === second.wake.message.linqMessage.messageId)) return null;

  return [
    { ...first, startedAt: firstDecodeStartedAt, doneAt: firstDecodeDoneAt },
    { ...second, startedAt: secondDecodeStartedAt, doneAt: secondDecodeDoneAt },
  ] as const;
}

function hostedConversationAudioPreparationKey(
  item: HostedMailboxResolvedImportItem,
  wake: HostedExecutionConversationMessageWake,
): string | null {
  if (item.durablyConsumed === true || !decodedWakeMatchesMailboxItem(wake, item.item)
    || !isHostedLinqConversationMessageWake(wake)) return null;
  const message = wake.message.linqMessage;
  if (message.isFromMe || message.threadIsDirect !== true
    || message.editedTextPartIndex != null || message.editedSourceInputId != null
    || message.affirmativeReaction === true || wake.message.groupParticipantAdded === true
    || wake.message.groupReactionContext != null) return null;
  if (!hasSingleHostedAudioAttachment(message.parts)) return null;
  const event = createHostedConversationAssistantInputEvent({ item, wake });
  if (!event.conversation || !event.replyTarget?.threadId) return null;
  // Use the existing conversation/reply identity builders. Raw scope values stay
  // batch-local and are never persisted or logged as preparation metadata.
  return JSON.stringify({
    conversation: event.conversation,
    replyTarget: { channel: event.replyTarget.channel, threadId: event.replyTarget.threadId },
    routeAuthority: wake.message.routeAuthority ?? null,
    from: message.from,
    replyToMessageId: message.replyToMessageId ?? null,
    replyToPartIndex: message.replyToPartIndex ?? null,
  });
}

function hasSingleHostedAudioAttachment(
  parts: Extract<HostedExecutionConversationMessageWake["message"], { channel: "linq" }>["linqMessage"]["parts"],
): boolean {
  const attachments = parts.filter((part) => part.type !== "text");
  if (attachments.length !== 1) return false;
  const attachment = attachments[0];
  if (!attachment || (attachment.type !== "voice_memo" && attachment.type !== "media")) return false;
  const mime = attachment.mimeType?.toLowerCase();
  return mime ? mime.startsWith("audio/") : attachment.type === "voice_memo";
}

async function decodeHostedConversationMailboxItem(input: Pick<
  HostedConversationMailboxImportInput, "decodePayload" | "item"
>): Promise<HostedConversationMailboxPayloadDecodeResult> {
  return await input.decodePayload.decode({
    itemRef: {
      dedupeKey: input.item.item.dedupeKey,
      id: input.item.item.id,
      kind: input.item.item.kind,
      lane: input.item.item.lane,
      laneSeq: input.item.item.laneSeq,
      occurredAt: input.item.item.occurredAt,
      userId: input.item.item.userId,
    },
    payloadCiphertext: input.item.payload.payloadCiphertext,
    payloadRequestId: input.item.payload.requestId,
    payloadSchema: input.item.payload.payloadSchema,
    payloadSource: input.item.payload.source,
  });
}

function withHostedConversationImportLatencyMilestones(input: {
  autoReplyPreparedAtEpochMs: number | null;
  decodeDoneAtEpochMs: number;
  decodeStartedAtEpochMs: number;
  latencyMilestones?: HostedRuntimeLatencyTraceStagedMilestones | null;
  pendingIndexEnsuredAtEpochMs: number | null;
  stagedAtEpochMs: number;
}): HostedRuntimeLatencyTraceStagedMilestones {
  const latencyMilestones = input.latencyMilestones ?? {};
  const phaseBreakdown = latencyMilestones.phaseBreakdown ?? { schemaVersion: 1 };
  return {
    ...latencyMilestones,
    phaseBreakdown: {
      ...phaseBreakdown,
      schemaVersion: phaseBreakdown.schemaVersion ?? 1,
      import: {
        ...(phaseBreakdown.import ?? {}),
        decodeStartedAtEpochMs: input.decodeStartedAtEpochMs,
        decodeDoneAtEpochMs: input.decodeDoneAtEpochMs,
        ...(input.autoReplyPreparedAtEpochMs === null
          ? {}
          : { autoReplyPreparedAtEpochMs: input.autoReplyPreparedAtEpochMs }),
        ...(input.pendingIndexEnsuredAtEpochMs === null
          ? {}
          : { pendingIndexEnsuredAtEpochMs: input.pendingIndexEnsuredAtEpochMs }),
        stagedAtEpochMs: input.stagedAtEpochMs,
      },
    },
  };
}

function notifyConversationInputStagedBestEffort(
  notify: ((receivedAtEpochMs: number) => void) | null,
  receivedAt: string | null,
): void {
  const receivedAtEpochMs = receivedAt === null ? NaN : Date.parse(receivedAt);
  if (!notify || !Number.isSafeInteger(receivedAtEpochMs)
    || receivedAtEpochMs < 0 || receivedAtEpochMs > Date.now()) {
    return;
  }
  try {
    notify(receivedAtEpochMs);
  } catch {
    // An optional warmth observation must not undo durable input admission.
  }
}

function notifyForegroundConversationInputStagedBestEffort(
  notify: ((
    channel: HostedExecutionConversationMessageChannel,
  ) => void) | null,
  channel: HostedExecutionConversationMessageChannel,
): void {
  if (!notify) {
    return;
  }
  try {
    notify(channel);
  } catch {
    // Process preparation and foreground yielding are best-effort hints.
  }
}

function recordHostedConversationLatencyTraceAssistantInputStagedBestEffort(input: {
  inputId: string;
  item: HostedMailboxResolvedImportItem;
  latencyMilestones?: HostedRuntimeLatencyTraceStagedMilestones | null;
  runtime: Pick<NormalizedHostedAssistantRuntimeConfig, "platform">;
  runtimeAttemptId?: string | null;
  wake: HostedExecutionConversationMessageWake;
}): void {
  const source = readHostedIngressLatencySource(input.wake.message.channel);
  if (!source) {
    return;
  }
  const latencyTracePort = input.runtime.platform.latencyTracePort ?? null;
  if (!latencyTracePort) {
    return;
  }

  const latencyMilestones = sanitizeHostedConversationWakeLatencyMilestones({
    latencyMilestones: input.latencyMilestones ?? null,
    wake: input.wake,
  });

  try {
    recordHostedStagedLatencyTraceBestEffort(latencyTracePort, {
      event: {
        assistantInputId: input.inputId,
        at: new Date().toISOString(),
        mailboxItemId: input.item.item.id,
        ...(latencyMilestones?.runnerJobAcceptedAt === undefined
          ? {}
          : { runnerJobAcceptedAt: latencyMilestones.runnerJobAcceptedAt }),
        runtimeAttemptId: input.runtimeAttemptId ?? null,
        ...(latencyMilestones?.runtimePhaseStartedAt === undefined
          ? {}
          : { runtimePhaseStartedAt: latencyMilestones.runtimePhaseStartedAt }),
        ...(latencyMilestones?.phaseBreakdown === undefined
          ? {}
          : { phaseBreakdown: latencyMilestones.phaseBreakdown }),
        source,
        type: "assistant_input_staged",
        ...(latencyMilestones?.workspaceRestoreDoneAt === undefined
          ? {}
          : { workspaceRestoreDoneAt: latencyMilestones.workspaceRestoreDoneAt }),
      },
    });
  } catch {
    // Latency traces are diagnostic-only and must not affect runtime progress.
  }
}

function recordHostedConversationPendingReplyAdmittedBestEffort(input: {
  inputId: string;
  runtime: Pick<NormalizedHostedAssistantRuntimeConfig, "platform">;
  runtimeAttemptId?: string | null;
  wake: HostedExecutionConversationMessageWake;
}): void {
  try {
    const source = readHostedIngressLatencySource(input.wake.message.channel);
    const runtimeAttemptId = input.runtimeAttemptId?.trim() ?? "";
    if (!source || !runtimeAttemptId) {
      return;
    }
    recordHostedAssistantMilestonesBestEffort({
      context: {
        assistantInputIds: [input.inputId],
        latencyTracePort: input.runtime.platform.latencyTracePort,
        runtimeAttemptId,
        source,
      },
      milestones: [{
        at: new Date().toISOString(),
        milestone: "pending_reply_admitted",
      }],
    });
  } catch {
    // Latency traces are diagnostic-only and must not affect pending admission.
  }
}

function sanitizeHostedConversationWakeLatencyMilestones(input: {
  latencyMilestones?: HostedRuntimeLatencyTraceStagedMilestones | null;
  wake: HostedExecutionConversationMessageWake;
}): HostedRuntimeLatencyTraceStagedMilestones | null {
  const latencyMilestones = input.latencyMilestones ?? null;
  const phaseBreakdown = latencyMilestones?.phaseBreakdown;
  const wakeBreakdown = phaseBreakdown?.wake;
  if (!phaseBreakdown || !wakeBreakdown) {
    return latencyMilestones;
  }

  const runtimeWakeNotifiedAtEpochMs = wakeBreakdown.runtimeWakeNotifiedAtEpochMs;
  if (typeof runtimeWakeNotifiedAtEpochMs !== "number") {
    return latencyMilestones;
  }

  const mailboxOccurredAtEpochMs = Date.parse(input.wake.occurredAt);
  if (
    !Number.isFinite(mailboxOccurredAtEpochMs)
    || mailboxOccurredAtEpochMs <= runtimeWakeNotifiedAtEpochMs + RUNTIME_WAKE_NOTIFY_STALE_SKEW_TOLERANCE_MS
  ) {
    return latencyMilestones;
  }

  const {
    runtimeWakeNotifiedAtEpochMs: _staleRuntimeWakeNotifiedAtEpochMs,
    ...wakeWithoutStaleNotify
  } = wakeBreakdown;
  // Only the runtime notify timestamp failed attribution. The foreground
  // wait/import timestamps are local observations for this import attempt; with
  // runtimeWakeNotifiedAtEpochMs absent, they are not treated as a causal wake.
  if (Object.keys(wakeWithoutStaleNotify).length === 0) {
    const { wake: _staleWake, ...phaseBreakdownWithoutStaleWake } = phaseBreakdown;
    return {
      ...latencyMilestones,
      phaseBreakdown: phaseBreakdownWithoutStaleWake,
    };
  }

  return {
    ...latencyMilestones,
    phaseBreakdown: {
      ...phaseBreakdown,
      wake: wakeWithoutStaleNotify,
    },
  };
}

async function projectHostedConversationAssistantInputBestEffort(input: {
  preparedProjection?: HostedConversationPreparedProjection;
  importConversationWake: HostedConversationMailboxLocalImporter;
  loadAttachmentEvidenceCapture: HostedConversationMailboxAttachmentEvidenceCaptureLoader;
  prepareWakeContext: HostedConversationMailboxWakeContextPreparer;
  runtime: HostedConversationMailboxRuntime;
  signal?: AbortSignal | null;
  stagedInput: HostedConversationMailboxAssistantInputStageResult;
  vaultRoot: string;
  wake: HostedExecutionConversationMessageWake;
}): Promise<{
  effect: HostedMailboxPostCheckpointEffectResult;
  retryReasonCode: string | null;
  timing: HostedMailboxConversationImportTiming;
}> {
  const projectionStartedAt = Date.now();
  // Pair preparation happened before this ordered projection. These remain summed
  // per-input spans, not a batch wall-time or isolated transcription measurement.
  const elapsedBeforeProjection = input.preparedProjection
    ? input.preparedProjection.prepareMs + input.preparedProjection.importMs
    : 0;
  const projectionElapsedMs = () =>
    elapsedBeforeProjection + elapsedHostedConversationImportMs(projectionStartedAt);
  const timing: HostedMailboxConversationImportTiming = {};
  let prepareStartedAt: number | null = null;
  let importStartedAt: number | null = null;
  let imported: HostedConversationMailboxLocalImportResult;
  try {
    if (input.preparedProjection) {
      timing.projectionPrepareMs = input.preparedProjection.prepareMs;
      timing.projectionImportMs = input.preparedProjection.importMs;
      if (input.preparedProjection.status === "failed") throw input.preparedProjection.error;
      imported = input.preparedProjection.imported;
      assertHostedConversationMailboxImportLive(input.signal ?? null);
    } else {
      prepareStartedAt = Date.now();
      await input.prepareWakeContext({
        runtime: input.runtime,
        vaultRoot: input.vaultRoot,
        wake: input.wake,
      });
      timing.projectionPrepareMs = elapsedHostedConversationImportMs(prepareStartedAt);
      assertHostedConversationMailboxImportLive(input.signal ?? null);
      importStartedAt = Date.now();
      imported = await input.importConversationWake({
        runtime: input.runtime,
        signal: input.signal ?? null,
        vaultRoot: input.vaultRoot,
        wake: input.wake,
      });
      assertHostedConversationMailboxImportLive(input.signal ?? null);
      timing.projectionImportMs = elapsedHostedConversationImportMs(importStartedAt);
    }
    if (imported.capturePersistMs !== undefined) {
      timing.projectionCapturePersistMs = imported.capturePersistMs;
    }
  } catch (error) {
    if (shouldRecordHostedConversationAttachmentEvidence(input.stagedInput)) {
      assertHostedConversationMailboxImportLive(input.signal ?? null);
    }
    if (timing.projectionPrepareMs === undefined && prepareStartedAt !== null) {
      timing.projectionPrepareMs = elapsedHostedConversationImportMs(prepareStartedAt);
    }
    if (timing.projectionImportMs === undefined && importStartedAt !== null) {
      timing.projectionImportMs = elapsedHostedConversationImportMs(importStartedAt);
    }

    if (
      input.stagedInput.attachmentEvidenceRequired
      && isHostedConversationCanonicalWriteContention(error)
    ) {
      // An outstanding best-effort attachment backup still owns canonical
      // writes. The reply is not admitted yet, so keep this attachment pending
      // for the mailbox retry instead of recording terminal failed evidence.
      timing.projectionTotalMs = projectionElapsedMs();
      return {
        effect: {
          attachmentEvidenceUpdated: null,
          kind: "inbox_projection",
          projectionUpdated: null,
          reasonCode: CONVERSATION_CANONICAL_WRITE_BUSY_REASON,
          status: "failed",
        },
        retryReasonCode: CONVERSATION_CANONICAL_WRITE_BUSY_REASON,
        timing,
      };
    }

    const reasonCode = readHostedConversationProjectionFailureReason(error);
    const projectionUpdated = await recordHostedConversationProjectionBestEffort(input.stagedInput, {
      captureId: null,
      reasonCode,
      status: "failed",
    });
    const attachmentEvidenceStartedAt = Date.now();
    const attachmentEvidenceUpdated = await recordHostedConversationAttachmentEvidenceFailureBestEffort({
      optionalInboxCaptureId: null,
      reasonCode: readHostedConversationAttachmentEvidenceFailureReason(error),
      stagedInput: input.stagedInput,
    });
    timing.attachmentEvidenceMs = elapsedHostedConversationImportMs(attachmentEvidenceStartedAt);
    timing.projectionTotalMs = projectionElapsedMs();
    return {
      effect: {
        attachmentEvidenceUpdated,
        kind: "inbox_projection",
        projectionUpdated,
        reasonCode,
        status: "failed",
      },
      retryReasonCode: null,
      timing,
    };
  }

  if (hasHostedConversationParserRetry(imported.metrics)) {
    timing.projectionTotalMs = projectionElapsedMs();
    return {
      effect: {
        attachmentEvidenceUpdated: null,
        kind: "inbox_projection",
        projectionUpdated: null,
        reasonCode: null,
        status: "succeeded",
      },
      retryReasonCode: CONVERSATION_PARSER_RETRY_REASON,
      timing,
    };
  }

  if (!imported.captureId) {
    timing.projectionTotalMs = projectionElapsedMs();
    return {
      effect: {
        attachmentEvidenceUpdated: null,
        kind: "inbox_projection",
        projectionUpdated: null,
        reasonCode: null,
        status: "succeeded",
      },
      retryReasonCode: null,
      timing,
    };
  }

  const projectionUpdated = await recordHostedConversationProjectionBestEffort(input.stagedInput, {
    captureId: imported.captureId,
    reasonCode: null,
    status: "succeeded",
  });
  const attachmentEvidenceStartedAt = Date.now();
  const attachmentEvidenceResult = await recordHostedConversationAttachmentEvidenceFromProjectionBestEffort({
    captureId: imported.captureId,
    loadAttachmentEvidenceCapture: input.loadAttachmentEvidenceCapture,
    requestId: input.wake.eventId,
    stagedInput: input.stagedInput,
    vaultRoot: input.vaultRoot,
  });
  timing.attachmentEvidenceMs = elapsedHostedConversationImportMs(attachmentEvidenceStartedAt);
  timing.projectionTotalMs = projectionElapsedMs();
  return {
    effect: buildHostedConversationProjectionEffectResult({
      attachmentEvidenceResult,
      projectionUpdated,
    }),
    retryReasonCode: null,
    timing,
  };
}

function elapsedHostedConversationImportMs(startedAtEpochMs: number): number {
  return Math.max(0, Date.now() - startedAtEpochMs);
}

function hasHostedConversationParserRetry(metrics: HostedConversationWakeMetrics): boolean {
  return typeof metrics.nextWakeAt === "string" && metrics.nextWakeAt.trim().length > 0;
}

function buildHostedConversationProjectionEffectResult(input: {
  attachmentEvidenceResult: HostedConversationAttachmentEvidenceUpdateResult;
  projectionUpdated: boolean;
}): HostedMailboxPostCheckpointEffectResult {
  const reasonCode = input.projectionUpdated
    ? input.attachmentEvidenceResult.reasonCode
    : CONVERSATION_PROJECTION_UPDATE_FAILED_REASON;
  const status =
    input.projectionUpdated
    && input.attachmentEvidenceResult.updated !== false
    && !input.attachmentEvidenceResult.reasonCode
      ? "succeeded"
      : "partial";

  return {
    attachmentEvidenceUpdated: input.attachmentEvidenceResult.updated,
    kind: "inbox_projection",
    projectionUpdated: input.projectionUpdated,
    reasonCode,
    status,
  };
}

async function recordHostedConversationAttachmentEvidenceFromProjectionBestEffort(input: {
  captureId: string;
  loadAttachmentEvidenceCapture: HostedConversationMailboxAttachmentEvidenceCaptureLoader;
  requestId: string | null;
  stagedInput: HostedConversationMailboxAssistantInputStageResult;
  vaultRoot: string;
}): Promise<HostedConversationAttachmentEvidenceUpdateResult> {
  if (!shouldRecordHostedConversationAttachmentEvidence(input.stagedInput)) {
    return {
      reasonCode: null,
      updated: null,
    };
  }

  try {
    const capture = await input.loadAttachmentEvidenceCapture({
      captureId: input.captureId,
      requestId: input.requestId,
      vaultRoot: input.vaultRoot,
    });
    const updated = await recordHostedConversationAttachmentEvidenceBestEffort({
      attachmentEvidence:
        createHostedConversationAttachmentEvidenceFromCapture({
          capture,
          source: "hosted-inbox-projection",
        }),
      stagedInput: input.stagedInput,
    });
    return {
      reasonCode: updated ? null : CONVERSATION_ATTACHMENT_EVIDENCE_UPDATE_FAILED_REASON,
      updated,
    };
  } catch (error) {
    const reasonCode = readHostedConversationAttachmentEvidenceFailureReason(error);
    const updated = await recordHostedConversationAttachmentEvidenceFailureBestEffort({
      optionalInboxCaptureId: input.captureId,
      reasonCode,
      stagedInput: input.stagedInput,
    });
    return {
      reasonCode,
      updated,
    };
  }
}

function assertHostedConversationMailboxImportLive(signal: AbortSignal | null): void {
  if (signal?.aborted) {
    throw readHostedConversationMailboxAbortReason(
      new DOMException("Aborted", "AbortError"),
      signal,
    );
  }
}

function readHostedConversationMailboxAbortReason(
  error: unknown,
  signal: AbortSignal | null,
): unknown {
  return signal?.reason ?? error;
}

async function loadHostedConversationAttachmentEvidenceCapture(input: {
  captureId: string;
  requestId: string | null;
  vaultRoot: string;
}): Promise<HostedConversationMailboxAttachmentEvidenceCapture> {
  return createIntegratedInboxServices().listAttachments({
    captureId: input.captureId,
    requestId: input.requestId,
    vault: input.vaultRoot,
  });
}

function createHostedConversationAttachmentEvidenceFromCapture(input: {
  capture: HostedConversationMailboxAttachmentEvidenceCapture;
  source: NonNullable<AssistantInputAttachmentEvidence["source"]>;
}): AssistantInputAttachmentEvidence {
  return createAssistantInputAttachmentEvidenceFromInboxCapture({
    capture: input.capture,
    source: input.source,
  });
}

async function importHostedConversationWakeWithLocalInbox(input: {
  runtime: HostedConversationMailboxRuntime;
  signal?: AbortSignal | null;
  vaultRoot: string;
  wake: HostedExecutionConversationMessageWake;
}): Promise<HostedConversationMailboxLocalImportResult> {
  const {
    importHostedConversationMessageWakeIntoLocalInbox,
  } = await loadHostedConversationEventsModule();
  const result = await importHostedConversationMessageWakeIntoLocalInbox(input);
  return {
    captureId: result.capture?.captureId ?? null,
    metrics: result.metrics,
    capturePersistMs: result.capturePersistMs,
  };
}

function loadHostedConversationEventsModule(): Promise<HostedConversationEventsModule> {
  if (!hostedConversationEventsModulePromise) {
    const modulePromise = import("./events/conversation.ts").catch((error: unknown) => {
      if (hostedConversationEventsModulePromise === modulePromise) {
        hostedConversationEventsModulePromise = null;
      }
      throw new HostedConversationEventsModuleLoadError(error);
    });
    hostedConversationEventsModulePromise = modulePromise;
  }
  return hostedConversationEventsModulePromise;
}

async function stageHostedConversationAssistantInputEvent(input: {
  assistantTarget: AssistantModelTarget | null;
  item: HostedMailboxResolvedImportItem;
  vaultRoot: string;
  wake: HostedExecutionConversationMessageWake;
}): Promise<HostedConversationMailboxAssistantInputStageResult> {
  const linqWake = isHostedLinqConversationMessageWake(input.wake)
    ? input.wake
    : null;
  const groupContextAuthorized = linqWake
    && linqWake.message.routeAuthority !== null
    && linqWake.message.routeAuthority !== undefined
    && linqWake.message.linqMessage.threadIsDirect === false;
  const groupParticipantAdded = groupContextAuthorized
    && linqWake?.message.groupParticipantAdded === true;
  const groupReactionContext = groupContextAuthorized
    ? linqWake?.message.groupReactionContext
    : undefined;
  const event = await upsertAssistantInputEvent({
    event: createHostedConversationAssistantInputEvent({
      item: input.item,
      wake: input.wake,
    }),
    vault: input.vaultRoot,
  });
  const selfAuthoredLinq =
    linqWake?.message.linqMessage.isFromMe === true;
  const replyToMessageId = selfAuthoredLinq
    ? normalizeHostedAssistantInputSourceMetadataToken(
        linqWake.message.linqMessage.replyToMessageId ?? null,
      )
    : null;
  if (
    replyToMessageId
    && event.conversation?.source === "linq"
    && event.conversation.threadId
  ) {
    if (!input.assistantTarget) {
      throw new Error(
        "Hosted assistant target is required to preserve an imported Linq reply.",
      );
    }
    await suppressHostedPendingLinqInputAnsweredByExternalReply({
      accountId: event.conversation.accountId,
      assistantReplyEvent: event,
      replyToMessageId,
      target: input.assistantTarget,
      threadId: event.conversation.threadId,
      vaultRoot: input.vaultRoot,
    });
  }
  await recordHostedMailboxAssistantInputItem({
    ...(groupParticipantAdded ? { groupParticipantAdded } : {}),
    ...(groupReactionContext ? { groupReactionContext } : {}),
    ...(input.item.usageRunningLow === true
      ? { usageRunningLow: true as const }
      : {}),
    inputId: event.inputId,
    mailboxItemId: input.item.item.id,
    vault: input.vaultRoot,
  });
  if (selfAuthoredLinq) {
    // Publish terminal proof before indexing. If the evidence write fails, the
    // import fails and no indexed self-authored event can become runnable.
    await writeAssistantAutoReplySuppressionEvidence({
      captureIds: event.projection.captureId
        ? [event.projection.captureId]
        : [],
      inputIds: [event.inputId],
      reason: SELF_AUTHORED_LINQ_INPUT_SUPPRESSION_REASON,
      vault: input.vaultRoot,
    });
    if (input.item.durablyConsumed !== true) {
      await enqueueHostedPendingAssistantInputId({
        hasImageCompletionCandidate: isAssistantHostedImageCompletionEvent(event),
        inputId: event.inputId,
        vaultRoot: input.vaultRoot,
      });
    }
  }
  const projectionRequired = requiresHostedConversationInboxProjection({
    attachmentDescriptorCount: event.content.attachmentDescriptors.length,
    wake: input.wake,
  });
  let projectionStatus = event.projection.status;
  if (
    projectionRequired
    && event.projection.status === "not_attempted"
  ) {
    const updated = await updateAssistantInputProjection({
      inputId: event.inputId,
      projection: {
        status: "pending",
      },
      vault: input.vaultRoot,
    });
    projectionStatus = updated.projection.status;
  }
  if (!projectionRequired && event.projection.status === "pending") {
    const updated = await updateAssistantInputProjection({
      inputId: event.inputId,
      projection: {
        status: "not_attempted",
      },
      vault: input.vaultRoot,
    });
    projectionStatus = updated.projection.status;
  }
  return {
    attachmentDescriptorCount: event.content.attachmentDescriptors.length,
    attachmentEvidenceRequired: requiresHostedAssistantInputAttachmentEvidence({
      attachmentDescriptorCount: event.content.attachmentDescriptors.length,
      projectionStatus,
    }),
    async enqueuePendingReply() {
      if (!event.replyTarget) {
        return;
      }
      await enqueueHostedPendingAssistantInputId({
        hasImageCompletionCandidate: isAssistantHostedImageCompletionEvent(event),
        inputId: event.inputId,
        vaultRoot: input.vaultRoot,
      });
    },
    inputId: event.inputId,
    receivedAt: event.receivedAt,
    async recordAttachmentEvidence(attachmentEvidence) {
      if (attachmentEvidence.status === "failed") {
        const latestEvent = await readAssistantInputEvent({
          inputId: event.inputId,
          vault: input.vaultRoot,
        });
        if (
          isUsefulHostedAttachmentEvidence(
            latestEvent?.attachmentEvidence ?? event.attachmentEvidence,
          )
        ) {
          return false;
        }
      }

      const updated = await updateAssistantInputAttachmentEvidence({
        attachmentEvidence: {
          ...attachmentEvidence,
          updatedAt: new Date().toISOString(),
        },
        inputId: event.inputId,
        preserveUsefulEvidenceOnFailure: true,
        vault: input.vaultRoot,
      });
      return isHostedAssistantInputAttachmentEvidenceSettled(
        updated.attachmentEvidence,
      ) && !(
        attachmentEvidence.status === "failed" &&
        isUsefulHostedAttachmentEvidence(updated.attachmentEvidence)
      );
    },
    async recordProjection(projection) {
      await updateAssistantInputProjection({
        inputId: event.inputId,
        projection: {
          captureId: projection.captureId,
          lastAttemptedAt: new Date().toISOString(),
          reasonCode: projection.reasonCode,
          status: projection.status,
        },
        vault: input.vaultRoot,
      });
    },
  };
}

function isHostedConversationMailboxPendingReplyEligible(input: {
  assistantRuntimeState: HostedAssistantAutoReplyReadinessState;
  wake: HostedExecutionConversationMessageWake;
}): boolean {
  if (!input.assistantRuntimeState.assistantConfigured) {
    return false;
  }

  switch (readHostedConversationMessageReplyChannel(input.wake.message)) {
    case "email":
      return input.assistantRuntimeState.emailAutoReplyEnabled;
    case "linq":
      return input.assistantRuntimeState.linqAutoReplyEnabled;
    case "telegram":
      return input.assistantRuntimeState.telegramAutoReplyEnabled;
    case "voice":
      return input.assistantRuntimeState.voiceAutoReplyEnabled === true;
    default:
      return false;
  }
}

function readHostedConversationProjectionFailureReason(
  error: unknown,
): string {
  if (error instanceof HostedRawEmailMessageMissingError) {
    return CONVERSATION_RAW_EMAIL_MISSING_REASON;
  }

  const errorCode = readHostedConversationFailureCode(error);
  if (errorCode === CONVERSATION_MODULE_LOAD_FAILED_CODE) {
    return CONVERSATION_MODULE_LOAD_FAILED_REASON;
  }
  if (errorCode === "inbox-not-initialized") {
    return CONVERSATION_INBOX_RUNTIME_UNAVAILABLE_REASON;
  }
  if (isRawAttachmentMaterializationFailureCode(errorCode)) {
    return ATTACHMENT_EVIDENCE_PARTIAL_REASON;
  }

  return CONVERSATION_PROJECTION_FAILED_REASON;
}

function readHostedConversationAttachmentEvidenceFailureReason(
  error: unknown,
): string {
  if (error instanceof HostedRawEmailMessageMissingError) {
    return CONVERSATION_RAW_EMAIL_MISSING_REASON;
  }

  const errorCode = readHostedConversationFailureCode(error);
  if (errorCode === CONVERSATION_MODULE_LOAD_FAILED_CODE) {
    return CONVERSATION_MODULE_LOAD_FAILED_REASON;
  }
  if (errorCode === "inbox-not-initialized") {
    return CONVERSATION_INBOX_RUNTIME_UNAVAILABLE_REASON;
  }
  if (isRawAttachmentMaterializationFailureCode(errorCode)) {
    return ATTACHMENT_EVIDENCE_PARTIAL_REASON;
  }

  return CONVERSATION_ATTACHMENT_EVIDENCE_FAILED_REASON;
}

function readHostedConversationFailureCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    const code = readSafeHostedConversationFailureCode(current);
    if (code) {
      return code;
    }
    current = readHostedConversationFailureCause(current);
    if (!current) {
      return null;
    }
  }
  return null;
}

function readSafeHostedConversationFailureCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") {
    return null;
  }
  const normalized = code.trim().toLowerCase().replace(/_/gu, "-");
  return /^[a-z][a-z0-9-]{0,63}$/u.test(normalized) ? normalized : null;
}

function readHostedConversationFailureCause(error: unknown): unknown {
  return error && typeof error === "object" && "cause" in error
    ? (error as { cause?: unknown }).cause
    : null;
}

function isHostedConversationCanonicalWriteContention(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (isActiveCanonicalWriteLockError(current)) {
      return true;
    }
    current = readHostedConversationFailureCause(current);
  }
  return false;
}

function isRawAttachmentMaterializationFailureCode(code: string | null): boolean {
  return code === "enoent" ||
    code === "raw-copy-failed" ||
    code === "raw-materialization-failed" ||
    code === "attachment-materialization-failed";
}

function isUsefulHostedAttachmentEvidence(
  evidence: AssistantInputAttachmentEvidence,
): boolean {
  return evidence.status === "available" || evidence.status === "partial";
}

function createHostedConversationAssistantInputEvent(input: {
  item: HostedMailboxResolvedImportItem;
  wake: HostedExecutionConversationMessageWake;
}): UpsertAssistantInputEventInput {
  const identifierBlind = createHostedAssistantConversationIdentifierBlind({
    secret: readHostedConversationAssistantIdentifierSecret(input.wake),
    userId: input.item.item.userId,
  });
  const content = createHostedConversationAssistantInputContent(
    input.wake,
    identifierBlind,
  );

  return {
    content,
    conversation: createHostedConversationAssistantInputConversation(
      input.wake,
      identifierBlind,
    ),
    occurredAt: input.wake.occurredAt,
    receivedAt: input.item.item.createdAt,
    // A durably-consumed item is a replay of an already-handled message: it
    // must stay in conversation context but never become a reply candidate
    // again. assistant-engine automation/reply.ts gates reply eligibility on a
    // replyTarget channel match (reply.ts:1600, 2073), so staging a null
    // replyTarget keeps the event context-only.
    replyTarget: input.item.durablyConsumed === true
      ? null
      : createHostedConversationAssistantInputReplyTarget(
          input.wake,
        ),
    sourceMetadata: createHostedConversationAssistantInputSourceMetadata(
      input.wake,
      identifierBlind,
    ),
    sourceRef: {
      causalSeq: input.item.item.causalSeq ?? null,
      dedupeKey: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        input.item.item.dedupeKey,
      ),
      eventId: hashHostedAssistantConversationIdentifier(
        identifierBlind,
        input.wake.eventId,
      ),
      itemId: hashHostedAssistantConversationIdentifier(
        identifierBlind,
        input.item.item.id,
      ),
      kind: "hosted-mailbox",
      lane: input.item.item.lane,
      laneSeq: safeHostedAssistantInputTokenOrHash(input.item.item.laneSeq),
      payloadSchema: safeHostedAssistantInputTokenOrHash(input.item.payload.payloadSchema),
      payloadSource: input.item.payload.source,
      source: "hosted-mailbox",
      wakeSchema: "murph.hosted-execution-wake.v1",
    },
  };
}

function createHostedConversationAssistantInputContent(
  wake: HostedExecutionConversationMessageWake,
  identifierBlind: HostedAssistantConversationIdentifierBlind,
): UpsertAssistantInputEventInput["content"] {
  const text = createHostedConversationAssistantInputText(wake);
  return {
    attachmentDescriptors: createHostedConversationAssistantInputAttachmentDescriptors(
      wake,
      identifierBlind,
    ),
    text,
    transcriptText: text,
    userMessageContent: text
      ? [
          {
            text,
            type: "text",
          },
        ]
      : null,
  };
}

function createHostedConversationAssistantInputText(
  wake: HostedExecutionConversationMessageWake,
): string {
  const authoredText = normalizeHostedAssistantInputText(
    readHostedExecutionConversationMessageText(wake.message) ?? "",
  );
  if (wake.message.channel === "voice") {
    if (!authoredText) throw new ContractValidationError("Voice input requires normalized speech text.");
    return authoredText;
  }
  if (wake.message.channel === "companion") {
    return authoredText ?? "Received a file from the app.";
  }
  if (isHostedLinqConversationMessageWake(wake)) {
    if (authoredText) {
      return authoredText;
    }
    const attachmentCount = wake.message.linqMessage.parts.filter((part) =>
      part.type === "media" || part.type === "voice_memo"
    ).length;
    return attachmentCount > 0
      ? `Received a Linq message with ${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}.`
      : "Received a Linq message.";
  }

  if (isHostedTelegramConversationMessageWake(wake)) {
    if (authoredText) {
      return authoredText;
    }
    const attachmentCount = wake.message.telegramMessage.attachments?.length ?? 0;
    return attachmentCount > 0
      ? `Received a Telegram message with ${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}.`
      : "Received a Telegram message.";
  }

  if (isHostedEmailConversationMessageWake(wake)) {
    return createHostedEmailConversationAssistantInputText(wake);
  }

  return "Received a hosted conversation message.";
}

function createHostedEmailConversationAssistantInputText(
  wake: HostedExecutionConversationMessageWake & {
    message: Extract<
      HostedExecutionConversationMessageWake["message"],
      { channel: "email" }
    >;
  },
): string {
  const promptFields = buildHostedEmailConversationPromptFields(wake.message);
  const bodyPreview = normalizeHostedAssistantInputText(
    promptFields.textPreview ?? "",
  );
  if (!bodyPreview) {
    const lines = [
      "Received an email message.",
      renderHostedEmailPromptLine("Sender summary", promptFields.from),
      renderHostedEmailPromptListLine("Recipient summary", promptFields.to),
      renderHostedEmailPromptListLine("Cc summary", promptFields.cc),
      renderHostedEmailPromptLine("Email subject", promptFields.subject),
      "Email body unavailable.",
    ];
    return normalizeHostedAssistantInputText(
      lines.filter((line): line is string => line !== null).join("\n"),
    ) ?? "Received an email message.\nEmail body unavailable.";
  }

  const lines = [
    "Received an email message.",
    renderHostedEmailPromptLine("Sender summary", promptFields.from),
    renderHostedEmailPromptListLine("Recipient summary", promptFields.to),
    renderHostedEmailPromptListLine("Cc summary", promptFields.cc),
    renderHostedEmailPromptLine("Email subject", promptFields.subject),
    `Email body preview - ${bodyPreview}`,
  ];
  return normalizeHostedAssistantInputText(
    lines.filter((line): line is string => line !== null).join("\n"),
  ) ?? "Received an email message.";
}

function buildHostedEmailConversationPromptFields(
  message: Extract<HostedExecutionConversationMessageWake["message"], { channel: "email" }>,
): {
  cc?: string[];
  from?: string | null;
  subject?: string | null;
  textPreview?: string | null;
  to?: string[];
} {
  if (isHostedEmailGroupThreadTarget(message.threadTarget)) {
    return {
      from: buildHostedGroupEmailSenderSummary(message.from),
      subject: redactHostedGroupEmailPromptText(message.subject),
      textPreview: redactHostedGroupEmailPromptText(message.textPreview),
    };
  }

  return {
    cc: message.cc,
    from: message.from,
    subject: message.subject,
    textPreview: message.textPreview,
    to: message.to,
  };
}

function isHostedEmailGroupThreadTarget(value: string | null | undefined): boolean {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0
    && parseHostedEmailThreadTarget(normalized)?.targetKind === "group";
}

function buildHostedGroupEmailSenderSummary(value: string | null | undefined): string {
  const normalized = normalizeHostedAssistantInputText(value ?? "");
  if (
    normalized
    && normalized.startsWith(HOSTED_EMAIL_GROUP_PARTICIPANT_SUMMARY)
    && !HOSTED_EMAIL_ADDRESS_PATTERN.test(normalized)
  ) {
    return normalized;
  }

  const displayName = normalizeHostedAssistantInputText(
    extractHostedEmailDisplayName(value) ?? "",
  );
  if (displayName && !HOSTED_EMAIL_ADDRESS_PATTERN.test(displayName)) {
    return `${HOSTED_EMAIL_GROUP_PARTICIPANT_SUMMARY}: ${displayName}`;
  }

  return HOSTED_EMAIL_GROUP_PARTICIPANT_SUMMARY;
}

function extractHostedEmailDisplayName(value: string | null | undefined): string | null {
  const normalized = value?.replace(/\s+/gu, " ").trim() ?? "";
  const angleIndex = normalized.indexOf("<");
  if (angleIndex <= 0) {
    return null;
  }

  const candidate = normalized.slice(0, angleIndex).trim().replace(/^"|"$/gu, "");
  return candidate.length > 0 ? candidate : null;
}

const HOSTED_EMAIL_GROUP_PARTICIPANT_SUMMARY = "Email reply from group participant";
const HOSTED_EMAIL_ADDRESS_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu;

function renderHostedEmailPromptLine(
  label: string,
  value: string | null | undefined,
): string | null {
  const text = normalizeHostedAssistantInputText(value ?? "");
  return text ? `${label} - ${text}` : null;
}

function renderHostedEmailPromptListLine(
  label: string,
  values: readonly string[] | null | undefined,
): string | null {
  const textValues = (values ?? [])
    .map((value) => normalizeHostedAssistantInputText(value))
    .filter((value): value is string => value !== null);
  if (textValues.length === 0) {
    return null;
  }
  return `${label} - ${textValues.join(", ")}`;
}

/**
 * Single source of truth for the Telegram group participant. Attribution is
 * valid only on route-authorized non-direct inbound, so the prompt sender and
 * the blinded actor can never disagree about who spoke.
 */
function readHostedTelegramGroupSenderHandle(
  wake: HostedExecutionConversationMessageWake,
): string | null {
  if (!isHostedTelegramConversationMessageWake(wake)) {
    return null;
  }
  if (
    wake.message.routeAuthority === undefined
    || wake.message.routeAuthority === null
    || wake.message.telegramMessage.threadIsDirect !== false
  ) {
    return null;
  }
  return normalizeHostedAssistantInputSourceMetadataToken(
    wake.message.telegramMessage.from ?? null,
  );
}

function createHostedConversationAssistantInputConversation(
  wake: HostedExecutionConversationMessageWake,
  identifierBlind: HostedAssistantConversationIdentifierBlind,
): UpsertAssistantInputEventInput["conversation"] {
  if (wake.message.channel === "voice") {
    return {
      accountId: null,
      actorId: null,
      actorIsSelf: false,
      source: "voice",
      threadId: hashHostedAssistantConversationIdentifier(identifierBlind, wake.message.callId),
      threadIsDirect: true,
    };
  }
  if (wake.message.channel === "companion") {
    // Keyed like a texted message on the same route, so the upload joins that conversation.
    const route = wake.message.directRoute;
    return {
      accountId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        wake.message.contactLookupKey,
      ),
      actorId: null,
      actorIsSelf: false,
      source: route.channel,
      threadId: hashHostedAssistantConversationIdentifier(
        identifierBlind,
        readHostedExecutionDirectRouteTarget(route),
      ),
      threadIsDirect: true,
    };
  }
  if (isHostedLinqConversationMessageWake(wake)) {
    const accountLookupKey = readHostedLinqConversationMessageAccountLookupKey(wake.message);
    return {
      accountId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        accountLookupKey,
      ),
      actorId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        wake.message.linqMessage.from,
      ),
      actorIsSelf: wake.message.linqMessage.isFromMe,
      source: "linq",
      threadId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        wake.message.linqMessage.chatId,
      ),
      threadIsDirect: wake.message.linqMessage.threadIsDirect === undefined
        ? true
        : wake.message.linqMessage.threadIsDirect,
    };
  }

  if (isHostedTelegramConversationMessageWake(wake)) {
    return {
      accountId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        "telegram:bot",
      ),
      // Blind the same sender value stored for per-message prompt attribution
      // and direct-conversation identity. Authenticated group-room batching may
      // span actor changes; participant effects re-resolve the exact accepted
      // message instead of treating this turn-wide actor as authority.
      actorId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        readHostedTelegramGroupSenderHandle(wake),
      ),
      actorIsSelf: false,
      source: "telegram",
      threadId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        wake.message.telegramMessage.threadId,
      ),
      threadIsDirect: wake.message.telegramMessage.threadIsDirect ?? true,
    };
  }

  if (isHostedEmailConversationMessageWake(wake)) {
    const emailThreadTarget = parseHostedEmailThreadTarget(wake.message.threadTarget);
    const threadIdentity = resolveHostedEmailConversationThreadIdentity({
      message: wake.message,
      threadTarget: emailThreadTarget,
    });
    return {
      accountId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        wake.message.identityId ?? "email",
      ),
      actorId: null,
      actorIsSelf: false,
      source: "email",
      threadId: hashNullableHostedAssistantConversationIdentifier(
        identifierBlind,
        threadIdentity,
      ),
      threadIsDirect: emailThreadTarget?.targetKind === "group"
        ? false
        : wake.message.threadIsDirect ?? null,
    };
  }

  return null;
}

function createHostedConversationAssistantInputReplyTarget(
  wake: HostedExecutionConversationMessageWake,
): UpsertAssistantInputEventInput["replyTarget"] {
  if (wake.message.channel === "voice") {
    return { channel: "voice", messageId: wake.message.inputId, threadId: wake.message.callId };
  }
  if (wake.message.channel === "companion") {
    const route = wake.message.directRoute;
    // Email delivery needs a serialized thread target; with no prior message, the reply starts a new email.
    const threadId = route.channel === "email"
      ? serializeHostedEmailThreadTarget({ to: [route.deliveryTarget] })
      : route.threadId;
    return { channel: route.channel, messageId: null, threadId };
  }
  if (isHostedLinqConversationMessageWake(wake)) {
    return {
      channel: "linq",
      messageId: normalizeHostedAssistantInputReplyTargetIdentifier(
        wake.message.linqMessage.messageId,
      ),
      threadId: normalizeHostedAssistantInputReplyTargetIdentifier(
        wake.message.linqMessage.chatId,
      ),
    };
  }

  if (isHostedTelegramConversationMessageWake(wake)) {
    return {
      channel: "telegram",
      messageId: normalizeHostedAssistantInputReplyTargetIdentifier(
        wake.message.telegramMessage.messageId,
      ),
      threadId: normalizeHostedAssistantInputReplyTargetIdentifier(
        wake.message.telegramMessage.threadId,
      ),
    };
  }

  if (isHostedEmailConversationMessageWake(wake)) {
    const groupThreadTarget = isHostedEmailGroupThreadTarget(wake.message.threadTarget);
    return {
      channel: "email",
      // Group reply threading uses the threadTarget References payload. Keep the
      // separate Message-ID off the runtime projection because providers can put
      // address-like tokens in that header.
      messageId: normalizeHostedAssistantInputReplyTargetIdentifier(
        groupThreadTarget ? null : wake.message.messageId,
      ),
      threadId: normalizeHostedAssistantInputReplyTargetIdentifier(
        wake.message.threadTarget,
      ),
    };
  }

  return null;
}

function normalizeHostedAssistantInputReplyTargetIdentifier(
  value: string | null | undefined,
): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

function createHostedConversationAssistantInputSourceMetadata(
  wake: HostedExecutionConversationMessageWake,
  identifierBlind: HostedAssistantConversationIdentifierBlind,
): UpsertAssistantInputEventInput["sourceMetadata"] {
  if (isHostedLinqConversationMessageWake(wake)) {
    const externalThreadRouteAuthorityPresent = wake.message.routeAuthority !== undefined
      && wake.message.routeAuthority !== null;
    return {
      ...(wake.message.linqMessage.affirmativeReaction === true
        ? { affirmativeReaction: true }
        : {}),
      ...(wake.message.linqMessage.editedTextPartIndex === undefined
        ? {}
        : {
            editedTextPartIndex:
              wake.message.linqMessage.editedTextPartIndex,
          }),
      ...(wake.message.linqMessage.editedSourceInputId === undefined
        ? {}
        : {
            editedSourceInputId:
              wake.message.linqMessage.editedSourceInputId,
          }),
      externalThreadRouteAuthorityPresent,
      kind: "linq",
      partCount: wake.message.linqMessage.parts.length,
      reactionEligible: wake.message.linqMessage.reactionEligible === true,
      replyToMessageId: normalizeHostedAssistantInputSourceMetadataToken(
        wake.message.linqMessage.replyToMessageId ?? null,
      ),
      // Preserve the authenticated sender for private "call me" requests too.
      // This is contact context, never a replacement for runtime authority.
      senderHandle: normalizeHostedAssistantInputSourceMetadataToken(
        wake.message.linqMessage.from ?? null,
      ),
      service: normalizeHostedAssistantInputSourceMetadataToken(
        wake.message.linqMessage.service ?? null,
      ),
    };
  }

  if (isHostedEmailConversationMessageWake(wake)) {
    const promptReady = Boolean(
      normalizeHostedAssistantInputText(wake.message.textPreview ?? ""),
    );
    return {
      ...(wake.message.assistantStyleSettingsAuthorized === true
        ? { assistantStyleSettingsAuthorized: true }
        : {}),
      kind: "email",
      promptReady,
      promptUnavailableReason: promptReady ? null : "email.body_unavailable",
    };
  }

  if (!isHostedTelegramConversationMessageWake(wake)) {
    return null;
  }

  const mediaGroupId = hashHostedAssistantInputTelegramMediaGroupId(
    identifierBlind,
    wake.message.telegramMessage.mediaGroupId,
  );
  const replyContext = normalizeHostedAssistantInputMetadataText(
    wake.message.telegramMessage.replyContextPreview ?? "",
  );
  const replyToMessageId = normalizeHostedAssistantInputSourceMetadataToken(
    wake.message.telegramMessage.replyToMessageId ?? null,
  );
  const externalThreadRouteAuthorityPresent = wake.message.routeAuthority !== undefined
    && wake.message.routeAuthority !== null;
  if (
    !mediaGroupId
    && !replyContext
    && !replyToMessageId
    && !externalThreadRouteAuthorityPresent
  ) {
    return null;
  }
  // Thread-container (group) inbound carries the sending participant so the
  // assistant can attribute messages. Omit both keys entirely when there is no
  // authoritative sender so direct threads and unattributable group inbound
  // keep the exact record shape an older runner can still read.
  const senderHandle = readHostedTelegramGroupSenderHandle(wake);
  const senderDisplayName = readHostedTelegramGroupSenderDisplayName(wake);

  return {
    ...(externalThreadRouteAuthorityPresent
      ? { externalThreadRouteAuthorityPresent: true }
      : {}),
    kind: "telegram",
    mediaGroupId,
    replyContext,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(senderHandle
      ? {
          ...(senderDisplayName ? { senderDisplayName } : {}),
          senderHandle,
          senderUsername: readHostedTelegramGroupSenderUsername(wake),
        }
      : {}),
  };
}

/**
 * Display-only Telegram name. Bound to the same route-authorized group gate as
 * the sender handle and never used for matching or participant authority.
 */
function readHostedTelegramGroupSenderDisplayName(
  wake: HostedExecutionConversationMessageWake,
): string | null {
  if (
    !isHostedTelegramConversationMessageWake(wake)
    || !readHostedTelegramGroupSenderHandle(wake)
  ) {
    return null;
  }
  const normalized = normalizeHostedAssistantInputMetadataText(
    wake.message.telegramMessage.senderDisplayName ?? "",
  )
    ?.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return normalized
    ? Array.from(normalized).slice(0, 120).join("")
    : null;
}

/**
 * Display-only Telegram `@username`. Bound to the same route-authorized group
 * gate as the sender handle so it can never appear without its authority, and
 * never used for matching.
 */
function readHostedTelegramGroupSenderUsername(
  wake: HostedExecutionConversationMessageWake,
): string | null {
  if (
    !isHostedTelegramConversationMessageWake(wake)
    || !readHostedTelegramGroupSenderHandle(wake)
  ) {
    return null;
  }
  return normalizeHostedAssistantInputTelegramUsername(
    wake.message.telegramMessage.senderUsername ?? null,
  );
}

/**
 * Telegram usernames are restricted to letters, digits, and underscores, so a
 * strict charset check keeps user-controlled text out of the prompt.
 */
const HOSTED_ASSISTANT_INPUT_TELEGRAM_USERNAME_PATTERN = /^[A-Za-z0-9_]{1,32}$/u;

function normalizeHostedAssistantInputTelegramUsername(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeHostedAssistantInputSourceMetadataToken(value);
  if (!normalized) {
    return null;
  }
  const bare = normalized.startsWith("@") ? normalized.slice(1) : normalized;
  return HOSTED_ASSISTANT_INPUT_TELEGRAM_USERNAME_PATTERN.test(bare)
    ? bare
    : null;
}

function hashHostedAssistantInputTelegramMediaGroupId(
  identifierBlind: HostedAssistantConversationIdentifierBlind,
  value: string | null | undefined,
): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized
    ? hashHostedAssistantConversationIdentifier(
        identifierBlind,
        `telegram-media-group:${normalized}`,
      )
    : null;
}

function normalizeHostedAssistantInputSourceMetadataToken(
  value: string | null | undefined,
): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

function createHostedConversationAssistantInputAttachmentDescriptors(
  wake: HostedExecutionConversationMessageWake,
  identifierBlind: HostedAssistantConversationIdentifierBlind,
): AssistantInputAttachmentDescriptor[] {
  if (wake.message.channel === "companion") {
    const { file } = wake.message;
    return [{
      attachmentId: hashHostedAssistantConversationIdentifier(identifierBlind, wake.eventId),
      contentType: file.contentType,
      fileName: companionFileName(file.contentType),
      kind: file.contentType === "application/pdf" ? "document" : "image",
      sizeBytes: file.byteLength,
    }];
  }
  if (isHostedLinqConversationMessageWake(wake)) {
    return wake.message.linqMessage.parts.flatMap((part, index) => {
      if (part.type !== "media" && part.type !== "voice_memo") {
        return [];
      }
      return [{
        attachmentId: hashHostedAssistantConversationIdentifier(
          identifierBlind,
          part.attachmentId ?? `part_${index}`,
        ),
        contentType: normalizeHostedAssistantInputMimeType(part.mimeType),
        fileName: normalizeAssistantInputFileName(part.fileName),
        kind: part.type,
        sizeBytes: normalizeHostedAssistantInputSize(part.size),
      }];
    });
  }

  if (isHostedTelegramConversationMessageWake(wake)) {
    return (wake.message.telegramMessage.attachments ?? []).map((attachment) => ({
      attachmentId: hashHostedAssistantConversationIdentifier(
        identifierBlind,
        attachment.fileId,
      ),
      contentType: normalizeHostedAssistantInputMimeType(attachment.mimeType),
      fileName: normalizeAssistantInputFileName(attachment.fileName),
      kind: safeHostedAssistantInputTokenOrHash(attachment.kind),
      sizeBytes: normalizeHostedAssistantInputSize(attachment.fileSize),
    }));
  }

  if (isHostedEmailConversationMessageWake(wake)) {
    const redactFileNameForGroup = isHostedEmailGroupThreadTarget(wake.message.threadTarget);
    return (wake.message.attachmentSummaries ?? []).map((attachment, index) => ({
      attachmentId: hashHostedAssistantConversationIdentifier(
        identifierBlind,
        [
          "email",
          String(index),
          attachment.contentType ?? "",
          String(attachment.sizeBytes ?? ""),
        ].join(":"),
      ),
      contentType: normalizeHostedAssistantInputMimeType(attachment.contentType),
      // Worker ingress redacts group filenames before append; keep this
      // fallback for replayed or deploy-skewed wakes before model rendering.
      fileName: normalizeAssistantInputFileName(
        redactFileNameForGroup
          ? redactHostedGroupEmailPromptText(attachment.fileName)
          : attachment.fileName,
      ),
      kind: "email_attachment",
      sizeBytes: normalizeHostedAssistantInputSize(attachment.sizeBytes),
    }));
  }

  return [];
}

async function recordHostedConversationProjectionBestEffort(
  stagedInput: HostedConversationMailboxAssistantInputStageResult,
  projection: HostedConversationMailboxAssistantInputProjectionUpdate,
): Promise<boolean> {
  try {
    await stagedInput.recordProjection(projection);
    return true;
  } catch {
    // Projection status is diagnostic/enrichment state; staged input remains durable.
    return false;
  }
}

async function recordHostedConversationAttachmentEvidenceBestEffort(input: {
  attachmentEvidence: AssistantInputAttachmentEvidence;
  stagedInput: HostedConversationMailboxAssistantInputStageResult;
}): Promise<boolean | null> {
  if (!input.stagedInput.recordAttachmentEvidence) {
    return null;
  }

  try {
    return await input.stagedInput.recordAttachmentEvidence(input.attachmentEvidence);
  } catch {
    // Attachment evidence is prompt materialization state. Staged input remains durable.
    return false;
  }
}

async function recordHostedConversationAttachmentEvidenceFailureBestEffort(input: {
  optionalInboxCaptureId: string | null;
  reasonCode: string;
  stagedInput: HostedConversationMailboxAssistantInputStageResult;
}): Promise<boolean | null> {
  if (!shouldRecordHostedConversationAttachmentEvidence(input.stagedInput)) {
    return null;
  }

  return await recordHostedConversationAttachmentEvidenceBestEffort({
    attachmentEvidence: {
      attachments: [],
      optionalInboxCaptureId: input.optionalInboxCaptureId,
      reasonCode: input.reasonCode,
      source: "hosted-inbox-projection",
      status: "failed",
      updatedAt: null,
    },
    stagedInput: input.stagedInput,
  });
}

async function hasSettledHostedConversationAttachmentEvidence(input: {
  effect: HostedMailboxPostCheckpointEffectResult;
  stagedInput: HostedConversationMailboxAssistantInputStageResult;
  vaultRoot: string;
}): Promise<boolean> {
  if (input.effect.attachmentEvidenceUpdated === true) {
    return true;
  }

  try {
    const event = await readAssistantInputEvent({
      inputId: input.stagedInput.inputId,
      vault: input.vaultRoot,
    });
    return event !== null
      && isHostedAssistantInputAttachmentEvidenceSettled(
        event.attachmentEvidence,
      );
  } catch {
    return false;
  }
}

function shouldRecordHostedConversationAttachmentEvidence(
  stagedInput: HostedConversationMailboxAssistantInputStageResult,
): boolean {
  return (stagedInput.attachmentDescriptorCount ?? 0) > 0;
}

function createEmptyHostedConversationWakeMetrics(): HostedConversationWakeMetrics {
  return {
    nextWakeAt: null,
    parserProcessed: 0,
  };
}

function safeHostedAssistantInputTokenOrHash(value: string | null | undefined): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (
    normalized.length > 0
    && normalized.length <= 192
    && /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,191}$/u.test(normalized)
    && !isUnsafeHostedAssistantInputToken(normalized)
  ) {
    return normalized;
  }

  return `tok_${createHash("sha256").update(normalized || "empty").digest("hex").slice(0, 32)}`;
}

function isUnsafeHostedAssistantInputToken(value: string): boolean {
  return (
    /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)
    || /^[A-Za-z]:[\\/]/u.test(value)
    || value.startsWith("/")
    || value.startsWith("~/")
    || value.includes("\\")
    || value.includes("../")
    || value.includes("/../")
    || value.includes("?")
    || value.includes("#")
    || value.includes("@")
    || value.includes("{")
    || value.includes("}")
    || value.includes("\"")
    || isE164LikeHostedAssistantInputToken(value)
    || value.toLowerCase().includes("authorization")
  );
}

function isE164LikeHostedAssistantInputToken(value: string): boolean {
  return /^\+?[1-9]\d{7,14}$/u.test(value.replace(/[\s().-]/gu, ""));
}

function normalizeHostedAssistantInputText(value: string): string | null {
  const text = value.trim();

  if (text.length === 0) {
    return null;
  }

  return text.length > 20_000 ? text.slice(0, 20_000) : text;
}

function normalizeHostedAssistantInputMetadataText(value: string): string | null {
  const text = normalizeHostedAssistantInputText(value);
  if (!text) {
    return null;
  }

  return text.length > ASSISTANT_INPUT_SOURCE_METADATA_TEXT_MAX_LENGTH
    ? text.slice(0, ASSISTANT_INPUT_SOURCE_METADATA_TEXT_MAX_LENGTH)
    : text;
}

function normalizeHostedAssistantInputMimeType(value: string | null | undefined): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9.+-]{0,126}$/u
      .test(normalized)
    ? normalized
    : null;
}

function normalizeHostedAssistantInputSize(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function decodedWakeMatchesMailboxItem(
  wake: HostedExecutionConversationMessageWake,
  item: HostedMailboxResolvedImportItem["item"],
): boolean {
  return wake.kind === "conversation.message"
    && wake.userId === item.userId
    && wake.occurredAt === item.occurredAt
    && wake.eventId === item.dedupeKey;
}

function requiresHostedConversationInboxProjection(input: {
  attachmentDescriptorCount: number | undefined;
  wake: HostedExecutionConversationMessageWake;
}): boolean {
  if (
    isHostedEmailConversationMessageWake(input.wake)
    && parseHostedEmailThreadTarget(input.wake.message.threadTarget)?.targetKind
      === "group"
  ) {
    return false;
  }
  if (
    isHostedLinqConversationMessageWake(input.wake)
    && input.wake.message.linqMessage.parts.some((part) => part.type === "link")
  ) {
    return true;
  }
  if (input.attachmentDescriptorCount !== 0) {
    return true;
  }
  return isHostedEmailConversationMessageWake(input.wake);
}

async function prepareHostedConversationMailboxWakeContext(input: {
  vaultRoot: string;
}): Promise<void> {
  // Validate before downloading media. The importer opens and initializes its own database.
  await loadVault({ vaultRoot: input.vaultRoot });
}

function normalizeConversationMailboxReasonCode(
  value: string,
  fallback: string,
): string {
  const normalized = value.trim();
  return /^[a-z][a-z0-9._-]{0,95}$/u.test(normalized)
    ? normalized
    : fallback;
}
