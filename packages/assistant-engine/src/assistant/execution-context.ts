import type { HostedCustomConnectionsPort } from "@murphai/hosted-execution";
import type { CompanionPresence } from "@murphai/hosted-execution/companion-presence";
import { gameGroupMissedCheckInPolicySchema, type HostedGameGroupMissedCheckInPolicy } from '@murphai/hosted-execution/runtime-control'
import type { AssistantCurrentDeliveryRoute } from '@murphai/operator-config/assistant/current-delivery-route'
import type { ConversationPollTool } from "@murphai/hosted-execution/conversation-polls";
import type { AssistantAutomationExecutionInspection } from './cron/inspection.js'
import {
  normalizeAssistantBackendTarget,
  type AssistantModelTarget,
} from '@murphai/operator-config/assistant-backend'
import type { AssistantOperatorDefaults } from '@murphai/operator-config/operator-config'
import type {
  AssistantVaultImageResponseMedia,
} from '@murphai/operator-config/assistant-cli-contracts'
import type { AssistantUsageRecord } from '@murphai/hosted-execution/assistant-usage'
import type {
  HostedExecutionExternalThreadRouteAuthority,
} from '@murphai/hosted-execution/contracts'
import type {
  HostedRuntimeLinqDeliveryBlockCode,
  HostedRuntimeLinqDeliveryPosture,
} from '@murphai/hosted-execution/routes'
import type {
  AutomationAssistantTargetOverride,
  AutomationContextReference,
  AutomationContinuityPolicy,
  AutomationRoute,
  AutomationSchedule,
  AutomationStatus,
  AutomationSupportKind,
} from '@murphai/contracts'
import type {
  HostedClinicalRecordsConnectLinkRequest,
  HostedClinicalRecordsConnectLinkResponse,
  HostedClinicalRecordsDirectorySearchRequest,
  HostedClinicalRecordsDirectorySearchResponse,
} from '@murphai/hosted-execution/clinical-records'
import type {
  HostedRuntimeAssistantPersonalizationToolAuthority,
  HostedRuntimeAssistantPersonalizationToolRequest,
  HostedRuntimeAssistantPersonalizationToolResponse,
} from '@murphai/hosted-execution/assistant-personalization'
import type {
  HostedActionApprovalObservation,
  HostedActionApprovalRequest,
  HostedActionApprovalResult,
} from '@murphai/hosted-execution/action-approval'
import type { AssistantRuntimeIssueInput } from './issue-reporting.js'
import type {
  AssistantAcceptedTurnInputItemInput,
} from './active-turn-input-journal.js'
import type {
  HostedRuntimeProductFeedbackRecord,
  HostedRuntimeFamilyPlanToolRequest,
  HostedRuntimeFamilyPlanToolResponse,
  HostedRuntimeIMessageContactToolRequest,
  HostedRuntimeIMessageContactToolResponse,
  HostedRuntimeAssistantConfigurationControlRequest,
  HostedRuntimeAssistantConfigurationToolResponse,
  HostedRuntimeGroupParticipantDisplayName,
  HostedRuntimeGroupParticipantDisplayNameSource,
  HostedRuntimeGroupSharedMember,
  HostedRuntimeGroupSharedProjection,
  HostedRuntimeGroupSharedReadRequest,
  HostedRuntimeGroupSharedReadResult,
  HostedRuntimeGroupSharedRecord,
  HostedRuntimeGroupToolRequest,
  HostedRuntimeGroupToolResponse,
  HostedRuntimeGroupEmailEffectRequest,
  HostedRuntimeGroupEmailEffectResponse,
} from '@murphai/hosted-execution/runtime-control'
import type {
  HostedPhoneCallStartRequest,
  HostedPhoneCallStartResponse,
  HostedPhoneCallStatusRequest,
  HostedPhoneCallStatusResponse,
  HostedPhoneCallStopRequest,
  HostedPhoneCallStopResponse,
} from '@murphai/hosted-execution/phone-calls'
import type {
  HostedPhysicalNoteRecoveryRequest,
  HostedPhysicalNoteRecoveryResponse,
  HostedPhysicalNoteSendRequest,
  HostedPhysicalNoteSendResponse,
} from '@murphai/hosted-execution/physical-notes'
import type {
  HostedUsageDiagnosticsRequest,
  HostedUsageDiagnosticsResponse,
} from '@murphai/hosted-execution/usage-diagnostics'
import type {
  HostedPlanUsageStatus,
  HostedPlanUsageToolRequest,
} from '@murphai/hosted-execution/plan-usage'
import type {
  HostedVaultShareSelectableProjectionScope,
} from '@murphai/hosted-execution/vault-share'
import type {
  HostedRuntimeLabsToolRequest,
  HostedRuntimeLabsToolResponse,
} from '@murphai/hosted-execution/labs'
import type {
  HostedRuntimeSubscriptionControlRequest,
  HostedRuntimeSubscriptionToolResponse,
} from '@murphai/hosted-execution/subscription'
import type { AssistantChannelDependencies } from './channel-adapters.js'
import type { AssistantConnectedAppsPort } from './connected-apps-port.js'
import { normalizeNullableString } from './shared.js'

export type AssistantChannelTypingDependencies = Pick<
  AssistantChannelDependencies,
  'startLinqTyping' | 'startTelegramTyping' | 'onTypingAccepted'
>

export type AssistantHostedProgressDeliveryDependencies = Pick<
  AssistantChannelDependencies,
  'sendTelegram' | 'sendTelegramImage' | 'sendLinq' | 'sendLinqVoiceMemo' | 'sendEmail' | 'signal'
>

export interface AssistantHostedDeviceConnectLink {
  authorizationUrl: string
  connectUrl: string
  expiresAt: string
  provider: string
  providerLabel: string
}

export interface AssistantHostedDeviceConnectProvider {
  label: string
  provider: string
}

export type AssistantHostedDeviceToolRequest =
  | { action: 'companion_status' }
  | {
      action: 'list_accounts'
      provider?: string | null
      sourceProvider?: string | null
    }
  | {
      action: 'connect'
      provider: string
    }
  | {
      accountId: string
      action: 'reconcile'
    }
  | { action: 'disconnect'; accountId: string }
  | {
      action: 'configure_no_data_outreach'
      afterDays: number
      mode: 'after_days'
      sourceProvider: string
    }
  | {
      action: 'configure_no_data_outreach'
      mode: 'default'
      sourceProvider: string
    }
  | {
      action: 'configure_no_data_outreach'
      mode: 'off'
      sourceProvider: string
    }

