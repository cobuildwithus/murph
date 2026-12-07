import type { HostedCustomConnectionsPort } from "@murphai/hosted-execution";
import type { CompanionPresence } from "@murphai/hosted-execution/companion-presence";
import type { ConversationPollTool } from "@murphai/hosted-execution/conversation-polls";
import type {
  HostedClinicalRecordsConnectLinkRequest,
  HostedClinicalRecordsConnectLinkResponse,
  HostedClinicalRecordsDirectorySearchRequest,
  HostedClinicalRecordsDirectorySearchResponse,
  HostedClinicalRecordsFetchDocumentRequest,
  HostedClinicalRecordsFetchDocumentResponse,
  HostedClinicalRecordsFetchPageRequest,
  HostedClinicalRecordsFetchPageResponse,
  HostedClinicalRecordsRecordOutcomeRequest,
  HostedClinicalChangeProof,
  ClinicalNotificationDecision,
  HostedClinicalRecordsReadRunRequest,
  HostedClinicalRecordsReadRunResponse,
} from "@murphai/hosted-execution/clinical-records";
import type {
  HostedActionApprovalConsumeRequest,
  HostedActionApprovalObservation,
  HostedActionApprovalRequest,
  HostedActionApprovalResult,
} from "@murphai/hosted-execution/action-approval";
import type {
  HostedAssistantDeliveryRecord,
  HostedAssistantDeliverySideEffect,
} from "@murphai/hosted-execution/side-effects";
import type {
  HostedMailboxFetchRequest,
  HostedMailboxFetchResponse,
  HostedMailboxPayloadFetchRequest,
  HostedMailboxPayloadFetchResponse,
  HostedRuntimeLatencyTraceBatchRequest,
  HostedRuntimeLatencyTraceBatchResponse,
  HostedRuntimeLatencyTraceRequest,
  HostedRuntimeLatencyTraceResponse,
  HostedRuntimeLogRequest,
  HostedRuntimeLogResponse,
  HostedRuntimeIssueExportResponse,
  HostedRuntimeIMessageContactToolRequest,
  HostedRuntimeIMessageContactToolResponse,
  HostedRuntimeFamilyPlanToolRequest,
  HostedRuntimeFamilyPlanToolResponse,
  HostedRuntimeAssistantConfigurationControlRequest,
  HostedRuntimeAssistantConfigurationToolResponse,
  HostedRuntimeAssistantAskControlRequest,
  HostedRuntimeAssistantAskControlResponse,
  HostedRuntimeGroupToolRequest,
  HostedRuntimeGroupToolResponse,
  HostedRuntimeProductFeedbackRecord,
  HostedRuntimeProductFeedbackRecordResponse,
  HostedRuntimeUsageNoticeDeliveryTarget,
  HostedRuntimeUsageRecordResponse as HostedExecutionRuntimeUsageRecordResponse,
  HostedWorkspaceCheckpointRequest,
  HostedWorkspaceCheckpointResponse,
  HostedWorkspaceReadResponse,
  HostedBrowserVaultReplicaPublishResponse,
  HostedRuntimeRedactedObject,
} from "@murphai/hosted-execution/runtime-control";
import type {
  AssistantUsageRecord,
} from "@murphai/hosted-execution/assistant-usage";
import type {
  HostedRuntimeAssistantPersonalizationToolAuthority,
  HostedRuntimeAssistantPersonalizationToolRequest,
  HostedRuntimeAssistantPersonalizationToolResponse,
} from "@murphai/hosted-execution/assistant-personalization";
import { assistantResponseMediaSchema } from "@murphai/operator-config/assistant-delivery-contracts";
import type { AssistantResponseMedia } from "@murphai/operator-config/assistant-cli-contracts";
import type {
  AssistantResponseCard,
} from "@murphai/operator-config/assistant-response-cards";
import type { MemberActionOutcomeV1 } from "@murphai/contracts";
import type {
  HostedBrowserVaultReplicaRef,
  HostedExecutionAssistantNotificationRoute,
  HostedExecutionExternalThreadRouteAuthority,
  HostedExecutionResolvedLinqDeliveryRoute,
} from "@murphai/hosted-execution/contracts";
import type {
  HostedExecutionPrivateAssistantAskCompletionDeliveryAuthority,
  HostedOperatorTaskControlRequest,
  HostedOperatorTaskControlResponse,
} from "@murphai/hosted-execution";
import type {
  HostedVaultShareDeliverRequest,
  HostedVaultShareDeliverResponse,
  HostedVaultShareActiveProjectionKindsResponse,
  HostedVaultShareProjectionMode,
} from "@murphai/hosted-execution/vault-share";
import type {
  HostedWorkspaceSnapshotV2Aad,
  HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";
import type {
  HostedRuntimeLinqDeliveryBlockCode,
  HostedRuntimeLinqDeliveryPosture,
} from "@murphai/hosted-execution/routes";
import type {
  HostedPhoneCallResultDeliveryOutcomeRequest,
  HostedPhoneCallStartRequest,
  HostedPhoneCallStartResponse,
  HostedPhoneCallStatusRequest,
  HostedPhoneCallStatusResponse,
  HostedPhoneCallStopRequest,
  HostedPhoneCallStopResponse,
} from "@murphai/hosted-execution/phone-calls";
import type {
  HostedPhysicalNoteRecoveryRequest,
  HostedPhysicalNoteRecoveryResponse,
  HostedPhysicalNoteSendRequest,
  HostedPhysicalNoteSendResponse,
} from "@murphai/hosted-execution/physical-notes";
import type {
  HostedUsageDiagnosticsRequest,
  HostedUsageDiagnosticsResponse,
} from "@murphai/hosted-execution/usage-diagnostics";
import type {
  HostedPlanUsageStatus,
  HostedPlanUsageToolRequest,
} from "@murphai/hosted-execution/plan-usage";
import type {
  HostedRuntimeSubscriptionControlRequest,
  HostedRuntimeSubscriptionToolResponse,
} from "@murphai/hosted-execution/subscription";
import type {
  HostedRuntimeLabsToolRequest,
  HostedRuntimeLabsToolResponse,
} from "@murphai/hosted-execution/labs";
import type {
  HostedDeviceDisconnectResponse,
  HostedExecutionDeviceSyncConnectLinkResponse,
  HostedExecutionDeviceSyncFitbitMigrationCutoverResponse,
  HostedExecutionDeviceSyncDirtyAckRequest,
  HostedExecutionDeviceSyncDirtyAckResponse,
  HostedExecutionDeviceSyncDirtyPendingRequest,
  HostedExecutionDeviceSyncDirtyPendingResponse,
  HostedExecutionDeviceSyncNoDataOutreachRequest,
  HostedExecutionDeviceSyncNoDataOutreachResponse,
  HostedExecutionDeviceSyncRuntimeApplyRequest,
  HostedExecutionDeviceSyncRuntimeApplyResponse,
  HostedExecutionDeviceSyncReconcileResponse,
  HostedExecutionDeviceSyncRuntimeSnapshotCursor,
  HostedExecutionDeviceSyncRuntimeSnapshotResponse,
} from "@murphai/device-syncd/hosted-runtime";
import type {
  HostedEmailSendRequest,
  HostedEmailSendResult,
} from "../hosted-email.ts";
import type {
  AssistantConnectedAppsPort,
  AssistantHostedPrivateImageUrlPublisher,
} from "@murphai/assistant-engine";

export const HOSTED_RUNTIME_ARTIFACT_READ_PURPOSES = [
  "canonical_write_receipt",
  "legacy_snapshot_materialization",
  "workspace_artifact_materialization",
  "workspace_restore",
] as const;

export type HostedRuntimeArtifactReadPurpose =
  typeof HOSTED_RUNTIME_ARTIFACT_READ_PURPOSES[number];

export const HOSTED_RUNTIME_MEDIA_READ_PURPOSES = [
  "workspace_media_materialization",
] as const;

export type HostedRuntimeMediaReadPurpose =
  typeof HOSTED_RUNTIME_MEDIA_READ_PURPOSES[number];

export interface HostedRuntimeArtifactReadContext {
  purpose: HostedRuntimeArtifactReadPurpose;
  signal?: AbortSignal | null;
}

export interface HostedRuntimeMediaReadContext {
  purpose: HostedRuntimeMediaReadPurpose;
  signal?: AbortSignal | null;
}

export interface HostedRuntimeArtifactReader {
  get(
    sha256: string,
    context: HostedRuntimeArtifactReadContext,
  ): Promise<Uint8Array | null>;
}

export type HostedRuntimeMediaKind = "image" | "video" | "integration-ingest";

export interface HostedRuntimeMediaDescriptor {
  byteSize: number;
  mediaId: string;
  mediaKind: HostedRuntimeMediaKind;
  sha256: string;
}

export interface HostedRuntimeMediaReader {
  get(
    input: HostedRuntimeMediaDescriptor,
    context: HostedRuntimeMediaReadContext,
  ): Promise<Uint8Array | null>;
}

export class HostedRuntimeArtifactReadError extends Error {
  readonly retryable: boolean;

  constructor(input: { cause: unknown; retryable: boolean }) {
    super(
      input.cause instanceof Error
        ? input.cause.message
        : "Hosted runtime artifact read failed.",
      { cause: input.cause },
    );
    this.name = "HostedRuntimeArtifactReadError";
    this.retryable = input.retryable;
  }
}

export class HostedRuntimeArtifactWriteError extends Error {
  readonly retryable: boolean;

  constructor(input: { cause: unknown; retryable: boolean }) {
    super(
      input.cause instanceof Error
        ? input.cause.message
        : "Hosted runtime artifact write failed.",
      { cause: input.cause },
    );
    this.name = "HostedRuntimeArtifactWriteError";
    this.retryable = input.retryable;
  }
}

export class HostedRuntimeMediaReadError extends Error {
  readonly retryable: boolean;

  constructor(input: { cause: unknown; retryable: boolean }) {
    super(
      input.cause instanceof Error
        ? input.cause.message
        : "Hosted runtime media read failed.",
      { cause: input.cause },
    );
    this.name = "HostedRuntimeMediaReadError";
    this.retryable = input.retryable;
  }
}

export class HostedRuntimeMediaWriteError extends Error {
  readonly retryable: boolean;

  constructor(input: { cause: unknown; retryable: boolean }) {
    super(
      input.cause instanceof Error
        ? input.cause.message
        : "Hosted runtime media write failed.",
      { cause: input.cause },
    );
    this.name = "HostedRuntimeMediaWriteError";
    this.retryable = input.retryable;
  }
}

export interface HostedRuntimeAssistantConfigurationToolPort {
  request(
    request: HostedRuntimeAssistantConfigurationControlRequest,
  ): Promise<HostedRuntimeAssistantConfigurationToolResponse>;
}

export interface HostedRuntimeAssistantAskPort {
  request(
    request: HostedRuntimeAssistantAskControlRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeAssistantAskControlResponse>;
}

export interface HostedRuntimeArtifactWriter {
  put(input: {
    bytes: Uint8Array;
    sha256: string;
  }): Promise<void>;
}

export interface HostedRuntimeArtifactStore extends
  HostedRuntimeArtifactReader,
  HostedRuntimeArtifactWriter {}

export interface HostedRuntimeMediaWriter {
  delete?(input: Pick<HostedRuntimeMediaDescriptor, "mediaId">, context?: { signal?: AbortSignal | null }): Promise<void>;
  record?(input: HostedRuntimeMediaDescriptor & {
    expiresAt?: string | null;
  }, context?: { signal?: AbortSignal | null }): Promise<void>;
  put(input: HostedRuntimeMediaDescriptor & {
    bytes: Uint8Array;
    expiresAt?: string | null;
  }, context?: { signal?: AbortSignal | null }): Promise<void>;
}

export interface HostedRuntimeMediaStore extends
  HostedRuntimeMediaReader,
  HostedRuntimeMediaWriter {}

export interface HostedRuntimeBrowserVaultReplicaPort {
  publishRef?(input: {
    replicaRef: HostedBrowserVaultReplicaRef;
    signal?: AbortSignal | null;
  }): Promise<HostedBrowserVaultReplicaPublishResponse>;
  write(input: {
    replica: unknown;
    replacedReplicaRef?: HostedBrowserVaultReplicaRef | null;
    /** `JSON.stringify(replica)` when the caller already has it; spares a full re-serialization. */
    serializedReplicaJson?: string;
    signal?: AbortSignal | null;
  }): Promise<HostedBrowserVaultReplicaRef>;
}

export type HostedRuntimeProviderTargetKind = "explicit" | "participant" | "thread";

export interface HostedRuntimeTelegramSendRequest {
  idempotencyKey?: string | null;
  message: string;
  replyToMessageId?: string | null;
  target: string;
}

export interface HostedRuntimeTelegramCleanupMessage {
  messageId: string;
  target: string;
}

export interface HostedRuntimeTelegramSendResponse {
  cleanupMessages?: HostedRuntimeTelegramCleanupMessage[] | null;
  cleanupTargetAliases?: string[] | null;
  providerMessageId?: string | null;
  providerMessageIds?: string[] | null;
  providerThreadId?: string | null;
  target?: string | null;
  targetKind?: HostedRuntimeProviderTargetKind | null;
}

export interface HostedRuntimeTelegramChatActionRequest {
  action: "typing";
  target: string;
}

export interface HostedRuntimeTelegramFile {
  file_id: string;
  file_path?: string;
  file_size?: number;
  file_unique_id?: string;
  [key: string]: unknown;
}

export interface HostedRuntimeTelegramGetFileRequest {
  fileId: string;
}

export interface HostedRuntimeTelegramDownloadFileRequest {
  filePath: string;
}

export interface HostedRuntimeProviderFileResponse {
  bytesBase64: string;
  contentType: string | null;
  fileName: string | null;
  sha256: string;
}

export type {
  AssistantResponseMedia,
};

export function parseHostedRuntimeAssistantResponseMedia(
  value: unknown,
): AssistantResponseMedia {
  return assistantResponseMediaSchema.parse(value);
}

export interface HostedRuntimeLinqSendRequest {
  card?: AssistantResponseCard | null;
  directRecipientPhoneNumber?: string | null;
  fromPhoneNumber?: string | null;
  homeRouteFallbackAllowed?: boolean | null;
  idempotencyKey?: string | null;
  media?: readonly AssistantResponseMedia[] | null;
  message: string;
  nativeReplyRequested?: true;
  /** Attachments already uploaded to Linq for this message (a recap's video). */
  preparedAttachmentIds?: readonly string[] | null;
  replyToMessageId?: string | null;
  target: string;
  targetKind?: HostedRuntimeProviderTargetKind | null;
  threadIsDirect?: boolean | null;
}

export interface HostedRuntimeLinqSendResponse {
  idempotencyKey?: string | null;
  providerMessageId?: string | null;
  providerMessageIds?: string[] | null;
  providerThreadId?: string | null;
  target?: string | null;
  targetKind?: HostedRuntimeProviderTargetKind | null;
}

export interface HostedRuntimeLinqRecentInboundEngagementRequest {
  answeredMailboxItemIds?: readonly string[] | null;
  assistantAskCompletionExpiresAt?: string | null;
  assistantAskFallback?: boolean | null;
  authorityCheckOnly: boolean;
  /** "progress_update" lets Web skip a progress note a tapback already covers. */
  /**
   * `progress_update`: skip a progress note the burst tapback already covers.
   * `reaction`: report Web's tapback on `replyToMessageId` as `ackReaction`.
   */
  deliveryPurpose?: "progress_update" | "reaction" | "typing" | null;
  directRecipientPhoneNumber?: string | null;
  fromPhoneNumber?: string | null;
  homeRouteFallbackAllowed?: boolean | null;
  idempotencyKey?: string | null;
  intentId?: string | null;
  expectedResolvedRoute?: HostedExecutionResolvedLinqDeliveryRoute | null;
  /** A recap message's accepted video: Web answers whether it may still be sent (`recapVideoCurrent`). */
  recapVideo?: { generationId: string; hash: string } | null;
  replyToMessageId?: string | null;
  target: string | null;
  targetKind?: HostedRuntimeProviderTargetKind | null;
  /** Explicit direct-iMessage turn-commit probe; preserves first-turn fence without send-only policy. */
  turnCommitProbe?: boolean | null;
}

export interface HostedRuntimeLinqRecentInboundEngagementResult {
  clinicalReplyAuthorized?: boolean;
  gameRematchAuthorityChecked?: boolean;
  assistantAskFallbackRequired?: boolean | null;
  deliveryBlockCode?: HostedRuntimeLinqDeliveryBlockCode | null;
  deliveryPosture?: HostedRuntimeLinqDeliveryPosture | null;
  /** Web already sent an "on it" tapback for this burst; skip the progress note. */
  progressUpdateSuppressed?: boolean | null;
  /** The emoji Linq accepted as Web's tapback on `replyToMessageId`. */
  ackReaction?: string | null;
  /** Advisory confirmed coverage; never delivery authority. */
  ackCovered?: boolean;
  providerDispatchClaimed?: boolean | null;
  /** True only when Web checked the request's recap video and it may still be sent. */
  recapVideoCurrent?: boolean;
  resolvedRoute?: HostedExecutionResolvedLinqDeliveryRoute | null;
}

export interface HostedRuntimeOutboundMessageVolumeReceiptRequest {
  channel: "email" | "telegram";
  dedupeKey: string;
}

export interface HostedRuntimeOutboundMessageVolumeReceiptResult {
  recordedAt: string;
}

export interface HostedRuntimeAssistantAskCompletionAuthority {
  answeredMailboxItemIds: readonly string[];
  assistantAskCompletionExpiresAt: string;
  assistantAskFallback: boolean;
  idempotencyKey: string;
}

export type HostedRuntimeAssistantAskPrivateCompletionAuthority =
  HostedExecutionPrivateAssistantAskCompletionDeliveryAuthority;

export interface HostedRuntimeAssistantAskPrivateCompletionAuthorityResult {
  assistantAskFallbackRequired?: boolean | null;
}

export interface HostedRuntimeExternalThreadRouteAuthorityResult {
  assistantAskFallbackRequired?: boolean | null;
  threadIsDirect?: boolean;
}

export interface HostedRuntimeLinqDeliveryOutcomeRequest {
  acceptedAt?: string | null;
  answeredMailboxItemIds?: readonly string[] | null;
  attemptedAt: string;
  directRecipientPhoneNumber?: string | null;
  failedAt?: string | null;
  failureCode?: string | null;
  failureReason?: string | null;
  fromPhoneNumber?: string | null;
  idempotencyKey?: string | null;
  intentId?: string | null;
  lineLookupKey?: string | null;
  providerMessageId?: string | null;
  providerMessageIds?: string[] | null;
  providerTarget?: string | null;
  providerThreadId?: string | null;
  target: string | null;
  targetKind?: HostedRuntimeProviderTargetKind | null;
  threadIsDirect?: boolean | null;
}

export interface HostedRuntimeLinqChatActionRequest {
  action: "typing" | "typing_stop";
  target: string;
}

export interface HostedRuntimeLinqMarkReadRequest {
  chatId: string;
}

export interface HostedRuntimeLinqDeleteMessagesRequest {
  messageIds: readonly string[];
}

type HostedRuntimeEffectsPortBase = {
  resolveMemberDirectThreadNotificationRoute?(
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedExecutionAssistantNotificationRoute | null>;
  resolveMemberDirectThreadNotificationRoutes?(
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedExecutionAssistantNotificationRoute[]>;
  resolveMemberNotificationRoute?(
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedExecutionAssistantNotificationRoute | null>;
  deletePreparedAssistantDelivery?(
    input: Pick<HostedAssistantDeliverySideEffect, "effectId" | "fingerprint">,
  ): Promise<void>;
  downloadTelegramFile?(
    request: HostedRuntimeTelegramDownloadFileRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeProviderFileResponse | null>;
  getTelegramFile?(
    request: HostedRuntimeTelegramGetFileRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeTelegramFile | null>;
  deleteMealPhoto?(mealPhotoKey: string): Promise<void>;
  readMealPhoto?(mealPhotoKey: string): Promise<Uint8Array | null>;
  readRawEmailMessage(rawMessageKey: string): Promise<Uint8Array | null>;
  readAssistantDeliveryRecord?(
    input: Pick<HostedAssistantDeliverySideEffect, "effectId" | "fingerprint">,
  ): Promise<HostedAssistantDeliveryRecord | null>;
  assertLinqRecentInboundEngagement?(
    request: HostedRuntimeLinqRecentInboundEngagementRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeLinqRecentInboundEngagementResult | void>;
  assertExternalThreadRouteAuthority?(
    authority: HostedExecutionExternalThreadRouteAuthority,
    context?: {
      assistantAskCompletion?: HostedRuntimeAssistantAskCompletionAuthority | null;
      signal?: AbortSignal | null;
    },
  ): Promise<HostedRuntimeExternalThreadRouteAuthorityResult | void>;
  controlOperatorTask?(
    request: HostedOperatorTaskControlRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedOperatorTaskControlResponse>;
  assertAssistantAskPrivateCompletionAuthority?(
    authority: HostedRuntimeAssistantAskPrivateCompletionAuthority,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeAssistantAskPrivateCompletionAuthorityResult | void>;
  resolveCurrentVerifiedEmailRecipient?(
    context?: { signal?: AbortSignal | null },
  ): Promise<string | null>;
  recordLinqDeliveryOutcome?(
    request: HostedRuntimeLinqDeliveryOutcomeRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<void>;
  recordPhoneCallResultDeliveryOutcome?(
    request: HostedPhoneCallResultDeliveryOutcomeRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<void>;
  recordOutboundMessageVolumeReceipt?(
    request: HostedRuntimeOutboundMessageVolumeReceiptRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeOutboundMessageVolumeReceiptResult>;
  sendEmail(request: HostedEmailSendRequest): Promise<HostedEmailSendResult | void>;
  writeAssistantDeliveryRecord?(
    record: HostedAssistantDeliveryRecord,
  ): Promise<HostedAssistantDeliveryRecord>;
};

export type HostedRuntimeEffectsPort = HostedRuntimeEffectsPortBase;

export type HostedRuntimeDeviceSyncMessagingReturnTarget = "imessage" | "telegram";

export interface HostedRuntimeDeviceSyncPort {
  companionStatus?(input: { signal?: AbortSignal | null }): Promise<CompanionPresence>;
  applyUpdates(input: {
    occurredAt?: string | null;
    signal?: AbortSignal | null;
    updates: HostedExecutionDeviceSyncRuntimeApplyRequest["updates"];
  }): Promise<HostedExecutionDeviceSyncRuntimeApplyResponse>;
  createConnectLink(input: {
    connectTarget: string;
    messagingReturnTarget?: HostedRuntimeDeviceSyncMessagingReturnTarget | null;
  }): Promise<HostedExecutionDeviceSyncConnectLinkResponse>;
  configureNoDataOutreach?(input: HostedExecutionDeviceSyncNoDataOutreachRequest & {
    signal?: AbortSignal | null;
  }): Promise<HostedExecutionDeviceSyncNoDataOutreachResponse>;
  completeFitbitMigration?(input: {
    connectionId: string;
    signal?: AbortSignal | null;
  }): Promise<HostedExecutionDeviceSyncFitbitMigrationCutoverResponse>;
  reconcileAccount?(input: {
    connectionId: string;
    signal?: AbortSignal | null;
  }): Promise<HostedExecutionDeviceSyncReconcileResponse>;
  disconnectAccount?(input: {
    connectionId: string;
    signal?: AbortSignal | null;
  }): Promise<HostedDeviceDisconnectResponse>;
  fetchSnapshot(input?: {
    connectionId?: string | null;
    cursor?: HostedExecutionDeviceSyncRuntimeSnapshotCursor | null;
    includeCredentialMaterial?: boolean | null;
    limit?: number | null;
    provider?: string | null;
    signal?: AbortSignal | null;
    sourceProviderSlug?: string | null;
  }): Promise<HostedExecutionDeviceSyncRuntimeSnapshotResponse>;
  fetchDirtyStates(input?: Omit<HostedExecutionDeviceSyncDirtyPendingRequest, "userId"> & {
    signal?: AbortSignal | null;
  }): Promise<HostedExecutionDeviceSyncDirtyPendingResponse>;
  ackDirtyStateProcessed(
    input: Omit<HostedExecutionDeviceSyncDirtyAckRequest, "userId"> & {
      signal?: AbortSignal | null;
    },
  ): Promise<HostedExecutionDeviceSyncDirtyAckResponse>;
}

export interface HostedRuntimeClinicalRecordsPort {
  readAppleBatch?(request: import("@murphai/hosted-execution/clinical-records").AppleClinicalRead,
    options?: { signal?: AbortSignal | null }): Promise<import("@murphai/hosted-execution/clinical-records").AppleClinicalReadResponse>;
  ackAppleBatch?(request: import("@murphai/hosted-execution/clinical-records").AppleClinicalAck,
    options?: { signal?: AbortSignal | null }): Promise<void>;
  readNotification?(request: HostedClinicalRecordsReadRunRequest & { savedReplyResult?: { turnId: string; status: "missing" | "drained" } }, options?: { signal?: AbortSignal | null }): Promise<ClinicalNotificationDecision>;
  createConnectLink?(
    options?: HostedClinicalRecordsConnectLinkRequest & {
      signal?: AbortSignal | null
    },
  ): Promise<HostedClinicalRecordsConnectLinkResponse>;
  searchDirectory(
    request: HostedClinicalRecordsDirectorySearchRequest,
    options?: { signal?: AbortSignal | null },
  ): Promise<HostedClinicalRecordsDirectorySearchResponse>;
  fetchDocument?(
    request: HostedClinicalRecordsFetchDocumentRequest,
    options?: { signal?: AbortSignal | null },
  ): Promise<HostedClinicalRecordsFetchDocumentResponse>;
  fetchPage(
    request: HostedClinicalRecordsFetchPageRequest,
    options?: { oracleLifetimeSearch?: boolean; signal?: AbortSignal | null },
  ): Promise<HostedClinicalRecordsFetchPageResponse>;
  readRun(
    request: HostedClinicalRecordsReadRunRequest,
    options?: { signal?: AbortSignal | null },
  ): Promise<HostedClinicalRecordsReadRunResponse>;
  recordOutcome(
    request: HostedClinicalRecordsRecordOutcomeRequest | HostedClinicalChangeProof,
    options?: { signal?: AbortSignal | null },
  ): Promise<void>;
}

export interface HostedRuntimeUsageRecordPort {
  recordUsage(
    record: AssistantUsageRecord,
    noticeDeliveryTarget?: HostedRuntimeUsageNoticeDeliveryTarget | null,
  ): Promise<HostedRuntimeUsageRecordResponse>;
}

export interface HostedRuntimeIssueExportPort {
  recordIssues(issues: readonly object[]): Promise<HostedRuntimeIssueRecordResponse>;
}

export interface HostedRuntimeProductFeedbackPort {
  recordProductFeedback(
    feedback: HostedRuntimeProductFeedbackRecord,
  ): Promise<HostedRuntimeProductFeedbackRecordResponse>;
}

export interface HostedRuntimeFamilyPlanToolPort {
  request(
    request: HostedRuntimeFamilyPlanToolRequest,
  ): Promise<HostedRuntimeFamilyPlanToolResponse>;
}

export interface HostedRuntimeUsageDiagnosticsPort {
  read(request: HostedUsageDiagnosticsRequest): Promise<HostedUsageDiagnosticsResponse>;
}

export interface HostedRuntimePlanUsageToolPort {
  read(request: HostedPlanUsageToolRequest): Promise<HostedPlanUsageStatus>;
}

export interface HostedRuntimeIMessageContactToolPort {
  ensure(
    request: HostedRuntimeIMessageContactToolRequest,
  ): Promise<HostedRuntimeIMessageContactToolResponse>;
}

export interface HostedRuntimeLabsToolPort {
  request(
    request: HostedRuntimeLabsToolRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeLabsToolResponse>;
}

export interface HostedRuntimeSubscriptionToolPort {
  request(
    request: HostedRuntimeSubscriptionControlRequest,
  ): Promise<HostedRuntimeSubscriptionToolResponse>;
}

export interface HostedRuntimeAssistantPersonalizationToolPort {
  request(
    request: HostedRuntimeAssistantPersonalizationToolRequest,
    authority?: HostedRuntimeAssistantPersonalizationToolAuthority,
  ): Promise<HostedRuntimeAssistantPersonalizationToolResponse>;
}

export interface HostedRuntimeGroupToolPort {
  request(
    request: HostedRuntimeGroupToolRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeGroupToolResponse>;
  /**
   * Trusted-host direct-attachment route eligibility for the current turn.
   * Only the turn-context wrapper knows the resolved route, so ports that are
   * not route-aware omit this and leave post-generation binding as the gate.
   */
  directAttachmentRouteStatus?():
    | { status: "ok" }
    | { status: "unavailable"; unavailableReason: string };
}

export interface HostedRuntimePhoneCallPort {
  stop?(
    request: HostedPhoneCallStopRequest,
    context?: {
      signal?: AbortSignal | null;
    },
  ): Promise<HostedPhoneCallStopResponse>;
  status?(
    request: HostedPhoneCallStatusRequest,
    context?: {
      signal?: AbortSignal | null;
    },
  ): Promise<HostedPhoneCallStatusResponse>;
  start(
    request: HostedPhoneCallStartRequest,
    context?: {
      signal?: AbortSignal | null;
    },
  ): Promise<HostedPhoneCallStartResponse>;
}

export interface HostedRuntimePhysicalNotePort {
  resolve?(
    request: HostedPhysicalNoteRecoveryRequest,
    context?: {
      signal?: AbortSignal | null;
    },
  ): Promise<HostedPhysicalNoteRecoveryResponse>;
  send(
    request: HostedPhysicalNoteSendRequest,
    context?: {
      signal?: AbortSignal | null;
    },
  ): Promise<HostedPhysicalNoteSendResponse>;
}

/** Runtime-only fetch result: optional transport scalars for the read's first attempt. */
export type HostedRuntimeMailboxFetchResponse = HostedMailboxFetchResponse & {
  transportTiming?: HostedRuntimeRedactedObject;
};

export interface HostedRuntimeMailboxPort {
  fetch(
    request: HostedMailboxFetchRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeMailboxFetchResponse>;
  fetchPayload(
    request: HostedMailboxPayloadFetchRequest,
  ): Promise<HostedMailboxPayloadFetchResponse>;
  recordMemberActionOutcome?(
    outcome: MemberActionOutcomeV1,
    context?: { signal?: AbortSignal | null },
  ): Promise<void>;
}

export interface HostedRuntimeWorkspacePort {
  read?(context?: { signal?: AbortSignal | null }): Promise<HostedWorkspaceReadResponse>;
  checkpoint(
    request: HostedWorkspaceCheckpointRequest,
  ): Promise<HostedWorkspaceCheckpointResponse>;
}

export interface HostedRuntimeWorkspaceSnapshotDataKey {
  aad: HostedWorkspaceSnapshotV2Aad;
  dataKeyBase64: string;
  ivBase64: string;
  rootKeyId: string;
  scheme: HostedWorkspaceSnapshotV2Ref["encryption"]["scheme"];
  wrappedDataKey: string;
}

export interface HostedRuntimeWorkspaceSnapshotSessionStart {
  encryption: HostedRuntimeWorkspaceSnapshotDataKey;
  limits: {
    maxSinglePartEncryptedBytes: number;
    warnEncryptedBytes: number;
  };
  objectKey: string;
  snapshotId: string;
}

export interface HostedRuntimeWorkspaceSnapshotSessionCompleteResult {
  checkpoint: HostedWorkspaceCheckpointResponse;
  snapshotRef: HostedWorkspaceSnapshotV2Ref;
}

export interface HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails {
  snapshotDirectR2PresignElapsedMs?: number;
  snapshotDirectR2PutElapsedMs?: number;
}

export interface HostedRuntimeWorkspaceSnapshotRestoreTimingDetails {
  sizeGuardMs?: number;
  dataKeyUnwrapMs?: number;
  presignGetMs?: number;
  objectFetchMs?: number;
  objectFetchResponseHeadersMs?: number;
  objectFetchBodyReadMs?: number;
  decryptMs?: number;
  archiveExtractMs?: number;
  durableRootReplaceMs?: number;
  cleanupMs?: number;
  extractMs?: number;
  encryptedBytes?: number;
  plainBytes?: number;
  replaySafeReadMaxAttempt?: number;
  /** True when the exact committed local checkpoint archive replaced the R2 read. */
  localCheckpointArchive?: boolean;
}

export interface HostedRuntimeWorkspaceSnapshotPort {
  abortSnapshotSession(input: {
    objectKey: string;
    snapshotId: string;
  }): Promise<void>;
  completeSnapshotSession(input: {
    checkpointRequest: HostedWorkspaceCheckpointRequest;
    ref: HostedWorkspaceSnapshotV2Ref;
  }): Promise<HostedRuntimeWorkspaceSnapshotSessionCompleteResult>;
  putSnapshotObjectDirect(input: {
    encryptedMd5: string;
    encryptedByteSize: number;
    encryptedObjectSha256: string;
    objectKey: string;
    signal?: AbortSignal | null;
    sourceFilePath: string;
    snapshotId: string;
  }): Promise<HostedRuntimeWorkspaceSnapshotDirectUploadTimingDetails | void>;
  /** Releases the retained committed archive; the invocation owner calls this on exit. */
  releaseCommittedSnapshotArchive?(): Promise<void>;
  restoreWorkspaceSnapshot(input: {
    durableRoot: string;
    /** Archive members to extract, for example `./vault`; omitted extracts everything. */
    extractPaths?: readonly string[];
    ref: HostedWorkspaceSnapshotV2Ref;
    signal?: AbortSignal | null;
    /**
     * Later checkpoint readers obtain fresh authorization instead of launch
     * preparation, or read the retained committed archive for the same ref.
     */
    usePreparedRestore?: boolean;
  }): Promise<HostedRuntimeWorkspaceSnapshotRestoreTimingDetails | void>;
  /**
   * Takes ownership of the encrypted archive that `ref` committed, replacing
   * (and deleting) any earlier one, so a later reader of that exact ref can
   * skip the R2 read. The port deletes `temporaryDirectoryPath`. Never
   * rejects: the checkpoint has already committed.
   */
  retainCommittedSnapshotArchive?(input: {
    dataKey: string;
    encryptedFilePath: string;
    ref: HostedWorkspaceSnapshotV2Ref;
    temporaryDirectoryPath: string;
  }): Promise<void>;
  startSnapshotSession(input: {
    expectedWorkspaceVersion: string;
    replacedSnapshotRef?: HostedWorkspaceSnapshotV2Ref | null;
    inboxMediaRetentionWakeAt?: string | null;
    nextWakeAt?: string | null;
    nextWakeReason?: string | null;
    reason: "idle_shutdown";
    signal?: AbortSignal | null;
  }): Promise<HostedRuntimeWorkspaceSnapshotSessionStart>;
}

export interface HostedRuntimeLogPort {
  write(
    request: HostedRuntimeLogRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeLogResponse>;
}

export interface HostedRuntimeLatencyTracePort {
  recordBatch?(request: HostedRuntimeLatencyTraceBatchRequest): Promise<HostedRuntimeLatencyTraceBatchResponse>;
  record(request: HostedRuntimeLatencyTraceRequest): Promise<HostedRuntimeLatencyTraceResponse>;
}

export interface HostedRuntimeActionApprovalPort {
  consume(
    input: HostedActionApprovalConsumeRequest,
  ): Promise<HostedActionApprovalResult>;
  read(
    input: HostedActionApprovalRequest,
  ): Promise<HostedActionApprovalObservation>;
  request(
    input: HostedActionApprovalRequest,
  ): Promise<HostedActionApprovalResult>;
}

export interface HostedRuntimeVaultSharePort {
  listActiveProjectionScopes(input?: {
    projectionMode?: HostedVaultShareProjectionMode;
    signal?: AbortSignal | null;
    sourceWorkspaceVersion?: string;
  }): Promise<HostedVaultShareActiveProjectionKindsResponse>;
  deliver(
    request: HostedVaultShareDeliverRequest,
  ): Promise<HostedRuntimeVaultShareDeliverResult>;
}

export type HostedRuntimeVaultShareDeliverResult =
  | HostedVaultShareDeliverResponse
  | {
    /** Web reached a terminal response, but this scope still needs retry. */
    status: "scope-failed";
  };

export interface HostedRuntimePlatform {
  actionApprovalPort?: HostedRuntimeActionApprovalPort | null;
  assistantAskPort?: HostedRuntimeAssistantAskPort | null;
  assistantPersonalizationToolPort?: HostedRuntimeAssistantPersonalizationToolPort | null;
  assistantConfigurationToolPort?: HostedRuntimeAssistantConfigurationToolPort | null;
  artifactStore: HostedRuntimeArtifactStore;
  mediaStore?: HostedRuntimeMediaStore | null;
  browserVaultReplicaPort?: HostedRuntimeBrowserVaultReplicaPort | null;
  clinicalRecordsPort?: HostedRuntimeClinicalRecordsPort | null;
  customConnections?: HostedCustomConnectionsPort | null
  connectedApps?: AssistantConnectedAppsPort | null;
  deviceSyncPort?: HostedRuntimeDeviceSyncPort | null;
  effectsPort: HostedRuntimeEffectsPort;
  familyPlanToolPort?: HostedRuntimeFamilyPlanToolPort | null;
  groupToolPort?: HostedRuntimeGroupToolPort | null;
  providerFetch?: typeof fetch | null;
  publicInternetFetch?: typeof fetch | null;
  issueExportPort?: HostedRuntimeIssueExportPort | null;
  pollToolPort?: ConversationPollTool | null;
  imessageContactToolPort?: HostedRuntimeIMessageContactToolPort | null;
  latencyTracePort?: HostedRuntimeLatencyTracePort | null;
  labsToolPort?: HostedRuntimeLabsToolPort | null;
  logPort?: HostedRuntimeLogPort | null;
  mailboxPort?: HostedRuntimeMailboxPort | null;
  planUsageToolPort?: HostedRuntimePlanUsageToolPort | null;
  usageDiagnosticsPort?: HostedRuntimeUsageDiagnosticsPort | null;
  physicalNotes?: HostedRuntimePhysicalNotePort | null;
  privateImageUrlPublisher?: AssistantHostedPrivateImageUrlPublisher | null;
  subscriptionToolPort?: HostedRuntimeSubscriptionToolPort | null;
  phoneCalls?: HostedRuntimePhoneCallPort | null;
  productFeedbackPort?: HostedRuntimeProductFeedbackPort | null;
  usageRecordPort?: HostedRuntimeUsageRecordPort | null;
  vaultSharePort?: HostedRuntimeVaultSharePort | null;
  workspacePort?: HostedRuntimeWorkspacePort | null;
  workspaceSnapshotPort?: HostedRuntimeWorkspaceSnapshotPort | null;
}

export type HostedRuntimeIssueRecordResponse = HostedRuntimeIssueExportResponse;
export type HostedRuntimeLatencyTraceRecordResponse = HostedRuntimeLatencyTraceResponse;
export type HostedRuntimeUsageRecordResponse = HostedExecutionRuntimeUsageRecordResponse;

export {
  parseHostedRuntimeIssueExportResponse as parseHostedRuntimeIssueRecordResponse,
  parseHostedRuntimeLatencyTraceResponse,
  parseHostedRuntimeUsageRecordResponse,
} from "@murphai/hosted-execution/parsers";