export interface AssistantHostedDeviceSourceSummary {
  sourceProvider: string
  status: 'connected' | 'disconnected' | 'error' | 'unavailable'
  firstSeenAt: string
  lastDataAt: string | null
}

export interface AssistantHostedDeviceAccountSummary {
  accountId: string
  displayName: string | null
  lastErrorCode: string | null
  lastSyncCompletedAt: string | null
  provider: string
  status: 'active' | 'disconnected' | 'reauthorization_required'
  sources?: readonly AssistantHostedDeviceSourceSummary[]
}

export type AssistantHostedDeviceToolResponse =
  | ({ action: 'companion_status' } & CompanionPresence)
  | {
      accounts: readonly AssistantHostedDeviceAccountSummary[]
      action: 'list_accounts'
      provider: string | null
      sourceProvider: string | null
    }
  | {
      action: 'connect'
      link: AssistantHostedDeviceConnectLink
    }
  | {
      accountId: string
      action: 'reconcile'
      occurredAt: string
      status: 'queued'
    }
  | { action: 'disconnect'; status: 'disconnected' | 'already_disconnected' | 'not_finished' }
  | {
      action: 'configure_no_data_outreach'
      effectiveAfterDays: number | null
      setting: 'custom' | 'default' | 'off'
      sourceProvider: string
      status: 'saved' | 'unchanged'
    }

export interface AssistantHostedDeviceTool {
  request(
    request: AssistantHostedDeviceToolRequest,
    context?: {
      acceptedInputAuthority?: { assistantInputId: string }
      signal?: AbortSignal | null
    },
  ): Promise<AssistantHostedDeviceToolResponse>
}

export interface AssistantHostedLabsTool {
  request(
    request: HostedRuntimeLabsToolRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeLabsToolResponse>
}

export type AssistantHostedAutomationToolRequest =
  | {
      action: 'inspect'
      view?: 'full' | 'model_review'
      lookup: string
    }
  | {
      action: 'save'
      /** Host-owned time of the accepted request for a one-shot reminder. */
      requestedAt?: string
      activeUntil?: string | null
      assistantTargetOverride?: AutomationAssistantTargetOverride | null
      automationId?: string
      continuityPolicy?: AutomationContinuityPolicy
      contextReferences?: readonly AutomationContextReference[]
      instructions: string
      plannedOccurrenceOffsetMs?: number | null
      schedule: AutomationSchedule
      slug?: string
      status?: AutomationStatus
      summary?: string | null
      supportKind?: AutomationSupportKind | null
      supportSeriesId?: string
      tags?: readonly string[]
      title: string
    }
  | {
      action: 'patch'
      activeUntil?: string | null
      assistantTargetOverride?: AutomationAssistantTargetOverride | null
      continuityPolicy?: AutomationContinuityPolicy
      contextReferences?: readonly AutomationContextReference[]
      expectedUpdatedAt: string
      instructions?: string
      lookup: string
      plannedOccurrenceOffsetMs?: number | null
      resumeAt?: Date
      retargetToCurrentConversation?: boolean
      schedule?: AutomationSchedule
      slug?: string
      status?: AutomationStatus
      summary?: string | null
      supportKind?: AutomationSupportKind | null
      supportSeriesId?: string
      tags?: readonly string[]
      title?: string
    }
  | {
      action: 'reconcile'
      desiredAutomationIds: readonly string[]
      supportSeriesId: string
    }

export type AssistantAutomationOccurrenceProjectionIssue =
  | 'default_timezone_unverified'
  | 'projection_unavailable'
  | 'record_readback_mismatch'
  | 'stale_recurring_occurrence'

export type AssistantAutomationOccurrenceProjection =
  | {
      nextOccurrenceAt: string | null
      status: 'resolved'
    }
  | {
      status: 'pending'
    }
  | {
      issues: readonly AssistantAutomationOccurrenceProjectionIssue[]
      status: 'unavailable'
    }

export type AssistantHostedAutomationToolResponse =
  | {
      action: 'inspect'
      view?: 'model_review'
      instructionsOmitted?: 'managed_model_preserved'
      executionInspection?: AssistantAutomationExecutionInspection
      automationId: string
      assistantTargetOverride?: AutomationAssistantTargetOverride | null
      managed?: boolean
      contextReferences?: readonly AutomationContextReference[]
      instructions?: string
      title?: string
      deliveryChannel?: string
      effectiveTimeZone?: string | null
      lookupId: string
      occurrenceProjection?: AssistantAutomationOccurrenceProjection
      routeBinding: 'preserved'
      schedule: AutomationSchedule
      status: AutomationStatus
      updatedAt: string
    }
  | {
      action: 'patch' | 'save'
      instructions?: string
      title?: string
      automationId: string
      assistantTargetOverride?: AutomationAssistantTargetOverride | null
      managed?: boolean
      contextReferences?: readonly AutomationContextReference[]
      created: boolean
      deliveryChannel?: string
      effectiveTimeZone: string | null
      lookupId: string
      occurrenceProjection: AssistantAutomationOccurrenceProjection
      routeBinding: 'current_conversation' | 'member_notification' | 'preserved'
      schedule: AutomationSchedule
      status: AutomationStatus
      updatedAt: string
    }
  | {
      action: 'reconcile'
      archivedCount: number
      matchedCount: number
      missingDesiredAutomationIds: readonly string[]
      supportSeriesId: string
      unchangedCount: number
    }

export interface AssistantHostedAutomationTool {
  request(
    request: AssistantHostedAutomationToolRequest,
    context?: {
      onboardingFirstReadCompletionTransition?: true
      acceptedInputIds?: readonly string[]
      signal?: AbortSignal | null
    },
  ): Promise<AssistantHostedAutomationToolResponse>
}

export interface AssistantUsageRecorder {
  recordUsage(
    record: AssistantUsageRecord,
    providerRequestAcceptedInputIds?: readonly string[],
  ): Promise<void>
}

export interface AssistantHostedActionApprovalPort {
  read(
    input: HostedActionApprovalRequest,
  ): Promise<HostedActionApprovalObservation>
  request(input: HostedActionApprovalRequest): Promise<HostedActionApprovalResult>
}

export interface AssistantHostedProductFeedbackCandidateSink {
  acceptProductFeedbackCandidate(
    feedback: HostedRuntimeProductFeedbackRecord,
    // Host-created only after the exact private weekly notification commits.
    authorization?: { committedUsageOptimizerScope: { memberId: string; occurrenceAt: string } },
  ): void
  deliverProductSupportEscalation?(
    feedback: HostedRuntimeProductFeedbackRecord,
  ): Promise<{ recorded: boolean }>
}

export interface AssistantHostedFamilyPlanTool {
  request(
    request: HostedRuntimeFamilyPlanToolRequest,
  ): Promise<HostedRuntimeFamilyPlanToolResponse>
}

export interface AssistantHostedUsageDiagnostics {
  read(request: HostedUsageDiagnosticsRequest): Promise<HostedUsageDiagnosticsResponse>
}

export interface AssistantHostedPlanUsageTool {
  read(request: HostedPlanUsageToolRequest): Promise<HostedPlanUsageStatus>
}

export interface AssistantHostedIMessageContactTool {
  ensure(
    request: HostedRuntimeIMessageContactToolRequest,
  ): Promise<HostedRuntimeIMessageContactToolResponse>
}

export interface AssistantHostedSubscriptionTool {
  request(
    request: HostedRuntimeSubscriptionControlRequest,
  ): Promise<HostedRuntimeSubscriptionToolResponse>
}

export interface AssistantHostedClinicalRecordsConnectLinkTool {
  createConnectLink(
    options?: {
      requestKey?: HostedClinicalRecordsConnectLinkRequest['requestKey']
      signal?: AbortSignal | null
    },
  ): Promise<HostedClinicalRecordsConnectLinkResponse>
}

export interface AssistantHostedClinicalRecordsDirectoryTool {
  search(
    request: HostedClinicalRecordsDirectorySearchRequest,
    options?: { signal?: AbortSignal | null },
  ): Promise<HostedClinicalRecordsDirectorySearchResponse>
}

export interface AssistantHostedPersonalizationTool {
  request(
    request: HostedRuntimeAssistantPersonalizationToolRequest,
    authority?: HostedRuntimeAssistantPersonalizationToolAuthority,
  ): Promise<HostedRuntimeAssistantPersonalizationToolResponse>
}

export interface AssistantHostedAssistantConfigurationTool {
  request(
    request: HostedRuntimeAssistantConfigurationControlRequest,
  ): Promise<HostedRuntimeAssistantConfigurationToolResponse>
}

export interface AssistantHostedGroupTool {
  request(
    request: HostedRuntimeGroupToolRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<HostedRuntimeGroupToolResponse>
  /**
   * Trusted-host answer for whether this turn can deliver an attachment to
   * exactly one direct route, so a deterministically undeliverable request is
   * refused before slow generation work. The model supplies no route
   * authority. An absent implementation admits the request and leaves the
   * existing post-generation route binding as the only gate.
   */
  directAttachmentRouteStatus?():
    | { status: 'ok' }
    | { status: 'unavailable'; unavailableReason: string }
}

export interface AssistantHostedGroupPermissionOfferRequest {
  projectionScopes: readonly HostedVaultShareSelectableProjectionScope[]
}

export interface AssistantHostedGroupPermissionOfferTool {
  request(
    request: AssistantHostedGroupPermissionOfferRequest,
  ): Promise<
    Extract<
      HostedRuntimeGroupToolResponse,
      { action: 'create_join_link' | 'post_join_offer' }
    >
  >
}

export type AssistantHostedGroupSharedReadRequest =
  HostedRuntimeGroupSharedReadRequest
export type AssistantHostedGroupSharedRecord = HostedRuntimeGroupSharedRecord
export type AssistantHostedGroupSharedProjection =
  HostedRuntimeGroupSharedProjection
export type AssistantHostedGroupSharedMember = HostedRuntimeGroupSharedMember
export type AssistantHostedGroupSharedReadResponse =
  HostedRuntimeGroupSharedReadResult

export type AssistantGroupParticipantDisplayNameSource =
  HostedRuntimeGroupParticipantDisplayNameSource
export type AssistantGroupParticipantDisplayName =
  HostedRuntimeGroupParticipantDisplayName

export interface AssistantHostedGroupParticipantDisplayNameReader {
  read(input: {
    channel: 'linq'
    senderHandles: readonly string[]
  }): Promise<readonly AssistantGroupParticipantDisplayName[]>
}

export interface AssistantHostedGroupSharedReader {
  request(
    request: AssistantHostedGroupSharedReadRequest,
    context?: { signal?: AbortSignal | null },
  ): Promise<AssistantHostedGroupSharedReadResponse>
}

export interface AssistantHostedGroupEmailEffect {
  request(
    request: HostedRuntimeGroupEmailEffectRequest,
  ): Promise<HostedRuntimeGroupEmailEffectResponse>
}

export interface AssistantPhoneCallPort {
  stop?(
    request: HostedPhoneCallStopRequest,
    context?: {
      signal?: AbortSignal | null
    },
  ): Promise<HostedPhoneCallStopResponse>
  status?(
    request: HostedPhoneCallStatusRequest,
    context?: {
      signal?: AbortSignal | null
    },
  ): Promise<HostedPhoneCallStatusResponse>
  start(
    request: HostedPhoneCallStartRequest,
    context?: {
      signal?: AbortSignal | null
    },
  ): Promise<HostedPhoneCallStartResponse>
}

export interface AssistantPhysicalNotePort {
  resolve?(
    request: HostedPhysicalNoteRecoveryRequest,
    context?: {
      signal?: AbortSignal | null
    },
  ): Promise<HostedPhysicalNoteRecoveryResponse>
  send(
    request: HostedPhysicalNoteSendRequest,
    context?: {
      signal?: AbortSignal | null
    },
  ): Promise<HostedPhysicalNoteSendResponse>
}

export type AssistantPrivateImageContentType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'

export interface AssistantHostedPrivateImageUrlPublishInput {
  bytes: Uint8Array
  contentType: AssistantPrivateImageContentType
}

export interface AssistantHostedPrivateImageUrlPublisher {
  publishPrivateImageUrl(
    input: AssistantHostedPrivateImageUrlPublishInput,
  ): Promise<{
    expiresAt: string
    url: string
  }>
}

export interface AssistantHostedImageGenerationResult {
  failureDiagnostic?: string | null
  media: AssistantVaultImageResponseMedia | null
  runtimeIssue: AssistantRuntimeIssueInput | null
  savedImageRef: string | null
}

export interface AssistantGeneratedImageCapturePersistenceMetadata {
  retentionWakeAt: string
}

export type AssistantGeneratedImageCapturePersistence = <T>(
  write: () => Promise<T>,
  metadata: AssistantGeneratedImageCapturePersistenceMetadata,
) => Promise<T>

export interface AssistantHostedImageGenerationLauncher {
  launch(input: {
    // The durable assistant session that must receive the asynchronous
    // completion. The host binds it; it is never derived from tool arguments
    // and never doubles as the pending-image coordination scope.
    continuationSessionId?: string | null
    operationId: string
    originAssistantInputId: string
    originAssistantInputIdExact: boolean
    // Pending/queued duplicate prevention and cleanup scope. Unrelated to
    // continuation identity.
    scopeId?: string | null
    run(
      signal: AbortSignal,
      persistCanonicalWrite: <T>(
        write: () => Promise<T>,
        metadata: AssistantGeneratedImageCapturePersistenceMetadata,
      ) => Promise<T>,
    ): Promise<AssistantHostedImageGenerationResult>
  }): 'already-pending' | 'already-started' | 'started'
  readStatus?(scopeId: string): 'pending' | 'queued' | null
}

/** A failed invocation (including cancellation/owner loss), never a missing file.
 * Best-effort evidence readers must propagate this control flow. */
export class AssistantWorkspaceArtifactMaterializationError extends Error {
  constructor(cause: unknown) {
    super('Workspace artifact materialization interrupted.', { cause })
    this.name = 'AssistantWorkspaceArtifactMaterializationError'
  }

  static rethrowIfInterrupted(error: unknown): void {
    if (error instanceof AssistantWorkspaceArtifactMaterializationError) throw error
  }
}

export type AssistantWorkspaceArtifactUnavailableReason =
  | 'missing' | 'expired' | 'integrity' | 'size' | 'download_budget' | 'transport' | 'obsolete'

/** Keys are canonical root-qualified paths, e.g. vault:raw/inbox/photo.jpg.
 * A rejection is authoritative even when a local file remains at that path. */
export interface AssistantWorkspaceArtifactMaterializationResult {
  materializedArtifactPaths: ReadonlySet<string>
  missingArtifactPaths: ReadonlyMap<string, AssistantWorkspaceArtifactUnavailableReason>
}

export interface AssistantWorkspaceArtifactMaterializationOptions {
  signal?: AbortSignal | null
  maxFileBytes?: number
  /** Bounds remote reads only. Retired, expired and locally cached files cost nothing. */
  maxTotalDownloadBytes?: number
}

export type AssistantWorkspaceArtifactMaterializer = (
  relativePaths: readonly string[],
  options?: AssistantWorkspaceArtifactMaterializationOptions,
) => Promise<AssistantWorkspaceArtifactMaterializationResult>

export interface AssistantHostedExecutionContext {
  gameRecapScope?: { gameId: string; eventId: string; pairFingerprint: string; loreAccess?: 'read'; show?: true; video?: true } | null
  gameMissedCheckInScope?: HostedGameGroupMissedCheckInPolicy | { gameId: string; eventId: string; memberId: string; firstMissedDate: string; pairFingerprint: string } | null
  actionApprovalPort?: AssistantHostedActionApprovalPort | null
  assertTurnCommitAuthority?(input: {
    acceptedInputs: readonly AssistantAcceptedTurnInputItemInput[]
    turnId: string
  }): Promise<void>
  /** Tracked best-effort post-commit hook so optional diagnostics never delay reply delivery. */
  scheduleBestEffortDiagnostic?(task: Promise<void>): void
  automationTool?: AssistantHostedAutomationTool | null
  createAutomationTool?(route: AssistantCurrentDeliveryRoute): AssistantHostedAutomationTool | null
  createScheduledGroupTools?(input: {
    channel: string
    target: string
    threadIsDirect: boolean
  }): {
    groupPermissionOfferTool?: AssistantHostedGroupPermissionOfferTool
    groupSharedReader: AssistantHostedGroupSharedReader
    groupTool: AssistantHostedGroupTool
  } | null
  assistantConfigurationTool?: AssistantHostedAssistantConfigurationTool | null
  channelTypingDependencies?: AssistantChannelTypingDependencies
  customConnections?: HostedCustomConnectionsPort | null
  connectedApps?: AssistantConnectedAppsPort | null
  preparedJournal?: import('./journal-connected-context-prepare.js').PreparedJournalContext | null
  clinicalRecordsConnectLinkTool?: AssistantHostedClinicalRecordsConnectLinkTool | null
  clinicalRecordsDirectoryTool?: AssistantHostedClinicalRecordsDirectoryTool | null
  defaultTarget?: AssistantModelTarget | null
  deviceConnectProviders?: readonly AssistantHostedDeviceConnectProvider[]
  deviceTool?: AssistantHostedDeviceTool | null
  familyPlanTool?: AssistantHostedFamilyPlanTool | null
  pollTool?: ConversationPollTool | null
  imessageContactTool?: AssistantHostedIMessageContactTool | null
  personalizationTool?: AssistantHostedPersonalizationTool | null
  myGameRemindersTool?: AssistantHostedGroupTool | null
  groupParticipantDisplayNameReader?: AssistantHostedGroupParticipantDisplayNameReader | null
  groupPermissionOfferTool?: AssistantHostedGroupPermissionOfferTool | null
  groupSharedReader?: AssistantHostedGroupSharedReader | null
  groupTool?: AssistantHostedGroupTool | null
  labsTool?: AssistantHostedLabsTool | null
  planUsageTool?: AssistantHostedPlanUsageTool | null
  usageDiagnostics?: AssistantHostedUsageDiagnostics | null
  physicalNotes?: AssistantPhysicalNotePort | null
  privateImageUrlPublisher?: AssistantHostedPrivateImageUrlPublisher | null
  subscriptionTool?: AssistantHostedSubscriptionTool | null
  dynamicContextPrompts?: readonly string[] | null
  imageGenerationLauncher?: AssistantHostedImageGenerationLauncher | null
  materializeWorkspaceArtifacts?: AssistantWorkspaceArtifactMaterializer | null
  persistGeneratedImageCapture?: AssistantGeneratedImageCapturePersistence | null
  memberId: string
  progressDeliveryDependencies?: AssistantHostedProgressDeliveryDependencies
  productFeedbackCandidateSink?: AssistantHostedProductFeedbackCandidateSink | null
  /**
   * Hosted Linq only: the emoji Web's "on it" tapback already put on this
   * accepted member message, or null. Consulted by Murph's own
   * `react_to_message`, whose reaction replaces it, so Murph knows what was
   * there.
   */
  readLinqMessageAckReaction?: ((input: {
    signal: AbortSignal
    targetInputId: string
  }) => Promise<string | null>) | null
  providerFetch?: typeof fetch | null
  phoneCalls?: AssistantPhoneCallPort | null
  publicInternetFetch?: typeof fetch | null
  releaseSha?: string | null
  resolveMemberNotificationRoute?(input?: {
    signal?: AbortSignal | null
  }): Promise<AutomationRoute | null>
  resolveMemberNotificationRoutes?(input?: {
    signal?: AbortSignal | null
  }): Promise<readonly AutomationRoute[]>
  resolveScheduledLinqRoute?(input: {
    idempotencyKey?: string
    fromPhoneNumber?: string | null
    homeRouteFallbackAllowed: boolean
    signal?: AbortSignal | null
    target: string
    targetKind: 'explicit' | 'thread'
  }): Promise<{
    conversationThreadId?: string | null
    clinicalReplyAuthorized?: boolean
    deliveryBlockCode?: HostedRuntimeLinqDeliveryBlockCode | null
    deliveryPosture?: HostedRuntimeLinqDeliveryPosture | null
    target: string
    threadIsDirect: boolean
  }>
  resolveScheduledExternalThreadRoute?(input: {
    channel: 'telegram'
    signal?: AbortSignal | null
    target: string
  }): Promise<HostedExecutionExternalThreadRouteAuthority & { threadIsDirect: boolean }>
  runtimeAttemptId?: string | null
  runtimeName?: string | null
  usageRecorder?: AssistantUsageRecorder | null
  userEnvKeys: readonly string[]
}

export interface AssistantExecutionContext {
  hosted: AssistantHostedExecutionContext | null
}

export function appendAssistantHostedDynamicContextPrompt(input: {
  executionContext: AssistantExecutionContext
  prompt: string | null
}): AssistantExecutionContext {
  if (!input.prompt || !input.executionContext.hosted) {
    return input.executionContext
  }
  return {
    hosted: {
      ...input.executionContext.hosted,
      dynamicContextPrompts: [
        ...(input.executionContext.hosted.dynamicContextPrompts ?? []),
        input.prompt,
      ],
    },
  }
}

function normalizeAssistantGameRecapScope(scope: AssistantHostedExecutionContext['gameRecapScope']): AssistantHostedExecutionContext['gameRecapScope'] {
  const gameId = normalizeNullableString(scope?.gameId)
  const eventId = normalizeNullableString(scope?.eventId)
  const pairFingerprint = normalizeNullableString(scope?.pairFingerprint)
  return gameId && eventId && pairFingerprint ? { gameId, eventId, pairFingerprint, ...(scope?.loreAccess === 'read' ? { loreAccess: 'read' as const } : {}), ...(scope?.show === true ? { show: true as const } : {}), ...(scope?.show === true && scope.video === true ? { video: true as const } : {}) } : null
}

function normalizeAssistantGameMissedCheckInScope(scope: AssistantHostedExecutionContext['gameMissedCheckInScope']): NonNullable<AssistantHostedExecutionContext['gameMissedCheckInScope']> | null {
  // Production pair policies also carry kind (game_missed_check_in); only the group kind selects the group schema.
  if ((scope as { kind?: unknown } | null | undefined)?.kind === 'game_group_missed_check_in') return gameGroupMissedCheckInPolicySchema.parse(scope)
  const pair = scope as Partial<Record<'gameId' | 'eventId' | 'memberId' | 'firstMissedDate' | 'pairFingerprint', string>> | null | undefined
  const gameId = normalizeNullableString(pair?.gameId)
  const eventId = normalizeNullableString(pair?.eventId)
  const memberId = normalizeNullableString(pair?.memberId)
  const firstMissedDate = normalizeNullableString(pair?.firstMissedDate)
  const pairFingerprint = normalizeNullableString(pair?.pairFingerprint)
  return gameId && eventId && memberId && firstMissedDate && pairFingerprint
    ? { gameId, eventId, memberId, firstMissedDate, pairFingerprint }
    : null
}

export function normalizeAssistantExecutionContext(
  input: AssistantExecutionContext | null | undefined,
): AssistantExecutionContext {
  const hosted = input?.hosted
  if (!hosted) {
    return { hosted: null }
  }
  const memberId = normalizeNullableString(hosted.memberId)
  const actionApprovalPort = normalizeAssistantActionApprovalPort(
    hosted.actionApprovalPort,
  )
  const automationTool = normalizeAssistantAutomationTool(hosted.automationTool)
  const assistantConfigurationTool = normalizeAssistantConfigurationTool(
    hosted.assistantConfigurationTool,
  )
  const connectedApps = normalizeAssistantConnectedAppsPort(hosted.connectedApps)
  const clinicalRecordsConnectLinkTool = normalizeAssistantClinicalRecordsConnectLinkTool(
    hosted.clinicalRecordsConnectLinkTool,
  )
  const clinicalRecordsDirectoryTool = normalizeAssistantClinicalRecordsDirectoryTool(
    hosted.clinicalRecordsDirectoryTool,
  )
  const defaultTarget = normalizeAssistantBackendTarget(hosted.defaultTarget ?? null)
  const channelTypingDependencies = normalizeAssistantChannelTypingDependencies(
    hosted.channelTypingDependencies,
  )
  const progressDeliveryDependencies = normalizeAssistantHostedProgressDeliveryDependencies(
    hosted.progressDeliveryDependencies,
  )
  const deviceConnectProviders = normalizeAssistantHostedDeviceConnectProviders(
    hosted.deviceConnectProviders,
  )
  const deviceTool = normalizeAssistantDeviceTool(hosted.deviceTool)
  const dynamicContextPrompts = normalizeAssistantDynamicContextPrompts(
    hosted.dynamicContextPrompts,
  )
  const gameRecapScope = normalizeAssistantGameRecapScope(hosted.gameRecapScope)
  const gameMissedCheckInScope = normalizeAssistantGameMissedCheckInScope(hosted.gameMissedCheckInScope)
  const familyPlanTool = normalizeAssistantFamilyPlanTool(hosted.familyPlanTool)
  const imessageContactTool = normalizeAssistantIMessageContactTool(
    hosted.imessageContactTool,
  )
  const personalizationTool = normalizeAssistantPersonalizationTool(
    hosted.personalizationTool,
  )
  const groupParticipantDisplayNameReader =
    normalizeAssistantGroupParticipantDisplayNameReader(
      hosted.groupParticipantDisplayNameReader,
    )
  const groupPermissionOfferTool = normalizeAssistantGroupPermissionOfferTool(
    hosted.groupPermissionOfferTool,
  )
  const groupSharedReader = normalizeAssistantGroupSharedReader(
    hosted.groupSharedReader,
  )
  const labsTool = normalizeAssistantLabsTool(hosted.labsTool)
  const planUsageTool = normalizeAssistantReadTool(hosted.planUsageTool)
  const usageDiagnostics = normalizeAssistantReadTool(hosted.usageDiagnostics)
  const subscriptionTool = normalizeAssistantSubscriptionTool(
    hosted.subscriptionTool,
  )
  const phoneCalls = normalizeAssistantPhoneCallPort(hosted.phoneCalls)
  const physicalNotes = normalizeAssistantPhysicalNotePort(hosted.physicalNotes)
  const privateImageUrlPublisher = normalizeAssistantPrivateImageUrlPublisher(
    hosted.privateImageUrlPublisher,
  )
  const productFeedbackCandidateSink = normalizeAssistantProductFeedbackCandidateSink(
    hosted.productFeedbackCandidateSink,
  )
  const releaseSha = normalizeNullableString(hosted.releaseSha)
  const runtimeAttemptId = normalizeNullableString(hosted.runtimeAttemptId)
  const runtimeName = normalizeNullableString(hosted.runtimeName)
  const usageRecorder = normalizeAssistantUsageRecorder(hosted.usageRecorder)
  if (!memberId) {
    return {
      hosted: null,
    }
  }

  return {
    hosted: {
      ...optionalHostedField('actionApprovalPort', actionApprovalPort),
      ...(typeof hosted.assertTurnCommitAuthority === 'function'
        ? {
            assertTurnCommitAuthority:
              hosted.assertTurnCommitAuthority.bind(hosted),
          }
        : {}),
      ...(typeof hosted.scheduleBestEffortDiagnostic === 'function'
        ? {
            scheduleBestEffortDiagnostic:
              hosted.scheduleBestEffortDiagnostic.bind(hosted),
          }
        : {}),
      ...optionalHostedField('automationTool', automationTool),
      ...optionalHostedField('createAutomationTool', hosted.createAutomationTool),
      ...(typeof hosted.createScheduledGroupTools === 'function'
        ? { createScheduledGroupTools: hosted.createScheduledGroupTools }
        : {}),
      ...optionalHostedField('assistantConfigurationTool', assistantConfigurationTool),
      ...optionalHostedField('customConnections', hosted.customConnections),
      ...optionalHostedField('connectedApps', connectedApps),
      ...optionalHostedField('preparedJournal', hosted.preparedJournal),
      ...optionalHostedField('clinicalRecordsConnectLinkTool', clinicalRecordsConnectLinkTool),
      ...optionalHostedField('clinicalRecordsDirectoryTool', clinicalRecordsDirectoryTool),
      ...(hosted.imageGenerationLauncher
        ? { imageGenerationLauncher: hosted.imageGenerationLauncher }
        : {}),
      ...optionalHostedField('familyPlanTool', familyPlanTool),
      ...optionalHostedField('pollTool', hosted.pollTool && typeof hosted.pollTool.request === 'function' ? { request: hosted.pollTool.request.bind(hosted.pollTool) } : undefined),
      ...optionalHostedField('imessageContactTool', imessageContactTool),
      ...optionalHostedField('personalizationTool', personalizationTool),
      ...optionalHostedField('myGameRemindersTool', hosted.myGameRemindersTool),
      ...optionalHostedField('groupParticipantDisplayNameReader', groupParticipantDisplayNameReader),
      ...optionalHostedField('groupPermissionOfferTool', groupPermissionOfferTool),
      ...optionalHostedField('groupSharedReader', groupSharedReader),
      ...optionalHostedField('groupTool', hosted.groupTool),
      ...optionalHostedField('gameRecapScope', gameRecapScope),
      ...optionalHostedField('gameMissedCheckInScope', gameMissedCheckInScope),
      ...optionalHostedField('labsTool', labsTool),
      ...optionalHostedField('planUsageTool', planUsageTool),
      ...optionalHostedField('usageDiagnostics', usageDiagnostics),
      ...optionalHostedField('physicalNotes', physicalNotes),
      ...optionalHostedField('privateImageUrlPublisher', privateImageUrlPublisher),
      ...optionalHostedField('subscriptionTool', subscriptionTool),
      ...(typeof hosted.materializeWorkspaceArtifacts === 'function'
        ? {
            materializeWorkspaceArtifacts: hosted.materializeWorkspaceArtifacts,
          }
        : {}),
      ...(typeof hosted.persistGeneratedImageCapture === 'function'
        ? {
            persistGeneratedImageCapture: hosted.persistGeneratedImageCapture,
          }
        : {}),
      ...optionalHostedField('defaultTarget', defaultTarget),
      ...optionalHostedField('channelTypingDependencies', channelTypingDependencies),
      ...(deviceConnectProviders.length > 0
        ? {
            deviceConnectProviders,
          }
        : {}),
      ...optionalHostedField('deviceTool', deviceTool),
      ...(dynamicContextPrompts.length > 0
        ? {
            dynamicContextPrompts,
          }
        : {}),
      ...optionalHostedField('productFeedbackCandidateSink', productFeedbackCandidateSink),
      ...optionalHostedField('releaseSha', releaseSha),
      ...optionalHostedField('runtimeAttemptId', runtimeAttemptId),
      ...optionalHostedField('runtimeName', runtimeName),
      ...optionalHostedField('usageRecorder', usageRecorder),
      memberId,
      ...optionalHostedField('progressDeliveryDependencies', progressDeliveryDependencies),
      ...readHostedLinqMessageAckReactionField(hosted),
      ...optionalHostedField('phoneCalls', phoneCalls),
      ...(typeof hosted.providerFetch === 'function'
        ? { providerFetch: hosted.providerFetch }
        : {}),
      ...(typeof hosted.publicInternetFetch === 'function'
        ? { publicInternetFetch: hosted.publicInternetFetch }
        : {}),
      ...readHostedMemberNotificationRouteFields(hosted),
      ...(typeof hosted.resolveScheduledLinqRoute === 'function'
        ? { resolveScheduledLinqRoute: hosted.resolveScheduledLinqRoute }
        : {}),
      ...(typeof hosted.resolveScheduledExternalThreadRoute === 'function'
        ? {
            resolveScheduledExternalThreadRoute:
              hosted.resolveScheduledExternalThreadRoute,
          }
        : {}),
      userEnvKeys: hosted.userEnvKeys
        .map((key) => normalizeNullableString(key))
        .filter((key): key is string => key !== null) ?? [],
    },
  }
}

// Normalized capabilities and metadata are omitted, not emitted as undefined.
// Callers retain the field order and keep raw accessor/function checks explicit.
function readHostedLinqMessageAckReactionField(
  hosted: AssistantHostedExecutionContext,
): Pick<AssistantHostedExecutionContext, 'readLinqMessageAckReaction'> {
  return typeof hosted.readLinqMessageAckReaction === 'function'
    ? { readLinqMessageAckReaction: hosted.readLinqMessageAckReaction }
    : {}
}

function optionalHostedField<Key extends keyof AssistantHostedExecutionContext>(
  key: Key,
  value: AssistantHostedExecutionContext[Key],
) {
  return value ? { [key]: value } : {}
}

function normalizeAssistantDynamicContextPrompts(
  input: readonly string[] | null | undefined,
): string[] {
  return (input ?? [])
    .map((prompt) => normalizeNullableString(prompt))
    .filter((prompt): prompt is string => prompt !== null)
}

function normalizeAssistantActionApprovalPort(
  input: AssistantHostedExecutionContext['actionApprovalPort'] | undefined,
): AssistantHostedActionApprovalPort | undefined {
  if (
    !input
    || typeof input.read !== 'function'
    || typeof input.request !== 'function'
  ) {
    return undefined
  }

  return {
    read: input.read.bind(input),
    request: input.request.bind(input),
  }
}

function readHostedMemberNotificationRouteFields(
  hosted: AssistantHostedExecutionContext,
): Pick<
  AssistantHostedExecutionContext,
  'resolveMemberNotificationRoute' | 'resolveMemberNotificationRoutes'
> {
  return {
    ...(typeof hosted.resolveMemberNotificationRoute === 'function'
      ? {
          resolveMemberNotificationRoute:
            hosted.resolveMemberNotificationRoute,
        }
      : {}),
    ...(typeof hosted.resolveMemberNotificationRoutes === 'function'
      ? {
          resolveMemberNotificationRoutes:
            hosted.resolveMemberNotificationRoutes,
        }
      : {}),
  }
}

function normalizeAssistantAutomationTool(
  input: AssistantHostedExecutionContext['automationTool'] | undefined,
): AssistantHostedAutomationTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantDeviceTool(
  input: AssistantHostedExecutionContext['deviceTool'] | undefined,
): AssistantHostedDeviceTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantConnectedAppsPort(
  input: AssistantHostedExecutionContext['connectedApps'] | undefined,
): AssistantConnectedAppsPort | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantClinicalRecordsConnectLinkTool(
  input: AssistantHostedExecutionContext['clinicalRecordsConnectLinkTool'] | undefined,
): AssistantHostedClinicalRecordsConnectLinkTool | undefined {
  if (!input || typeof input.createConnectLink !== 'function') {
    return undefined
  }

  return {
    createConnectLink: input.createConnectLink.bind(input),
  }
}

function normalizeAssistantClinicalRecordsDirectoryTool(
  input: AssistantHostedExecutionContext['clinicalRecordsDirectoryTool'] | undefined,
): AssistantHostedClinicalRecordsDirectoryTool | undefined {
  return input && typeof input.search === 'function'
    ? { search: input.search.bind(input) }
    : undefined
}

function normalizeAssistantPhoneCallPort(
  input: AssistantHostedExecutionContext['phoneCalls'] | undefined,
): AssistantPhoneCallPort | undefined {
  if (!input || typeof input.start !== 'function') {
    return undefined
  }

  return {
    ...(typeof input.stop === 'function'
      ? { stop: input.stop.bind(input) }
      : {}),
    ...(typeof input.status === 'function'
      ? { status: input.status.bind(input) }
      : {}),
    start: input.start.bind(input),
  }
}

function normalizeAssistantPhysicalNotePort(
  input: AssistantHostedExecutionContext['physicalNotes'] | undefined,
): AssistantPhysicalNotePort | undefined {
  if (!input || typeof input.send !== 'function') {
    return undefined
  }

  return {
    ...(typeof input.resolve === 'function'
      ? { resolve: input.resolve.bind(input) }
      : {}),
    send: input.send.bind(input),
  }
}

function normalizeAssistantPrivateImageUrlPublisher(
  input: AssistantHostedExecutionContext['privateImageUrlPublisher'] | undefined,
): AssistantHostedPrivateImageUrlPublisher | undefined {
  if (!input || typeof input.publishPrivateImageUrl !== 'function') {
    return undefined
  }

  return {
    publishPrivateImageUrl: input.publishPrivateImageUrl.bind(input),
  }
}

function normalizeAssistantProductFeedbackCandidateSink(
  input: AssistantHostedExecutionContext['productFeedbackCandidateSink'] | undefined,
): AssistantHostedProductFeedbackCandidateSink | undefined {
  if (!input || typeof input.acceptProductFeedbackCandidate !== 'function') {
    return undefined
  }

  return {
    acceptProductFeedbackCandidate:
      input.acceptProductFeedbackCandidate.bind(input),
    ...(typeof input.deliverProductSupportEscalation === 'function'
      ? {
          deliverProductSupportEscalation:
            input.deliverProductSupportEscalation.bind(input),
        }
      : {}),
  }
}

function normalizeAssistantFamilyPlanTool(
  input: AssistantHostedExecutionContext['familyPlanTool'] | undefined,
): AssistantHostedFamilyPlanTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantReadTool<Request, Response>(
  input: { read(request: Request): Promise<Response> } | null | undefined,
): { read(request: Request): Promise<Response> } | undefined {
  if (!input || typeof input.read !== 'function') {
    return undefined
  }

  return {
    read: input.read.bind(input),
  }
}

function normalizeAssistantIMessageContactTool(
  input: AssistantHostedExecutionContext['imessageContactTool'] | undefined,
): AssistantHostedIMessageContactTool | undefined {
  if (!input || typeof input.ensure !== 'function') {
    return undefined
  }

  return {
    ensure: input.ensure.bind(input),
  }
}

function normalizeAssistantSubscriptionTool(
  input: AssistantHostedExecutionContext['subscriptionTool'] | undefined,
): AssistantHostedSubscriptionTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantPersonalizationTool(
  input: AssistantHostedExecutionContext['personalizationTool'] | undefined,
): AssistantHostedPersonalizationTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantConfigurationTool(
  input: AssistantHostedExecutionContext['assistantConfigurationTool'] | undefined,
): AssistantHostedAssistantConfigurationTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantGroupParticipantDisplayNameReader(
  input:
    | AssistantHostedExecutionContext['groupParticipantDisplayNameReader']
    | undefined,
): AssistantHostedGroupParticipantDisplayNameReader | undefined {
  if (!input || typeof input.read !== 'function') {
    return undefined
  }

  return {
    read: input.read.bind(input),
  }
}

function normalizeAssistantGroupPermissionOfferTool(
  input: AssistantHostedExecutionContext['groupPermissionOfferTool'] | undefined,
): AssistantHostedGroupPermissionOfferTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantGroupSharedReader(
  input: AssistantHostedExecutionContext['groupSharedReader'] | undefined,
): AssistantHostedGroupSharedReader | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantLabsTool(
  input: AssistantHostedExecutionContext['labsTool'] | undefined,
): AssistantHostedLabsTool | undefined {
  if (!input || typeof input.request !== 'function') {
    return undefined
  }

  return {
    request: input.request.bind(input),
  }
}

function normalizeAssistantUsageRecorder(
  input: AssistantHostedExecutionContext['usageRecorder'] | undefined,
): AssistantUsageRecorder | undefined {
  if (!input || typeof input.recordUsage !== 'function') {
    return undefined
  }

  return {
    recordUsage: input.recordUsage,
  }
}

function normalizeAssistantChannelTypingDependencies(
  input: AssistantHostedExecutionContext['channelTypingDependencies'] | undefined,
): AssistantChannelTypingDependencies | undefined {
  if (!input) {
    return undefined
  }

  const dependencies: AssistantChannelTypingDependencies = {}
  if (typeof input.onTypingAccepted === 'function') {
    dependencies.onTypingAccepted = input.onTypingAccepted
  }
  if (typeof input.startLinqTyping === 'function') {
    dependencies.startLinqTyping = input.startLinqTyping
  }
  if (typeof input.startTelegramTyping === 'function') {
    dependencies.startTelegramTyping = input.startTelegramTyping
  }

  return dependencies.startLinqTyping || dependencies.startTelegramTyping
    ? dependencies
    : undefined
}

function normalizeAssistantHostedProgressDeliveryDependencies(
  input: AssistantHostedExecutionContext['progressDeliveryDependencies'] | undefined,
): AssistantHostedProgressDeliveryDependencies | undefined {
  if (!input) {
    return undefined
  }

  const dependencies: AssistantHostedProgressDeliveryDependencies = {}
  if (typeof input.sendTelegram === 'function') {
    dependencies.sendTelegram = input.sendTelegram
  }
  if (typeof input.sendTelegramImage === 'function') {
    dependencies.sendTelegramImage = input.sendTelegramImage
  }
  if (typeof input.sendLinq === 'function') {
    dependencies.sendLinq = input.sendLinq
  }
  if (typeof input.sendLinqVoiceMemo === 'function') {
    dependencies.sendLinqVoiceMemo = input.sendLinqVoiceMemo
  }
  if (typeof input.sendEmail === 'function') {
    dependencies.sendEmail = input.sendEmail
  }
  if (
    input.signal &&
    (
      dependencies.sendTelegram ||
      dependencies.sendTelegramImage ||
      dependencies.sendLinq ||
      dependencies.sendLinqVoiceMemo ||
      dependencies.sendEmail
    )
  ) {
    dependencies.signal = input.signal
  }

  return (
    dependencies.sendTelegram ||
    dependencies.sendTelegramImage ||
    dependencies.sendLinq ||
    dependencies.sendLinqVoiceMemo ||
    dependencies.sendEmail
  )
    ? dependencies
    : undefined
}

export function normalizeAssistantHostedDeviceConnectProviderKey(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeNullableString(value)?.toLowerCase() ?? null
  if (!normalized || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(normalized)) {
    return null
  }

  return normalized
}

export function normalizeAssistantHostedDeviceConnectProviders(
  input: readonly AssistantHostedDeviceConnectProvider[] | null | undefined,
): AssistantHostedDeviceConnectProvider[] {
  const providers: AssistantHostedDeviceConnectProvider[] = []
  const seen = new Set<string>()

  for (const entry of input ?? []) {
    const provider = normalizeAssistantHostedDeviceConnectProviderKey(entry.provider)
    if (!provider || seen.has(provider)) {
      continue
    }

    seen.add(provider)
    providers.push({
      label: normalizeNullableString(entry.label) ?? provider,
      provider,
    })
  }

  return providers
}

export function formatAssistantHostedDeviceConnectProviderList(
  providers: readonly AssistantHostedDeviceConnectProvider[] | null | undefined,
): string {
  const labels = normalizeAssistantHostedDeviceConnectProviders(providers).map(
    (entry) => `${entry.label} (\`${entry.provider}\`)`,
  )

  if (labels.length === 0) {
    return 'none'
  }

  if (labels.length === 1) {
    return labels[0]!
  }

  if (labels.length === 2) {
    return `${labels[0]} and ${labels[1]}`
  }

  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`
}

export function resolveAssistantExecutionDefaultTarget(input: {
  executionContext: AssistantExecutionContext | null | undefined
  fallbackTarget: AssistantModelTarget
}): AssistantModelTarget {
  return input.executionContext?.hosted?.defaultTarget ?? input.fallbackTarget
}

export function resolveAssistantExecutionOperatorDefaults(input: {
  defaults: AssistantOperatorDefaults | null | undefined
  executionContext: AssistantExecutionContext | null | undefined
}): AssistantOperatorDefaults | null {
  const hostedDefaultTarget = input.executionContext?.hosted?.defaultTarget ?? null
  if (!hostedDefaultTarget) {
    return input.defaults ?? null
  }

  return {
    ...input.defaults,
    identityId: input.defaults?.identityId ?? null,
    selfDeliveryTargets: input.defaults?.selfDeliveryTargets ?? null,
    backend: hostedDefaultTarget,
  }
}

export function scopeAssistantAutomationToolToRoute(input: {
  executionContext: AssistantExecutionContext
  route: AssistantCurrentDeliveryRoute | null
}): AssistantExecutionContext {
  const hosted = input.executionContext.hosted
  if (!hosted) return input.executionContext
  const { automationTool: _previousTool, ...unscopedHosted } = hosted
  void _previousTool
  const automationTool = input.route ? hosted.createAutomationTool?.(input.route) : null
  return {
    hosted: {
      ...unscopedHosted,
      ...(automationTool ? { automationTool } : {}),
    },
  }
}
